import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import type { RawData } from 'ws'
import { closeWebSocket } from '../socket-close.js'
import { aliyunProviderFailure, LiveVoiceError } from '../failure.js'
import type { LiveClientMessage } from '../protocol.js'
import type {
  VoiceProvider,
  VoiceProviderEvents,
  VoiceProviderSession,
  VoiceProviderStart,
  VoiceProviderStatus,
} from '../provider/types.js'
import {
  addBoundedSetEntry,
  asPlainRecord,
  briefErrorMessage,
  pickDefined,
  setBoundedMapEntry,
} from '../host-utils.js'
import { aliyunWorkspaceHeaders, resolveAliyunConfig, type AliyunConfig } from './config.js'
import { ALIYUN_TTS_SYSTEM_VOICES, QWEN_OMNI_DEFAULT_VOICE } from './voices-catalog.js'
import {
  ALIYUN_VOICE_END_CALL_TOOL,
  aliyunRealtimeUrl,
  aliyunWebRtcRealtimeUrl,
  buildAliyunFunctionCallOutput,
  buildAliyunInputAudioAppend,
  buildAliyunResponseCancel,
  buildAliyunResponseCreate,
  buildAliyunSessionUpdate,
  buildAliyunTextMessage,
} from './protocol.js'
import { AliyunWebRtcSession, validateOfferSdp } from './webrtc.js'
import {
  abortError,
  AliyunReconnectScheduler,
  asError,
  functionCallText,
  isBenignCancelError,
  isBusyResponseError,
  openAliyunRealtimeSocket,
  rawDataToString,
  safeWireTag,
  stringField,
  transcriptFromResponse,
  transcriptKey,
  usageFromResponse,
  wireErrorField,
  wireErrorMessage,
  type UnknownRecord,
} from './client-wire-helpers.js'
import { AliyunResponseTracker } from './response-tracker.js'

const CONNECT_TIMEOUT_MS = 10_000
const MAX_DEDUP_SET_SIZE = 128
const MAX_TRACKED_MAP_SIZE = 64
const SCREEN_SEND_BACKLOG_BYTES = 256 * 1024
const SCREEN_SEND_INTERVAL_MS = 1_000
// Poll only while audio is flowing. An empty read must not consume a full upload slot.
const SCREEN_PROBE_INTERVAL_MS = 120

/**
 * Aliyun Bailian Qwen-Omni realtime provider.
 *
 * The provider speaks the OpenAI-Realtime-compatible DashScope WebSocket
 * protocol: PCM16 audio goes up as `input_audio_buffer.append` and comes back
 * as base64 `response.audio.delta` frames. Connect, send and close are all
 * best-effort serialized; unknown wire events and fields are ignored.
 */
export class AliyunVoiceProvider implements VoiceProvider {
  readonly kind = 'aliyun' as const

  constructor(
    private readonly configSource: NodeJS.ProcessEnv | (() => Promise<AliyunConfig>) = process.env,
    private readonly options: { transcriptionOnly?: boolean; allowLoopback?: boolean; fetchImpl?: typeof fetch } = {},
  ) {}

  private async resolveConfig(): Promise<AliyunConfig> {
    return typeof this.configSource === 'function'
      ? this.configSource()
      : resolveAliyunConfig(this.configSource)
  }

  async status(): Promise<VoiceProviderStatus> {
    const config = await this.resolveConfig()
    const hasKey = config.apiKey.length > 0
    return {
      kind: this.kind,
      ready: hasKey,
      baseUrl: config.baseUrl,
      model: config.model,
      ...(config.voiceId === undefined ? {} : { voiceId: config.voiceId }),
      hasKey,
      voices: [],
      ...(hasKey ? {} : { error: 'DASHSCOPE_API_KEY is not configured' }),
    }
  }

  async start(input: VoiceProviderStart, events: VoiceProviderEvents): Promise<VoiceProviderSession> {
    const config = await this.resolveConfig()
    return this.startWithConfig(config, input, events)
  }

