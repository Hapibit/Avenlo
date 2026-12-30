/**
 * 统一事件驱动注意力仲裁器（`AttentionArbiter`）：
 * 接管原 `AttentionGate` 双通道门控（`ambient` + `escalation` + Pro-Memory 反馈自校准 + 工作流边界重规划），
 * 新增五态专注等级（`L0_CODING_FLOW` 100% 静默）、后台 LLM 推理模型硬锁（`allowReasoningModels: false`）
 * 与每日预算、以及单一共享 `unref()` 合并唤醒定时器，彻底消灭盲轮询空转。
 */
import { randomUUID } from 'node:crypto'
import {
  replanAmbientQueue,
  type AmbientLiveContext,
  type ReplannedAmbientQueueResult,
} from './attention-gate-replanner.ts'
import type {
  AmbientCalibrationSnapshot,
  AmbientCandidate,
  AmbientCandidateInput,
  AmbientEmitOptions,
  AmbientGateEvaluation,
  AttentionArbiterService,
  AttentionEscalation,
  AttentionEscalationChangedEvent,
  AttentionEscalationInput,
  AttentionFocusLevel,
  AttentionGateOptions,
  BackgroundLlmBudgetSnapshot,
  BackgroundLlmBudgetStorage,
  BackgroundLlmDenyReason,
  BackgroundLlmPermitDecision,
  BackgroundLlmPermitRequest,
  EscalationSeverity,
  FocusSignalInput,
  ListEscalationsOptions,
  ProactiveDeliveryChannel,
  ProactiveDeliveryRequest,
  ProactiveDeliveryRouteResult,
  ProactiveFeedbackOutcome,
} from './attention-arbiter-types.ts'
import {
  acquireInMemoryBudgetPermit, acquireSharedAmBudgetPermit, createCompanionKvBackgroundBudgetStorage,
  createSharedAmBudgetPort, emptyCalibration, readSharedAmBudgetSnapshot, recordSharedAmBudgetUsage,
  refundSharedAmBudgetEntry, resolveSharedAuxBudgetWindow, resolveSharedAuxCompanionWindow,
  safeLoadPersistedBackgroundBudget, safeSavePersistedBackgroundBudget, settleInMemoryReservation,
  SHARED_AUX_BUDGET_WINDOW_PREFIX, SHARED_AUX_COMPANION_WINDOW_PREFIX, sumReservedCountsForDay, utcDay,
  type ActiveBackgroundReservation, type StoredCalibration, type StoredEscalation, type WakeupTaskEntry,
} from './attention-arbiter-persistence.ts'
import { localDay, lruSet, pickDefined } from './shared.ts'

export {
  createCompanionKvBackgroundBudgetStorage, createSharedAmBudgetPort, resolveSharedAuxBudgetWindow,
  resolveSharedAuxCompanionWindow, SHARED_AUX_BUDGET_WINDOW_PREFIX, SHARED_AUX_COMPANION_WINDOW_PREFIX, utcDay,
}

export {
  evaluateBoundaryDelivery,
  replanAmbientQueue,
  type AmbientLiveContext,
  type AmbientPresentationMode,
  type BoundaryDecisionReason,
  type BoundaryDeliveryAction,
  type BoundaryDeliveryEvaluation,
  type ReplannableAmbientCandidate,
  type ReplannedAmbientQueueResult,
} from './attention-gate-replanner.ts'
export type * from './attention-arbiter-types.ts'

const DEFAULT_AMBIENT_MIN_GAP_MS = 20 * 60_000
const DEFAULT_AMBIENT_MAX_DAILY = 4
const DEFAULT_AMBIENT_CATEGORY_COOLDOWN_MS = 2 * 60 * 60_000
const DEFAULT_AMBIENT_MIN_PROACTIVITY = 40
const DEFAULT_AMBIENT_MAX_CANDIDATES = 5
const DEFAULT_AMBIENT_CANDIDATE_TTL_MS = 15 * 60_000
const DEFAULT_MAX_ESCALATIONS_PER_SESSION = 16
const DEFAULT_HOT_CHAT_WINDOW_MS = 90_000
const DEFAULT_MAX_DAILY_BACKGROUND_TOKENS = 24_000
const DEFAULT_MAX_DAILY_BACKGROUND_CALLS = 12
const MAX_WAKEUP_DELAY_MS = 2_147_483_647
const MIN_WAKEUP_REARM_FLOOR_MS = 1_000
const GLOBAL_SESSION_BUCKET = '__global__'
const REASONING_MODEL_ID_RE = /(?:reasoner|thinking|(?:^|[-:_/.])o[134](?=[-:_/.]|$)|(?:^|[-:_/.])r1(?=[-:_/.]|$)|\bqwq\b)/iu
const RESERVATION_DAY_RE = /^bg-(\d{4}-\d{2}-\d{2})-/u
const CODING_FLOW_CATEGORIES = new Set(['coding', 'terminal', 'docs'])
const MIN_CALIBRATION_MULTIPLIER = 0.65
const MAX_CALIBRATION_MULTIPLIER = 4.0

function normalizeSessionId(sessionId: string | null | undefined): string | null {
  if (typeof sessionId !== 'string') return null
  const trimmed = sessionId.trim()
  return trimmed.length > 0 ? trimmed : null
}

function sessionBucketKey(sessionId: string | null): string {
  return sessionId ?? GLOBAL_SESSION_BUCKET
}

const FEEDBACK_RULES: Record<ProactiveFeedbackOutcome, {
  readonly counter: 'replied' | 'dismissed' | 'ignored' | 'silencedAfter'
  readonly factor: number
  readonly negDelta: number | 'reset'
  readonly posDelta: number | 'reset'
  readonly rollbackIgnored?: true
}> = {
  replied: { counter: 'replied', factor: 0.85, negDelta: 'reset', posDelta: 1 },
  dismissed: { counter: 'dismissed', factor: 1.5, negDelta: 1, posDelta: 'reset' },
  ignored: { counter: 'ignored', factor: 1.2, negDelta: 1, posDelta: 'reset', rollbackIgnored: true },
  silenced_after: { counter: 'silencedAfter', factor: 2.0, negDelta: 2, posDelta: 'reset' },
}

