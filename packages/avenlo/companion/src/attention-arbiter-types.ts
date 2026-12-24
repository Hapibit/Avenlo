/** `AttentionArbiter` 与 `AttentionGate` 公共契约类型定义。 */
import type {
  AmbientLiveContext,
  AmbientPresentationMode,
  ReplannedAmbientQueueResult,
} from './attention-gate-replanner.ts'

/** 五态专注等级枚举。 */
export type AttentionFocusLevel =
  | 'L0_CODING_FLOW'
  | 'L1_ACTIVE_CHAT'
  | 'L2_IDLE_TRANSITION'
  | 'L3_DEEP_IDLE'
  | 'DND_OR_CALL'

/** 事件驱动推送至仲裁器的实时专注信号。 */
export interface FocusSignalInput {
  readonly explicitLevel?: AttentionFocusLevel | null
  readonly desktopCategory?: string | null
  readonly desktopPaused?: boolean
  readonly pauseReason?: string | null
  readonly continuousMinutes?: number
  readonly idleMs?: number
  readonly activeChatTurn?: boolean
  readonly lastChatActivityAt?: number
  readonly inCall?: boolean
  readonly dnd?: boolean
  readonly nowMs?: number
}

/** 后台静默 LLM 调用许可申请参数。 */
export interface BackgroundLlmPermitRequest {
  readonly kind: string
  /** 默认 `false`：严禁后台静默任务唤醒无法关闭思考的推理模型。 */
  readonly allowReasoningModels?: boolean
  readonly modelId?: string
  readonly hasReasoningCapability?: boolean
  readonly reasoningEfforts?: readonly string[]
  readonly lens?: string
  readonly estimatedTokens?: number
  readonly nowMs?: number
  readonly ignoreFocusLevel?: boolean
}

/** 后台静默 LLM 许可拒绝原因码。 */
export type BackgroundLlmDenyReason =
  | 'l0_coding_flow'
  | 'dnd_or_call'
  | 'silent_mode'
  | 'incognito_lens'
  | 'reasoning_model_blocked'
  | 'daily_call_budget_exceeded'
  | 'daily_token_budget_exceeded'

/** 后台静默 LLM 许可裁决结果。 */
export interface BackgroundLlmPermitDecision {
  readonly allowed: boolean
  readonly reason?: BackgroundLlmDenyReason
  readonly focusLevel: AttentionFocusLevel
  readonly remainingCalls: number
  readonly remainingTokens: number
}

/** 当日后台 LLM 预算只读快照。 */
export interface BackgroundLlmBudgetSnapshot {
  readonly day: string
  readonly usedCalls: number
  readonly maxCalls: number
  readonly usedTokens: number
  readonly maxTokens: number
}

/** 环境打扰门控结构化判定结果。 */
export interface AmbientGateEvaluation {
  readonly allowed: boolean
  readonly reason?:
    | 'l0_coding_flow'
    | 'dnd_or_call'
    | 'silent_mode'
    | 'low_proactivity'
    | 'daily_cap'
    | 'min_gap'
    | 'category_cooldown'
  readonly focusLevel: AttentionFocusLevel
}

/** 构造 `AttentionArbiter` / `AttentionGate` 时的预算、有界容量与宿主环境读取选项。 */
export interface AttentionGateOptions {
  readonly now?: () => number
  readonly minGapMs?: number
  readonly maxDailyNotices?: number
  readonly categoryCooldownMs?: number
  readonly minProactivity?: number
  readonly maxCandidates?: number
  readonly defaultCandidateTtlMs?: number
  readonly maxEscalationsPerSession?: number
  readonly maxDailyBackgroundTokens?: number
  readonly maxDailyBackgroundCalls?: number
  readonly hotChatWindowMs?: number
  readonly isSilent?: () => boolean
  readonly isPanicSilent?: () => boolean
  readonly hasActiveCall?: () => boolean
  readonly readProactivity?: () => number | undefined
  readonly onEscalationChanged?: (event: AttentionEscalationChangedEvent) => void
  readonly onWakeupError?: (taskId: string, error: unknown) => void
}

/** `AttentionArbiter` 构造选项别名。 */
export type AttentionArbiterOptions = AttentionGateOptions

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
  readonly id?: string
  readonly category: string
  readonly dedupeKey?: string
  readonly sessionId?: string | null
  readonly text: string
  readonly ttlMs?: number
  readonly createdAt?: number
  readonly expiresAt?: number
  readonly contextFingerprint?: string
  readonly requireWorkflowBoundary?: boolean
  readonly presentationMode?: AmbientPresentationMode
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
  readonly contextFingerprint?: string
  readonly requireWorkflowBoundary?: boolean
  readonly presentationMode?: AmbientPresentationMode
  readonly payload?: Record<string, unknown>
}

/** 结构化升级严重级别。 */
export type EscalationSeverity = 'info' | 'warning' | 'critical'

