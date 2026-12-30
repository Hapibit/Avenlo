import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  buildAmbientContextFingerprint,
  buildLiveAmbientContext,
  dispatchReplannedAmbientQueue,
  drainOwnedAmbientCandidates,
  enqueueDeferredAmbient,
  isDeepFlowPulse,
  isRetryableProactiveFailure,
  parseQueuedBubbleMetadata,
  requeuePreservingMetadata,
  type AmbientAttentionGate,
  type AmbientCandidate,
  type AmbientCandidateInput,
  type AmbientEmitOptions,
  type AmbientLiveContext,
  type AmbientPresentationMode,
  type AmbientPulseContextSlice,
  type ProactiveFeedbackOutcome,
  type ReplannedAmbientQueueResult,
} from './ambient-replan-dispatcher.ts'
import type { PetBubbleAction } from './desktop.ts'
import type { PetProactiveDeliveryInput, PetProactiveDeliveryOutcome } from './proactive-delivery-bridge.ts'
import type { CompanionVoiceTier } from './proactive-prompts.ts'
import { EventDrivenWakeupController } from './proactive-replan-bridge.ts'
import { buildQuickChatBubbleActions, localDayKey, lruSet, pickDefined } from './shared.ts'

const DEFAULT_GLOBAL_MIN_GAP_MS = 20 * 60_000
const DEFAULT_MAX_DAILY_NOTICES = 4
const DEFAULT_MIN_PROACTIVITY = 40
const DEFAULT_POLL_INTERVAL_MS = 60_000
const DEFAULT_KIND_COOLDOWN_MS = 2 * 60 * 60_000
const DEFAULT_NOTICE_TTL_MS = 12_000
const DEFAULT_SETTLE_DELAY_MS = 1_500
const DIARY_QUEUE_TTL_MS = 15 * 60_000
/** Hunger threshold `[0..1]` triggering a proactive meal nudge (`0.56`). */
export const HUNGER_THRESHOLD = 0.56
/** Thirst threshold `[0..1]` triggering a proactive hydration nudge (`0.55`). */
export const THIRST_THRESHOLD = 0.55
/** Sleepiness threshold `[0..1]` triggering a proactive sleep nudge (`0.72`). */
export const SLEEPINESS_THRESHOLD = 0.72

/** Options configuring the unified global proactive cooldown budget. */
export interface ProactiveNoticeBudgetOptions {
  /** Clock provider returning epoch milliseconds (defaults to `Date.now`). */
  now?: () => number
  /** Minimum global gap in milliseconds between any proactive notices (default 20m). */
  minGapMs?: number
  /** Maximum proactive notices allowed per local calendar day (default 4; supports a dynamic resolver). */
  maxDailyNotices?: number | (() => number)
}

/**
 * Shared global anti-spam budget enforced jointly by `FlowBreakTracker` and `InnerStateNoticeScheduler`.
 */
export class ProactiveNoticeBudget {
  private readonly now: () => number
  private readonly minGapMs: number
  private readonly maxDailyNotices: number | (() => number)
  private currentDayKey: string | undefined
  private countToday = 0
  private lastAt = Number.NEGATIVE_INFINITY

  constructor(options: ProactiveNoticeBudgetOptions = {}) {
    this.now = options.now ?? Date.now
    this.minGapMs = options.minGapMs ?? DEFAULT_GLOBAL_MIN_GAP_MS
    this.maxDailyNotices = options.maxDailyNotices ?? DEFAULT_MAX_DAILY_NOTICES
  }

  private resolveMaxDailyNotices(): number {
    const raw = typeof this.maxDailyNotices === 'function' ? this.maxDailyNotices() : this.maxDailyNotices
    if (typeof raw !== 'number' || Number.isNaN(raw)) return DEFAULT_MAX_DAILY_NOTICES
    return Math.max(0, raw)
  }

  private refreshDay(nowMs: number): void {
    const key = localDayKey(nowMs)
    if (this.currentDayKey !== key) {
      this.currentDayKey = key
      this.countToday = 0
    }
  }