function roundMultiplier(value: number): number {
  const clamped = Math.max(MIN_CALIBRATION_MULTIPLIER, Math.min(MAX_CALIBRATION_MULTIPLIER, value))
  return Math.round(clamped * 1000) / 1000
}

/** 判定目标模型是否属于无法关闭思考的推理模型（供后台静默 LLM 硬锁复用）。 */
export function isReasoningModelBlockedForBackground(request: Pick<
  BackgroundLlmPermitRequest,
  'allowReasoningModels' | 'modelId' | 'hasReasoningCapability' | 'reasoningEfforts'
>): boolean {
  if (request.allowReasoningModels === true) return false
  const canTurnOff = request.reasoningEfforts?.some(effort => effort === 'off' || effort === 'none') === true
  if (request.hasReasoningCapability === true && !canTurnOff) return true
  const modelId = request.modelId?.trim() ?? ''
  return modelId.length > 0 && REASONING_MODEL_ID_RE.test(modelId)
}

/** 统一事件驱动注意力仲裁器：五态专注等级、双通道门控、后台推理模型硬锁与单定时器合并唤醒。 */
export class AttentionArbiter implements AttentionArbiterService {
  private readonly now: () => number
  private readonly minGapMs: number
  private readonly maxDailyNotices: number
  private readonly categoryCooldownMs: number
  private readonly minProactivity: number
  private readonly maxCandidates: number
  private readonly defaultCandidateTtlMs: number
  private readonly maxEscalationsPerSession: number
  private readonly maxDailyBackgroundTokens: number
  private readonly maxDailyBackgroundCalls: number
  private readonly hotChatWindowMs: number
  private readonly isSilentFn: () => boolean
  private readonly isPanicSilentFn: () => boolean
  private readonly hasActiveCallFn: () => boolean
  private readonly readProactivityFn: (() => number | undefined) | undefined
  private readonly onEscalationChanged: ((event: AttentionEscalationChangedEvent) => void) | undefined
  private readonly onWakeupError: ((taskId: string, error: unknown) => void) | undefined
  private readonly backgroundBudgetStorage: BackgroundLlmBudgetStorage | undefined

  private panicSilentFlag = false
  private currentDayKey: string | undefined
  private ambientCountToday = 0
  private lastAmbientAt = Number.NEGATIVE_INFINITY
  private backgroundDayKey: string | undefined
  private backgroundBudgetHydrated = false
  private backgroundTokensToday = 0
  private backgroundCallsToday = 0
  private readonly activeBackgroundReservations = new Map<string, ActiveBackgroundReservation>()
  private readonly settledBackgroundReservationIds = new Set<string>()

  private explicitFocusLevel: AttentionFocusLevel | undefined
  private desktopCategory: string | undefined
  private desktopPaused = false
  private desktopPauseReason: string | undefined
  private desktopContinuousMinutes = 0
  private desktopIdleMs = 0
  private activeChatTurn = false
  private lastChatActivityAt = 0
  private inCallFlag = false
  private dndFlag = false
  private readonly deliveryChannels = new Map<string, ProactiveDeliveryChannel>()

  private readonly lastAmbientByCategory = new Map<string, number>()
  private readonly calibrationByCategory = new Map<string, StoredCalibration>()
  private readonly ambientPool: AmbientCandidate[] = []
  private readonly escalationsByBucket = new Map<string, StoredEscalation[]>()
  private readonly wakeupTasks = new Map<string, WakeupTaskEntry>()
  private wakeupTimer: ReturnType<typeof setTimeout> | undefined
  private scheduledWakeupAt: number | null = null
  private disposed = false

  constructor(options: AttentionGateOptions = {}) {
    this.now = options.now ?? Date.now
    this.minGapMs = options.minGapMs ?? DEFAULT_AMBIENT_MIN_GAP_MS
    this.maxDailyNotices = options.maxDailyNotices ?? DEFAULT_AMBIENT_MAX_DAILY
    this.categoryCooldownMs = options.categoryCooldownMs ?? DEFAULT_AMBIENT_CATEGORY_COOLDOWN_MS
    this.minProactivity = options.minProactivity ?? DEFAULT_AMBIENT_MIN_PROACTIVITY
    this.maxCandidates = Math.max(1, Math.floor(options.maxCandidates ?? DEFAULT_AMBIENT_MAX_CANDIDATES))
    this.defaultCandidateTtlMs = options.defaultCandidateTtlMs ?? DEFAULT_AMBIENT_CANDIDATE_TTL_MS
    this.maxEscalationsPerSession = Math.max(1, Math.floor(options.maxEscalationsPerSession ?? DEFAULT_MAX_ESCALATIONS_PER_SESSION))
    this.maxDailyBackgroundTokens = Math.max(0, Math.trunc(options.maxDailyBackgroundTokens ?? DEFAULT_MAX_DAILY_BACKGROUND_TOKENS))
    this.maxDailyBackgroundCalls = Math.max(0, Math.trunc(options.maxDailyBackgroundCalls ?? DEFAULT_MAX_DAILY_BACKGROUND_CALLS))
    this.hotChatWindowMs = Math.max(0, Math.trunc(options.hotChatWindowMs ?? DEFAULT_HOT_CHAT_WINDOW_MS))
    this.isSilentFn = options.isSilent ?? (() => false)
    this.isPanicSilentFn = options.isPanicSilent ?? (() => false)
    this.hasActiveCallFn = options.hasActiveCall ?? (() => false)
    this.readProactivityFn = options.readProactivity
    this.onEscalationChanged = options.onEscalationChanged
    this.onWakeupError = options.onWakeupError
    this.backgroundBudgetStorage = options.backgroundBudgetStorage
  }

