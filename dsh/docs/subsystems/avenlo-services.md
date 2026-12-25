# Avenlo product services

English | [中文](avenlo-services.zh.md)

The Avenlo product packages expose their Host services and `avenlo/*` events through one generated Cordis reference. Each package README owns its behavior and contract:

- [Pet](../../packages/avenlo/pet/README.md)
- [Companion](../../packages/avenlo/companion/README.md)
- [Knowledge](../../packages/avenlo/knowledge/README.md)
- [Memory](../../packages/avenlo/memory/README.md)
- [Observation](../../packages/avenlo/observation/README.md)
- [Practice](../../packages/avenlo/practice/README.md)
- [Voice](../../packages/avenlo/voice/README.md)

Sibling Host packages without generated entries here own their contracts in their own READMEs: [Graph](../../packages/avenlo/graph/README.md) (exposing `avenlo_graph_read`, `avenlo_graph_write`, incremental 1–100-op `avenlo_graph_patch`, read-only node material reader `avenlo_graph_read_material`, and the owner-only `ctx.avenloGraphUi` Remote), [Explain](../../packages/avenlo/explain/README.md) (exposing root-Session `avenlo_explain_widget`, read-only sandboxed `avenlo_readonly_ptc` when `ctx.ptcRuntime` is mounted, and the `ctx.avenloToolDeferral` service with `avenlo_tools_search`), and [QQ](../../packages/avenlo/qq/README.md) (exposing the OneBot v11 WebSocket channel with 3-tier `MemoryLens` isolation, cloud TTS + SILK voice bars, borderless stickers, vision fallback, read-only idle video surfing, and the owner-only `ctx.avenloQqUi` Remote).

## `KnowledgeFilePage`

`workspaceFiles` accepts a page size of 1 to 100 and reads the registered workspace's committed index. `total` counts known paths, including oversized files. `offset` is zero-based, and `items` contains file metadata in ascending path order for local indexes and in server order for RAGFlow datasets.

`undocumentedOversizedCount` records counts from older scans that kept no file paths. It may overlap files observed in newer scoped scans. Each item reports its extraction or size-limit outcome and can include PDF pages without extractable text. PDF page numbers start at 1.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxavenloattentionarbiter--attentionarbiterservice"></a>

### `ctx.avenloAttentionArbiter` — `AttentionArbiterService`

宿主通过 `Context['avenloAttentionArbiter']` 暴露的统一事件驱动仲裁器完整接口。

```ts cordis-catalog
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
dispatchProactiveDelivery( request: ProactiveDeliveryRequest, desktopDeliver?: (request: ProactiveDeliveryRequest) => boolean | Promise<boolean>, ): Promise<ProactiveDeliveryRouteResult>

/**
 * 申请后台静默 LLM 调用许可，强制执行专注态、静默、无痕、推理模型硬锁与当日预算门控并原子预占额度。
 * @param request - 后台任务类别、模型推理能力元数据、会话滤镜与预估 Token 消耗。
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
registerWakeupTask( id: string, computeNextDueAt: (nowMs: number) => number | null, onDue: (nowMs: number) => void | Promise<void>, ): () => void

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
```

Source: [`packages/avenlo/companion/src/attention-arbiter-types.ts`](../../packages/avenlo/companion/src/attention-arbiter-types.ts)

<a id="ctxavenloattentiongate--attentiongateservice"></a>

### `ctx.avenloAttentionGate` — `AttentionGateService`

宿主通过 `Context['avenloAttentionGate']` 暴露的双通道门控兼容接口。

```ts cordis-catalog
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
replanAmbient?( liveContext: AmbientLiveContext, filter?: (candidate: AmbientCandidate) => boolean, ): ReplannedAmbientQueueResult<AmbientCandidate>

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
supersedeAmbientIgnored?( category: string, outcome: Exclude<ProactiveFeedbackOutcome, 'ignored'>, nowMs?: number, ): AmbientCalibrationSnapshot

/**
 * 在启动期从持久化存储水合已保存的各类别主动提醒自校准快照（不覆盖内存中已存在的类别）。
 * @param entries - 待水合的自校准只读快照列表。
 */
hydrateAmbientCalibration?(entries: readonly AmbientCalibrationSnapshot[]): void
```

Source: [`packages/avenlo/companion/src/attention-arbiter-types.ts`](../../packages/avenlo/companion/src/attention-arbiter-types.ts)

<a id="ctxavenlocompanionui--companionuiremote"></a>

### `ctx.avenloCompanionUi` — `CompanionUiRemote`

用户读取搭子并管理成长总开关；不读取别的插件状态。

```ts cordis-catalog
/** 同一Store提交后唤醒用户资源流；没有资料载荷或跨插件状态读取。 */
changed(): void

/**
 * 用户读取当前人设，不唤醒模型或改变配置。
 * @param signal - 当前界面请求取消信号。
 * @returns 仅人设副本；全局心情和会话姿态由current返回。
 */
@Remote persona(signal: AbortSignal): PersonaRecord

/** 未选择会话时读取全局人设、心情和模拟生理，不创建会话或改变事件时间。
 * @param signal - 当前界面请求取消信号；插件卸载后同样拒绝读取。
 * @returns 同一Store的人设副本与全局快照，不包含会话姿态。
 */
@Remote globalCurrent(signal: AbortSignal): { persona: PersonaRecord; current: CompanionSnapshot }

/**
 * 订阅桌宠表达需要的全局静默判定和模拟心情标签。
 * @param signal - 拥有者界面取消信号。
 * @returns 仅表达状态，随同一搭子存储提交更新，插件卸载时结束。
 */
@Remote({ mode: 'stream' }) async *watchExpression(signal: AbortSignal): AsyncIterable<{ silent: boolean; moodLabel: string }>

/**
 * 拥有者读取此刻零 Token 快层模拟日常状态、当前活动时段与临期约定。
 * @param signal - 当前界面请求取消信号。
 * @returns 标明 `simulated: true` 的此刻日常只读视图。
 */
@Remote ambientOverview(signal: AbortSignal): CompanionAmbientNow

/**
 * 拥有者读取搭子主页首屏生命仪表盘整合快照（含生理、此刻日常、10m 桌宠余韵、关系成长与自主调度状态）。
 * @param sessionId - 可选根会话标识（兼容直接传入 AbortSignal 的本地调用签名）。
 * @param signal - 当前界面请求取消信号。
 * @returns 首屏整合只读快照。
 */
@Remote getLifeHeroSnapshot( sessionId?: string, signal?: AbortSignal, ): Promise<CompanionLifeHeroSnapshot>

/**
 * 订阅搭子快层模拟日常状态（此刻活动、作息安静相位与临期约定），在提交或时段跨界变化时推送。
 * @param signal - 拥有者界面或桌宠流取消信号。
 * @returns 只读模拟此刻日常视图流。
 */
@Remote({ mode: 'stream' }) async *watchAmbient(signal: AbortSignal): AsyncIterable<CompanionAmbientNow>

/** Follow committed changes to visible companion settings and status.
 * @param signal - Ends the active owner view subscription.
 * @returns Initial and subsequent revision numbers.
 */
@Remote({ mode: 'stream' }) async * watchSettingsChanges(signal: AbortSignal): AsyncIterable<number>

/** 用户读取角色日记/复盘/承诺/日程；不唤醒模型或新增资料。
 * @param day - 目标本地日历日，格式 YYYY-MM-DD。
 * @param signal - 请求取消信号，与插件卸载共同终止读取。
 * @returns 同一Store的生活概览副本。
 */
@Remote lifeOverview(day: string, signal: AbortSignal): LifeOverview

/** 拥有者读取指定日完整编辑基线，读取不落盘。
 * @param date - 0001-01-01至9999-12-31的目标日期。
 * @param signal - 请求取消信号，与插件卸载共同终止读取。
 * @returns 当日完整计划副本；不存在时返回null。
 */
@Remote readDayPlan(date: string, signal: AbortSignal): Promise<DayPlan | null>

/** 用户读取原件身体面板，规范饥渴困由同一Store提供。
 * @param month - 日历月份，格式 YYYY-MM。
 * @param day - 面板日历日，格式 YYYY-MM-DD。
 * @param signal - 请求取消信号，与插件卸载共同终止读取。
 * @returns 只读模拟身体面板投影，不代表真实健康记录。
 */
@Remote bodyOverview(month: string, day: string, signal: AbortSignal): BodyOverview

/**
 * 用户生活页的官方Remote流；只在真实提交后刷新，不轮询或唤醒模型。
 * @param day - 正在查看的日历日。
 * @param month - 身体面板月份。
 * @param signal - 流取消及所属插件卸载信号。
 * @returns 生活页资源流；每项含当日生活概览与指定月身体面板，直到取消或卸载。
 */
@Remote({ mode: 'stream' }) async *watchLifestyle(day: string, month: string, signal: AbortSignal): AsyncIterable<CompanionLifestyleView>

/** 用户直接编辑模拟产物或开关；身份和来源不接受客户端自报。
 * @param command - 用户本次提交的显式生活写入操作。
 * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
 */
@Remote async applyLife(command: LifeCommand, signal: AbortSignal): Promise<void>

/**
 * 拥有者显式配置模拟生活的自主调度开关与可选目标存活主会话；`sessionId` 传 `null` 时由调度器自动选取活跃空闲主会话。
 * @param enabled - 用户显式选择的自主调度开关值。
 * @param sessionId - 目标存活主会话标识；传 `null` 时启用自动空闲根会话选取或关闭解绑。
 * @param signal - 排队及同步前的取消信号。
 * @returns 已持久化的自主调度开关与目标主会话标识。
 */
@Remote async configureAutoSchedule( enabled: boolean, sessionId: string | null, signal: AbortSignal, ): Promise<{ autoScheduleEnabled: boolean; autoScheduleSessionId: string | null }>

/** Remove the exact journal version selected by the authenticated owner.
 * @param target - Version shown in the confirmation dialog.
 * @param signal - Request cancellation before the write starts.
 */
@Remote async removeLifeHistory(target: LifeHistoryTarget, signal: AbortSignal): Promise<void>

/** 用户编辑模拟身体设定，保留现有人格与规范生理真源。
 * @param update - 用户本次提交的身体设定字段，未提供字段保留。
 * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
 */
@Remote async updateBody(update: BodyUpdate, signal: AbortSignal): Promise<void>

/** 用户显式调整模拟状态；不推断用户情绪或健康。
 * @param action - 用户显式选择的模拟动作：安抚、惹怒、平复或重抽。
 * @param day - 动作归属的本地日历日，格式 YYYY-MM-DD。
 * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
 * @returns 动作前后的模拟心情变化、衍生指标差值、亲密增量与拟人反馈短句。
 */
@Remote async actBody(action: BodyAction, day: string, signal: AbortSignal): Promise<BodyActionOutcome>

/** 保存用户在界面预览并确认的基础人设，不经过模型工具或创建会话。
 * @param update - 用户本次确认的字段，未提供字段保留。
 * @param expected - 确认界面展示的旧基础值，持锁后不一致则拒绝。
 * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
 * @returns 同一Store中已成功保存的人设副本。
 */
@Remote async savePersona(update: PersonaUpdate, expected: Pick<PersonaRecord, 'name' | 'description' | 'style'>, signal: AbortSignal): Promise<{ persona: PersonaRecord }>

/** 拥有者把当前基础人设保存为独立基准；不改变成长、心情或生理。
 * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
 */
@Remote async savePersonaBaseline(signal: AbortSignal): Promise<void>

/** 拥有者读取已保存的人格基准；缺失返回 null，损坏文件报错。
 * @param signal - 当前界面请求取消信号。
 * @returns 基准快照或尚未保存时的 null。
 */
@Remote async personaBaseline(signal: AbortSignal): Promise<PersonaBaseline | null>

/** 拥有者恢复人格基准；只回写姓名、描述和风格，保留成长及其他模拟状态。
 * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
 * @returns 恢复后的人设副本。
 */
@Remote async restorePersonaBaseline(signal: AbortSignal): Promise<{ persona: PersonaRecord }>

/** 拥有者清空全部模拟成长条目；保留基础人设、成长开关、心情、生理与生活状态。
 * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
 * @returns 实际删除的条目数量。
 */
@Remote async clearGrowth(signal: AbortSignal): Promise<{ removed: number }>

/** 用户一键控制全局静默免打扰开关，即时生效并发布到共享状态平面、表达服务与 `'avenlo/silent-changed'` 事件。
 * @param silent - 用户明确选择的免打扰开关值。
 * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
 * @returns 已成功保存的全局静默状态。
 */
@Remote async setSilent(silent: boolean, signal: AbortSignal): Promise<{ silent: boolean }>

/**
 * 拥有者触发全局防社死总闸：原子落盘静默状态、刷新搭子投影并同步广播 `'avenlo/panic-silent'`。
 * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
 * @returns 已成功落盘并生效的全局静默状态。
 */
@Remote async panicSilence(signal: AbortSignal): Promise<{ silent: boolean }>

/** 用户直接控制全局模拟成长开关，无需选择会话。
 * @param enabled - 用户明确选择的开关值。
 * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
 * @returns 已成功保存的开关值。
 */
@Remote async setGlobalGrowthEnabled(enabled: boolean, signal: AbortSignal): Promise<{ enabled: boolean }>

/** 用户直接增加模拟特征，复用模型工具的凭据与用户事实保留限制。
 * @param text - 本次输入的模拟特征正文；来源由Host固定标注。
 * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
 * @returns 新条目身份、是否保留及因预算被逐出的身份。
 */
@Remote async addGrowth(text: string, signal: AbortSignal): Promise<{ id: GrowthId; retained: boolean; evicted: GrowthId[] }>

/** 用户直接更正模拟特征，不能由界面伪造模型或会话来源。
 * @param id - 当前条目的稳定身份。
 * @param update - 本次修改的正文、权重及开关；来源由Host固定标注。
 * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
 * @returns 成功保存后的人设副本。
 */
@Remote async editGrowth(id: GrowthId, update: Omit<GrowthUpdate, 'source'>, signal: AbortSignal): Promise<{ persona: PersonaRecord }>

/** 用户直接撤销已有模拟特征，不创建事实记忆。
 * @param id - 当前条目的稳定身份。
 * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
 * @returns 成功撤销后的人设副本。
 */
@Remote async removeGrowth(id: GrowthId, signal: AbortSignal): Promise<{ persona: PersonaRecord }>

/**
 * 在用户选定的原根会话排队一次角色产物生成。
 * @param agent - 由 Remote 解析的确切 live 根 Agent。
 * @param kind - 用户选择的产物类型。
 * @param date - 产物实际目标日期。
 * @param signal - 入队前取消信号；入队后不取消会话。
 * @returns 仅表示已排队的回执；保存结果由生活资源流展示。
 */
@Remote async enqueueGeneration( agent: Agent, kind: CompanionGenerationKind, date: string, signal: AbortSignal, ): Promise<{ queued: true; requestId: string }>

/**
 * 无需选中或新建任何会话，在后台静默生成日常安排、日记、复盘或作息并直接原子写入。
 * @param kind - 目标产物类型。
 * @param date - 目标公历日期。
 * @param signal - 取消信号。
 * @returns 已落盘的产物类型与日期。
 */
@Remote async generateLifeSilently( kind: CompanionGenerationKind, date: string, signal: AbortSignal, ): Promise<{ ok: true; kind: CompanionGenerationKind; date: string }>

/**
 * 使用用户选定的根会话模型临时试说，返回设置界面的预览正文。
 * @param agent - 由 Remote 解析的确切 live 根 Agent。
 * @param signal - 试说取消信号。
 * @returns 临时试说的文本。
 */
@Remote async enqueueStyleTrial(agent: Agent, signal: AbortSignal): Promise<{ text: string }>

/**
 * 在所选主会话主回合中演化，通过原成长工具提交模拟条目。
 * @param agent - 由 Remote 解析的确切 live 根 Agent。
 * @param scope - current 只读所选主会话，all 聚合全部 live 主会话的最近互动。
 * @param signal - 演化取消信号。
 * @returns 持久条目、读取范围和经本回合核验的来源回执。
 */
@Remote async requestGrowthEvolution(agent: Agent, scope: GrowthEvolutionScope, signal: AbortSignal): Promise<GrowthEvolutionResult>

/**
 * 拥有者配置跨端自动成长演化开关与触发轮数阈值（自动夹紧至 `10..500` 整数）。
 * @param enabled - 是否开启跨端对话累计自动成长演化。
 * @param everyTurns - 累计触发轮数阈值（默认 30，夹紧 10..500）。
 * @param signal - 请求取消信号。
 * @returns 已持久化的自动演化开关与夹紧后的轮数阈值。
 */
@Remote async setGlobalGrowthAutoEvolution( enabled: boolean, everyTurns: number, signal: AbortSignal, ): Promise<{ readonly growthAutoEvolveEnabled: boolean; readonly growthAutoEvolveEvery: number }>

/**
 * 无需选中或打开任何桌面会话，跨端整合 QQ 主人私聊、全局活跃主人记忆与活体桌面根会话执行一次真实成长演化。
 * @param signal - 演化取消信号。
 * @returns 本次跨端演化实际落盘的成长特征与统计。
 */
@Remote async requestGlobalGrowthEvolution(signal: AbortSignal): Promise<GrowthEvolutionResult>

/** 用户读取唯一人设、已回落心情、生理和当前会话姿态，不改变事件时间或配置。
 * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
 * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
 * @returns 唯一人设、已结算模拟状态及本会话姿态；当前Store始终生成vitals。
 */
@Remote current(agent: Agent, signal: AbortSignal): { persona: PersonaRecord; current: CompanionSnapshot }

/** 用户入口开关模拟成长；模型工具没有此操作。
 * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
 * @param enabled - 用户入口明确选择的开关值。
 * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
 * @returns 已成功提交的用户开关值。
 */
@Remote async setGrowthEnabled(agent: Agent, enabled: boolean, signal: AbortSignal): Promise<{ enabled: boolean }>

/**
 * 按氛围档位一键调制默认主动度与瞬态会话姿态（posture），绝不修改或落盘污染 persona.json 长期人设与 growth。
 * @param preset - 4 档相处氛围预设。
 * @param signal - 可选请求取消信号。
 */
@Remote async setVibePreset( preset: 'focus-silent' | 'quiet-companion' | 'normal-buddy' | 'chatty-clingy', signal?: AbortSignal, ): Promise<void>

/**
 * 同步拥有者在交互式讲解微件中触发的瞬态学习反馈信号（仅存内存并按根会话隔离，不改长期人设或记忆）。
 * @param sessionId - 目标存活根会话标识。
 * @param kind - 学习信号类型（`explored` / `aha` / `confused`）。
 * @param topic - 探索主题短标签。
 * @param title - 可选微件标题。
 * @param detail - 可选当前实验现场摘要。
 * @param signal - 请求取消信号。
 * @returns 是否成功记录到当前存活根会话。
 */
@Remote recordLearningSignal( sessionId: string, kind: 'explored' | 'aha' | 'confused', topic: string, title: string | undefined, detail: string | undefined, signal: AbortSignal, ): Promise<{ recorded: boolean }>

/** 持久化用户选择的搭子教学风格偏好（默认 `'balanced'`）。
 * @param style - 目标教学风格偏好。
 * @param signal - 可选请求取消信号。
 */
@Remote async setTeachingStyle( style: 'balanced' | 'analogy-first' | 'hands-on-lab' | 'concise-direct', signal?: AbortSignal, ): Promise<void>

/** 只读列出 `AttentionGate` 中当前保留的结构化升级项；未挂载门控服务时安全返回空数组。
 * @param sessionId - 可选根会话标识过滤条件。
 * @param signal - 可选请求取消信号。
 * @returns 脱敏后的升级项只读列表（不含内部 `metadata`）。
 */
@Remote listEscalations( sessionId?: string, signal?: AbortSignal, ): Promise<readonly Omit<AttentionEscalation, 'metadata'>[]>

/** 确认并消解指定的结构化升级项；未挂载门控服务或 ID 不存在时安全返回 `false`。
 * @param id - 待确认的结构化升级项标识。
 * @param signal - 可选请求取消信号。
 * @returns 是否成功确认并消解该升级项。
 */
@Remote acknowledgeEscalation( id: string, signal?: AbortSignal, ): Promise<boolean>

/** 读取个人待办列表（优先 `avenloPetTodos`，未挂载时回退至 `avenlo-core.sqlite`）。
 * @param signal - 可选请求取消信号。
 * @returns 当前个人待办记录列表。
 */
@Remote async listPersonalTodos(signal?: AbortSignal): Promise<PersonalTodoRecord[]>

/** 新增一条个人待办并通知搭子界面刷新。
 * @param input - 新建待办正文与可选到期时间。
 * @param signal - 可选请求取消信号。
 * @returns 已创建的个人待办记录。
 */
@Remote async addPersonalTodo(input: PersonalTodoCreateInput, signal?: AbortSignal): Promise<PersonalTodoRecord>

/** 按乐观锁版本更新个人待办正文、期限或完成态。
 * @param id - 目标待办标识。
 * @param patch - 待修改的正文、期限或完成状态字段。
 * @param expectedUpdatedAt - 界面持有的乐观锁时间戳版本。
 * @param signal - 可选请求取消信号。
 * @returns 更新后的个人待办记录。
 */
@Remote async updatePersonalTodo( id: string, patch: PersonalTodoPatch, expectedUpdatedAt: number, signal?: AbortSignal, ): Promise<PersonalTodoRecord>

/** 按乐观锁版本切换个人待办完成状态。
 * @param id - 目标待办标识。
 * @param done - 目标完成状态。
 * @param expectedUpdatedAt - 界面持有的乐观锁时间戳版本。
 * @param signal - 可选请求取消信号。
 * @returns 更新后的个人待办记录。
 */
@Remote async togglePersonalTodo( id: string, done: boolean, expectedUpdatedAt: number, signal?: AbortSignal, ): Promise<PersonalTodoRecord>

/** 按乐观锁版本删除个人待办并写入墓碑。
 * @param id - 目标待办标识。
 * @param expectedUpdatedAt - 界面持有的乐观锁时间戳版本。
 * @param signal - 可选请求取消信号。
 * @returns 实际删除的记录数。
 */
@Remote async removePersonalTodo(id: string, expectedUpdatedAt: number, signal?: AbortSignal): Promise<number>

/** 只读获取 PersonaTree 三层成长树与 DualMem 主观洞察溯源健康视图。
 * @param signal - 可选请求取消信号。
 * @returns 三层成长树与健康摘要视图。
 */
@Remote getPersonaTree(signal?: AbortSignal): PersonaTreeView

/** 拥有者对 `needs_review` / `demoted` 成长条目执行确认（恢复 grounded）或移除。
 * @param id - 目标成长条目稳定标识。
 * @param action - 复核动作：`'confirm'` 确认保留或 `'remove'` 移除。
 * @param signal - 可选请求取消信号。
 * @returns 更新后的人设副本与成长树视图。
 */
@Remote async resolveGrowthReview( id: GrowthId, action: 'confirm' | 'remove', signal?: AbortSignal, ): Promise<{ persona: PersonaRecord; tree: PersonaTreeView }>

/** 只读获取近 7 天本地脱敏桌面活跃节律摘要（零窗口标题与隐私明文）。
 * @param signal - 可选请求取消信号。
 * @returns 脱敏后的 7 天活跃节律摘要。
 */
@Remote getUserRhythmSummary(signal?: AbortSignal): CompanionUserRhythmSummary

/** 清空 SQLite `companion_rhythm_days` 与内存中的全部 7 天桌面节律缓存。
 * @param signal - 可选请求取消信号。
 * @returns 清理完成标记与删除的天数记录。
 */
@Remote async clearUserRhythm(signal?: AbortSignal): Promise<{ cleared: boolean; removedDays: number }>
```