/** Pro-Memory 主动提醒用户反馈结果分类，用于动态自校准冷却周期。 */
export type ProactiveFeedbackOutcome = 'replied' | 'dismissed' | 'ignored' | 'silenced_after'

/** 单个主动提醒类别的反馈自校准状态只读快照。 */
export interface AmbientCalibrationSnapshot {
  readonly category: string
  readonly cooldownMultiplier: number
  readonly consecutiveNegative: number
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
  readonly includeSuspended?: boolean
}

/** 宿主通过 `Context['avenloAttentionGate']` 暴露的双通道门控兼容接口。 */
export interface AttentionGateService {
  canEmitAmbient(category: string, nowMs?: number, options?: AmbientEmitOptions): boolean
  recordAmbientEmitted(category: string, nowMs?: number): void
  enqueueAmbient(candidate: AmbientCandidateInput): AmbientCandidate
  drainAmbient(nowMs?: number): readonly AmbientCandidate[]
  replanAmbient?(
    liveContext: AmbientLiveContext,
    filter?: (candidate: AmbientCandidate) => boolean,
  ): ReplannedAmbientQueueResult<AmbientCandidate>
  raiseEscalation(item: AttentionEscalationInput): AttentionEscalation
  listEscalations(sessionId?: string | null, options?: ListEscalationsOptions): readonly AttentionEscalation[]
  acknowledgeEscalation(id: string): boolean
  clearSessionEscalations(sessionId: string | null): number
  setPanicSilent(silent: boolean): void
  recordAmbientFeedback?(category: string, outcome: ProactiveFeedbackOutcome, nowMs?: number): AmbientCalibrationSnapshot
  getAmbientCalibration?(category: string): AmbientCalibrationSnapshot
  supersedeAmbientIgnored?(
    category: string,
    outcome: Exclude<ProactiveFeedbackOutcome, 'ignored'>,
    nowMs?: number,
  ): AmbientCalibrationSnapshot
  hydrateAmbientCalibration?(entries: readonly AmbientCalibrationSnapshot[]): void
}

/** 跨端主动触达投递目标表面。 */
export type ProactiveDeliverySurface = 'desktop_pet' | 'qq_owner_dm' | 'suppressed'

/** 跨端主动触达投递请求载荷。 */
export interface ProactiveDeliveryRequest {
  readonly eventKey: string
  readonly category: string
  readonly text: string
  readonly nowMs?: number
  readonly afkMinutes?: number
  readonly hasActiveVoiceCall?: boolean
}

/** 跨端主动触达投递路由回执。 */
export interface ProactiveDeliveryRouteResult {
  readonly delivered: boolean
  readonly surface: ProactiveDeliverySurface
  readonly eventKey: string
  readonly reason?: string
}

/** 外部远端投递通道（如 QQ 搭子）注册至 `AttentionArbiter` 的跨端租约路由接口。 */
export interface ProactiveDeliveryChannel {
  readonly id: string
  routeAndDeliver(input: {
    readonly eventKey: string
    readonly category: string
    readonly text: string
    readonly focusState: AttentionFocusLevel
    readonly afkMinutes: number
    readonly hasActiveVoiceCall: boolean
    readonly nowMs: number
  }): Promise<ProactiveDeliveryRouteResult>
  confirmDesktopDelivery?(eventKey: string, delivered: boolean, nowMs?: number): void
}

/** 宿主通过 `Context['avenloAttentionArbiter']` 暴露的统一事件驱动仲裁器完整接口。 */
export interface AttentionArbiterService extends AttentionGateService {
  getFocusLevel(nowMs?: number): AttentionFocusLevel
  afkDurationMs(nowMs?: number): number
  updateFocusSignal(signal: FocusSignalInput): AttentionFocusLevel
  evaluateAmbientGate(category: string, nowMs?: number, options?: AmbientEmitOptions): AmbientGateEvaluation
  registerProactiveDeliveryChannel(channel: ProactiveDeliveryChannel): () => void
  hasRemoteDeliveryChannel(): boolean
  dispatchProactiveDelivery(
    request: ProactiveDeliveryRequest,
    desktopDeliver?: (request: ProactiveDeliveryRequest) => boolean | Promise<boolean>,
  ): Promise<ProactiveDeliveryRouteResult>
  acquireBackgroundLlmPermit(request: BackgroundLlmPermitRequest): BackgroundLlmPermitDecision
  recordBackgroundLlmUsage(tokens: number, nowMs?: number): void
  getBackgroundLlmBudget(nowMs?: number): BackgroundLlmBudgetSnapshot
  registerWakeupTask(
    id: string,
    computeNextDueAt: (nowMs: number) => number | null,
    onDue: (nowMs: number) => void | Promise<void>,
  ): () => void
  rescheduleWakeups(nowMs?: number): void
  hasArmedWakeupTimer(): boolean
  nextWakeupAt(): number | null
  dispose(): void
}
