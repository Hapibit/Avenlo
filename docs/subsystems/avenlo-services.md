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

Sibling Host packages without generated entries here own their contracts in their own READMEs: [Graph](../../packages/avenlo/graph/README.md) (exposing `avenlo_graph_read`, `avenlo_graph_write`, incremental 1–100-op `avenlo_graph_patch`, read-only node material reader `avenlo_graph_read_material`, and the owner-only `ctx.avenloGraphUi` Remote) and [Explain](../../packages/avenlo/explain/README.md) (exposing root-Session `avenlo_explain_widget`, read-only sandboxed `avenlo_readonly_ptc` when `ctx.ptcRuntime` is mounted, and the `ctx.avenloToolDeferral` service with `avenlo_tools_search`).

## `KnowledgeFilePage`

`workspaceFiles` accepts a page size of 1 to 100 and reads the registered workspace's committed index. `total` counts known paths, including oversized files. `offset` is zero-based, and `items` contains file metadata in ascending path order for local indexes and in server order for RAGFlow datasets.

`undocumentedOversizedCount` records counts from older scans that kept no file paths. It may overlap files observed in newer scoped scans. Each item reports its extraction or size-limit outcome and can include PDF pages without extractable text. PDF page numbers start at 1.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxavenloattentiongate--attentiongateservice"></a>

### `ctx.avenloAttentionGate` — `AttentionGateService`

宿主通过 `Context['avenloAttentionGate']` 暴露的双通道门控接口。

```ts cordis-catalog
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
supersedeAmbientIgnored?( category: string, outcome: Exclude<ProactiveFeedbackOutcome, 'ignored'>, nowMs?: number, ): AmbientCalibrationSnapshot

/**
 * Hydrate persisted calibration snapshots across daemon restarts without overwriting newer live updates.
 * @param entries - Previously persisted per-category calibration snapshots.
 */
hydrateAmbientCalibration?(entries: readonly AmbientCalibrationSnapshot[]): void
```

Source: [`packages/avenlo/companion/src/attention-gate.ts`](../../packages/avenlo/companion/src/attention-gate.ts)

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

/**
 * 持久化用户选择的搭子教学风格偏好（默认 `'balanced'`）。
 * @param style - 目标教学风格偏好。
 * @param signal - 请求取消信号。
 */
@Remote async setTeachingStyle( style: 'balanced' | 'analogy-first' | 'hands-on-lab' | 'concise-direct', signal?: AbortSignal, ): Promise<void>

/**
 * 只读列出 `AttentionGate` 中当前保留的结构化升级项；未挂载门控服务时安全返回空数组。
 * @param sessionId - 可选会话标识；传入时仅返回该会话桶中的升级项。
 * @param signal - 可选请求取消信号。
 * @returns 当前未确认的结构化升级列表。
 */
@Remote listEscalations( sessionId?: string, signal?: AbortSignal, ): Promise<readonly Omit<AttentionEscalation, 'metadata'>[]>

/**
 * 确认并消解指定的结构化升级项；未挂载门控服务或 ID 不存在时安全返回 `false`。
 * @param id - 升级项唯一标识。
 * @param signal - 可选请求取消信号。
 * @returns 成功消解返回 `true`，否则返回 `false`。
 */
@Remote acknowledgeEscalation( id: string, signal?: AbortSignal, ): Promise<boolean>
```

Types: [Agent](core.md)

Source: [`packages/avenlo/companion/src/remote.ts`](../../packages/avenlo/companion/src/remote.ts)

<a id="ctxavenlodesktoppulse--desktoppulseservice"></a>

### `ctx.avenloDesktopPulse` — `DesktopPulseService`

Read-only Host service `avenloDesktopPulse` consumed by pet proactive engine and voice visual deixis.

```ts cordis-catalog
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
 * Read buffered MAD keyframes (or capture one on-demand frame) strictly gated by active Tier-1 `observe` consent.
 * @param options - Session identity, optional target selector, and abort signal.
 * @returns Captured or buffered keyframes visible to the consented session.
 */
captureWatchFrame(options: { readonly sessionId: string readonly target?: string readonly signal?: AbortSignal }): Promise<readonly WatchBufferedFrame[]>
```

Source: [`packages/avenlo/observation/src/types.ts`](../../packages/avenlo/observation/src/types.ts)

<a id="ctxavenloknowledgeui--knowledgeuiremote"></a>

### `ctx.avenloKnowledgeUi` — `KnowledgeUiRemote`

Exposes index inspection and synchronization to the owner through Session and workspace entry points.

```ts cordis-catalog
/**
 * Read the active backend's non-secret connection state.
 * @param signal - Request cancellation signal.
 * @returns Current non-secret RAGFlow connection summary.
 */
@Remote async ragflowConnection(signal: AbortSignal): Promise<RagflowConnectionState>

/**
 * Save a credential for this self-managed service endpoint in the Host credential store.
 * @param endpoint - Normalized external RAGFlow endpoint URL.
 * @param key - API key issued by the external RAGFlow service.
 * @param signal - Request cancellation signal.
 * @returns True when the credential store accepted the key.
 */
@Remote async setRagflowCredential(endpoint: string, key: string, signal: AbortSignal): Promise<boolean>

/**
 * Provision a private dataset for the explicitly requested registered workspace.
 * @param workspaceId - Registered workspace identity.
 * @param signal - Request cancellation signal.
 * @returns Provisioned private dataset identifier.
 */
@Remote({ resources: { workspace: WorkspaceId } }) async createPrivateDataset(workspaceId: string, signal: AbortSignal): Promise<string>

/**
 * Inspect local RAGFlow runtime availability (remote-only mode returns unavailable).
 * @param signal - Request cancellation signal.
 * @returns Current runtime status summary.
 */
@Remote async ragflowRuntimeStatus(signal: AbortSignal): Promise<RagflowRuntimeStatus>

/**
 * Legacy local RAGFlow runtime start hook (remote-only mode returns unavailable).
 * @param signal - Request cancellation signal.
 * @returns Current runtime status summary.
 */
@Remote async ragflowRuntimeStart(signal: AbortSignal): Promise<RagflowRuntimeStatus>

/**
 * Legacy local RAGFlow runtime stop hook (remote-only mode returns unavailable).
 * @param signal - Request cancellation signal.
 * @returns Current runtime status summary.
 */
@Remote async ragflowRuntimeStop(signal: AbortSignal): Promise<RagflowRuntimeStatus>

/**
 * Probe loopback Ollama and LM Studio endpoints for ready local embedding models.
 * @param signal - Request cancellation signal.
 * @returns Per-target probe outcomes in default target order.
 */
@Remote async discoverLocalEmbeddings(signal: AbortSignal): Promise<readonly LocalEmbeddingProbeOutcome[]>

/**
 * Test connectivity and vector dimensions for a local loopback or remote HTTPS embedding endpoint.
 * Automatically resolves stored Bailian credentials when testing an official DashScope HTTPS host without an explicit key.
 * @param request - Target provider hint, endpoint URL, model identifier, and optional API key.
 * @param signal - Request cancellation signal.
 * @returns Discriminated probe result with dimensions and latency, or a secret-redacted error message.
 */