Types: [Agent](core.md)

Source: [`packages/avenlo/companion/src/remote.ts`](../../packages/avenlo/companion/src/remote.ts)

<a id="ctxavenlocoredb--avenlocoredbservice"></a>

### `ctx.avenloCoreDb` — `AvenloCoreDbService`

跨包共享的 Avenlo 核心 SQLite 服务门面（`ctx.avenloCoreDb`）。 封装有界 WAL 连接、可嵌套 `BEGIN IMMEDIATE` 事务、只读零落盘查询及跨领域变更广播。

```ts cordis-catalog
/**
 * 返回当前实例是否已被关闭。
 * @returns 实例已调用 `close()` 时返回 `true`。
 */
isClosed(): boolean

/**
 * 编译或命中当前句柄的预编译 `StatementSync` 缓存。
 * @param sql - 待编译的 SQLite 语句文本。
 * @returns 可复用的预编译语句句柄。
 */
prepare(sql: string): StatementSync

/**
 * 在受控句柄上执行读写或纯只读回调（`readonly` / `write-existing` 在文件缺失时零落盘返回 `undefined`）。
 * @param mode - 句柄访问模式。
 * @param fn - 数据库操作回调。
 * @param onError - 可选异常回调。
 * @returns 回调返回值，或缺失/异常时的 `undefined`。
 */
withDb<T>( mode: 'readonly' | 'write-existing' | 'write-create', fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T, onError?: (error: unknown) => void, ): T | undefined

/**
 * 纯只读查询辅助：数据库文件尚未创建时零落盘直接返回 `fallback`。
 * @param fn - 只读查询回调。
 * @param fallback - 文件不存在或查询降级时的回退值。
 * @returns 查询结果或回退值。
 */
withRead<T>(fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T, fallback: T): T

/**
 * 在单个 `BEGIN IMMEDIATE` 事务中原子执行回调（嵌套调用自动使用 `SAVEPOINT` 保持可组合原子性）。
 * @param fn - 事务体内执行的同步数据库操作。
 * @returns 事务回调的返回值。
 */
withImmediateTx<T>(fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T): T

/**
 * 对既有数据库执行纯 WAL 恢复（不建表、不改 schema），用于只读打开命中脏 WAL 时自愈。
 * @returns WAL 恢复并完成只读探活时返回 `true`。
 */
recoverWalForRead(): boolean

/**
 * 执行 WAL 检查点并刷新池化句柄身份。
 * @param mode - SQLite `wal_checkpoint` 模式，默认为 `'PASSIVE'`。
 * @returns 检查点成功执行时返回 `true`。
 */
checkpointWal(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'PASSIVE'): boolean

/**
 * 读取 SQLite 跨连接自动递增的 `PRAGMA data_version`（库缺失时零落盘返回 `0`）。
 * @returns 当前连接可见的数据版本号。
 */
getSqliteDataVersion(): number

/**
 * 读取当前进程内该核心库路径的单调写入/重开代次序号，供同进程多实例配合 `data_version` 做 O(1) 快跳。
 * @returns 进程内单调递增代次序号。
 */
getLocalWriteSeq(): number

/**
 * 向进程内同库跨领域监听者广播领域状态变更（异常隔离）。
 * @param domain - 发生变更的核心领域名。
 * @param detail - 可选的附加变更详情载荷。
 */
notifyDomainChanged(domain: AvenloCoreDomain, detail?: Record<string, unknown>): void

/**
 * 订阅进程内跨领域变更事件，返回幂等退订函数。
 * @param listener - 领域变更回调。
 * @returns 调用后解除订阅的幂等清理函数。
 */
subscribeDomainChanged(listener: AvenloCoreDomainListener): () => void

/** 释放当前服务绑定的池化连接并清空订阅者。 */
close(): void
```

Source: [`packages/avenlo/memory/src/core-db.ts`](../../packages/avenlo/memory/src/core-db.ts)

<a id="ctxavenlodesktoppulse--desktoppulseservice"></a>

### `ctx.avenloDesktopPulse` — `DesktopPulseService`

Read-only Host service `avenloDesktopPulse` consumed by pet proactive engine and voice visual deixis.

```ts cordis-catalog
/**
 * Peek the latest frame from this session's authorized screen stream without using ambient samples.
 * @param sessionId - Root session identifier requesting the latest live frame.
 * @param after - Optional epoch millisecond timestamp; frames older than or equal to this value are skipped.
 * @param opts - Optional scope flags controlling whether full-screen targets are eligible.
 * @returns Defensive copy of the latest authorized live frame, or `undefined` when none is newer than `after`.
 */
peekLiveFrame?(sessionId: string, after?: number, opts?: { readonly allowScreenTarget?: boolean }): WatchBufferedFrame | undefined

/**
 * Recheck live-sharing authorization and frame identity at socket dispatch without cloning the image a second time.
 * @param sessionId - Root session identifier owning the live stream.
 * @param capturedAt - Epoch millisecond timestamp of the candidate frame.
 * @param target - Consented window or screen target label recorded on the candidate frame.
 * @param opts - Optional scope flags controlling whether full-screen targets are eligible.
 * @returns `true` when the candidate frame still matches the latest authorized live frame for `sessionId`.
 */
isLiveFrameCurrent?(sessionId: string, capturedAt: number, target: string, opts?: { readonly allowScreenTarget?: boolean }): boolean

/**
 * Subscribe to L0 desktop pulse transitions.
 * @param listener - Callback invoked with each updated pulse snapshot.
 * @returns An idempotent disposer that unregisters the listener.
 */
subscribe(listener: (snapshot: DesktopPulseSnapshot) => void): () => void

/**
 * Read the latest privacy-filtered L0 desktop pulse snapshot synchronously.
 * @returns The current {@link DesktopPulseSnapshot}.
 */
current(): DesktopPulseSnapshot

/**
 * Return whether L0 ambient sensing is currently enabled.
 * @returns `true` when ambient foreground sensing is enabled.
 */
isEnabled(): boolean

/**
 * Enable or disable L0 ambient sensing and return the resulting snapshot.
 * @param enabled - Desired ambient sensing toggle state.
 * @returns The updated {@link DesktopPulseSnapshot}.
 */
setEnabled(enabled: boolean): DesktopPulseSnapshot

/** Immediately zero and drop any buffered watch keyframes held in volatile RAM. */
clearBufferedFrames?(): void

/**
 * Synchronously peek up to 2 buffered RAM keyframes if `sessionId` currently holds Tier-1 `observe` consent.
 * @param sessionId - Root session identifier requesting buffered keyframes.
 * @param target - Optional consented window or screen target filter.
 * @returns Buffered watch keyframes visible to the consented session.
 */
peekWatchFrames?(sessionId: string, target?: string): readonly WatchBufferedFrame[]

/**
 * Return whether continuous active-session live screen streaming is currently running for `sessionId`.
 * @param sessionId - Root session identifier.
 * @returns `true` when the session holds active desktop watch/control consent with live vision active.
 */
isLiveVisionActive?(sessionId: string): boolean

/**
 * Soft-interrupt any in-flight desktop control action for `sessionId` so the user's new voice or text
 * direction takes over immediately without revoking desktop control consent.
 * @param sessionId - Root session identifier.
 * @param reason - Channel triggering mid-task redirection (`'voice_barge_in'` or `'user_steer'`).
 * @returns `true` if an in-flight control action was interrupted.
 */
interruptForRedirect?(sessionId: string, reason: ControlRedirectReason): Promise<boolean> | boolean

/**
 * Dispatch a Tier-2-gated local reflex keystroke (`< 1 ms` Win32 `SendInput`) with zero LLM round trips.
 * @param sessionId - Root session identifier holding active Tier-2 desktop control consent.
 * @param request - Reflex key, hotkey, scroll, or named-target action descriptor.
 * @param signal - Optional cancellation signal bounding reflex dispatch.
 * @returns Execution result indicating whether the local reflex action was handled and verified.
 */
dispatchSkydiveReflexKey?(sessionId: string, request: SkydiveReflexKeyRequest, signal?: AbortSignal): Promise<SkydiveReflexKeyResult>

/**
 * Handle a Skydive play-control command (`pause | faster | slower | resume | stop`) preserving Tier-2 consent on pause.
 * @param sessionId - Root session identifier for the active Skydive session.
 * @param action - Play-control transition command to apply.
 * @returns Updated Skydive play-control phase, speed gear, and optional spoken acknowledgement.
 */
handleSkydivePlayControl?(sessionId: string, action: SkydivePlayControlAction): SkydivePlayControlResult

/**
 * Release the Skydive desktop control lease, clear WebRTC viewport state, and revoke session control consent.
 * @param sessionId - Root session identifier whose Skydive lease should be released.
 */
releaseSkydiveLease?(sessionId: string): void

/**
 * Bind or clear the immutable `WebRtcStreamViewport` chosen by `getDisplayMedia` for `[0..1000]` projection.
 * @param sessionId - Root session identifier owning the WebRTC screen stream.
 * @param viewport - Active display viewport bounds and DPI metadata, or `null` to clear.
 */
setWebRtcViewport?(sessionId: string, viewport: WebRtcStreamViewport | null): void

/**
 * Read the monotonic hard-revoke epoch for `sessionId` (advances on session/global hard revoke).
 * @param sessionId - Root session identifier to query.
 * @returns Current monotonic Skydive control revocation epoch counter.
 */
currentSkydiveControlEpoch?(sessionId: string): number

/**
 * Arm Skydive control kernel (`CALL_START`) and prewarm worker/capabilities when a fresh Skydive call connects.
 * @param sessionId - Root session identifier starting a live Skydive call.
 * @param startedAtMs - Optional call start epoch timestamp in milliseconds used to guard against stale revokes.
 */
beginSkydiveCall?(sessionId: string, startedAtMs?: number): void

/**
 * Prewarm the local observation worker and Skydive perception capabilities for an armed control session.
 * @param sessionId - Root session identifier whose perception pipeline should be prewarmed.
 */
prewarmSkydivePerception?(sessionId: string): void

/**
 * Return whether concise Skydive terse-speech pacing is currently active for `sessionId`.
 * @param sessionId - Root session identifier to inspect.
 * @returns `true` when the session is in an active executable Skydive turn or control call.
 */
isSkydiveTerseSpeechActive?(sessionId: string): boolean

/**
 * Capture or reuse a warm authorized Turn-1 screen frame attachment for a Skydive voice handoff.
 * @param sessionId - Root session identifier requesting the initial frame.
 * @param signal - Optional cancellation signal bounding capture and encoding.
 * @param traceId - Optional Skydive trace correlation identifier for telemetry attribution.
 * @returns Captured initial frame attachment and metadata, or `undefined` when unavailable or suppressed.
 */
captureSkydiveInitialFrame?(sessionId: string, signal?: AbortSignal, traceId?: string): Promise<SkydiveInitialFrameResult | undefined>

/**
 * Read buffered MAD keyframes (or capture one on-demand frame) strictly gated by active Tier-1 `observe` consent.
 * @param options - Session identity, optional target selector, and abort signal.
 * @returns Captured or buffered keyframes visible to the consented session.
 */
captureWatchFrame(options: { readonly sessionId: string readonly target?: string readonly signal?: AbortSignal }): Promise<readonly WatchBufferedFrame[]>
```

Source: [`packages/avenlo/observation/src/types.ts`](../../packages/avenlo/observation/src/types.ts)

<a id="ctxavenloknowledgeui--knowledgeuiremote"></a>

### `ctx.avenloKnowledgeUi` — `KnowledgeUiRemote`

Host Remote endpoints allowing the owner UI to inspect status and sync workspace knowledge bases.