  /**
   * Whether another proactive notice is permitted at `nowMs`.
   * @param nowMs - Evaluation timestamp in Unix milliseconds.
   * @returns `true` if daily cap and minimum gap both allow emitting a notice.
   */
  canEmit(nowMs = this.now()): boolean {
    this.refreshDay(nowMs)
    return this.countToday < this.resolveMaxDailyNotices() && nowMs - this.lastAt >= this.minGapMs
  }

  /**
   * Record a successfully surfaced proactive notice at `nowMs`.
   * @param nowMs - Emission timestamp in Unix milliseconds.
   */
  recordEmit(nowMs = this.now()): void {
    this.refreshDay(nowMs)
    this.countToday++
    this.lastAt = nowMs
  }

  /**
   * Read current local-day emission count for diagnostics and tests.
   * @param nowMs - Evaluation timestamp in Unix milliseconds.
   * @returns Number of notices emitted on the local day containing `nowMs`.
   */
  dailyCount(nowMs = this.now()): number {
    this.refreshDay(nowMs)
    return this.countToday
  }

  /**
   * Read epoch timestamp of the most recent surfaced proactive notice.
   * @returns Unix millisecond timestamp of the last notice, or `-Infinity` if none emitted.
   */
  lastEmittedAt(): number {
    return this.lastAt
  }
}

/** Bounded snapshot of simulated companion vitals and rest phase read by `InnerStateNoticeScheduler`. */
export interface InnerStateSnapshot {
  readonly sessionId?: SessionId | null
  readonly vitals?: {
    readonly hunger: number
    readonly thirst: number
    readonly sleepiness: number
  }
  readonly resting?: 'awake' | 'nap' | 'sleep'
  /**
   * True only after the user explicitly puts the pet to sleep
   * (prevents ambient `resting === 'sleep'` from deadlocking `sleepiness >= 0.72`).
   */
  readonly userSleeping?: boolean
}

export type {
  AmbientAttentionGate,
  AmbientCandidate,
  AmbientCandidateInput,
  AmbientEmitOptions,
  AmbientLiveContext,
  AmbientPresentationMode,
  ProactiveFeedbackOutcome,
  ReplannedAmbientQueueResult,
}

/** Options configuring the proactive inner-state & diary-share bubble scheduler. */
export interface InnerStateNoticeSchedulerOptions {
  /** Clock provider returning epoch milliseconds (defaults to `Date.now`). */
  now?: () => number
  /** Shared proactive cooldown budget (defaults to a new `20m / 4-per-day` budget). */
  budget?: ProactiveNoticeBudget
  /** Optional host `avenloAttentionGate` (or lazy resolver) for ambient budget delegation. */
  attentionGate?: AmbientAttentionGate | (() => AmbientAttentionGate | undefined)
  /** Periodic poll interval in milliseconds (`<= 0` disables background timer; default 60s). */
  pollIntervalMs?: number
  /** Per-need cooldown in milliseconds between hunger, thirst, or sleepiness nudges (default 2h). */
  kindCooldownMs?: number
  /** Post-turn settle delay in milliseconds before flushing a queued diary share (default 1.5s). */
  settleDelayMs?: number
  /** Bubble display duration in milliseconds (default 12s). */
  noticeTtlMs?: number
  /** When `true`, emit standardized `[语音回复]` (`voice-reply` with `draft`) + `[打字回]` (`quick-chat`) actions on all proactive notices. */
  quickChatActions?: boolean
  /** Optional reader returning the current 4-tier local companion voice style (defaults to `'playful'`). */
  voiceTier?: () => CompanionVoiceTier
  /** Predicate returning true when every active root Session is currently idle. */
  allRootsIdle: () => boolean
  /** Predicate reading companion silence state (`true` suppresses notices). */
  isSilent: () => boolean
  /** Optional predicate reading external panic-silent state (`true` suppresses notices). */
  isPanicSilent?: () => boolean
  /** Reader returning companion proactivity `[0..100]` (`< 40` suppresses notices). */
  proactivity: () => number | undefined
  /** Optional predicate returning true when an active voice call is running. */
  hasActiveCall?: () => boolean
  /** Reader returning current simulated companion vitals and resting phase. */
  readCompanionState: () => InnerStateSnapshot | undefined
  /** Optional reader returning the latest L0 `DesktopPulseSnapshot` for boundary replanning. */
  readDesktopPulse?: () => AmbientPulseContextSlice | undefined
  /** Bubble-only silent notice publisher (zero unsolicited TTS). */
  pushNotice: (
    sessionId: SessionId | null,
    text: string,
    ttlMs: number,
    options?: {
      noticeId?: string
      actions?: readonly PetBubbleAction[]
      priority?: 'normal' | 'interactive'
      actionHint?: import('./types.ts').PetNoticeActionHint
    },
  ) => boolean
  /** Optional cross-device delivery bridge routing notices through `avenloAttentionArbiter` (`desktop_pet` vs `qq_owner_dm`). */
  deliverNotice?: (input: PetProactiveDeliveryInput) => Promise<PetProactiveDeliveryOutcome>
  /** Callback immediately clearing any active silent notice bubbles on silence/panic. */
  clearNotices: () => void
}