  private refreshDay(nowMs: number): void {
    const key = localDay(nowMs)
    if (this.currentDayKey !== undefined && key <= this.currentDayKey) return
    this.currentDayKey = key
    this.ambientCountToday = 0
  }
  private persistBackgroundBudget(nowMs: number): void {
    safeSavePersistedBackgroundBudget(
      this.backgroundBudgetStorage,
      this.backgroundDayKey,
      this.backgroundCallsToday,
      this.backgroundTokensToday,
      nowMs,
      this.onWakeupError,
    )
  }
  private refreshBackgroundDay(nowMs: number): void {
    const key = utcDay(nowMs)
    if (!this.backgroundBudgetHydrated && this.backgroundBudgetStorage?.amBudget === undefined) {
      this.backgroundBudgetHydrated = true
      const persisted = safeLoadPersistedBackgroundBudget(this.backgroundBudgetStorage, this.onWakeupError)
      if (persisted !== undefined && persisted.day === key) {
        this.backgroundDayKey = key
        this.backgroundCallsToday = Math.max(0, Math.trunc(persisted.usedCalls))
        this.backgroundTokensToday = Math.max(0, Math.trunc(persisted.usedTokens))
        return
      }
    } else this.backgroundBudgetHydrated = true
    if (this.backgroundDayKey !== undefined && key <= this.backgroundDayKey) return
    const previousDay = this.backgroundDayKey
    this.backgroundDayKey = key
    this.backgroundTokensToday = 0
    this.backgroundCallsToday = 0
    this.settledBackgroundReservationIds.clear()
    const staleCutoff = nowMs - 48 * 60 * 60_000
    for (const [id, entry] of this.activeBackgroundReservations) {
      if (entry.day !== key && entry.createdAt < staleCutoff) this.activeBackgroundReservations.delete(id)
    }
    if (previousDay !== undefined && this.backgroundBudgetStorage?.amBudget === undefined) this.persistBackgroundBudget(nowMs)
  }
  private isEffectivelyPanicSilent(): boolean { return this.panicSilentFlag || this.isPanicSilentFn() }
  private isDesktopDnd(): boolean {
    return this.desktopPaused && (
      this.desktopCategory === 'dnd' || this.desktopCategory === 'meeting'
      || this.desktopPauseReason === 'dnd-fullscreen' || this.desktopPauseReason === 'meeting'
    )
  }

  /** 根据实时事件信号计算当前五态专注等级。 */
  getFocusLevel(nowMs = this.now()): AttentionFocusLevel {
    if (this.isEffectivelyPanicSilent() || this.dndFlag || this.inCallFlag || this.hasActiveCallFn() || this.isDesktopDnd()) {
      return 'DND_OR_CALL'
    }
    if (this.explicitFocusLevel !== undefined) return this.explicitFocusLevel
    if (!this.desktopPaused && this.desktopCategory !== undefined && CODING_FLOW_CATEGORIES.has(this.desktopCategory)) {
      return 'L0_CODING_FLOW'
    }
    const inHotChat = this.lastChatActivityAt > 0
      && nowMs >= this.lastChatActivityAt
      && nowMs - this.lastChatActivityAt < this.hotChatWindowMs
    if (this.activeChatTurn || inHotChat) {
      return 'L1_ACTIVE_CHAT'
    }
    if (!this.desktopPaused && this.desktopCategory === 'idle' && this.desktopContinuousMinutes >= 5) {
      return 'L3_DEEP_IDLE'
    }
    return 'L2_IDLE_TRANSITION'
  }

  /** 返回当前已知桌面离线/空闲持续毫秒数（供跨端 QQ 主动触达路由判定）。 */
  afkDurationMs(nowMs = this.now()): number {
    if (this.activeChatTurn) return 0
    if (this.lastChatActivityAt > 0 && nowMs >= this.lastChatActivityAt && nowMs - this.lastChatActivityAt < this.hotChatWindowMs) {
      return 0
    }
    const idleFromMinutes = !this.desktopPaused && this.desktopCategory === 'idle'
      ? this.desktopContinuousMinutes * 60_000
      : 0
    return Math.max(this.desktopIdleMs, idleFromMinutes)
  }

  /** 注册外部远端主动触达通道（如 `avenlo-qq`），返回幂等卸载函数以支持 HMR 与插件卸载。 */
  registerProactiveDeliveryChannel(channel: ProactiveDeliveryChannel): () => void {
    const cleanId = channel.id.trim()
    if (cleanId.length === 0) throw new Error('companion: proactive delivery channel id is required')
    this.deliveryChannels.set(cleanId, channel)
    return () => {
      if (this.deliveryChannels.get(cleanId) === channel) this.deliveryChannels.delete(cleanId)
    }
  }

  /** 只读查询当前是否已注册至少一个远端主动投递通道（供桌面宠等发送方安全门控离桌路由）。 */
  hasRemoteDeliveryChannel(): boolean {
    return this.deliveryChannels.size > 0
  }