@Remote async testEmbeddingConnection( request: EmbeddingProbeRequest, signal: AbortSignal, ): Promise<EmbeddingProbeResult>

/**
 * Read the effective source (`custom`, `bundled`, or `none`) and built-in desktop availability
 * of local CPU PP-OCRv5 runtime and model directories.
 * @param signal - Request cancellation signal.
 * @returns Current local PDF OCR source and built-in readiness indicator.
 */
@Remote localPdfOcrStatus(signal: AbortSignal): Promise<KnowledgeLocalPdfOcrStatus>

/**
 * Inspect candidate local OCR runtime and PP-OCRv5 model directories in a 5-second disposable subprocess.
 * When both directory inputs are blank and the desktop built-in runtime is present, inspects the built-in paths.
 * @param runtimeDirectory - Candidate absolute path to the external OCR runtime directory (or empty for bundled check).
 * @param modelDirectory - Candidate absolute path to the PP-OCRv5 model directory (or empty for bundled check).
 * @param signal - Request cancellation signal.
 * @returns Whitelisted package, model hash, and CPU engine initialization diagnostics.
 */
@Remote async inspectLocalPdfOcr( runtimeDirectory: string, modelDirectory: string, signal: AbortSignal, ): Promise<KnowledgeOcrInspectionResult>

/**
 * Read index status for a registered workspace, including those without open Sessions.
 * @param workspaceId - Registered workspace identity.
 * @param signal - Request cancellation signal.
 * @returns Current committed index status.
 */
@Remote({ resources: { workspace: WorkspaceId } }) async workspaceStatus(workspaceId: string, signal: AbortSignal): Promise<KnowledgeStatus>

/**
 * Revoke the owner-selected original and its retained revisions after checking the observed version.
 * @param workspaceId - Registered workspace identity.
 * @param path - Logical `.avenlo/knowledge/` document path.
 * @param expectedSha256 - Observed current SHA-256 digest.
 * @param expectedRevisionId - Observed current UUIDv4 revision identifier.
 * @param signal - Request cancellation signal.
 */
@Remote({ resources: { workspace: WorkspaceId } }) async removeWorkspaceOriginal( workspaceId: string, path: string, expectedSha256: string, expectedRevisionId: string, signal: AbortSignal, ): Promise<void>

/**
 * Follow committed index updates for a registered workspace.
 * @param workspaceId - Registered workspace identity.
 * @param signal - Stream cancellation signal.
 * @returns Initial and subsequent committed status snapshots.
 */
@Remote({ mode: 'stream', resources: { workspace: WorkspaceId } }) async * watchWorkspaceStatus(workspaceId: string, signal: AbortSignal): AsyncIterable<KnowledgeStatus>

/**
 * Incrementally synchronize the registered workspace or selected relative paths within it.
 * @param workspaceId - Registered workspace identity.
 * @param paths - Relative targets or undefined for a complete scan.
 * @param signal - Request cancellation signal.
 * @returns Committed index synchronization summary.
 */
@Remote({ resources: { workspace: WorkspaceId } }) async syncWorkspace(workspaceId: string, paths: readonly string[] | undefined, signal: AbortSignal): Promise<KnowledgeSyncSummary>

/**
 * Return a page of file diagnostics for the registered workspace's existing index.
 * @param workspaceId - Registered workspace identity.
 * @param offset - Zero-based first row.
 * @param limit - Page size between 1 and 100.
 * @param signal - Request cancellation signal.
 * @returns Sorted file metadata without the underlying document text.
 */
@Remote({ resources: { workspace: WorkspaceId } }) async workspaceFiles(workspaceId: string, offset: number, limit: number, signal: AbortSignal): Promise<KnowledgeFilePage>

/**
 * Incrementally synchronize the registered workspace and search its index with optional path/format filters.
 * @param workspaceId - Registered workspace identity.
 * @param query - Non-empty search text of at most 256 characters after trimming.
 * @param filter - Optional relative path prefix and file-format allowlist.
 * @param signal - Request cancellation signal.
 * @returns Up to five ranked, cited excerpts after refreshing changed workspace files.
 */
@Remote({ resources: { workspace: WorkspaceId } }) async searchWorkspaceIndex( workspaceId: string, query: string, filter: KnowledgeSearchFilter | undefined, signal: AbortSignal, ): Promise<KnowledgeSearchResponse>

/**
 * Read the workspace knowledge base index status for a live root Session, or `null` when the Session has no workspace directory.
 * @param sessionId - Live root Session identifier.
 * @param signal - Request cancellation signal.
 * @returns Current workspace knowledge status, or `null` if no workspace folder is associated.
 */
@Remote async status(sessionId: string, signal: AbortSignal): Promise<KnowledgeStatus | null>

/**
 * Follow committed index changes for the owner-selected root Session's current workspace.
 * @param sessionId - Live or historical root Session identifying the workspace association.
 * @param signal - Stream cancellation signal.
 * @returns Current status followed by committed workspace or global changes, or `null` if unbound.
 */
@Remote({ mode: 'stream' }) async * watchStatus(sessionId: string, signal: AbortSignal): AsyncIterable<KnowledgeStatus | null>

/** Incrementally synchronize the selected workspace and verify retrieval against its committed index.
 * @param sessionId - Live or historical root Session identifying the workspace association.
 * @param query - Non-empty search text of at most 256 characters after trimming.
 * @param filter - Optional relative path prefix and file-format allowlist.
 * @param signal - Request cancellation signal.
 * @returns Up to five ranked, cited excerpts after refreshing changed workspace files.
 */
@Remote async searchIndex( sessionId: string, query: string, filter: KnowledgeSearchFilter | undefined, signal: AbortSignal, ): Promise<KnowledgeSearchResponse>

/**
 * Run an incremental synchronization on the workspace or global store associated with a root Session.
 * @param sessionId - Live or historical root Session identifier.
 * @param signal - Request cancellation signal.
 * @returns Synchronization summary for the Session's knowledge scope.
 */
@Remote async sync(sessionId: string, signal: AbortSignal): Promise<KnowledgeSyncSummary>

/**
 * Import one local file from a Host sibling plugin directly into the Session's knowledge store.
 * @param sessionId - Live or historical root Session identifier.
 * @param filePath - Canonical readable local file path.
 * @param name - Display filename for the upload.
 * @param signal - Request cancellation signal.
 * @returns Upload result preserving structured `KnowledgeUploadError` details.
 */
async importLocalFileForSession( sessionId: string, filePath: string, name: string, signal: AbortSignal, ): Promise<KnowledgeUploadResult>

/**
 * Read a bounded knowledge-base passage for a Host sibling plugin (e.g. `avenlo_graph_read_material` resolving `kb` sources).
 * Attempts direct `store.read` by path/page/line first, falling back to a bounded index search when exact path lookup misses.
 * @param sessionId - Live or historical root Session identifier.
 * @param request - Target knowledge source coordinates (`path`, `label`, `page`, `line`, `maxChars`).
 * @param signal - Optional cancellation signal.
 * @returns Structured excerpt result with `found: true` and bounded content, or `found: false` when unavailable.
 */