```ts cordis-catalog
/**
 * Inspect whether the external RAGFlow connection is configured, reachable, and authenticated.
 * @param signal - Abort signal cancelling the RPC.
 * @returns Current RAGFlow connection state snapshot.
 */
@Remote async ragflowConnection(signal: AbortSignal): Promise<RagflowConnectionState>

/**
 * Store or update the external RAGFlow endpoint URL and API key.
 * @param endpoint - External RAGFlow server base URL.
 * @param key - RAGFlow API credential key.
 * @param signal - Abort signal cancelling the RPC.
 * @returns `true` once the credential is persisted.
 */
@Remote async setRagflowCredential(endpoint: string, key: string, signal: AbortSignal): Promise<boolean>

/**
 * Provision a private dataset for the explicitly requested registered workspace.
 * @param workspaceId - Registered workspace identifier.
 * @param signal - Abort signal cancelling the RPC.
 * @returns Identifier of the created private dataset.
 */
@Remote({ resources: { workspace: WorkspaceId } }) async createPrivateDataset(workspaceId: string, signal: AbortSignal): Promise<string>

/**
 * Inspect local RAGFlow runtime availability (remote-only mode returns unavailable).
 * @param signal - Abort signal cancelling the RPC.
 * @returns Local RAGFlow runtime status descriptor.
 */
@Remote async ragflowRuntimeStatus(signal: AbortSignal): Promise<RagflowRuntimeStatus>

/**
 * Legacy local RAGFlow runtime start hook (remote-only mode returns unavailable).
 * @param signal - Abort signal cancelling the RPC.
 * @returns Resulting local RAGFlow runtime status descriptor.
 */
@Remote async ragflowRuntimeStart(signal: AbortSignal): Promise<RagflowRuntimeStatus>

/**
 * Legacy local RAGFlow runtime stop hook (remote-only mode returns unavailable).
 * @param signal - Abort signal cancelling the RPC.
 * @returns Resulting local RAGFlow runtime status descriptor.
 */
@Remote async ragflowRuntimeStop(signal: AbortSignal): Promise<RagflowRuntimeStatus>

/**
 * Probe loopback Ollama and LM Studio endpoints for ready local embedding models.
 * @param signal - Abort signal cancelling the discovery probe.
 * @returns Probe outcomes for each inspected local embedding endpoint.
 */
@Remote async discoverLocalEmbeddings(signal: AbortSignal): Promise<readonly LocalEmbeddingProbeOutcome[]>

/**
 * Test connectivity and vector dimensions for a local loopback or remote HTTPS embedding endpoint.
 * @param request - Target embedding endpoint, model, provider, and optional API key.
 * @param signal - Abort signal cancelling the probe.
 * @returns Connectivity result, latency, and detected embedding dimension or error.
 */
@Remote async testEmbeddingConnection(request: EmbeddingProbeRequest, signal: AbortSignal): Promise<EmbeddingProbeResult>

/**
 * Read the effective source (`custom`, `bundled`, or `none`) and availability of local PDF OCR.
 * @param signal - Abort signal cancelling the RPC.
 * @returns Effective local PDF OCR source and bundled availability flag.
 */
@Remote localPdfOcrStatus(signal: AbortSignal): Promise<KnowledgeLocalPdfOcrStatus>

/**
 * Inspect candidate local OCR runtime and PP-OCRv5 model directories in a disposable subprocess.
 * @param runtimeDirectory - Candidate OCR runtime directory path (empty to fall back to bundled).
 * @param modelDirectory - Candidate PP-OCRv5 model directory path (empty to fall back to bundled).
 * @param signal - Abort signal cancelling the inspection subprocess.
 * @returns OCR runtime and model verification result.
 */
@Remote async inspectLocalPdfOcr( runtimeDirectory: string, modelDirectory: string, signal: AbortSignal, ): Promise<KnowledgeOcrInspectionResult>

/**
 * Read index status for a registered workspace, including those without open Sessions.
 * @param workspaceId - Registered workspace identifier.
 * @param signal - Abort signal cancelling the RPC.
 * @returns Current workspace knowledge base index status.
 */
@Remote({ resources: { workspace: WorkspaceId } }) async workspaceStatus(workspaceId: string, signal: AbortSignal): Promise<KnowledgeStatus>

/**
 * Revoke the owner-selected original and its retained revisions after checking the observed version.
 * @param workspaceId - Registered workspace identifier.
 * @param path - Relative document path inside the workspace store.
 * @param expectedSha256 - Expected lowercase SHA-256 hex digest of the active original.
 * @param expectedRevisionId - Expected active revision identifier.
 * @param signal - Abort signal cancelling the RPC.
 */
@Remote({ resources: { workspace: WorkspaceId } }) async removeWorkspaceOriginal( workspaceId: string, path: string, expectedSha256: string, expectedRevisionId: string, signal: AbortSignal, ): Promise<void>

/**
 * Follow committed index updates for a registered workspace.
 * @param workspaceId - Registered workspace identifier.
 * @param signal - Abort signal ending the stream.
 * @returns Async stream of committed workspace knowledge status snapshots.
 */
@Remote({ mode: 'stream', resources: { workspace: WorkspaceId } }) async * watchWorkspaceStatus(workspaceId: string, signal: AbortSignal): AsyncIterable<KnowledgeStatus>

/**
 * Incrementally synchronize the registered workspace or selected relative paths within it.
 * @param workspaceId - Registered workspace identifier.
 * @param paths - Optional workspace-relative paths to sync selectively.
 * @param signal - Abort signal cancelling the synchronization.
 * @returns Synchronization summary statistics.
 */
@Remote({ resources: { workspace: WorkspaceId } }) async syncWorkspace(workspaceId: string, paths: readonly string[] | undefined, signal: AbortSignal): Promise<KnowledgeSyncSummary>

/**
 * Return a page of file diagnostics for the registered workspace's existing index.
 * @param workspaceId - Registered workspace identifier.
 * @param offset - Zero-based starting record offset.
 * @param limit - Maximum number of file entries to return.
 * @param signal - Abort signal cancelling the RPC.
 * @returns Paginated file index diagnostic entries.
 */
@Remote({ resources: { workspace: WorkspaceId } }) async workspaceFiles(workspaceId: string, offset: number, limit: number, signal: AbortSignal): Promise<KnowledgeFilePage>

/**
 * Search the registered workspace index with optional path/format filters.
 * @param workspaceId - Registered workspace identifier.
 * @param query - Non-empty search query (1–256 characters).
 * @param filter - Optional path prefix, library ID, or format filters.
 * @param signal - Abort signal cancelling the search.
 * @returns Verified search response with matching passages.
 */
@Remote({ resources: { workspace: WorkspaceId } }) async searchWorkspaceIndex( workspaceId: string, query: string, filter: KnowledgeSearchFilter | undefined, signal: AbortSignal, ): Promise<KnowledgeSearchResponse>

/**
 * Read the workspace knowledge base index status for a live root Session, or `null` when unbound.
 * @param sessionId - Target root session identifier.
 * @param signal - Abort signal cancelling the RPC.
 * @returns Current session knowledge base status, or `null` if no store is bound.
 */
@Remote async status(sessionId: string, signal: AbortSignal): Promise<KnowledgeStatus | null>

/**
 * Follow committed index changes for the owner-selected root Session's current workspace.
 * @param sessionId - Target root session identifier.
 * @param signal - Abort signal ending the stream.
 * @returns Async stream of committed status snapshots (or `null` when unbound).
 */
@Remote({ mode: 'stream' }) async * watchStatus(sessionId: string, signal: AbortSignal): AsyncIterable<KnowledgeStatus | null>

/**
 * Search and verify retrieval against the selected root Session's committed index.
 * @param sessionId - Target root session identifier.
 * @param query - Non-empty search query (1–256 characters).
 * @param filter - Optional path prefix, library ID, or format filters.
 * @param signal - Abort signal cancelling the search.
 * @returns Verified search response with matching passages.
 */
@Remote async searchIndex( sessionId: string, query: string, filter: KnowledgeSearchFilter | undefined, signal: AbortSignal, ): Promise<KnowledgeSearchResponse>

/**
 * Run an incremental synchronization on the workspace or global store associated with a root Session.
 * @param sessionId - Target root session identifier.
 * @param signal - Abort signal cancelling the synchronization.
 * @returns Synchronization summary statistics.
 */
@Remote async sync(sessionId: string, signal: AbortSignal): Promise<KnowledgeSyncSummary>

/**
 * Import one local file from a Host sibling plugin directly into the Session's knowledge store.
 * @param sessionId - Target root session identifier.
 * @param filePath - Local filesystem path to stream from disk.
 * @param name - Display filename persisted in the knowledge store.
 * @param signal - Abort signal cancelling the import.
 * @returns Typed import outcome with imported file metadata or structured error.
 */
importLocalFileForSession( sessionId: string, filePath: string, name: string, signal: AbortSignal, ): Promise<KnowledgeUploadResult>

/**
 * Read a bounded knowledge-base passage for a Host sibling plugin (direct path lookup with search fallback).
 * @param sessionId - Target root session identifier.
 * @param request - Direct path or search query request parameters.
 * @param signal - Optional abort signal cancelling the read.
 * @returns Bounded passage text and citation metadata, or not-found reason.
 */
async readSourceForSession( sessionId: string, request: SessionSourcePassageRequest, signal?: AbortSignal, ): Promise<SessionSourcePassageResult>

/**
 * List all standalone RAGLite libraries, automatically adopting any legacy workspace directories.
 * @param signal - Abort signal cancelling the RPC.
 * @returns Summary descriptors for all standalone libraries.
 */
@Remote async listLibraries(signal: AbortSignal): Promise<readonly KnowledgeLibrarySummary[]>

/**
 * Create a new standalone named RAGLite library.
 * @param name - Human-readable library display name.
 * @param signal - Abort signal cancelling the RPC.
 * @returns Summary descriptor of the newly created library.
 */
@Remote async createLibrary(name: string, signal: AbortSignal): Promise<KnowledgeLibrarySummary>

/**
 * Rename an existing standalone RAGLite library.
 * @param libraryId - Standalone library identifier.
 * @param name - New display name for the library.
 * @param signal - Abort signal cancelling the RPC.
 * @returns Updated library summary descriptor.
 */
@Remote async renameLibrary(libraryId: string, name: string, signal: AbortSignal): Promise<KnowledgeLibrarySummary>

/**
 * Delete an independent RAGLite library and revoke all workspace bindings and files owned by it.
 * @param libraryId - Standalone library identifier to remove.
 * @param signal - Abort signal cancelling the RPC.
 */
@Remote async deleteLibrary(libraryId: string, signal: AbortSignal): Promise<void>

/**
 * Read the libraries mounted on a registered workspace together with the global library catalog.
 * @param workspaceId - Registered workspace identifier.
 * @param signal - Abort signal cancelling the RPC.
 * @returns Workspace library attachment state and default upload target.
 */
@Remote({ resources: { workspace: WorkspaceId } }) async workspaceLibraries(workspaceId: string, signal: AbortSignal): Promise<WorkspaceLibraryBinding>

/**
 * Replace the mounted library list and default upload target for a registered workspace.
 * @param workspaceId - Registered workspace identifier.
 * @param attachedLibraryIds - Ordered list of library IDs to attach to the workspace.
 * @param defaultLibraryId - Default upload target library ID, or `null` to clear.
 * @param signal - Abort signal cancelling the RPC.
 * @returns Persisted workspace library binding state.
 */
@Remote({ resources: { workspace: WorkspaceId } }) async setWorkspaceLibraries( workspaceId: string, attachedLibraryIds: readonly string[], defaultLibraryId: string | null, signal: AbortSignal, ): Promise<WorkspaceLibraryBinding>

/**
 * Read index statistics for a specific standalone RAGLite library.
 * @param libraryId - Standalone library identifier.
 * @param signal - Abort signal cancelling the RPC.
 * @returns Current library index status snapshot.
 */
@Remote async libraryStatus(libraryId: string, signal: AbortSignal): Promise<KnowledgeStatus>

/**
 * Read paginated indexed file metadata for a specific standalone RAGLite library.
 * @param libraryId - Standalone library identifier.
 * @param offset - Zero-based starting record offset.
 * @param limit - Maximum number of file entries to return.
 * @param signal - Abort signal cancelling the RPC.
 * @returns Paginated file index diagnostic entries.
 */
@Remote async libraryFiles(libraryId: string, offset: number, limit: number, signal: AbortSignal): Promise<KnowledgeFilePage>

/**
 * Synchronize a specific standalone RAGLite library (optionally within an attached consented workspace).
 * @param libraryId - Standalone library identifier.
 * @param workspaceId - Optional attached workspace ID granting consent scope.
 * @param signal - Abort signal cancelling the synchronization.
 * @returns Synchronization summary statistics.
 */
@Remote async syncLibrary(libraryId: string, workspaceId: string | undefined, signal: AbortSignal): Promise<KnowledgeSyncSummary>

/**
 * Search a specific standalone RAGLite library with optional path/format filters.
 * @param libraryId - Standalone library identifier.
 * @param query - Non-empty search query (1–256 characters).
 * @param filter - Optional path prefix, library ID, or format filters.
 * @param workspaceId - Optional attached workspace ID granting consent scope.
 * @param signal - Abort signal cancelling the search.
 * @returns Verified search response with matching passages.
 */
@Remote async searchLibrary( libraryId: string, query: string, filter: KnowledgeSearchFilter | undefined, workspaceId: string | undefined, signal: AbortSignal, ): Promise<KnowledgeSearchResponse>

/**
 * Revoke an original stored inside a specific standalone RAGLite library.
 * @param libraryId - Standalone library identifier.
 * @param path - Relative document path inside the library store.
 * @param expectedSha256 - Expected lowercase SHA-256 hex digest of the active original.
 * @param expectedRevisionId - Expected active revision identifier.
 * @param signal - Abort signal cancelling the RPC.
 */
@Remote async removeLibraryOriginal( libraryId: string, path: string, expectedSha256: string, expectedRevisionId: string, signal: AbortSignal, ): Promise<void>

/**
 * Return canonical local folders linked to a standalone RAGLite library.
 * @param libraryId - Standalone library identifier.
 * @param signal - Abort signal cancelling the RPC.
 * @returns Canonical linked local folder paths.
 */
@Remote async listLinkedFolders(libraryId: string, signal: AbortSignal): Promise<readonly string[]>

/**
 * Link an arbitrary local folder to a standalone library and perform initial delta indexing.
 * @param libraryId - Standalone library identifier.
 * @param folderPath - Local directory path to link and index.
 * @param signal - Abort signal cancelling the RPC.
 * @returns Updated list of canonical linked folder paths.
 */
@Remote async linkLibraryFolder(libraryId: string, folderPath: string, signal: AbortSignal): Promise<readonly string[]>

/**
 * Unlink a local folder from a standalone library and purge its indexed documents.
 * @param libraryId - Standalone library identifier.
 * @param folderPath - Local directory path to unlink.
 * @param signal - Abort signal cancelling the RPC.
 * @returns Updated list of canonical linked folder paths.
 */
@Remote async unlinkLibraryFolder(libraryId: string, folderPath: string, signal: AbortSignal): Promise<readonly string[]>

/**
 * Read a verified citation excerpt with exact quote highlight offsets and live SHA-256 staleness state.
 * @param request - Citation lookup target, path, revision, and quote excerpt parameters.
 * @param signal - Abort signal cancelling the preview read.
 * @returns Verified citation preview with highlight span and staleness status.
 */
@Remote async readCitationPreview(request: CitationPreviewRequest, signal: AbortSignal): Promise<CitationPreviewResult>
```

Types: [WorkspaceId](workspace.md)

Source: [`packages/avenlo/knowledge/src/remote.ts`](../../packages/avenlo/knowledge/src/remote.ts)

<a id="ctxavenlomemoryconsolidate--memoryconsolidateservice"></a>

### `ctx.avenloMemoryConsolidate` — `MemoryConsolidateService`

面向搭子生活调度器暴露的睡前做梦记忆巩固服务。

```ts cordis-catalog
/**
 * 检查当前是否存在未巩固线索。
 * @param sessionId - 可选目标会话标识。
 * @returns 存在未巩固线索时返回 true。
 */
hasUnconsolidatedCues(sessionId?: string): boolean

/**
 * 零模型调用检查当前记忆库是否存在可由 Auto-Dream 自动暂存合并草稿的重复聚类。
 * 即使对话期间未产生被动线索（例如全部通过工具显式保存），仍可按需触发睡前整理。
 * @param sessionId - 可选目标会话标识。
 * @returns 存在待整理重复聚类且尚未积满 `dream-hygiene` 草稿时返回 true。
 */
needsHygieneConsolidation?(sessionId?: string): boolean

/**
 * 在睡前日记完成后按每日最多一次的门控顺带巩固记忆线索。
 * @param sessionId - 绑定的存活根会话标识。
 * @param dayOrSignal - 可选本地日历日 YYYY-MM-DD 或取消信号。
 * @param signal - 可选取消信号。
 * @returns 巩固结果或静默跳过原因。
 */
consolidateDream( sessionId: string, dayOrSignal?: string | AbortSignal, signal?: AbortSignal, ): Promise<MemoryConsolidateResult>

/**
 * 0-Token 记录桌宠自由聊等轻量交互中的用户情境线索，并同步刷新桌宠摘要。
 * @param payload - 桌宠身份、用户输入与可选会话上下文。
 * @returns 新增的线索副本；被安全规则拦截、去重或未命中分类时返回 undefined。
 */
recordEphemeralCue?(payload: { readonly petId: string readonly userText: string readonly replyText?: string readonly sessionId?: string readonly at?: number }): Promise<MemoryCue | undefined>

/**
 * 列出当前存在未巩固线索的桌宠虚拟会话标识（`avenlo-pet:<petId>`）。
 * @returns 待巩固桌宠虚拟会话标识列表。
 */
listPendingPetSessionIds?(): string[]
```

Source: [`packages/avenlo/memory/src/types.ts`](../../packages/avenlo/memory/src/types.ts)

<a id="ctxavenlomemorydigest--memorydigestservice"></a>

### `ctx.avenloMemoryDigest` — `MemoryDigestService`

面向桌宠暴露的只读脱敏记忆摘要服务。

```ts cordis-catalog
/**
 * 读取近 7 日全局非敏感习惯、待续探索主题与约定（最多 3 条）；传入 `options` 时按实时参数过滤并切片。
 * @param now - 可选计算时刻（Unix 毫秒），用于判定滑窗与过期边界；默认当前系统时间。
 * @param options - 可选条数（1–12）与窗口天数（1–30）覆盖配置。
 * @returns 脱敏短摘列表。
 */
getPetDigest(now?: number, options?: MemoryPetDigestOptions): readonly MemoryPetDigestItem[]

/**
 * 订阅记忆变更或失效后的实时摘要刷新。
 * @param listener - 摘要变化回调。
 * @returns 幂等退订函数。
 */
subscribe(listener: (items: readonly MemoryPetDigestItem[]) => void): () => void

/**
 * 按真实 BM25+PPR+优先级召回全局非虚构主人记忆（先同步只读磁盘水位线，严格排除工作区/会话与 `ai_background`）。
 * @param query - 检索查询文本。
 * @param limit - 可选最大返回条目数上限。
 * @param options - 可选排除过滤项（按记忆 ID 列表排除，或排除 QQ 桥接来源记忆）。
 * @returns 命中的全局主人记忆精简只读条目列表。
 */
recallOwnerGlobal?( query: string, limit?: number, options?: { readonly excludeIds?: readonly string[]; readonly excludeQqBridged?: boolean }, ): readonly { readonly id: string; readonly category: string; readonly text: string }[]
```

Source: [`packages/avenlo/memory/src/types.ts`](../../packages/avenlo/memory/src/types.ts)

<a id="ctxavenlomemoryui--memoryuiremote"></a>

### `ctx.avenloMemoryUi` — `MemoryUiRemote`

用户记忆簿；所有查看/更正/忘记均复用原 Host 真源。