/**
 * Coordinates genuine companion inner-state nudges (hunger, sleepiness) and scheduled diary shares
 * under a unified anti-spam budget (`>= 20m` global min gap, `<= 4/day`, `proactivity >= 40`).
 * Strictly bubble-only (`pushSilentNotice`) with zero unsolicited TTS.
 */
const INNER_STATE_NOTICE_LINES: Readonly<Record<
  'diary' | 'sleepiness' | 'thirst' | 'hunger',
  Readonly<Record<CompanionVoiceTier, string>>
>> = {
  diary: {
    calm: '刚整理好一篇今日小记，得空时可以一起看看。',
    playful: '我刚写好了一篇小日记，要一起看看吗？',
    sassy: '刚顺手记了篇小日记，勉强给你瞄一眼，看吧？',
    concise: '新日记写好了，有空可以看一眼。',
  },
  sleepiness: {
    calm: '有点犯困了，要是暂时用不上我，我先小憩一会儿。',
    playful: '眼皮有点打架啦，要不要让我先睡一会儿？',
    sassy: '哈欠都打好几个了，还不准我去眯一会儿吗？',
    concise: '有点困了，先睡一会儿？',
  },
  thirst: {
    calm: '嗓子有点干，方便的话给我倒杯水吧。',
    playful: '嗓子有点干干的啦，要不要喂我喝口水呀？',
    sassy: '嗓子快冒烟了，好歹顺手给口水喝呗？',
    concise: '口渴了，给口水喝。',
  },
  hunger: {
    calm: '稍微有点饿了，方便的时候投喂一口就好。',
    playful: '肚子有点咕咕叫啦，要不要喂我一口？',
    sassy: '肚子都在抗议了，你不会打算一直饿着我吧？',
    concise: '有点饿了，喂一口。',
  },
}

type VitalCategory = 'sleepiness' | 'thirst' | 'hunger'

interface VitalNoticeSpec {
  readonly key: VitalCategory
  readonly prefix: string
  readonly threshold: number
  readonly quickDraft: string
  readonly directAction: { readonly id: 'feed' | 'drink' | 'sleep'; readonly label: string }
  readonly dismissLabel: string
  readonly dismissId: 'dismiss' | 'snooze'
  readonly actionHint: 'sleepy' | 'thirsty' | 'hungry'
}

const VITAL_NOTICE_SPECS: readonly VitalNoticeSpec[] = [
  {
    key: 'sleepiness',
    prefix: 'inner-sleep',
    threshold: SLEEPINESS_THRESHOLD,
    quickDraft: '困了就乖乖去睡会儿吧，晚点叫你～',
    directAction: { id: 'sleep', label: '去睡觉' },
    dismissLabel: '再陪会儿',
    dismissId: 'dismiss',
    actionHint: 'sleepy',
  },
  {
    key: 'thirst',
    prefix: 'inner-thirst',
    threshold: THIRST_THRESHOLD,
    quickDraft: '来，快喝口冰饮润润嗓子～',
    directAction: { id: 'drink', label: '喂喝水' },
    dismissLabel: '晚点',
    dismissId: 'dismiss',
    actionHint: 'thirsty',
  },
  {
    key: 'hunger',
    prefix: 'inner-hunger',
    threshold: HUNGER_THRESHOLD,
    quickDraft: '肚子饿啦？来吃口好吃的补补能量～',
    directAction: { id: 'feed', label: '喂一口' },
    dismissLabel: '晚点',
    dismissId: 'snooze',
    actionHint: 'hungry',
  },
]

