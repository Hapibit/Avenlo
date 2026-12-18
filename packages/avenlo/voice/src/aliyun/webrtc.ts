/**
 * Alibaba Cloud Model Studio WebRTC realtime SDP signaling and `oai-events` DataChannel
 * session adapter for continuous H.264 desktop video + Opus audio streaming.
 * @module @deepseek-ai/dsh-avenlo-voice/src/aliyun/webrtc
 */
import { randomUUID } from 'node:crypto'
import { aliyunProviderFailure, LiveVoiceError } from '../failure.js'
import { addBoundedSetEntry, asPlainRecord, briefErrorMessage, pickDefined, setBoundedMapEntry } from '../host-utils.js'
import type { LiveClientMessage } from '../protocol.js'
import type { SkydiveOmniFastAction, VoiceProviderEvents, VoiceProviderSession, VoiceProviderStart } from '../provider/types.js'
import { aliyunWorkspaceHeaders, type AliyunConfig } from './config.js'
import {
  abortError,
  asError,
  functionCallText,
  isBenignCancelError,
  isBusyResponseError,
  safeWireTag,
  stringField,
  transcriptFromResponse,
  transcriptKey,
  usageFromResponse,
  wireErrorField,
  wireErrorMessage,
  type UnknownRecord,
} from './client-wire-helpers.js'
import {
  ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
  ALIYUN_VOICE_END_CALL_TOOL,
  buildAliyunFunctionCallOutput,
  buildAliyunResponseCancel,
  buildAliyunResponseCreate,
  buildAliyunSessionUpdate,
  buildAliyunTextMessage,
} from './protocol.js'
import { AliyunResponseTracker } from './response-tracker.js'
import { ALIYUN_TTS_SYSTEM_VOICES, QWEN_OMNI_DEFAULT_VOICE } from './voices-catalog.js'

const SDP_EXCHANGE_TIMEOUT_MS = 10_000
const MAX_OFFER_SDP_BYTES = 64 * 1024
const MAX_ANSWER_SDP_BYTES = 128 * 1024
const MAX_DEDUP_SET_SIZE = 128
const MAX_TRACKED_MAP_SIZE = 64
const MAX_QUEUED_OUTBOUND_EVENTS = 64

/**
 * Validate a client-submitted WebRTC Offer SDP string before proxying to Model Studio.
 * @param raw - Untrusted `offerSdp` input from the HTTP route.
 * @returns Sanitized Offer SDP string, or `undefined` when malformed or oversized.
 */
export function validateOfferSdp(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0 || Buffer.byteLength(trimmed, 'utf8') > MAX_OFFER_SDP_BYTES) return undefined
  if (trimmed.includes('\0') || !trimmed.startsWith('v=0')) return undefined
  if (!/\r?\nm=(?:audio|video)\s+/u.test(trimmed)) return undefined
  return `${trimmed}\r\n`
}

/**
 * Check whether an SDP document advertises an H.264 video codec inside an `m=video` media section.
 * @param sdp - Offer or Answer SDP string.
 * @returns `true` when an `m=video` section contains an `H264` `a=rtpmap` entry.
 */
export function sdpContainsVideoH264(sdp: string): boolean {
  const sections = sdp.split(/\r?\n(?=m=)/u)
  const videoSection = sections.find(section => section.startsWith('m=video '))
  return videoSection !== undefined && /\ba=rtpmap:\d+\s+H264\/\d+/iu.test(videoSection)
}

/** Options for server-side Alibaba Cloud Model Studio WebRTC SDP exchange. */
export interface AliyunWebRtcSdpExchangeInput {
  readonly url: string
  readonly apiKey: string
  readonly workspaceId?: string
  readonly offerSdp: string
  readonly signal: AbortSignal
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}

/**
 * Proxy a client WebRTC Offer SDP to Alibaba Cloud Model Studio `/api/v1/webrtc/realtime`
 * with server-side Bearer authentication so API keys never reach browser/Electron code.
 * @param input - Validated endpoint URL, server credentials, Offer SDP, and abort signal.
 * @returns Server Answer SDP string ready for `RTCPeerConnection.setRemoteDescription`.
 */