```ts cordis-catalog
/**
 * 订阅本地 Owner 已提交记忆修订序号（不暴露记录内容）。
 * @param signal - 取消订阅的中止信号。
 * @returns 随每次已提交变更递增的修订序号异步流。
 */
@Remote({ mode: 'stream' }) watchChanges(signal: AbortSignal): AsyncIterable<number>

/**
 * 全局人类管理只读分页视图。
 * @param filter - 范围与状态筛选条件。
 * @param pendingPage - 待审草稿页码。
 * @param approvedPage - 已确认记忆页码。
 * @param historyPage - 历史归档页码。
 * @param evolutionPage - 演化记录页码。
 * @param signal - 取消调用的中止信号。
 * @returns 分页后的记忆簿总览数据。
 */
@Remote ownerOverview( filter: MemoryOwnerFilter, pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number, signal: AbortSignal, ): Promise<MemoryOverview>

/**
 * 全局人类管理只读搜索视图。
 * @param filter - 范围与状态筛选条件。
 * @param pendingPage - 待审草稿页码。
 * @param approvedPage - 已确认记忆页码。
 * @param historyPage - 历史归档页码。
 * @param evolutionPage - 演化记录页码。
 * @param query - 关键词及分类筛选查询。
 * @param signal - 取消调用的中止信号。
 * @returns 匹配查询条件并分页后的记忆簿总览。
 */
@Remote ownerSearch( filter: MemoryOwnerFilter, pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number, query: MemoryOwnerQuery, signal: AbortSignal, ): Promise<MemoryOverview>

/**
 * 只读核对长期账本 `memories.json` 完整性。
 * @param signal - 取消核对的中止信号。
 * @returns 长期账本完整性核对报告。
 */
@Remote async verifyLedger(signal: AbortSignal): Promise<MemoryLedgerReport>

/**
 * 全局用户更新已有事实的置顶/重要度。
 * @param id - 目标记忆 ID。
 * @param update - 置顶或重要度增量更新。
 * @param expected - 并发校验期望的当前偏好（无偏好传 `null`）。
 * @param signal - 取消调用的中止信号。
 * @returns 持久化后的最新记忆偏好。
 */
@Remote setOwnerPreference( id: MemoryId, update: MemoryPreferenceUpdate, expected: MemoryPreference | null, signal: AbortSignal, ): Promise<MemoryPreference>

/**
 * 会话用户更新当前可见事实的置顶/重要度。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param id - 目标记忆 ID。
 * @param update - 置顶或重要度增量更新。
 * @param expected - 并发校验期望的当前偏好（无偏好传 `null`）。
 * @param signal - 取消调用的中止信号。
 * @returns 持久化后的最新记忆偏好。
 */
@Remote setSessionPreference( agent: Agent, id: MemoryId, update: MemoryPreferenceUpdate, expected: MemoryPreference | null, signal: AbortSignal, ): Promise<MemoryPreference>

/**
 * 保存 Host 一次性精确变更预览（不写入真源）。
 * @param command - Owner 待执行的记忆管理命令。
 * @param signal - 取消调用的中止信号。
 * @returns 登记在 Host 的一次性预览计划。
 */
@Remote prepareOwner(command: MemoryOwnerCommand, signal: AbortSignal): Promise<MemoryOwnerPlan>

/**
 * 消费并原子提交 Host 登记的一次性预览计划。
 * @param planId - 由 `prepareOwner` 返回的预览计划 ID。
 * @param signal - 取消调用的中止信号。
 * @returns 计划提交后的记忆写入或变更结果。
 */
@Remote async commitOwner(planId: string, signal: AbortSignal): Promise<MemoryOwnerResult>

/**
 * 丢弃预览计划，不写入真源。
 * @param planId - 待取消的预览计划 ID。
 * @param signal - 取消调用的中止信号。
 */
@Remote cancelOwner(planId: string, signal: AbortSignal): Promise<void>

/**
 * 当前会话记忆簿只读分页查看。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param pendingPage - 待审草稿页码。
 * @param approvedPage - 已确认记忆页码。
 * @param historyPage - 历史归档页码。
 * @param evolutionPage - 演化记录页码。
 * @param signal - 取消调用的中止信号。
 * @returns 当前会话可见的分页记忆簿总览。
 */
@Remote overview( agent: Agent, pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number, signal: AbortSignal, ): Promise<MemoryOverview>

/**
 * 当前会话记忆簿按范围/分类/关键词搜索并分页查看。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param filter - 范围与状态筛选条件。
 * @param pendingPage - 待审草稿页码。
 * @param approvedPage - 已确认记忆页码。
 * @param historyPage - 历史归档页码。
 * @param evolutionPage - 演化记录页码。
 * @param query - 关键词及分类筛选查询。
 * @param signal - 取消调用的中止信号。
 * @returns 匹配查询条件的当前会话记忆簿总览。
 */
@Remote sessionSearch( agent: Agent, filter: MemoryOwnerFilter, pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number, query: MemoryOwnerQuery, signal: AbortSignal, ): Promise<MemoryOverview>

/**
 * 打开官方草稿审阅问答卡，不触发模型请求。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param ids - 待审阅的草稿记忆 ID 列表。
 * @param signal - 取消调用的中止信号。
 * @returns 用户对草稿的批准与拒绝结果。
 */
@Remote review(agent: Agent, ids: MemoryId[], signal: AbortSignal): Promise<MemoryDecision>

/**
 * 在后台请求一次非持久化记忆整理建议文本。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param signal - 取消调用的中止信号。
 * @returns 后台模型生成的整理建议纯文本。
 */
@Remote async requestReview(agent: Agent, signal: AbortSignal): Promise<{ text: string }>

/**
 * 用户手动保存长期记忆（敏感内容或跨范围提升全局先弹窗确认）。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param text - 待保存的记忆陈述文本。
 * @param category - 记忆分类（用户事实或共同经历）。
 * @param scope - 目标作用域类型；省略时按内容自动推断。
 * @param expiresAt - 可选 ISO 过期时间字符串。
 * @param signal - 取消调用的中止信号。
 * @returns 记忆写入结果，或用户取消确认时的 `{ cancelled: true }`。
 */
@Remote remember( agent: Agent, text: string, category: MemoryCategory, scope: MemoryScope['kind'] | undefined, expiresAt: string | undefined, signal: AbortSignal, ): Promise<MemoryWriteResult | { cancelled: true }>

/**
 * 用户更正可见条目并保留演化历史（默认沿用状态变迁 `change` 兼容旧调用方）。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param id - 待更正的现有记忆 ID。
 * @param text - 更正后的记忆正文。
 * @param expiresAt - 可选 ISO 过期时间字符串。
 * @param signal - 取消调用的中止信号。
 * @returns 记忆更正结果，或用户取消敏感确认时的 `{ cancelled: true }`。
 */
@Remote correct( agent: Agent, id: MemoryId, text: string, expiresAt: string | undefined, signal: AbortSignal, ): Promise<MemoryWriteResult | { cancelled: true }>

/**
 * 用户显式指定演化意图（`change` 状态变迁 vs `correct` 纠错失效并清理错误情景线）更正可见条目。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param id - 待更正的现有记忆 ID。
 * @param text - 更正后的记忆正文。
 * @param expiresAt - 可选 ISO 过期时间字符串。
 * @param evolutionIntent - 演化意图：`change` 或 `correct`。
 * @param signal - 取消调用的中止信号。
 * @returns 记忆更正结果，或用户取消敏感确认时的 `{ cancelled: true }`。
 */
@Remote correctWithIntent( agent: Agent, id: MemoryId, text: string, expiresAt: string | undefined, evolutionIntent: 'change' | 'correct', signal: AbortSignal, ): Promise<MemoryWriteResult | { cancelled: true }>

/**
 * 变更记忆作用域（扩为 global 或跨会话收敛至 session 先确认）。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param id - 待调整作用域的记忆 ID。
 * @param kind - 目标作用域类型。
 * @param signal - 取消调用的中止信号。
 * @returns 作用域变更结果，或用户取消确认时的 `{ cancelled: true }`。
 */
@Remote changeScope( agent: Agent, id: MemoryId, kind: MemoryScope['kind'], signal: AbortSignal, ): Promise<MemoryWriteResult | { cancelled: true }>

/**
 * 忘记当前会话可见的 1–20 条记忆及派生依赖。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param ids - 需忘记的去重记忆 ID 列表（1–20 条）。
 * @param signal - 取消调用的中止信号。
 * @returns 已执行忘记处理的记忆 ID 列表。
 */
@Remote async forget(agent: Agent, ids: MemoryId[], signal: AbortSignal): Promise<{ forgotten: MemoryId[] }>

/**
 * 撤销指定演化生成恢复版本。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param id - 待撤销的演化条目或版本标识。
 * @param signal - 取消调用的中止信号。
 * @returns 撤销后恢复的记忆记录列表。
 */
@Remote undo(agent: Agent, id: string, signal: AbortSignal): Promise<MemoryRecord[]>

/**
 * 一键撤销单次工具或会话记忆写入。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param id - 待回退的记忆 ID。
 * @param signal - 取消调用的中止信号。
 * @returns 写入回退结果详情。
 */
@Remote async revertWrite(agent: Agent, id: MemoryId, signal: AbortSignal): Promise<MemoryRevertResult>

/**
 * 切换谨慎模式开关。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param enabled - 目标谨慎模式开关状态。
 * @param signal - 取消调用的中止信号。
 * @returns 持久化后的实际开关状态。
 */
@Remote async setCautious(agent: Agent, enabled: boolean, signal: AbortSignal): Promise<{ enabled: boolean }>

/**
 * 当前会话删除单条可见近期要点。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param id - 待删除的近期要点 ID。
 * @param signal - 取消调用的中止信号。
 * @returns 是否成功删除。
 */
@Remote async removeRecent(agent: Agent, id: string, signal: AbortSignal): Promise<{ removed: boolean }>

/**
 * 当前会话撤回单条近期要点的跨会话共享。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param id - 待撤回共享的近期要点 ID。
 * @param signal - 取消调用的中止信号。
 * @returns 更新后的要点 ID 与 `session` 共享状态。
 */
@Remote async unshareRecent(agent: Agent, id: string, signal: AbortSignal): Promise<{ id: string; sharing: 'session' }>

/**
 * 全局管理页删除单条近期要点。
 * @param id - 待删除的近期要点 ID。
 * @param signal - 取消调用的中止信号。
 * @returns 是否成功删除。
 */
@Remote async removeOwnerRecent(id: string, signal: AbortSignal): Promise<{ removed: boolean }>

/**
 * 全局管理页撤回单条近期要点的跨会话共享。
 * @param id - 待撤回共享的近期要点 ID。
 * @param signal - 取消调用的中止信号。
 * @returns 更新后的要点 ID 与 `session` 共享状态。
 */
@Remote async unshareOwnerRecent(id: string, signal: AbortSignal): Promise<{ id: string; sharing: 'session' }>

/**
 * 读取未巩固海马体线索计数、轻提示标记与最近做梦日期。
 * @param sessionId - 可选目标会话 ID；省略时查询全局待巩固状态。
 * @param signal - 可选取消调用的中止信号。
 * @returns 未巩固线索数量、是否提示整理与最近做梦日期。
 */
@Remote getCueStatus(sessionId?: string, signal?: AbortSignal): Promise<{ count: number; shouldPrompt: boolean; lastDreamDay?: string }>

/**
 * 在指定主会话（及待巩固桌宠会话）触发海马体记忆巩固提取。
 * @param sessionId - 触发巩固的主会话或桌宠会话 ID。
 * @param trigger - 巩固触发类型（`manual` 或 `compaction`）。
 * @param signal - 可选取消调用的中止信号。
 * @returns 已提交记忆、待审草稿与可选跳过原因。
 */
@Remote async consolidateNow(sessionId: string, trigger?: 'manual' | 'compaction', signal?: AbortSignal): Promise<{ committed: { id: string; text: string; sourceRefs: string[] }[] drafts: { id: string; text: string; reason: string }[] skippedReason?: string }>

/**
 * 忽略未巩固线索整理轻提示直到产生新线索。
 * @param sessionId - 可选目标会话 ID。
 * @param signal - 可选取消调用的中止信号。
 */
@Remote async dismissCuePrompt(sessionId?: string, signal?: AbortSignal): Promise<void>

/**
 * 读取供桌宠与界面消费的近 7 日全局脱敏非敏感摘要。
 * @param _sessionId - 保留兼容参数的会话 ID（当前忽略）。
 * @param signal - 可选取消调用的中止信号。
 * @returns 全局脱敏非敏感摘要项列表。
 */
@Remote getPetDigest(_sessionId?: string, signal?: AbortSignal): Promise<readonly MemoryPetDigestItem[]>

/**
 * 会话侧一等原子挪窝/重新归类/升格全局。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param id - 待迁移或更新的记忆 ID。
 * @param update - 领域、类别、主题、掌握度、作用域或正文增量字段。
 * @param signal - 取消调用的中止信号。
 * @returns 更新后的记忆记录。
 */
@Remote moveOrPromote( agent: Agent, id: MemoryId, update: { readonly domain?: MemoryDomain readonly kind?: MemoryKind readonly topic?: string readonly mastery?: MemoryMastery readonly scopeKind?: MemoryScope['kind'] readonly text?: string }, signal: AbortSignal, ): Promise<MemoryRecord>

/**
 * Owner 全局视图原子挪窝/重新归类/升格全局。
 * @param id - 待迁移或更新的记忆 ID。
 * @param update - 领域、类别、主题、掌握度、作用域或正文增量字段。
 * @param signal - 取消调用的中止信号。
 * @returns 更新后的记忆记录。
 */
@Remote moveOrPromoteOwner( id: MemoryId, update: { readonly domain?: MemoryDomain readonly kind?: MemoryKind readonly topic?: string readonly mastery?: MemoryMastery readonly scope?: MemoryScope readonly text?: string }, signal: AbortSignal, ): Promise<MemoryRecord>

/**
 * 会话侧推进学习域 FSRS-6 复测打分。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param id - 学习记忆 ID。
 * @param rating - FSRS-6 复习评分（1–4）。
 * @param signal - 取消调用的中止信号。
 * @returns 更新后的记忆记录及是否晋升为已掌握。
 */
@Remote recordStudyReview( agent: Agent, id: MemoryId, rating: 1 | 2 | 3 | 4, signal: AbortSignal, ): Promise<{ readonly record: MemoryRecord; readonly promotedToMastered: boolean }>

/**
 * Owner 全局视图推进学习域 FSRS-6 复测打分。
 * @param id - 学习记忆 ID。
 * @param rating - FSRS-6 复习评分（1–4）。
 * @param signal - 取消调用的中止信号。
 * @returns 更新后的记忆记录及是否晋升为已掌握。
 */
@Remote recordOwnerStudyReview(id: MemoryId, rating: 1 | 2 | 3 | 4, signal: AbortSignal): Promise< { readonly record: MemoryRecord; readonly promotedToMastered: boolean } >

/**
 * 列出当前视图到期的 FSRS-6 学习复测队列。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param limit - 返回条数上限；省略时默认 10。
 * @param signal - 取消调用的中止信号。
 * @returns 按紧迫度排序的待复习记录列表。
 */
@Remote listDueStudyReviews(agent: Agent, limit: number | undefined, signal: AbortSignal): Promise< { readonly record: MemoryRecord; readonly urgency: number }[] >

/**
 * Owner 全局视角列出到期的学习复习条目。
 * @param limit - 返回条数上限；省略时默认 10。
 * @param signal - 取消调用的中止信号。
 * @returns 按紧迫度排序的待复习记录列表。
 */
@Remote listOwnerDueStudyReviews(limit: number | undefined, signal: AbortSignal): Promise< { readonly record: MemoryRecord; readonly urgency: number }[] >

/**
 * 按事务/版本 ID 执行前向版本级因果闭包回滚。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param targetTxIdOrRecordId - 目标事务 ID 或记忆记录 ID。
 * @param signal - 取消调用的中止信号。
 * @returns 已恢复记录、受污染 ID 与待重验 ID 集合。
 */
@Remote rollbackCausalClosure(agent: Agent, targetTxIdOrRecordId: string, signal: AbortSignal): Promise< { readonly restored: MemoryRecord[]; readonly contaminatedIds: readonly MemoryId[]; readonly needsReverifyIds: readonly MemoryId[] } >

/**
 * Owner 全局视图执行因果闭包回滚。
 * @param targetTxIdOrRecordId - 目标事务 ID 或记忆记录 ID。
 * @param signal - 取消调用的中止信号。
 * @returns 已恢复记录、受污染 ID 与待重验 ID 集合。
 */
@Remote rollbackOwnerCausalClosure(targetTxIdOrRecordId: string, signal: AbortSignal): Promise< { readonly restored: MemoryRecord[]; readonly contaminatedIds: readonly MemoryId[]; readonly needsReverifyIds: readonly MemoryId[] } >

/**
 * 扫描本地 `files/cards/*.md` 的外部编辑器修改。
 * @param signal - 取消调用的中止信号。
 * @returns 本地卡片外部修改扫描报告。
 */
@Remote scanLocalCardEdits(signal: AbortSignal): Promise<MemoryCardScanReport>

/**
 * 提交用户确认后的本地 Markdown 卡片修改。
 * @param diffs - 用户审阅确认的卡片差异列表。
 * @param signal - 取消调用的中止信号。
 * @returns 更新、删除与跳过条目计数。
 */
@Remote async commitLocalCardEdits( diffs: MemoryCardEditDiff[], signal: AbortSignal, ): Promise<{ readonly updated: number; readonly deleted: number; readonly skipped: number }>

/**
 * 读取当前根会话待确认的子代理建议数量与脱敏预览。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param signal - 取消调用的中止信号。
 * @returns 待处理子代理提案总数与最多 6 条脱敏预览。
 */
@Remote listPendingSubagentProposals( agent: Agent, signal: AbortSignal, ): Promise<{ readonly count: number; readonly previews: readonly { readonly id: string; readonly text: string }[] }>

/**
 * 忽略当前根会话待处理的子代理建议。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param signal - 取消调用的中止信号。
 * @returns 被忽略的子代理建议数量。
 */
@Remote dismissSubagentProposals(agent: Agent, signal: AbortSignal): Promise<{ readonly dismissed: number }>

/**
 * 手动结算当前根会话待处理的子代理提案箱 Outbox。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param signal - 取消调用的中止信号。
 * @returns 结算提交的记忆、草稿及放弃条目数。
 */
@Remote settleSubagentProposals( agent: Agent, signal: AbortSignal, ): Promise<{ readonly committed: MemoryRecord[]; readonly drafts: MemoryDraft[]; readonly abstained: number }>

/**
 * 桥接交互实验台 `avenlo/explain-reaction`（顿悟/困惑）进入学习记忆与 FSRS-6。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param payload - 反应类型与概念主题/标题/细节载荷。
 * @param signal - 取消调用的中止信号。
 * @returns 已更新记忆 ID（若命中或落盘）及是否进入待审草稿。
 */
@Remote async recordExplainReaction( agent: Agent, payload: { readonly kind: 'aha' | 'confused'; readonly topic?: string; readonly title?: string; readonly detail?: string }, signal: AbortSignal, ): Promise<{ readonly updatedRecordId?: MemoryId; readonly queuedCue: boolean }>

/**
 * 手动触发后台向量索引预热。
 * @param signal - 取消调用的中止信号。
 * @returns 预热条数与是否跳过。
 */
@Remote warmVectors(signal: AbortSignal): Promise<{ readonly warmed: number; readonly skipped: boolean }>

/**
 * 会话侧只读记忆健康与抗腐化审计。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param signal - 取消调用的中止信号。
 * @returns 当前会话可见记忆健康报告。
 */
@Remote inspectHealth(agent: Agent, signal: AbortSignal): Promise<MemoryHealthReport>

/**
 * Owner 全局视角只读记忆健康与抗腐化审计。
 * @param signal - 取消调用的中止信号。
 * @returns 全局记忆健康报告。
 */
@Remote inspectOwnerHealth(signal: AbortSignal): Promise<MemoryHealthReport>

/**
 * 会话侧执行 Auto-Dream 2.0 安全维护，幂等暂存可审阅合并草稿。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param signal - 取消调用的中止信号。
 * @returns 维护健康摘要与暂存草稿列表。
 */
@Remote runDreamHygiene(agent: Agent, signal: AbortSignal): Promise<MemoryDreamHygieneResult>

/**
 * Owner 全局视角执行 Auto-Dream 2.0 安全维护。
 * @param signal - 取消调用的中止信号。
 * @returns 维护健康摘要与暂存草稿列表。
 */
@Remote runOwnerDreamHygiene(signal: AbortSignal): Promise<MemoryDreamHygieneResult>

/**
 * 读取当前根会话临时记忆策略。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param signal - 取消调用的中止信号。
 * @returns 当前会话临时记忆策略。
 */
@Remote getSessionPolicy(agent: Agent, signal: AbortSignal): Promise<SessionMemoryPolicy>

/**
 * 切换当前根会话临时记忆滤镜模式。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param lens - 目标临时记忆滤镜模式。
 * @param signal - 取消调用的中止信号。
 * @returns 更新后的会话临时记忆策略。
 */
@Remote setSessionLens(agent: Agent, lens: SessionMemoryLens, signal: AbortSignal): Promise<SessionMemoryPolicy>

/**
 * 在当前会话临时忽略指定记忆条目。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param id - 需临时屏蔽的记忆 ID。
 * @param signal - 取消调用的中止信号。
 * @returns 更新后的会话临时记忆策略。
 */
@Remote muteRecordForSession(agent: Agent, id: MemoryId, signal: AbortSignal): Promise<SessionMemoryPolicy>

/**
 * 恢复当前会话中被临时忽略的记忆条目。
 * @param agent - 当前操作所属的主会话 Agent。
 * @param id - 需解除屏蔽的记忆 ID。
 * @param signal - 取消调用的中止信号。
 * @returns 更新后的会话临时记忆策略。
 */
@Remote unmuteRecordForSession(agent: Agent, id: MemoryId, signal: AbortSignal): Promise<SessionMemoryPolicy>

/**
 * 列出当前工作区或全局的前瞻性触发提醒。
 * @param workspaceId - 可选工作区 ID；省略时返回全局可见触发器。
 * @param signal - 取消调用的中止信号。
 * @returns 前瞻性触发器列表。
 */
@Remote listProspectiveTriggers( workspaceId: string | undefined, signal: AbortSignal, ): Promise<ProspectiveTrigger[]>

/**
 * 新增一条前瞻性触发提醒。
 * @param input - 触发器创建载荷。
 * @param workspaceId - 可选默认工作区 ID（载荷未显式指定时回填）。
 * @param signal - 取消调用的中止信号。
 * @returns 已创建的前瞻性触发器记录。
 */
@Remote addProspectiveTrigger( input: CreateProspectiveTriggerInput, workspaceId: string | undefined, signal: AbortSignal, ): Promise<ProspectiveTrigger>

/**
 * 将指定前瞻性触发提醒标记为已完成。
 * @param id - 目标触发器 ID。
 * @param _workspaceId - 保留兼容参数的工作区 ID（当前忽略）。
 * @param signal - 取消调用的中止信号。
 * @returns 更新后的触发器记录；不存在时返回 `undefined`。
 */
@Remote resolveProspectiveTrigger( id: string, _workspaceId: string | undefined, signal: AbortSignal, ): Promise<ProspectiveTrigger | undefined>

/**
 * 推迟指定前瞻性触发提醒至给定时间。
 * @param id - 目标触发器 ID。
 * @param snoozeUntil - 推迟目标 ISO 时间字符串。
 * @param _workspaceId - 保留兼容参数的工作区 ID（当前忽略）。
 * @param signal - 取消调用的中止信号。
 * @returns 更新后的触发器记录；不存在时返回 `undefined`。
 */
@Remote snoozeProspectiveTrigger( id: string, snoozeUntil: string, _workspaceId: string | undefined, signal: AbortSignal, ): Promise<ProspectiveTrigger | undefined>

/**
 * 删除指定前瞻性触发提醒。
 * @param id - 目标触发器 ID。
 * @param _workspaceId - 保留兼容参数的工作区 ID（当前忽略）。
 * @param signal - 取消调用的中止信号。
 * @returns 删除成功时返回 `true`。
 */
@Remote removeProspectiveTrigger( id: string, _workspaceId: string | undefined, signal: AbortSignal, ): Promise<boolean>

/**
 * 忽略指定的信念波及提醒并持久化忽略状态。
 * @param alertId - 波及提醒 ID。
 * @param targetRecordId - 可选关联目标记忆 ID。
 * @param signal - 取消调用的中止信号。
 * @returns 是否成功记录忽略状态。
 */
@Remote dismissRippleAlert( alertId: string, targetRecordId: MemoryId | undefined, signal: AbortSignal, ): Promise<boolean>

/**
 * 对一对冲突记忆执行 Owner 仲裁处理。
 * @param olderId - 较早记忆 ID。
 * @param newerId - 较新记忆 ID。
 * @param action - 仲裁动作。
 * @param signal - 取消调用的中止信号。
 * @returns 冲突仲裁执行结果。
 */
@Remote resolveConflictPair( olderId: MemoryId, newerId: MemoryId, action: ConflictArbitrationAction, signal: AbortSignal, ): Promise<ResolveConflictResult>
```

Types: [Agent](core.md)

Source: [`packages/avenlo/memory/src/remote.ts`](../../packages/avenlo/memory/src/remote.ts)

<a id="ctxavenloobservationbackend--observationbackend"></a>

### `ctx.avenloObservationBackend` — `ObservationBackend`

Pluggable host capability seam for read-only desktop inspection and optional input execution.

```ts cordis-catalog
/**
 * Enumerate visible top-level windows without mutating focus or input state.
 * @param signal - Cancellation signal bounding the inspection subprocess or native call.
 * @returns Visible window descriptors.
 */
listWindows(signal: AbortSignal): Promise<readonly ObservedWindow[]>

/**
 * Inspect a target window or screen summary and optionally capture a PNG screenshot.
 * @param request - Target filter and optional screenshot flag.
 * @param signal - Cancellation signal bounding the inspection call.
 * @returns Window metadata, UI summary, and optional PNG bytes.
 */
inspectScreen(request: ScreenInspectionRequest, signal: AbortSignal): Promise<ScreenInspectionResult>

/**
 * Sample lightweight foreground process/idle/affinity/DND signals without global hooks or screenshots.
 * @param signal - Cancellation signal bounding the sense probe.
 * @returns Raw foreground sample, or `null` when unsupported on the host platform.
 */
senseForeground?(signal: AbortSignal): Promise<RawForegroundSenseSample | null>

/**
 * Sample a `64x36` luma thumbnail (and optional 720p PNG frame) for Tier-1 consented watch-mode MAD diffing.
 * @param request - Target window/screen and whether to also encode a bounded PNG frame.
 * @param signal - Cancellation signal bounding the thumbnail probe.
 * @returns Luma thumbnail sample, or `null` when unsupported.
 */
sampleWatchThumbnail?( request: { readonly target?: string readonly includeFrame?: boolean /** An authorized Skydive verification sample is bound to one window and never returns an image. */ readonly targetWindowHandle?: StableWindowHandle }, signal: AbortSignal, ): Promise<RawWatchThumbnailSample | null>

