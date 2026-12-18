import type { Context } from '@deepseek-ai/cordis'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import {
  dispatchWithOptionalSkydiveFrame,
  startSkydiveInitialFramePrefetch,
  type ActiveUtterance,
  type SkydiveInitialFramePayload,
  type VoiceTurnTrace,
} from './controller-helpers.js'
import { logOnReject, logVoiceController } from './controller-call-helpers.js'
import { briefErrorMessage } from './host-utils.js'
import type { VoiceProviderSession } from './provider/types.js'
import {
  createSkydiveDirectMessageId,
  executeSkydiveDirectStream,
  executeSkydiveOmniFastAction,
  executeSkydiveVoiceReflex,
  hasSkydiveDirectPulse,
  hasSkydiveDirectStream,
  isSingleStepOmniFastActionCandidate,
  prewarmSkydivePerceptionForVoice,
  SkydiveFramePrefetchCache,
  type SkydiveOmniFastAction,
  type SkydiveVoiceReflex,
} from './skydive-reflex.js'

/** Host callbacks required by {@link SkydiveFastPathCoordinator}. */
export interface SkydiveFastPathHost {
  readonly skydive: boolean
  readonly transport: string
  readonly sessionId: string
  readonly hostCtx: Context | undefined
  readonly provider: VoiceProviderSession
  readonly sessionSignal: AbortSignal
  isTerminated(): boolean
  isInputInactive(): boolean
  getActiveUtterance(): ActiveUtterance | undefined
  getActiveCommandId(): MessageId | undefined
  retireSkydiveCommand(): void
  bindDirectCommand(messageId: MessageId, liveId: string, verifiedAsrText: string): void
  clearDirectCommand(messageId: MessageId): void
  discardDirectCommand(messageId: string): void
  recordSpokenUser(content: string): void
  emitWorking(): void
  settleListening(): void
  speakOmniAck(trace: VoiceTurnTrace, spokenAck: string | undefined): void
  dispatchDelegation(id: string, content: string, utterance: ActiveUtterance, frame?: SkydiveInitialFramePayload): void
}

type PendingOmniFastAction = {
  readonly itemId: string
  readonly callId: string
  readonly action: SkydiveOmniFastAction
}

type AwaitingOmniFastAction = {
  readonly itemId: string
  readonly reflexToken: number
  readonly utterance: ActiveUtterance
  readonly timer: ReturnType<typeof setTimeout>
  readonly fallback: () => void
}

/**
 * Coordinates Skydive low-latency execution tiers (Tier-1 reflex, WebRTC Omni fast action,
 * speech-start/stop screen frame pre-capture, and single-brain direct stream) for one call session.
 */
export class SkydiveFastPathCoordinator {
  private activeReflexSeq = 0
  private tier1ReflexInFlightItemId: string | undefined
  private omniInFlightItemId: string | undefined
  private responseEndedWithoutFastActionItemId: string | undefined
  /** Current queued Omni fast-action slot (exposed for session-level introspection). */
  get pendingOmniFastAction(): PendingOmniFastAction | undefined {
    return this._pendingOmniFastAction
  }
  set pendingOmniFastAction(value: PendingOmniFastAction | undefined) {
    this._pendingOmniFastAction = value
  }

  /** Current awaited Omni fast-action waiter (exposed for session-level introspection). */
  get awaitingOmniFastAction(): AwaitingOmniFastAction | undefined {
    return this._awaitingOmniFastAction
  }
  set awaitingOmniFastAction(value: AwaitingOmniFastAction | undefined) {
    this._awaitingOmniFastAction = value
  }

  private _pendingOmniFastAction: PendingOmniFastAction | undefined
  private _awaitingOmniFastAction: AwaitingOmniFastAction | undefined
  private readonly framePrefetch = new SkydiveFramePrefetchCache()
  private directStreamAbort: AbortController | undefined

  constructor(private readonly host: SkydiveFastPathHost) {}

  /** Increment the reflex sequence token to supersede any in-flight asynchronous fast-path work. */
  bumpSeq(): number {
    this.activeReflexSeq += 1
    return this.activeReflexSeq
  }

  /** Abort any active single-brain direct-stream dispatch immediately. */
  abortDirectStream(): void {
    this.directStreamAbort?.abort()
    this.directStreamAbort = undefined
  }

