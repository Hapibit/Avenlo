/** Deterministic 2-route Skydive voice router: Route A (`local_reflex`, 0 LLM) vs Route B (`agent`, 1 LLM brain). */
import type { Context } from '@deepseek-ai/cordis'
import {
  dispatchWithOptionalSkydiveFrame,
  startSkydiveInitialFramePrefetch,
  type ActiveUtterance,
  type SkydiveInitialFramePayload,
  type VoiceTurnTrace,
} from './controller-helpers.js'
import { executeSkydiveVoiceReflex, type SkydiveVoiceReflex } from './skydive-reflex.js'
type SkydiveVoiceReflexOutcome = Awaited<ReturnType<typeof executeSkydiveVoiceReflex>>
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
  readonly getActiveUtterance: () => ActiveUtterance | undefined
  readonly hasOpenSpeechOtherThan?: (itemId: string) => boolean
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

export class SkydiveRouter {
  private reflexSeq = 0
  private reflexEpoch = 0
  private pendingAgentSeq: number | undefined
  private deferredAgentDispatch: {
    readonly seq: number
    readonly id: string
    readonly content: string
    readonly utterance: ActiveUtterance
    readonly frame?: SkydiveInitialFramePayload
  } | undefined
  private prefetched: PrefetchedFrame | undefined
  private deferredFlushTimer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly host: SkydiveRouterHost) {}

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

  resetForInterruption(preserveItemId?: string): void {
    this.clearDeferredFlushTimer()
    this.reflexEpoch += 1
    this.pendingAgentSeq = undefined
    this.deferredAgentDispatch = undefined
    if (preserveItemId === undefined || this.prefetched?.itemId !== preserveItemId) this.prefetched = undefined
    this.reflexSeq += 1
  }

  /** Flush a deferred agent dispatch after a bounded grace period if a follow-up ASR final never arrives. */
  scheduleDeferredFlush(graceMs = 350): void {
    if (this.deferredAgentDispatch === undefined) return
    this.clearDeferredFlushTimer()
    this.deferredFlushTimer = setTimeout(() => {
      this.deferredFlushTimer = undefined
      this.flushDeferredAgentDispatch()
    }, graceMs)
    this.deferredFlushTimer.unref()
  }

  flushDeferredAgentDispatch(): void {
    this.clearDeferredFlushTimer()
    const deferred = this.deferredAgentDispatch
    if (deferred === undefined) return
    if (this.pendingAgentSeq !== deferred.seq || this.host.isTerminated() || this.host.isInputInactive()) {
      this.deferredAgentDispatch = undefined
      return
    }
    if (this.host.hasOpenSpeechOtherThan?.(deferred.id) === true) return
    this.deferredAgentDispatch = undefined
    this.pendingAgentSeq = undefined
    this.host.dispatchDelegation(deferred.id, deferred.content, deferred.utterance, deferred.frame)
  }

  /** Route a verified non-greeting Omni/Skydive final transcript via Route A or Route B. */
  dispatchVerifiedUtterance(id: string, content: string, utterance: ActiveUtterance, reflex: SkydiveVoiceReflex | undefined): void {
    if (!this.host.skydive) { this.host.dispatchDelegation(id, content, utterance); return }
    if (reflex !== undefined) { this.dispatchLocalReflex(id, content, utterance, reflex); return }
    this.dispatchAgent(id, content, utterance, 'semantic_task')
  }

  /** Route a session-owned reflex with fallback to `enqueueOwned` when explicitly not dispatched. */
  dispatchSessionOwnedReflex(reflex: SkydiveVoiceReflex, enqueueOwned: () => void, speakAck: (ack: string) => void): void {
    this.runReflex(reflex, () => !this.host.isTerminated() && !this.host.isInputInactive(), (outcome) => {
      if (outcome.delegate) enqueueOwned()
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
      if (outcome.delegate) {
        this.host.lifecycle.releaseClaimForFallback(id, seq)
        this.dispatchAgent(id, content, utterance, 'reflex_delegated')
        return
      }
      if (reflex.kind !== 'play_control' && outcome.spokenAck === undefined) {
        this.host.recordReflexAck(utterance.trace, Date.now(), requestAt)
      }
      if (outcome.spokenAck) this.host.speakAck(utterance.trace, outcome.spokenAck)
      this.host.lifecycle.settle(id, 'local_reflex_done')
    }, utterance.trace.traceId)
  }

  private dispatchAgent(id: string, content: string, utterance: ActiveUtterance, reason: string): void {
    const seq = ++this.reflexSeq
    if (!this.host.lifecycle.claimDispatch(id, seq, 'agent')) return
    this.host.emitRoute(utterance.trace, 'agent', reason)
    if (this.host.isAgentRunning()) {
      this.clearDeferredFlushTimer()
      this.pendingAgentSeq = undefined
      this.deferredAgentDispatch = undefined
      this.prefetched = undefined
      this.host.dispatchDelegation(id, content, utterance)
      return
    }
    const current = this.prefetched
    let prefetchedFrame: Promise<SkydiveInitialFramePayload | undefined> | undefined
    if (current !== undefined && (current.itemId === undefined || current.itemId === id)) {
      this.prefetched = undefined
      prefetchedFrame = current.promise
    }
    this.clearDeferredFlushTimer()
    this.pendingAgentSeq = seq
    this.deferredAgentDispatch = undefined
    dispatchWithOptionalSkydiveFrame({
      skydive: true,
      hostCtx: this.host.hostCtx,
      sessionId: this.host.sessionId,
      signal: this.host.sessionSignal,
      traceId: utterance.trace.traceId,
      isStillCurrent: () => !this.host.isTerminated() && !this.host.isInputInactive() && this.pendingAgentSeq === seq,
      ...(prefetchedFrame === undefined ? {} : { prefetchedFrame }),
      dispatch: (frame) => {
        if (this.pendingAgentSeq !== seq || this.host.isTerminated() || this.host.isInputInactive()) return
        if (this.host.hasOpenSpeechOtherThan?.(id) === true) {
          this.deferredAgentDispatch = {
            seq,
            id,
            content,
            utterance,
            ...(frame === undefined ? {} : { frame }),
          }
          return
        }
        this.pendingAgentSeq = undefined
        this.host.dispatchDelegation(id, content, utterance, frame)
      },
    })
  }
}
