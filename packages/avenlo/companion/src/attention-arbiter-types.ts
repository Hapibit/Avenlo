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
  readonly estimatedTokens?: number
  readonly nowMs?: number
  readonly ignoreFocusLevel?: boolean
}

/** 后台静默 LLM 许可拒绝原因码。 */
export type BackgroundLlmDenyReason =
  | 'l0_coding_flow'
  | 'dnd_or_call'
  | 'silent_mode'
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
  readonly reservationId?: string
}

/** 当日后台 LLM 预算只读快照。 */
export interface BackgroundLlmBudgetSnapshot {
  readonly day: string
  readonly usedCalls: number
  readonly maxCalls: number
  readonly usedTokens: number
  readonly maxTokens: number
}

/** 持久化至 SQLite / KV 的后台 LLM 日预算计数状态。 */
export interface PersistedBackgroundLlmBudget {
  readonly day: string
  readonly usedCalls: number
  readonly usedTokens: number
  readonly updatedAt: number
}

/** 单个 `am_budget` 窗口状态快照。 */
export interface AmBudgetWindowState {
  readonly granted: number
  readonly used: number
}

/** 单次原子事务中待校验并预占的预算窗口约束。 */
export interface AmBudgetReservationItem {
  readonly window: string
  readonly amount: number
  readonly defaultGrant: number
  /** 可选子配额硬顶；缺省时仅受窗口自身的 `granted` 约束。 */
  readonly maxCap?: number
}

/** 单次原子事务中待调整的预算窗口增量（正数记账、负数退还）。 */
export interface AmBudgetReconciliationItem {
  readonly window: string
  readonly delta: number
  readonly defaultGrant: number
}

/** 单次原子多窗口预占结果；`failedIndex` 指向首个未满足约束的窗口下标。 */
export interface AmBudgetBundleReserveResult {
  readonly allowed: boolean
  readonly failedIndex?: number
  readonly windows: readonly AmBudgetWindowState[]
}

/** 共享 SQLite `am_budget` 表窗口适配器（与 `memory` 统一复用 `bg:aux:YYYY-MM-DD`）。 */
export interface SharedAmBudgetPort {
  readonly windowPrefix: string
  readWindow(window: string): AmBudgetWindowState | undefined
  reserve(
    window: string,
    amount: number,
    defaultGrant: number,
    maxCap: number,
  ): { readonly allowed: boolean; readonly granted: number; readonly used: number }
  reconcile(window: string, delta: number, defaultGrant: number): AmBudgetWindowState
  reserveBudgetBundle(items: readonly AmBudgetReservationItem[]): AmBudgetBundleReserveResult
  reconcileBudgetBundle(items: readonly AmBudgetReconciliationItem[]): readonly AmBudgetWindowState[]
}