  /** Clear in-flight reflex, direct-stream, and Omni fast-action state on barge-in, PTT, or teardown. */
  resetForInterruption(replyStatus?: string, clearPrefetch = false, keepPendingOmni = false): void {
    this.activeReflexSeq += 1
    this.abortDirectStream()
    if (clearPrefetch) this.framePrefetch.clear()
    this.tier1ReflexInFlightItemId = undefined
    this.omniInFlightItemId = undefined
    this.responseEndedWithoutFastActionItemId = undefined
    if (!keepPendingOmni) this.clearPendingOmniFastAction(replyStatus)
  }

  /** Start and cache non-blocking initial-frame pre-capture during Skydive speech or VAD tail. */
  prefetchFrame(itemId?: string, refreshIfStaleMs?: number): void {
    if (!this.host.skydive) return
    this.framePrefetch.prefetch(
      itemId,
      () => startSkydiveInitialFramePrefetch({
        skydive: true,
        hostCtx: this.host.hostCtx,
        sessionId: this.host.sessionId,
        signal: this.host.sessionSignal,
      }),
      refreshIfStaleMs,
    )
  }

  /** Return `true` when an Omni fast action is pending or awaited for `itemId`. */
  hasOmniForItem(itemId: string): boolean {
    return this.awaitingOmniFastAction?.itemId === itemId || this.pendingOmniFastAction?.itemId === itemId
  }

  /** Return `true` when a waiter is currently holding for a WebRTC Omni fast action. */
  get isAwaitingOmniFastAction(): boolean {
    return this.awaitingOmniFastAction !== undefined
  }

  /** Cancel any queued or awaited Omni fast-action call and optionally respond to the provider. */
  clearPendingOmniFastAction(replyStatus?: string): void {
    if (this.awaitingOmniFastAction !== undefined) {
      clearTimeout(this.awaitingOmniFastAction.timer)
      this.awaitingOmniFastAction = undefined
    }
    const pending = this.pendingOmniFastAction
    this.pendingOmniFastAction = undefined
    if (pending !== undefined && replyStatus !== undefined) {
      this.host.provider.respondToFunctionCall?.(pending.callId, JSON.stringify({ status: replyStatus }))
    }
  }

  /** Accept a WebRTC Omni single-step visual fast-action proposal and pair it with verified speech. */
  handleSkydiveFastAction(itemId: string, callId: string, action: SkydiveOmniFastAction): void {
    if (!this.host.skydive || this.host.isTerminated() || this.host.isInputInactive()) {
      this.host.provider.respondToFunctionCall?.(callId, JSON.stringify({ status: 'rejected', reason: 'input_inactive' }))
      return
    }
    const normalizedItemId = itemId.trim()
    if (normalizedItemId.length === 0) {
      this.host.provider.respondToFunctionCall?.(callId, JSON.stringify({ status: 'rejected', reason: 'unattributed_utterance' }))
      return
    }
    const waiter = this.awaitingOmniFastAction
    if (waiter !== undefined && normalizedItemId === waiter.itemId) {
      clearTimeout(waiter.timer)
      this.awaitingOmniFastAction = undefined
      this.dispatchVerifiedOmniFastAction(callId, action, waiter.reflexToken, waiter.utterance, waiter.fallback, waiter.itemId)
      return
    }
    if (this.tier1ReflexInFlightItemId === normalizedItemId) {
      if (this.pendingOmniFastAction !== undefined) {
        this.host.provider.respondToFunctionCall?.(this.pendingOmniFastAction.callId, JSON.stringify({ status: 'superseded' }))
      }
      this.pendingOmniFastAction = { itemId: normalizedItemId, callId, action }
      return
    }
    if (this.omniInFlightItemId === normalizedItemId) {
      this.host.provider.respondToFunctionCall?.(callId, JSON.stringify({ status: 'already_dispatched' }))
      return
    }
    const active = this.host.getActiveUtterance()
    if (active?.dispatched && active.hasAsrFinal && active.providerItemId === normalizedItemId) {
      this.host.provider.respondToFunctionCall?.(callId, JSON.stringify({ status: 'already_dispatched' }))
      return
    }
    if (this.pendingOmniFastAction !== undefined) {
      this.host.provider.respondToFunctionCall?.(this.pendingOmniFastAction.callId, JSON.stringify({ status: 'superseded' }))
    }
    this.pendingOmniFastAction = { itemId: normalizedItemId, callId, action }
  }