/**
 * Probe the active window and focused UI Automation element without reading password values
 * (used for lightweight post-action self-verification).
 * @param request - Optional consented target filter.
 * @param signal - Cancellation signal bounding the probe.
 * @returns Sanitized active window and focused element descriptor, or `null` when unsupported.
 */
probeFocusedElement?( request: { readonly target?: string }, signal: AbortSignal, ): Promise<FocusedElementProbe | null>

/**
 * Millisecond point-level OS element + parent + focus security probe at physical `(x, y)`
 * used to mint `point_verified` fast capabilities during cold-start or full-tree timeout.
 * @param request - Target physical screen coordinate and optional target label.
 * @param signal - Cancellation signal bounding the probe.
 * @returns Sanitized point security probe result, or `null` when unsupported.
 */
probePointElement?( request: PointSecurityProbeRequest, signal: AbortSignal, ): Promise<PointSecurityProbeResult | null>

/**
 * Sample a native `128x128` local grayscale ROI around `(x, y)` for localized post-action visual diffing.
 * @param x - Physical screen X coordinate.
 * @param y - Physical screen Y coordinate.
 * @param radius - Optional ROI half-extent in pixels (defaults to `64`).
 * @param signal - Cancellation signal bounding the capture.
 * @returns Grayscale ROI sample, or `null` when unsupported.
 */
sampleRoiGrayscale?( x: number, y: number, radius?: number, signal?: AbortSignal, ): Promise<RoiGrayscaleSample | null>

/**
 * Release any persistent helper subprocesses or idle timers owned by the backend.
 */
dispose?(): void
```

Source: [`packages/avenlo/observation/src/types.ts`](../../packages/avenlo/observation/src/types.ts)

<a id="ctxavenloobservationextensions--observationextensionregistry"></a>

### `ctx.avenloObservationExtensions` — `ObservationExtensionRegistry`

Disjoint extension registry mounted on Cordis Context (`ctx.avenloObservationExtensions`) by M2a.

```ts cordis-catalog
/**
 * Register a Dual-Layer OCR provider for desktop screenshot text extraction.
 * @param provider - OCR provider implementation.
 * @returns Disposer callback unregistering the provider.
 */
registerOcrProvider(provider: OcrProvider): () => void

/**
 * Register a browser automation lane provider (CDP / Playwright).
 * @param provider - Browser lane provider implementation.
 * @returns Disposer callback unregistering the provider.
 */
registerBrowserLane(provider: BrowserLaneProvider): () => void

/**
 * Register a vision grounding fallback provider for pixel-level UI localization.
 * @param provider - Vision grounder provider implementation.
 * @returns Disposer callback unregistering the provider.
 */
registerVisionGrounder(provider: VisionGrounderProvider): () => void

/**
 * Register an L1 native application connector (DOM / IPC / Office COM / CDP).
 * @param connector - L1 connector implementation.
 * @returns Disposer callback unregistering the connector.
 */
registerL1Connector(connector: L1ConnectorProvider): () => void

/**
 * Register a platform-specific observation backend factory.
 * @param platform - Target Node.js OS platform identifier.
 * @param factory - Backend factory invoked for the specified platform.
 * @returns Disposer callback unregistering the platform adapter.
 */
registerPlatformAdapter(platform: NodeJS.Platform, factory: PlatformBackendFactory): () => void

/**
 * Register an isolated desktop skill store for recipe persistence and replay.
 * @param store - Isolated desktop skill store implementation.
 * @returns Disposer callback unregistering the skill store.
 */
registerSkillStore(store: DesktopSkillStoreLike): () => void
```

Source: [`packages/avenlo/observation/src/types.ts`](../../packages/avenlo/observation/src/types.ts)

<a id="ctxavenloobservationui--observationuiremote"></a>

### `ctx.avenloObservationUi` — `ObservationUiRemote`

Exposes live session consent status, change stream, global observation/control settings, L0 ambient sense toggle, and immediate revocation to the owner's header capsule and settings page.

```ts cordis-catalog
/** Drop session tracking metadata once a root session tears down.
 * @param sessionId - Root session identifier to stop tracking.
 */
forgetSession(sessionId: SessionId): void

/** Wake active `watch(sessionId)` subscribers after runtime-only status transitions.
 * @param sessionId - Root session identifier whose status subscribers should wake.
 */
notifySessionStatus(sessionId: SessionId): void

/**
 * Request a physical takeover listener for the whole task, cleanly superseding any stale/idle
 * takeover slot held by a previous or ended session instead of deadlocking `waitCoDriveReady`.
 * @param sessionId - Root session requesting desktop control.
 */
beginCoDriveSession(sessionId: SessionId): void

/** Synchronously read the active CoDrive takeover lease state for `sessionId` (zero I/O, zero wait).
 * @param sessionId - Root session identifier whose takeover lease state to inspect.
 * @returns Lease readiness state, requirement flag, and listener connectivity.
 */
getActiveTakeoverLease(sessionId: SessionId): { readonly leaseId?: string readonly armed: boolean readonly required: boolean readonly listenersConnected: boolean }

/** Subscribe to CoDrive takeover lease state changes.
 * @param listener - Callback receiving the affected root session identifier.
 * @returns Idempotent unsubscribe callback.
 */
subscribeTakeoverChanges(listener: (sessionId: SessionId) => void): () => void

/**
 * Wait for the desktop to confirm that its input listener is active.
 * @param sessionId - Root session that owns the requested lease.
 * @param signal - Cancels the wait when the pending action is withdrawn.
 * @returns Resolves when the lease is ready or the host requires no desktop bridge.
 */
async waitCoDriveReady(sessionId: SessionId, signal: AbortSignal): Promise<void>

/**
 * Acknowledge installation of the desktop input listener for the current takeover lease.
 * @param input - Root session and takeover identifiers from the desktop bridge.
 * @param signal - Cancellation signal for the owner's acknowledgement.
 * @returns Whether the acknowledgement matches the active, connected lease.
 */
@Remote confirmCoDriveLease(input: { readonly sessionId: string; readonly takeoverId: string }, signal: AbortSignal): { armed: boolean }

/**
 * Publish a CoDrive overlay phase transition (`background` / `spotlight` / `paused`) to Ghost Spotlight & Pet HUD subscribers.
 * @param event - Sanitized CoDrive state frame.
 */
publishCoDriveState(event: CoDriveEvent): void

/** Release any active or paused CoDrive overlay / `Esc` watch bound to `sessionId` when its turn exits or closes.
 * @param sessionId - Root session identifier whose CoDrive session is ending.
 */
endCoDriveSession(sessionId: SessionId): void

/** Read the current `observe` and `control` privacy status for a Session.
 * @param sessionId - Target root session identifier.
 * @param signal - Request cancellation signal.
 * @returns Current {@link ObservationUiStatus} snapshot.
 */
@Remote status(sessionId: string, signal: AbortSignal): ObservationUiStatus

/** Stream real-time `observe` and `control` privacy status updates for a Session.
 * @param sessionId - Target root session identifier.
 * @param signal - Stream cancellation signal.
 * @returns Async iterable of distinct {@link ObservationUiStatus} snapshots.
 */
@Remote({ mode: 'stream' }) watch(sessionId: string, signal: AbortSignal): AsyncIterable<ObservationUiStatus>

/**
 * Read the global computer observation/control settings and active session permission counts.
 * @param signal - Request cancellation signal.
 * @returns Current {@link ObservationSettingsView}.
 */
@Remote getSettings(signal: AbortSignal): Promise<ObservationSettingsView>

/**
 * Stream real-time global computer observation/control settings and active session counts.
 * Emits the current view immediately, then pushes distinct changes whenever settings, ambient pulse,
 * or any root session's permissions change.
 * @param signal - Stream cancellation signal.
 * @returns Async iterable of {@link ObservationSettingsView} frames.
 */
@Remote({ mode: 'stream' }) watchSettings(signal: AbortSignal): AsyncIterable<ObservationSettingsView>

/**
 * Hot-toggle global Tier-2 desktop mouse/keyboard control (`avenlo_observe_act`) without restarting
 * and persist the choice to `$DSH_HOME/avenlo/observation/settings.json`.
 * Turning `enabled` off (`false`) synchronously and immediately revokes all active Tier-2 `control` grants
 * across every session before awaiting disk persistence.
 * @param enabled - Desired global Tier-2 control master switch state.
 * @param signal - Request cancellation signal.
 * @returns Updated {@link ObservationSettingsView}.
 */
@Remote async setControlEnabled(enabled: boolean, signal: AbortSignal): Promise<ObservationSettingsView>

/**
 * Synchronize a local `avenloDesktopPulse.setEnabled` toggle through the same sequence counter
 * and serialized persistence queue used by {@link setAmbientEnabled} so disk and memory cannot drift.
 * @param enabled - Desired L0 ambient sensing state.
 * @returns Updated pulse snapshot from the underlying ambient monitor, or `undefined` when unmounted.
 */
setAmbientEnabledFromPulse(enabled: boolean): DesktopPulseSnapshot | undefined

/**
 * Enable or disable L0 zero-token ambient foreground rhythm sensing (`avenloDesktopPulse`)
 * and persist `ambientEnabled` to `$DSH_HOME/avenlo/observation/settings.json`.
 * @param enabled - Desired L0 ambient sensing state (`false` immediately halts polling and zeroes watch RAM).
 * @param signal - Request cancellation signal.
 * @returns Updated global/ambient privacy status summary.
 */
@Remote async setAmbientEnabled(enabled: boolean, signal: AbortSignal): Promise<ObservationUiStatus>

/**
 * Owner-only update for Vision Grounder sidecar (`groundingEndpoint`, `groundingModel`) and
 * Co-Driving / Ghost Spotlight toggles (`coDriveEnabled`, `spotlightEnabled`), persisted atomically
 * to `$DSH_HOME/avenlo/observation/settings.json` before notifying `watchSettings` subscribers.
 * @param patch - Partial feature settings patch.
 * @param signal - Request cancellation signal.
 * @returns Updated {@link ObservationSettingsView}.
 */
@Remote async setFeatureSettings( patch: ObservationFeatureSettingsPatch, signal: AbortSignal, ): Promise<ObservationSettingsView>

/**
 * Owner-only update for Windows fast-mouse speed profile, default dry-run mode, and corner fail-safe
 * kill-switch settings, persisted atomically to `$DSH_HOME/avenlo/observation/settings.json` and
 * broadcast to `watchSettings` subscribers.
 * @param patch - Partial fast-control settings patch.
 * @param signal - Request cancellation signal.
 * @returns Updated {@link ObservationSettingsView}.
 */
@Remote async setFastControlSettings( patch: FastControlSettingsPatch, signal: AbortSignal, ): Promise<ObservationSettingsView>

/** Immediately revoke all `observe` and `control` grants for a Session and clear its `pluginState`.
 * @param sessionId - Target root session identifier.
 * @param signal - Request cancellation signal.
 * @returns Updated {@link ObservationUiStatus} after revocation.
 */
@Remote revoke(sessionId: string, signal: AbortSignal): Promise<ObservationUiStatus>

/** Owner-only global panic revocation clearing all permissions and states across every session.
 * @param signal - Request cancellation signal.
 * @returns Updated {@link ObservationSettingsView} after global revocation.
 */
@Remote revokeAllGlobal(signal: AbortSignal): Promise<ObservationSettingsView>

/** Owner-only global panic revocation across all tracked sessions.
 * @param signal - Request cancellation signal.
 */
@Remote revokeAll(signal: AbortSignal): Promise<void>

/** Owner-only no-op stream retained for client/desktop RPC compatibility (R2 prompts removed).
 * @param sessionId - Target session identifier.
 * @param signal - Stream cancellation signal.
 * @returns Async iterable yielding `null`.
 */
@Remote({ mode: 'stream' }) watchR2Prompt(sessionId: string, signal: AbortSignal): AsyncIterable<R2ConfirmationPreview | null>

/** Owner-only lookup retained for client/desktop RPC compatibility (always returns `null`).
 * @param _sessionId - Unused session identifier retained for RPC compatibility.
 * @param _token - Unused preview token retained for RPC compatibility.
 * @param signal - Request cancellation signal.
 * @returns Always `null`.
 */
@Remote getR2Preview(_sessionId: string, _token: string, signal: AbortSignal): R2ConfirmationPreview | null

/**
 * Owner-only stream broadcasting CoDrive Spotlight/Pet state transitions (`background` | `spotlight` | `paused`).
 * @param signal - Stream cancellation signal.
 * @returns Async iterable of {@link CoDriveEvent} frames.
 */
@Remote({ mode: 'stream' }) watchCoDrive(signal: AbortSignal): AsyncIterable<CoDriveEvent>

/**
 * Interrupt control and reuse a matching lease-scoped receipt on transport retries.
 * @param input - Target session, interruption reason, mode and optional lease and request IDs.
 * @param signal - Cancellation signal for the owner's request.
 * @returns Interruption status and the independently reported state of native modifier release.
 */
@Remote async interruptCoDrive(input: CoDriveInterruptInput, signal: AbortSignal): Promise<CoDriveInterruptReceipt>

/**
 * Deliver the same interruption receipt over the multiplexed desktop stream.
 * @param input - Interruption request with identifiers shared across transport retries.
 * @param signal - Cancellation signal for the owner's stream.
 * @returns A single receipt reporting interruption and native modifier release separately.
 */
@Remote({ mode: 'stream' }) async *coDriveInterruptStream(input: CoDriveInterruptInput, signal: AbortSignal): AsyncIterable<CoDriveInterruptReceipt>

/**
 * Owner-only idle worker hibernation hook disposing persistent OCR and CUA worker processes
 * when no requests are active.
 * @param signal - Request cancellation signal.
 * @returns Confirmation object `{ hibernated: true }` once idle workers are disposed.
 */
@Remote async hibernate(signal: AbortSignal): Promise<{ readonly hibernated: true }>

/**
 * Owner-only listing of user-confirmed desktop automation skill recipes persisted in {@link DesktopSkillStore}.
 * @param signal - Request cancellation signal.
 * @returns Sanitized saved desktop skill recipes sorted deterministically.
 */
@Remote async listDesktopSkills(signal: AbortSignal): Promise<readonly DesktopSkillRecipeView[]>

/**
 * Owner-only inspection of one saved desktop automation skill recipe by identifier.
 * @param skillId - Target desktop skill recipe identifier.
 * @param signal - Request cancellation signal.
 * @returns Sanitized recipe when found, or `null` when absent.
 */
@Remote async getDesktopSkill(skillId: string, signal: AbortSignal): Promise<DesktopSkillRecipeView | null>

/**
 * Owner-only deletion of one saved desktop automation skill recipe by identifier.
 * @param skillId - Target desktop skill recipe identifier to delete.
 * @param signal - Request cancellation signal.
 * @returns Deletion confirmation `{ deleted, skillId }`.
 */
@Remote async deleteDesktopSkill(skillId: string, signal: AbortSignal): Promise<{ readonly deleted: boolean; readonly skillId: string }>
```

Types: [SessionId](core.md)

Source: [`packages/avenlo/observation/src/remote.ts`](../../packages/avenlo/observation/src/remote.ts)

<a id="ctxavenlooutputbudget--outputbudgetservice"></a>

### `ctx.avenloOutputBudget` — `OutputBudgetService`

提供给客户端、观测端与测试消费的轻量预算池服务契约。

```ts cordis-catalog
/**
 * 查询指定根会话或已挂载子会话所属预算池的只读快照。
 * @param sessionId - 根会话或子会话标识。
 * @returns 对应的预算池只读快照；未绑定预算池时返回 `undefined`。
 */
getSnapshot(sessionId: string): OutputBudgetPoolSnapshot | undefined

/**
 * 订阅预算池状态变更事件。
 * @param listener - 状态变更回调。
 * @returns 幂等退订函数。
 */
subscribe(listener: OutputBudgetListener): () => void

/**
 * 清理指定根会话的预算池及其挂载映射。
 * @param rootSessionId - 根会话标识。
 * @returns 是否确实存在并移除了对应预算池。
 */
clearPool(rootSessionId: string): boolean
```

Source: [`packages/avenlo/companion/src/output-budget-pool.ts`](../../packages/avenlo/companion/src/output-budget-pool.ts)

<a id="ctxavenlopetui--petuiremote"></a>

### `ctx.avenloPetUi` — `PetUiRemote`

原根Session的桌宠owner控制面，非用户输入明确标注avenlo-pet来源。

```ts cordis-catalog
/**
 * 读取拥有者的个人待办。
 * @param signal 当前界面请求取消信号。
 * @returns 当前待办快照。
 */
@Remote async listTodos(signal: AbortSignal): Promise<TodoRecord[]>

/**
 * 汇总当前桌宠待办、搭子约定与记忆约定的每日简报条目。
 * @param request - 可选会话过滤标识与最大条目数上限。
 * @param signal - 当前界面请求取消信号。
 * @returns 统一排序后的只读每日简报条目列表。
 */
@Remote async getDailyBriefing( request: { readonly sessionId?: string; readonly maxItems?: number } | undefined, signal: AbortSignal, ): Promise<readonly DailyBriefingItem[]>

/**
 * 新建个人待办。
 * @param input 正文与可选到期时间。
 * @param signal 当前界面请求取消信号。
 * @returns 新建的待办。
 */
@Remote async addTodo(input: { text: string; dueAt: number | null }, signal: AbortSignal): Promise<TodoRecord>

/**
 * 更新个人待办。
 * @param id 待办身份。
 * @param patch 正文、期限或完成状态变更。
 * @param expectedUpdatedAt 界面持有的版本。
 * @param signal 当前界面请求取消信号。
 * @returns 更新后的待办；不存在或版本不符时为 null。
 */
@Remote async updateTodo(id: string, patch: TodoPatch, expectedUpdatedAt: number, signal: AbortSignal): Promise<TodoRecord | null>

/**
 * 删除个人待办。
 * @param id 待办身份。
 * @param expectedUpdatedAt 界面持有的版本。
 * @param signal 当前界面请求取消信号。
 * @returns 删除数量。
 */
@Remote async removeTodo(id: string, expectedUpdatedAt: number, signal: AbortSignal): Promise<number>

/**
 * 争抢当前版本的有限期提醒租约。
 * @param version - 待办身份与版本。
 * @param durationMs - 租约时长。
 * @param signal - 当前界面请求取消信号。
 * @returns 租约；已有其他租约时为 null。
 */
@Remote async acquireTodoReminder(version: ReminderVersion, durationMs: number, signal: AbortSignal): Promise<ReminderLease | null>

/**
 * 展示前复核租约与待办版本。
 * @param lease 租约。
 * @param signal 当前界面请求取消信号。
 * @returns 租约与待办版本是否仍然有效。
 */
@Remote async validateTodoReminder(lease: ReminderLease, signal: AbortSignal): Promise<boolean>

/**
 * 仅在实际显示后确认，并持锁重验待办版本。
 * @param lease 租约。
 * @param signal 当前界面请求取消信号。
 * @returns 是否确认成功。
 */
@Remote async confirmTodoReminder(lease: ReminderLease, signal: AbortSignal): Promise<boolean>

/**
 * 取消或失败后释放租约。
 * @param lease 租约。
 * @param signal 当前界面请求取消信号。
 * @returns 是否释放成功。
 */
@Remote async releaseTodoReminder(lease: ReminderLease, signal: AbortSignal): Promise<boolean>

/**
 * 合成任意宠物播报文本，返回 24 kHz 单声道 PCM16 的 base64。
 * @param text 播报正文。
 * @param signal 当前界面请求取消信号。
 * @returns base64 编码的 PCM16。
 */
@Remote async synthesizeSpeech(text: string, signal: AbortSignal): Promise<string>

/**
 * 流式合成宠物播报音频，逐块推送 24 kHz 单声道 PCM16 的 base64 编码分片以降低首音延迟。
 * @param text 播报正文。
 * @param signal 当前界面请求取消信号。
 * @returns 偶数长度对齐的 base64 编码 PCM16 分片流。
 */
@Remote({ mode: 'stream' }) async *synthesizeSpeechStream(text: string, signal: AbortSignal): AsyncIterable<string>

/**
 * 使用已配置的语音合成提醒，返回 24 kHz 单声道 PCM16 的 base64。
 * @param text 提醒正文。
 * @param signal 当前界面请求取消信号。
 * @returns base64 编码的 PCM16。
 */
@Remote async synthesizeTodoReminder(text: string, signal: AbortSignal): Promise<string>

/**
 * 单句转写桌宠轻量对讲音频（16 kHz 单声道 PCM16 base64 -> 文本），不开启实时电话或新建会话。
 * @param pcm16Base64 - 客户端采样的 16 kHz 单声道 PCM16 base64 字符串。
 * @param signal - 请求取消信号。
 * @returns 识别后的纯净文本（未检测到语音时为空串）。
 */
