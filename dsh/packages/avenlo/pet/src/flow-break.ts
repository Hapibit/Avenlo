import { randomUUID } from 'node:crypto'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  buildAmbientContextFingerprint,
  buildLiveAmbientContext,
  detectPulseBoundaryTransition,
  dispatchReplannedAmbientQueue,
  drainOwnedAmbientCandidates,
  enqueueDeferredAmbient,
  isDeepFlowPulse,
  isRetryableProactiveFailure,
  parseQueuedBubbleMetadata,
  requeuePreservingMetadata,
} from './ambient-replan-dispatcher.ts'
import type { PetBubbleAction } from './desktop.ts'
import type { AmbientAttentionGate } from './inner-state-notices.ts'
import type { PetProactiveDeliveryInput, PetProactiveDeliveryOutcome } from './proactive-delivery-bridge.ts'
import { buildQuickChatBubbleActions, isRecord, localDayKey, lruSet, pickDefined } from './shared.ts'
import { PET_OWNER_SESSION } from './store.ts'

const BUCKET_MS = 5 * 60_000
const DEFAULT_GAP_RESET_MS = 30 * 60_000
const DEFAULT_IDLE_DELAY_MS = 25_000
const DEFAULT_COOLDOWN_MS = 2 * 60 * 60_000
const DEFAULT_MIN_BUCKETS = 18
const DEFAULT_MIN_COMPLETED_TURNS = 8
const DEFAULT_MIN_EXTERNAL_FOCUS_MS = 50 * 60_000
const DEFAULT_MAX_DAILY_NOTICES = 2
const DEFAULT_MIN_PROACTIVITY = 40
const DEFAULT_NOTICE_TTL_MS = 10_000

const BREAK_NOTICES = [
  '连续专注挺久啦，趁现在收尾顺便站起来喝口水、远眺一下吧。',
  '刚刚这一段推进很稳，活动一下肩膀、放松下眼睛再继续吧。',
] as const

/** Subset of `DesktopPulseSnapshot` consumed by `FlowBreakTracker` for external IDE focus detection. */
export interface FlowDesktopPulseInput {
  readonly enabled: boolean
  readonly paused: boolean
  readonly category: string
  readonly processTag?: string
  readonly idleMs: number
  readonly continuousCategoryMs: number
}

/** Shared proactive cooldown budget coordinating across break reminders and inner-state notices. */
export interface ProactiveNoticeBudgetLike {
  canEmit(nowMs?: number): boolean
  recordEmit(nowMs?: number): void
}

/** Options configuring the in-memory flow-protection break reminder tracker. */
export interface FlowBreakTrackerOptions {
  /** Clock provider returning epoch milliseconds (defaults to `Date.now`). */
  now?: () => number
  /** Predicate returning true when every active root Session is currently idle. */
  allRootsIdle: () => boolean
  /** Callback projecting a transient silent bubble; returns true if at least one ready pet accepted it. */
  pushNotice: (
    sessionId: SessionId,
    text: string,
    ttlMs: number,
    options?: {
      noticeId?: string
      actions?: readonly PetBubbleAction[]
      priority?: 'normal' | 'interactive'
      actionHint?: import('./types.ts').PetNoticeActionHint
    },
  ) => boolean
  /** Optional cross-device delivery bridge routing break check-ins through `avenloAttentionArbiter`. */
  deliverNotice?: (input: PetProactiveDeliveryInput) => Promise<PetProactiveDeliveryOutcome>
  /** Optional predicate reading companion silence state (`true` suppresses notices). */
  isSilent?: () => boolean
  /** Optional predicate reading global panic-silent state (`true` suppresses notices). */
  isPanicSilent?: () => boolean
  /** Optional predicate returning true when an active voice call is running (`true` suppresses notices). */
  hasActiveCall?: () => boolean
  /** Optional shared proactive cooldown budget (`>= 20m` gap, `<= 4/day`). */
  budget?: ProactiveNoticeBudgetLike
  /** Optional host `avenloAttentionGate` (or lazy resolver) for unified ambient budget delegation. */
  attentionGate?: AmbientAttentionGate | (() => AmbientAttentionGate | undefined)
  /** Optional reader returning companion proactivity `[0..100]` (`< 40` suppresses notices). */
  proactivity?: () => number | undefined
  /** Active gap threshold in milliseconds that resets accumulated continuous work buckets (default 30m). */
  gapResetMs?: number
  /** Idle settle delay in milliseconds after a settled completed turn (default 25s). */
  idleDelayMs?: number
  /** Cooldown in milliseconds between break reminders (default 2h). */
  cooldownMs?: number
  /** Minimum distinct 5-minute active buckets required before arming (default 18). */
  minBuckets?: number
  /** Minimum completed turns required before arming (default 8). */
  minCompletedTurns?: number
  /** Minimum continuous external IDE/docs focus milliseconds from `avenloDesktopPulse` before suggesting a break (default 50m). */
  minExternalFocusMs?: number
  /** Maximum break reminders allowed per local calendar day (default 2). */
  maxDailyNotices?: number
  /** Duration in milliseconds for the projected silent bubble (default 10s). */
  noticeTtlMs?: number
}

