/** 宿主级双通道注意力门控：隔离低优陪伴提醒（ambient）与高优结构化升级（escalation）。 */
import { randomUUID } from 'node:crypto'

const DEFAULT_AMBIENT_MIN_GAP_MS = 20 * 60_000
const DEFAULT_AMBIENT_MAX_DAILY = 4
const DEFAULT_AMBIENT_CATEGORY_COOLDOWN_MS = 2 * 60 * 60_000
const DEFAULT_AMBIENT_MIN_PROACTIVITY = 40
const DEFAULT_AMBIENT_MAX_CANDIDATES = 5
const DEFAULT_AMBIENT_CANDIDATE_TTL_MS = 15 * 60_000
const DEFAULT_MAX_ESCALATIONS_PER_SESSION = 16
const GLOBAL_SESSION_BUCKET = '__global__'

function localDayKey(epochMs: number): string {
  const date = new Date(epochMs)
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

function normalizeSessionId(sessionId: string | null | undefined): string | null {
  if (typeof sessionId !== 'string') return null
  const trimmed = sessionId.trim()
  return trimmed.length > 0 ? trimmed : null
}

function sessionBucketKey(sessionId: string | null): string {
  return sessionId ?? GLOBAL_SESSION_BUCKET
}

/** 构造 `AttentionGate` 时的预算、有界容量与宿主环境读取选项。 */
export interface AttentionGateOptions {
  /** 时钟函数，默认 `Date.now`。 */
  readonly now?: () => number
  /** `ambient` 通道全局最小间隔（毫秒，默认 20 分钟）。 */
  readonly minGapMs?: number
  /** `ambient` 通道本地自然日上限（默认 4 次）。 */
  readonly maxDailyNotices?: number
  /** `ambient` 通道同类冷却时长（毫秒，默认 2 小时）。 */
  readonly categoryCooldownMs?: number
  /** `ambient` 通道最低主动度门槛（默认 40）。 */
  readonly minProactivity?: number
  /** `ambient` 候选池有界上限（默认 5 条）。 */
  readonly maxCandidates?: number
  /** `ambient` 候选默认 TTL（毫秒，默认 15 分钟）。 */
  readonly defaultCandidateTtlMs?: number
  /** `escalation` 通道单会话有界上限（默认 16 条）。 */
  readonly maxEscalationsPerSession?: number
  /** 读取全局显式静默态。 */
  readonly isSilent?: () => boolean
  /** 读取外部全局 `panic-silent` 状态。 */
  readonly isPanicSilent?: () => boolean
  /** 读取当前是否存在活跃通话。 */
  readonly hasActiveCall?: () => boolean
  /** 读取当前搭子主动度 `[0..100]`。 */
  readonly readProactivity?: () => number | undefined
  /** `escalation` 变更时的只读广播回调。 */
  readonly onEscalationChanged?: (event: AttentionEscalationChangedEvent) => void
}

/** 单次 `canEmitAmbient` 判定时可覆盖的上下文参数。 */
export interface AmbientEmitOptions {
  readonly silent?: boolean
  readonly panicSilent?: boolean
  readonly hasActiveCall?: boolean
  readonly proactivity?: number | undefined
  readonly minProactivity?: number
  readonly minGapMs?: number
  readonly maxDailyNotices?: number
  readonly categoryCooldownMs?: number
  readonly bypassCategoryCooldown?: boolean
}

/** 入队 `ambient` 候选池时的输入结构。 */
export interface AmbientCandidateInput {
  readonly category: string
  readonly dedupeKey?: string
  readonly sessionId?: string | null
  readonly text: string
  readonly ttlMs?: number
  readonly createdAt?: number
  readonly payload?: Record<string, unknown>
}

/** 存储在 `ambient` 候选池中的标准化只读记录。 */
export interface AmbientCandidate {
  readonly id: string
  readonly category: string
  readonly dedupeKey: string
  readonly sessionId: string | null
  readonly text: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly payload?: Record<string, unknown>
}

/** 结构化升级严重级别。 */
export type EscalationSeverity = 'info' | 'warning' | 'critical'

/** Pro-Memory 主动提醒用户反馈结果分类，用于动态自校准冷却周期。 */
export type ProactiveFeedbackOutcome = 'replied' | 'dismissed' | 'ignored' | 'silenced_after'

/** 单个主动提醒类别的反馈自校准状态只读快照。 */
export interface AmbientCalibrationSnapshot {
  readonly category: string
  /** 冷却周期缩放系数（`[0.65, 4.0]`，初始为 `1.0`）。 */
  readonly cooldownMultiplier: number
  /** 连续负反馈计数（用于连续打扰时同步拉长全局最小防打扰间隔）。 */
  readonly consecutiveNegative: number
  /** 连续正向互动计数。 */
  readonly positiveStreak: number
  readonly replied: number
  readonly dismissed: number
  readonly ignored: number
  readonly silencedAfter: number
  readonly lastFeedbackAt?: number
}

/** 上报 `escalation` 升级项时的输入结构。 */
export interface AttentionEscalationInput {
  readonly id?: string
  readonly sessionId?: string | null
  readonly kind: string
  readonly dedupeKey?: string
  readonly title: string
  readonly detail?: string
  readonly severity?: EscalationSeverity
  readonly createdAt?: number
  readonly metadata?: Record<string, unknown>
}

/** 持久化在内存有界表中的结构化升级记录。 */
export interface AttentionEscalation {
  readonly id: string
  readonly sessionId: string | null
  readonly kind: string
  readonly dedupeKey: string
  readonly title: string
  readonly detail?: string
  readonly severity: EscalationSeverity
  readonly createdAt: number
  readonly updatedAt: number
  readonly occurrences: number
  /** `panic-silent` 激活期间标记为挂起待展示，静默解除后恢复为 `false`。 */
  readonly suspended: boolean
  readonly metadata?: Record<string, unknown>
}

/** `'avenlo/attention-escalation-changed'` 只读广播载荷。 */
export interface AttentionEscalationChangedEvent {
  readonly action: 'raised' | 'updated' | 'acknowledged' | 'cleared' | 'panic-silent-changed'
  readonly sessionId: string | null
  readonly escalationId?: string
  readonly panicSilent: boolean
  readonly count: number
}

/** `listEscalations` 可选过滤参数。 */
export interface ListEscalationsOptions {
  /** 是否包含因 `panic-silent` 挂起的升级项（默认 `true`）。 */
  readonly includeSuspended?: boolean
}

/** 宿主通过 `Context['avenloAttentionGate']` 暴露的双通道门控接口。 */
export interface AttentionGateService {
  /**
   * Return whether a low-priority ambient notice may emit right now under global gap, daily cap, cooldown, silence, and proactivity gates.
   * @param category - Ambient notice category key subject to per-category cooldown.
   * @param nowMs - Optional evaluation timestamp in milliseconds (defaults to the gate clock).
   * @param options - Optional ambient gate evaluation flags.
   * @returns `true` when the ambient notice is permitted to emit.
   */
  canEmitAmbient(category: string, nowMs?: number, options?: AmbientEmitOptions): boolean
  /**
   * Record that an ambient notice emitted so global gap, daily quota, and category cooldown update immediately.
   * @param category - Ambient notice category key that emitted.
   * @param nowMs - Optional emission timestamp in milliseconds (defaults to the gate clock).
   */
  recordAmbientEmitted(category: string, nowMs?: number): void
  /**
   * Enqueue a bounded, TTL-scoped ambient candidate for later draining.
   * @param candidate - Ambient candidate payload to enqueue.
   * @returns Normalized stored ambient candidate with assigned identity and expiry.
   */
  enqueueAmbient(candidate: AmbientCandidateInput): AmbientCandidate
  /**
   * Remove expired ambient candidates and drain all currently retained entries in queue order.
   * @param nowMs - Optional evaluation timestamp in milliseconds (defaults to the gate clock).
   * @returns Drained non-expired ambient candidates.
   */
  drainAmbient(nowMs?: number): readonly AmbientCandidate[]
  /**
   * Raise or deduplicate-update a high-priority structured attention escalation isolated from ambient budgets.
   * @param item - Structured escalation input payload.
   * @returns Created or updated escalation snapshot.
   */
  raiseEscalation(item: AttentionEscalationInput): AttentionEscalation
  /**
   * List active structured escalations, optionally filtered by root session and suspension visibility.
   * @param sessionId - Optional root Session filter (`null` for global escalations, `undefined` for all).
   * @param options - Optional filtering flags such as `includeSuspended`.
   * @returns Matching escalation snapshots.
   */
  listEscalations(sessionId?: string | null, options?: ListEscalationsOptions): readonly AttentionEscalation[]
  /**
   * Acknowledge and clear one escalation by identifier.
   * @param id - Escalation identifier to acknowledge.
   * @returns `true` if an active escalation matched and was removed.
   */
  acknowledgeEscalation(id: string): boolean
  /**
   * Clear all active escalations associated with a given root session (or global scope when `null`).
   * @param sessionId - Target root Session identifier, or `null` for global escalations.
   * @returns Number of removed escalations.
   */
  clearSessionEscalations(sessionId: string | null): number
  /**
   * Toggle panic-silence suspension for escalations and ambient emission without dropping queued escalations.
   * @param silent - Effective panic-silence flag (`true` suspends display; `false` resumes).
   */
  setPanicSilent(silent: boolean): void
  /**
   * Record user response outcome (`replied` / `dismissed` / `ignored` / `silenced_after`) for an ambient notice
   * category so subsequent cooldowns self-calibrate automatically (Pro-Memory feedback loop).
   * @param category - Ambient notice category key.
   * @param outcome - Observed user feedback outcome.
   * @param nowMs - Optional feedback timestamp in Unix milliseconds.
   * @returns Updated calibration snapshot for the category.
   */
  recordAmbientFeedback?(category: string, outcome: ProactiveFeedbackOutcome, nowMs?: number): AmbientCalibrationSnapshot
  /**
   * Read the current self-calibrated cooldown multiplier and feedback counters for an ambient category.
   * @param category - Ambient notice category key.
   * @returns Current calibration snapshot (defaults to `cooldownMultiplier: 1.0` when uncalibrated).
   */
  getAmbientCalibration?(category: string): AmbientCalibrationSnapshot
  /**
   * Supersede a tentative auto-`'ignored'` outcome with a later observed `'replied'`, `'dismissed'`,
   * or `'silenced_after'` feedback within the response/silence window without double-penalizing.
   * @param category - Ambient notice category key.
   * @param outcome - Observed replacement user feedback outcome.
   * @param nowMs - Optional epoch timestamp in milliseconds for deterministic calibration.
   * @returns Updated calibration snapshot after applying the replacement outcome.
   */
  supersedeAmbientIgnored?(
    category: string,
    outcome: Exclude<ProactiveFeedbackOutcome, 'ignored'>,
    nowMs?: number,
  ): AmbientCalibrationSnapshot
  /**
   * Hydrate persisted calibration snapshots across daemon restarts without overwriting newer live updates.
   * @param entries - Previously persisted per-category calibration snapshots.
   */
  hydrateAmbientCalibration?(entries: readonly AmbientCalibrationSnapshot[]): void
}

interface StoredCalibration {
  cooldownMultiplier: number
  consecutiveNegative: number
  positiveStreak: number
  replied: number
  dismissed: number
  ignored: number
  silencedAfter: number
  lastFeedbackAt?: number
  lastIgnoredRollback?: {
    readonly cooldownMultiplier: number
    readonly consecutiveNegative: number
    readonly positiveStreak: number
  }
}

const MIN_CALIBRATION_MULTIPLIER = 0.65
const MAX_CALIBRATION_MULTIPLIER = 4.0

function roundMultiplier(value: number): number {
  const clamped = Math.max(MIN_CALIBRATION_MULTIPLIER, Math.min(MAX_CALIBRATION_MULTIPLIER, value))
  return Math.round(clamped * 1000) / 1000
}

interface StoredEscalation {
  readonly id: string
  readonly sessionId: string | null
  readonly kind: string
  readonly dedupeKey: string
  title: string
  detail?: string
  severity: EscalationSeverity
  readonly createdAt: number
  updatedAt: number
  occurrences: number
  metadata?: Record<string, unknown>
}

/**
 * 双通道注意力门控：
 * - `ambient`：低优陪伴提醒，受 20m 全局间隔、4 次/日、2h 同类冷却、主动度与静默/通话态约束，允许静默跳过；
 * - `escalation`：高优结构化升级，硬隔离于 `ambient` 预算与主动度，永不静默丢弃，仅在 `panic-silent` 时挂起待展示。
 */
export class AttentionGate implements AttentionGateService {
  private readonly now: () => number
  private readonly minGapMs: number
  private readonly maxDailyNotices: number
  private readonly categoryCooldownMs: number
  private readonly minProactivity: number
  private readonly maxCandidates: number
  private readonly defaultCandidateTtlMs: number
  private readonly maxEscalationsPerSession: number
  private readonly isSilentFn: () => boolean
  private readonly isPanicSilentFn: () => boolean
  private readonly hasActiveCallFn: () => boolean
  private readonly readProactivityFn: (() => number | undefined) | undefined
  private readonly onEscalationChanged: ((event: AttentionEscalationChangedEvent) => void) | undefined

  private panicSilentFlag = false
  private currentDayKey: string | undefined
  private ambientCountToday = 0
  private lastAmbientAt = Number.NEGATIVE_INFINITY
  private readonly lastAmbientByCategory = new Map<string, number>()
  private readonly calibrationByCategory = new Map<string, StoredCalibration>()
  private readonly ambientPool: AmbientCandidate[] = []
  private readonly escalationsByBucket = new Map<string, StoredEscalation[]>()

  constructor(options: AttentionGateOptions = {}) {
    this.now = options.now ?? Date.now
    this.minGapMs = options.minGapMs ?? DEFAULT_AMBIENT_MIN_GAP_MS
    this.maxDailyNotices = options.maxDailyNotices ?? DEFAULT_AMBIENT_MAX_DAILY
    this.categoryCooldownMs = options.categoryCooldownMs ?? DEFAULT_AMBIENT_CATEGORY_COOLDOWN_MS
    this.minProactivity = options.minProactivity ?? DEFAULT_AMBIENT_MIN_PROACTIVITY
    this.maxCandidates = Math.max(1, Math.floor(options.maxCandidates ?? DEFAULT_AMBIENT_MAX_CANDIDATES))
    this.defaultCandidateTtlMs = options.defaultCandidateTtlMs ?? DEFAULT_AMBIENT_CANDIDATE_TTL_MS
    this.maxEscalationsPerSession = Math.max(
      1,
      Math.floor(options.maxEscalationsPerSession ?? DEFAULT_MAX_ESCALATIONS_PER_SESSION),
    )
    this.isSilentFn = options.isSilent ?? (() => false)
    this.isPanicSilentFn = options.isPanicSilent ?? (() => false)
    this.hasActiveCallFn = options.hasActiveCall ?? (() => false)
    this.readProactivityFn = options.readProactivity
    this.onEscalationChanged = options.onEscalationChanged
  }

  private refreshDay(nowMs: number): void {
    const key = localDayKey(nowMs)
    if (this.currentDayKey !== key) {
      this.currentDayKey = key
      this.ambientCountToday = 0
    }
  }

  private isEffectivelyPanicSilent(): boolean {
    return this.panicSilentFlag || this.isPanicSilentFn()
  }

  private pruneExpiredAmbient(nowMs: number): void {
    for (let index = this.ambientPool.length - 1; index >= 0; index -= 1) {
      const candidate = this.ambientPool[index]
      if (candidate !== undefined && candidate.expiresAt <= nowMs) {
        this.ambientPool.splice(index, 1)
      }
    }
  }

  private totalEscalationCount(): number {
    let total = 0
    for (const items of this.escalationsByBucket.values()) {
      total += items.length
    }
    return total
  }

  private toPublicEscalation(stored: StoredEscalation): AttentionEscalation {
    return {
      id: stored.id,
      sessionId: stored.sessionId,
      kind: stored.kind,
      dedupeKey: stored.dedupeKey,
      title: stored.title,
      ...(stored.detail === undefined ? {} : { detail: stored.detail }),
      severity: stored.severity,
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
      occurrences: stored.occurrences,
      suspended: this.isEffectivelyPanicSilent(),
      ...(stored.metadata === undefined ? {} : { metadata: { ...stored.metadata } }),
    }
  }

  private emitEscalationChanged(
    action: AttentionEscalationChangedEvent['action'],
    sessionId: string | null,
    escalationId?: string,
  ): void {
    if (this.onEscalationChanged === undefined) return
    try {
      this.onEscalationChanged({
        action,
        sessionId,
        ...(escalationId === undefined ? {} : { escalationId }),
        panicSilent: this.isEffectivelyPanicSilent(),
        count: this.totalEscalationCount(),
      })
    } catch (emitError) {
      void emitError
    }
  }

  /**
   * 同步 `panic-silent` 状态：`ambient` 候选池允许清空跳过，`escalation` 永不丢弃仅切换挂起态。
   */
  setPanicSilent(silent: boolean): void {
    const previous = this.isEffectivelyPanicSilent()
    this.panicSilentFlag = silent
    if (silent) {
      this.ambientPool.length = 0
    }
    const next = this.isEffectivelyPanicSilent()
    if (next !== previous) {
      this.emitEscalationChanged('panic-silent-changed', null)
    }
  }

  /**
   * 判定指定类别的低优陪伴提醒在 `nowMs` 是否允许展示。
   */
  canEmitAmbient(category: string, nowMs = this.now(), options: AmbientEmitOptions = {}): boolean {
    const panicSilent = options.panicSilent ?? this.isEffectivelyPanicSilent()
    if (panicSilent) return false
    const silent = options.silent ?? this.isSilentFn()
    if (silent) return false
    const hasActiveCall = options.hasActiveCall ?? this.hasActiveCallFn()
    if (hasActiveCall) return false

    const minProactivity = options.minProactivity ?? this.minProactivity
    const proactivity = 'proactivity' in options
      ? options.proactivity
      : this.readProactivityFn !== undefined
        ? this.readProactivityFn()
        : 100
    if (proactivity === undefined || !Number.isFinite(proactivity) || proactivity <= 0 || proactivity < minProactivity) {
      return false
    }

    this.refreshDay(nowMs)
    const normalizedCategory = category.trim()
    const calibration = normalizedCategory.length > 0 ? this.calibrationByCategory.get(normalizedCategory) : undefined
    const calibrationMult = calibration?.cooldownMultiplier ?? 1
    // 调用方参数仅允许收紧宿主天花板，绝不可放宽全局日上限或最小防打扰间隔；连续负反馈达到 >=3 次时额外拉长防打扰间隔。
    const effectiveMaxDaily = options.maxDailyNotices !== undefined
      ? Math.min(this.maxDailyNotices, options.maxDailyNotices)
      : this.maxDailyNotices
    const baseMinGapMs = options.minGapMs !== undefined
      ? Math.max(this.minGapMs, options.minGapMs)
      : this.minGapMs
    const effectiveMinGapMs = calibration !== undefined && calibration.consecutiveNegative >= 3
      ? Math.round(baseMinGapMs * Math.min(2.5, calibrationMult))
      : baseMinGapMs
    if (this.ambientCountToday >= effectiveMaxDaily) return false
    if (nowMs - this.lastAmbientAt < effectiveMinGapMs) return false

    if (options.bypassCategoryCooldown !== true && normalizedCategory.length > 0) {
      const lastCategoryAt = this.lastAmbientByCategory.get(normalizedCategory) ?? Number.NEGATIVE_INFINITY
      const baseCooldownMs = options.categoryCooldownMs ?? this.categoryCooldownMs
      const cooldownMs = Math.round(baseCooldownMs * calibrationMult)
      if (nowMs - lastCategoryAt < cooldownMs) return false
    }
    return true
  }

  /**
   * 记录用户对主动提醒的响应反馈，在有界范围 `[0.65, 4.0]` 内动态校准该类别冷却周期。
   */
  recordAmbientFeedback(
    category: string,
    outcome: ProactiveFeedbackOutcome,
    nowMs = this.now(),
  ): AmbientCalibrationSnapshot {
    const normalizedCategory = category.trim() || 'default'
    let entry = this.calibrationByCategory.get(normalizedCategory)
    if (entry === undefined) {
      entry = {
        cooldownMultiplier: 1,
        consecutiveNegative: 0,
        positiveStreak: 0,
        replied: 0,
        dismissed: 0,
        ignored: 0,
        silencedAfter: 0,
      }
      this.calibrationByCategory.set(normalizedCategory, entry)
      while (this.calibrationByCategory.size > 64) {
        const oldest = this.calibrationByCategory.keys().next()
        if (oldest.done) break
        this.calibrationByCategory.delete(oldest.value)
      }
    }
    switch (outcome) {
      case 'replied':
        entry.replied += 1
        entry.positiveStreak += 1
        entry.consecutiveNegative = 0
        entry.cooldownMultiplier = roundMultiplier(entry.cooldownMultiplier * 0.85)
        delete entry.lastIgnoredRollback
        break
      case 'dismissed':
        entry.dismissed += 1
        entry.consecutiveNegative += 1
        entry.positiveStreak = 0
        entry.cooldownMultiplier = roundMultiplier(entry.cooldownMultiplier * 1.5)
        delete entry.lastIgnoredRollback
        break
      case 'ignored':
        entry.lastIgnoredRollback = {
          cooldownMultiplier: entry.cooldownMultiplier,
          consecutiveNegative: entry.consecutiveNegative,
          positiveStreak: entry.positiveStreak,
        }
        entry.ignored += 1
        entry.consecutiveNegative += 1
        entry.positiveStreak = 0
        entry.cooldownMultiplier = roundMultiplier(entry.cooldownMultiplier * 1.2)
        break
      case 'silenced_after':
        entry.silencedAfter += 1
        entry.consecutiveNegative += 2
        entry.positiveStreak = 0
        entry.cooldownMultiplier = roundMultiplier(entry.cooldownMultiplier * 2.0)
        delete entry.lastIgnoredRollback
        break
    }
    entry.lastFeedbackAt = nowMs
    return this.getAmbientCalibration(normalizedCategory)
  }

  /**
   * 当延迟回复/手动关闭/静默发生在有效响应窗内时，无损回滚先前的自动 `ignored` 试算并应用真实反馈结果。
   */
  supersedeAmbientIgnored(
    category: string,
    outcome: Exclude<ProactiveFeedbackOutcome, 'ignored'>,
    nowMs = this.now(),
  ): AmbientCalibrationSnapshot {
    const normalizedCategory = category.trim() || 'default'
    const entry = this.calibrationByCategory.get(normalizedCategory)
    if (entry !== undefined && entry.ignored > 0 && entry.lastIgnoredRollback !== undefined) {
      entry.ignored -= 1
      entry.cooldownMultiplier = entry.lastIgnoredRollback.cooldownMultiplier
      entry.consecutiveNegative = entry.lastIgnoredRollback.consecutiveNegative
      entry.positiveStreak = entry.lastIgnoredRollback.positiveStreak
      delete entry.lastIgnoredRollback
    }
    return this.recordAmbientFeedback(normalizedCategory, outcome, nowMs)
  }

  /**
   * 启动时恢复持久化的反馈自校准状态（仅填充尚无在线记录的类别，不覆盖新反馈）。
   */
  hydrateAmbientCalibration(entries: readonly AmbientCalibrationSnapshot[]): void {
    for (const snap of entries) {
      const normalizedCategory = snap.category.trim()
      if (!normalizedCategory || this.calibrationByCategory.has(normalizedCategory)) continue
      this.calibrationByCategory.set(normalizedCategory, {
        cooldownMultiplier: roundMultiplier(snap.cooldownMultiplier),
        consecutiveNegative: Math.max(0, Math.trunc(snap.consecutiveNegative)),
        positiveStreak: Math.max(0, Math.trunc(snap.positiveStreak)),
        replied: Math.max(0, Math.trunc(snap.replied)),
        dismissed: Math.max(0, Math.trunc(snap.dismissed)),
        ignored: Math.max(0, Math.trunc(snap.ignored)),
        silencedAfter: Math.max(0, Math.trunc(snap.silencedAfter)),
        ...(snap.lastFeedbackAt !== undefined && Number.isFinite(snap.lastFeedbackAt)
          ? { lastFeedbackAt: snap.lastFeedbackAt }
          : {}),
      })
      if (this.calibrationByCategory.size >= 64) break
    }
  }

  /**
   * 读取指定主动提醒类别的当前反馈自校准状态（未校准过时默认 `cooldownMultiplier = 1`）。
   */
  getAmbientCalibration(category: string): AmbientCalibrationSnapshot {
    const normalizedCategory = category.trim() || 'default'
    const entry = this.calibrationByCategory.get(normalizedCategory)
    if (entry === undefined) {
      return {
        category: normalizedCategory,
        cooldownMultiplier: 1,
        consecutiveNegative: 0,
        positiveStreak: 0,
        replied: 0,
        dismissed: 0,
        ignored: 0,
        silencedAfter: 0,
      }
    }
    return {
      category: normalizedCategory,
      cooldownMultiplier: entry.cooldownMultiplier,
      consecutiveNegative: entry.consecutiveNegative,
      positiveStreak: entry.positiveStreak,
      replied: entry.replied,
      dismissed: entry.dismissed,
      ignored: entry.ignored,
      silencedAfter: entry.silencedAfter,
      ...(entry.lastFeedbackAt === undefined ? {} : { lastFeedbackAt: entry.lastFeedbackAt }),
    }
  }

  /**
   * 记录一次已展示的低优陪伴提醒，推进全局日配额、最小间隔与同类冷却。
   */
  recordAmbientEmitted(category: string, nowMs = this.now()): void {
    this.refreshDay(nowMs)
    this.ambientCountToday += 1
    this.lastAmbientAt = nowMs
    const normalizedCategory = category.trim()
    if (normalizedCategory.length > 0) {
      this.lastAmbientByCategory.delete(normalizedCategory)
      this.lastAmbientByCategory.set(normalizedCategory, nowMs)
      while (this.lastAmbientByCategory.size > 64) {
        const oldest = this.lastAmbientByCategory.keys().next()
        if (oldest.done) break
        this.lastAmbientByCategory.delete(oldest.value)
      }
    }
  }

  /**
   * 向有界 `ambient` 候选池写入候选项，按 `dedupeKey`（缺省回退 `category`）去重合并并淘汰过期/最旧项。
   */
  enqueueAmbient(candidate: AmbientCandidateInput): AmbientCandidate {
    const createdAt = candidate.createdAt ?? this.now()
    this.pruneExpiredAmbient(createdAt)
    const category = candidate.category.trim()
    const dedupeKey = (candidate.dedupeKey?.trim() ?? '') || category
    const ttlMs = candidate.ttlMs ?? this.defaultCandidateTtlMs
    const expiresAt = createdAt + ttlMs
    const sessionId = normalizeSessionId(candidate.sessionId)
    const payload = candidate.payload === undefined ? undefined : { ...candidate.payload }

    const existingIndex = this.ambientPool.findIndex(item => item.dedupeKey === dedupeKey)
    const existing = existingIndex >= 0 ? this.ambientPool[existingIndex] : undefined
    if (existing !== undefined) {
      const merged: AmbientCandidate = {
        id: existing.id,
        category,
        dedupeKey,
        sessionId,
        text: candidate.text,
        createdAt,
        expiresAt,
        ...(payload === undefined ? {} : { payload }),
      }
      this.ambientPool.splice(existingIndex, 1)
      this.ambientPool.push(merged)
      return merged
    }

    const created: AmbientCandidate = {
      id: `amb-${randomUUID()}`,
      category,
      dedupeKey,
      sessionId,
      text: candidate.text,
      createdAt,
      expiresAt,
      ...(payload === undefined ? {} : { payload }),
    }
    while (this.ambientPool.length >= this.maxCandidates) {
      this.ambientPool.shift()
    }
    this.ambientPool.push(created)
    return created
  }

  /**
   * 清理过期项并取出当前全部未过期的 `ambient` 候选项。
   */
  drainAmbient(nowMs = this.now()): readonly AmbientCandidate[] {
    this.pruneExpiredAmbient(nowMs)
    if (this.ambientPool.length === 0) return []
    const drained = this.ambientPool.map(item => ({
      ...item,
      ...(item.payload === undefined ? {} : { payload: { ...item.payload } }),
    }))
    this.ambientPool.length = 0
    return drained
  }

  /**
   * 上报高优结构化升级：硬隔离于 `proactivity` 与 `ambient` 限流，永不静默丢弃。
   */
  raiseEscalation(item: AttentionEscalationInput): AttentionEscalation {
    const nowMs = item.createdAt ?? this.now()
    const sessionId = normalizeSessionId(item.sessionId)
    const bucketKey = sessionBucketKey(sessionId)
    const kind = item.kind.trim()
    const title = item.title.trim()
    const dedupeKey = (item.dedupeKey?.trim() ?? '') || `${kind}::${title}`
    const severity: EscalationSeverity = item.severity ?? 'warning'
    const detail = item.detail
    const metadata = item.metadata === undefined ? undefined : { ...item.metadata }

    let bucket = this.escalationsByBucket.get(bucketKey)
    if (bucket === undefined) {
      bucket = []
      while (this.escalationsByBucket.size >= 256) {
        const oldest = this.escalationsByBucket.keys().next()
        if (oldest.done) break
        this.escalationsByBucket.delete(oldest.value)
      }
      this.escalationsByBucket.set(bucketKey, bucket)
    } else {
      this.escalationsByBucket.delete(bucketKey)
      this.escalationsByBucket.set(bucketKey, bucket)
    }

    const existing = bucket.find(entry => entry.dedupeKey === dedupeKey)
    if (existing !== undefined) {
      existing.title = title
      if (detail !== undefined) existing.detail = detail
      existing.severity = severity
      existing.updatedAt = nowMs
      existing.occurrences += 1
      if (metadata !== undefined) existing.metadata = metadata
      const snapshot = this.toPublicEscalation(existing)
      this.emitEscalationChanged('updated', sessionId, existing.id)
      return snapshot
    }

    while (bucket.length >= this.maxEscalationsPerSession) {
      bucket.shift()
    }

    const stored: StoredEscalation = {
      id: item.id?.trim() || `esc-${randomUUID()}`,
      sessionId,
      kind,
      dedupeKey,
      title,
      ...(detail === undefined ? {} : { detail }),
      severity,
      createdAt: nowMs,
      updatedAt: nowMs,
      occurrences: 1,
      ...(metadata === undefined ? {} : { metadata }),
    }
    bucket.push(stored)
    const snapshot = this.toPublicEscalation(stored)
    this.emitEscalationChanged('raised', sessionId, stored.id)
    return snapshot
  }

  /**
   * 列出当前保留的结构化升级项；传入 `sessionId` 时仅返回该会话桶。
   */
  listEscalations(
    sessionId?: string | null,
    options: ListEscalationsOptions = {},
  ): readonly AttentionEscalation[] {
    const includeSuspended = options.includeSuspended ?? true
    if (!includeSuspended && this.isEffectivelyPanicSilent()) {
      return []
    }
    if (sessionId !== undefined) {
      const normalized = normalizeSessionId(sessionId)
      const bucket = this.escalationsByBucket.get(sessionBucketKey(normalized))
      if (bucket === undefined || bucket.length === 0) return []
      return bucket.map(entry => this.toPublicEscalation(entry))
    }
    const all: AttentionEscalation[] = []
    for (const bucket of this.escalationsByBucket.values()) {
      for (const entry of bucket) {
        all.push(this.toPublicEscalation(entry))
      }
    }
    all.sort((a, b) => a.createdAt - b.createdAt)
    return all
  }

  /**
   * 确认并移除指定 `id` 的升级项。
   */
  acknowledgeEscalation(id: string): boolean {
    const targetId = id.trim()
    if (targetId.length === 0) return false
    for (const [bucketKey, bucket] of this.escalationsByBucket.entries()) {
      const index = bucket.findIndex(entry => entry.id === targetId)
      if (index < 0) continue
      const [removed] = bucket.splice(index, 1)
      if (bucket.length === 0) {
        this.escalationsByBucket.delete(bucketKey)
      }
      this.emitEscalationChanged('acknowledged', removed?.sessionId ?? null, targetId)
      return true
    }
    return false
  }

  /**
   * 清空指定会话的全部升级项并返回移除条数。
   */
  clearSessionEscalations(sessionId: string | null): number {
    const normalized = normalizeSessionId(sessionId)
    const bucketKey = sessionBucketKey(normalized)
    const bucket = this.escalationsByBucket.get(bucketKey)
    if (bucket === undefined || bucket.length === 0) return 0
    const removedCount = bucket.length
    this.escalationsByBucket.delete(bucketKey)
    this.emitEscalationChanged('cleared', normalized)
    return removedCount
  }

  /**
   * 读取当前本地自然日已放行的 `ambient` 计数，供诊断与测试使用。
   * @param nowMs - 可选计算时刻（Unix 毫秒），默认使用当前时钟。
   * @returns 当日已放行的 `ambient` 提醒次数。
   */
  ambientDailyCount(nowMs = this.now()): number {
    this.refreshDay(nowMs)
    return this.ambientCountToday
  }
}