  /**
   * 统一仲裁跨端主动触达（`desktop_pet` vs `qq_owner_dm`）：
   * 优先通过已注册远端通道（共享 `qq_delivery_leases`）原子占租，确保同一 `eventKey` 绝不双发至桌宠和 QQ。
   */
  async dispatchProactiveDelivery(
    request: ProactiveDeliveryRequest,
    desktopDeliver?: (request: ProactiveDeliveryRequest) => boolean | Promise<boolean>,
  ): Promise<ProactiveDeliveryRouteResult> {
    const nowMs = request.nowMs ?? this.now()
    const focusState = this.getFocusLevel(nowMs)
    const hasActiveVoiceCall = request.hasActiveVoiceCall ?? this.hasActiveCallFn()
    if (this.isEffectivelyPanicSilent() || this.isSilentFn()) {
      return { delivered: false, surface: 'suppressed', eventKey: request.eventKey, reason: 'silent_mode' }
    }
    if (hasActiveVoiceCall || focusState === 'DND_OR_CALL') {
      return { delivered: false, surface: 'suppressed', eventKey: request.eventKey, reason: 'dnd_or_call' }
    }
    if (focusState === 'L0_CODING_FLOW') {
      return { delivered: false, surface: 'suppressed', eventKey: request.eventKey, reason: 'l0_coding_flow' }
    }
    const afkMinutes = request.afkMinutes ?? Math.floor(this.afkDurationMs(nowMs) / 60_000)

    const channel = this.deliveryChannels.values().next().value
    if (channel !== undefined) {
      const routed = await channel.routeAndDeliver({
        eventKey: request.eventKey,
        category: request.category,
        text: request.text,
        focusState,
        afkMinutes,
        hasActiveVoiceCall,
        nowMs,
      })
      if (routed.surface === 'qq_owner_dm') {
        if (routed.delivered) this.recordAmbientEmitted(request.category, Math.max(nowMs, this.now()))
        return routed
      }
      if (routed.surface === 'suppressed') {
        return routed
      }
      if (desktopDeliver === undefined) {
        channel.confirmDesktopDelivery?.(request.eventKey, false, Math.max(nowMs, this.now()))
        return { delivered: false, surface: 'suppressed', eventKey: request.eventKey, reason: 'desktop_deliver_unavailable' }
      }
      const recheckNowMs = Math.max(nowMs, this.now())
      const postRouteFocus = this.getFocusLevel(recheckNowMs)
      const postRouteReason = this.isEffectivelyPanicSilent() || this.isSilentFn()
        ? 'silent_mode'
        : this.hasActiveCallFn() || postRouteFocus === 'DND_OR_CALL'
          ? 'dnd_or_call'
          : postRouteFocus === 'L0_CODING_FLOW'
            ? 'l0_coding_flow'
            : undefined
      if (postRouteReason !== undefined) {
        channel.confirmDesktopDelivery?.(request.eventKey, false, recheckNowMs)
        return { delivered: false, surface: 'suppressed', eventKey: request.eventKey, reason: postRouteReason }
      }
      let desktopOk = false
      try {
        desktopOk = await desktopDeliver(request)
      } catch (err) {
        channel.confirmDesktopDelivery?.(request.eventKey, false, Math.max(nowMs, this.now()))
        throw err
      }
      const settledNowMs = Math.max(nowMs, this.now())
      channel.confirmDesktopDelivery?.(request.eventKey, desktopOk, settledNowMs)
      if (desktopOk) {
        this.recordAmbientEmitted(request.category, settledNowMs)
        return { delivered: true, surface: 'desktop_pet', eventKey: request.eventKey }
      }
      return { delivered: false, surface: 'suppressed', eventKey: request.eventKey, reason: 'desktop_delivery_rejected' }
    }

    if (desktopDeliver !== undefined && (await desktopDeliver(request))) {
      this.recordAmbientEmitted(request.category, Math.max(nowMs, this.now()))
      return { delivered: true, surface: 'desktop_pet', eventKey: request.eventKey }
    }
    return { delivered: false, surface: 'suppressed', eventKey: request.eventKey, reason: 'no_delivery_surface' }
  }

  /** 更新实时专注信号并在必要时立即重算合并唤醒定时器。 */
  updateFocusSignal(signal: FocusSignalInput): AttentionFocusLevel {
    if (signal.explicitLevel !== undefined) this.explicitFocusLevel = signal.explicitLevel === null ? undefined : signal.explicitLevel
    if (signal.desktopCategory !== undefined) {
      const normalized = typeof signal.desktopCategory === 'string' ? signal.desktopCategory.trim().toLowerCase() : ''
      this.desktopCategory = normalized.length > 0 ? normalized : undefined
    }
    if (signal.desktopPaused !== undefined) this.desktopPaused = signal.desktopPaused
    if (signal.pauseReason !== undefined) {
      const normalized = typeof signal.pauseReason === 'string' ? signal.pauseReason.trim().toLowerCase() : ''
      this.desktopPauseReason = normalized.length > 0 ? normalized : undefined
    }
    if (signal.continuousMinutes !== undefined && Number.isFinite(signal.continuousMinutes)) {
      this.desktopContinuousMinutes = Math.max(0, Math.floor(signal.continuousMinutes))
    }
    if (signal.idleMs !== undefined && Number.isFinite(signal.idleMs)) {
      this.desktopIdleMs = Math.max(0, Math.trunc(signal.idleMs))
    }
    if (signal.activeChatTurn !== undefined) this.activeChatTurn = signal.activeChatTurn
    if (signal.lastChatActivityAt !== undefined && Number.isFinite(signal.lastChatActivityAt)) {
      this.lastChatActivityAt = Math.max(0, Math.trunc(signal.lastChatActivityAt))
    }
    if (signal.inCall !== undefined) this.inCallFlag = signal.inCall
    if (signal.dnd !== undefined) this.dndFlag = signal.dnd
    const nowMs = signal.nowMs ?? this.now()
    const level = this.getFocusLevel(nowMs)
    this.rescheduleWakeups(nowMs)
    return level
  }