  /** Wake any waiting Omni fast-action timer early when the provider finishes responding without a fast action. */
  handleProviderResponseEnded(hadFastAction: boolean, itemId?: string): void {
    const normalizedItemId = itemId?.trim()
    if (!hadFastAction && normalizedItemId) this.responseEndedWithoutFastActionItemId = normalizedItemId
    if (hadFastAction || this.awaitingOmniFastAction === undefined) return
    const waiter = this.awaitingOmniFastAction
    if (normalizedItemId && normalizedItemId !== waiter.itemId) return
    clearTimeout(waiter.timer)
    this.awaitingOmniFastAction = undefined
    if (!this.host.isTerminated() && this.activeReflexSeq === waiter.reflexToken) {
      waiter.fallback()
    }
  }

  /** Run Tier-1 reflex -> WebRTC Omni fast action -> Direct single-brain stream -> Agent delegation. */
  dispatchVerifiedOmniUtterance(
    id: string,
    content: string,
    utterance: ActiveUtterance,
    reflex: SkydiveVoiceReflex | undefined,
  ): void {
    const cachedFrame = this.host.skydive ? this.framePrefetch.take(id) : undefined
    const delegate = (reflexToken: number, prefetchedFrame = cachedFrame): void => {
      const stillCurrent = () =>
        !this.host.isTerminated() && !this.host.isInputInactive() && this.activeReflexSeq === reflexToken
      dispatchWithOptionalSkydiveFrame({
        skydive: this.host.skydive,
        hostCtx: this.host.hostCtx,
        sessionId: this.host.sessionId,
        signal: this.host.sessionSignal,
        isStillCurrent: stillCurrent,
        ...(prefetchedFrame === undefined ? {} : { prefetchedFrame }),
        dispatch: (frame) => {
          this.dispatchDirectOrDelegate(id, content, utterance, stillCurrent, frame)
        },
      })
    }

    const pendingOmni = this.pendingOmniFastAction
    if (pendingOmni !== undefined && pendingOmni.itemId !== id) this.clearPendingOmniFastAction('stale')

    const tryOmniOrDelegate = (reflexToken: number): void => {
      let prefetchedFrame = cachedFrame
      const fallback = (): void => { delegate(reflexToken, prefetchedFrame) }
      const currentPending = this.pendingOmniFastAction
      if (currentPending !== undefined && currentPending.itemId === id) {
        this.pendingOmniFastAction = undefined
        this.dispatchVerifiedOmniFastAction(currentPending.callId, currentPending.action, reflexToken, utterance, fallback, id)
        return
      }
      if (this.responseEndedWithoutFastActionItemId === id) {
        this.responseEndedWithoutFastActionItemId = undefined
        delegate(reflexToken)
        return
      }
      if (
        this.host.skydive
        && this.host.transport === 'aliyun-webrtc'
        && hasSkydiveDirectPulse(this.host.hostCtx)
        && isSingleStepOmniFastActionCandidate(content)
      ) {
        prewarmSkydivePerceptionForVoice(this.host.hostCtx, this.host.sessionId)
        prefetchedFrame ??= startSkydiveInitialFramePrefetch({
          skydive: true,
          hostCtx: this.host.hostCtx,
          sessionId: this.host.sessionId,
          signal: this.host.sessionSignal,
        })
        const timer = setTimeout(() => {
          if (this.awaitingOmniFastAction?.reflexToken !== reflexToken) return
          this.awaitingOmniFastAction = undefined
          if (!this.host.isTerminated() && this.activeReflexSeq === reflexToken) delegate(reflexToken, prefetchedFrame)
        }, 100)
        timer.unref()
        this.awaitingOmniFastAction = { itemId: id, reflexToken, utterance, timer, fallback }
        return
      }
      delegate(reflexToken)
    }

    if (!reflex) {
      tryOmniOrDelegate(this.bumpSeq())
      return
    }
    if (this.host.isTerminated() || this.host.isInputInactive() || this.host.getActiveUtterance() !== utterance) return
    const reflexToken = this.bumpSeq()
    this.tier1ReflexInFlightItemId = id
    const action = executeSkydiveVoiceReflex(this.host.hostCtx, this.host.sessionId, reflex).then((result) => {
      if (this.tier1ReflexInFlightItemId === id) this.tier1ReflexInFlightItemId = undefined
      if (this.host.isTerminated() || this.activeReflexSeq !== reflexToken) return
      if (result.delegate) { tryOmniOrDelegate(reflexToken); return }
      if (this.pendingOmniFastAction?.itemId === id) this.clearPendingOmniFastAction('handled_locally')
      this.host.speakOmniAck(utterance.trace, result.spokenAck)
    }).finally(() => {
      if (this.tier1ReflexInFlightItemId === id) this.tier1ReflexInFlightItemId = undefined
    })
    logOnReject(this.host.hostCtx, action, 'warn', '[avenlo-voice] Skydive reflex response failed')
  }