async readSourceForSession( sessionId: string, request: { readonly path?: string readonly label?: string readonly page?: number readonly line?: number readonly maxChars?: number }, signal?: AbortSignal, ): Promise<{ readonly found: boolean readonly path?: string readonly content?: string readonly page?: number readonly startLine?: number readonly endLine?: number readonly section?: string readonly libraryName?: string readonly truncated?: boolean readonly reason?: string }>

/**
 * List all standalone RAGLite libraries, automatically adopting any legacy workspace directories.
 * @param signal - Request cancellation signal.
 * @returns Sorted independent library summaries with attachment metadata.
 */
@Remote async listLibraries(signal: AbortSignal): Promise<readonly KnowledgeLibrarySummary[]>

/**
 * Create a new named independent RAGLite library.
 * @param name - Display name (1–80 characters).
 * @param signal - Request cancellation signal.
 * @returns Newly created library summary.
 */
@Remote async createLibrary(name: string, signal: AbortSignal): Promise<KnowledgeLibrarySummary>

/**
 * Rename an independent RAGLite library without re-indexing its contents.
 * @param libraryId - Independent library identifier.
 * @param name - New display name (1–80 characters).
 * @param signal - Request cancellation signal.
 * @returns Updated library summary.
 */
@Remote async renameLibrary(libraryId: string, name: string, signal: AbortSignal): Promise<KnowledgeLibrarySummary>

/**
 * Permanently delete an independent library and detach it from all workspaces.
 * @param libraryId - Independent library identifier.
 * @param signal - Request cancellation signal.
 */
@Remote async deleteLibrary(libraryId: string, signal: AbortSignal): Promise<void>

/**
 * Read the libraries mounted on a registered workspace together with the global library catalog.
 * @param workspaceId - Registered workspace identifier.
 * @param signal - Request cancellation signal.
 * @returns Current workspace library attachments and default upload target.
 */
@Remote({ resources: { workspace: WorkspaceId } }) async workspaceLibraries(workspaceId: string, signal: AbortSignal): Promise<WorkspaceLibraryBinding>

/**
 * Replace the mounted library list and default upload target for a registered workspace.
 * @param workspaceId - Registered workspace identifier.
 * @param attachedLibraryIds - Ordered library identifiers attached to this workspace.
 * @param defaultLibraryId - Default upload target library ID, or `null` when detached.
 * @param signal - Request cancellation signal.
 * @returns Updated workspace binding state.
 */
@Remote({ resources: { workspace: WorkspaceId } }) async setWorkspaceLibraries( workspaceId: string, attachedLibraryIds: readonly string[], defaultLibraryId: string | null, signal: AbortSignal, ): Promise<WorkspaceLibraryBinding>

/**
 * Read index statistics for a specific standalone RAGLite library.
 * @param libraryId - Independent library identifier.
 * @param signal - Request cancellation signal.
 * @returns Committed index summary for the target library.
 */
@Remote async libraryStatus(libraryId: string, signal: AbortSignal): Promise<KnowledgeStatus>

/**
 * Read paginated file diagnostics for a specific standalone RAGLite library.
 * @param libraryId - Independent library identifier.
 * @param offset - Zero-based starting row.
 * @param limit - Page size between 1 and 100.
 * @param signal - Request cancellation signal.
 * @returns File diagnostic page including vector model keys.
 */
@Remote async libraryFiles(libraryId: string, offset: number, limit: number, signal: AbortSignal): Promise<KnowledgeFilePage>

/**
 * Synchronize a specific standalone RAGLite library (optionally within an attached consented workspace).
 * @param libraryId - Independent library identifier.
 * @param workspaceId - Optional attached workspace supplying Bailian consent.
 * @param signal - Request cancellation signal.
 * @returns Synchronization summary for the library.
 */
@Remote async syncLibrary( libraryId: string, workspaceId: string | undefined, signal: AbortSignal, ): Promise<KnowledgeSyncSummary>

/**
 * Search a specific standalone RAGLite library with optional path/format filters.
 * @param libraryId - Independent library identifier.
 * @param query - Non-empty search query (1–256 chars).
 * @param filter - Optional path prefix and format filter.
 * @param workspaceId - Optional attached workspace supplying Bailian consent and citation binding.
 * @param signal - Request cancellation signal.
 * @returns Verified search hits and PDF page citations.
 */
@Remote async searchLibrary( libraryId: string, query: string, filter: KnowledgeSearchFilter | undefined, workspaceId: string | undefined, signal: AbortSignal, ): Promise<KnowledgeSearchResponse>

/**
 * Revoke an original stored inside a specific standalone RAGLite library.
 * @param libraryId - Independent library identifier.
 * @param path - Logical `.avenlo/knowledge/` path.
 * @param expectedSha256 - Observed SHA-256 digest.
 * @param expectedRevisionId - Observed UUIDv4 revision identifier.
 * @param signal - Request cancellation signal.
 */
@Remote async removeLibraryOriginal( libraryId: string, path: string, expectedSha256: string, expectedRevisionId: string, signal: AbortSignal, ): Promise<void>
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
```

Source: [`packages/avenlo/memory/src/types.ts`](../../packages/avenlo/memory/src/types.ts)

<a id="ctxavenlomemoryui--memoryuiremote"></a>

### `ctx.avenloMemoryUi` — `MemoryUiRemote`

用户记忆簿；所有查看/更正/忘记均复用原 Host 真源。

```ts cordis-catalog
/** Subscribe to the local owner's committed memory revisions without exposing records.
 * @param signal - Ends the owner view subscription.
 * @returns Initial and subsequent revision numbers.
 */
@Remote({ mode: 'stream' }) watchChanges(signal: AbortSignal): AsyncIterable<number>

/** 全局人类管理视图，不依赖Agent或选中的Session。
 * @param filter - 范围种类过滤，不改变模型scope。
 * @param pendingPage - 草稿页码。
 * @param approvedPage - 当前条目页码。
 * @param historyPage - 历史页码。
 * @param evolutionPage - 演化页码。
 * @param signal - 界面请求取消信号。
 * @returns 同一Store有界只读页面。
 */
@Remote async ownerOverview( filter: MemoryOwnerFilter, pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number, signal: AbortSignal, ): Promise<MemoryOverview>

/**
 * 人类管理页在全库现状中搜索，先过滤后分页；不是模型召回入口。
 * @param filter - 使用范围过滤。
 * @param pendingPage - 原有草稿页码。
 * @param approvedPage - 搜索结果页码。
 * @param historyPage - 原有历史页码。
 * @param evolutionPage - 原有演化页码。
 * @param query - 至多256字符正文/来源说明查询及独立来源过滤。
 * @param signal - 当前人类界面请求取消。
 * @returns 同一Store的只读搜索结果；不改范围或写使用统计。
 */
@Remote async ownerSearch( filter: MemoryOwnerFilter, pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number, query: MemoryOwnerQuery, signal: AbortSignal, ): Promise<MemoryOverview>

/**
 * 只读核对长期账本完整性；owner UI 不需要选中 Session 或 Agent。
 * @param signal - 当前界面请求及插件生命周期取消信号。
 * @returns 读取/解析失败也以报告返回，不向界面抛出崩溃。
 */
