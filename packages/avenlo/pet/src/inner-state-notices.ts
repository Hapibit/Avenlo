import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PetBubbleAction } from './desktop.ts'
import type { CompanionVoiceTier } from './proactive-prompts.ts'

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

function localDayKey(epochMs: number): string {
  const date = new Date(epochMs)
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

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

/** User response outcome recorded against proactive ambient notices for cooldown self-calibration. */
export type ProactiveFeedbackOutcome = 'replied' | 'dismissed' | 'ignored' | 'silenced_after'

/** Minimal ambient-channel contract of host `avenloAttentionGate` service. */
export interface AmbientAttentionGate {
  canEmitAmbient(
    category: string,
    nowMs?: number,
    options?: {
      readonly silent?: boolean
      readonly panicSilent?: boolean
      readonly hasActiveCall?: boolean
      readonly proactivity?: number | undefined
      readonly minProactivity?: number
      readonly minGapMs?: number
      readonly maxDailyNotices?: number
      readonly categoryCooldownMs?: number
      readonly bypassCategoryCooldown?: boolean
    },
  ): boolean
  recordAmbientEmitted(category: string, nowMs?: number): void
  recordAmbientFeedback?(category: string, outcome: ProactiveFeedbackOutcome, nowMs?: number): unknown
  supersedeAmbientIgnored?(
    category: string,
    outcome: Exclude<ProactiveFeedbackOutcome, 'ignored'>,
    nowMs?: number,
  ): unknown
  hydrateAmbientCalibration?(entries: readonly {
    readonly category: string
    readonly cooldownMultiplier: number
    readonly consecutiveNegative: number
    readonly positiveStreak: number
    readonly replied: number
    readonly dismissed: number
    readonly ignored: number
    readonly silencedAfter: number
    readonly lastFeedbackAt?: number
  }[]): void
  getAmbientCalibration?(category: string): {
    readonly cooldownMultiplier: number
    readonly consecutiveNegative: number
  } | undefined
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

function buildQuickChatActions(
  draft: string,
  sessionId?: SessionId | null,
  directAction?: { readonly id: 'feed' | 'drink' | 'sleep'; readonly label: string },
): readonly PetBubbleAction[] {
  const thirdAction: PetBubbleAction = directAction === undefined
    ? { id: 'start-call', label: '连续通话', ...(sessionId ? { sessionId } : {}) }
    : { id: directAction.id, label: directAction.label, ...(sessionId ? { sessionId } : {}) }
  return [
    { id: 'voice-reply', label: '语音回复', primary: true, ...(sessionId ? { sessionId } : {}), draft },
    { id: 'quick-chat', label: '打字回', ...(sessionId ? { sessionId } : {}), draft },
    thirdAction,
  ]
}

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
  private readonly pushNotice: InnerStateNoticeSchedulerOptions['pushNotice']
  private readonly clearNotices: () => void

  private panicSilent = false
  private disposed = false
  private lastHungerAt = Number.NEGATIVE_INFINITY
  private lastThirstAt = Number.NEGATIVE_INFINITY
  private lastSleepinessAt = Number.NEGATIVE_INFINITY
  private pendingDiary: { sessionId: SessionId; createdAt: number } | undefined
  private pollTimer: ReturnType<typeof setInterval> | undefined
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
    this.pushNotice = options.pushNotice
    this.clearNotices = options.clearNotices

    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    if (pollIntervalMs > 0) {
      this.pollTimer = setInterval(() => {
        this.evaluateNow()
      }, pollIntervalMs)
      this.pollTimer.unref()
    }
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

  private canSurfaceBase(): { readonly allowed: boolean; readonly proactivity?: number } {
    if (this.disposed) return { allowed: false }
    if (this.panicSilent || this.isPanicSilent()) return { allowed: false }
    if (this.isSilent()) return { allowed: false }
    const level = this.proactivity()
    if (level === undefined || level < DEFAULT_MIN_PROACTIVITY) return { allowed: false }
    if (this.hasActiveCall()) return { allowed: false }
    if (!this.allRootsIdle()) return { allowed: false }
    return { allowed: true, proactivity: level }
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

  private recordCategoryEmitted(category: 'diary' | 'sleepiness' | 'thirst' | 'hunger', nowMs: number): void {
    if (category === 'sleepiness') this.lastSleepinessAt = nowMs
    else if (category === 'thirst') this.lastThirstAt = nowMs
    else if (category === 'hunger') this.lastHungerAt = nowMs
    const gate = this.resolveAttentionGate()
    if (gate !== undefined) {
      gate.recordAmbientEmitted(category, nowMs)
    }
    this.budget.recordEmit(nowMs)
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
    this.pendingDiary = {
      sessionId: brandString<SessionId>(trimmed),
      createdAt: this.now(),
    }
    return this.evaluateNow()
  }

  /**
   * Schedule a brief post-turn check after a root Session finishes so queued diary shares surface cleanly.
   */
  onRootTurnSettled(): void {
    if (this.disposed || this.pendingDiary === undefined) return
    this.cancelSettleTimer()
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined
      this.evaluateNow()
    }, this.settleDelayMs)
    this.settleTimer.unref()
  }

  /**
   * Immediately abort queued notices and clear active bubbles on `'avenlo/panic-silent'`.
   * @param silent - Whether emergency silence is engaged.
   */
  onPanicSilent(silent: boolean): void {
    this.panicSilent = silent
    if (!silent) return
    this.pendingDiary = undefined
    this.cancelSettleTimer()
    this.clearNotices()
  }

  /**
   * Immediately abort queued notices and clear active bubbles when `'avenlo/silent-changed'` mutes.
   * @param silent - Whether explicit companion silence is engaged.
   */
  onSilentChanged(silent: boolean): void {
    if (!silent) {
      this.panicSilent = false
      return
    }
    this.pendingDiary = undefined
    this.cancelSettleTimer()
    this.clearNotices()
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
    const base = this.canSurfaceBase()
    if (!base.allowed) return false

    const tier = this.voiceTier()

    if (this.pendingDiary !== undefined && this.canEmitCategory('diary', nowMs, base.proactivity)) {
      const targetSession = this.pendingDiary.sessionId
      const noticeId = `inner-diary-${randomUUID()}`
      const actions: readonly PetBubbleAction[] = this.quickChatActions
        ? buildQuickChatActions('快给我看看你刚写的小日记～', targetSession)
        : [
          { id: 'open-session', label: '去看看', primary: true, sessionId: targetSession },
          { id: 'dismiss', label: '晚点看' },
        ]
      if (this.pushNotice(targetSession, INNER_STATE_NOTICE_LINES.diary[tier], this.noticeTtlMs, {
        noticeId,
        actions,
        priority: 'interactive',
        actionHint: 'celebrate',
      })) {
        this.pendingDiary = undefined
        this.recordCategoryEmitted('diary', nowMs)
        return true
      }
      return false
    }

    const snapshot = this.readCompanionState()
    const vitals = snapshot?.vitals
    if (vitals === undefined || snapshot?.userSleeping === true) return false
    const targetSession = snapshot?.sessionId ?? null

    if (vitals.sleepiness >= SLEEPINESS_THRESHOLD && this.canEmitCategory('sleepiness', nowMs, base.proactivity)) {
      const noticeId = `inner-sleep-${randomUUID()}`
      const actions: readonly PetBubbleAction[] = this.quickChatActions
        ? buildQuickChatActions('困了就乖乖去睡会儿吧，晚点叫你～', targetSession, { id: 'sleep', label: '去睡觉' })
        : [
          { id: 'sleep', label: '去睡觉', primary: true },
          { id: 'dismiss', label: '再陪会儿' },
        ]
      if (this.pushNotice(targetSession, INNER_STATE_NOTICE_LINES.sleepiness[tier], this.noticeTtlMs, {
        noticeId,
        actions,
        priority: 'interactive',
        actionHint: 'sleepy',
      })) {
        this.recordCategoryEmitted('sleepiness', nowMs)
        return true
      }
      return false
    }

    if (vitals.thirst >= THIRST_THRESHOLD && this.canEmitCategory('thirst', nowMs, base.proactivity)) {
      const noticeId = `inner-thirst-${randomUUID()}`
      const actions: readonly PetBubbleAction[] = this.quickChatActions
        ? buildQuickChatActions('来，快喝口冰饮润润嗓子～', targetSession, { id: 'drink', label: '喂喝水' })
        : [
          { id: 'drink', label: '喂喝水', primary: true },
          { id: 'dismiss', label: '晚点' },
        ]
      if (this.pushNotice(targetSession, INNER_STATE_NOTICE_LINES.thirst[tier], this.noticeTtlMs, {
        noticeId,
        actions,
        priority: 'interactive',
        actionHint: 'thirsty',
      })) {
        this.recordCategoryEmitted('thirst', nowMs)
        return true
      }
      return false
    }

    if (vitals.hunger >= HUNGER_THRESHOLD && this.canEmitCategory('hunger', nowMs, base.proactivity)) {
      const noticeId = `inner-hunger-${randomUUID()}`
      const actions: readonly PetBubbleAction[] = this.quickChatActions
        ? buildQuickChatActions('肚子饿啦？来吃口好吃的补补能量～', targetSession, { id: 'feed', label: '喂一口' })
        : [
          { id: 'feed', label: '喂一口', primary: true },
          { id: 'snooze', label: '晚点' },
        ]
      if (this.pushNotice(targetSession, INNER_STATE_NOTICE_LINES.hunger[tier], this.noticeTtlMs, {
        noticeId,
        actions,
        priority: 'interactive',
        actionHint: 'hungry',
      })) {
        this.recordCategoryEmitted('hunger', nowMs)
        return true
      }
    }

    return false
  }

  /** Stop periodic timers and discard queued notices cleanly on shutdown. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.pendingDiary = undefined
    this.cancelSettleTimer()
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
  }
}