@Remote async transcribeSpeech(pcm16Base64: string, signal: AbortSignal): Promise<string>

/** 查询默认模型服务商的账户余额；仅owner界面可用。
 * @param signal 查询取消。
 * @returns 默认模型服务商的余额或明确不可用原因。
 */
@Remote async queryBalance(signal: AbortSignal): Promise<PetBalanceResult>

/** 订阅Store变更，持续推送当前原始PetView。
 * @param signal 流与插件卸载取消。
 * @returns 首帧及每次Store变更后的原始PetView，非平面读取。
 */
@Remote({ mode: 'stream' }) async *watch(signal: AbortSignal): AsyncIterable<PetView>

/** 订阅Store变更，持续推送拥有者可见的多宠集合视图。
 * @param signal 流与插件卸载取消。
 * @returns 拥有者可见的多宠摘要及集合修订。
 */
@Remote({ mode: 'stream' }) async *watchPets(signal: AbortSignal): AsyncIterable<PetCollectionView>

/** 订阅指定宠物的独立视图流，删除后保持到客户端关闭。
 * @param petId 目标宠物。
 * @param signal 流与插件卸载取消。
 * @returns 该宠的独立当前视图。
 */
@Remote({ mode: 'stream' }) async *watchPet(petId: string, signal: AbortSignal): AsyncIterable<PetView>

/** 持续推送此宠已归因的短句；推送不代表已显示。
 * @param petId 目标宠物。
 * @param signal 流与插件卸载取消。
 * @returns 此宠已归因的短句；不表示已显示。
 */
@Remote({ mode: 'stream' }) async *watchWhisper(petId: string, signal: AbortSignal): AsyncIterable<PetWhisperView | null>

/** 持续推送桌宠快捷聊天完成后的精简回复摘要（仅限 `source.kind === 'avenlo-pet'`）。
 * @param signal 流与插件卸载取消。
 * @returns 每次快捷聊天轮次正常结束后的精简回复视图。
 */
@Remote({ mode: 'stream' }) async *watchChatReplies(signal: AbortSignal): AsyncIterable<PetChatReplyView>

/**
 * 解析原根会话后，发起不会写入会话的临时短句生成。
 * @param petId 目标宠物。
 * @param sessionId 当前原根会话。
 * @param requestId 本次触发身份。
 * @param imageName 可选的内置图片名称。
 * @param signal 入队前取消。
 * @returns 请求受理回执；不代表已生成或已展示。
 */
@Remote async requestWhisper( petId: string, sessionId: SessionId, requestId: string, imageName: string | undefined, signal: AbortSignal, ): Promise<{ queued: true; requestId: string }>

/**
 * 自动触发要求共享配置允许且取得同机唯一租约，静默状态在生成和发布前复查。
 * @param petId 目标桌宠身份。
 * @param sessionId 原属主会话。
 * @param requestId 本次触发身份。
 * @param signal 入队前取消。
 * @returns 请求受理回执；不代表已生成或已展示。
 */
@Remote async requestAutomaticWhisper( petId: string, sessionId: SessionId, requestId: string, signal: AbortSignal, ): Promise<{ queued: true; requestId: string }>

/** 撤销尚未生效的短句请求。
 * @param petId 目标宠物。
 * @param requestId 待撤销的触发身份。
 * @param signal 请求取消。
 * @returns 是否撤销了尚有效的请求。
 */
@Remote cancelWhisper(petId: string, requestId: string, signal: AbortSignal): boolean

/** 按模板新建宠物，并校验集合修订。
 * @param templatePetId 复制偏好的现有宠物。
 * @param name 新宠名称。
 * @param expectedRevision 集合修订。
 * @param signal 请求取消。
 * @returns 新宠身份和最新集合。
 */
@Remote async addPet( templatePetId: string, name: string, expectedRevision: number, signal: AbortSignal, ): Promise<{ petId: PetId; collection: PetCollectionView }>

/** 按集合修订删除宠物；共享素材保留。
 * @param petId 需删除的宠物身份。
 * @param expectedRevision 集合修订。
 * @param signal 请求取消。
 * @returns 最新集合；不删除共享素材。
 */
@Remote async removePet(petId: string, expectedRevision: number, signal: AbortSignal): Promise<PetCollectionView>

/** 按该宠修订提交用户设定。
 * @param petId 目标宠物。
 * @param update 用户设定。
 * @param expectedRevision 该宠修订。
 * @param signal 请求取消。
 * @returns 该宠最新视图。
 */
@Remote async configurePet(petId: string, update: PetUpdate, expectedRevision: number, signal: AbortSignal): Promise<PetView>

/** 为该宠导入素材清单与文件，返回待确认形象。
 * @param petId 目标宠物。
 * @param manifestJson 素材清单。
 * @param files 素材文件。
 * @param expectedRevision 该宠修订。
 * @param signal 请求取消。
 * @returns 待确认形象。
 */
@Remote async importPetAppearance( petId: string, manifestJson: string, files: PetImportFile[], expectedRevision: number, signal: AbortSignal, ): Promise<PetView>

/** 用户主动选择随包提供的原版形象；需完成桌面准备确认。
 * @param petId 目标宠物。
 * @param expectedRevision 该宠修订。
 * @param signal 请求取消。
 * @returns 待确认的内置形象视图。
 */
@Remote async importBuiltinPetAppearance(petId: string, expectedRevision: number, signal: AbortSignal): Promise<PetView>

/** 读取拥有者已安装的自定义形象库。
 * @param signal 请求取消。
 * @returns 已安装版本标识、容量及占用状态，不返回磁盘路径。
 */
@Remote async listCustomAppearances(signal: AbortSignal): Promise<PetCustomAppearance[]>

/** 用户明确删除一个自定义版本。Host 在集合写锁下核对所有引用。
 * @param id 安装形象身份。
 * @param version 精确版本。
 * @param signal 文件移出前有效的取消信号。
 */
@Remote async removeCustomAppearance(id: string, version: string, signal: AbortSignal): Promise<void>

/** 读取指定宠已准入形象的动作目录。
 * @param petId 目标宠物。
 * @param appearanceId 已准入形象。
 * @param version 版本。
 * @param signal 请求取消。
 * @returns 动作目录。
 */
@Remote catalogPet(petId: string, appearanceId: string, version: string, signal: AbortSignal): PetCatalog

/** 读取指定宠已准入形象的单个素材。
 * @param petId 目标宠物。
 * @param appearanceId 已准入形象。
 * @param version 版本。
 * @param name 动作名称。
 * @param signal 请求取消。
 * @returns 素材。
 */
@Remote async assetPet(petId: string, appearanceId: string, version: string, name: string, signal: AbortSignal): Promise<PetAsset>

/** 提交该宠候选形象的实际解码结论。
 * @param petId 目标宠物。
 * @param requestId 候选身份。
 * @param success 实际解码结果。
 * @param reason 失败原因。
 * @param signal 请求取消。
 * @returns 最新视图。
 */
@Remote async confirmPetAppearance(petId: string, requestId: string, success: boolean, reason: string, signal: AbortSignal): Promise<PetView>

/** 登记该宠renderer代次就绪状态。
 * @param petId 目标宠物。
 * @param sessionId 绑定Session。
 * @param generation 窗口代次。
 * @param signal 请求取消。
 * @returns 就绪状态。
 */
@Remote rendererPetReady(petId: string, sessionId: SessionId | null, generation: number, signal: AbortSignal): PetView

/** 登记该宠renderer代次断开，返回最新视图。
 * @param petId 目标宠物。
 * @param generation 窗口代次。
 * @param signal 请求取消。
 * @returns 最新视图。
 */
@Remote async rendererPetDetached(petId: string, generation: number, signal: AbortSignal): Promise<PetView | null>

/** 核对该宠动作回执身份并返回受理结论。
 * @param petId 目标宠物。
 * @param receipt 动作回执。
 * @param signal 请求取消。
 * @returns 身份核对结果。
 */
@Remote reportPet(petId: string, receipt: PetPlaybackReceipt, signal: AbortSignal): PlaybackOutcome

/**
 * Forward a performed sleep or wake gesture to the companion's own simulated state.
 * @param petId - Pet whose renderer performed the explicit user gesture.
 * @param sessionId - Exact selected live root when the gesture was made, or `null` when no root session is open.
 * @param generation - Ready renderer generation.
 * @param interactionId - Positive per-renderer monotonic sequence, retained on retry.
 * @param sleeping - True for successful sleep, false for successful wake.
 * @param signal - Cancellation before the companion commits its state.
 * @returns Whether the companion accepted the current interaction.
 */
@Remote async recordPetSleep( petId: string, sessionId: SessionId | null, generation: number, interactionId: number, sleeping: boolean, signal: AbortSignal, ): Promise<boolean>

/**
 * Forward an explicit tactile gesture with monotonic per-renderer deduplication.
 * @param petId - Pet whose renderer recognized the tactile gesture.
 * @param sessionId - Exact selected live root when the gesture was made, or `null` when no root session is open.
 * @param generation - Ready renderer generation.
 * @param gestureId - Positive per-renderer monotonic gesture sequence.
 * @param kind - Tactile gesture kind (`'petting' | 'poke' | 'tickle' | 'soothe' | 'tail-slap' | 'sulking'`).
 * @param signal - Cancellation before the companion commits its state.
 * @returns Whether the companion accepted this gesture.
 */
@Remote async recordPetGesture( petId: string, sessionId: SessionId | null, generation: number, gestureId: number, kind: 'petting' | 'poke' | 'tickle' | 'soothe' | 'tail-slap' | 'sulking', signal: AbortSignal, ): Promise<boolean>

/**
 * Record a tactile or transient pet gesture (`petting` / `poke` / `tickle` / `soothe` / `tail-slap` / `sulking`)
 * from owner UI surfaces.
 * @param request - Optional `petId`/`sessionId` and explicit gesture kind.
 * @param signal - Request cancellation signal.
 * @returns `true` when the gesture was recorded locally or accepted by `avenloCompanion`.
 */
@Remote async recordGesture( request: { petId?: string sessionId?: SessionId | null gesture: 'petting' | 'poke' | 'tickle' | 'soothe' | 'tail-slap' | 'sulking' }, signal: AbortSignal, ): Promise<boolean>

/**
 * Forward a completed owner-requested feeding clip OR an immediate `{ petId?, treat? }` meal/drink/token treat.
 * @param petId - Target pet identifier string (legacy 5-arg form) or `{ petId?, treat? }` object.
 * @param sessionId - Optional live root Session (legacy positional form).
 * @param generation - Optional ready renderer generation (legacy positional form).
 * @param playbackId - Optional ended playback identifier (legacy positional form).
 * @param signal - Cancellation signal before the companion commits its state.
 * @returns Whether the feeding or hydration treat was accepted.
 */
@Remote async recordPetFeeding( petId: | string | { petId?: string sessionId?: SessionId | null generation?: number playbackId?: string treat?: 'meal' | 'drink' | 'token' }, sessionId?: SessionId | null, generation?: number, playbackId?: string, signal?: AbortSignal, ): Promise<boolean>

/**
 * Read the authoritative persisted proactive chat preset, opt-in state, ambient sight flag, and daily usage.
 * @param request - Optional `{ petId }` selector (defaults to legacy or first available pet).
 * @param signal - Request cancellation signal.
 * @returns Persisted proactive settings and usage counters.
 */
@Remote getProactiveSettings( request: { petId?: string }, signal: AbortSignal, ): { enabled: boolean vibePreset: PetVibePreset ambientSightEnabled: boolean voiceEnabled: boolean voiceHotkey: string desktopWatchEnabled: boolean warehouseDir: string organizeRules: NormalizedOrganizeUserRules edgePeekEnabled: boolean windowSupervisorEnabled: boolean dailyTurnsUsed: number dailyTokensUsed: number dailyMaxTurns: number dailyMaxTokens: number }

/**
 * Update proactive chat vibe preset, opt-in flag, optional ceilings, voice settings, and ambient sight toggle,
 * returning the full committed proactive state.
 * @param request - Desired proactive chat settings patch.
 * @param signal - Request cancellation signal.
 * @returns Updated proactive state and daily usage counters.
 */
@Remote async setProactiveSettings( request: { petId?: string enabled?: boolean vibePreset?: PetVibePreset ambientSightEnabled?: boolean voiceEnabled?: boolean voiceHotkey?: string dailyMaxTurns?: number dailyMaxTokens?: number desktopWatchEnabled?: boolean warehouseDir?: string organizeRules?: PetOrganizeUserRules edgePeekEnabled?: boolean windowSupervisorEnabled?: boolean }, signal: AbortSignal, ): Promise<{ ok: boolean enabled: boolean vibePreset: PetVibePreset ambientSightEnabled: boolean voiceEnabled: boolean voiceHotkey: string desktopWatchEnabled: boolean warehouseDir: string organizeRules: NormalizedOrganizeUserRules edgePeekEnabled: boolean windowSupervisorEnabled: boolean dailyTurnsUsed: number dailyTokensUsed: number dailyMaxTurns: number dailyMaxTokens: number }>

/**
 * Record user feedback on a desktop proactive bubble (such as explicit `dismissed`)
 * so Pro-Memory cooldown calibration and host `AttentionGate` self-adjust immediately.
 * @param request - Observed feedback outcome (`replied` / `dismissed` / `ignored` / `silenced_after`) and optional `noticeId` / `kind`.
 * @param signal - Owner invocation cancellation signal.
 * @returns Updated calibration snapshot, or `{ ok: false }` when the proactive engine is absent.
 */
@Remote recordNoticeFeedback( request: { outcome: 'replied' | 'dismissed' | 'ignored' | 'silenced_after' noticeId?: string kind?: string }, signal: AbortSignal, ): { ok: boolean kind?: string cooldownMultiplier?: number consecutiveNegative?: number }

/**
 * Validate and deliver dropped files, inline images, or rich text to a live root Session (`mode: 'ask'`)
 * or workspace knowledge base (`mode: 'kb'`).
 * @param request - Target `sessionId`, local file `paths`, `inlineImages`, `inlineText`, and delivery `mode`.
 * @param signal - Request cancellation signal.
 * @returns Delivery status receipt `{ ok, mode, error? }`.
 */
@Remote async sendRichInput( request: { petId?: string sessionId: string paths?: readonly string[] inlineImages?: readonly { name: string; mime: string; dataBase64: string }[] inlineText?: string mode?: 'ask' | 'kb' }, signal: AbortSignal, ): Promise<{ ok: boolean; mode: 'ask' | 'kb'; error?: string }>

/**
 * Organize dropped or newly discovered local files into semantic folders with reversible `node:sqlite` ledger tracking.
 * Bypasses LLM sessions (`0` tokens) and never deletes original files.
 * @param request - Target pet identifier, absolute local file paths, and optional custom warehouse folder or organizer rules override.
 * @param signal - Request cancellation signal.
 * @returns Batch organization result containing moved ledger entries and per-file failure reasons.
 */
@Remote async organizeFiles( request: { petId?: string; paths: readonly string[]; warehouseDir?: string; rules?: PetOrganizeUserRules }, signal: AbortSignal, ): Promise<PetOrganizeBatchResult>

/**
 * Preview planned file organization moves and skips without creating folders, opening SQLite, or mutating disk.
 * Uses the pet's saved warehouse folder and custom organizer rules unless overridden in `request`.
 * @param request - Target pet identifier, candidate absolute local file paths (max 200), and optional warehouse/rule overrides.
 * @param signal - Request cancellation signal.
 * @returns Read-only list of discriminated dry-run preview outcomes (`move` or `skip`).
 */
@Remote async previewOrganizeFiles( request: { petId?: string; paths: readonly string[]; warehouseDir?: string; rules?: PetOrganizeUserRules }, signal: AbortSignal, ): Promise<readonly PetOrganizePreviewItem[]>

/**
 * Build a structured R1 exact-undo preview plan without creating folders or moving files on disk.
 * @param request - Target pet identifier, candidate absolute paths, and optional warehouse or rule overrides.
 * @param signal - Request cancellation signal.
 * @returns Structured dry-run file organization preview plan.
 */
@Remote async previewOrganizePlan( request: { petId?: string; paths: readonly string[]; warehouseDir?: string; rules?: PetOrganizeUserRules }, signal: AbortSignal, ): Promise<FileOrganizePreviewPlan>

/**
 * Move an organized ledger entry to another category folder without losing the original source path.
 * @param request - Ledger entry identifier, target category, and optional pet/warehouse overrides.
 * @param signal - Request cancellation signal.
 * @returns Outcome envelope with updated ledger entry or sanitized error message.
 */
@Remote async refileOrganizedEntry( request: { petId?: string; entryId: string; category: string; warehouseDir?: string }, signal: AbortSignal, ): Promise<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }>

/**
 * Revert an organized file back to its original path (or safe non-overwriting sibling name).
 * @param request - Ledger entry identifier to restore.
 * @param signal - Request cancellation signal.
 * @returns Outcome envelope with reverted ledger entry or sanitized error message.
 */
@Remote async undoOrganizedEntry( request: { entryId: string }, signal: AbortSignal, ): Promise<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }>

/**
 * Open the organized file's location in the OS file explorer (Windows `explorer.exe /select`).
 * @param request - Ledger entry identifier to reveal.
 * @param signal - Request cancellation signal.
 * @returns Outcome envelope with located ledger entry or sanitized error message.
 */
@Remote async openOrganizedEntry( request: { entryId: string }, signal: AbortSignal, ): Promise<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }>

/**
 * Return all built-in warehouse organization category names.
 * @param signal - Request cancellation signal.
 * @returns Read-only list of built-in category labels.
 */
@Remote listOrganizeCategories(signal: AbortSignal): readonly string[]

/**
 * Query organized file ledger entries newest-first with optional status, category, and limit filters
 * without creating or mutating SQLite or disk state.
 * @param request - Optional filter criteria (`limit` clamped to `1..200`, `status`, and `category`).
 * @param signal - Request cancellation signal.
 * @returns Read-only newest-first list of matching organized ledger entries.
 */
@Remote listOrganizedEntries( request: { limit?: number; status?: 'moved' | 'undone' | 'all'; category?: string } | undefined, signal: AbortSignal, ): Promise<readonly PetOrganizedEntry[]>

/** 以owner会话受理该宠动作请求，返回动作记录。
 * @param petId 目标宠物。
 * @param name 动作名称。
 * @param appearanceRevision 形象修订。
 * @param signal 请求取消。
 * @returns 动作受理记录。
 */
@Remote playPet(petId: string, name: string, appearanceRevision: number, signal: AbortSignal): Promise<PlaybackRecord>

/** 请求停止该宠当前动作，返回停止记录。
 * @param petId 目标宠物。
 * @param signal 请求取消。
 * @returns 停止请求记录。
 */
@Remote stopPet(petId: string, signal: AbortSignal): PlaybackRecord | null

/** 按CAS修订提交用户设定，返回提交或待确认状态。
 * @param update 用户设定。
 * @param expectedRevision CAS修订。
 * @param signal 提交前取消。
 * @returns 提交或待确认状态。
 */
@Remote async configure(update: PetUpdate, expectedRevision: number, signal: AbortSignal): Promise<PetView>

/** 导入形象声明与素材，返回解码确认前的候选。
 * @param manifestJson 形象声明JSON。
 * @param files 受控相对路径素材。
 * @param expectedRevision CAS修订。
 * @param signal 提交前取消。
 * @returns 解码确认前的候选。
 */
@Remote async importAppearance( manifestJson: string, files: PetImportFile[], expectedRevision: number, signal: AbortSignal, ): Promise<PetView>

/** 读取指定形象的完整机械动作目录。
 * @param appearanceId 当前或候选形象。
 * @param version 版本。
 * @param signal 读取取消。
 * @returns 完整机械动作目录，仅供已认证owner界面调度。
 */
@Remote catalog(appearanceId: string, version: string, signal: AbortSignal): PetCatalog

/** 读取指定形象的单个素材。
 * @param appearanceId 当前或候选形象。
 * @param version 版本。
 * @param name 已准入动作名。
 * @param signal 读取取消。
 * @returns 单素材摘要与内容。
 */
@Remote async asset(appearanceId: string, version: string, name: string, signal: AbortSignal): Promise<PetAsset>

/** 提交renderer对候选形象的实际解码结论。
 * @param requestId 精确候选。
 * @param success renderer实际解码结论。
 * @param reason 失败原因。
 * @param signal 提交前取消。
 * @returns 有效形态状态。
 */
@Remote async confirmAppearance(requestId: string, success: boolean, reason: string, signal: AbortSignal): Promise<PetView>