@Remote async verifyLedger(signal: AbortSignal): Promise<MemoryLedgerReport>

/**
 * 用户更新同一事实的排序元数据，不修改事实或扩大其范围。
 * @param id - 当前有效记忆版本。
 * @param update - 置顶或0–100重要度。
 * @param expected - 界面原元数据；为空表示当时尚未设置。
 * @param signal - 请求取消，提交前检查。
 * @returns 已落盘元数据；memories.json和来源保持原样。
 */
@Remote setOwnerPreference( id: MemoryId, update: MemoryPreferenceUpdate, expected: MemoryPreference | null, signal: AbortSignal, ): Promise<MemoryPreference>

/** Update ordering for a fact visible to the selected root Session.
 * @param agent - Root Session resolved by the Host.
 * @param id - Current version of the visible fact.
 * @param update - Pin and importance changes.
 * @param expected - Preference shown by the editor before the change.
 * @param signal - Cancellation before persistence.
 * @returns Saved preference from the existing fact owner.
 */
@Remote setSessionPreference( agent: Agent, id: MemoryId, update: MemoryPreferenceUpdate, expected: MemoryPreference | null, signal: AbortSignal, ): Promise<MemoryPreference>

/** 保存Host精确预览，客户端不能指定来源、owner或confirmed。
 * @param command - 用户直接编辑的意图。
 * @param signal - 当前编辑/插件生命周期。
 * @returns 用于同一确认界面的Host预览；提交只收身份。
 */
@Remote prepareOwner(command: MemoryOwnerCommand, signal: AbortSignal): Promise<MemoryOwnerPlan>

/** 提交本Host登记的精确预览，拒绝取消/陈旧/重放。
 * @param planId - Host一次性预览身份。
 * @param signal - 当前提交及插件生命周期。
 * @returns 实际提交结果。
 */
@Remote async commitOwner(planId: string, signal: AbortSignal): Promise<MemoryOwnerResult>

/** 放弃预览，不写入。
 * @param planId - Host一次性预览身份。
 * @param signal - 当前请求及插件生命周期。
 */
@Remote cancelOwner(planId: string, signal: AbortSignal): Promise<void>

/**
 * 为用户分页查看草稿、现状和演化历史，不使用空模型查询。
 * @param pendingPage - 从0开始的待批页，每页最多8条，对齐批准卡上限。
 * @param approvedPage - 从0开始的已记忆页，每页20条。
 * @param historyPage - 从0开始的历史页，每页20条，独立于现状。
 * @param evolutionPage - 从0开始的演化页，每页20条。
 * @param signal - 当前界面请求取消信号。
 * @returns 同一存储快照中的列表与页数。
 * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
 */
@Remote async overview( agent: Agent, pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number, signal: AbortSignal, ): Promise<MemoryOverview>

/**
 * 会话记忆簿在当前可见范围内按范围、分类与关键词过滤后分页查看。
 * @param agent - 官方解析的确切 live 根 Agent。
 * @param filter - 范围种类筛选（all / global / workspace / session）。
 * @param pendingPage - 草稿页码。
 * @param approvedPage - 现役条目页码。
 * @param historyPage - 历史条目页码。
 * @param evolutionPage - 演化记录页码。
 * @param query - 正文查询词、来源与分类过滤。
 * @param signal - 界面请求取消信号。
 * @returns 当前会话可见范围内的有界只读页面。
 */
@Remote async sessionSearch( agent: Agent, filter: MemoryOwnerFilter, pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number, query: MemoryOwnerQuery, signal: AbortSignal, ): Promise<MemoryOverview>

/**
 * 当前会话用户直接打开官方提问卡；不发送 prompt、followup 或模型请求。
 * @param agent - 官方 lookup 从当前 Session 身份解析的主 Agent。
 * @param ids - 本页或用户选中的草稿身份；空列表不弹卡。
 * @param signal - 当前界面请求取消信号。
 * @returns 一次用户回答的批准/拒绝结果，未选中项仍保留。
 */
@Remote review(agent: Agent, ids: MemoryId[], signal: AbortSignal): Promise<MemoryDecision>

/**
 * 在用户选定的原会话投递一次记忆整理请求；不写存储、不新增模型调用。
 * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
 * @param signal - 入队前取消信号；入队后不取消会话。
 * @returns 仅表示用户消息已入队，候选与结果由原会话展示。
 */
@Remote async requestReview(agent: Agent, signal: AbortSignal): Promise<{ text: string }>

/** 用户手动保存，谨慎模式仍先留草稿；敏感内容先显示确认。
 * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
 * @param text - 待匹配或保留的完整正文；不在此截断。
 * @param category - 用户事实、AI背景或共同经历的归属。
 * @param scope - 由 Host 裁定的事实可见范围。
 * @param expiresAt - 可选严格 ISO UTC 到期时间；留空清除到期。
 * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
 * @returns 实际生效/草稿或取消，不伪造保存成功。
 */
@Remote remember( agent: Agent, text: string, category: MemoryCategory, scope: MemoryScope['kind'] | undefined, expiresAt: string | undefined, signal: AbortSignal, ): Promise<MemoryWriteResult | { cancelled: true }>

/** 用户更正可见条目，保持原范围；旧行与审计保留。
 * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
 * @param id - 待操作的稳定条目或演化身份，不接受列表序号。
 * @param text - 待匹配或保留的完整正文；不在此截断。
 * @param expiresAt - 可选严格 ISO UTC 到期时间；留空清除到期。
 * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
 * @returns 新更正版本或取消，旧行不复活。
 */
@Remote correct( agent: Agent, id: MemoryId, text: string, expiresAt: string | undefined, signal: AbortSignal, ): Promise<MemoryWriteResult | { cancelled: true }>

/** 只解析当前工作区/会话身份；提升到 global 或跨会话将他人 global 降级为 session 均须确认。
 * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
 * @param id - 待操作的稳定条目或演化身份，不接受列表序号。
 * @param kind - 目标范围种类。
 * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
 * @returns 范围更正版本或取消；扩为 global 或跨会话收敛需确认。
 */
@Remote changeScope(agent: Agent, id: MemoryId, kind: MemoryScope['kind'], signal: AbortSignal): Promise<MemoryWriteResult | { cancelled: true }>

/** 用户点名忘记当前显示条目；执行原失效图与近期清理，不唤醒模型。
 * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
 * @param ids - 用户选择或工具点名的稳定条目身份。
 * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
 * @returns 实际完成忘记的身份。
 */
@Remote async forget(agent: Agent, ids: MemoryId[], signal: AbortSignal): Promise<{ forgotten: MemoryId[] }>

/** 用户撤销可见演化，生成新更正链；已变化时失败且保留实际状态。
 * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
 * @param id - 待操作的稳定条目或演化身份，不接受列表序号。
 * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
 * @returns 新建的可见恢复版本。
 */
@Remote undo(agent: Agent, id: string, signal: AbortSignal): Promise<MemoryRecord[]>

/**
 * 聊天内工具芯片一键撤销本次记忆写入：命中未撤销演化时恢复旧事实，纯新增时仅局部软删自身与直接派生子项。
 * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
 * @param id - 本次工具写入返回的稳定记忆身份。
 * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
 * @returns 实际执行的撤回模式、恢复记录与受影响身份。
 */