  /**
   * 使用拨号阶段已解析的百炼配置启动 Omni 实时语音会话，避免重复读取本地设置与凭据。
   * @param config - 已解析且校验通过的阿里云配置。
   * @param input - 通话身份、音色、指令与取消信号。
   * @param events - 提供方事件与音频回调集合。
   * @returns 已初始化待连接的实时语音会话实例。
   */
  startWithConfig(
    config: AliyunConfig,
    input: VoiceProviderStart,
    events: VoiceProviderEvents,
  ): Promise<VoiceProviderSession> {
    try {
      input.signal.throwIfAborted()
      if (config.apiKey.length === 0) {
        throw new Error('DASHSCOPE_API_KEY is required for Aliyun realtime voice')
      }
      if (input.transport === 'aliyun-webrtc') {
        if (this.options.transcriptionOnly === true) {
          throw new LiveVoiceError('signaling', 400, 'WebRTC realtime is not supported in transcription-only mode.')
        }
        const offerSdp = validateOfferSdp(input.offerSdp)
        if (offerSdp === undefined) {
          throw new LiveVoiceError('signaling', 400, 'Valid WebRTC Offer SDP is required.')
        }
        const webrtcUrl = aliyunWebRtcRealtimeUrl(config.baseUrl, config.model, { allowLoopback: this.options.allowLoopback === true })
        return Promise.resolve(new AliyunWebRtcSession(
          config,
          webrtcUrl,
          offerSdp,
          input,
          events,
          pickDefined({ fetchImpl: this.options.fetchImpl }),
        ))
      }
      const url = aliyunRealtimeUrl(config.baseUrl, config.model, { allowLoopback: this.options.allowLoopback === true })
      return Promise.resolve(new AliyunVoiceSession(config, url, input, events, this.options.transcriptionOnly === true))
    } catch (error) {
      return Promise.reject(asError(error))
    }
  }
}

class AliyunVoiceSession implements VoiceProviderSession {
  readonly kind = 'aliyun' as const
  readonly callId: string
  readonly transport = 'aliyun-websocket' as const
  readonly answer = undefined

  #socket: WebSocket | undefined
  #sendTail: Promise<void> = Promise.resolve()
  #connectPromise: Promise<void> | undefined
  #settleConnect: ((error?: Error) => void) | undefined
  #closePromise: Promise<void> | undefined
  #sessionStarted = false
  #configurationSent = false
  #socketOpened = false
  #nextFrameAt = 0
  #encoding = false
  #audioTurn = 0
  #pendingAudioClears = 0
  #clearDeadline: ReturnType<typeof setTimeout> | undefined
  #hasInputAudio = false
  #closed = false
  #closeNotified = false
  #lastSocketError: string | undefined
  #currentInstructions: string
  readonly #reconnect = new AliyunReconnectScheduler()
  readonly #reconnectAudioQueue: Buffer[] = []
  #reconnectAudioBytes = 0
  readonly #responses = new AliyunResponseTracker()
  #speechSeq = 0
  #speechItemId: string | undefined
  #speechAsrCompleted = false
  #speechResponseEnded = false
  readonly #pendingSpeechItems = new Set<string>()
  readonly #completedSpeechItems = new Set<string>()
  readonly #responseSpeechItems = new Map<string, { readonly itemId: string; readonly speechSeq: number }>()
  readonly #clientResponseIds = new Set<string>()
  #asrPreview = ''
  readonly #pendingFunctionCalls = new Map<string, string[]>()
  readonly #acknowledgedCalls = new Set<string>()
  readonly #t0 = Date.now()
  #completedResponses = new Set<string>()
  #assistantTurns = new Set<string>()
  #transcriptDeltas = new Map<string, string>()