function isTrackedActivityEvent(event: unknown): { kind: 'user' | 'turn-start' | 'tool-call' | 'turn-end'; completed: boolean } | undefined {
  const record = isRecord(event) ? event : undefined
  const type = record?.type
  if (type === 'turn/start') return { kind: 'turn-start', completed: false }
  if (type === 'tool/call') return { kind: 'tool-call', completed: false }
  if (type === 'user/message') {
    const data = isRecord(record?.data) ? record.data : undefined
    const sourceKind = isRecord(data?.source) ? data.source.kind : undefined
    return sourceKind === 'user' ? { kind: 'user', completed: false } : undefined
  }
  if (type === 'turn/end') {
    const data = isRecord(record?.data) ? record.data : undefined
    const reasonKind = isRecord(data?.reason) ? data.reason.kind : undefined
    return { kind: 'turn-end', completed: reasonKind === 'completed' }
  }
  return undefined
}

/**
 * Pure in-memory flow-protection break reminder tracker driven solely by root Session timestamps.
 * Never reads conversation text, writes Session history, persists state, or wakes TTS.
 */
export class FlowBreakTracker {
  private readonly now: () => number
  private readonly allRootsIdle: () => boolean
  private readonly pushNotice: FlowBreakTrackerOptions['pushNotice']
  private readonly deliverNotice: FlowBreakTrackerOptions['deliverNotice']
  private readonly isSilent: () => boolean
  private readonly isPanicSilent: () => boolean
  private readonly hasActiveCall: () => boolean
  private readonly budget: ProactiveNoticeBudgetLike | undefined
  private readonly attentionGate: AmbientAttentionGate | (() => AmbientAttentionGate | undefined) | undefined
  private readonly proactivity: () => number | undefined
  private readonly gapResetMs: number
  private readonly idleDelayMs: number
  private readonly cooldownMs: number
  private readonly minBuckets: number
  private readonly minCompletedTurns: number
  private readonly minExternalFocusMs: number
  private readonly maxDailyNotices: number
  private readonly noticeTtlMs: number

  private readonly buckets = new Set<number>()
  private completedTurns = 0
  private lastActivityAt: number | undefined
  private lastNoticeAt = Number.NEGATIVE_INFINITY
  private dailyNotices = 0
  private currentDayKey: string | undefined
  private noticeCursor = 0
  private pendingTimer: ReturnType<typeof setTimeout> | undefined
  private lastPulse: FlowDesktopPulseInput | undefined
  private readonly recentlyReplannedKeys = new Map<string, number>()
  private pendingDelivery: Promise<void> | undefined
  private disposed = false

  constructor(options: FlowBreakTrackerOptions) {
    this.now = options.now ?? Date.now
    this.allRootsIdle = options.allRootsIdle
    this.pushNotice = options.pushNotice
    this.deliverNotice = options.deliverNotice
    this.isSilent = options.isSilent ?? (() => false)
    this.isPanicSilent = options.isPanicSilent ?? (() => false)
    this.hasActiveCall = options.hasActiveCall ?? (() => false)
    this.budget = options.budget
    this.attentionGate = options.attentionGate
    this.proactivity = options.proactivity ?? (() => undefined)
    this.gapResetMs = options.gapResetMs ?? DEFAULT_GAP_RESET_MS
    this.idleDelayMs = options.idleDelayMs ?? DEFAULT_IDLE_DELAY_MS
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS
    this.minBuckets = options.minBuckets ?? DEFAULT_MIN_BUCKETS
    this.minCompletedTurns = options.minCompletedTurns ?? DEFAULT_MIN_COMPLETED_TURNS
    this.minExternalFocusMs = options.minExternalFocusMs ?? DEFAULT_MIN_EXTERNAL_FOCUS_MS
    this.maxDailyNotices = options.maxDailyNotices ?? DEFAULT_MAX_DAILY_NOTICES
    this.noticeTtlMs = options.noticeTtlMs ?? DEFAULT_NOTICE_TTL_MS
  }