/**
 * Schedules zero-token desktop pet notices for companion diary shares and inner vitals (hunger, thirst, sleepiness)
 * while respecting shared proactive budgets, attention gates, and emergency silence.
 */
export class InnerStateNoticeScheduler {
  /** Shared daily/cooldown budget guarding zero-token proactive notices. */
  readonly budget: ProactiveNoticeBudget
  private readonly now: () => number
  private readonly attentionGate: AmbientAttentionGate | (() => AmbientAttentionGate | undefined) | undefined
  private readonly kindCooldownMs: number
  private readonly settleDelayMs: number
  private readonly noticeTtlMs: number
  private readonly quickChatActions: boolean
  private readonly voiceTier: () => CompanionVoiceTier
  private readonly allRootsIdle: () => boolean
  private readonly isSilent: () => boolean
  private readonly isPanicSilent: () => boolean
  private readonly proactivity: () => number | undefined
  private readonly hasActiveCall: () => boolean
  private readonly readCompanionState: () => InnerStateSnapshot | undefined
  private readonly readDesktopPulse: () => AmbientPulseContextSlice | undefined
  private readonly pushNotice: InnerStateNoticeSchedulerOptions['pushNotice']
  private readonly deliverNotice: InnerStateNoticeSchedulerOptions['deliverNotice']
  private readonly clearNotices: () => void

  private panicSilent = false
  private disposed = false
  private pendingDelivery: Promise<void> | undefined
  private lastHungerAt = Number.NEGATIVE_INFINITY
  private lastThirstAt = Number.NEGATIVE_INFINITY
  private lastSleepinessAt = Number.NEGATIVE_INFINITY
  private pendingDiary: { sessionId: SessionId; createdAt: number } | undefined
  private readonly recentlyReplannedKeys = new Map<string, number>()
  private readonly wakeup: EventDrivenWakeupController
  private settleTimer: ReturnType<typeof setTimeout> | undefined

  constructor(options: InnerStateNoticeSchedulerOptions) {
    this.now = options.now ?? Date.now
    this.budget = options.budget ?? new ProactiveNoticeBudget({ now: this.now })
    this.attentionGate = options.attentionGate
    this.kindCooldownMs = options.kindCooldownMs ?? DEFAULT_KIND_COOLDOWN_MS
    this.settleDelayMs = options.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS
    this.noticeTtlMs = options.noticeTtlMs ?? DEFAULT_NOTICE_TTL_MS
    this.quickChatActions = options.quickChatActions === true
    this.voiceTier = options.voiceTier ?? (() => 'playful')
    this.allRootsIdle = options.allRootsIdle
    this.isSilent = options.isSilent
    this.isPanicSilent = options.isPanicSilent ?? (() => false)
    this.proactivity = options.proactivity
    this.hasActiveCall = options.hasActiveCall ?? (() => false)
    this.readCompanionState = options.readCompanionState
    this.readDesktopPulse = options.readDesktopPulse ?? (() => undefined)
    this.pushNotice = options.pushNotice
    this.deliverNotice = options.deliverNotice
    this.clearNotices = options.clearNotices

    const wakeupIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.wakeup = new EventDrivenWakeupController(
      `pet-inner-state-${randomUUID().slice(0, 8)}`,
      wakeupIntervalMs,
      this.now,
      () => this.resolveAttentionGate(),
      nowMs => this.computeNextWakeupAt(nowMs, wakeupIntervalMs),
      () => { this.evaluateNow() },
    )
    this.wakeup.sync()
  }

  private computeNextWakeupAt(nowMs: number, intervalMs: number): number | null {
    if (this.disposed || intervalMs <= 0 || this.panicSilent || this.isPanicSilent() || this.isSilent()) {
      return null
    }
    const level = this.proactivity()
    if (this.hasActiveCall() || (level !== undefined && level < DEFAULT_MIN_PROACTIVITY)) {
      return nowMs + Math.max(intervalMs, DEFAULT_POLL_INTERVAL_MS)
    }
    return nowMs + intervalMs
  }