  readonly #onAbort = (): void => {
    const settle = this.#settleConnect
    this.#settleConnect = undefined
    settle?.(abortError(this.input.signal))
    void this.close().catch(() => {
      console.warn('[avenlo-voice] Aliyun transport close remains unconfirmed')
    })
  }

  constructor(
    private readonly config: AliyunConfig,
    private readonly url: string,
    private readonly input: VoiceProviderStart,
    private readonly events: VoiceProviderEvents,
    private readonly transcriptionOnly: boolean,
  ) {
    this.callId = input.realtimeSessionId
    this.#currentInstructions = input.instructions
    if (!input.signal.aborted) {
      input.signal.addEventListener('abort', this.#onAbort, { once: true })
    }
  }

  connect(): Promise<void> {
    this.#connectPromise ??= this.#open()
    return this.#connectPromise
  }

  async send(message: LiveClientMessage): Promise<void> {
    if (this.transcriptionOnly && message.type !== 'session.close') return
    switch (message.type) {
      case 'delegation.context.append':
      case 'session.context.append': {
        if (this.#isClosed()) return
        if (this.#reconnect.phase !== 'idle') await this.#reconnect.waitIfActive()
        if (this.#isClosed()) return
        const text = message.content.map(part => part.text).join('\n')
        if (message.channel === 'commentary') {
          await this.#send(buildAliyunTextMessage(text))
          return
        }
        if (this.#responses.isServerBusy() || this.#responses.hasPendingSpeakable()) {
          this.#responses.resetBusyAttempts()
          await this.#send(buildAliyunTextMessage(text))
          if (!this.#isClosed()) this.#scheduleSpeakableRetry()
          return
        }
        this.#responses.clearPendingSpeakable()
        this.#responses.resetBusyAttempts()
        await this.#dispatchCreateSlot(false, [buildAliyunTextMessage(text), buildAliyunResponseCreate()], (error) => { throw error })
        return
      }
      case 'session.update': {
        if (this.#isClosed() || !this.#sessionStarted) return
        this.#currentInstructions = message.session.instructions
        if (this.#reconnect.phase !== 'idle') return
        await this.#updateSession(message.session.instructions)
        return
      }
      case 'session.close':
        await this.close()
        return
      default: {
        const unreachable: never = message
        throw new Error(`Unsupported Aliyun live message: ${String((unreachable as { type?: unknown }).type)}`)
      }
    }
  }

  async sendAudio(pcm16: Buffer): Promise<void> {
    if (this.#reconnect.phase !== 'idle') {
      if (pcm16.length > 0 && !this.#closed && !this.input.skydive) {
        this.#enqueueReconnectAudio(pcm16)
      }
      return
    }
    const turn = this.#audioTurn
    this.#hasInputAudio = true
    await this.#send(buildAliyunInputAudioAppend(pcm16.toString('base64')))
    // Video follows audio, at most once per second. Never stall the microphone on image encoding.
    const read = this.input.readScreenFrame
    if (turn !== this.#audioTurn || this.#pendingAudioClears || !read || this.transcriptionOnly || !pcm16.length
      || this.#encoding || this.#isClosed() || Date.now() < this.#nextFrameAt) return
    const socket = this.#socket
    if (socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > SCREEN_SEND_BACKLOG_BYTES) return
    this.#encoding = true
    this.#nextFrameAt = Date.now() + SCREEN_PROBE_INTERVAL_MS
    void read().then((frame) => {
      if (!frame || this.#isClosed() || turn !== this.#audioTurn) return
      if (this.#socket !== socket || socket.readyState !== WebSocket.OPEN
        || socket.bufferedAmount > SCREEN_SEND_BACKLOG_BYTES || !frame.current()) return
      const { buffer, byteOffset, byteLength } = frame.data
      const image = Buffer.from(buffer, byteOffset, byteLength).toString('base64')
      socket.send(JSON.stringify({ type: 'input_image_buffer.append', image }))
      this.#nextFrameAt = Date.now() + SCREEN_SEND_INTERVAL_MS
    }).catch(() => {
      console.warn('[avenlo-voice] screen frame unavailable, preserving the audio stream')
    }).finally(() => { this.#encoding = false })
  }

  async discardInputAudio(): Promise<void> {
    if (!this.input.skydive || this.#isClosed()) return
    this.#audioTurn++
    this.#resetSpeechAttribution(true)
    this.#clearReconnectAudioQueue()
    if (!this.#hasInputAudio || this.#reconnect.phase !== 'idle') return
    this.#hasInputAudio = false
    this.#pendingAudioClears++
    await this.#send({ type: 'input_audio_buffer.clear' })
    if (this.#pendingAudioClears && !this.#clearDeadline && !this.#isClosed()) {
      this.#clearDeadline = setTimeout(() => {
        if (this.#pendingAudioClears && !this.#isClosed()) this.#resetInputBarrier()
      }, 1_200)
      this.#clearDeadline.unref()
    }
  }

  resumeInputAudio(): void {
    this.#resetInputBarrier()
  }

  #resetInputBarrier(): void {
    clearTimeout(this.#clearDeadline)
    this.#clearDeadline = undefined
    this.#pendingAudioClears = 0
  }

  async cancelSpeech(): Promise<void> {
    if (this.#speechAsrCompleted && this.#speechItemId !== undefined) {
      addBoundedSetEntry(this.#completedSpeechItems, this.#speechItemId, MAX_DEDUP_SET_SIZE)
      this.#speechItemId = undefined
      this.#speechResponseEnded = true
    }
    if (this.#reconnect.phase !== 'idle') {
      this.#responses.cancelInFlightResponses(true)
      return
    }
    const hasResponseToCancel = this.#responses.hasActiveResponseToCancel()
    const cancelledId = this.#responses.cancelInFlightResponses(true)
    if (hasResponseToCancel) await this.#send(buildAliyunResponseCancel(cancelledId))
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    const attempt = this.#close()
    this.#closePromise = attempt
    void attempt.catch(() => { if (this.#closePromise === attempt) this.#closePromise = undefined })
    return attempt
  }

  async #close(): Promise<void> {
    this.#closed = true
    this.#resetInputBarrier()
    this.#closeNotified = true
    this.#reconnect.clear()
    this.#clearReconnectAudioQueue()
    this.#responses.close()
    this.#pendingFunctionCalls.clear()
    this.#acknowledgedCalls.clear()
    this.#completedResponses.clear()
    this.#resetSpeechAttribution(true)
    this.#clientResponseIds.clear()
    this.#assistantTurns.clear()
    this.#transcriptDeltas.clear()
    this.input.signal.removeEventListener('abort', this.#onAbort)
    const settle = this.#settleConnect
    this.#settleConnect = undefined
    settle?.(new Error('Aliyun realtime session closed'))
    const socket = this.#socket
    if (socket) await closeWebSocket(socket)
    if (this.#socket === socket) this.#socket = undefined
  }

  async #open(): Promise<void> {
    if (this.#closed) throw new Error('Aliyun realtime session is closed')
    if (this.input.signal.aborted) throw abortError(this.input.signal)
    this.#reconnect.lastCloseCode = undefined

    let opened: WebSocket | undefined
    await openAliyunRealtimeSocket({
      url: this.url,
      headers: { Authorization: `Bearer ${this.config.apiKey}`, ...aliyunWorkspaceHeaders(this.config.workspaceId) },
      connectTimeoutMs: CONNECT_TIMEOUT_MS,
      onSocketCreated: (socket) => { opened = socket; this.#socket = socket },
      onSettleChanged: (settle) => { this.#settleConnect = settle },
      onOpened: () => { this.#socketOpened = true },
      onMessage: (data) => { if (opened && this.#socket === opened) this.#handleWire(data) },
      onSocketError: (message) => { this.#lastSocketError = message },
      onClosed: (socket, code, unsettledBeforeClose) => {
        if (this.#socket !== socket) return
        this.#socket = undefined
        this.#resetInputBarrier()
        if (this.input.skydive) { this.#clearReconnectAudioQueue(); if (!this.#closed) this.events.onInputInvalidated?.() }
        this.#reconnect.lastCloseCode = code
        if (this.#closed || this.input.signal.aborted) {
          this.input.signal.removeEventListener('abort', this.#onAbort)
        }
        if (unsettledBeforeClose) return
        if (this.#socketOpened && !this.#closed) {
          const description = `Aliyun realtime session closed (${code})`
          const reason = this.#lastSocketError === undefined ? description : `${description}; ${this.#lastSocketError}`
          if (this.#reconnect.canSchedule(this.#sessionStarted, this.#closed, this.input.signal.aborted, code)) {
            this.#reconnect.schedule(
              reason,
              () => this.#closed || this.input.signal.aborted,
              () => {
                this.#resetSocketTransientState()
                this.#configurationSent = false
                this.#socketOpened = false
                this.#lastSocketError = undefined
              },
              () => this.#open(),
              () => this.#lastSocketError,
              (exhaustedReason) => { this.#finishWithClose(exhaustedReason) },
            )
            return
          }
          this.#finishWithClose(reason)
        }
      },
    })
  }

  #sendFrames(frames: readonly UnknownRecord[]): Promise<void> {
    const operation = this.#sendTail.then(() => {
      const socket = this.#socket
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        throw new Error('Aliyun realtime session is not connected')
      }
      for (const frame of frames) socket.send(JSON.stringify(frame))
    })
    this.#sendTail = operation.then(() => undefined, () => undefined)
    return operation
  }

  #send(frame: UnknownRecord): Promise<void> {
    return this.#sendFrames([frame])
  }

  #updateSession(instructions: string): Promise<void> {
    this.#currentInstructions = instructions
    const voice = this.#effectiveVoice()
    return this.#send(buildAliyunSessionUpdate({
      instructions,
      ...(voice ? { voice } : {}),
      skydive: this.input.skydive === true,
      transcriptionOnly: this.transcriptionOnly,
    }))
  }

  #resetSpeechAttribution(clearMaps: boolean): void {
    this.#asrPreview = ''
    this.#speechSeq += 1
    this.#speechItemId = undefined
    this.#speechAsrCompleted = false
    this.#speechResponseEnded = false
    if (!clearMaps) return
    this.#pendingSpeechItems.clear()
    this.#completedSpeechItems.clear()
    this.#responseSpeechItems.clear()
  }

  #resetSocketTransientState(): void {
    this.#resetInputBarrier()
    this.#hasInputAudio = false
    this.#responses.resetSocketTransientState()
    this.#pendingFunctionCalls.clear()
    this.#resetSpeechAttribution(true)
    this.#clientResponseIds.clear()
  }

  #finishWithClose(reason: string): void {
    if (this.#closeNotified || this.#closed) return
    this.#closeNotified = true
    this.#reconnect.clear()
    this.input.signal.removeEventListener('abort', this.#onAbort)
    this.events.onClose(reason)
  }

  #handleWire(data: RawData): void {
    if (this.#closed) return
    let payload: unknown
    try {
      payload = JSON.parse(rawDataToString(data))
    } catch {
      return
    }
    const rec = asPlainRecord(payload)
    if (rec === undefined || typeof rec.type !== 'string') return
    this.#handleEvent(rec.type, rec)
  }

  #handleEvent(type: string, payload: UnknownRecord): void {
    if (this.input.skydive && this.#pendingAudioClears > 0) {
      if (type === 'input_audio_buffer.cleared') {
        if (--this.#pendingAudioClears === 0) this.#resetInputBarrier()
        return
      }
      if (type.startsWith('input_audio_buffer.speech_') || type.startsWith('conversation.item.input_audio_transcription.')) return
    }
    if (this.transcriptionOnly && type.startsWith('response.')) {
      // DashScope VAD may automatically start a response even on a text-only session.
      if (type === 'response.created') this.#sendCancelBestEffort()
      return
    }
    switch (type) {
      case 'session.created': {
        if (this.#configurationSent || this.#settleConnect === undefined) return
        this.#configurationSent = true
        void this.#updateSession(this.#currentInstructions).catch(() => {
          this.#settleConnect?.(new LiveVoiceError('network', 502, 'Could not send Aliyun realtime session configuration.'))
        })
        return
      }
      case 'session.updated':
        if (this.#configurationSent && this.#settleConnect !== undefined) {
          this.#confirmSession()
        } else if (this.#sessionStarted) {
          this.events.onEvent({ type: 'session.updated', session: { id: this.callId } })
        }
        return
      case 'conversation.item.input_audio_transcription.delta': {
        const itemId = stringField(payload, 'item_id') ?? this.#speechItemId
        const text = stringField(payload, 'text')
        const stash = stringField(payload, 'stash')
        if (this.input.skydive && !this.transcriptionOnly) {
          if (itemId && this.#speechItemId && itemId !== this.#speechItemId) return
          // Bailian sends a stable prefix and a revisable suffix. Compatible delta-only
          // transports send a true fragment instead. Neither path can authorize input.
          const delta = stringField(payload, 'delta')
          if (text === undefined && stash === undefined && !delta) return
          const preview = text !== undefined || stash !== undefined ? (text ?? '') + (stash ?? '') : this.#asrPreview + (delta ?? '')
          if (preview === this.#asrPreview) return
          this.#asrPreview = preview
          this.events.onEvent({ type: 'input_transcript.added', item: { text: preview, snapshot: true, ...pickDefined({ itemId }) } })
          return
        }
        const partial = `${text ?? ''}${stash ?? ''}`.trim()
        if (partial.length > 0) {
          if (this.transcriptionOnly) {
            if (itemId) this.events.onSpeechProgress?.(itemId)
          } else {
            this.events.onEvent({ type: 'input_transcript.added', item: { text: partial } })
          }
        }
        return
      }
      case 'conversation.item.input_audio_transcription.failed': {
        if (!this.input.skydive || this.transcriptionOnly) return
        const itemId = stringField(payload, 'item_id') ?? this.#speechItemId
        if (itemId) this.#pendingSpeechItems.delete(itemId)
        if (itemId && this.#speechItemId && itemId !== this.#speechItemId) return
        this.#asrPreview = ''
        this.#speechItemId = undefined
        this.#speechAsrCompleted = false
        this.#speechResponseEnded = false
        this.events.onInputInvalidated?.(itemId)
        return
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const transcript = stringField(payload, 'transcript')
        const itemId = stringField(payload, 'item_id')
        if (this.input.skydive && !this.transcriptionOnly) {
          // A guessed ID can bind a delayed transcript to a newer command or admit a replay twice.
          if (!itemId?.trim()) {
            this.events.onInputInvalidated?.(this.#speechItemId)
            return
          }
          const wasPending = this.#pendingSpeechItems.delete(itemId)
          if (itemId !== this.#speechItemId && !wasPending) return
          if (itemId === this.#speechItemId) {
            this.#asrPreview = ''
            this.#speechAsrCompleted = true
          }
          this.events.onFinalTranscript?.(itemId, transcript ?? '')
          if (itemId === this.#speechItemId && this.#speechResponseEnded) {
            addBoundedSetEntry(this.#completedSpeechItems, itemId, MAX_DEDUP_SET_SIZE)
            this.#speechItemId = undefined
          }
          return
        }
        if (this.transcriptionOnly && !itemId) return
        if (transcript !== undefined && transcript.length > 0) {
          this.events.onEvent({ type: 'input_transcript.added', item: { text: transcript } })
          this.events.onFinalTranscript?.(itemId ?? randomUUID(), transcript)
        }
        return
      }
      case 'input_audio_buffer.speech_started': {
        console.log(`[avenlo-voice] +${Date.now() - this.#t0}ms speech_started`)
        const startedId = stringField(payload, 'item_id')
        this.#speechSeq += 1
        this.#speechItemId = startedId
        this.#speechAsrCompleted = false
        this.#speechResponseEnded = false
        if (startedId) { this.#completedSpeechItems.delete(startedId); addBoundedSetEntry(this.#pendingSpeechItems, startedId, 4) }
        this.#asrPreview = ''
        const hadActive = this.#responses.hasActiveResponseToCancel()
        const cancelledId = this.#responses.cancelInFlightResponses(true)
        if (hadActive) this.#sendCancelBestEffort(cancelledId)
        this.events.onEvent({ type: 'user.speech.started', ...(startedId === undefined ? {} : { itemId: startedId }) })
        return
      }
      case 'input_audio_buffer.speech_stopped': {
        const itemId = stringField(payload, 'item_id')
        if (itemId !== undefined && this.#completedSpeechItems.has(itemId)) return
        if (itemId !== undefined && this.#speechItemId !== undefined
          && itemId !== this.#speechItemId && !this.#pendingSpeechItems.has(itemId)) return
        if (this.input.skydive) {
          this.#speechItemId ??= itemId
          if (itemId) addBoundedSetEntry(this.#pendingSpeechItems, itemId, 4)
        }
        this.#audioTurn++
        console.log(`[avenlo-voice] +${Date.now() - this.#t0}ms speech_stopped`)
        this.#responses.allowUnsolicitedCreates()
        this.events.onSpeechStopped?.(itemId)
        return
      }
      case 'response.created': {
        const response = asPlainRecord(payload.response)
        const id = response === undefined ? undefined : stringField(response, 'id')
        if (!id) return
        const { shouldCancel, clientInitiated } = this.#responses.handleResponseCreatedDetailed(id)
        if (clientInitiated) {
          addBoundedSetEntry(this.#clientResponseIds, id, MAX_DEDUP_SET_SIZE)
        } else if (this.#speechItemId) {
          const entry = { itemId: this.#speechItemId, speechSeq: this.#speechSeq }
          setBoundedMapEntry(this.#responseSpeechItems, id, entry, MAX_TRACKED_MAP_SIZE)
        }
        if (shouldCancel) this.#sendCancelBestEffort(id)
        return
      }
      case 'response.audio_transcript.delta':
      case 'response.output_audio_transcript.delta': {
        if (this.#responses.isCancelledPayload(payload)) return
        const delta = stringField(payload, 'delta')
        if (delta === undefined || delta.length === 0) return
        this.#responses.trackResponse(payload)
        const key = transcriptKey(payload)
        setBoundedMapEntry(this.#transcriptDeltas, key, `${this.#transcriptDeltas.get(key) ?? ''}${delta}`, MAX_TRACKED_MAP_SIZE)
        const origin = this.input.skydive ? pickDefined({ responseId: stringField(payload, 'response_id') }) : {}
        if (this.#beginAssistantTurn(payload)) {
          this.events.onEvent({ type: 'turn.created', turn: { role: 'assistant', transcript: delta }, ...origin })
        } else {
          this.events.onEvent({ type: 'turn.delta', delta, ...origin })
        }
        return
      }
      case 'response.audio_transcript.done':
      case 'response.output_audio_transcript.done': {
        if (this.#responses.isCancelledPayload(payload)) return
        const key = transcriptKey(payload)
        const transcript = stringField(payload, 'transcript') ?? this.#transcriptDeltas.get(key) ?? ''
        this.#transcriptDeltas.delete(key)
        this.#responses.trackResponse(payload)
        const responseId = stringField(payload, 'response_id')
        if (responseId !== undefined) addBoundedSetEntry(this.#completedResponses, responseId, MAX_DEDUP_SET_SIZE)
        if (transcript.length === 0) return
        this.#emitCompletedTranscript(this.#beginAssistantTurn(payload), transcript, responseId)
        return
      }
      case 'response.audio.delta':
      case 'response.output_audio.delta': {
        if (this.#responses.isCancelledPayload(payload)) return
        const delta = stringField(payload, 'delta')
        if (delta === undefined || delta.length === 0) return
        this.#responses.trackResponse(payload)
        this.events.onAudio?.(Buffer.from(delta, 'base64'), stringField(payload, 'response_id'))
        return
      }
      case 'response.function_call_arguments.done':
        this.#handleFunctionCall(payload)
        return
      case 'response.done':
        this.#handleResponseDone(payload)
        return
      case 'error': {
        const providerCode = wireErrorField(payload, 'code')
        const errorType = wireErrorField(payload, 'type')
        const errorParam = wireErrorField(payload, 'param')
        const tags = `code=${safeWireTag(providerCode)} type=${safeWireTag(errorType)} param=${safeWireTag(errorParam)}`
        if (!this.#sessionStarted || this.#settleConnect !== undefined) {
          const failure = aliyunProviderFailure(providerCode, undefined, 'Aliyun rejected the realtime session configuration.')
          console.warn(`[avenlo-voice] aliyun wire error started=false ${tags}`)
          this.#settleConnect?.(failure)
          return
        }
        const message = wireErrorMessage(payload)
        if (isBenignCancelError(providerCode, message)) {
          console.log(`[avenlo-voice] aliyun benign cancel error ${tags}`)
          if (this.#responses.handleBenignCancelError()) this.#flushPendingSpeakable()
          return
        }
        if (isBusyResponseError(providerCode, message)) {
          if (this.#responses.handleBusyResponseError() === 'schedule_retry') {
            this.#scheduleSpeakableRetry()
          }
          return
        }
        if (/unknown function call id|function call.*not found/i.test(message)) {
          this.#pendingFunctionCalls.clear()
          return
        }
        const failure = aliyunProviderFailure(providerCode, undefined, 'Aliyun realtime voice service returned an error.')
        console.warn(`[avenlo-voice] aliyun wire error started=true ${tags}`)
        this.events.onEvent({
          type: 'error', message: failure.message,
          ...(failure.code === undefined ? {} : { code: failure.code }),
        })
        return
      }
      default:
        return
    }
  }

  #confirmSession(): void {
    const wasStarted = this.#sessionStarted
    this.#sessionStarted = true
    this.#reconnect.markConnected()
    this.events.onEvent({ type: wasStarted ? 'session.updated' : 'session.started', session: { id: this.callId } })
    const settle = this.#settleConnect
    this.#settleConnect = undefined
    settle?.()
    if (wasStarted && this.#reconnectAudioQueue.length > 0) {
      void this.#flushReconnectAudio()
    }
  }

  #enqueueReconnectAudio(pcm16: Buffer): void {
    const MAX_RECONNECT_AUDIO_BYTES = 96_000
    const copy = Buffer.from(pcm16)
    this.#reconnectAudioQueue.push(copy)
    this.#reconnectAudioBytes += copy.length
    while (this.#reconnectAudioBytes > MAX_RECONNECT_AUDIO_BYTES && this.#reconnectAudioQueue.length > 1) {
      const dropped = this.#reconnectAudioQueue.shift()
      if (dropped !== undefined) this.#reconnectAudioBytes -= dropped.length
    }
  }

  #clearReconnectAudioQueue(): void {
    this.#reconnectAudioQueue.length = 0
    this.#reconnectAudioBytes = 0
  }

  async #flushReconnectAudio(): Promise<void> {
    const queued = this.#reconnectAudioQueue.splice(0)
    this.#reconnectAudioBytes = 0
    if (this.input.skydive) return
    for (const chunk of queued) {
      if (this.#closed || this.#reconnect.phase !== 'idle') return
      try {
        await this.sendAudio(chunk)
      } catch {
        return
      }
    }
  }

  #effectiveVoice(): string {
    const configured = this.config.voiceId?.trim()
    if (configured) return configured
    const requested = this.input.voice.trim()
    if (
      !this.transcriptionOnly
      && ((ALIYUN_TTS_SYSTEM_VOICES as readonly string[]).includes(requested) || requested.startsWith('cosyvoice-'))
    ) {
      return QWEN_OMNI_DEFAULT_VOICE
    }
    return requested
  }

  #isClosed(): boolean {
    return this.#closed
  }

  #sendCancelBestEffort(responseId?: string): void {
    void this.#send(buildAliyunResponseCancel(responseId)).catch((error: unknown) => {
      console.warn(`[avenlo-voice] aliyun response.cancel failed: ${asError(error).message}`)
    })
  }

  #scheduleSpeakableRetry(): void {
    this.#responses.scheduleSpeakableRetry({
      isClosed: () => this.#isClosed(),
      sendCancel: (stuckId) => { this.#sendCancelBestEffort(stuckId) },
      flushPending: () => { this.#flushPendingSpeakable() },
    })
  }

  async #dispatchCreateSlot(
    incrementBusy: boolean,
    frames: readonly UnknownRecord[],
    onError: (error: unknown) => void,
  ): Promise<void> {
    const slot = this.#responses.beginCreateSlot(incrementBusy)
    try {
      await this.#sendFrames(frames)
    } catch (error) {
      this.#responses.rollbackCreateSlot(slot)
      onError(error)
    }
  }

  #flushPendingSpeakable(): void {
    if (this.#isClosed() || !this.#responses.consumePendingSpeakable()) return
    void this.#dispatchCreateSlot(true, [buildAliyunResponseCreate()], (error) => {
      if (!this.#isClosed()) this.events.onEvent({ type: 'error', message: briefErrorMessage(error) })
    })
  }

  #emitCompletedTranscript(startedTurn: boolean, transcript: string, responseId?: string): void {
    const origin = this.input.skydive ? pickDefined({ responseId }) : {}
    if (startedTurn) this.events.onEvent({ type: 'turn.created', turn: { role: 'assistant', transcript }, ...origin })
    this.events.onEvent({ type: 'turn.done', turn: { role: 'assistant', transcript }, ...origin })
  }

  /** Records the first transcript fragment of a response; true when it opened the turn. */
  #beginAssistantTurn(payload: UnknownRecord): boolean {
    const key = transcriptKey(payload)
    if (this.#assistantTurns.has(key)) return false
    addBoundedSetEntry(this.#assistantTurns, key, MAX_DEDUP_SET_SIZE)
    return true
  }

  #handleFunctionCall(payload: UnknownRecord): void {
    if (this.#responses.isCancelledPayload(payload)) return
    const callId = stringField(payload, 'call_id')
    if (callId === undefined || callId.length === 0) return
    if (stringField(payload, 'name') === ALIYUN_VOICE_END_CALL_TOOL) {
      if (this.#acknowledgedCalls.has(callId)) return
      addBoundedSetEntry(this.#acknowledgedCalls, callId, MAX_DEDUP_SET_SIZE)
      this.events.onEndCallRequested?.(callId, functionCallText(payload.arguments) || 'user_requested')
      this.#send(buildAliyunFunctionCallOutput(callId, '{"status":"hanging_up"}')).catch((error: unknown) => {
        console.warn(`[avenlo-voice] end-call function_call_output failed: ${asError(error).message}`)
      })
      return
    }
    // Skydive accepts the provider's final speech item only. Never schedule the model's paraphrase.
    if (!this.input.skydive) {
      this.events.onEvent({
        type: 'delegation.created',
        item: { type: 'delegation', target: 'client', id: callId, content: [{ type: 'input_text', text: functionCallText(payload.arguments) }] },
      })
    }
    // The function-call item is committed with its response; acknowledge only
    // after response.done, otherwise the server rejects an unknown call id.
    const responseId = stringField(payload, 'response_id') ?? this.#responses.currentVisibleResponseId()
    if (responseId === undefined) return
    const pending = this.#pendingFunctionCalls.get(responseId) ?? []
    if (pending.includes(callId) || this.#acknowledgedCalls.has(callId)) return
    pending.push(callId)
    setBoundedMapEntry(this.#pendingFunctionCalls, responseId, pending, MAX_TRACKED_MAP_SIZE)
  }

  /** Acknowledge tool calls once their response is committed; cancelled turns drop them. */
  #flushFunctionCalls(responseId: string | undefined, response: UnknownRecord | undefined, wasCancelled: boolean): void {
    const status = response === undefined ? undefined : stringField(response, 'status')
    const cancelled = wasCancelled || status === 'cancelled' || status === 'failed' || status === 'incomplete'
    const ids = responseId === undefined ? [] : this.#pendingFunctionCalls.get(responseId) ?? []
    if (responseId !== undefined) this.#pendingFunctionCalls.delete(responseId)
    if (cancelled) return
    for (const callId of ids) {
      if (this.#acknowledgedCalls.has(callId)) continue
      addBoundedSetEntry(this.#acknowledgedCalls, callId, MAX_DEDUP_SET_SIZE)
      const output = this.input.skydive ? '{"status":"proposal_only","action_dispatched":false}' : undefined
      this.#send(buildAliyunFunctionCallOutput(callId, output)).catch((error: unknown) => {
        console.warn(`[avenlo-voice] function_call_output failed: ${asError(error).message}`)
      })
    }
  }

  #handleResponseDone(payload: UnknownRecord): void {
    const response = asPlainRecord(payload.response)
    const responseId = response === undefined ? undefined : stringField(response, 'id')
    const status = response === undefined ? undefined : stringField(response, 'status')
    const { wasCancelled, shouldFlushPending } = this.#responses.handleResponseDone(responseId, status)
    this.#flushFunctionCalls(responseId, response, wasCancelled)
    const metrics = usageFromResponse(response)
    if (metrics.length > 0) {
      this.events.onEvent({ type: 'session.usage.updated', metrics })
    }
    const isClientResponse = responseId !== undefined && this.#clientResponseIds.delete(responseId)
    const boundSpeech = responseId !== undefined ? this.#responseSpeechItems.get(responseId) : undefined
    if (responseId !== undefined) this.#responseSpeechItems.delete(responseId)
    const attributedItemId = isClientResponse
      ? undefined
      : (boundSpeech !== undefined ? boundSpeech.itemId : (wasCancelled ? undefined : this.#speechItemId))
    if (!wasCancelled) this.events.onProviderResponseEnded?.(false, attributedItemId)
    else if (!isClientResponse && attributedItemId !== undefined) this.events.onProviderResponseEnded?.(false, attributedItemId, true)
    if (!isClientResponse && attributedItemId !== undefined && attributedItemId === this.#speechItemId
      && (boundSpeech === undefined || boundSpeech.speechSeq === this.#speechSeq)) {
      this.#speechResponseEnded = true
      if (this.#speechAsrCompleted) {
        addBoundedSetEntry(this.#completedSpeechItems, attributedItemId, MAX_DEDUP_SET_SIZE)
        this.#speechItemId = undefined
      }
    }
    if (shouldFlushPending) this.#flushPendingSpeakable()
    if (responseId === undefined) return
    const accumulated = this.#transcriptDeltas.get(responseId)
    this.#transcriptDeltas.delete(responseId)
    const transcriptCompleted = this.#completedResponses.delete(responseId)
    const turnStarted = this.#assistantTurns.delete(responseId)
    if (transcriptCompleted || wasCancelled) return
    const fromOutput = transcriptFromResponse(response)
    const transcript = fromOutput
      ?? (accumulated !== undefined && accumulated.trim().length > 0 ? accumulated : undefined)
    if (transcript === undefined) return
    this.#emitCompletedTranscript(!turnStarted, transcript, responseId)
  }
}