  private cancelTimer(): void {
    if (this.pendingTimer === undefined) return
    clearTimeout(this.pendingTimer)
    this.pendingTimer = undefined
  }

  private refreshDay(nowMs: number): void {
    const dayKey = localDayKey(nowMs)
    if (this.currentDayKey !== dayKey) {
      this.currentDayKey = dayKey
      this.dailyNotices = 0
    }
  }

  /**
   * Observe one committed root Session lifecycle event using timestamps and event kind only.
   * @param sessionId - Exact live root Session identity.
   * @param event - Session event envelope.
   */
  observe(sessionId: SessionId, event: unknown): void {
    if (this.disposed) return
    const tracked = isTrackedActivityEvent(event)
    if (tracked === undefined) return

    const nowMs = this.now()
    this.refreshDay(nowMs)
    if (this.lastActivityAt !== undefined && nowMs - this.lastActivityAt > this.gapResetMs) {
      this.buckets.clear()
      this.completedTurns = 0
      this.cancelTimer()
    }
    this.lastActivityAt = nowMs
    this.buckets.add(Math.floor(nowMs / BUCKET_MS))

    if (tracked.kind !== 'turn-end') {
      this.cancelTimer()
      return
    }
    if (!tracked.completed) return
    this.completedTurns++

    if (this.buckets.size < this.minBuckets || this.completedTurns < this.minCompletedTurns) return
    this.cancelTimer()
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = undefined
      if (!this.tryEmit(sessionId)) {
        this.replanQueued(sessionId, true)
      }
    }, this.idleDelayMs)
    this.pendingTimer.unref()
  }

  /**
   * Fuse privacy-filtered `avenloDesktopPulse` rhythm (e.g. external IDE coding `>= 50m`) with a brief pause window.
   * @param pulse - Current L0 desktop pulse snapshot.
   * @param fallbackSessionId - Optional bound/active root Session identity (`PET_OWNER_SESSION` when none).
   * @returns `true` when a break reminder bubble was surfaced.
   */
  observeDesktopPulse(pulse: FlowDesktopPulseInput, fallbackSessionId?: SessionId | null): boolean {
    if (this.disposed || !pulse.enabled || pulse.paused) return false
    const previousPulse = this.lastPulse
    this.lastPulse = pulse
    const targetSession = fallbackSessionId ?? PET_OWNER_SESSION
    const boundaryArrived = detectPulseBoundaryTransition(previousPulse, pulse)
    const isFocusedWork = pulse.category === 'coding' || pulse.category === 'terminal' || pulse.category === 'docs'
    if (isFocusedWork && pulse.continuousCategoryMs >= this.minExternalFocusMs) {
      if (pulse.idleMs < 3_000 || !this.allRootsIdle()) {
        this.enqueueDeferredBreak(targetSession, pulse, this.now())
        return false
      }
      if (pulse.idleMs <= 180_000) {
        if (this.tryEmit(targetSession)) return true
      }
    }
    if (boundaryArrived) {
      return this.replanQueued(targetSession, true)
    }
    return false
  }

  private resolveAttentionGate(): AmbientAttentionGate | undefined {
    if (this.attentionGate === undefined) return undefined
    return typeof this.attentionGate === 'function' ? this.attentionGate() : this.attentionGate
  }

  private isFocusBlocked(gate: AmbientAttentionGate | undefined, nowMs: number): boolean {
    const level = gate?.getFocusLevel?.(nowMs)
    return level === 'L0_CODING_FLOW' || level === 'DND_OR_CALL'
  }

  private enqueueDeferredBreak(
    sessionId: SessionId,
    pulse: FlowDesktopPulseInput | undefined,
    nowMs: number,
  ): void {
    const gate = this.resolveAttentionGate()
    if (gate?.enqueueAmbient === undefined) return
    this.refreshDay(nowMs)
    if (this.disposed || this.dailyNotices >= this.maxDailyNotices || nowMs - this.lastNoticeAt < this.cooldownMs) return
    if (this.isSilent() || this.isPanicSilent() || this.hasActiveCall()) return
    const level = this.proactivity()
    if (level !== undefined && level < DEFAULT_MIN_PROACTIVITY) return
    const text = BREAK_NOTICES[this.noticeCursor % BREAK_NOTICES.length] ?? BREAK_NOTICES[0]
    const actions = buildQuickChatBubbleActions('刚忙完这一小段，陪我歇两分钟聊两句～')
    const inFlow = !this.allRootsIdle() || isDeepFlowPulse(pulse)
    const contextFingerprint = buildAmbientContextFingerprint(pulse, sessionId)
    enqueueDeferredAmbient(gate, {
      category: 'flow-break',
      dedupeKey: `flow-break:${sessionId}`,
      sessionId,
      text,
      ttlMs: Math.min(this.cooldownMs, 30 * 60_000),
      createdAt: nowMs,
      requireWorkflowBoundary: true,
      presentationMode: inFlow ? 'peripheral-glow' : 'bubble',
      ...pickDefined({ contextFingerprint }),
      payload: { source: 'flow-break', actions, actionHint: 'comfort', ttlMs: this.noticeTtlMs },
    })
  }

  private replanQueued(sessionId: SessionId, atWorkflowBoundary: boolean): boolean {
    if (this.disposed || this.isSilent() || this.isPanicSilent() || this.hasActiveCall() || !this.allRootsIdle()) return false
    const nowMs = this.now()
    this.refreshDay(nowMs)
    if (this.dailyNotices >= this.maxDailyNotices || nowMs - this.lastNoticeAt < this.cooldownMs) return false
    const level = this.proactivity()
    if (level !== undefined && level < DEFAULT_MIN_PROACTIVITY) return false
    const gate = this.resolveAttentionGate()
    if (gate?.replanAmbient === undefined || this.isFocusBlocked(gate, nowMs)) return false
    const outcome = dispatchReplannedAmbientQueue({
      gate,
      liveContext: buildLiveAmbientContext({
        pulse: this.lastPulse,
        sessionId,
        allRootsIdle: this.allRootsIdle(),
        atWorkflowBoundary,
        nowMs,
      }),
      nowMs,
      recentlyDispatchedKeys: this.recentlyReplannedKeys,
      acceptCandidate: item => parseQueuedBubbleMetadata(item).source === 'flow-break',
      shouldDropBlocked: () => this.disposed || this.isSilent() || this.isPanicSilent() || this.hasActiveCall(),
      canEmitCandidate: (candidate, emitOpts) => gate.canEmitAmbient(candidate.category, nowMs, {
        silent: this.isSilent(),
        panicSilent: this.isPanicSilent(),
        hasActiveCall: this.hasActiveCall(),
        ...pickDefined({ proactivity: level }),
        minProactivity: DEFAULT_MIN_PROACTIVITY,
        categoryCooldownMs: this.cooldownMs,
        ...emitOpts,
      }),
      emitCandidate: (candidate, resolvedMode, isGlow) => {
        const meta = parseQueuedBubbleMetadata(candidate)
        const targetSid = (candidate.sessionId ?? sessionId) as SessionId
        const actions = meta.actions ?? buildQuickChatBubbleActions('刚忙完这一小段，陪我歇两分钟聊两句～')
        const dedupeKey = candidate.dedupeKey || candidate.id
        return this.dispatchBreakNotice(targetSid, candidate.text, meta.ttlMs ?? this.noticeTtlMs, {
          noticeId: `flow-break-${randomUUID()}`,
          actions,
          priority: resolvedMode === 'peripheral-glow' || isGlow ? 'normal' : 'interactive',
          actionHint: meta.actionHint ?? 'comfort',
        }, nowMs, gate, (reason) => {
          this.recentlyReplannedKeys.delete(dedupeKey)
          const blocked = this.disposed || this.isSilent() || this.isPanicSilent() || this.hasActiveCall()
          if (!blocked && isRetryableProactiveFailure(reason) && candidate.expiresAt > this.now()) {
            requeuePreservingMetadata(gate, candidate)
          }
        })
      },
    })
    return outcome.delivered > 0
  }

  private dispatchBreakNotice(
    sessionId: SessionId,
    text: string,
    ttlMs: number,
    options: {
      noticeId: string
      actions: readonly PetBubbleAction[]
      priority: 'normal' | 'interactive'
      actionHint: import('./types.ts').PetNoticeActionHint
    },
    nowMs: number,
    gate: AmbientAttentionGate | undefined,
    onAsyncFailed?: (reason?: string) => void,
  ): boolean {
    const commitDelivered = (viaArbiter: boolean): void => {
      this.noticeCursor++
      this.dailyNotices++
      this.lastNoticeAt = nowMs
      lruSet(this.recentlyReplannedKeys, `flow-break:${sessionId}`, nowMs, 32)
      if (!viaArbiter) gate?.recordAmbientEmitted('flow-break', nowMs)
      this.budget?.recordEmit(nowMs)
      this.buckets.clear()
      this.completedTurns = 0
    }
    if (this.deliverNotice !== undefined) {
      if (this.pendingDelivery !== undefined) return false
      const task = this.deliverNotice({
        source: 'flow-break',
        category: 'flow-break',
        sessionId,
        text,
        ttlMs,
        options,
        nowMs,
      }).then((outcome) => {
        if (this.disposed) return
        if (outcome.delivered) commitDelivered(outcome.viaArbiter)
        else onAsyncFailed?.(outcome.reason)
      }).catch((error: unknown) => {
        console.warn('pet: flow-break proactive delivery failed:', error instanceof Error ? error.message : String(error))
        onAsyncFailed?.('arbiter_dispatch_error')
      }).finally(() => {
        if (this.pendingDelivery === task) this.pendingDelivery = undefined
      })
      this.pendingDelivery = task
      return true
    }
    if (!this.pushNotice(sessionId, text, ttlMs, options)) {
      return false
    }
    commitDelivered(false)
    return true
  }

  /** Wait for any in-flight cross-device proactive delivery to settle (for deterministic tests). */
  flushPendingDelivery(): Promise<void> {
    return this.pendingDelivery ?? Promise.resolve()
  }

  private tryEmit(sessionId: SessionId): boolean {
    if (this.disposed) return false
    const nowMs = this.now()
    this.refreshDay(nowMs)
    if (this.dailyNotices >= this.maxDailyNotices) return false
    if (nowMs - this.lastNoticeAt < this.cooldownMs) return false
    if (this.isSilent() || this.isPanicSilent() || this.hasActiveCall()) return false
    const level = this.proactivity()
    if (level !== undefined && level < DEFAULT_MIN_PROACTIVITY) return false
    if (!this.allRootsIdle()) {
      this.enqueueDeferredBreak(sessionId, this.lastPulse, nowMs)
      return false
    }
    const gate = this.resolveAttentionGate()
    if (this.isFocusBlocked(gate, nowMs)) return false
    if (gate !== undefined) {
      if (!gate.canEmitAmbient('flow-break', nowMs, {
        silent: this.isSilent(),
        panicSilent: this.isPanicSilent(),
        hasActiveCall: this.hasActiveCall(),
        ...pickDefined({ proactivity: level }),
        minProactivity: DEFAULT_MIN_PROACTIVITY,
        categoryCooldownMs: this.cooldownMs,
      })) {
        this.enqueueDeferredBreak(sessionId, this.lastPulse, nowMs)
        return false
      }
    } else if (this.budget !== undefined && !this.budget.canEmit(nowMs)) {
      return false
    }

    const text = BREAK_NOTICES[this.noticeCursor % BREAK_NOTICES.length] ?? BREAK_NOTICES[0]
    const actions = buildQuickChatBubbleActions('刚忙完这一小段，陪我歇两分钟聊两句～')
    return this.dispatchBreakNotice(sessionId, text, this.noticeTtlMs, {
      noticeId: `flow-break-${randomUUID()}`,
      actions,
      priority: 'interactive',
      actionHint: 'comfort',
    }, nowMs, gate)
  }

  /** Immediately cancel any armed idle settle timer (e.g. on panic-silent or silence toggle). */
  abortPending(): void {
    this.cancelTimer()
    this.recentlyReplannedKeys.clear()
    drainOwnedAmbientCandidates(this.resolveAttentionGate(), 'flow-break', this.now())
  }

  /** Cancel any pending idle settle timer cleanly when shutting down. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancelTimer()
  }
}