  /** 评估低优环境打扰是否允许在 `nowMs` 展示，并返回结构化原因与当前专注等级。 */
  evaluateAmbientGate(category: string, nowMs = this.now(), options: AmbientEmitOptions = {}): AmbientGateEvaluation {
    const focusLevel = this.getFocusLevel(nowMs)
    if (options.panicSilent ?? this.isEffectivelyPanicSilent()) return { allowed: false, reason: 'silent_mode', focusLevel }
    if (options.silent ?? this.isSilentFn()) return { allowed: false, reason: 'silent_mode', focusLevel }
    if ((options.hasActiveCall ?? this.hasActiveCallFn()) || focusLevel === 'DND_OR_CALL') {
      return { allowed: false, reason: 'dnd_or_call', focusLevel }
    }
    if (focusLevel === 'L0_CODING_FLOW') return { allowed: false, reason: 'l0_coding_flow', focusLevel }

    const minProactivity = options.minProactivity ?? this.minProactivity
    const proactivity = 'proactivity' in options
      ? options.proactivity
      : this.readProactivityFn !== undefined ? this.readProactivityFn() : 100
    if (proactivity === undefined || !Number.isFinite(proactivity) || proactivity <= 0 || proactivity < minProactivity) {
      return { allowed: false, reason: 'low_proactivity', focusLevel }
    }

    this.refreshDay(nowMs)
    const normalizedCategory = category.trim()
    const calibration = normalizedCategory.length > 0 ? this.calibrationByCategory.get(normalizedCategory) : undefined
    const calibrationMult = calibration?.cooldownMultiplier ?? 1
    const effectiveMaxDaily = options.maxDailyNotices !== undefined
      ? Math.min(this.maxDailyNotices, options.maxDailyNotices)
      : this.maxDailyNotices
    const baseMinGapMs = options.minGapMs !== undefined ? Math.max(this.minGapMs, options.minGapMs) : this.minGapMs
    const effectiveMinGapMs = calibration !== undefined && calibration.consecutiveNegative >= 3
      ? Math.round(baseMinGapMs * Math.min(2.5, calibrationMult))
      : baseMinGapMs
    if (this.ambientCountToday >= effectiveMaxDaily) return { allowed: false, reason: 'daily_cap', focusLevel }
    if (nowMs - this.lastAmbientAt < effectiveMinGapMs) return { allowed: false, reason: 'min_gap', focusLevel }

    if (options.bypassCategoryCooldown !== true && normalizedCategory.length > 0) {
      const lastCategoryAt = this.lastAmbientByCategory.get(normalizedCategory) ?? Number.NEGATIVE_INFINITY
      const cooldownMs = Math.round((options.categoryCooldownMs ?? this.categoryCooldownMs) * calibrationMult)
      if (nowMs - lastCategoryAt < cooldownMs) return { allowed: false, reason: 'category_cooldown', focusLevel }
    }
    return { allowed: true, focusLevel }
  }

  canEmitAmbient(category: string, nowMs = this.now(), options: AmbientEmitOptions = {}): boolean {
    return this.evaluateAmbientGate(category, nowMs, options).allowed
  }

  /** 后台静默 LLM 许可硬门控（拦截 L0 心流、DND/通话、静默、推理模型与共享 `am_budget` `bg:aux:YYYY-MM-DD` 超限）。 */
  acquireBackgroundLlmPermit(request: BackgroundLlmPermitRequest): BackgroundLlmPermitDecision {
    const nowMs = request.nowMs ?? this.now()
    this.refreshBackgroundDay(nowMs)
    const day = this.backgroundDayKey ?? utcDay(nowMs)
    const focusLevel = this.getFocusLevel(nowMs)
    const shared = this.backgroundBudgetStorage?.amBudget
    const estimated = Math.max(0, Math.trunc(request.estimatedTokens ?? 0))

    const denyReason: BackgroundLlmDenyReason | undefined = (this.isEffectivelyPanicSilent() || this.isSilentFn())
      ? 'silent_mode'
      : request.ignoreFocusLevel !== true && focusLevel === 'DND_OR_CALL'
        ? 'dnd_or_call'
        : request.ignoreFocusLevel !== true && focusLevel === 'L0_CODING_FLOW'
          ? 'l0_coding_flow'
          : isReasoningModelBlockedForBackground(request)
            ? 'reasoning_model_blocked'
            : undefined

    if (shared !== undefined) {
      return acquireSharedAmBudgetPermit({
        shared, nowMs, day, focusLevel, estimated,
        maxDailyCalls: this.maxDailyBackgroundCalls,
        maxDailyTokens: this.maxDailyBackgroundTokens,
        denyReason,
        activeReservations: this.activeBackgroundReservations,
      })
    }
    return acquireInMemoryBudgetPermit({
      nowMs, day, focusLevel, estimated,
      usedCalls: this.backgroundCallsToday,
      usedTokens: this.backgroundTokensToday,
      maxDailyCalls: this.maxDailyBackgroundCalls,
      maxDailyTokens: this.maxDailyBackgroundTokens,
      denyReason,
      activeReservations: this.activeBackgroundReservations,
    })
  }

  recordBackgroundLlmUsage(tokens: number, nowMs = this.now(), reservationId?: string): void {
    this.refreshBackgroundDay(nowMs)
    const today = this.backgroundDayKey ?? utcDay(nowMs)
    const shared = this.backgroundBudgetStorage?.amBudget
    const safeTokens = Number.isFinite(tokens) && tokens > 0 ? Math.trunc(tokens) : 0

    if (shared !== undefined) {
      recordSharedAmBudgetUsage({
        shared, nowMs, today, safeTokens,
        maxDailyCalls: this.maxDailyBackgroundCalls,
        maxDailyTokens: this.maxDailyBackgroundTokens,
        reservationId, reservationDayRe: RESERVATION_DAY_RE,
        activeReservations: this.activeBackgroundReservations,
        settledIds: this.settledBackgroundReservationIds,
      })
      return
    }
    const settled = settleInMemoryReservation(
      reservationId, today, RESERVATION_DAY_RE, this.activeBackgroundReservations, this.settledBackgroundReservationIds,
    )
    if (!settled) return
    this.backgroundCallsToday += 1
    if (safeTokens > 0) this.backgroundTokensToday += safeTokens
    this.persistBackgroundBudget(nowMs)
  }