/** 登记renderer对当前绑定会话的代次就绪状态。
 * @param sessionId 当前绑定身份；未绑定载体为null，不唤醒冷Agent。
 * @param generation Host代次。
 * @param signal 请求取消。
 * @returns 载体就绪状态；不授予动作权限。
 */
@Remote rendererReady(sessionId: SessionId | null, generation: number, signal: AbortSignal): PetView

/** 登记renderer代次断开，旧回调不影响后继。
 * @param generation 断开的Host代次。
 * @param signal 请求取消。
 * @returns 旧回调不会关闭后继。
 */
@Remote rendererDetached(generation: number, signal: AbortSignal): PetView

/** 核对完整动作回执，返回接受、重复或拒绝结论。
 * @param receipt 完整身份回执。
 * @param signal 请求取消。
 * @returns 接受、重复或拒绝结论。
 */
@Remote report(receipt: PetPlaybackReceipt, signal: AbortSignal): PlaybackOutcome

/** 受理owner界面本地动作请求，不伪造Session。
 * @param name 当前动作名。
 * @param appearanceRevision 当前形态修订。
 * @param signal 解析及受理前取消。
 * @returns 官方恢复后的确切live根动作受理记录，不表示实际播放。
 */
@Remote play(name: string, appearanceRevision: number, signal: AbortSignal): Promise<PlaybackRecord>

/** 请求owner界面停止当前动作，不唤醒冷Agent。
 * @param signal 请求取消。
 * @returns owner仅请求停止，不为停止唤醒冷Agent，实际完成由报告表达。
 */
@Remote stop(signal: AbortSignal): PlaybackRecord | null

/** 校验原根会话与请求身份后，将桌宠输入入队为用户消息。
 * @param sessionId 当前绑定的原根会话。
 * @param text 桌宠输入。
 * @param requestId 本次输入身份。
 * @param signal 入队前取消。
 * @returns 仅已排队回执，不伪造user来源。
 */
@Remote async sendInput( sessionId: SessionId, text: string, requestId: string, signal: AbortSignal, ): Promise<{ queued: true; requestId: string }>

/**
 * 桌边无状态单轮即时反应（仅用于物理触觉/喂食/轻互动反馈，不维持伪历史、不劫持任务意图、不污染主会话）。
 * @param request 桌宠标识、触发提示、请求幂等身份与可选会话线索。
 * @param signal 请求取消信号。
 * @returns 精简回复文本；失败时返回可展示的错误信息。
 */
@Remote async sendEphemeralChat( request: { petId?: string text: string requestId: string sessionId?: string synthetic?: boolean displayUserText?: string }, signal: AbortSignal, ): Promise<{ ok: boolean reply?: string error?: string }>
```

Types: [SessionId](core.md)

Source: [`packages/avenlo/pet/src/remote.ts`](../../packages/avenlo/pet/src/remote.ts)

<a id="ctxavenlopracticeui--practiceuiremote"></a>

### `ctx.avenloPracticeUi` — `PracticeUiRemote`

Projects only the current root's protection data and routes release through existing confirmation.

```ts cordis-catalog
/**
 * Subscribe to protection status updates for an open root Session.
 * @param sessionId - Target open root Session identifier.
 * @param signal - Stream cancellation signal.
 * @returns Async iterable yielding the initial and updated {@link PracticeUiStatus} snapshots.
 */
@Remote({ mode: 'stream' }) async *watchStatus(sessionId: string, signal: AbortSignal): AsyncIterable<PracticeUiStatus>

/**
 * Enable or update practice path protection rules for a live root Session.
 * @param sessionId - Target live root Session identifier.
 * @param protectedGlobs - Workspace-relative paths or glob patterns to protect.
 * @param allowGlobs - Optional explicit allowlist globs exempted from protection.
 * @param signal - Request cancellation signal.
 * @returns Updated {@link PracticeUiStatus} snapshot.
 */
@Remote async protect( sessionId: string, protectedGlobs: string[], allowGlobs: string[] | undefined, signal: AbortSignal, ): Promise<PracticeUiStatus>

/**
 * Clear practice protection after the standard release check matching `expectedUpdatedAt`.
 * @param sessionId - Target live root Session identifier.
 * @param expectedUpdatedAt - Optimistic concurrency timestamp shown in the owner UI.
 * @param signal - Request cancellation signal.
 * @returns Updated {@link PracticeUiStatus} snapshot.
 */
@Remote async clear(sessionId: string, expectedUpdatedAt: string, signal: AbortSignal): Promise<PracticeUiStatus>

/**
 * Directly clear practice protection from the owner UI matching `expectedUpdatedAt`.
 * @param sessionId - Target live root Session identifier.
 * @param expectedUpdatedAt - Optimistic concurrency timestamp shown in the owner UI.
 * @param signal - Request cancellation signal.
 * @returns Updated {@link PracticeUiStatus} snapshot.
 */
@Remote async clearDirect(sessionId: string, expectedUpdatedAt: string, signal: AbortSignal): Promise<PracticeUiStatus>

/**
 * Add a workspace-relative allowlist path or glob under the active protection boundary.
 * @param sessionId - Target live root Session identifier.
 * @param pathOrGlob - Workspace-relative file, directory, or glob rule to allow.
 * @param expectedUpdatedAt - Optimistic concurrency timestamp shown in the owner UI.
 * @param signal - Request cancellation signal.
 * @returns Updated {@link PracticeUiStatus} snapshot.
 */
@Remote async grantAllowPath( sessionId: string, pathOrGlob: string, expectedUpdatedAt: string, signal: AbortSignal, ): Promise<PracticeUiStatus>

/**
 * Inspect collaboration slot markers inside one regular workspace file.
 * @param sessionId - Target open root Session identifier.
 * @param filePath - Workspace-relative path of the file to inspect.
 * @param signal - Request cancellation signal.
 * @returns Slot inspection summary for the requested file.
 */
@Remote async inspectSlots(sessionId: string, filePath: string, signal: AbortSignal): Promise<SlotInspectionSummary>

/**
 * Revoke any active turn-scoped write lease for the live root Session.
 * @param sessionId - Target live root Session identifier.
 * @param signal - Request cancellation signal.
 * @returns Updated {@link PracticeUiStatus} snapshot.
 */
@Remote async revokeTurnLease(sessionId: string, signal: AbortSignal): Promise<PracticeUiStatus>

/**
 * Scan protected workspace files for human-owned or malformed collaboration slot markers.
 * @param sessionId - Target open root Session identifier.
 * @param signal - Request cancellation signal.
 * @returns Sorted summaries of protected files containing human or malformed slots.
 */
@Remote async listProtectedSlots(sessionId: string, signal: AbortSignal): Promise<SlotInspectionSummary[]>
```

Source: [`packages/avenlo/practice/src/remote.ts`](../../packages/avenlo/practice/src/remote.ts)

<a id="ctxavenloqqui--qqcompanionuiservice"></a>

### `ctx.avenloQqUi` — `QqCompanionUiService`

Typert `@Remote` Host service exposing `avenloQq` endpoints exclusively to `owner` principals.

```ts cordis-catalog
/** Read the masked QQ companion overview and active budgets.
 * @returns Masked overview RPC result.
 */
@Remote async getOverview(): Promise<RpcResult<QqCompanionUiOverview, 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** Commit CAS-checked QQ gateway, voice, and surf settings.
 * @param input - Settings save request.
 * @returns Updated overview.
 */
@Remote async saveSettings( input: QqSettingsSaveRequest, ): Promise<RpcResult<QqCompanionUiOverview, 'REVISION_CONFLICT' | 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** Synthesize a 24 kHz WAV audition clip.
 * @param input - Voice audition params.
 * @returns Base64 WAV audio result.
 */
@Remote async auditionVoice( input: QqVoiceAuditionInput, ): Promise<RpcResult<{ durationMs: number; mimeType: 'audio/wav'; audioBase64: string }, 'VALIDATION_ERROR' | 'MISSING_API_KEY' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** List stored stickers.
 * @param filter - Optional sticker filter.
 * @returns Filtered sticker records.
 */
@Remote async listStickers(filter?: QqStickerFilter): Promise<RpcResult<QqStickerRecord[], 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** Validate and store a manually uploaded sticker image.
 * @param input - Uploaded sticker filename, base64 payload, and optional metadata.
 * @returns Stored sticker record with optional inline preview data URL.
 */
@Remote async uploadSticker( input: QqStickerUploadInput, ): Promise<RpcResult<QqStickerRecord, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** Update one sticker.
 * @param id - Sticker id.
 * @param patch - Fields to update.
 * @returns Updated sticker record.
 */
@Remote async updateSticker(id: string, patch: QqStickerPatchInput): Promise<RpcResult<QqStickerRecord, 'NOT_FOUND' | 'VALIDATION_ERROR' | 'UNAUTHORIZED'>>

/** Delete one sticker.
 * @param id - Sticker id.
 * @returns Deleted id receipt.
 */
@Remote async deleteSticker(id: string): Promise<RpcResult<{ deletedId: string }, 'NOT_FOUND' | 'UNAUTHORIZED'>>

/** List recent idle video surfing diary rows and isolated social peer profiles.
 * @returns Surf ledger and peer list.
 */
@Remote async listSurfAndSocialLedger(): Promise<RpcResult<{ surfItems: QqSurfItem[]; peerProfiles: QqPeerProfile[] }, 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** Clear one isolated social scope.
 * @param scopeKey - Isolated social scope key.
 * @returns Cleared scope receipt.
 */
@Remote async clearSocialScope(scopeKey: string): Promise<RpcResult<{ clearedScopeKey: string; remainingPeers: number }, 'FORBIDDEN_SCOPE' | 'NOT_FOUND' | 'UNAUTHORIZED'>>

/** Engage the `< 10 ms` outbound QQ panic-silent latch.
 * @returns Panic-silent receipt.
 */
@Remote async triggerPanicSilent(): Promise<RpcResult<QqPanicSilentReceipt, 'UNAUTHORIZED'>>

/** Read the masked QQ NapCat provisioning and Bilibili QR login state.
 * @returns Masked login state RPC result.
 */
@Remote async getLoginState(): Promise<RpcResult<QqLoginStateSnapshot, 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** Perform an owner-authorized QQ NapCat or Bilibili QR login action.
 * @param input - Login action request payload.
 * @returns Updated login state RPC result.
 */
@Remote async performLoginAction( input: QqLoginActionInput, ): Promise<RpcResult<QqLoginStateSnapshot, 'SAFETY_REQUIRED' | 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** Import a local NapCat `.zip` package or already-extracted NapCat directory into managed storage.
 * @param input - Local source path request payload.
 * @returns Updated login state RPC result.
 */
@Remote async importLocalNapCat( input: QqLocalNapCatImportInput, ): Promise<RpcResult<QqLoginStateSnapshot, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** Trigger one read-only Bilibili or Douyin surf check immediately and return the updated surf status.
 * @param input - Optional target platform (`auto`, `bilibili`, or `douyin`).
 * @returns Manual surf trigger result.
 */
@Remote async triggerSurfNow( input?: QqSurfTriggerInput, ): Promise<RpcResult<QqSurfTriggerResult, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** List synced friends, groups, and recent QQ conversations.
 * @returns Conversation summary list RPC result.
 */
@Remote async listConversations(): Promise<RpcResult<QqConversationSummary[], 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** List stored chat messages for a QQ conversation scope.
 * @param input - Conversation scope key and optional message limit.
 * @returns Stored chat message items RPC result.
 */
@Remote async listMessages( input: { scopeKey: string; limit?: number }, ): Promise<RpcResult<QqChatMessageItem[], 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** Sync friends and groups from the connected OneBot v11 gateway.
 * @returns Contact sync counts RPC result.
 */
@Remote async syncContacts(): Promise<RpcResult<QqContactSyncResult, 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** Send a manual QQ message to a friend or group.
 * @param input - Target conversation type, recipient id, and message text.
 * @returns Manual send receipt RPC result.
 */
@Remote async sendManualMessage( input: { targetType: 'private' | 'group'; targetId: string; text: string }, ): Promise<RpcResult<QqManualSendReceipt, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** Update contact or group trust status (`known`, `allowlisted`, or `blocked`).
 * @param input - Target scope key and desired trust status.
 * @returns Updated scope key and trust status RPC result.
 */
@Remote async setContactTrust( input: { scopeKey: string; trustStatus: QqContactTrustStatus }, ): Promise<RpcResult<{ scopeKey: string; trustStatus: QqContactTrustStatus }, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** Push a test nudge message to the verified owner QQ DM.
 * @param input - Optional custom nudge text payload.
 * @returns Test push receipt RPC result.
 */
@Remote async pushTestNudge( input?: { text?: string }, ): Promise<RpcResult<QqTestPushReceipt, 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** Trigger a manual proactive reachout message to the verified owner QQ DM.
 * @returns Proactive reachout receipt RPC result.
 */
@Remote async triggerProactiveReachoutNow(): Promise<RpcResult<QqProactiveReachoutReceipt, 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** List learned QQ memories and social impressions across active scopes.
 * @param input - Optional memory query filter payload.
 * @returns Learned QQ memory items RPC result.
 */
@Remote async listQqMemories( input?: QqListMemoriesInput, ): Promise<RpcResult<readonly QqLearnedMemoryItem[], 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** Delete one QQ learned memory row and invalidate any linked desktop Memory Book row.
 * @param input - Target memory deletion request payload.
 * @returns Deletion outcome RPC result.
 */
@Remote async deleteQqMemory( input: QqDeleteMemoryInput, ): Promise<RpcResult<{ readonly deleted: boolean }, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** Distill concise memories or social impressions from recent QQ chat messages in one scope.
 * @param input - Scope and extraction options payload.
 * @returns Memory extraction result RPC result.
 */
@Remote async extractQqMemoriesNow( input: QqExtractMemoriesInput, ): Promise<RpcResult<QqExtractMemoriesResult, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>

/** Cancel an in-flight QQ-triggered desktop Agent task initiated by the verified owner.
 * @returns Cancellation receipt RPC result.
 */
@Remote async cancelOwnerAgentTask(): Promise<RpcResult<QqOwnerAgentCancelReceipt, 'UNAVAILABLE' | 'UNAUTHORIZED'>>
```

Source: [`packages/avenlo/qq/src/remote.ts`](../../packages/avenlo/qq/src/remote.ts)

<a id="ctxavenlotokenusage--avenlotokenusageservice"></a>

### `ctx.avenloTokenUsage` — `AvenloTokenUsageService`

Host service facade exposed as `ctx.avenloTokenUsage` for programmatic inspection and recording.

```ts cordis-catalog
/**
 * Record one direct cross-surface token usage sample.
 * @param sample - Validated cross-surface token counters and source metadata.
 * @returns `true` when the sample carried positive usage and was persisted.
 */
record(sample: TokenUsageRecordInput): boolean

/**
 * Query aggregated overview and calendar heatmap.
 * @param query - Optional range, surface filter, and timezone offset.
 * @returns Aggregated local token usage overview snapshot.
 */
getOverview(query?: TokenUsageOverviewQuery): TokenUsageOverview

/**
 * Query detailed per-model and per-surface breakdown for one calendar day.
 * @param day - Local calendar date in `YYYY-MM-DD` format.
 * @returns Single-day token usage breakdown.
 */
getDayDetail(day: string): TokenUsageDayDetail

/**
 * Trigger an incremental historical backfill pass.
 * @param signal - Optional cancellation signal.
 * @returns Whether additional historical sessions still remain to scan.
 */
backfillNow(signal?: AbortSignal): Promise<{ readonly backfilling: boolean }>
```

Source: [`packages/avenlo/companion/src/token-usage.ts`](../../packages/avenlo/companion/src/token-usage.ts)

<a id="ctxavenlotokenusageui--tokenusageuiremote"></a>

### `ctx.avenloTokenUsageUi` — `TokenUsageUiRemote`

Owner-authenticated Remote service for Avenlo's Token Statistics & Heatmap workspace.

```ts cordis-catalog
/** Notify subscribed UI clients that local token usage totals changed. */
changed(): void

/**
 * Read the contiguous 90/180/365-day token usage overview, heatmap cells, streaks, and breakdowns.
 * @param input - Optional range, surface filter, and caller timezone offset.
 * @param signal - Caller cancellation signal.
 * @returns Aggregated local token usage snapshot.
 */
@Remote async getOverview( input?: TokenUsageOverviewQuery, signal?: AbortSignal, ): Promise<TokenUsageOverview>

/**
 * Read exact per-model and per-surface breakdown for a single clicked calendar day (`YYYY-MM-DD`).
 * @param day - Calendar date in `YYYY-MM-DD` format.
 * @param signal - Caller cancellation signal.
 * @returns Single-day token usage detail.
 */
@Remote async getDayDetail(day: string, signal?: AbortSignal): Promise<TokenUsageDayDetail>

/**
 * Subscribe to coalesced monotonic revision ticks whenever local token usage updates.
 * @param signal - Caller cancellation signal.
 * @returns Stream of monotonic revision numbers.
 */
@Remote({ mode: 'stream' }) async *watchChanges(signal: AbortSignal): AsyncIterable<number>
```

Source: [`packages/avenlo/companion/src/token-usage-remote.ts`](../../packages/avenlo/companion/src/token-usage-remote.ts)

<a id="avenlo-events"></a>

### `avenlo/*` events

<a id="avenloattention-escalation-changed--emit"></a>

#### `avenlo/attention-escalation-changed` — emit

Read-only broadcast when structured attention escalations are raised, updated, acknowledged, cleared, or suspended.

```ts cordis-catalog
/**
 * Read-only broadcast when structured attention escalations are raised, updated, acknowledged, cleared, or suspended.
 * @param event - Escalation state change summary.
 * @mode emit
 */
'avenlo/attention-escalation-changed'(event: { readonly action: 'raised' | 'updated' | 'acknowledged' | 'cleared' | 'panic-silent-changed' readonly sessionId: string | null readonly escalationId?: string readonly panicSilent: boolean readonly count: number }): void
```

Source: [`packages/avenlo/companion/src/index.ts`](../../packages/avenlo/companion/src/index.ts)

<a id="avenlocompanion-life-generated--emit"></a>

#### `avenlo/companion-life-generated` — emit

Broadcast when an opt-in scheduled companion diary or dayplan commits cleanly.

```ts cordis-catalog
/**
 * Broadcast when an opt-in scheduled companion diary or dayplan commits cleanly.
 * @param info - Committed root Session identity and generated artifact kind.
 * @mode emit
 */
'avenlo/companion-life-generated'(info: { sessionId: string; kind: 'diary' | 'dayplan' }): void
```

Source: [`packages/avenlo/companion/src/index.ts`](../../packages/avenlo/companion/src/index.ts)

<a id="avenlocompanion-life-generated--emit"></a>

#### `avenlo/companion-life-generated` — emit

Broadcast when an opt-in scheduled companion diary or dayplan commits cleanly.

```ts cordis-catalog
/**
 * Broadcast when an opt-in scheduled companion diary or dayplan commits cleanly.
 * @param info - Committed root Session identity and generated artifact kind.
 * @mode emit
 */
'avenlo/companion-life-generated'(info: { sessionId: string; kind: 'diary' | 'dayplan' }): void
```

Source: [`packages/avenlo/pet/src/index.ts`](../../packages/avenlo/pet/src/index.ts)

<a id="avenlocompanion-life-generated--emit"></a>

#### `avenlo/companion-life-generated` — emit

搭子生活日程或睡前日记生成完成通知，用于刷新活跃 Omni 实时通话的指令上下文。

```ts cordis-catalog
/**
 * 搭子生活日程或睡前日记生成完成通知，用于刷新活跃 Omni 实时通话的指令上下文。
 * @mode emit
 * @param info - 变更的根会话标识与产物类型。
 */
'avenlo/companion-life-generated'(info: { sessionId: string; kind: 'diary' | 'dayplan' }): void
```

Source: [`packages/avenlo/voice/src/index.ts`](../../packages/avenlo/voice/src/index.ts)

<a id="avenlocompanion-updated--emit"></a>

#### `avenlo/companion-updated` — emit

Broadcast after committed companion persona, mood, growth, vibe, vitals, or learning updates.

```ts cordis-catalog
/**
 * Broadcast after committed companion persona, mood, growth, vibe, vitals, or learning updates.
 * @param detail - Updated domain kind (`persona` | `mood` | `growth` | `vibe` | `vitals` | `learning`).
 * @mode emit
 */