@Remote async revertWrite(agent: Agent, id: MemoryId, signal: AbortSignal): Promise<MemoryRevertResult>

/** 谨慎模式只归用户入口，模型没有开关工具。
 * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
 * @param enabled - 用户入口明确选择的开关值。
 * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
 * @returns 已成功提交的用户谨慎设置。
 */
@Remote async setCautious(agent: Agent, enabled: boolean, signal: AbortSignal): Promise<{ enabled: boolean }>

/**
 * 当前会话删除单条可见近期要点。
 * @param agent - 官方解析的确切 live 根 Agent。
 * @param id - 近期要点身份。
 * @param signal - 界面取消信号。
 * @returns 删除结果。
 */
@Remote async removeRecent(agent: Agent, id: string, signal: AbortSignal): Promise<{ removed: boolean }>

/**
 * 当前会话撤回单条近期要点的跨会话共享，将其收敛回原会话。
 * @param agent - 官方解析的确切 live 根 Agent。
 * @param id - 近期要点身份。
 * @param signal - 界面取消信号。
 * @returns 更新后的共享状态。
 */
@Remote async unshareRecent(agent: Agent, id: string, signal: AbortSignal): Promise<{ id: string; sharing: 'session' }>

/**
 * 全局人类管理页删除单条近期要点。
 * @param id - 近期要点身份。
 * @param signal - 界面取消信号。
 * @returns 删除结果。
 */
@Remote async removeOwnerRecent(id: string, signal: AbortSignal): Promise<{ removed: boolean }>

/**
 * 全局人类管理页撤回单条近期要点的跨会话共享，将其收敛回原会话。
 * @param id - 近期要点身份。
 * @param signal - 界面取消信号。
 * @returns 更新后的共享状态。
 */
@Remote async unshareOwnerRecent(id: string, signal: AbortSignal): Promise<{ id: string; sharing: 'session' }>

/**
 * 读取顶栏搭子生命胶囊所需的未巩固海马体线索数量、轻提示标记与最近做梦巩固日期。
 * @param sessionId - 可选根会话标识；省略时汇总全局未巩固线索。
 * @param signal - 可选界面请求取消信号。
 * @returns 未巩固线索状态。
 */
@Remote getCueStatus( sessionId?: string, signal?: AbortSignal, ): Promise<{ count: number; shouldPrompt: boolean; lastDreamDay?: string }>

/**
 * 在指定主会话立即触发一次海马体记忆巩固提取（手动点击或压缩提示确认）。
 * @param sessionId - 目标存活主会话标识。
 * @param trigger - 触发来源（manual 或 compaction，缺省为 manual）。
 * @param signal - 可选界面请求取消信号。
 * @returns 本次直接生效的记忆回执、转入待确认的草稿列表及可选跳过原因。
 */
@Remote async consolidateNow( sessionId: string, trigger?: 'manual' | 'compaction', signal?: AbortSignal, ): Promise<{ committed: { id: string; text: string; sourceRefs: string[] }[] drafts: { id: string; text: string; reason: string }[] skippedReason?: string }>

/**
 * 忽略当前会话或全局的未巩固线索轻提示，直到产生新的对话线索。
 * @param sessionId - 可选目标会话标识。
 * @param signal - 可选界面请求取消信号。
 */
@Remote async dismissCuePrompt(sessionId?: string, signal?: AbortSignal): Promise<void>

/**
 * 读取供桌宠与界面消费的近 7 日全局脱敏非敏感摘要。
 * @param _sessionId - 可选会话上下文标识（仅作调用签名兼容）。
 * @param signal - 可选界面请求取消信号。
 * @returns 脱敏短摘列表。
 */
@Remote getPetDigest(_sessionId?: string, signal?: AbortSignal): Promise<readonly MemoryPetDigestItem[]>

/**
 * 会话侧一等原子挪窝/重新归类/一键升格全局。
 * @param agent - 当前选中的活跃根 Agent。
 * @param id - 目标记忆条目 ID。
 * @param update - 要变更的领域、类别、主题、掌握度、范围或正文。
 * @param signal - 请求取消信号。
 * @returns 更新后的最新记忆条目。
 */
@Remote moveOrPromote( agent: Agent, id: MemoryId, update: { readonly domain?: MemoryDomain readonly kind?: MemoryKind readonly topic?: string readonly mastery?: MemoryMastery readonly scopeKind?: MemoryScope['kind'] readonly text?: string }, signal: AbortSignal, ): Promise<MemoryRecord>

/**
 * Owner 全局视图原子挪窝/重新归类/一键升格全局。
 * @param id - 目标记忆条目 ID。
 * @param update - 要变更的领域、类别、主题、掌握度、范围或正文。
 * @param signal - 请求取消信号。
 * @returns 更新后的最新记忆条目。
 */
@Remote moveOrPromoteOwner( id: MemoryId, update: { readonly domain?: MemoryDomain readonly kind?: MemoryKind readonly topic?: string readonly mastery?: MemoryMastery readonly scope?: MemoryScope readonly text?: string }, signal: AbortSignal, ): Promise<MemoryRecord>

/**
 * 会话侧推进学习域 FSRS-6 复测打分（1=Again 2=Hard 3=Good 4=Easy）。
 * @param agent - 当前选中的活跃根 Agent。
 * @param id - 目标学习记忆条目 ID。
 * @param rating - FSRS-6 复测等级（1 到 4）。
 * @param signal - 请求取消信号。
 * @returns 更新后的记录以及是否晋升为已掌握。
 */
@Remote recordStudyReview( agent: Agent, id: MemoryId, rating: 1 | 2 | 3 | 4, signal: AbortSignal, ): Promise<{ readonly record: MemoryRecord; readonly promotedToMastered: boolean }>

/**
 * Owner 全局视图推进学习域 FSRS-6 复测打分。
 * @param id - 目标学习记忆条目 ID。
 * @param rating - FSRS-6 复测等级（1 到 4）。
 * @param signal - 请求取消信号。
 * @returns 更新后的记录以及是否晋升为已掌握。
 */
@Remote recordOwnerStudyReview( id: MemoryId, rating: 1 | 2 | 3 | 4, signal: AbortSignal, ): Promise<{ readonly record: MemoryRecord; readonly promotedToMastered: boolean }>

/**
 * 列出当前视图下到期的 FSRS-6 学习复测队列。
 * @param agent - 当前选中的活跃根 Agent。
 * @param limit - 最多返回的复测条目数，默认 10。
 * @param signal - 请求取消信号。
 * @returns 按紧急度排序的到期学习条目列表。
 */
@Remote listDueStudyReviews( agent: Agent, limit: number | undefined, signal: AbortSignal, ): Promise<{ readonly record: MemoryRecord; readonly urgency: number }[]>

/**
 * Owner 全局视角列出所有已到期或濒临遗忘的学习复习条目。
 * @param limit - 最多返回的复习条目数，默认 10。
 * @param signal - 请求取消信号。
 * @returns 按紧急度排序的到期学习条目列表。
 */