  releaseBackgroundLlmPermit(reservationId: string, nowMs = this.now()): boolean {
    this.refreshBackgroundDay(nowMs)
    const today = this.backgroundDayKey ?? utcDay(nowMs)
    const entry = this.activeBackgroundReservations.get(reservationId)
    const removed = entry !== undefined && this.activeBackgroundReservations.delete(reservationId)
    const resDay = entry?.day ?? RESERVATION_DAY_RE.exec(reservationId)?.[1]
    if (resDay === today) this.settledBackgroundReservationIds.add(reservationId)
    const shared = this.backgroundBudgetStorage?.amBudget
    if (removed && shared !== undefined) {
      refundSharedAmBudgetEntry(shared, entry, this.maxDailyBackgroundCalls, this.maxDailyBackgroundTokens)
    }
    return removed
  }

  getBackgroundLlmBudget(nowMs = this.now()): BackgroundLlmBudgetSnapshot {
    this.refreshBackgroundDay(nowMs)
    const shared = this.backgroundBudgetStorage?.amBudget
    const day = this.backgroundDayKey ?? utcDay(nowMs)
    if (shared !== undefined) {
      return readSharedAmBudgetSnapshot(shared, nowMs, day, this.maxDailyBackgroundCalls, this.maxDailyBackgroundTokens)
    }
    const reserved = sumReservedCountsForDay(this.activeBackgroundReservations, this.backgroundDayKey)
    return {
      day, usedCalls: this.backgroundCallsToday + reserved.calls, maxCalls: this.maxDailyBackgroundCalls,
      usedTokens: this.backgroundTokensToday + reserved.tokens, maxTokens: this.maxDailyBackgroundTokens,
    }
  }

  registerWakeupTask(
    id: string,
    computeNextDueAt: (nowMs: number) => number | null,
    onDue: (nowMs: number) => void | Promise<void>,
  ): () => void {
    const cleanId = id.trim()
    if (cleanId.length === 0) throw new Error('companion: wakeup task id is required')
    const entry: WakeupTaskEntry = { id: cleanId, computeNextDueAt, onDue, running: false, minNextEligibleAt: 0 }
    this.wakeupTasks.set(cleanId, entry)
    this.rescheduleWakeups()
    return () => {
      if (this.wakeupTasks.get(cleanId) === entry) {
        this.wakeupTasks.delete(cleanId)
        this.rescheduleWakeups()
      }
    }
  }

  private clearWakeupTimer(): void {
    if (this.wakeupTimer !== undefined) { clearTimeout(this.wakeupTimer); this.wakeupTimer = undefined }
    this.scheduledWakeupAt = null
  }

  rescheduleWakeups(nowMs = this.now()): void {
    this.clearWakeupTimer()
    if (this.disposed || this.wakeupTasks.size === 0 || this.isEffectivelyPanicSilent() || this.isSilentFn()) return
    const focus = this.getFocusLevel(nowMs)
    if (focus === 'L0_CODING_FLOW' || focus === 'DND_OR_CALL') return

    let earliestDue: number | null = null
    for (const task of this.wakeupTasks.values()) {
      if (task.running) continue
      let due: number | null
      try { due = task.computeNextDueAt(nowMs) }
      catch (error: unknown) { this.onWakeupError?.(task.id, error); continue }
      if (due === null || !Number.isFinite(due)) continue
      const effectiveDue = Math.max(due, task.minNextEligibleAt)
      if (earliestDue === null || effectiveDue < earliestDue) earliestDue = effectiveDue
    }
    if (earliestDue === null) return

    const delayMs = Math.max(0, Math.min(MAX_WAKEUP_DELAY_MS, Math.ceil(earliestDue - nowMs)))
    this.scheduledWakeupAt = nowMs + delayMs
    const timer = setTimeout(() => {
      if (this.wakeupTimer === timer) {
        this.wakeupTimer = undefined
        this.scheduledWakeupAt = null
      }
      void this.fireDueWakeups()
    }, delayMs)
    timer.unref()
    this.wakeupTimer = timer
  }

  private async fireDueWakeups(): Promise<void> {
    if (this.disposed) return
    const nowMs = this.now()
    if (this.isEffectivelyPanicSilent() || this.isSilentFn()) return
    const focus = this.getFocusLevel(nowMs)
    if (focus === 'L0_CODING_FLOW' || focus === 'DND_OR_CALL') return

    const dueTasks: WakeupTaskEntry[] = []
    for (const task of this.wakeupTasks.values()) {
      if (task.running) continue
      let due: number | null
      try { due = task.computeNextDueAt(nowMs) }
      catch (error: unknown) { this.onWakeupError?.(task.id, error); continue }
      if (due !== null && Number.isFinite(due) && Math.max(due, task.minNextEligibleAt) <= nowMs) dueTasks.push(task)
    }

    for (const task of dueTasks) {
      if (this.isDisposed() || !this.wakeupTasks.has(task.id)) break
      task.running = true
      try { await task.onDue(this.now()) }
      catch (error: unknown) { this.onWakeupError?.(task.id, error) }
      finally {
        task.running = false
        task.minNextEligibleAt = this.now() + MIN_WAKEUP_REARM_FLOOR_MS
      }
    }
    if (!this.isDisposed()) this.rescheduleWakeups()
  }

  private isDisposed(): boolean { return this.disposed }

  hasArmedWakeupTimer(): boolean { return this.wakeupTimer !== undefined }
  nextWakeupAt(): number | null { return this.scheduledWakeupAt }

  dispose(): void {
    this.disposed = true
    this.clearWakeupTimer()
    this.wakeupTasks.clear()
    this.deliveryChannels.clear()
  }

  private pruneExpiredAmbient(nowMs: number): void {
    for (let index = this.ambientPool.length - 1; index >= 0; index -= 1) {
      const candidate = this.ambientPool[index]
      if (candidate !== undefined && candidate.expiresAt <= nowMs) this.ambientPool.splice(index, 1)
    }
  }
  private totalEscalationCount(): number {
    let total = 0
    for (const items of this.escalationsByBucket.values()) total += items.length
    return total
  }
  private toPublicEscalation(stored: StoredEscalation): AttentionEscalation {
    return {
      id: stored.id, sessionId: stored.sessionId, kind: stored.kind, dedupeKey: stored.dedupeKey,
      title: stored.title, severity: stored.severity, createdAt: stored.createdAt, updatedAt: stored.updatedAt,
      occurrences: stored.occurrences, suspended: this.isEffectivelyPanicSilent(),
      ...pickDefined({ detail: stored.detail, metadata: stored.metadata === undefined ? undefined : { ...stored.metadata } }),
    }
  }