  /** Run Tier-1 reflex for session-owned calls and invoke `enqueueOwned` when delegated. */
  dispatchSessionOwnedReflex(
    reflex: SkydiveVoiceReflex,
    onDelegate: () => void,
    onAck: (spokenAck: string) => void,
  ): void {
    const reflexToken = this.bumpSeq()
    const action = executeSkydiveVoiceReflex(this.host.hostCtx, this.host.sessionId, reflex).then((result) => {
      if (this.host.isTerminated() || this.activeReflexSeq !== reflexToken) return
      if (result.delegate) { onDelegate(); return }
      if (result.spokenAck) onAck(result.spokenAck)
    })
    logOnReject(this.host.hostCtx, action, 'warn', '[avenlo-voice] Skydive reflex response failed')
  }

  private dispatchDirectOrDelegate(
    id: string,
    content: string,
    utterance: ActiveUtterance,
    stillCurrent: () => boolean,
    frame?: SkydiveInitialFramePayload,
  ): void {
    if (!this.host.skydive || !hasSkydiveDirectStream(this.host.hostCtx)) {
      this.host.dispatchDelegation(id, content, utterance, frame)
      return
    }
    this.host.retireSkydiveCommand()
    const directId = createSkydiveDirectMessageId()
    this.host.bindDirectCommand(directId, `asr:${id}`, content)
    const directAbort = new AbortController()
    this.directStreamAbort = directAbort
    const combinedSignal = AbortSignal.any([this.host.sessionSignal, directAbort.signal])
    this.host.emitWorking()
    const run = executeSkydiveDirectStream(
      this.host.hostCtx,
      this.host.sessionId,
      { utterance: content, messageId: String(directId), ...(frame === undefined ? {} : { initialFrame: frame }) },
      combinedSignal,
    ).then((outcome) => {
      if (this.directStreamAbort === directAbort) this.directStreamAbort = undefined
      if (!stillCurrent() || this.host.getActiveCommandId() !== directId) return
      if (outcome.outcome === 'handled') {
        this.host.clearDirectCommand(directId)
        this.host.recordSpokenUser(content)
        this.host.settleListening()
        this.host.speakOmniAck(utterance.trace, outcome.spokenAck)
        return
      }
      this.host.discardDirectCommand(String(directId))
      if (outcome.outcome === 'fallback') {
        this.host.dispatchDelegation(id, content, utterance, frame)
        return
      }
      this.host.settleListening()
      if (!combinedSignal.aborted) {
        logVoiceController(this.host.hostCtx, 'warn', '[avenlo-voice] Skydive direct stream failed', briefErrorMessage(outcome.error))
      }
    })
    logOnReject(this.host.hostCtx, run, 'warn', '[avenlo-voice] Skydive direct stream dispatch failed')
  }

  private dispatchVerifiedOmniFastAction(
    callId: string,
    action: SkydiveOmniFastAction,
    reflexToken: number,
    utterance: ActiveUtterance,
    fallback: () => void,
    itemId?: string,
  ): void {
    this.omniInFlightItemId = itemId
    const run = executeSkydiveOmniFastAction(this.host.hostCtx, this.host.sessionId, action).then((result) => {
      if (this.omniInFlightItemId === itemId) this.omniInFlightItemId = undefined
      if (this.host.isTerminated() || this.activeReflexSeq !== reflexToken) {
        this.host.provider.respondToFunctionCall?.(callId, JSON.stringify({ status: 'cancelled' }))
        return
      }
      this.host.provider.respondToFunctionCall?.(callId, result.toolOutput)
      if (result.delegate) { fallback(); return }
      this.host.speakOmniAck(utterance.trace, result.spokenAck)
    }).finally(() => {
      if (this.omniInFlightItemId === itemId) this.omniInFlightItemId = undefined
    })
    logOnReject(this.host.hostCtx, run, 'warn', '[avenlo-voice] Skydive Omni fast action failed')
  }
}