/** 后台 LLM 日预算持久化存储适配器（优先直连共享 SQLite `am_budget`，重启或跨子系统不丢账）。 */
export interface BackgroundLlmBudgetStorage {
  load(): PersistedBackgroundLlmBudget | undefined
  save(state: PersistedBackgroundLlmBudget): void
  readonly amBudget?: SharedAmBudgetPort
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
  readonly backgroundBudgetStorage?: BackgroundLlmBudgetStorage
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
  /**
   * 判定指定类别的低优环境主动打扰在给定时刻是否允许展示。
   * @param category - 环境提醒业务类别标识。
   * @param nowMs - 可选判定时间戳（Unix 毫秒），缺省取当前时间。
   * @param options - 可选单次门控覆盖参数（静默、主动度、间隔、冷却等）。
   * @returns 通过全部门控检查时返回 `true`，否则返回 `false`。
   */
  canEmitAmbient(category: string, nowMs?: number, options?: AmbientEmitOptions): boolean
  /**
   * 记录指定类别的一次环境打扰已成功展示，并推进当日计数与类别冷却时间戳。
   * @param category - 环境提醒业务类别标识。
   * @param nowMs - 可选展示时间戳（Unix 毫秒），缺省取当前时间。
   */
  recordAmbientEmitted(category: string, nowMs?: number): void
  /**
   * 将一条环境打扰候选项按 `dedupeKey` 去重写入有界候选池（超容量时淘汰最旧项）。
   * @param candidate - 待入队的环境打扰候选输入。
   * @returns 标准化后的只读候选记录。
   */
  enqueueAmbient(candidate: AmbientCandidateInput): AmbientCandidate
  /**
   * 清理过期项并一次性排空当前环境打扰候选池，返回浅拷贝后的候选列表。
   * @param nowMs - 可选判定过期的时间戳（Unix 毫秒），缺省取当前时间。
   * @returns 本次取出的全部有效只读候选列表。
   */
  drainAmbient(nowMs?: number): readonly AmbientCandidate[]
  /**
   * 结合实时上下文与工作流边界对环境打扰候选池执行重规划，保留仍需等待的候选项。
   * @param liveContext - 当前实时窗口、焦点与工作流边界上下文。
   * @param filter - 可选候选筛选谓词；未选中的候选项原样留在池中。
   * @returns 包含可立即投递、继续暂存与丢弃分组的重规划结果。
   */
  replanAmbient?(
    liveContext: AmbientLiveContext,
    filter?: (candidate: AmbientCandidate) => boolean,
  ): ReplannedAmbientQueueResult<AmbientCandidate>
  /**
   * 上报或按 `dedupeKey` 合并一条高优结构化升级项，并触发变更广播。
   * @param item - 待上报的结构化升级输入。
   * @returns 写入或更新后的只读升级记录快照。
   */
  raiseEscalation(item: AttentionEscalationInput): AttentionEscalation
  /**
   * 查询指定会话或全局作用域内的活动结构化升级项列表。
   * @param sessionId - 目标会话标识；`null` 表示全局桶，`undefined` 表示聚合全部会话与全局桶。
   * @param options - 可选过滤选项（如是否包含紧急静默挂起项）。
   * @returns 按更新时间排序的只读升级记录列表。
   */
  listEscalations(sessionId?: string | null, options?: ListEscalationsOptions): readonly AttentionEscalation[]
  /**
   * 确认并移除指定 ID 的结构化升级项，同时广播变更。
   * @param id - 目标升级项唯一标识。
   * @returns 找到并成功移除时返回 `true`，否则返回 `false`。
   */
  acknowledgeEscalation(id: string): boolean
  /**
   * 清空指定会话桶（或全局桶）内的全部结构化升级项，并在有删除时广播变更。
   * @param sessionId - 目标会话标识；传 `null` 清空全局桶。
   * @returns 本次实际清除的升级项条数。
   */
  clearSessionEscalations(sessionId: string | null): number
  /**
   * 切换紧急静默开关；开启时立即清空环境候选池并挂起升级项与唤醒定时器。
   * @param silent - 是否启用紧急静默（`true` 开启，`false` 解除）。
   */
  setPanicSilent(silent: boolean): void
  /**
   * 记录用户对某类主动提醒的反馈结果，并自校准该类别的冷却倍率与连击计数。
   * @param category - 主动提醒业务类别标识。
   * @param outcome - 用户反馈结果（回复、关闭、忽略或随后静音）。
   * @param nowMs - 可选反馈时间戳（Unix 毫秒），缺省取当前时间。
   * @returns 更新后的该类别反馈自校准只读快照。
   */
  recordAmbientFeedback?(category: string, outcome: ProactiveFeedbackOutcome, nowMs?: number): AmbientCalibrationSnapshot
  /**
   * 读取指定主动提醒类别当前的反馈自校准状态快照。
   * @param category - 主动提醒业务类别标识。
   * @returns 对应类别的自校准只读快照（未记录过时返回默认初值）。
   */
  getAmbientCalibration?(category: string): AmbientCalibrationSnapshot
  /**
   * 用随后抵达的明确用户反馈覆盖上一次超时判定的 `ignored`，避免重复惩罚冷却倍率。
   * @param category - 主动提醒业务类别标识。
   * @param outcome - 替代 `ignored` 的明确反馈结果（`replied` / `dismissed` / `silenced_after`）。
   * @param nowMs - 可选反馈时间戳（Unix 毫秒），缺省取当前时间。
   * @returns 校正并更新后的该类别反馈自校准只读快照。
   */
  supersedeAmbientIgnored?(
    category: string,
    outcome: Exclude<ProactiveFeedbackOutcome, 'ignored'>,
    nowMs?: number,
  ): AmbientCalibrationSnapshot
  /**
   * 在启动期从持久化存储水合已保存的各类别主动提醒自校准快照（不覆盖内存中已存在的类别）。
   * @param entries - 待水合的自校准只读快照列表。
   */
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
  /**
   * 基于当前事件驱动信号计算五态专注等级（如 `L0_CODING_FLOW` 或 `DND_OR_CALL`）。
   * @param nowMs - 可选计算时刻（Unix 毫秒），缺省取当前时间。
   * @returns 当前生效的五态专注等级。
   */
  getFocusLevel(nowMs?: number): AttentionFocusLevel
  /**
   * 计算当前已知桌面离线或空闲持续时长（活跃对话窗口内归零）。
   * @param nowMs - 可选计算时刻（Unix 毫秒），缺省取当前时间。
   * @returns 当前桌面空闲或离桌持续毫秒数。
   */
  afkDurationMs(nowMs?: number): number
  /**
   * 写入最新桌面脉冲、对话活跃态、免打扰或通话状态，并按需重算合并唤醒定时器。
   * @param signal - 增量更新的实时专注信号字段集合。
   * @returns 更新信号后立即重算得到的五态专注等级。
   */
  updateFocusSignal(signal: FocusSignalInput): AttentionFocusLevel
  /**
   * 结构化评估低优环境打扰是否允许在目标时刻展示，并给出明确拒绝原因码。
   * @param category - 环境提醒业务类别标识。
   * @param nowMs - 可选评估时间戳（Unix 毫秒），缺省取当前时间。
   * @param options - 可选单次门控覆盖参数。
   * @returns 包含允许标记、可选拒绝原因与当前专注等级的结构化判定结果。
   */
  evaluateAmbientGate(category: string, nowMs?: number, options?: AmbientEmitOptions): AmbientGateEvaluation
  /**
   * 注册外部跨端主动触达投递通道（如 QQ 搭子），支持热重载与插件卸载时安全解绑。
   * @param channel - 实现跨端租约路由与确认回调的远端投递通道。
   * @returns 幂等退订函数，仅移除当前注册的同一通道实例。
   */
  registerProactiveDeliveryChannel(channel: ProactiveDeliveryChannel): () => void
  /**
   * 查询当前是否已注册至少一个远端跨端主动触达通道。
   * @returns 存在已注册远端通道时返回 `true`，否则返回 `false`。
   */
  hasRemoteDeliveryChannel(): boolean
  /**
   * 统一仲裁跨端主动触达投递目标（`desktop_pet`、`qq_owner_dm` 或 `suppressed`），杜绝同一事件双发。
   * @param request - 包含唯一 `eventKey`、类别与正文的主动触达投递请求。
   * @param desktopDeliver - 可选本地桌宠投递执行器；路由至桌面时调用并返回实际送达结果。
   * @returns 最终投递表面、送达状态与可选抑制原因的结构化路由回执。
   */
  dispatchProactiveDelivery(
    request: ProactiveDeliveryRequest,
    desktopDeliver?: (request: ProactiveDeliveryRequest) => boolean | Promise<boolean>,
  ): Promise<ProactiveDeliveryRouteResult>
  /**
   * 申请后台静默 LLM 调用许可，强制执行专注态、静默、推理模型硬锁与当日预算门控并原子预占额度。
   * @param request - 后台任务类别、模型推理能力元数据与预估 Token 消耗。
   * @returns 包含是否放行、拒绝原因、剩余额度及预占 `reservationId` 的裁决结果。
   */
  acquireBackgroundLlmPermit(request: BackgroundLlmPermitRequest): BackgroundLlmPermitDecision
  /**
   * 核销后台静默 LLM 的实际调用次数与 Token 消耗，并释放对应预占记录。
   * @param tokens - 本次调用实际消耗的 Token 数。
   * @param nowMs - 可选记账时间戳（Unix 毫秒），缺省取当前时间。
   * @param reservationId - 可选此前 `acquireBackgroundLlmPermit` 返回的预占标识。
   */
  recordBackgroundLlmUsage(tokens: number, nowMs?: number, reservationId?: string): void
  /**
   * 在后台静默 LLM 调用未真正发出或提前中止时释放已预占的预算额度。
   * @param reservationId - 待释放的预占标识。
   * @param nowMs - 可选操作时间戳（Unix 毫秒），缺省取当前时间。
   * @returns 找到并释放对应预占记录时返回 `true`，否则返回 `false`。
   */
  releaseBackgroundLlmPermit?(reservationId: string, nowMs?: number): boolean
  /**
   * 读取当日后台静默 LLM 的已用（含活跃预占）与上限预算快照。
   * @param nowMs - 可选用于判定自然日边界的时间戳（Unix 毫秒），缺省取当前时间。
   * @returns 包含日期键、调用次数与 Token 预算使用情况的只读快照。
   */
  getBackgroundLlmBudget(nowMs?: number): BackgroundLlmBudgetSnapshot
  /**
   * 向单一共享合并定时器登记一个按需唤醒任务，消除独立盲轮询空转。
   * @param id - 唤醒任务唯一标识（同 ID 重复登记会覆盖旧条目）。
   * @param computeNextDueAt - 根据当前毫秒时间返回下次到期时间戳，或返回 `null` 表示暂不唤醒。
   * @param onDue - 任务到期时执行的回调。
   * @returns 幂等注销函数，注销后自动重算剩余任务的唤醒时刻。
   */
  registerWakeupTask(
    id: string,
    computeNextDueAt: (nowMs: number) => number | null,
    onDue: (nowMs: number) => void | Promise<void>,
  ): () => void
  /**
   * 基于当前专注等级、静默状态与所有已登记唤醒任务立即重算并武装下一次单一合并定时器。
   * @param nowMs - 可选基准时间戳（Unix 毫秒），缺省取当前时间。
   */
  rescheduleWakeups(nowMs?: number): void
  /**
   * 查询仲裁器当前是否已武装等待触发的合并唤醒定时器。
   * @returns 定时器处于已武装状态时返回 `true`，否则返回 `false`。
   */
  hasArmedWakeupTimer(): boolean
  /**
   * 读取当前已武装合并唤醒定时器的计划触发时间戳。
   * @returns 下次计划唤醒的 Unix 毫秒时间戳，未武装时返回 `null`。
   */
  nextWakeupAt(): number | null
  /** 停止合并唤醒定时器、清空所有唤醒任务与投递通道并标记仲裁器已销毁。 */
  dispose(): void
}