  /** 注册或刷新事件驱动合并唤醒任务（优先托管给 `AttentionArbiter`）。 */
  attachWakeupSchedule(): void {
    this.wakeup.sync()
  }

  /** 解除旧仲裁器的唤醒注册（用于 `avenloAttentionArbiter` 热重载时干净重建）。 */
  detachWakeupSchedule(armStandaloneFallback = true): void {
    this.wakeup.detachWakeupSchedule(armStandaloneFallback)
  }

  private isFocusBlocked(gate: AmbientAttentionGate | undefined, nowMs: number): boolean {
    const level = gate?.getFocusLevel?.(nowMs)
    return level === 'L0_CODING_FLOW' || level === 'DND_OR_CALL'
  }

  private cancelSettleTimer(): void {
    if (this.settleTimer === undefined) return
    clearTimeout(this.settleTimer)
    this.settleTimer = undefined
  }

  private resolveAttentionGate(): AmbientAttentionGate | undefined {
    if (this.attentionGate === undefined) return undefined
    return typeof this.attentionGate === 'function' ? this.attentionGate() : this.attentionGate
  }

  private canEmitCategory(
    category: 'diary' | 'sleepiness' | 'thirst' | 'hunger',
    nowMs: number,
    proactivityLevel: number | undefined,
  ): boolean {
    const gate = this.resolveAttentionGate()
    if (gate !== undefined) {
      return gate.canEmitAmbient(category, nowMs, {
        silent: this.isSilent(),
        panicSilent: this.panicSilent || this.isPanicSilent(),
        hasActiveCall: this.hasActiveCall(),
        proactivity: proactivityLevel,
        minProactivity: DEFAULT_MIN_PROACTIVITY,
        categoryCooldownMs: this.kindCooldownMs,
        bypassCategoryCooldown: category === 'diary',
      })
    }
    if (!this.budget.canEmit(nowMs)) return false
    if (category === 'sleepiness') return nowMs - this.lastSleepinessAt >= this.kindCooldownMs
    if (category === 'thirst') return nowMs - this.lastThirstAt >= this.kindCooldownMs
    if (category === 'hunger') return nowMs - this.lastHungerAt >= this.kindCooldownMs
    return true
  }

  private recordCategoryEmitted(
    category: 'diary' | 'sleepiness' | 'thirst' | 'hunger',
    nowMs: number,
    skipGateRecord = false,
  ): void {
    if (category === 'sleepiness') this.lastSleepinessAt = nowMs
    else if (category === 'thirst') this.lastThirstAt = nowMs
    else if (category === 'hunger') this.lastHungerAt = nowMs
    if (!skipGateRecord) {
      const gate = this.resolveAttentionGate()
      if (gate !== undefined) {
        gate.recordAmbientEmitted(category, nowMs)
      }
    }
    this.budget.recordEmit(nowMs)
  }

  private hasPendingDiary(): boolean {
    return this.pendingDiary !== undefined
  }

  /**
   * Handle `'avenlo/companion-life-generated'` events. Queues diary share and surfaces once roots are idle.
   * @param info - Generated life artifact descriptor (`sessionId` and `kind`).
   * @returns `true` if a diary share notice was immediately surfaced.
   */
  onLifeGenerated(info: { sessionId: string; kind: 'diary' | 'dayplan' }): boolean {
    if (this.disposed || info.kind !== 'diary') return false
    const trimmed = info.sessionId.trim()
    if (!trimmed) return false
    if (this.panicSilent || this.isPanicSilent() || this.isSilent()) return false
    const sessionId = brandString<SessionId>(trimmed)
    const nowMs = this.now()
    this.pendingDiary = { sessionId, createdAt: nowMs }
    const emitted = this.evaluateNow()
    if (!emitted && this.hasPendingDiary()) {
      const level = this.proactivity()
      if (level !== undefined && level >= DEFAULT_MIN_PROACTIVITY && !this.hasActiveCall()) {
        this.enqueueDeferredCategory('diary', sessionId, INNER_STATE_NOTICE_LINES.diary[this.voiceTier()],
          this.diaryActions(sessionId), 'celebrate', DIARY_QUEUE_TTL_MS, nowMs)
        this.wakeup.requestEarlier(nowMs + this.settleDelayMs)
      }
    }
    return emitted
  }