@Remote listOwnerDueStudyReviews( limit: number | undefined, signal: AbortSignal, ): Promise<{ readonly record: MemoryRecord; readonly urgency: number }[]>

/**
 * 按事务 ID 或出错版本 ID 执行前向版本级因果闭包外科回滚。
 * @param agent - 当前选中的活跃根 Agent。
 * @param targetTxIdOrRecordId - 目标事务 ID 或被污染的记忆版本 ID。
 * @param signal - 请求取消信号。
 * @returns 恢复记录、受污染 ID 与待复核 ID 汇总。
 */
@Remote rollbackCausalClosure( agent: Agent, targetTxIdOrRecordId: string, signal: AbortSignal, ): Promise<{ readonly restored: MemoryRecord[] readonly contaminatedIds: readonly MemoryId[] readonly needsReverifyIds: readonly MemoryId[] }>

/**
 * Owner 全局视图按事务 ID 或出错版本 ID 执行因果闭包回滚。
 * @param targetTxIdOrRecordId - 目标事务 ID 或被污染的记忆版本 ID。
 * @param signal - 请求取消信号。
 * @returns 恢复记录、受污染 ID 与待复核 ID 汇总。
 */
@Remote rollbackOwnerCausalClosure( targetTxIdOrRecordId: string, signal: AbortSignal, ): Promise<{ readonly restored: MemoryRecord[] readonly contaminatedIds: readonly MemoryId[] readonly needsReverifyIds: readonly MemoryId[] }>

/**
 * 扫描本地 `files/cards/*.md` 的外部编辑器修改（返回只读 Diff 与批量删除熔断状态）。
 * @param signal - 请求取消信号。
 * @returns 本地卡片扫描差异报告。
 */
@Remote scanLocalCardEdits(signal: AbortSignal): Promise<MemoryCardScanReport>

/**
 * 提交用户确认后的本地 Markdown 卡片修改。
 * @param diffs - 用户审阅确认的卡片差异集合。
 * @param signal - 请求取消信号。
 * @returns 实际更新、删除与跳过条数统计。
 */
@Remote commitLocalCardEdits( diffs: MemoryCardEditDiff[], signal: AbortSignal, ): Promise<{ readonly updated: number; readonly deleted: number; readonly skipped: number }>

/**
 * 读取当前根会话待确认的新整理记忆建议数量与脱敏预览。
 * @param agent - 当前选中的活跃根 Agent。
 * @param signal - 请求取消信号。
 * @returns 待处理数量与前 6 条预览文本。
 */
@Remote listPendingSubagentProposals( agent: Agent, signal: AbortSignal, ): Promise<{ readonly count: number; readonly previews: readonly { readonly id: string; readonly text: string }[] }>

/**
 * 忽略当前根会话待处理的记忆建议，不再弹出确认条。
 * @param agent - 当前选中的活跃根 Agent。
 * @param signal - 请求取消信号。
 * @returns 本次忽略的条目数量。
 */
@Remote dismissSubagentProposals( agent: Agent, signal: AbortSignal, ): Promise<{ readonly dismissed: number }>

/**
 * 手动结算当前根会话待处理的子代理提案箱 Outbox。
 * @param agent - 当前选中的活跃根 Agent。
 * @param signal - 请求取消信号。
 * @returns 已提交条目、留存草稿与放弃计数的结算结果。
 */
@Remote settleSubagentProposals( agent: Agent, signal: AbortSignal, ): Promise<{ readonly committed: MemoryRecord[]; readonly drafts: MemoryDraft[]; readonly abstained: number }>

/**
 * 桥接交互实验台 `avenlo/explain-reaction`（顿悟 aha / 困惑 confused）进入学习记忆与 FSRS-6 曲线。
 * @param agent - 当前选中的活跃根 Agent。
 * @param payload - 交互讲解反馈事件类型、主题、标题与补充细节。
 * @param signal - 请求取消信号。
 * @returns 更新的记忆条目 ID（如有）及是否转为待审草稿标记。
 */
@Remote async recordExplainReaction( agent: Agent, payload: { readonly kind: 'aha' | 'confused'; readonly topic?: string; readonly title?: string; readonly detail?: string }, signal: AbortSignal, ): Promise<{ readonly updatedRecordId?: MemoryId; readonly queuedCue: boolean }>

/**
 * 手动触发后台向量索引预热（供设置页一键预热或配置变更后执行）。
 * @param signal - 请求取消信号。
 * @returns 预热条数与是否跳过的状态。
 */
@Remote warmVectors(signal: AbortSignal): Promise<{ readonly warmed: number; readonly skipped: boolean }>

/**
 * 会话侧只读记忆健康与抗腐化审计（零模型调用，仅审计当前会话可见范围）。
 * @param agent - 当前选中的活跃根 Agent。
 * @param signal - 请求取消信号。
 * @returns 当前会话可见范围的记忆健康审计报告。
 */
@Remote async inspectHealth(agent: Agent, signal: AbortSignal): Promise<MemoryHealthReport>

/**
 * Owner 全局视角只读记忆健康与抗腐化审计（零模型调用，覆盖全库范围）。
 * @param signal - 请求取消信号。
 * @returns 全库记忆健康审计报告。
 */
@Remote async inspectOwnerHealth(signal: AbortSignal): Promise<MemoryHealthReport>

/**
 * 会话侧执行 Auto-Dream 2.0 安全维护：为重复聚类幂等暂存人工可审阅合并草稿，绝不静默删改记忆。
 * @param agent - 当前选中的活跃根 Agent。
 * @param signal - 请求取消信号。
 * @returns 实时健康报告、本次新暂存合并草稿与幂等跳过计数。
 */
@Remote async runDreamHygiene(agent: Agent, signal: AbortSignal): Promise<MemoryDreamHygieneResult>

/**
 * Owner 全局视角执行 Auto-Dream 2.0 安全维护：为全库重复聚类幂等暂存人工可审阅合并草稿。
 * @param signal - 请求取消信号。
 * @returns 实时健康报告、本次新暂存合并草稿与幂等跳过计数。
 */
@Remote async runOwnerDreamHygiene(signal: AbortSignal): Promise<MemoryDreamHygieneResult>

/**
 * 读取当前根会话的临时记忆滤镜模式与单条忽略清单（纯内存，不落盘）。
 * @param agent - 当前选中的活跃根 Agent。
 * @param signal - 请求取消信号。
 * @returns 当前会话的临时记忆策略。
 */
@Remote getSessionPolicy(agent: Agent, signal: AbortSignal): Promise<SessionMemoryPolicy>

/**
 * 切换当前根会话的临时记忆滤镜模式（`'full'` 懂我 / `'workspace'` 仅本项目 / `'incognito'` 无痕）。
 * @param agent - 当前选中的活跃根 Agent。
 * @param lens - 目标记忆滤镜模式。
 * @param signal - 请求取消信号。
 * @returns 更新后的会话临时记忆策略。
 */
@Remote setSessionLens(agent: Agent, lens: SessionMemoryLens, signal: AbortSignal): Promise<SessionMemoryPolicy>

/**
 * 仅在当前会话临时忽略指定记忆条目（不删除或修改长期记忆库真源）。
 * @param agent - 当前选中的活跃根 Agent。
 * @param id - 需要本会话临时忽略的记忆 ID。
 * @param signal - 请求取消信号。
 * @returns 更新后的会话临时记忆策略。
 */