  private emitEscalationChanged(action: AttentionEscalationChangedEvent['action'], sessionId: string | null, escalationId?: string): void {
    if (this.onEscalationChanged === undefined) return
    try {
      this.onEscalationChanged({
        action, sessionId, ...pickDefined({ escalationId }),
        panicSilent: this.isEffectivelyPanicSilent(), count: this.totalEscalationCount(),
      })
    } catch (emitError: unknown) {
      console.warn('[avenlo-companion] attention escalation listener failed:', emitError instanceof Error ? emitError.message : emitError)
    }
  }

  setPanicSilent(silent: boolean): void {
    const previous = this.isEffectivelyPanicSilent()
    this.panicSilentFlag = silent
    if (silent) this.ambientPool.length = 0
    if (this.isEffectivelyPanicSilent() !== previous) this.emitEscalationChanged('panic-silent-changed', null)
    this.rescheduleWakeups()
  }

  recordAmbientFeedback(category: string, outcome: ProactiveFeedbackOutcome, nowMs = this.now()): AmbientCalibrationSnapshot {
    const normalizedCategory = category.trim() || 'default'
    const entry = this.calibrationByCategory.get(normalizedCategory) ?? emptyCalibration()
    lruSet(this.calibrationByCategory, normalizedCategory, entry, 64)
    const rule = FEEDBACK_RULES[outcome]
    if (rule.rollbackIgnored) {
      entry.lastIgnoredRollback = {
        cooldownMultiplier: entry.cooldownMultiplier, consecutiveNegative: entry.consecutiveNegative, positiveStreak: entry.positiveStreak,
      }
    } else delete entry.lastIgnoredRollback
    entry[rule.counter] += 1
    entry.consecutiveNegative = rule.negDelta === 'reset' ? 0 : entry.consecutiveNegative + rule.negDelta
    entry.positiveStreak = rule.posDelta === 'reset' ? 0 : entry.positiveStreak + rule.posDelta
    entry.cooldownMultiplier = roundMultiplier(entry.cooldownMultiplier * rule.factor)
    entry.lastFeedbackAt = nowMs
    return this.getAmbientCalibration(normalizedCategory)
  }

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

  hydrateAmbientCalibration(entries: readonly AmbientCalibrationSnapshot[]): void {
    for (const snap of entries) {
      const normalizedCategory = snap.category.trim()
      if (!normalizedCategory || this.calibrationByCategory.has(normalizedCategory)) continue
      const lastFeedbackAt = snap.lastFeedbackAt !== undefined && Number.isFinite(snap.lastFeedbackAt) ? snap.lastFeedbackAt : undefined
      this.calibrationByCategory.set(normalizedCategory, {
        cooldownMultiplier: roundMultiplier(snap.cooldownMultiplier),
        consecutiveNegative: Math.max(0, Math.trunc(snap.consecutiveNegative)),
        positiveStreak: Math.max(0, Math.trunc(snap.positiveStreak)), replied: Math.max(0, Math.trunc(snap.replied)),
        dismissed: Math.max(0, Math.trunc(snap.dismissed)), ignored: Math.max(0, Math.trunc(snap.ignored)),
        silencedAfter: Math.max(0, Math.trunc(snap.silencedAfter)), ...pickDefined({ lastFeedbackAt }),
      })
      if (this.calibrationByCategory.size >= 64) break
    }
  }

  getAmbientCalibration(category: string): AmbientCalibrationSnapshot {
    const normalizedCategory = category.trim() || 'default'
    const entry = this.calibrationByCategory.get(normalizedCategory)
    if (entry === undefined) return { category: normalizedCategory, ...emptyCalibration() }
    return {
      category: normalizedCategory, cooldownMultiplier: entry.cooldownMultiplier, consecutiveNegative: entry.consecutiveNegative,
      positiveStreak: entry.positiveStreak, replied: entry.replied, dismissed: entry.dismissed,
      ignored: entry.ignored, silencedAfter: entry.silencedAfter, ...pickDefined({ lastFeedbackAt: entry.lastFeedbackAt }),
    }
  }

  recordAmbientEmitted(category: string, nowMs = this.now()): void {
    this.refreshDay(nowMs)
    this.ambientCountToday += 1
    this.lastAmbientAt = nowMs
    const normalizedCategory = category.trim()
    if (normalizedCategory.length > 0) lruSet(this.lastAmbientByCategory, normalizedCategory, nowMs, 64)
  }

