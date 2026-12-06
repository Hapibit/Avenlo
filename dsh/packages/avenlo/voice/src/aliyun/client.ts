import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import type { RawData } from 'ws'
import { closeWebSocket } from '../socket-close.js'
import { aliyunProviderFailure, aliyunSocketFailure, LiveVoiceError } from '../failure.js'
import {
  parseUsageMetrics,
  type LiveClientMessage,
  type LiveUsageMetric,
} from '../protocol.js'
import type {
  VoiceProvider,
  VoiceProviderEvents,
  VoiceProviderSession,
  VoiceProviderStart,
  VoiceProviderStatus,
} from '../provider/types.js'
import { aliyunWorkspaceHeaders, resolveAliyunConfig, type AliyunConfig } from './config.js'
import { ALIYUN_TTS_SYSTEM_VOICES, QWEN_OMNI_DEFAULT_VOICE } from './voices-catalog.js'
import {
  aliyunRealtimeUrl,
  buildAliyunFunctionCallOutput,
  buildAliyunInputAudioAppend,
  buildAliyunResponseCancel,
  buildAliyunResponseCreate,
  buildAliyunSessionUpdate,
  buildAliyunTextMessage,
} from './protocol.js'

const CONNECT_TIMEOUT_MS = 10_000
const RETRY_CANCEL_WAIT_MS = 200
const MAX_DEDUP_SET_SIZE = 128
const MAX_TRACKED_MAP_SIZE = 64

type UnknownRecord = Record<string, unknown>

type ClientResponseSlot = { readonly seq: number; id: string | undefined; cancelled: boolean }

type PendingSpeakableRetry = {
  timer?: ReturnType<typeof setTimeout>
  cancelTimer?: ReturnType<typeof setTimeout>
  waitingCancelId?: string
}