  /** Schedule a brief post-turn check after a root Session finishes so queued diary/inner-state notices flush cleanly. */
  onRootTurnSettled(): void {
    const gate = this.resolveAttentionGate()
    if (this.disposed || (this.pendingDiary === undefined && gate?.replanAmbient === undefined)) return
    this.cancelSettleTimer()
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined
      if (!this.replanQueued(true, this.now())) {
        this.evaluateNow()
      }
    }, this.settleDelayMs)
    this.settleTimer.unref()
  }

  private resetOnSilence(): void {
    this.pendingDiary = undefined
    this.recentlyReplannedKeys.clear()
    drainOwnedAmbientCandidates(this.resolveAttentionGate(), 'inner-state', this.now())
    this.cancelSettleTimer()
    this.wakeup.clearStandalone()
    this.clearNotices()
  }

  /**
   * Immediately abort queued notices and clear active bubbles on `'avenlo/panic-silent'`.
   * @param silent - Whether emergency silence is engaged.
   */
  onPanicSilent(silent: boolean): void {
    this.panicSilent = silent
    if (silent) this.resetOnSilence()
    else this.wakeup.sync()
  }

  /**
   * Immediately abort queued notices and clear active bubbles when `'avenlo/silent-changed'` mutes.
   * @param silent - Whether explicit companion silence is engaged.
   */
  onSilentChanged(silent: boolean): void {
    if (!silent) {
      this.panicSilent = false
      this.wakeup.sync()
      return
    }
    this.resetOnSilence()
  }

  private diaryActions(targetSession: SessionId): readonly PetBubbleAction[] {
    return this.quickChatActions
      ? buildQuickChatBubbleActions('快给我看看你刚写的小日记～', targetSession)
      : [{ id: 'open-session', label: '去看看', primary: true, sessionId: targetSession }, { id: 'dismiss', label: '晚点看' }]
  }

  private enqueueDeferredCategory(
    category: 'diary' | VitalCategory,
    targetSession: SessionId | null,
    text: string,
    actions: readonly PetBubbleAction[],
    actionHint: 'celebrate' | 'sleepy' | 'thirsty' | 'hungry',
    ttlMs: number,
    nowMs: number,
  ): void {
    const gate = this.resolveAttentionGate()
    if (gate?.enqueueAmbient === undefined) return
    const pulse = this.readDesktopPulse()
    const inFlow = !this.allRootsIdle() || isDeepFlowPulse(pulse)
    const contextFingerprint = buildAmbientContextFingerprint(pulse, targetSession)
    enqueueDeferredAmbient(gate, {
      category,
      dedupeKey: `inner-state:${category}:${targetSession ?? 'global'}`,
      sessionId: targetSession,
      text,
      ttlMs,
      createdAt: nowMs,
      requireWorkflowBoundary: true,
      presentationMode: inFlow ? 'peripheral-glow' : 'bubble',
      ...pickDefined({ contextFingerprint }),
      payload: { source: 'inner-state', kind: category, actions, actionHint, ttlMs: this.noticeTtlMs },
    })
  }

  private replanQueued(atWorkflowBoundary: boolean, nowMs: number): boolean {
    if (this.disposed || this.panicSilent || this.isPanicSilent() || this.isSilent() || this.hasActiveCall()) return false
    const level = this.proactivity()
    if (level === undefined || level < DEFAULT_MIN_PROACTIVITY || !this.allRootsIdle()) return false
    const gate = this.resolveAttentionGate()
    if (gate?.replanAmbient === undefined || this.isFocusBlocked(gate, nowMs)) return false
    const pulse = this.readDesktopPulse()
    const outcome = dispatchReplannedAmbientQueue({
      gate,
      liveContext: buildLiveAmbientContext({
        pulse,
        sessionId: this.pendingDiary?.sessionId ?? this.readCompanionState()?.sessionId,
        allRootsIdle: this.allRootsIdle(),
        atWorkflowBoundary,
        nowMs,
      }),
      nowMs,
      recentlyDispatchedKeys: this.recentlyReplannedKeys,
      acceptCandidate: item => parseQueuedBubbleMetadata(item).source === 'inner-state',
      shouldDropBlocked: () => this.disposed || this.panicSilent || this.isPanicSilent() || this.isSilent() || this.hasActiveCall(),
      canEmitCandidate: (candidate, emitOpts) => gate.canEmitAmbient(candidate.category, nowMs, {
        silent: this.isSilent(),
        panicSilent: this.panicSilent || this.isPanicSilent(),
        hasActiveCall: this.hasActiveCall(),
        proactivity: level,
        minProactivity: DEFAULT_MIN_PROACTIVITY,
        categoryCooldownMs: this.kindCooldownMs,
        bypassCategoryCooldown: candidate.category === 'diary',
        ...emitOpts,
      }),
      emitCandidate: (candidate, resolvedMode, isGlow) => {
        const meta = parseQueuedBubbleMetadata(candidate)
        const category = candidate.category === 'diary' || candidate.category === 'sleepiness'
          || candidate.category === 'thirst' || candidate.category === 'hunger' ? candidate.category : 'sleepiness'
        const targetSid = candidate.sessionId ? brandString<SessionId>(candidate.sessionId) : null
        const prefix = category === 'diary' ? 'inner-diary' : VITAL_NOTICE_SPECS.find(s => s.key === category)?.prefix ?? 'inner-vital'
        const hint = meta.actionHint === 'celebrate' || meta.actionHint === 'thirsty' || meta.actionHint === 'hungry'
          ? meta.actionHint
          : 'sleepy'
        const dedupeKey = candidate.dedupeKey || candidate.id
        return this.emitCategoryNotice(
          category, `${prefix}-${randomUUID()}`, targetSid, candidate.text,
          meta.actions ?? [], hint, nowMs,
          resolvedMode === 'peripheral-glow' || isGlow ? 'normal' : 'interactive',
          (reason) => {
            this.recentlyReplannedKeys.delete(dedupeKey)
            const blocked = this.disposed || this.panicSilent || this.isPanicSilent() || this.isSilent() || this.hasActiveCall()
            if (!blocked && isRetryableProactiveFailure(reason) && candidate.expiresAt > this.now()) {
              requeuePreservingMetadata(gate, candidate)
            }
          },
        )
      },
    })
    return outcome.delivered > 0
  }

  private emitCategoryNotice(
    category: 'diary' | VitalCategory,
    noticeId: string,
    targetSession: SessionId | null,
    text: string,
    actions: readonly PetBubbleAction[],
    actionHint: 'celebrate' | 'sleepy' | 'thirsty' | 'hungry',
    nowMs: number,
    priority: 'normal' | 'interactive' = 'interactive',
    onAsyncFailed?: (reason?: string) => void,
  ): boolean {
    const commitDelivered = (viaArbiter: boolean): void => {
      if (category === 'diary') this.pendingDiary = undefined
      lruSet(this.recentlyReplannedKeys, `inner-state:${category}:${targetSession ?? 'global'}`, nowMs, 32)
      this.recordCategoryEmitted(category, nowMs, viaArbiter)
    }
    if (this.deliverNotice !== undefined) {
      if (this.pendingDelivery !== undefined) return false
      const handleFailed = (reason?: string): void => {
        if (this.disposed) return
        if (onAsyncFailed !== undefined) {
          onAsyncFailed(reason)
          return
        }
        const blocked = this.panicSilent || this.isPanicSilent() || this.isSilent() || this.hasActiveCall()
        if (blocked || !isRetryableProactiveFailure(reason)) return
        const retryNow = this.now()
        if (category === 'diary' && this.pendingDiary !== undefined) {
          this.enqueueDeferredCategory('diary', targetSession, text, actions, 'celebrate', DIARY_QUEUE_TTL_MS, retryNow)
          this.wakeup.requestEarlier(retryNow + this.settleDelayMs)
        } else if (category !== 'diary') {
          this.enqueueDeferredCategory(
            category, targetSession, text, actions, actionHint, Math.min(this.kindCooldownMs, 30 * 60_000), retryNow,
          )
        }
      }
      const task = this.deliverNotice({
        source: 'inner-state',
        category,
        sessionId: targetSession,
        text,
        ttlMs: this.noticeTtlMs,
        options: { noticeId, actions, priority, actionHint },
        nowMs,
      }).then((outcome) => {
        if (this.disposed) return
        if (outcome.delivered) commitDelivered(outcome.viaArbiter)
        else handleFailed(outcome.reason)
      }).catch((error: unknown) => {
        console.warn('pet: inner-state proactive delivery failed:', error instanceof Error ? error.message : String(error))
        handleFailed('arbiter_dispatch_error')
      }).finally(() => {
        if (this.pendingDelivery === task) this.pendingDelivery = undefined
      })
      this.pendingDelivery = task
      return true
    }
    if (!this.pushNotice(targetSession, text, this.noticeTtlMs, {
      noticeId,
      actions,
      priority,
      actionHint,
    })) {
      return false
    }
    commitDelivered(false)
    return true
  }

  /** Wait for any in-flight cross-device proactive delivery to settle (for deterministic tests). */
  flushPendingDelivery(): Promise<void> {
    return this.pendingDelivery ?? Promise.resolve()
  }

  /**
   * Deterministically evaluate pending diary shares and companion vitals against the global proactive budget.
   * @returns True when a bubble notice was accepted by at least one ready pet.
   */
  evaluateNow(): boolean {
    const nowMs = this.now()
    if (this.pendingDiary !== undefined && nowMs - this.pendingDiary.createdAt > DIARY_QUEUE_TTL_MS) {
      this.pendingDiary = undefined
    }
    if (this.disposed || this.panicSilent || this.isPanicSilent() || this.isSilent() || this.hasActiveCall()) return false
    if (this.isFocusBlocked(this.resolveAttentionGate(), nowMs)) return false
    const level = this.proactivity()
    if (level === undefined || level < DEFAULT_MIN_PROACTIVITY) return false
    const tier = this.voiceTier()

    if (!this.allRootsIdle()) {
      if (this.pendingDiary !== undefined) {
        const targetSession = this.pendingDiary.sessionId
        this.enqueueDeferredCategory('diary', targetSession, INNER_STATE_NOTICE_LINES.diary[tier],
          this.diaryActions(targetSession), 'celebrate', DIARY_QUEUE_TTL_MS, nowMs)
      }
      return false
    }

    if (this.replanQueued(false, nowMs)) return true

    if (this.pendingDiary !== undefined) {
      const targetSession = this.pendingDiary.sessionId
      const actions = this.diaryActions(targetSession)
      if (this.canEmitCategory('diary', nowMs, level)) {
        return this.emitCategoryNotice(
          'diary', `inner-diary-${randomUUID()}`, targetSession,
          INNER_STATE_NOTICE_LINES.diary[tier], actions, 'celebrate', nowMs,
        )
      }
      this.enqueueDeferredCategory('diary', targetSession, INNER_STATE_NOTICE_LINES.diary[tier],
        actions, 'celebrate', DIARY_QUEUE_TTL_MS, nowMs)
      return false
    }

    const snapshot = this.readCompanionState()
    const vitals = snapshot?.vitals
    if (vitals === undefined || snapshot?.userSleeping === true) return false
    const targetSession = snapshot?.sessionId ?? null

    for (const spec of VITAL_NOTICE_SPECS) {
      if (vitals[spec.key] < spec.threshold) continue
      const actions: readonly PetBubbleAction[] = this.quickChatActions
        ? buildQuickChatBubbleActions(spec.quickDraft, targetSession, spec.directAction)
        : [
          { id: spec.directAction.id, label: spec.directAction.label, primary: true },
          { id: spec.dismissId, label: spec.dismissLabel },
        ]
      if (!this.canEmitCategory(spec.key, nowMs, level)) {
        this.enqueueDeferredCategory(spec.key, targetSession, INNER_STATE_NOTICE_LINES[spec.key][tier],
          actions, spec.actionHint, Math.min(this.kindCooldownMs, 30 * 60_000), nowMs)
        continue
      }
      return this.emitCategoryNotice(
        spec.key, `${spec.prefix}-${randomUUID()}`, targetSession,
        INNER_STATE_NOTICE_LINES[spec.key][tier], actions, spec.actionHint, nowMs,
      )
    }

    return false
  }

  /** Stop scheduled wakeup tasks and discard queued notices cleanly on shutdown. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.pendingDiary = undefined
    this.cancelSettleTimer()
    this.wakeup.dispose()
  }
}