  enqueueAmbient(candidate: AmbientCandidateInput): AmbientCandidate {
    const createdAt = candidate.createdAt ?? this.now()
    this.pruneExpiredAmbient(createdAt)
    const category = candidate.category.trim()
    const dedupeKey = (candidate.dedupeKey?.trim() ?? '') || category
    const cleanId = typeof candidate.id === 'string' && candidate.id.trim().length > 0 ? candidate.id.trim() : undefined
    const ttlMs = candidate.ttlMs ?? this.defaultCandidateTtlMs
    const expiresAt = typeof candidate.expiresAt === 'number' && Number.isFinite(candidate.expiresAt)
      ? candidate.expiresAt
      : createdAt + ttlMs
    const sessionId = normalizeSessionId(candidate.sessionId)
    const contextFingerprint = typeof candidate.contextFingerprint === 'string' && candidate.contextFingerprint.trim().length > 0
      ? candidate.contextFingerprint.trim() : undefined
    const requireWorkflowBoundary = typeof candidate.requireWorkflowBoundary === 'boolean' ? candidate.requireWorkflowBoundary : undefined
    const presentationMode = candidate.presentationMode === 'peripheral-glow' || candidate.presentationMode === 'bubble'
      ? candidate.presentationMode : undefined
    const payload = candidate.payload === undefined ? undefined : { ...candidate.payload }

    const existingIndex = this.ambientPool.findIndex(item => item.dedupeKey === dedupeKey)
    const existing = existingIndex >= 0 ? this.ambientPool[existingIndex] : undefined
    const candidateRecord: AmbientCandidate = {
      id: existing?.id ?? cleanId ?? `amb-${randomUUID()}`, category, dedupeKey, sessionId, text: candidate.text, createdAt, expiresAt,
      ...pickDefined({ contextFingerprint, requireWorkflowBoundary, presentationMode, payload }),
    }
    if (existing !== undefined) {
      this.ambientPool.splice(existingIndex, 1)
      this.ambientPool.push(candidateRecord)
      return candidateRecord
    }
    while (this.ambientPool.length >= this.maxCandidates) this.ambientPool.shift()
    this.ambientPool.push(candidateRecord)
    return candidateRecord
  }

  drainAmbient(nowMs = this.now()): readonly AmbientCandidate[] {
    this.pruneExpiredAmbient(nowMs)
    if (this.ambientPool.length === 0) return []
    const drained = this.ambientPool.map(item => ({
      ...item, ...pickDefined({ payload: item.payload === undefined ? undefined : { ...item.payload } }),
    }))
    this.ambientPool.length = 0
    return drained
  }

  replanAmbient(
    liveContext: AmbientLiveContext = {},
    filter?: (candidate: AmbientCandidate) => boolean,
  ): ReplannedAmbientQueueResult<AmbientCandidate> {
    const nowMs = liveContext.nowMs ?? this.now()
    const targeted: AmbientCandidate[] = []
    const entries = this.ambientPool.map((item) => {
      const clone: AmbientCandidate = { ...item, ...pickDefined({ payload: item.payload === undefined ? undefined : { ...item.payload } }) }
      const selected = filter === undefined || filter(clone)
      if (selected) targeted.push(clone)
      return { item, clone, selected }
    })
    const plan = replanAmbientQueue(targeted, { ...liveContext, nowMs })
    const heldClones = new Set(plan.held)
    this.ambientPool.length = 0
    for (const entry of entries) {
      if (!entry.selected) this.ambientPool.push(entry.item)
      else if (heldClones.has(entry.clone)) this.ambientPool.push(entry.clone)
    }
    return plan
  }

  raiseEscalation(item: AttentionEscalationInput): AttentionEscalation {
    const nowMs = item.createdAt ?? this.now()
    const sessionId = normalizeSessionId(item.sessionId)
    const bucketKey = sessionBucketKey(sessionId)
    const kind = item.kind.trim(), title = item.title.trim()
    const dedupeKey = (item.dedupeKey?.trim() ?? '') || `${kind}::${title}`
    const severity: EscalationSeverity = item.severity ?? 'warning'
    const detail = item.detail, metadata = item.metadata === undefined ? undefined : { ...item.metadata }

    const bucket = this.escalationsByBucket.get(bucketKey) ?? []
    lruSet(this.escalationsByBucket, bucketKey, bucket, 256)
    const existing = bucket.find(entry => entry.dedupeKey === dedupeKey)
    if (existing !== undefined) {
      existing.title = title; existing.severity = severity; existing.updatedAt = nowMs; existing.occurrences += 1
      if (detail !== undefined) existing.detail = detail
      if (metadata !== undefined) existing.metadata = metadata
      const snapshot = this.toPublicEscalation(existing)
      this.emitEscalationChanged('updated', sessionId, existing.id)
      return snapshot
    }

    while (bucket.length >= this.maxEscalationsPerSession) bucket.shift()
    const stored: StoredEscalation = {
      id: item.id?.trim() || `esc-${randomUUID()}`, sessionId, kind, dedupeKey, title, severity,
      createdAt: nowMs, updatedAt: nowMs, occurrences: 1, ...pickDefined({ detail, metadata }),
    }
    bucket.push(stored)
    this.emitEscalationChanged('raised', sessionId, stored.id)
    return this.toPublicEscalation(stored)
  }

  listEscalations(sessionId?: string | null, options: ListEscalationsOptions = {}): readonly AttentionEscalation[] {
    if (options.includeSuspended === false && this.isEffectivelyPanicSilent()) return []
    if (sessionId !== undefined) {
      const bucket = this.escalationsByBucket.get(sessionBucketKey(normalizeSessionId(sessionId)))
      return bucket === undefined || bucket.length === 0 ? [] : bucket.map(entry => this.toPublicEscalation(entry))
    }
    const all: AttentionEscalation[] = []
    for (const bucket of this.escalationsByBucket.values()) for (const entry of bucket) all.push(this.toPublicEscalation(entry))
    all.sort((a, b) => a.createdAt - b.createdAt)
    return all
  }

  acknowledgeEscalation(id: string): boolean {
    const targetId = id.trim()
    if (targetId.length === 0) return false
    for (const [bucketKey, bucket] of this.escalationsByBucket.entries()) {
      const index = bucket.findIndex(entry => entry.id === targetId)
      if (index < 0) continue
      const [removed] = bucket.splice(index, 1)
      if (bucket.length === 0) this.escalationsByBucket.delete(bucketKey)
      this.emitEscalationChanged('acknowledged', removed?.sessionId ?? null, targetId)
      return true
    }
    return false
  }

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

  ambientDailyCount(nowMs = this.now()): number {
    this.refreshDay(nowMs)
    return this.ambientCountToday
  }
}

/** 向后兼容导出别名：原 `AttentionGate` 统一指向 `AttentionArbiter`。 */
export const AttentionGate = AttentionArbiter