function addBoundedSet(set: Set<string>, value: string, maxSize = MAX_DEDUP_SET_SIZE): void {
  set.add(value)
  while (set.size > maxSize) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

function setBoundedMap<V>(map: Map<string, V>, key: string, value: V, maxSize = MAX_TRACKED_MAP_SIZE): void {
  map.set(key, value)
  while (map.size > maxSize) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(record: UnknownRecord, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Aliyun realtime session aborted')
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

function closeSocket(socket: WebSocket): void {
  if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
    socket.close(1000, 'done')
  }
}

function wireErrorMessage(payload: UnknownRecord): string {
  if (typeof payload.message === 'string') return payload.message
  const error = payload.error
  if (isRecord(error) && typeof error.message === 'string') return error.message
  if (typeof error === 'string' && error.length > 0) return error
  if (error !== undefined) {
    try {
      const serialized: unknown = JSON.stringify(error)
      return typeof serialized === 'string' ? serialized : 'Aliyun realtime error'
    } catch {
      return 'Aliyun realtime error'
    }
  }
  return 'Aliyun realtime error'
}

function wireErrorField(payload: UnknownRecord, key: 'code' | 'type' | 'param'): string | undefined {
  const error = payload.error
  if (isRecord(error)) {
    const nested = stringField(error, key)
    if (nested !== undefined && nested.length > 0) return nested
  }
  const top = stringField(payload, key)
  return top !== undefined && top.length > 0 ? top : undefined
}

function safeWireTag(value: string | undefined): string {
  if (value === undefined || value.length === 0) return 'none'
  const cleaned = value.replace(/[^A-Za-z0-9_.:-]/gu, '_').slice(0, 64)
  return cleaned.length > 0 ? cleaned : 'none'
}

function isBenignCancelError(code: string | undefined, message: string): boolean {
  return code === 'response_cancel_not_active'
    || /cancelled by new input|response_cancel_not_active|no active response|cancellation failed/i.test(message)
}

function isBusyResponseError(code: string | undefined, message: string): boolean {
  return code === 'conversation_already_has_active_response'
    || code === 'response_already_in_progress'
    || /already has an active response|response_already_in_progress/i.test(message)
}

/** Text carried by a function call, tolerating string or object arguments. */
function functionCallText(value: unknown): string {
  if (typeof value === 'string') {
    if (value.length === 0) return ''
    let parsed: unknown
    try {
      parsed = JSON.parse(value)
    } catch {
      return value
    }
    if (isRecord(parsed)) {
      const text = stringField(parsed, 'text')
      if (text !== undefined && text.trim().length > 0) return text
      const request = stringField(parsed, 'request')
      if (request !== undefined && request.trim().length > 0) return request
    }
    return value
  }
  if (isRecord(value)) {
    const text = stringField(value, 'text')
    if (text !== undefined && text.trim().length > 0) return text
    const request = stringField(value, 'request')
    if (request !== undefined && request.trim().length > 0) return request
  }
  return ''
}

function transcriptFromResponse(response: UnknownRecord | undefined): string | undefined {
  if (!response) return undefined
  const output = response.output
  if (!Array.isArray(output)) return undefined
  const parts: string[] = []
  for (const item of output) {
    if (!isRecord(item)) continue
    if (!Array.isArray(item.content)) continue
    for (const content of item.content) {
      if (!isRecord(content)) continue
      const transcript = stringField(content, 'transcript')
      if (transcript !== undefined && transcript.trim().length > 0) parts.push(transcript.trim())
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

function usageFromResponse(response: UnknownRecord | undefined): LiveUsageMetric[] {
  if (!response || !isRecord(response.usage)) return []
  return parseUsageMetrics({ usage: response.usage })
}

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
    private readonly options: { transcriptionOnly?: boolean; allowLoopback?: boolean } = {},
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
  #closed = false
  #lastSocketError: string | undefined
  #nextSlotSeq = 0
  readonly #unclaimedCreates: ClientResponseSlot[] = []
  #currentRequest: ClientResponseSlot | undefined
  readonly #liveServerResponses = new Map<string, { slot?: ClientResponseSlot; cancelled: boolean }>()
  #suppressUnsolicitedCreates = false
  #speechItemId: string | undefined
  #lastSentSpeakable = false
  #busyAttempts = 0
  #pendingSpeakable: PendingSpeakableRetry | undefined
  readonly #cancelledResponseIds = new Set<string>()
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
        const text = message.content.map(part => part.text).join('\n')
        if (message.channel === 'commentary') {
          await this.#send(buildAliyunTextMessage(text))
          return
        }
        if (this.#isServerBusy() || this.#pendingSpeakable !== undefined) {
          this.#busyAttempts = 0
          await this.#send(buildAliyunTextMessage(text))
          if (!this.#isClosed()) this.#scheduleSpeakableRetry()
          return
        }
        this.#clearPendingSpeakable()
        this.#busyAttempts = 0
        this.#suppressUnsolicitedCreates = false
        const slot: ClientResponseSlot = { seq: ++this.#nextSlotSeq, id: undefined, cancelled: false }
        this.#unclaimedCreates.push(slot)
        this.#currentRequest = slot
        this.#lastSentSpeakable = true
        try {
          await this.#sendFrames([buildAliyunTextMessage(text), buildAliyunResponseCreate()])
        } catch (error) {
          this.#removeUnclaimedSlot(slot)
          if (this.#currentRequest === slot) {
            this.#currentRequest = undefined
            this.#lastSentSpeakable = false
          }
          throw error
        }
        return
      }
      case 'session.update': {
        if (this.#isClosed() || !this.#sessionStarted) return
        const voice = this.#effectiveVoice()
        await this.#send(buildAliyunSessionUpdate({
          instructions: message.session.instructions,
          ...(voice ? { voice } : {}),
          transcriptionOnly: this.transcriptionOnly,
        }))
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
    await this.#send(buildAliyunInputAudioAppend(pcm16.toString('base64')))
  }

  async cancelSpeech(): Promise<void> {
    const hasResponseToCancel = this.#isServerBusy()
      || this.#unclaimedCreates.some(slot => !slot.cancelled)
    const cancelledId = this.#cancelInFlightResponses(true)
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
    this.#cancelInFlightResponses(true)
    this.#unclaimedCreates.length = 0
    this.#liveServerResponses.clear()
    this.#cancelledResponseIds.clear()
    this.#pendingFunctionCalls.clear()
    this.#acknowledgedCalls.clear()
    this.#completedResponses.clear()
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

    const socket = new WebSocket(this.url, {
      headers: { Authorization: `Bearer ${this.config.apiKey}`, ...aliyunWorkspaceHeaders(this.config.workspaceId) },
    })
    this.#socket = socket

    await new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        if (this.#settleConnect === finish) this.#settleConnect = undefined
        if (error) reject(error)
        else resolve()
      }
      const timeout = setTimeout(() => {
        finish(new LiveVoiceError('network', 504, 'Aliyun realtime connection timed out.'))
        closeSocket(socket)
      }, CONNECT_TIMEOUT_MS)
      this.#settleConnect = finish

      socket.on('open', () => {
        this.#socketOpened = true
      })
      socket.on('message', (data) => { this.#handleWire(data) })
      socket.on('error', (error) => {
        const failure = aliyunSocketFailure(
          error,
          'Aliyun realtime connection failed.',
          'Aliyun rejected the realtime WebSocket handshake.',
        )
        this.#lastSocketError = failure.message
        finish(failure)
      })
      socket.on('close', (code) => {
        if (this.#socket === socket) this.#socket = undefined
        this.input.signal.removeEventListener('abort', this.#onAbort)
        const description = `Aliyun realtime session closed (${code})`
        if (!settled) {
          finish(new Error(description))
          return
        }
        if (this.#socketOpened && !this.#closed) {
          this.events.onClose(this.#lastSocketError === undefined ? description : `${description}; ${this.#lastSocketError}`)
        }
      })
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

  #handleWire(data: RawData): void {
    if (this.#closed) return
    let payload: unknown
    try {
      payload = JSON.parse(rawDataToString(data))
    } catch {
      return
    }
    if (!isRecord(payload) || typeof payload.type !== 'string') return
    this.#handleEvent(payload.type, payload)
  }

  #handleEvent(type: string, payload: UnknownRecord): void {
    if (this.transcriptionOnly && type.startsWith('response.')) {
      // DashScope VAD may automatically start a response even on a text-only session.
      if (type === 'response.created') {
        void this.#send(buildAliyunResponseCancel()).catch(() => undefined)
      }
      return
    }
    switch (type) {
      case 'session.created': {
        if (this.#configurationSent || this.#settleConnect === undefined) return
        this.#configurationSent = true
        const voice = this.#effectiveVoice()
        void this.#send(buildAliyunSessionUpdate({
          instructions: this.input.instructions,
          ...(voice ? { voice } : {}),
          transcriptionOnly: this.transcriptionOnly,
        })).catch(() => {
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
        const text = stringField(payload, 'text') ?? ''
        const stash = stringField(payload, 'stash') ?? ''
        const partial = `${text}${stash}`.trim()
        if (partial.length > 0) {
          if (this.transcriptionOnly) {
            const itemId = stringField(payload, 'item_id')
            if (itemId) this.events.onSpeechProgress?.(itemId)
          } else {
            this.events.onEvent({ type: 'input_transcript.added', item: { text: partial } })
          }
        }
        return
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const transcript = stringField(payload, 'transcript')
        const itemId = stringField(payload, 'item_id')
        if (this.transcriptionOnly && !itemId) return
        if (transcript !== undefined && transcript.length > 0) {
          this.events.onEvent({ type: 'input_transcript.added', item: { text: transcript } })
          this.events.onFinalTranscript?.(itemId ?? randomUUID(), transcript)
        }
        return
      }
      case 'input_audio_buffer.speech_started':
        console.log(`[avenlo-voice] +${Date.now() - this.#t0}ms speech_started`)
        this.#speechItemId = stringField(payload, 'item_id')
        this.#cancelInFlightResponses(true)
        this.events.onEvent({ type: 'user.speech.started', ...(this.#speechItemId === undefined ? {} : { itemId: this.#speechItemId }) })
        return
      case 'input_audio_buffer.speech_stopped': {
        const itemId = stringField(payload, 'item_id')
        if (itemId !== undefined && this.#speechItemId !== undefined && itemId !== this.#speechItemId) return
        console.log(`[avenlo-voice] +${Date.now() - this.#t0}ms speech_stopped`)
        this.#suppressUnsolicitedCreates = false
        this.events.onSpeechStopped?.(itemId)
        return
      }
      case 'response.created': {
        const response = isRecord(payload.response) ? payload.response : undefined
        const id = response === undefined ? undefined : stringField(response, 'id')
        if (!id) return
        const slot = this.#unclaimedCreates.shift()
        if (slot !== undefined) slot.id = id
        const shouldCancel = this.#cancelledResponseIds.has(id)
          || (slot !== undefined ? slot.cancelled : this.#suppressUnsolicitedCreates)
        if (shouldCancel) {
          this.#markCancelledResponse(id)
          this.#liveServerResponses.set(id, { ...(slot ? { slot } : {}), cancelled: true })
          if (slot !== undefined && this.#currentRequest === slot) {
            this.#currentRequest = undefined
          }
          void this.#send(buildAliyunResponseCancel(id)).catch(() => undefined)
          return
        }
        this.#liveServerResponses.set(id, { ...(slot ? { slot } : {}), cancelled: false })
        return
      }
      case 'response.audio_transcript.delta':
      case 'response.output_audio_transcript.delta': {
        if (this.#isCancelledPayload(payload)) return
        const delta = stringField(payload, 'delta')
        if (delta === undefined || delta.length === 0) return
        this.#trackResponse(payload)
        const key = transcriptKey(payload)
        setBoundedMap(this.#transcriptDeltas, key, `${this.#transcriptDeltas.get(key) ?? ''}${delta}`)
        // The shared transcript model has no explicit turn boundary: the first
        // assistant fragment opens the turn and closes the open user turn.
        if (this.#beginAssistantTurn(payload)) {
          this.events.onEvent({ type: 'turn.created', turn: { role: 'assistant', transcript: delta } })
        } else {
          this.events.onEvent({ type: 'turn.delta', delta })
        }
        return
      }
      case 'response.audio_transcript.done':
      case 'response.output_audio_transcript.done': {
        if (this.#isCancelledPayload(payload)) return
        const key = transcriptKey(payload)
        const transcript = stringField(payload, 'transcript') ?? this.#transcriptDeltas.get(key) ?? ''
        this.#transcriptDeltas.delete(key)
        this.#trackResponse(payload)
        const responseId = stringField(payload, 'response_id')
        if (responseId !== undefined) addBoundedSet(this.#completedResponses, responseId)
        if (transcript.length === 0) return
        if (this.#beginAssistantTurn(payload)) {
          this.events.onEvent({ type: 'turn.created', turn: { role: 'assistant', transcript } })
        }
        this.events.onEvent({ type: 'turn.done', turn: { role: 'assistant', transcript } })
        return
      }
      case 'response.audio.delta':
      case 'response.output_audio.delta': {
        if (this.#isCancelledPayload(payload)) return
        const delta = stringField(payload, 'delta')
        if (delta === undefined || delta.length === 0) return
        this.#trackResponse(payload)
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
        if (!this.#sessionStarted) {
          const failure = aliyunProviderFailure(providerCode, undefined, 'Aliyun rejected the realtime session configuration.')
          console.warn(`[avenlo-voice] aliyun wire error started=false ${tags}`)
          this.#settleConnect?.(failure)
          return
        }
        const message = wireErrorMessage(payload)
        if (isBenignCancelError(providerCode, message)) {
          console.log(`[avenlo-voice] aliyun benign cancel error ${tags}`)
          const cancelledIdx = this.#unclaimedCreates.findIndex(slot => slot.cancelled)
          if (cancelledIdx >= 0) this.#unclaimedCreates.splice(cancelledIdx, 1)
          if (!this.#isServerBusy()) this.#flushPendingSpeakable()
          return
        }
        if (isBusyResponseError(providerCode, message)) {
          if (this.#currentRequest !== undefined && this.#currentRequest.id === undefined) {
            this.#removeUnclaimedSlot(this.#currentRequest)
            this.#currentRequest = undefined
          }
          if (this.#pendingSpeakable !== undefined) {
            if (this.#busyAttempts >= 2) this.#skipBusyResponse()
            return
          }
          if (this.#lastSentSpeakable) {
            this.#lastSentSpeakable = false
            if (this.#busyAttempts < 2) {
              this.#scheduleSpeakableRetry()
              return
            }
            this.#skipBusyResponse()
            return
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
    if (this.#sessionStarted) return
    this.#sessionStarted = true
    this.events.onEvent({ type: 'session.started', session: { id: this.callId } })
    const settle = this.#settleConnect
    this.#settleConnect = undefined
    settle?.()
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

  #isServerBusy(): boolean {
    if (this.#currentRequest !== undefined) return true
    for (const entry of this.#liveServerResponses.values()) {
      if (!entry.cancelled) return true
    }
    return false
  }

  #currentVisibleResponseId(): string | undefined {
    return this.#currentRequest?.id
      ?? [...this.#liveServerResponses.entries()].reverse().find(([, entry]) => !entry.cancelled)?.[0]
  }

  #removeUnclaimedSlot(target: ClientResponseSlot): void {
    const index = this.#unclaimedCreates.indexOf(target)
    if (index >= 0) this.#unclaimedCreates.splice(index, 1)
  }

  #cancelInFlightResponses(suppressUnsolicited: boolean): string | undefined {
    const cancelledId = this.#currentVisibleResponseId()
    if (this.#currentRequest !== undefined) {
      this.#currentRequest.cancelled = true
      this.#markCancelledResponse(this.#currentRequest.id)
    }
    for (const slot of this.#unclaimedCreates) {
      slot.cancelled = true
      this.#markCancelledResponse(slot.id)
    }
    for (const [id, entry] of this.#liveServerResponses) {
      if (!entry.cancelled) entry.cancelled = true
      if (entry.slot !== undefined) entry.slot.cancelled = true
      this.#markCancelledResponse(id)
    }
    if (suppressUnsolicited) this.#suppressUnsolicitedCreates = true
    this.#currentRequest = undefined
    this.#lastSentSpeakable = false
    this.#busyAttempts = 0
    this.#clearPendingSpeakable()
    return cancelledId
  }

  #trackResponse(payload: UnknownRecord): void {
    const id = stringField(payload, 'response_id')
    if (id === undefined || id.length === 0) return
    if (this.#cancelledResponseIds.has(id)) return
    if (this.#suppressUnsolicitedCreates && this.#currentRequest === undefined) return
    if (!this.#liveServerResponses.has(id)) {
      this.#liveServerResponses.set(id, { cancelled: false })
    }
  }

  #isCancelledPayload(payload: UnknownRecord): boolean {
    const id = stringField(payload, 'response_id')
    if (id !== undefined) {
      if (this.#cancelledResponseIds.has(id) || this.#liveServerResponses.get(id)?.cancelled === true) {
        return true
      }
      return this.#suppressUnsolicitedCreates
        && this.#currentRequest === undefined
        && !this.#liveServerResponses.has(id)
    }
    if (this.#suppressUnsolicitedCreates && this.#currentRequest === undefined) return true
    if (this.#currentRequest !== undefined) {
      return this.#currentRequest.cancelled
        || (this.#currentRequest.id !== undefined && this.#cancelledResponseIds.has(this.#currentRequest.id))
    }
    return this.#liveServerResponses.size > 0 && !this.#isServerBusy()
  }

  #markCancelledResponse(responseId: string | undefined): void {
    if (responseId === undefined || responseId.length === 0) return
    this.#cancelledResponseIds.add(responseId)
    while (this.#cancelledResponseIds.size > 32) {
      const oldest = this.#cancelledResponseIds.values().next().value
      if (oldest === undefined) break
      this.#cancelledResponseIds.delete(oldest)
    }
  }

  #clearPendingSpeakable(): void {
    const pending = this.#pendingSpeakable
    if (pending === undefined) return
    this.#pendingSpeakable = undefined
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    if (pending.cancelTimer !== undefined) clearTimeout(pending.cancelTimer)
  }

  #skipBusyResponse(): void {
    this.#clearPendingSpeakable()
    this.#lastSentSpeakable = false
    this.#busyAttempts = 0
    console.warn('[avenlo-voice] Omni response remained busy after retries; keeping the call open')
  }

  #scheduleSpeakableRetry(): void {
    this.#clearPendingSpeakable()
    const entry: PendingSpeakableRetry = {}
    entry.timer = setTimeout(() => {
      if (this.#pendingSpeakable !== entry || this.#isClosed()) return
      entry.timer = undefined
      const stuckId = this.#currentVisibleResponseId()
      if (this.#currentRequest !== undefined) {
        this.#currentRequest.cancelled = true
        this.#markCancelledResponse(this.#currentRequest.id)
        this.#currentRequest = undefined
      }
      for (const slot of this.#unclaimedCreates) {
        slot.cancelled = true
        this.#markCancelledResponse(slot.id)
      }
      this.#unclaimedCreates.length = 0
      for (const [id, live] of this.#liveServerResponses) {
        live.cancelled = true
        if (live.slot !== undefined) live.slot.cancelled = true
        this.#markCancelledResponse(id)
      }
      this.#liveServerResponses.clear()
      if (stuckId !== undefined) {
        entry.waitingCancelId = stuckId
        entry.cancelTimer = setTimeout(() => {
          if (this.#pendingSpeakable !== entry || this.#isClosed()) return
          entry.cancelTimer = undefined
          entry.waitingCancelId = undefined
          this.#flushPendingSpeakable()
        }, RETRY_CANCEL_WAIT_MS)
        void this.#send(buildAliyunResponseCancel(stuckId)).catch(() => undefined)
        return
      }
      this.#flushPendingSpeakable()
    }, 1500)
    this.#pendingSpeakable = entry
  }

  #flushPendingSpeakable(): void {
    const pending = this.#pendingSpeakable
    if (pending === undefined || this.#isClosed() || this.#isServerBusy()) return
    this.#clearPendingSpeakable()
    this.#suppressUnsolicitedCreates = false
    const slot: ClientResponseSlot = { seq: ++this.#nextSlotSeq, id: undefined, cancelled: false }
    this.#unclaimedCreates.push(slot)
    this.#currentRequest = slot
    this.#lastSentSpeakable = true
    this.#busyAttempts += 1
    void this.#send(buildAliyunResponseCreate()).catch((error: unknown) => {
      this.#removeUnclaimedSlot(slot)
      if (this.#currentRequest === slot) {
        this.#currentRequest = undefined
        this.#lastSentSpeakable = false
      }
      if (!this.#isClosed()) {
        this.events.onEvent({ type: 'error', message: asError(error).message })
      }
    })
  }

  /** Records the first transcript fragment of a response; true when it opened the turn. */
  #beginAssistantTurn(payload: UnknownRecord): boolean {
    const key = transcriptKey(payload)
    if (this.#assistantTurns.has(key)) return false
    addBoundedSet(this.#assistantTurns, key)
    return true
  }

  #handleFunctionCall(payload: UnknownRecord): void {
    if (this.#isCancelledPayload(payload)) return
    const callId = stringField(payload, 'call_id')
    if (callId === undefined || callId.length === 0) return
    const text = functionCallText(payload.arguments)
    this.events.onEvent({
      type: 'delegation.created',
      item: {
        type: 'delegation',
        target: 'client',
        id: callId,
        content: [{ type: 'input_text', text }],
      },
    })
    // The function-call item is committed with its response; acknowledge only
    // after response.done, otherwise the server rejects an unknown call id.
    const responseId = stringField(payload, 'response_id') ?? this.#currentVisibleResponseId()
    if (responseId === undefined) return
    const pending = this.#pendingFunctionCalls.get(responseId) ?? []
    if (pending.includes(callId) || this.#acknowledgedCalls.has(callId)) return
    pending.push(callId)
    setBoundedMap(this.#pendingFunctionCalls, responseId, pending)
  }

  /** Acknowledge tool calls once their response is committed; cancelled turns drop them. */
  #flushFunctionCalls(
    responseId: string | undefined,
    response: UnknownRecord | undefined,
    wasCancelled: boolean,
  ): void {
    const status = response === undefined ? undefined : stringField(response, 'status')
    const cancelled = wasCancelled || status === 'cancelled' || status === 'failed' || status === 'incomplete'
    const ids = responseId === undefined ? [] : this.#pendingFunctionCalls.get(responseId) ?? []
    if (responseId !== undefined) this.#pendingFunctionCalls.delete(responseId)
    if (cancelled) return
    for (const callId of ids) {
      if (this.#acknowledgedCalls.has(callId)) continue
      addBoundedSet(this.#acknowledgedCalls, callId)
      this.#send(buildAliyunFunctionCallOutput(callId)).catch((error: unknown) => {
        console.warn(`[avenlo-voice] function_call_output failed: ${asError(error).message}`)
      })
    }
  }

  #handleResponseDone(payload: UnknownRecord): void {
    const response = isRecord(payload.response) ? payload.response : undefined
    const responseId = response === undefined ? undefined : stringField(response, 'id')
    const liveEntry = responseId === undefined ? undefined : this.#liveServerResponses.get(responseId)
    if (responseId !== undefined) this.#liveServerResponses.delete(responseId)
    const status = response === undefined ? undefined : stringField(response, 'status')
    const wasCancelled = (responseId !== undefined && this.#cancelledResponseIds.has(responseId))
      || liveEntry?.cancelled === true
      || status === 'cancelled'
    this.#flushFunctionCalls(responseId, response, wasCancelled)
    const metrics = usageFromResponse(response)
    if (metrics.length > 0) {
      this.events.onEvent({ type: 'session.usage.updated', metrics })
    }
    if (
      this.#currentRequest !== undefined
      && (
        (responseId !== undefined && this.#currentRequest.id === responseId)
        || (responseId === undefined && this.#currentRequest.id === undefined)
      )
    ) {
      if (responseId === undefined) this.#removeUnclaimedSlot(this.#currentRequest)
      this.#currentRequest = undefined
    }
    if (!this.#isServerBusy()) {
      if (this.#pendingSpeakable !== undefined) {
        const waitingId = this.#pendingSpeakable.waitingCancelId
        if (waitingId === undefined || responseId === undefined || responseId === waitingId) {
          this.#flushPendingSpeakable()
        }
      } else {
        this.#lastSentSpeakable = false
        this.#busyAttempts = 0
      }
    }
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
    if (!turnStarted) {
      this.events.onEvent({ type: 'turn.created', turn: { role: 'assistant', transcript } })
    }
    this.events.onEvent({ type: 'turn.done', turn: { role: 'assistant', transcript } })
  }
}

function transcriptKey(payload: UnknownRecord): string {
  return stringField(payload, 'response_id') ?? stringField(payload, 'item_id') ?? ''
}