export async function exchangeAliyunWebRtcSdp(input: AliyunWebRtcSdpExchangeInput): Promise<string> {
  input.signal.throwIfAborted()
  const fetchFn = input.fetchImpl ?? globalThis.fetch
  const timeoutMs = input.timeoutMs ?? SDP_EXCHANGE_TIMEOUT_MS
  const controller = new AbortController()
  const onAbort = (): void => { controller.abort(input.signal.reason) }
  input.signal.addEventListener('abort', onAbort, { once: true })
  const timeoutState = { timedOut: false }
  const timer = setTimeout(() => {
    timeoutState.timedOut = true
    controller.abort(new Error('Aliyun WebRTC SDP negotiation timed out'))
  }, timeoutMs)
  timer.unref()
  try {
    const response = await fetchFn(input.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.apiKey}`,
        'Content-Type': 'application/sdp',
        Accept: 'application/sdp',
        ...aliyunWorkspaceHeaders(input.workspaceId),
      },
      body: input.offerSdp,
      signal: controller.signal,
    })
    const bodyText = await response.text()
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw aliyunProviderFailure(undefined, response.status, 'Aliyun rejected WebRTC realtime authentication.')
      }
      if (response.status === 429) {
        throw new LiveVoiceError('quota', 429, 'Aliyun WebRTC realtime rate limit reached.', response.status)
      }
      throw new LiveVoiceError(
        response.status >= 500 ? 'network' : 'signaling',
        response.status >= 500 ? 502 : 400,
        `Aliyun WebRTC SDP negotiation failed (HTTP ${response.status}).`,
        response.status,
      )
    }
    const answer = bodyText.trim()
    if (!answer.startsWith('v=0') || Buffer.byteLength(answer, 'utf8') > MAX_ANSWER_SDP_BYTES) {
      throw new LiveVoiceError('signaling', 502, 'Aliyun returned an invalid WebRTC Answer SDP.')
    }
    return `${answer}\r\n`
  } catch (error) {
    if (error instanceof LiveVoiceError) throw error
    if (input.signal.aborted) throw abortError(input.signal)
    if (timeoutState.timedOut) {
      throw new LiveVoiceError('network', 504, 'Aliyun WebRTC SDP negotiation timed out.')
    }
    throw new LiveVoiceError('network', 502, `Aliyun WebRTC SDP request failed: ${briefErrorMessage(error)}`)
  } finally {
    clearTimeout(timer)
    input.signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Host-side session adapter for Alibaba Cloud Model Studio WebRTC realtime calls.
 * Audio and continuous H.264 video travel directly over browser/Electron RTP media tracks;
 * `oai-events` DataChannel JSON frames are relayed cleanly through the authenticated Host control bridge
 * so Host keeps full authority over `session.update`, ASR verification, and Skydive tool dispatch.
 */
export class AliyunWebRtcSession implements VoiceProviderSession {
  readonly kind = 'aliyun' as const
  readonly callId: string
  readonly transport = 'aliyun-webrtc' as const
  answer: string | undefined

  #connectPromise: Promise<void> | undefined
  #closePromise: Promise<void> | undefined
  #bridgeSender: ((payload: Record<string, unknown>) => void) | undefined
  #outboundQueue: Record<string, unknown>[] = []
  #dataChannelOpen = false
  #sessionStarted = false
  #configurationSent = false
  #pendingAudioClears = 0
  #clearDeadline: ReturnType<typeof setTimeout> | undefined
  #closed = false
  #closeNotified = false
  #currentInstructions: string
  readonly #responses = new AliyunResponseTracker()
  #speechItemId: string | undefined
  readonly #pendingSpeechItems = new Set<string>()
  #asrPreview = ''
  readonly #pendingFunctionCalls = new Map<string, string[]>()
  readonly #heldFastActionCalls = new Set<string>()
  readonly #fastActionResponses = new Set<string>()
  readonly #acknowledgedCalls = new Set<string>()
  readonly #t0 = Date.now()
  #completedResponses = new Set<string>()
  #assistantTurns = new Set<string>()
  #transcriptDeltas = new Map<string, string>()
  readonly #hasVideoTrack: boolean

  readonly #onAbort = (): void => {
    void this.close().catch(() => {
      console.warn('[avenlo-voice] Aliyun WebRTC transport close remains unconfirmed')
    })
  }

  constructor(
    private readonly config: AliyunConfig,
    private readonly url: string,
    private readonly offerSdp: string,
    private readonly input: VoiceProviderStart,
    private readonly events: VoiceProviderEvents,
    private readonly options: { readonly fetchImpl?: typeof fetch } = {},
  ) {
    this.callId = input.realtimeSessionId
    this.#currentInstructions = input.instructions
    this.#hasVideoTrack = /\r?\nm=video\s+/u.test(offerSdp)
    if (!input.signal.aborted) {
      input.signal.addEventListener('abort', this.#onAbort, { once: true })
    }
  }

  connect(): Promise<void> {
    this.#connectPromise ??= this.#exchangeSdp()
    return this.#connectPromise
  }

  async #exchangeSdp(): Promise<void> {
    if (this.#closed) throw new Error('Aliyun WebRTC realtime session is closed')
    this.answer = await exchangeAliyunWebRtcSdp({
      url: this.url,
      apiKey: this.config.apiKey,
      ...pickDefined({ workspaceId: this.config.workspaceId, fetchImpl: this.options.fetchImpl }),
      offerSdp: this.offerSdp,
      signal: this.input.signal,
    })
  }

  attachWebRtcSender(send: (payload: Record<string, unknown>) => void): () => void {
    if (this.#closed) return () => {}
    this.#bridgeSender = send
    this.#flushOutbound()
    return () => {
      if (this.#bridgeSender === send) {
        this.#bridgeSender = undefined
        this.#dataChannelOpen = false
      }
    }
  }

  handleWebRtcOpen(): void {
    if (this.#closed) return
    this.#dataChannelOpen = true
    this.#flushOutbound()
    // Some gateways expect session.update immediately on DataChannel open if session.created was already missed.
    if (!this.#configurationSent) {
      this.#sendInitialConfiguration()
    }
  }

  handleWebRtcEvent(payload: Record<string, unknown>): void {
    if (this.#closed || typeof payload.type !== 'string') return
    this.#handleEvent(payload.type, payload)
  }

  async send(message: LiveClientMessage): Promise<void> {
    switch (message.type) {
      case 'delegation.context.append':
      case 'session.context.append': {
        if (this.#closed) return
        const text = message.content.map(part => part.text).join('\n')
        if (message.channel === 'commentary') {
          this.#enqueueOutbound(buildAliyunTextMessage(text))
          return
        }
        if (this.#responses.isServerBusy() || this.#responses.hasPendingSpeakable()) {
          this.#responses.resetBusyAttempts()
          this.#enqueueOutbound(buildAliyunTextMessage(text))
          this.#scheduleSpeakableRetry()
          return
        }
        this.#responses.clearPendingSpeakable()
        this.#responses.resetBusyAttempts()
        this.#dispatchCreateSlot(false, [buildAliyunTextMessage(text), buildAliyunResponseCreate()])
        return
      }
      case 'session.update': {
        if (this.#closed || !this.#sessionStarted) return
        this.#currentInstructions = message.session.instructions
        this.#enqueueOutbound(this.#buildSessionUpdate(message.session.instructions, false))
        return
      }
      case 'session.close':
        await this.close()
        return
      default: {
        const unreachable: never = message
        throw new Error(`Unsupported Aliyun WebRTC live message: ${String((unreachable as { type?: unknown }).type)}`)
      }
    }
  }

  /** Audio rides directly over WebRTC RTP tracks; PCM WebSocket frames are unused. */
  sendAudio(): Promise<void> { return Promise.resolve() }

  discardInputAudio(): Promise<void> {
    if (!this.input.skydive || this.#closed) return Promise.resolve()
    this.#asrPreview = ''
    this.#speechItemId = undefined
    this.#pendingSpeechItems.clear()
    if (!this.#dataChannelOpen) return Promise.resolve()
    this.#pendingAudioClears++
    this.#enqueueOutbound({ type: 'input_audio_buffer.clear' })
    if (this.#pendingAudioClears && !this.#clearDeadline) {
      this.#clearDeadline = setTimeout(() => {
        if (this.#pendingAudioClears && !this.#closed) {
          this.#resetInputBarrier()
        }
      }, 1_200)
      this.#clearDeadline.unref()
    }
    return Promise.resolve()
  }

  cancelSpeech(): Promise<void> {
    const hasResponseToCancel = this.#responses.hasActiveResponseToCancel()
    const cancelledId = this.#responses.cancelInFlightResponses(true)
    if (hasResponseToCancel) this.#enqueueOutbound(buildAliyunResponseCancel(cancelledId))
    return Promise.resolve()
  }

  respondToFunctionCall(callId: string, output: string): void {
    if (this.#closed || !callId || this.#acknowledgedCalls.has(callId)) return
    this.#heldFastActionCalls.delete(callId)
    addBoundedSetEntry(this.#acknowledgedCalls, callId, MAX_DEDUP_SET_SIZE)
    this.#enqueueOutbound(buildAliyunFunctionCallOutput(callId, output))
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    const attempt = this.#close()
    this.#closePromise = attempt
    void attempt.catch(() => { if (this.#closePromise === attempt) this.#closePromise = undefined })
    return attempt
  }

  #close(): Promise<void> {
    this.#closed = true
    this.#resetInputBarrier()
    this.#closeNotified = true
    this.#bridgeSender = undefined
    this.#dataChannelOpen = false
    this.#outboundQueue.length = 0
    this.#responses.close()
    this.#pendingFunctionCalls.clear()
    this.#heldFastActionCalls.clear()
    this.#fastActionResponses.clear()
    this.#acknowledgedCalls.clear()
    this.#completedResponses.clear()
    this.#asrPreview = ''
    this.#assistantTurns.clear()
    this.#transcriptDeltas.clear()
    this.input.signal.removeEventListener('abort', this.#onAbort)
    return Promise.resolve()
  }

  #resetInputBarrier(): void {
    clearTimeout(this.#clearDeadline)
    this.#clearDeadline = undefined
    this.#pendingAudioClears = 0
  }

  #buildSessionUpdate(instructions: string, initial: boolean): Record<string, unknown> {
    const voice = this.#effectiveVoice()
    return buildAliyunSessionUpdate({
      instructions,
      ...(voice ? { voice } : {}),
      skydive: this.input.skydive === true,
      webrtc: true,
      // Alibaba Cloud Model Studio requires video.input.representation_compact only on the initial setup.
      webrtcVideo: initial && this.#hasVideoTrack,
      enableFastActions: this.#hasVideoTrack,
    })
  }

  #sendInitialConfiguration(): void {
    if (this.#configurationSent || this.#closed) return
    this.#configurationSent = true
    this.#enqueueOutbound(this.#buildSessionUpdate(this.#currentInstructions, true))
  }

  #enqueueOutbound(payload: Record<string, unknown>): void {
    if (this.#closed) return
    const frame = 'event_id' in payload ? payload : { event_id: `event_${randomUUID()}`, ...payload }
    if (this.#bridgeSender !== undefined && this.#dataChannelOpen) {
      try {
        this.#bridgeSender(frame)
        return
      } catch (error) {
        console.warn(`[avenlo-voice] webrtc relay send failed: ${asError(error).message}`)
      }
    }
    if (this.#outboundQueue.length >= MAX_QUEUED_OUTBOUND_EVENTS) {
      this.#outboundQueue.shift()
    }
    this.#outboundQueue.push(frame)
  }

  #flushOutbound(): void {
    if (this.#closed || !this.#dataChannelOpen || this.#bridgeSender === undefined || this.#outboundQueue.length === 0) {
      return
    }
    const sender = this.#bridgeSender
    const pending = this.#outboundQueue.splice(0)
    for (const frame of pending) {
      try {
        sender(frame)
      } catch (error) {
        console.warn(`[avenlo-voice] webrtc queued relay send failed: ${asError(error).message}`)
        break
      }
    }
  }

  #effectiveVoice(): string {
    const configured = this.config.voiceId?.trim()
    if (configured) return configured
    const requested = this.input.voice.trim()
    if ((ALIYUN_TTS_SYSTEM_VOICES as readonly string[]).includes(requested) || requested.startsWith('cosyvoice-')) {
      return QWEN_OMNI_DEFAULT_VOICE
    }
    return requested
  }

  #confirmSession(): void {
    const wasStarted = this.#sessionStarted
    this.#sessionStarted = true
    this.events.onEvent({ type: wasStarted ? 'session.updated' : 'session.started', session: { id: this.callId } })
  }

  #scheduleSpeakableRetry(): void {
    this.#responses.scheduleSpeakableRetry({
      isClosed: () => this.#closed,
      sendCancel: (stuckId) => { this.#enqueueOutbound(buildAliyunResponseCancel(stuckId)) },
      flushPending: () => { this.#flushPendingSpeakable() },
    })
  }

  #dispatchCreateSlot(incrementBusy: boolean, frames: readonly Record<string, unknown>[]): void {
    const slot = this.#responses.beginCreateSlot(incrementBusy)
    try {
      for (const frame of frames) this.#enqueueOutbound(frame)
    } catch (error) {
      this.#responses.rollbackCreateSlot(slot)
      if (!this.#closed) this.events.onEvent({ type: 'error', message: briefErrorMessage(error) })
    }
  }

  #flushPendingSpeakable(): void {
    if (this.#closed || !this.#responses.consumePendingSpeakable()) return
    this.#dispatchCreateSlot(true, [buildAliyunResponseCreate()])
  }

  #beginAssistantTurn(payload: UnknownRecord): boolean {
    const key = transcriptKey(payload)
    if (this.#assistantTurns.has(key)) return false
    addBoundedSetEntry(this.#assistantTurns, key, MAX_DEDUP_SET_SIZE)
    return true
  }

  #emitCompletedTranscript(startedTurn: boolean, transcript: string, responseId?: string): void {
    const origin = this.input.skydive ? pickDefined({ responseId }) : {}
    if (startedTurn) this.events.onEvent({ type: 'turn.created', turn: { role: 'assistant', transcript }, ...origin })
    this.events.onEvent({ type: 'turn.done', turn: { role: 'assistant', transcript }, ...origin })
  }

  #parseSkydiveFastAction(rawArguments: unknown): SkydiveOmniFastAction | undefined {
    let record: UnknownRecord | undefined
    if (typeof rawArguments === 'string') {
      try { record = asPlainRecord(JSON.parse(rawArguments)) } catch { return undefined }
    } else {
      record = asPlainRecord(rawArguments)
    }
    if (!record) return undefined
    const action = stringField(record, 'action')
    if (action !== 'click' && action !== 'double_click' && action !== 'right_click' && action !== 'scroll' && action !== 'annotate') {
      return undefined
    }
    const num = (key: string): number | undefined => {
      const value = record[key]
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined
    }
    const shape = stringField(record, 'annotation_shape')
    const validShape: SkydiveOmniFastAction['annotationShape'] = shape === 'circle'
      || shape === 'arrow' || shape === 'box' || shape === 'step_pin'
      ? shape
      : undefined
    const accent = stringField(record, 'annotation_accent')
    const validAccent: SkydiveOmniFastAction['annotationAccent'] = accent === 'sky'
      || accent === 'amber' || accent === 'emerald' || accent === 'rose'
      ? accent
      : undefined
    return {
      action,
      ...pickDefined({
        x: num('x'),
        y: num('y'),
        deltaY: num('delta_y'),
        targetName: stringField(record, 'target_name'),
        annotationShape: validShape,
        annotationNote: stringField(record, 'annotation_note'),
        annotationStep: num('annotation_step'),
        annotationAccent: validAccent,
        fromX: num('from_x'),
        fromY: num('from_y'),
      }),
    }
  }

  #handleFunctionCall(payload: UnknownRecord): void {
    if (this.#responses.isCancelledPayload(payload)) return
    const callId = stringField(payload, 'call_id')
    if (callId === undefined || callId.length === 0) return
    const toolName = stringField(payload, 'name')
    const responseId = stringField(payload, 'response_id') ?? this.#responses.currentVisibleResponseId()
    if (toolName === ALIYUN_VOICE_END_CALL_TOOL) {
      if (this.#acknowledgedCalls.has(callId)) return
      addBoundedSetEntry(this.#acknowledgedCalls, callId, MAX_DEDUP_SET_SIZE)
      this.events.onEndCallRequested?.(callId, functionCallText(payload.arguments) || 'user_requested')
      this.#enqueueOutbound(buildAliyunFunctionCallOutput(callId, '{"status":"hanging_up"}'))
      return
    }
    if (this.input.skydive && toolName === ALIYUN_SKYDIVE_FAST_ACTION_TOOL) {
      if (this.#acknowledgedCalls.has(callId) || this.#heldFastActionCalls.has(callId)) return
      const speechItemId = this.#speechItemId?.trim()
      if (!speechItemId) {
        addBoundedSetEntry(this.#acknowledgedCalls, callId, MAX_DEDUP_SET_SIZE)
        this.#enqueueOutbound(buildAliyunFunctionCallOutput(callId, '{"status":"rejected","reason":"unattributed_utterance"}'))
        return
      }
      const parsed = this.#parseSkydiveFastAction(payload.arguments)
      if (parsed && this.events.onSkydiveFastAction) {
        addBoundedSetEntry(this.#heldFastActionCalls, callId, MAX_DEDUP_SET_SIZE)
        if (responseId) addBoundedSetEntry(this.#fastActionResponses, responseId, MAX_DEDUP_SET_SIZE)
        this.events.onSkydiveFastAction(speechItemId, callId, parsed)
        return
      }
    }
    if (!this.input.skydive) {
      this.events.onEvent({
        type: 'delegation.created',
        item: { type: 'delegation', target: 'client', id: callId, content: [{ type: 'input_text', text: functionCallText(payload.arguments) }] },
      })
    }
    if (responseId === undefined) return
    const pending = this.#pendingFunctionCalls.get(responseId) ?? []
    if (pending.includes(callId) || this.#acknowledgedCalls.has(callId)) return
    pending.push(callId)
    setBoundedMapEntry(this.#pendingFunctionCalls, responseId, pending, MAX_TRACKED_MAP_SIZE)
  }

  #flushFunctionCalls(responseId: string | undefined, response: UnknownRecord | undefined, wasCancelled: boolean): void {
    const status = response === undefined ? undefined : stringField(response, 'status')
    const cancelled = wasCancelled || status === 'cancelled' || status === 'failed' || status === 'incomplete'
    const ids = responseId === undefined ? [] : this.#pendingFunctionCalls.get(responseId) ?? []
    if (responseId !== undefined) this.#pendingFunctionCalls.delete(responseId)
    if (cancelled) return
    for (const callId of ids) {
      if (this.#acknowledgedCalls.has(callId) || this.#heldFastActionCalls.has(callId)) continue
      addBoundedSetEntry(this.#acknowledgedCalls, callId, MAX_DEDUP_SET_SIZE)
      const output = this.input.skydive ? '{"status":"proposal_only","action_dispatched":false}' : undefined
      this.#enqueueOutbound(buildAliyunFunctionCallOutput(callId, output))
    }
  }

  #handleResponseDone(payload: UnknownRecord): void {
    const response = asPlainRecord(payload.response)
    const responseId = response === undefined ? undefined : stringField(response, 'id')
    const status = response === undefined ? undefined : stringField(response, 'status')
    const { wasCancelled, shouldFlushPending } = this.#responses.handleResponseDone(responseId, status)
    this.#flushFunctionCalls(responseId, response, wasCancelled)
    const hadFastAction = responseId !== undefined && this.#fastActionResponses.delete(responseId)
    if (!wasCancelled) this.events.onProviderResponseEnded?.(hadFastAction, this.#speechItemId)
    const metrics = usageFromResponse(response)
    if (metrics.length > 0) {
      this.events.onEvent({ type: 'session.usage.updated', metrics })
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

  #handleEvent(type: string, payload: UnknownRecord): void {
    if (this.input.skydive && this.#pendingAudioClears > 0) {
      if (type === 'input_audio_buffer.cleared') {
        if (--this.#pendingAudioClears === 0) this.#resetInputBarrier()
        return
      }
      if (type.startsWith('input_audio_buffer.speech_') || type.startsWith('conversation.item.input_audio_transcription.')) return
    }
    switch (type) {
      case 'session.created':
        this.#sendInitialConfiguration()
        return
      case 'session.updated':
        this.#confirmSession()
        return
      case 'conversation.item.input_audio_transcription.delta': {
        const itemId = stringField(payload, 'item_id') ?? this.#speechItemId
        const text = stringField(payload, 'text')
        const stash = stringField(payload, 'stash')
        if (this.input.skydive) {
          if (itemId && this.#speechItemId && itemId !== this.#speechItemId) return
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
          this.events.onEvent({ type: 'input_transcript.added', item: { text: partial } })
        }
        return
      }
      case 'conversation.item.input_audio_transcription.failed': {
        if (!this.input.skydive) return
        const itemId = stringField(payload, 'item_id') ?? this.#speechItemId
        if (itemId) this.#pendingSpeechItems.delete(itemId)
        if (itemId && this.#speechItemId && itemId !== this.#speechItemId) return
        this.#asrPreview = ''
        this.events.onInputInvalidated?.(itemId)
        return
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const transcript = stringField(payload, 'transcript')
        const itemId = stringField(payload, 'item_id')
        if (this.input.skydive) {
          if (!itemId?.trim()) {
            this.events.onInputInvalidated?.(this.#speechItemId)
            return
          }
          const wasPending = this.#pendingSpeechItems.delete(itemId)
          if (itemId !== this.#speechItemId && !wasPending) return
          if (itemId === this.#speechItemId) this.#asrPreview = ''
          this.events.onFinalTranscript?.(itemId, transcript ?? '')
          return
        }
        if (transcript !== undefined && transcript.length > 0) {
          this.events.onEvent({ type: 'input_transcript.added', item: { text: transcript } })
          this.events.onFinalTranscript?.(itemId ?? randomUUID(), transcript)
        }
        return
      }
      case 'input_audio_buffer.speech_started': {
        console.log(`[avenlo-voice] +${Date.now() - this.#t0}ms webrtc speech_started`)
        const startedId = stringField(payload, 'item_id')
        this.#speechItemId = startedId
        if (startedId) addBoundedSetEntry(this.#pendingSpeechItems, startedId, 4)
        this.#asrPreview = ''
        this.#responses.cancelInFlightResponses(true)
        this.events.onEvent({ type: 'user.speech.started', ...(startedId === undefined ? {} : { itemId: startedId }) })
        return
      }
      case 'input_audio_buffer.speech_stopped': {
        const itemId = stringField(payload, 'item_id')
        if (itemId !== undefined && this.#speechItemId !== undefined
          && itemId !== this.#speechItemId && !this.#pendingSpeechItems.has(itemId)) return
        if (this.input.skydive) {
          this.#speechItemId ??= itemId
          if (itemId) addBoundedSetEntry(this.#pendingSpeechItems, itemId, 4)
        }
        console.log(`[avenlo-voice] +${Date.now() - this.#t0}ms webrtc speech_stopped`)
        this.#responses.allowUnsolicitedCreates()
        this.events.onSpeechStopped?.(itemId)
        return
      }
      case 'response.created': {
        const response = asPlainRecord(payload.response)
        const id = response === undefined ? undefined : stringField(response, 'id')
        if (!id) return
        if (this.#responses.handleResponseCreated(id)) {
          this.#enqueueOutbound(buildAliyunResponseCancel(id))
        }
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
        const message = wireErrorMessage(payload)
        if (isBenignCancelError(providerCode, message)) {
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
        const failure = aliyunProviderFailure(providerCode, undefined, 'Aliyun WebRTC realtime service returned an error.')
        console.warn(`[avenlo-voice] aliyun webrtc wire error ${tags}`)
        this.events.onEvent({
          type: 'error',
          message: failure.message,
          ...(failure.code === undefined ? {} : { code: failure.code }),
        })
        return
      }
      default:
        return
    }
  }

  /** Notify session teardown to controller if the client DataChannel terminates unexpectedly. */
  notifyWebRtcClosed(reason: string): void {
    if (this.#closeNotified || this.#closed) return
    this.#closeNotified = true
    this.input.signal.removeEventListener('abort', this.#onAbort)
    if (this.input.skydive) this.events.onInputInvalidated?.()
    this.events.onClose(reason)
  }
}