@Remote muteRecordForSession(agent: Agent, id: MemoryId, signal: AbortSignal): Promise<SessionMemoryPolicy>

/**
 * 恢复当前会话中被临时忽略的指定记忆条目。
 * @param agent - 当前选中的活跃根 Agent。
 * @param id - 需要恢复的记忆 ID。
 * @param signal - 请求取消信号。
 * @returns 更新后的会话临时记忆策略。
 */
@Remote unmuteRecordForSession(agent: Agent, id: MemoryId, signal: AbortSignal): Promise<SessionMemoryPolicy>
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
sampleWatchThumbnail?( request: { readonly target?: string; readonly includeFrame?: boolean }, signal: AbortSignal, ): Promise<RawWatchThumbnailSample | null>

/**
 * Probe the active window and focused UI Automation element without reading password values
 * (used for lightweight post-action self-verification).
 * @param request - Optional consented target filter.
 * @param signal - Cancellation signal bounding the probe.
 * @returns Sanitized active window and focused element descriptor, or `null` when unsupported.
 */
probeFocusedElement?( request: { readonly target?: string }, signal: AbortSignal, ): Promise<FocusedElementProbe | null>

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
/**
 * Drop session tracking metadata once a root session tears down.
 * @param sessionId - Root session identity being torn down.
 */
forgetSession(sessionId: SessionId): void

/**
 * Publish a CoDrive overlay phase transition (`background` / `spotlight` / `paused`) to Ghost Spotlight & Pet HUD subscribers.
 * @param event - Sanitized CoDrive state frame.
 */
publishCoDriveState(event: CoDriveEvent): void

/**
 * Read the current `observe` and `control` privacy status for a Session.
 * @param sessionId - Target Session identifier.
 * @param signal - Request cancellation signal.
 * @returns Current privacy status snapshot.
 */
@Remote status(sessionId: string, signal: AbortSignal): ObservationUiStatus

/**
 * Stream real-time `observe` and `control` privacy status updates for a Session.
 * Emits the current status immediately, then pushes each distinct state transition until cancelled.
 * @param sessionId - Target Session identifier.
 * @param signal - Stream cancellation signal.
 * @returns Async iterable of session privacy status frames.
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
 * Immediately revoke all `observe` and `control` grants for a Session, abort any pending prompts,
 * and clear its `avenlo-observation` `pluginState` domain.
 * @param sessionId - Target Session identifier whose permissions are revoked.
 * @param signal - Request cancellation signal.
 * @returns Cleared privacy status snapshot (`active: false`).
 */
@Remote revoke(sessionId: string, signal: AbortSignal): Promise<ObservationUiStatus>

/**
 * Owner-only global panic revocation: clear `observe` and `control` permissions across ALL
 * sessions (including background sessions), wipe all `avenlo-observation` `pluginState` domains,
 * zero volatile watch keyframes, and return the refreshed {@link ObservationSettingsView}.
 * @param signal - Request cancellation signal.
 * @returns Refreshed {@link ObservationSettingsView} with zero active observation/control sessions.
 */
@Remote revokeAllGlobal(signal: AbortSignal): Promise<ObservationSettingsView>

/**
 * Owner-only global panic revocation: clear `observe` and `control` permissions across ALL
 * sessions (including background sessions) and wipe all `avenlo-observation` pluginState domains.
 * @param signal - Request cancellation signal.
 * @returns Completion once every tracked session's grants and states are cleared.
 */
@Remote revokeAll(signal: AbortSignal): Promise<void>

/**
 * Owner-only stream delivering ephemeral RAM-only R2 confirmation prompts and highlighted PNG previews
 * for `sessionId` to Web UI modals and Desktop Pet HUD.
 * @param sessionId - Target Session identifier.
 * @param signal - Stream cancellation signal.
 * @returns Async iterable of active {@link R2ConfirmationPreview} frames or `null` when idle/cleared.
 */
@Remote({ mode: 'stream' }) watchR2Prompt(sessionId: string, signal: AbortSignal): AsyncIterable<R2ConfirmationPreview | null>

/**
 * Owner-only lookup returning an active ephemeral RAM-only R2 confirmation preview by token.
 * @param sessionId - Target Session identifier.
 * @param token - Correlation token embedded in `[r2-preview:<token>]`.
 * @param signal - Request cancellation signal.
 * @returns Ephemeral {@link R2ConfirmationPreview} or `null` if expired or purged.
 */
@Remote getR2Preview(sessionId: string, token: string, signal: AbortSignal): R2ConfirmationPreview | null

/**
 * Owner-only stream broadcasting CoDrive Spotlight/Pet state transitions (`background` | `spotlight` | `paused`).
 * @param signal - Stream cancellation signal.
 * @returns Async iterable of {@link CoDriveEvent} frames.
 */
@Remote({ mode: 'stream' }) watchCoDrive(signal: AbortSignal): AsyncIterable<CoDriveEvent>

/**
 * Owner-only `< 10 ms` CoDrive hardware takeover interrupt: bumps `controlGeneration++`,
 * aborts pending worker/control execution, invokes modifier key/button release, and pauses Spotlight.
 * @param input - Optional target session and interrupt reason (`'wm_input' | 'esc' | 'panic'`).
 * @param signal - Request cancellation signal.
 * @returns Interrupt receipt with elapsed milliseconds and modifier-release status.
 */
@Remote async interruptCoDrive( input: { readonly sessionId?: string; readonly reason?: 'wm_input' | 'esc' | 'panic' }, signal: AbortSignal, ): Promise<{ readonly interrupted: true; readonly elapsedMs: number; readonly releasedModifiers: boolean }>

/**
 * Owner-only WS mux stream endpoint for `< 10 ms` CoDrive hardware takeover interrupt:
 * enforces owner principal via `this.control(signal)`, invokes {@link interruptCoDrive},
 * and yields `{ interrupted: true }`.
 * @param input - Optional target session and interrupt reason (`'wm_input' | 'esc' | 'panic'`).
 * @param signal - Stream cancellation signal.
 * @returns Single-frame async iterable confirming `{ interrupted: true }`.
 */
@Remote({ mode: 'stream' }) async *coDriveInterruptStream( input: { readonly sessionId?: string; readonly reason?: 'wm_input' | 'esc' | 'panic' }, signal: AbortSignal, ): AsyncIterable<{ readonly interrupted: true }>

/**
 * Owner-only idle worker hibernation hook disposing persistent OCR and CUA worker processes
 * when no requests are active.
 * @param signal - Request cancellation signal.
 * @returns Confirmation object `{ hibernated: true }` once idle workers are disposed.
 */
