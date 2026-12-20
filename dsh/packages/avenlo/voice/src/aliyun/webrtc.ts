/**
 * Alibaba Cloud Model Studio WebRTC realtime SDP signaling and `oai-events` DataChannel
 * session adapter for continuous H.264 desktop video + Opus audio streaming.
 * @module @deepseek-ai/dsh-avenlo-voice/src/aliyun/webrtc
 */
import { randomUUID } from 'node:crypto'
import { aliyunProviderFailure } from '../failure.js'
import { addBoundedSetEntry, asPlainRecord, briefErrorMessage, pickDefined, setBoundedMapEntry } from '../host-utils.js'
import type { LiveClientMessage } from '../protocol.js'
import type { VoiceProviderEvents, VoiceProviderSession, VoiceProviderStart } from '../provider/types.js'
import type { AliyunConfig } from './config.js'
import {
  functionCallText,
  isBenignCancelError,
  isBusyResponseError,
  parseSkydiveFastActionArgs,
  safeWireTag,
  stringField,
  summarizeSessionUpdatedConfig,
  transcriptFromResponse,
  transcriptKey,
  usageFromResponse,
  wireErrorField,
  wireErrorMessage,
  type UnknownRecord,
} from './client-wire-helpers.js'
import {
  ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
  ALIYUN_TOOL_NAME,
  ALIYUN_VOICE_END_CALL_TOOL,
  buildAliyunFunctionCallOutput,
  buildAliyunResponseCancel,
  buildAliyunResponseCreate,
  buildAliyunSessionUpdate,
  buildAliyunTextMessage,
} from './protocol.js'
import { AliyunResponseTracker } from './response-tracker.js'
import { ALIYUN_TTS_SYSTEM_VOICES, QWEN_OMNI_DEFAULT_VOICE } from './voices-catalog.js'
import { WebRtcOutboundRelay } from './webrtc-outbound.js'
import {
  exchangeAliyunWebRtcSdp,
  sdpContainsVideoH264,
  validateOfferSdp,
  type AliyunWebRtcSdpExchangeInput,
} from './webrtc-sdp.js'

export {
  exchangeAliyunWebRtcSdp,
  sdpContainsVideoH264,
  validateOfferSdp,
  type AliyunWebRtcSdpExchangeInput,
}

