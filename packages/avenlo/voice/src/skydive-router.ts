/**
 * Skydive voice dispatcher for deterministic local safety brakes (`play_control`)
 * and Omni-admitted background agent delegations with Turn-1 frame prefetching.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  dispatchWithOptionalSkydiveFrame,
  startSkydiveInitialFramePrefetch,
  type ActiveUtterance,
  type SkydiveInitialFramePayload,
  type VoiceTurnTrace,
} from './controller-helpers.js'
import { executeSkydiveVoiceReflex, type SkydiveVoiceReflex, type SkydiveVoiceReflexOutcome } from './skydive-reflex.js'
import type { UtteranceLifecycleMachine } from './utterance-lifecycle.js'

export interface SkydiveRouterHost {
  readonly skydive: boolean
  readonly sessionId: string
  readonly hostCtx: Context | undefined
  readonly sessionSignal: AbortSignal
  readonly lifecycle: UtteranceLifecycleMachine
  readonly isTerminated: () => boolean
  readonly isInputInactive: () => boolean
  readonly isAgentRunning: () => boolean
  readonly hasOpenSpeechOtherThan?: (itemId: string) => boolean
  readonly clearStaleOpenSpeech?: (excludeId: string, staleBeforeMs: number) => boolean
  readonly emitRoute: (trace: VoiceTurnTrace, route: 'local_reflex' | 'agent', reason: string) => void
  readonly recordReflexRequest: (trace: VoiceTurnTrace, at: number) => void
  readonly recordReflexAck: (trace: VoiceTurnTrace, at: number, requestAt: number) => void
  readonly speakAck: (trace: VoiceTurnTrace, ack: string) => void
  readonly dispatchDelegation: (id: string, text: string, utterance: ActiveUtterance, frame?: SkydiveInitialFramePayload) => void
}

interface PrefetchedFrame {
  readonly itemId: string | undefined
  readonly startedAt: number
  readonly promise: Promise<SkydiveInitialFramePayload | undefined>
}

const MAX_PREFETCH_FRAME_AGE_MS = 1_500
const DEFERRED_OPEN_SPEECH_FLUSH_MS = 1_200
const DEFERRED_OPEN_SPEECH_MAX_WAIT_MS = 3_000

export class SkydiveRouter {
  private reflexSeq = 0
  private reflexEpoch = 0
  private pendingAgentSeq: number | undefined
  private pendingAgentSettle: (() => void) | undefined
  private deferredAgentDispatch: {
    readonly seq: number
    readonly id: string
    readonly content: string
    readonly utterance: ActiveUtterance
    readonly parkedAt: number
    readonly frame?: SkydiveInitialFramePayload
    readonly frameCapturedAt?: number
    readonly callSignal?: AbortSignal
    readonly onDispatch?: (frame?: SkydiveInitialFramePayload) => void
    readonly settle?: () => void
    readonly cleanupAbort?: () => void
  } | undefined
  private prefetched: PrefetchedFrame | undefined
  private deferredFlushTimer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly host: SkydiveRouterHost) {}

  private settlePendingAgent(): void {
    const settle = this.pendingAgentSettle
    this.pendingAgentSettle = undefined
    settle?.()
  }

  private clearDeferredDispatch(): (() => void) | undefined {
    const prev = this.deferredAgentDispatch
    if (prev === undefined) return undefined
    this.deferredAgentDispatch = undefined
    prev.cleanupAbort?.()
    return prev.settle
  }

  private parkDeferredDispatch(
    entry: Omit<NonNullable<SkydiveRouter['deferredAgentDispatch']>, 'cleanupAbort' | 'parkedAt'>,
  ): void {
    this.clearDeferredDispatch()
    const callSignal = entry.callSignal
    if (callSignal?.aborted) {
      if (this.pendingAgentSeq === entry.seq) this.pendingAgentSeq = undefined
      entry.settle?.()
      return
    }
    let cleanupAbort: (() => void) | undefined
    if (callSignal !== undefined) {
      const onAbort = (): void => {
        if (this.deferredAgentDispatch?.seq !== entry.seq) return
        const settle = this.clearDeferredDispatch()
        if (this.pendingAgentSeq === entry.seq) this.pendingAgentSeq = undefined
        settle?.()
      }
      callSignal.addEventListener('abort', onAbort, { once: true })
      cleanupAbort = () => { callSignal.removeEventListener('abort', onAbort) }
    }
    const parkedAt = Date.now()
    this.deferredAgentDispatch = cleanupAbort === undefined ? { ...entry, parkedAt } : { ...entry, parkedAt, cleanupAbort }
    this.scheduleDeferredFlush(DEFERRED_OPEN_SPEECH_FLUSH_MS)
  }

  private clearDeferredFlushTimer(): void {
    if (this.deferredFlushTimer === undefined) return
    clearTimeout(this.deferredFlushTimer)
    this.deferredFlushTimer = undefined
  }

  bumpSeq(): number {
    return ++this.reflexSeq
  }

  /** Pre-capture one fresh screen frame for Skydive calls during speech onset/stop. */
  prefetchFrame(itemId: string | undefined, refreshIfStaleMs?: number, traceId?: string): void {
    if (!this.host.skydive || this.host.isAgentRunning()) return
    const now = Date.now()
    if (
      this.prefetched !== undefined
      && this.prefetched.itemId === itemId
      && refreshIfStaleMs !== undefined
      && now - this.prefetched.startedAt < refreshIfStaleMs
    ) return
    const promise = startSkydiveInitialFramePrefetch({
      skydive: true,
      hostCtx: this.host.hostCtx,
      sessionId: this.host.sessionId,
      signal: this.host.sessionSignal,
      ...(traceId === undefined ? {} : { traceId }),
    })
    if (promise !== undefined) this.prefetched = { itemId, startedAt: now, promise }
  }

  resetForInterruption(preserveItemIds?: string | ReadonlySet<string>): void {
    this.clearDeferredFlushTimer()
    this.reflexEpoch += 1
    this.pendingAgentSeq = undefined
    const deferredSettle = this.clearDeferredDispatch()
    this.settlePendingAgent()
    deferredSettle?.()
    const prefetchedId = this.prefetched?.itemId
    const preserved = prefetchedId !== undefined && (
      typeof preserveItemIds === 'string'
        ? preserveItemIds === prefetchedId
        : preserveItemIds?.has(prefetchedId) === true
    )
    if (!preserved) this.prefetched = undefined
    this.reflexSeq += 1
  }

  /** Flush a deferred agent dispatch after a bounded grace period if a follow-up ASR final never arrives. */
  scheduleDeferredFlush(graceMs = 350): void {
    if (this.deferredAgentDispatch === undefined) return
    this.clearDeferredFlushTimer()
    this.deferredFlushTimer = setTimeout(() => {
      this.deferredFlushTimer = undefined
      this.flushDeferredAgentDispatch(true)
    }, graceMs)
    this.deferredFlushTimer.unref()
  }

  flushDeferredAgentDispatch(fromTimer = false): void {
    const deferred = this.deferredAgentDispatch
    if (deferred === undefined) {
      this.clearDeferredFlushTimer()
      return
    }
    const settleDeferred = deferred.settle ?? (() => {})
    if (this.pendingAgentSeq !== deferred.seq || this.host.isTerminated() || this.host.isInputInactive() || deferred.callSignal?.aborted) {
      this.clearDeferredFlushTimer()
      this.clearDeferredDispatch()
      if (deferred.callSignal?.aborted && this.pendingAgentSeq === deferred.seq) this.pendingAgentSeq = undefined
      settleDeferred()
      return
    }
    if (this.host.hasOpenSpeechOtherThan?.(deferred.id) === true) {
      if (!fromTimer || this.host.clearStaleOpenSpeech === undefined) return
      const now = Date.now()
      const elapsed = now - deferred.parkedAt
      const staleBeforeMs = elapsed >= DEFERRED_OPEN_SPEECH_MAX_WAIT_MS ? now : now - DEFERRED_OPEN_SPEECH_FLUSH_MS
      if (!this.host.clearStaleOpenSpeech(deferred.id, staleBeforeMs)) {
        const remainingWait = DEFERRED_OPEN_SPEECH_MAX_WAIT_MS - elapsed
        if (remainingWait > 0) this.scheduleDeferredFlush(Math.min(DEFERRED_OPEN_SPEECH_FLUSH_MS, remainingWait))
        return
      }
    }
    this.clearDeferredFlushTimer()
    this.clearDeferredDispatch()
    const isFrameStale = deferred.frame !== undefined
      && deferred.frameCapturedAt !== undefined
      && Date.now() - deferred.frameCapturedAt > MAX_PREFETCH_FRAME_AGE_MS
    if (isFrameStale && !this.host.isAgentRunning()) {
      const seq = deferred.seq
      const captureStartedAt = Date.now()
      const callSignal = deferred.callSignal
      const captureSignal = callSignal === undefined ? this.host.sessionSignal : AbortSignal.any([this.host.sessionSignal, callSignal])
      dispatchWithOptionalSkydiveFrame({
        skydive: true,
        hostCtx: this.host.hostCtx,
        sessionId: this.host.sessionId,
        signal: captureSignal,
        traceId: deferred.utterance.trace.traceId,
        isStillCurrent: () => !this.host.isTerminated() && !this.host.isInputInactive()
          && !callSignal?.aborted && this.pendingAgentSeq === seq,
        onDropped: () => { settleDeferred() },
        dispatch: (freshFrame) => {
          if (this.pendingAgentSeq !== seq || this.host.isTerminated() || this.host.isInputInactive() || callSignal?.aborted) {
            settleDeferred()
            return
          }
          const freshCapturedAt = freshFrame?.capturedAtMs ?? captureStartedAt
          if (this.host.hasOpenSpeechOtherThan?.(deferred.id) === true) {
            this.parkDeferredDispatch({
              seq,
              id: deferred.id,
              content: deferred.content,
              utterance: deferred.utterance,
              settle: settleDeferred,
              ...(callSignal === undefined ? {} : { callSignal }),
              ...(deferred.onDispatch === undefined ? {} : { onDispatch: deferred.onDispatch }),
              ...(freshFrame === undefined ? {} : { frame: freshFrame, frameCapturedAt: freshCapturedAt }),
            })
            return
          }
          this.pendingAgentSeq = undefined
          const freshEnough = freshFrame !== undefined && Date.now() - freshCapturedAt <= MAX_PREFETCH_FRAME_AGE_MS
          try {
            const payloadFrame = freshEnough ? freshFrame : undefined
            if (deferred.onDispatch !== undefined) deferred.onDispatch(payloadFrame)
            else this.host.dispatchDelegation(deferred.id, deferred.content, deferred.utterance, payloadFrame)
          } finally {
            settleDeferred()
          }
        },
      })
      return
    }
    this.pendingAgentSeq = undefined
    try {
      const payloadFrame = isFrameStale ? undefined : deferred.frame
      if (deferred.onDispatch !== undefined) deferred.onDispatch(payloadFrame)
      else this.host.dispatchDelegation(deferred.id, deferred.content, deferred.utterance, payloadFrame)
    } finally {
      settleDeferred()
    }
  }

  /** Route a verified non-greeting Omni/Skydive final transcript via Route A or Route B. */
  dispatchVerifiedUtterance(id: string, content: string, utterance: ActiveUtterance, reflex: SkydiveVoiceReflex | undefined): void {
    if (!this.host.skydive) { this.host.dispatchDelegation(id, content, utterance); return }
    if (reflex !== undefined) { this.dispatchLocalReflex(id, content, utterance, reflex); return }
    void this.dispatchAgent(id, content, utterance, 'semantic_task')
  }

  /** Dispatch an Omni-admitted or escalated desktop task with Turn-1 frame prefetching (supporting merged-segment prefetch aliases). */
  dispatchOmniTask(
    id: string,
    content: string,
    utterance: ActiveUtterance,
    reason: string,
    prefetchAliasIds?: ReadonlySet<string>,
    callSignal?: AbortSignal,
  ): Promise<void> {
    return this.dispatchAgent(id, content, utterance, reason, true, prefetchAliasIds, callSignal)
  }

  /** Dispatch a single-model (`qwen3.8-omni-flash`) Skydive turn with Turn-1 frame prefetching. */
  dispatchOwnedSkydiveTurn(
    id: string,
    content: string,
    utterance: ActiveUtterance,
    prefetchAliasIds: ReadonlySet<string> | undefined,
    onDispatch: (frame?: SkydiveInitialFramePayload) => void,
  ): Promise<void> {
    return this.dispatchAgent(id, content, utterance, 'single_model_skydive', false, prefetchAliasIds, undefined, onDispatch)
  }

  /** Route a session-owned reflex with fallback to `enqueueOwned` when explicitly escalated. */
  dispatchSessionOwnedReflex(reflex: SkydiveVoiceReflex, enqueueOwned: () => void, speakAck: (ack: string) => void): void {
    this.runReflex(reflex, () => !this.host.isTerminated() && !this.host.isInputInactive(), (outcome) => {
      if (outcome.kind === 'escalated') enqueueOwned()
      else if (outcome.spokenAck) speakAck(outcome.spokenAck)
    })
  }

  private runReflex(
    reflex: SkydiveVoiceReflex,
    isActive: () => boolean,
    onOutcome: (outcome: SkydiveVoiceReflexOutcome) => void,
    traceId?: string,
  ): void {
    const epoch = this.reflexEpoch
    void executeSkydiveVoiceReflex(this.host.hostCtx, this.host.sessionId, reflex, traceId).then((outcome) => {
      if (!isActive() || this.reflexEpoch !== epoch) return
      onOutcome(outcome)
    })
  }

  private dispatchLocalReflex(id: string, content: string, utterance: ActiveUtterance, reflex: SkydiveVoiceReflex): void {
    const seq = ++this.reflexSeq
    if (!this.host.lifecycle.claimDispatch(id, seq, 'local_reflex')) return
    this.host.emitRoute(utterance.trace, 'local_reflex', reflex.kind === 'play_control' ? `play_control:${reflex.action}` : reflex.kind)
    const requestAt = Date.now()
    if (reflex.kind !== 'play_control') this.host.recordReflexRequest(utterance.trace, requestAt)
    this.runReflex(reflex, () => !this.host.isTerminated() && !this.host.isInputInactive(), (outcome) => {
      if (outcome.kind === 'escalated') {
        this.host.lifecycle.releaseClaimForFallback(id, seq)
        void this.dispatchAgent(id, content, utterance, 'reflex_delegated')
        return
      }
      if (reflex.kind !== 'play_control' && outcome.kind === 'done' && outcome.spokenAck === undefined) {
        this.host.recordReflexAck(utterance.trace, Date.now(), requestAt)
      }
      if (outcome.spokenAck) this.host.speakAck(utterance.trace, outcome.spokenAck)
      this.host.lifecycle.settle(id, 'local_reflex_done')
    }, utterance.trace.traceId)
  }

  private dispatchAgent(
    id: string,
    content: string,
    utterance: ActiveUtterance,
    reason: string,
    alreadyClaimedByOmni = false,
    prefetchAliasIds?: ReadonlySet<string>,
    callSignal?: AbortSignal,
    onDispatch?: (frame?: SkydiveInitialFramePayload) => void,
  ): Promise<void> {
    if (callSignal?.aborted) return Promise.resolve()
    const seq = ++this.reflexSeq
    if (!alreadyClaimedByOmni && !this.host.lifecycle.claimDispatch(id, seq, 'agent')) return Promise.resolve()
    this.host.emitRoute(utterance.trace, 'agent', reason)
    if (this.host.isAgentRunning()) {
      this.clearDeferredFlushTimer()
      this.pendingAgentSeq = undefined
      const deferredSettle = this.clearDeferredDispatch()
      this.prefetched = undefined
      this.settlePendingAgent()
      deferredSettle?.()
      if (onDispatch !== undefined) onDispatch(undefined)
      else this.host.dispatchDelegation(id, content, utterance)
      return Promise.resolve()
    }
    const current = this.prefetched
    let prefetchedFrame: Promise<SkydiveInitialFramePayload | undefined> | undefined
    const isFresh = current !== undefined && Date.now() - current.startedAt <= MAX_PREFETCH_FRAME_AGE_MS
    const matchesPrefetch = isFresh
      && (current.itemId === undefined || current.itemId === id || prefetchAliasIds?.has(current.itemId) === true)
    if (matchesPrefetch) {
      this.prefetched = undefined
      prefetchedFrame = current.promise
    } else if (current !== undefined && !isFresh) {
      this.prefetched = undefined
    }
    this.clearDeferredFlushTimer()
    const deferredSettle = this.clearDeferredDispatch()
    this.settlePendingAgent()
    deferredSettle?.()
    this.pendingAgentSeq = seq
    let settled = false
    let settle!: () => void
    const done = new Promise<void>((resolve) => {
      settle = () => {
        if (settled) return
        settled = true
        if (this.pendingAgentSettle === settle) this.pendingAgentSettle = undefined
        resolve()
      }
    })
    this.pendingAgentSettle = settle
    const fallbackCapturedAt = matchesPrefetch ? current.startedAt : Date.now()
    const captureSignal = callSignal === undefined ? this.host.sessionSignal : AbortSignal.any([this.host.sessionSignal, callSignal])
    dispatchWithOptionalSkydiveFrame({
      skydive: true,
      hostCtx: this.host.hostCtx,
      sessionId: this.host.sessionId,
      signal: captureSignal,
      traceId: utterance.trace.traceId,
      isStillCurrent: () => !this.host.isTerminated() && !this.host.isInputInactive()
        && !callSignal?.aborted && this.pendingAgentSeq === seq,
      ...(prefetchedFrame === undefined ? {} : { prefetchedFrame }),
      onDropped: () => { settle() },
      dispatch: (frame) => {
        if (this.pendingAgentSeq !== seq || this.host.isTerminated() || this.host.isInputInactive() || callSignal?.aborted) {
          settle()
          return
        }
        const actualCapturedAt = frame?.capturedAtMs ?? fallbackCapturedAt
        if (this.host.hasOpenSpeechOtherThan?.(id) === true) {
          this.parkDeferredDispatch({
            seq,
            id,
            content,
            utterance,
            settle,
            ...(callSignal === undefined ? {} : { callSignal }),
            ...(onDispatch === undefined ? {} : { onDispatch }),
            ...(frame === undefined ? {} : { frame, frameCapturedAt: actualCapturedAt }),
          })
          return
        }
        this.pendingAgentSeq = undefined
        const freshEnough = frame !== undefined && Date.now() - actualCapturedAt <= MAX_PREFETCH_FRAME_AGE_MS
        try {
          const payloadFrame = freshEnough ? frame : undefined
          if (onDispatch !== undefined) onDispatch(payloadFrame)
          else this.host.dispatchDelegation(id, content, utterance, payloadFrame)
        } finally {
          settle()
        }
      },
    })
    return done
  }
}