@Remote async hibernate(signal: AbortSignal): Promise<{ readonly hibernated: true }>
```

Types: [SessionId](core.md)

Source: [`packages/avenlo/observation/src/remote.ts`](../../packages/avenlo/observation/src/remote.ts)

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
 * 跨源聚合「今日简报」待兑现条目（个人待办 + 搭子承诺 + 记忆约定），已完成待办自动过滤并按紧急度去重排序。
 * @param request 可选会话身份与返回条数上限（1..10，默认 6）。
 * @param signal 当前界面请求取消信号。
 * @returns 去重后的今日待兑现条目列表，附带一键勾选所需的原始主键与版本号。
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
 * @param version 待办身份与版本。
 * @param durationMs 租约时长。
 * @param signal 当前界面请求取消信号。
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
 * Stream the committed practice boundary for an open root Session.
 * @param sessionId - Exact root Session selected by the owner.
 * @param signal - Subscription cancellation signal.
 * @returns Initial state and subsequent committed updates until cancellation.
 */
@Remote({ mode: 'stream' }) async *watchStatus(sessionId: string, signal: AbortSignal): AsyncIterable<PracticeUiStatus>

/**
 * Activate or tighten the visible root Session's protection directly from the owner UI.
 * Initial activation does not require a model turn; relaxing an active boundary still
 * goes through the controller's existing user-confirmation path.
 * @param sessionId - Exact live root Session selected by the owner.
 * @param protectedGlobs - Selected workspace directories, relative files, or relative globs the user keeps for themself.
 * @param allowGlobs - Optional workspace-relative paths or globs AI may still edit.
 * @param signal - Request and confirmation cancellation signal.
 * @returns The committed protection status.
 */
@Remote async protect( sessionId: string, protectedGlobs: string[], allowGlobs: string[] | undefined, signal: AbortSignal, ): Promise<PracticeUiStatus>

/**
 * Ask the owner to confirm release of the exact visible active boundary.
 * @param sessionId - Exact live root Session selected by the owner.
 * @param expectedUpdatedAt - Protection version shown in the header before clicking release.
 * @param signal - Request and confirmation cancellation signal.
 * @returns The committed status after user confirmation.
 */
@Remote async clear(sessionId: string, expectedUpdatedAt: string, signal: AbortSignal): Promise<PracticeUiStatus>

/**
 * Directly release the visible active boundary on an explicit owner-UI click without a second prompt.
 * @param sessionId - Exact live root Session selected by the owner.
 * @param expectedUpdatedAt - Protection version currently displayed in the owner UI.
 * @param signal - Cancellation signal.
 * @returns The committed `'free'` protection status.
 */
@Remote async clearDirect(sessionId: string, expectedUpdatedAt: string, signal: AbortSignal): Promise<PracticeUiStatus>

/**
 * Allow one normalized workspace path or glob for AI edits while preserving active core protection.
 * @param sessionId - Exact live root Session selected by the owner.
 * @param pathOrGlob - Workspace-relative file, folder, or glob to permit.
 * @param expectedUpdatedAt - Protection version currently displayed in the owner UI.
 * @param signal - Cancellation signal.
 * @returns The updated committed protection status.
 */
@Remote async grantAllowPath( sessionId: string, pathOrGlob: string, expectedUpdatedAt: string, signal: AbortSignal, ): Promise<PracticeUiStatus>

/**
 * Inspect collaboration slots (`AVENLO:HUMAN-*`, `AVENLO:AI-*`, `TODO(human)`) in one workspace file.
 * @param sessionId - Exact live root Session selected by the owner.
 * @param filePath - Relative path inside the Session workspace.
 * @param signal - Cancellation signal.
 * @returns Parsed slot summary for UI or diagnostics.
 */
@Remote async inspectSlots(sessionId: string, filePath: string, signal: AbortSignal): Promise<SlotInspectionSummary>

/**
 * Immediately revoke any active temporary AI turn lease on the root Session while keeping
 * the current `'protected-core'` boundary intact.
 * @param sessionId - Exact live root Session selected by the owner.
 * @param signal - Cancellation signal.
 * @returns Updated practice protection status with `turnLease` cleared.
 */
@Remote async revokeTurnLease(sessionId: string, signal: AbortSignal): Promise<PracticeUiStatus>

/**
 * Scan protected workspace files for pending human collaboration slots (`TODO(human)` and
 * `AVENLO:HUMAN-*`) within strict file-count and byte bounds.
 * @param sessionId - Exact live root Session selected by the owner.
 * @param signal - Cancellation signal.
 * @returns Sorted list of protected files containing pending human slots or malformed markers.
 */
@Remote async listProtectedSlots(sessionId: string, signal: AbortSignal): Promise<SlotInspectionSummary[]>
```

Source: [`packages/avenlo/practice/src/remote.ts`](../../packages/avenlo/practice/src/remote.ts)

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
'avenlo/knowledge-revision-changed'(payload: { readonly workspaceId?: string readonly libraryId?: string readonly reason: string }): void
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

Notify live consumers (such as active voice sessions and companion PersonaTree) when committed memories are forgotten, corrected, undone, or reverted.

```ts cordis-catalog
/**
 * Notify live consumers (such as active voice sessions and companion PersonaTree)
 * when committed memories are forgotten, corrected, undone, or reverted.
 * @param detail - Discriminated kind and optional affected memory IDs of the committed memory invalidation or replacement.
 * @mode emit
 */
'avenlo/memory-changed'(detail: { readonly kind: 'forget' | 'correct' | 'undo' | 'revert' readonly affectedIds?: readonly MemoryId[] }): void
```

Source: [`packages/avenlo/memory/src/index.ts`](../../packages/avenlo/memory/src/index.ts)

<a id="avenlomemory-changed--emit"></a>

#### `avenlo/memory-changed` — emit

记忆库更正、遗忘或撤销通知，用于刷新活跃 Omni 实时通话的指令上下文。

```ts cordis-catalog
/**
 * 记忆库更正、遗忘或撤销通知，用于刷新活跃 Omni 实时通话的指令上下文。
 * @mode emit
 * @param detail - 变更类型摘要。
 */
'avenlo/memory-changed'(detail: { readonly kind: string }): void
```

Source: [`packages/avenlo/voice/src/index.ts`](../../packages/avenlo/voice/src/index.ts)

<a id="avenlomemory-updated--emit"></a>

#### `avenlo/memory-updated` — emit

Notify live consumers when committed memories or ordering preferences are newly added or approved.

```ts cordis-catalog
/**
 * Notify live consumers when committed memories or ordering preferences are newly added or approved.
 * @param detail - Discriminated kind of the committed memory addition, draft approval, or preference update.
 * @mode emit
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

Broadcast when a Session's computer-observation consent changes.

```ts cordis-catalog
/**
 * Broadcast when a Session's computer-observation consent changes.
 * @param payload - Read-only observation consent metadata.
 * @mode emit
 */
'avenlo/observation-consent-changed'(payload: { readonly sessionId: string readonly controlGeneration: number readonly reason: string }): void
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

Read-only pedagogy transfer-check signal emitted by `avenlo-practice` when `'protected-core'` verification settles; consumed fail-closed to stage reviewable study drafts without mutating active memories directly.

```ts cordis-catalog
/**
 * Read-only pedagogy transfer-check signal emitted by `avenlo-practice` when `'protected-core'`
 * verification settles; consumed fail-closed to stage reviewable study drafts without mutating
 * active memories directly.
 * @param payload - Read-only transfer-check settlement event.
 * @mode emit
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
<!-- END GENERATED cordis-surface -->