const MAX_DEDUP_SET_SIZE = 128
const MAX_TRACKED_MAP_SIZE = 64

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
  readonly #outbound = new WebRtcOutboundRelay()
  #sessionStarted = false
  #configurationSent = false
  #pendingAudioClears = 0
  #clearDeadline: ReturnType<typeof setTimeout> | undefined
  #closed = false
  #closeNotified = false
  #currentInstructions: string
  readonly #responses = new AliyunResponseTracker()
  #speechSeq = 0
  #speechItemId: string | undefined
  #speechAsrCompleted = false
  #speechResponseEnded = false
  readonly #pendingSpeechItems = new Set<string>()
  readonly #completedSpeechItems = new Set<string>()
  readonly #responseSpeechItems = new Map<string, { readonly itemId: string; readonly speechSeq: number }>()
  readonly #clientResponseIds = new Set<string>()
  readonly #finishedResponses = new Set<string>()
  #asrPreview = ''
  readonly #pendingFunctionCalls = new Map<string, string[]>()
  readonly #callToolMeta = new Map<string, { readonly name: string; readonly responseId?: string; readonly speechSeq: number }>()
  readonly #notifiedFastActionStarts = new Set<string>()
  readonly #heldFastActionCalls = new Set<string>()
  readonly #fastActionResponses = new Set<string>()
  readonly #acknowledgedCalls = new Set<string>()
  #pendingContinuation: { readonly itemId: string; readonly taskId: string; readonly speechSeq: number } | undefined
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
    return this.#outbound.attach(send, () => this.#closed)
  }

  handleWebRtcOpen(): void {
    if (this.#closed) return
    this.#outbound.markOpen(() => this.#closed)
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
    this.#resetSpeechAttribution()
    if (!this.#outbound.isOpen) return Promise.resolve()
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

  resumeInputAudio(): void {
    this.#resetInputBarrier()
  }

  cancelSpeech(): Promise<void> {
    this.#pendingContinuation = undefined
    const hasResponseToCancel = this.#responses.hasActiveResponseToCancel()
    const cancelledId = this.#responses.cancelInFlightResponses(true)
    if (this.#speechAsrCompleted && this.#speechItemId !== undefined) {
      addBoundedSetEntry(this.#completedSpeechItems, this.#speechItemId, MAX_DEDUP_SET_SIZE)
      this.#speechItemId = undefined
      this.#speechResponseEnded = true
    }
    if (hasResponseToCancel) this.#enqueueOutbound(buildAliyunResponseCancel(cancelledId))
    return Promise.resolve()
  }

  respondToFunctionCall(callId: string, output: string): void {
    if (this.#closed || !callId || this.#acknowledgedCalls.has(callId)) return
    this.#heldFastActionCalls.delete(callId)
    addBoundedSetEntry(this.#acknowledgedCalls, callId, MAX_DEDUP_SET_SIZE)
    this.#enqueueOutbound(buildAliyunFunctionCallOutput(callId, output))
  }

  requestToolContinuation(
    callId: string,
    output: string,
    attribution: { readonly itemId: string; readonly taskId: string },
  ): boolean {
    if (this.#closed || !callId || this.#acknowledgedCalls.has(callId) || !this.#outbound.isOpen) return false
    this.#heldFastActionCalls.delete(callId)
    addBoundedSetEntry(this.#acknowledgedCalls, callId, MAX_DEDUP_SET_SIZE)
    this.#enqueueOutbound(buildAliyunFunctionCallOutput(callId, output))
    if (this.#responses.isServerBusy()) {
      this.#pendingContinuation = { ...attribution, speechSeq: this.#speechSeq }
      return true
    }
    this.#dispatchCreateSlot(false, [buildAliyunResponseCreate()], attribution)
    return true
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
    this.#outbound.clear()
    this.#responses.close()
    this.#pendingFunctionCalls.clear()
    this.#callToolMeta.clear()
    this.#notifiedFastActionStarts.clear()
    this.#heldFastActionCalls.clear()
    this.#fastActionResponses.clear()
    this.#acknowledgedCalls.clear()
    this.#pendingContinuation = undefined
    this.#completedResponses.clear()
    this.#finishedResponses.clear()
    this.#resetSpeechAttribution()
    this.#clientResponseIds.clear()
    this.#assistantTurns.clear()
    this.#transcriptDeltas.clear()
    this.input.signal.removeEventListener('abort', this.#onAbort)
    return Promise.resolve()
  }

  #resetSpeechAttribution(): void {
    this.#pendingContinuation = undefined
    this.#asrPreview = ''
    this.#speechSeq += 1
    this.#speechItemId = undefined
    this.#speechAsrCompleted = false
    this.#speechResponseEnded = false
    this.#pendingSpeechItems.clear()
    this.#completedSpeechItems.clear()
    this.#responseSpeechItems.clear()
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

  #enqueueOutbound(payload: Record<string, unknown>, strict = false): void {
    this.#outbound.enqueue(payload, () => this.#closed, strict)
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

  #dispatchCreateSlot(
    incrementBusy: boolean,
    frames: readonly Record<string, unknown>[],
    continuation?: { readonly itemId: string; readonly taskId: string },
  ): void {
    const slot = this.#responses.beginCreateSlot(incrementBusy, continuation)
    try {
      for (const frame of frames) this.#enqueueOutbound(frame, true)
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

  #resolveSpeechItemIdForResponse(responseId: string | undefined): string | undefined {
    if (responseId !== undefined && (this.#clientResponseIds.has(responseId) || this.#finishedResponses.has(responseId))) {
      return undefined
    }
    const boundSpeech = responseId !== undefined ? this.#responseSpeechItems.get(responseId) : undefined
    const attributed = boundSpeech?.itemId ?? this.#speechItemId
    const speechItemId = attributed?.trim()
    if (!speechItemId) return undefined
    if (responseId !== undefined && !this.#responseSpeechItems.has(responseId)) {
      const entry = { itemId: speechItemId, speechSeq: this.#speechSeq }
      setBoundedMapEntry(this.#responseSpeechItems, responseId, entry, MAX_TRACKED_MAP_SIZE)
    }
    return speechItemId
  }

  #notifyFastActionStarted(
    payload: UnknownRecord,
    dedupId?: string,
    fallbackResponseId?: string,
    metaSpeechSeq?: number,
  ): void {
    const rawResponseId = stringField(payload, 'response_id') ?? fallbackResponseId
    if (rawResponseId !== undefined && this.#finishedResponses.has(rawResponseId)) return
    if (rawResponseId === undefined && metaSpeechSeq !== undefined && metaSpeechSeq !== this.#speechSeq) return
    const effectivePayload = rawResponseId !== undefined && stringField(payload, 'response_id') === undefined
      ? { ...payload, response_id: rawResponseId }
      : payload
    if (!this.input.skydive || this.#responses.isCancelledPayload(effectivePayload)) return
    this.#responses.trackResponse(effectivePayload)
    const responseId = rawResponseId ?? this.#responses.currentVisibleResponseId()
    const speechItemId = this.#resolveSpeechItemIdForResponse(responseId)
    if (!speechItemId) return
    const key = dedupId ?? responseId ?? speechItemId
    if (this.#notifiedFastActionStarts.has(key)) return
    addBoundedSetEntry(this.#notifiedFastActionStarts, key, MAX_DEDUP_SET_SIZE)
    this.events.onSkydiveFastActionStarted?.(speechItemId)
  }

  #handleFunctionCall(payload: UnknownRecord): void {
    const callId = stringField(payload, 'call_id')
    if (callId === undefined || callId.length === 0) return
    const outputItemId = stringField(payload, 'item_id')
    const meta = this.#callToolMeta.get(callId)
      ?? (outputItemId !== undefined ? this.#callToolMeta.get(outputItemId) : undefined)
    this.#callToolMeta.delete(callId)
    if (outputItemId !== undefined) this.#callToolMeta.delete(outputItemId)
    const explicitResponseId = stringField(payload, 'response_id') ?? meta?.responseId
    if (explicitResponseId !== undefined && this.#finishedResponses.has(explicitResponseId)) return
    if (explicitResponseId === undefined && meta !== undefined && meta.speechSeq !== this.#speechSeq) return
    const effectivePayload = explicitResponseId !== undefined && stringField(payload, 'response_id') === undefined
      ? { ...payload, response_id: explicitResponseId }
      : payload
    if (this.#responses.isCancelledPayload(effectivePayload)) return
    const toolName = stringField(payload, 'name') ?? meta?.name
    const responseId = explicitResponseId ?? this.#responses.currentVisibleResponseId()
    if (responseId !== undefined && this.#finishedResponses.has(responseId)) return
    if (toolName === ALIYUN_VOICE_END_CALL_TOOL) {
      if (this.#acknowledgedCalls.has(callId)) return
      addBoundedSetEntry(this.#acknowledgedCalls, callId, MAX_DEDUP_SET_SIZE)
      this.events.onEndCallRequested?.(callId, functionCallText(payload.arguments) || 'user_requested')
      this.#enqueueOutbound(buildAliyunFunctionCallOutput(callId, '{"status":"hanging_up"}'))
      return
    }
    if (this.input.skydive && toolName === ALIYUN_SKYDIVE_FAST_ACTION_TOOL) {
      if (this.#acknowledgedCalls.has(callId) || this.#heldFastActionCalls.has(callId)) return
      const speechItemId = this.#resolveSpeechItemIdForResponse(responseId)
      if (!speechItemId) {
        addBoundedSetEntry(this.#acknowledgedCalls, callId, MAX_DEDUP_SET_SIZE)
        this.#enqueueOutbound(buildAliyunFunctionCallOutput(callId, '{"status":"rejected","reason":"unattributed_utterance"}'))
        return
      }
      const parsed = parseSkydiveFastActionArgs(payload.arguments)
      if (parsed && this.events.onSkydiveFastAction) {
        addBoundedSetEntry(this.#heldFastActionCalls, callId, MAX_DEDUP_SET_SIZE)
        if (responseId) addBoundedSetEntry(this.#fastActionResponses, responseId, MAX_DEDUP_SET_SIZE)
        this.events.onSkydiveFastAction(speechItemId, callId, parsed)
        return
      }
    }
    if (this.input.skydive && toolName === ALIYUN_TOOL_NAME && this.events.onSkydiveEscalationRequested) {
      if (this.#acknowledgedCalls.has(callId) || this.#heldFastActionCalls.has(callId)) return
      const speechItemId = this.#resolveSpeechItemIdForResponse(responseId)
      if (speechItemId) {
        addBoundedSetEntry(this.#heldFastActionCalls, callId, MAX_DEDUP_SET_SIZE)
        if (responseId) addBoundedSetEntry(this.#fastActionResponses, responseId, MAX_DEDUP_SET_SIZE)
        this.events.onSkydiveEscalationRequested(speechItemId, callId, functionCallText(payload.arguments))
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
    const isClientResponse = responseId !== undefined && this.#clientResponseIds.delete(responseId)
    const boundSpeech = responseId !== undefined ? this.#responseSpeechItems.get(responseId) : undefined
    if (responseId !== undefined) {
      this.#responseSpeechItems.delete(responseId)
      addBoundedSetEntry(this.#finishedResponses, responseId, MAX_DEDUP_SET_SIZE)
      for (const [key, entry] of this.#callToolMeta) {
        if (entry.responseId === responseId) this.#callToolMeta.delete(key)
      }
    }
    const attributedItemId = isClientResponse
      ? undefined
      : (boundSpeech !== undefined ? boundSpeech.itemId : (wasCancelled ? undefined : this.#speechItemId))
    if (!wasCancelled) {
      this.events.onProviderResponseEnded?.(hadFastAction, attributedItemId)
    } else if (!isClientResponse && attributedItemId !== undefined) {
      this.events.onProviderResponseEnded?.(hadFastAction, attributedItemId, true)
    }
    const matchesCurrentSpeech = !isClientResponse
      && attributedItemId !== undefined
      && attributedItemId === this.#speechItemId
      && (boundSpeech === undefined || boundSpeech.speechSeq === this.#speechSeq)
    if (matchesCurrentSpeech) {
      this.#speechResponseEnded = true
      if (this.#speechAsrCompleted) {
        addBoundedSetEntry(this.#completedSpeechItems, attributedItemId, MAX_DEDUP_SET_SIZE)
        this.#speechItemId = undefined
      }
    }
    const metrics = usageFromResponse(response)
    if (metrics.length > 0) {
      this.events.onEvent({ type: 'session.usage.updated', metrics })
    }
    if (wasCancelled) this.#pendingContinuation = undefined
    else if (!this.#responses.isServerBusy() && this.#pendingContinuation !== undefined) {
      const cont = this.#pendingContinuation
      this.#pendingContinuation = undefined
      if (cont.speechSeq === this.#speechSeq && !this.#closed) {
        this.#dispatchCreateSlot(false, [buildAliyunResponseCreate()], { itemId: cont.itemId, taskId: cont.taskId })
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
      case 'session.updated': {
        const vad = summarizeSessionUpdatedConfig(payload)
        const msg = `[avenlo-voice] webrtc session.updated vad=${vad.vadType} silenceMs=${vad.silenceDurationMs ?? 'unknown'}`
        if (this.input.skydive && vad.downgradedFromEc) console.warn(msg)
        else console.info(msg)
        this.#confirmSession()
        return
      }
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
        this.#speechItemId = undefined
        this.#speechAsrCompleted = false
        this.#speechResponseEnded = false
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
        if (transcript !== undefined && transcript.length > 0) {
          this.events.onEvent({ type: 'input_transcript.added', item: { text: transcript } })
          this.events.onFinalTranscript?.(itemId ?? randomUUID(), transcript)
        }
        return
      }
      case 'input_audio_buffer.speech_started': {
        console.log(`[avenlo-voice] +${Date.now() - this.#t0}ms webrtc speech_started`)
        const startedId = stringField(payload, 'item_id')
        this.#speechSeq += 1
        this.#speechItemId = startedId
        this.#speechAsrCompleted = false
        this.#speechResponseEnded = false
        if (startedId) {
          this.#completedSpeechItems.delete(startedId)
          addBoundedSetEntry(this.#pendingSpeechItems, startedId, 4)
        }
        this.#asrPreview = ''
        const hadActive = this.#responses.hasActiveResponseToCancel()
        const cancelledId = this.#responses.cancelInFlightResponses(true)
        if (hadActive) this.#enqueueOutbound(buildAliyunResponseCancel(cancelledId))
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
        console.log(`[avenlo-voice] +${Date.now() - this.#t0}ms webrtc speech_stopped`)
        this.#responses.allowUnsolicitedCreates()
        this.events.onSpeechStopped?.(itemId)
        return
      }
      case 'response.created': {
        const response = asPlainRecord(payload.response)
        const id = response === undefined ? undefined : stringField(response, 'id')
        if (!id) return
        const { shouldCancel, clientInitiated, continuation } = this.#responses.handleResponseCreatedDetailed(id)
        if (continuation !== undefined) {
          const entry = { itemId: continuation.itemId, speechSeq: this.#speechSeq }
          setBoundedMapEntry(this.#responseSpeechItems, id, entry, MAX_TRACKED_MAP_SIZE)
        } else if (clientInitiated) {
          addBoundedSetEntry(this.#clientResponseIds, id, MAX_DEDUP_SET_SIZE)
        } else if (this.#speechItemId) {
          const entry = { itemId: this.#speechItemId, speechSeq: this.#speechSeq }
          setBoundedMapEntry(this.#responseSpeechItems, id, entry, MAX_TRACKED_MAP_SIZE)
        }
        if (shouldCancel) {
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
      case 'response.output_item.added': {
        const explicitResponseId = stringField(payload, 'response_id')
        if ((explicitResponseId !== undefined && this.#finishedResponses.has(explicitResponseId))
          || this.#responses.isCancelledPayload(payload)) return
        const item = asPlainRecord(payload.item)
        if (item === undefined || stringField(item, 'type') !== 'function_call') return
        const fnRecord = asPlainRecord(item.function)
        const toolName = stringField(item, 'name')
          ?? (fnRecord !== undefined ? stringField(fnRecord, 'name') : undefined)
          ?? stringField(payload, 'name')
        if (!toolName) return
        const callId = stringField(item, 'call_id')
        const outputItemId = stringField(item, 'id')
        const responseId = explicitResponseId ?? this.#responses.currentVisibleResponseId()
        const meta = { name: toolName, speechSeq: this.#speechSeq, ...(responseId !== undefined ? { responseId } : {}) }
        if (callId) setBoundedMapEntry(this.#callToolMeta, callId, meta, MAX_TRACKED_MAP_SIZE)
        if (outputItemId) setBoundedMapEntry(this.#callToolMeta, outputItemId, meta, MAX_TRACKED_MAP_SIZE)
        if (this.input.skydive && toolName === ALIYUN_SKYDIVE_FAST_ACTION_TOOL) {
          this.#notifyFastActionStarted(payload, callId ?? outputItemId, responseId, this.#speechSeq)
        }
        return
      }
      case 'response.output_item.done': {
        const item = asPlainRecord(payload.item)
        if (item === undefined || stringField(item, 'type') !== 'function_call' || item.arguments === undefined) return
        const callId = stringField(item, 'call_id')
        if (!callId || this.#acknowledgedCalls.has(callId) || this.#heldFastActionCalls.has(callId)) return
        for (const pending of this.#pendingFunctionCalls.values()) {
          if (pending.includes(callId)) return
        }
        const outputItemId = stringField(item, 'id')
        const fnRecord = asPlainRecord(item.function)
        const toolName = stringField(item, 'name')
          ?? (fnRecord !== undefined ? stringField(fnRecord, 'name') : undefined)
          ?? stringField(payload, 'name')
        const responseId = stringField(payload, 'response_id')
        this.#handleFunctionCall({
          call_id: callId,
          arguments: item.arguments,
          ...(outputItemId === undefined ? {} : { item_id: outputItemId }),
          ...(toolName === undefined ? {} : { name: toolName }),
          ...(responseId === undefined ? {} : { response_id: responseId }),
        })
        return
      }
      case 'response.function_call_arguments.delta': {
        if (!this.input.skydive) return
        const callId = stringField(payload, 'call_id')
        const outputItemId = stringField(payload, 'item_id')
        const meta = (callId !== undefined ? this.#callToolMeta.get(callId) : undefined)
          ?? (outputItemId !== undefined ? this.#callToolMeta.get(outputItemId) : undefined)
        const toolName = stringField(payload, 'name') ?? meta?.name
        if (toolName === ALIYUN_SKYDIVE_FAST_ACTION_TOOL) {
          this.#notifyFastActionStarted(payload, callId ?? outputItemId, meta?.responseId, meta?.speechSeq)
        }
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