'avenlo/companion-updated'(detail: { readonly kind: string }): void
```

Source: [`packages/avenlo/companion/src/index.ts`](../../packages/avenlo/companion/src/index.ts)

<a id="avenlocompanion-updated--emit"></a>

#### `avenlo/companion-updated` — emit

搭子人设、心情、生理、成长、教学偏好或学习探索变更通知，用于刷新活跃 Omni 实时通话的指令上下文。

```ts cordis-catalog
/**
 * 搭子人设、心情、生理、成长、教学偏好或学习探索变更通知，用于刷新活跃 Omni 实时通话的指令上下文。
 * @mode emit
 * @param detail - 变更类型摘要（如 `persona`、`mood`、`vitals`、`growth`、`teaching-style`、`learning`）。
 */
'avenlo/companion-updated'(detail: { readonly kind: string }): void
```

Source: [`packages/avenlo/voice/src/index.ts`](../../packages/avenlo/voice/src/index.ts)

<a id="avenloknowledge-revision-changed--emit"></a>

#### `avenlo/knowledge-revision-changed` — emit

Broadcast after workspace library bindings, document imports/replacements, document removals, or index synchronizations commit cleanly. Payload contains only sanitized identifiers and reason (never file paths or document contents).

```ts cordis-catalog
/**
 * Broadcast after workspace library bindings, document imports/replacements,
 * document removals, or index synchronizations commit cleanly.
 * Payload contains only sanitized identifiers and reason (never file paths or document contents).
 * @param payload - Affected workspace/library identifier(s) and change reason.
 * @mode emit
 */
'avenlo/knowledge-revision-changed'(payload: { readonly workspaceId?: string readonly libraryId?: string readonly reason: string }): void
```

Source: [`packages/avenlo/knowledge/src/events.ts`](../../packages/avenlo/knowledge/src/events.ts)

<a id="avenloknowledge-revision-changed--emit"></a>

#### `avenlo/knowledge-revision-changed` — emit

Broadcast when workspace or global knowledge-base revision advances.

```ts cordis-catalog
/**
 * Broadcast when workspace or global knowledge-base revision advances.
 * @param payload - Read-only knowledge revision metadata.
 * @mode emit
 */
'avenlo/knowledge-revision-changed'(payload: { readonly workspaceId?: string; readonly libraryId?: string; readonly reason: string }): void
```

Source: [`packages/avenlo/practice/src/mandate.ts`](../../packages/avenlo/practice/src/mandate.ts)

<a id="avenlomemory-changed--emit"></a>

#### `avenlo/memory-changed` — emit

Listen for committed objective memory invalidations/replacements from `avenlo-memory` to automatically demote or flag dependent DualMem subjective insights & PersonaTree nodes.

```ts cordis-catalog
/**
 * Listen for committed objective memory invalidations/replacements from `avenlo-memory`
 * to automatically demote or flag dependent DualMem subjective insights & PersonaTree nodes.
 * @param detail - Memory invalidation kind and optional affected memory IDs.
 * @mode emit
 */
'avenlo/memory-changed'(detail: { readonly kind: 'forget' | 'correct' | 'undo' | 'revert' readonly affectedIds?: readonly string[] }): void
```

Source: [`packages/avenlo/companion/src/index.ts`](../../packages/avenlo/companion/src/index.ts)

<a id="avenlomemory-changed--emit"></a>

#### `avenlo/memory-changed` — emit

A memory correction, removal or rollback was committed. Listeners can invalidate stale views.

```ts cordis-catalog
/**
 * A memory correction, removal or rollback was committed. Listeners can invalidate stale views.
 * @mode emit
 * @param detail - Operation and affected memory IDs when available.
 */
'avenlo/memory-changed'(detail: { readonly kind: 'forget' | 'correct' | 'undo' | 'revert' readonly affectedIds?: readonly MemoryId[] }): void
```

Source: [`packages/avenlo/memory/src/index.ts`](../../packages/avenlo/memory/src/index.ts)

<a id="avenlomemory-changed--emit"></a>

#### `avenlo/memory-changed` — emit

记忆库更正、遗忘或撤销通知，用于清理桌宠自由聊缓存中的已遗忘条目。

```ts cordis-catalog
/**
 * 记忆库更正、遗忘或撤销通知，用于清理桌宠自由聊缓存中的已遗忘条目。
 * @mode emit
 * @param detail - 变更类型摘要。
 */
'avenlo/memory-changed'(detail: { readonly kind: string; readonly affectedIds?: readonly string[] }): void
```

Source: [`packages/avenlo/pet/src/service-contracts.ts`](../../packages/avenlo/pet/src/service-contracts.ts)

<a id="avenlomemory-changed--emit"></a>

#### `avenlo/memory-changed` — emit

记忆库更正、遗忘或撤销通知，用于刷新活跃 Omni 实时通话的指令上下文。

```ts cordis-catalog
/**
 * 记忆库更正、遗忘或撤销通知，用于刷新活跃 Omni 实时通话的指令上下文。
 * @mode emit
 * @param detail - 变更类型摘要。
 */
'avenlo/memory-changed'(detail: { readonly kind: string; readonly affectedIds?: readonly string[] }): void
```

Source: [`packages/avenlo/voice/src/index.ts`](../../packages/avenlo/voice/src/index.ts)

<a id="avenlomemory-updated--emit"></a>

#### `avenlo/memory-updated` — emit

Listen for committed objective memory additions/approvals/preferences from `avenlo-memory` to synchronize cross-surface turn counters (including bridged QQ owner messages).

```ts cordis-catalog
/**
 * Listen for committed objective memory additions/approvals/preferences from `avenlo-memory`
 * to synchronize cross-surface turn counters (including bridged QQ owner messages).
 * @param detail - Memory update category.
 * @mode emit
 */
'avenlo/memory-updated'(detail: { readonly kind: 'remember' | 'approve' | 'preference' }): void
```

Source: [`packages/avenlo/companion/src/cross-surface-growth.ts`](../../packages/avenlo/companion/src/cross-surface-growth.ts)

<a id="avenlomemory-updated--emit"></a>

#### `avenlo/memory-updated` — emit

A memory write, approval or preference change was committed.

```ts cordis-catalog
/**
 * A memory write, approval or preference change was committed.
 * @mode emit
 * @param detail - Kind of update that prompted the refresh.
 */
'avenlo/memory-updated'(detail: { readonly kind: 'remember' | 'approve' | 'preference' }): void
```

Source: [`packages/avenlo/memory/src/index.ts`](../../packages/avenlo/memory/src/index.ts)

<a id="avenlomemory-updated--emit"></a>

#### `avenlo/memory-updated` — emit

记忆库新增、演化或结算完成通知，用于刷新活跃 Omni 实时通话的指令上下文。

```ts cordis-catalog
/**
 * 记忆库新增、演化或结算完成通知，用于刷新活跃 Omni 实时通话的指令上下文。
 * @mode emit
 * @param detail - 变更类型摘要。
 */
'avenlo/memory-updated'(detail: { readonly kind: string }): void
```

Source: [`packages/avenlo/voice/src/index.ts`](../../packages/avenlo/voice/src/index.ts)

<a id="avenloobservation-consent-changed--emit"></a>

#### `avenlo/observation-consent-changed` — emit

Broadcast when per-session `observe`/`control` consent grants change, are revoked, or `controlGeneration` advances. Payload contains only sanitized identifiers and reason.

```ts cordis-catalog
/**
 * Broadcast when per-session `observe`/`control` consent grants change, are revoked,
 * or `controlGeneration` advances. Payload contains only sanitized identifiers and reason.
 * @mode emit
 * @param payload - Root session identifier, monotonic control generation, and change reason.
 */
'avenlo/observation-consent-changed'(payload: { readonly sessionId: string readonly controlGeneration: number readonly reason: string }): void
```

Source: [`packages/avenlo/observation/src/index.ts`](../../packages/avenlo/observation/src/index.ts)

<a id="avenloobservation-consent-changed--emit"></a>

#### `avenlo/observation-consent-changed` — emit

Desktop observation or control consent changed.

```ts cordis-catalog
/**
 * Desktop observation or control consent changed.
 * @mode emit
 * @param payload - Session, current control generation and change reason.
 */
'avenlo/observation-consent-changed'(payload: { readonly sessionId: string; readonly controlGeneration: number; readonly reason: string }): void
```

Source: [`packages/avenlo/practice/src/mandate.ts`](../../packages/avenlo/practice/src/mandate.ts)

<a id="avenlopanic-silent--emit"></a>

#### `avenlo/panic-silent` — emit

Broadcast global panic silence so active voice calls and computer observation revoke immediately.

```ts cordis-catalog
/**
 * Broadcast global panic silence so active voice calls and computer observation revoke immediately.
 * @param silent - Effective global panic silence flag (`true` when panic mute engages).
 * @mode emit
 */
'avenlo/panic-silent'(silent: boolean): void
```

Source: [`packages/avenlo/companion/src/index.ts`](../../packages/avenlo/companion/src/index.ts)

<a id="avenlopanic-silent--emit"></a>

#### `avenlo/panic-silent` — emit

Global emergency silence transition notification.

```ts cordis-catalog
/**
 * Global emergency silence transition notification.
 * @mode emit
 * @param silent - Immediately revokes all observation and control grants across sessions when `true`.
 */
'avenlo/panic-silent'(silent: boolean): void
```

Source: [`packages/avenlo/observation/src/index.ts`](../../packages/avenlo/observation/src/index.ts)

<a id="avenlopanic-silent--emit"></a>

#### `avenlo/panic-silent` — emit

Broadcast global panic silence state so pet proactive and ambient notices halt immediately.

```ts cordis-catalog
/**
 * Broadcast global panic silence state so pet proactive and ambient notices halt immediately.
 * @param silent - Effective global panic silence flag (`true` when panic mute engages).
 * @mode emit
 */
'avenlo/panic-silent'(silent: boolean): void
```

Source: [`packages/avenlo/pet/src/index.ts`](../../packages/avenlo/pet/src/index.ts)

<a id="avenlopanic-silent--emit"></a>

#### `avenlo/panic-silent` — emit

Broadcast global panic silence so active subagent mandates recheck immediately.

```ts cordis-catalog
/**
 * Broadcast global panic silence so active subagent mandates recheck immediately.
 * @param silent - Effective global panic silence flag.
 * @mode emit
 */
'avenlo/panic-silent'(silent: boolean): void
```

Source: [`packages/avenlo/practice/src/mandate.ts`](../../packages/avenlo/practice/src/mandate.ts)

<a id="avenlopanic-silent--emit"></a>

#### `avenlo/panic-silent` — emit

全局紧急静默姿态变更通知。

```ts cordis-catalog
/**
 * 全局紧急静默姿态变更通知。
 * @mode emit
 * @param silent - 为 `true` 时立即切断活跃实时通话并中止在途提醒播报。
 */
'avenlo/panic-silent'(silent: boolean): void
```

Source: [`packages/avenlo/voice/src/index.ts`](../../packages/avenlo/voice/src/index.ts)

<a id="avenlopedagogy-transfer-check--emit"></a>

#### `avenlo/pedagogy-transfer-check` — emit

A practice verification produced a transfer assessment for review.

```ts cordis-catalog
/**
 * A practice verification produced a transfer assessment for review.
 * @mode emit
 * @param payload - Verification outcome, assistance history and suggested review rating.
 */
'avenlo/pedagogy-transfer-check'(payload: PedagogyTransferCheckInput): void
```

Source: [`packages/avenlo/memory/src/index.ts`](../../packages/avenlo/memory/src/index.ts)

<a id="avenlopedagogy-transfer-check--emit"></a>

#### `avenlo/pedagogy-transfer-check` — emit

Read-only pedagogical transfer-check and FSRS-6 review rating signal broadcast after `avenlo/practice-verified` settles under `'protected-core'`. Never writes directly into `memory` or `graph` stores.

```ts cordis-catalog
/**
 * Read-only pedagogical transfer-check and FSRS-6 review rating signal broadcast after
 * `avenlo/practice-verified` settles under `'protected-core'`. Never writes directly
 * into `memory` or `graph` stores.
 * @param payload - Suggested FSRS-6 rating (`again`/`hard`/`good`/`easy`) and protected topic summary.
 * @mode emit
 */
'avenlo/pedagogy-transfer-check'(payload: PedagogyTransferCheckEvent): void
```

Source: [`packages/avenlo/practice/src/index.ts`](../../packages/avenlo/practice/src/index.ts)

<a id="avenlopractice-boundary-changed--emit"></a>

#### `avenlo/practice-boundary-changed` — emit

Broadcast after a root Session's practice boundary (`protect`, `relax`, `grantAllowPath`, or `clear`) commits.

```ts cordis-catalog
/**
 * Broadcast after a root Session's practice boundary (`protect`, `relax`, `grantAllowPath`, or `clear`) commits.
 * @param payload - Read-only root Session identity whose practice boundary changed.
 * @mode emit
 */
'avenlo/practice-boundary-changed'(payload: { readonly sessionId: string }): void
```

Source: [`packages/avenlo/practice/src/mandate.ts`](../../packages/avenlo/practice/src/mandate.ts)

<a id="avenlopractice-verified--emit"></a>

#### `avenlo/practice-verified` — emit

Broadcast structured verification results after a whitelisted test run settles under `'protected-core'` practice protection (on both pass and failure).

```ts cordis-catalog
/**
 * Broadcast structured verification results after a whitelisted test run settles
 * under `'protected-core'` practice protection (on both pass and failure).
 * @param payload - Verified paths, slot completion snapshot, and pass/fail verdict.
 * @mode emit
 */
'avenlo/practice-verified'(payload: PracticeVerifiedEvent): void
```

Source: [`packages/avenlo/practice/src/index.ts`](../../packages/avenlo/practice/src/index.ts)

<a id="avenlopromise-fulfilled--emit"></a>

#### `avenlo/promise-fulfilled` — emit

Broadcast once when a companion promise transitions from a non-done state to `done`.

```ts cordis-catalog
/**
 * Broadcast once when a companion promise transitions from a non-done state to `done`.
 * @param info - Fulfilled promise identifier, source, text, and settlement timestamp.
 * @mode emit
 */
'avenlo/promise-fulfilled'(info: { readonly id: string readonly source: string readonly text: string readonly settledAt: number }): void
```

Source: [`packages/avenlo/companion/src/index.ts`](../../packages/avenlo/companion/src/index.ts)

<a id="avenlosilent-changed--emit"></a>

#### `avenlo/silent-changed` — emit

Broadcast explicit companion silence toggle changes committed by the owner.

```ts cordis-catalog
/**
 * Broadcast explicit companion silence toggle changes committed by the owner.
 * @param silent - Effective explicit silence flag (`true` when muted, `false` when unmuted).
 * @mode emit
 */
'avenlo/silent-changed'(silent: boolean): void
```

Source: [`packages/avenlo/companion/src/index.ts`](../../packages/avenlo/companion/src/index.ts)

<a id="avenlosilent-changed--emit"></a>

#### `avenlo/silent-changed` — emit

Global normal silence toggle notification from companion/pet silence controls.

```ts cordis-catalog
/**
 * Global normal silence toggle notification from companion/pet silence controls.
 * @mode emit
 * @param silent - Pauses L0 ambient sensing when `true` and resumes foreground polling when `false`.
 */
'avenlo/silent-changed'(silent: boolean): void
```

Source: [`packages/avenlo/observation/src/index.ts`](../../packages/avenlo/observation/src/index.ts)

<a id="avenlosilent-changed--emit"></a>

#### `avenlo/silent-changed` — emit

Broadcast explicit companion silence toggle changes committed by the owner.

```ts cordis-catalog
/**
 * Broadcast explicit companion silence toggle changes committed by the owner.
 * @param silent - Effective explicit silence flag (`true` when muted, `false` when unmuted).
 * @mode emit
 */
'avenlo/silent-changed'(silent: boolean): void
```

Source: [`packages/avenlo/pet/src/index.ts`](../../packages/avenlo/pet/src/index.ts)

<a id="avenlosilent-changed--emit"></a>

#### `avenlo/silent-changed` — emit

Broadcast explicit companion silence toggle changes committed by the owner.

```ts cordis-catalog
/**
 * Broadcast explicit companion silence toggle changes committed by the owner.
 * @param silent - Effective explicit silence flag.
 * @mode emit
 */
'avenlo/silent-changed'(silent: boolean): void
```

Source: [`packages/avenlo/practice/src/mandate.ts`](../../packages/avenlo/practice/src/mandate.ts)

<a id="avenlosilent-changed--emit"></a>

#### `avenlo/silent-changed` — emit

搭子显式免打扰静默开关变更通知。

```ts cordis-catalog
/**
 * 搭子显式免打扰静默开关变更通知。
 * @mode emit
 * @param silent - 为 `true` 时立即中止在途提醒播报并静默排空中的活跃通话音频。
 */
'avenlo/silent-changed'(silent: boolean): void
```

Source: [`packages/avenlo/voice/src/index.ts`](../../packages/avenlo/voice/src/index.ts)

<a id="avenloskydive-input-ack--emit"></a>

#### `avenlo/skydive-input-ack` — emit

The first foreground input in a Skydive tool call was acknowledged by the backend.

```ts cordis-catalog
/**
 * The first foreground input in a Skydive tool call was acknowledged by the backend.
 * @mode emit
 * @param payload - In-process correlation only. No coordinates, text or window data.
 */
'avenlo/skydive-input-ack'(payload: { readonly sessionId: string readonly callId: string readonly requestId?: string readonly source?: 'voice-reflex' | 'omni' | 'model-tool' readonly at: number readonly timings?: SkydiveDispatchTimings }): void
```

Source: [`packages/avenlo/observation/src/index.ts`](../../packages/avenlo/observation/src/index.ts)

<a id="avenloskydive-input-ack--emit"></a>

#### `avenlo/skydive-input-ack` — emit

First backend-confirmed input for a foreground Skydive tool call.

```ts cordis-catalog
/**
 * First backend-confirmed input for a foreground Skydive tool call.
 * @mode emit
 * @param payload - Process-local correlation and timestamp only.
 */
'avenlo/skydive-input-ack'(payload: { readonly sessionId: string readonly callId: string readonly requestId?: string readonly at: number readonly timings?: { readonly fast_dispatch_received_at: number readonly capability_check_start_at: number readonly capability_check_end_at: number readonly native_dispatch_start_at?: number readonly native_input_ack_at?: number readonly verification_start_at?: number readonly verification_done_at?: number } }): void
```

Source: [`packages/avenlo/voice/src/index.ts`](../../packages/avenlo/voice/src/index.ts)

<a id="avenloskydive-trace--emit"></a>

#### `avenlo/skydive-trace` — emit

Structured desensitized Skydive trace event persisted to JSONL under `$DSH_HOME/logs/skydive-trace/`.

```ts cordis-catalog
/**
 * Structured desensitized Skydive trace event persisted to JSONL under `$DSH_HOME/logs/skydive-trace/`.
 * @mode emit
 * @param payload - Desensitized lifecycle timing, route, focus, and verification metadata.
 */
'avenlo/skydive-trace'(payload: SkydiveTraceEvent): void
```

Source: [`packages/avenlo/observation/src/index.ts`](../../packages/avenlo/observation/src/index.ts)

<a id="avenloskydive-trace--emit"></a>

#### `avenlo/skydive-trace` — emit

Structured desensitized Skydive trace event persisted by `avenlo-observation`.

```ts cordis-catalog
/**
 * Structured desensitized Skydive trace event persisted by `avenlo-observation`.
 * @mode emit
 * @param payload - Lifecycle timing, route, focus, and verification metadata.
 */
'avenlo/skydive-trace'(payload: import('./voice-trace-tracker.js').VoiceSkydiveTraceEvent): void
```

Source: [`packages/avenlo/voice/src/index.ts`](../../packages/avenlo/voice/src/index.ts)

<a id="avenlotoken-usage-recorded--emit"></a>

#### `avenlo/token-usage-recorded` — emit

Record a local token usage sample from any Avenlo surface (QQ, Voice, Surf, Companion).

```ts cordis-catalog
/**
 * Record a local token usage sample from any Avenlo surface (QQ, Voice, Surf, Companion).
 * @param sample - Token usage counters, source surface, model route, and estimation flag.
 * @mode emit
 */
'avenlo/token-usage-recorded'(sample: { readonly source: 'chat' | 'qq' | 'voice' | 'surf' | 'companion' readonly provider?: string | undefined readonly model?: string | undefined readonly inputTokens?: number | undefined readonly cacheReadTokens?: number | undefined readonly cacheWriteTokens?: number | undefined readonly outputTokens?: number | undefined readonly reasoningTokens?: number | undefined readonly totalTokens?: number | undefined readonly callCount?: number | undefined readonly estimated?: boolean | undefined readonly occurredAtMs?: number | undefined readonly day?: string | undefined }): void
```

Source: [`packages/avenlo/companion/src/token-usage.ts`](../../packages/avenlo/companion/src/token-usage.ts)
<!-- END GENERATED cordis-surface -->
