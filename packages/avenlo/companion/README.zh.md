---
description: "Avenlo 的全局人设、独立模拟心情和生理，以及会话表达姿态。"
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-companion

[English](README.md) | 中文

## 概述

一个 Host 将搭子人设、心情、生理、生活/身体记录、主观洞察与共享承诺统一持久化于唯一的权威 `node:sqlite` WAL 数据库 `$DSH_HOME/avenlo/avenlo-core.sqlite`（优先复用 `ctx.avenloCoreDb`，取代历史 `persona.json`、`mood.json`、`vitals.json` 与 `life/*.json` 多文件）。其 fiber 登记一份全局 `avenlo-companion` 域，包含有界基础人设、可见模拟成长、已回落心情及已结算生理。各根 Session 另有 `avenlo-companion-posture`。插件不另养影子记忆后端。

## 目录

- [生活与身体接口](#life-and-body-interface)
- [任务上下文](#task-context)
- [人设与模拟状态](#persona-and-simulated-state)
- [来源复用](#source-reuse)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="life-and-body-interface"></a>
## 生活与身体接口

`CompanionStore` 私有持有 `HomeLifeStore` 与 `HomeBodyStore`，底层统一落盘于 `avenlo-core.sqlite` 的规范化表（`companion_kv`、`companion_diary`、`companion_reviews`、`companion_dayplans`、`companion_rhythm_days`、`persona_insights`、`persona_insight_evidence` 以及共享 `commitments` / `commitment_tombstones`），不再读写分散的 JSON 文件；缺失行返回只读默认值，损坏负载明确报错。它们不注册独立存储服务，不复制饥饿、口渴和困倦真源。`life.ts`、`life-store.ts`、`body.ts`、`body-state.ts`、`body-store.ts` 的 JS 与声明由库构建产出；公开类型从包入口和 `./types` 导出。

认证owner界面经`lifeOverview`、`bodyOverview`或`watchLifestyle`读取，经`applyLife`、`updateBody`、`actBody`写回同一个Store。`watchLifestyle`使用官方stream Remote，产出裸`CompanionLifestyleView`；Client Resource将每帧包装成`{ok:true,value}`。成功提交后`publish→changed`重发，换月、离开页签或卸载取消流并撤回监听。日记、复盘及日程是模拟角色产物，不自动证明真实经历，不为日记增加每请求提示注入。

桌宠通过拥有者流 `watchExpression` 接收全局静默判定和模拟心情标签。该流读取同一 Store，表达状态变化后推送，界面离开或插件卸载时取消。

`CompanionPetAction` 涵盖确认完成的入睡、唤醒和喂食。Host 内部 `recordPetInteraction` 在写入前复核活动根会话，且心情与身体开关都需开启。入睡降低模拟困倦，喂食降低饥饿，唤醒更新心情和精力。

宿主提供统一的事件驱动注意力仲裁器 `AttentionArbiter`（`src/attention-arbiter.ts`，以 `ctx.avenloAttentionArbiter` 暴露并取代已删除的 `attention-gate.ts`），统一管辖环境提醒、后台 LLM 准入与合并唤醒定时器。它维护五态专注等级（`L0_CODING_FLOW`、`L1_ACTIVE_CHAT`、`L2_IDLE_TRANSITION`、`L3_DEEP_IDLE`、`DND_OR_CALL`），在 `L0_CODING_FLOW` 编码心流下执行 100% 静默（禁止一切环境主动打扰与后台 LLM 轮询），在 `acquireBackgroundLlmPermit` 中硬锁 `allowReasoningModels: false`（拒绝无法关闭思考的推理模型、施加每日默认 `12,000` Token / `12` 次硬顶并拦截 `incognito` 会话），以事件驱动的单次合并唤醒（`scheduleNextWakeup`）取代盲轮询空转，同时隔离低优陪伴提醒 `ambient`（最小间隔 12 分钟、日上限 8 次、同类 2 小时冷却并按 `[0.65, 4.0]` 自校准缩放、有界 5 条 TTL 候选池）与高优结构化升级 `escalation`（单会话上限 16 条，`panic-silent` 期间挂起并通过 `'avenlo/attention-escalation-changed'` 广播）。在根 Agent 上，`registerPersonalTodoTool`（`src/personal-todo-tool.ts`）注册 `avenlo_companion_todo`（支持 `list`/`add`/`update`/`remove`，其中 `list` 为 `planAccess: 'read'` 且并发安全，写操作执行 `expected_updated_at` 乐观锁），直接委托底层基于 `commitments` 表的共享 `avenloPetTodos` 服务而不另建存储。

`setVibePreset`（`CompanionVibePreset`：`'focus-silent' | 'quiet-companion' | 'normal-buddy' | 'chatty-clingy'`，同时暴露于 `avenloCompanion` 与 `CompanionUiRemote`）按四档氛围预设调制运行期主动度覆盖与所有已附加根会话的瞬态姿态，仅在显式切入或离开 `focus-silent` 时同步存储人设的 `silent` 开关（传 `preserveSilent: true` 时保留原值），并广播 `'avenlo/silent-changed'` 与 `'avenlo/companion-updated'`。`teachingStyle`（`CompanionTeachingStyle`：`'balanced' | 'analogy-first' | 'hands-on-lab' | 'concise-direct'`）持久化在 `companion_kv` 中，经 `avenloCompanion.teachingStyle()` 与 `setTeachingStyle()` 读写并驱动教学上下文自适应。`recordVoiceCommitment`（`src/voice-commitment.ts`）在遵循静默与 `promiseEnabled` 门控的前提下将通话挂断沉淀的口头约定写入统一的 `commitments` 表（`kind = 'promise'`）并在 `commitment_tombstones` 维护因果水位线墓碑，执行 `(callId, normalizedText)` 跨状态幂等去重、四门结构化意图匹配（`daySlot`/`periodSlot`/`clockSlot` 显式时间槽冲突、极性与生命周期对立、趋向补语冲突、严格核心词干相等或 1–2 字中文动宾倒装旋转）以及 10 分钟近期结算窗口（`RECENT_VOICE_RESOLUTION_WINDOW_MS`）内的因果水位线防复活拦截（僵尸复活率 `0.00%`）。

用户生成请求经`enqueueGeneration`进入选定原根Session的官方`followup`队列，由原逻辑模型调用`avenlo_companion_life`或`avenlo_companion_body`。模型不取得owner写权限；跨来源替换必须有真实UI请求的一次性授权、精确claimed回合及目标锁内CAS。入队回执不代表保存，实际工具提交后才推送新资源帧。角色工具仅返回当前会话与owner-ui来源，凭据模式命中的旧资料报告排除数量；合法角色自述可以读写。人类直接修改和模型写入共用父队列，模型执行时重查开关；不接自动调度、私有生成模型或新Loop。

life/body不加入`CompanionSnapshot`或plugin-state，保留原域16KiB上限与现有Session/Loop。沿用[dsh-dafeiyu-home MIT归属](THIRD_PARTY_NOTICES.md)，只适配原件字段、确定性逻辑与DSH接线，不搬QQ/NapCat、私有ChatEngine或旧SDK。

<a id="task-context"></a>
## 任务上下文

CompanionStore 打开时向两个私有子存储传入同一初始化时间。生活记录缺失时在 SQLite 事务内保存 09 点醒、01 点睡的作息与首次今天/明天的九段日程，最后写入 `companion_kv` 中的 `life-settings` 键作为完成标记。重试保留已存在产物，完成后重开沿用原日期。身体配置缺失时保存 28 天周期、5 天经期及 0 天波动，起点为首次本地日期往前 11 天，并填写状态说明与常驻表达提示。已有记录及明确空值继续读取，普通读取和 watch 保持只读。内置日程及作息来源为 builtin-default，可供根会话读取及替换，其他来源仍按原权限过滤。

已领取的生成任务通过`avenlo-companion:task`提供任务资料。该provider使用官方required runtime-context，按确切live根Agent和已领取请求筛选，每step及overflow重试现读同一CompanionStore。普通人设、心情、基础生理及近期记忆沿用各自已有投影。

`context.ts`统一日期范围、来源过滤和呈现。生活get支持date/period/offset/limit，作息时段也按offset/limit续读。单日日程支持itemOffset/itemLimit，显式日期读取完整合法hint；省略查询参数时返回原近期视图。显式日期按日、ISO周或自然月取数，使用范围末日读取日程快照。日程和明日任务附目标日前七天最多五份安全计划及逐日续读入口；周/月任务优先已有目标复盘，并按过滤后的日期报告资料覆盖与缺失。作息生成采用目标日所在ISO周。当前身体单独带capturedAt和实际采集日，config中包含经过保留检查的note、alwaysPrompt和当天有效的extraPrompt。

同一Session活跃任务资料的单次完整投影上限24KiB，JSON中的bodies保存去重后的身体快照，tasks通过bodyRef引用。超预算呈现保留请求身份、说明和分页信息，并明确标记截断。必要骨架超限时抛错。上下文读取保持只读，数据拥有者仍为CompanionStore。官方Session会保留已追加的历史快照，整个消息历史的token用量另由正常上下文预算和压缩处理。

生成写入票据有效期15分钟，投影标记available、consumed或expired。排队超期仍保留只读资料，领取后持续到当前turn结束；全部保留任务合计上限32。消费或超期后的写入拒绝。生成目标在该turn内始终要求原票据；合入生成回合的真人生活指令经操作类别核验后可执行独立操作。该核验采用保守的中英文指令模式。官方队列steer同身份同内容重插保留登记，编辑正文不继承授权。丢弃、结束、Agent销毁及插件卸载清理相应登记。拥有者通过 `enqueueStyleTrial` 使用所选主会话的模型和已保存人设临时试说。结果直接返回设置卡片，试说不调用工具，也不追加到会话历史。

owner通过`readDayPlan`按日期读取同一Store的完整日程，提交`expected`基线后在文件锁内比较；旧调用仅能无基线创建空目标。日记更正比较原正文、日期和心情，冲突保留盘上值。读取缺失日期返回null。

当前任务provider限定根会话。官方fork的完成回合历史仍可能包含过去的runtime-context快照，当前投影与继承历史分别保留其来源和时点。

伴侣治理会限制独立启动的子代理使用伴侣、桌宠、QQ、微件和语音工具。继承父会话上下文的子代理保留原有工具注册，其中包括父会话尚未完成首轮时创建的分叉。恢复 Agent 或重载插件时，从子会话保存的启动描述中恢复提供方信息。

<a id="persona-and-simulated-state"></a>
## 人设与模拟状态

插件启动时，完整匹配旧内置空白模板（Avenlo、空背景、原始口吻、成长开启且无条目）的档案会在现有预算内校验后，于 `companion_kv` 中原子升级为“大肥鱼”默认值并发布当前状态。自定义名、背景、口吻、成长开关或条目会使该匹配失效。用户刻意配置成与完整旧模板完全相同的值，也会被此规则识别。

首次初始化人设记录时使用内置“大肥鱼”背景、完整自定义口吻和三条初始模拟成长，来源标记为插件内置设定。背景包含虚拟小屋及温和、好奇、略俏皮的性格，用户可编辑。口吻默认简短中文、适度调侃和可爱表达，开启语气词与自嘲。成长按 maxGrowthEntries 截取，仍受完整状态预算检查，重开读取已存身份与时间。已有记录继续读取用户自定义值及明确清空的字段。

基础人设变更走 CompanionHost 与官方 userQuestions，展示新旧字段和全局影响；只有「应用」提交，取消、跳过、仅文字保留原文件。锁内重验展示版本。风格支持 swear_words、filler、self_mock；省略保留。无提供方不能静默修改。

成长默认开启，旧文件缺 growthEnabled 也按 true 读取，明确 false 保留。总开关只归用户 Remote；模型工具只支持根回合内 add/edit/remove，并要求当前自有用户 source_seq，不能 enable/disable。多输入缺参错误提供有界本回合来源，供模型明确指定后重试。关闭后保留附录、不投影且拒绝新增；附录低于基础人设，不变成事实记忆。默认保存12/可见8，可分别配置1–30/1–12。

成长追加/编辑检查来源原话及后续取消；明确拒绝保留时不写入。凭据、口令和有限识别的用户事实不能伪装成模拟成长，删除仍可执行。不要求模拟表达特征与用户原话逐字相等，也不声称完备识别任意事实改写。

`persona-tree.ts` 在成长记录之上构建 DualMem 主观洞察流（`stream: 'subjective_insight'`，持久化于 `persona_insights` 并经 `persona_insight_evidence` 关联）与可溯源三层 PersonaTree（`evidence -> pattern -> trait`），单节点最多锚定 8 条客观 `avenlo-memory` ID（`buildPersonaTree`、`queryPersonaTree`、`reconcileGrowthWithMemoryChange`）。除 `memories` 表上的 SQLite 级联触发器（`trg_memories_cascade_persona_evidence_update` 与 `trg_memories_cascade_persona_evidence_delete`，在记忆删除或失效时保证 `0%` 孤儿洞察）外，宿主还在运行期监听 `'avenlo/memory-changed'` 并在 `avenloMemoryContext` 挂载后执行幂等启动对账（`src/index-runtime-helpers.ts` 中的 `reconcileStartupMemoryEvidence`，调用 `classifyMemoryIds` / `hasLiveMemory`，在已一致或记忆库未就绪时保持零写盘），自动降权或标记依赖节点状态（`grounded`、`needs_review`、`demoted`）；同时 `quantizeCompanionSnapshotForPluginState` 从 `pluginState` 的 `growth` 中过滤 `subjective_insight`，使其仅经 `<companion_expression>` 投影。

设置页发起的成长请求进入所选根会话，原主模型通过成长工具最多追加三条模拟特征。回执带请求、会话、回合、来源序号和仍保留的条目修订。选择全量演化时依次处理最多32个已打开的根会话，每个会话使用自己的记录与主模型，总共保留三次提议配额，逐个报告结果。

心情是落盘的全局状态：标签、energy/warmth/calm、原因、事件时间与 lastSource。首次 lastSource 为 null；真实写入自增 Store eventNo，记录真实根 Session，不借用 Session seq。写入持锁读取盘上最新值、先回落再应用事件并提交。读取不推进 updatedAt。基线为(0.5,0.3,0.5)：dt=min(max(0,now-updatedAt),86400000)，各维 baseline+(stored-baseline)*2^(-dt/21600000)，夹到[0,1]。三维差均小于.02或到24h时标签回「平静」，原因明确为时间回落。每个 agent/request attempt（含同 step overflow 重试）在官方 refreshContext 前重新取样；取样后 prepareCall 可能还有异步等待。

生理作为独立 `vitals` 记录保存在 `companion_kv` 中：hunger/thirst/sleepiness 三维均在 [0,1]，另有事件时间和 lastSource。缺字段使用固定默认值，记录损坏拒绝打开。读取返回带 simulated: true、label 和有界 hints 的已结算副本，不推进落盘事件时间或来源。Store 的全部快照、get 工具及 CompanionUiRemote.current 都带此字段；wire 字段可选以兼容旧消费者。生理不读写心情轴、人设或记忆。

时间结算最多24小时，昼夜时钟同样封顶。饥饿、口渴与困倦前六小时使用原件速率与清醒累积（被动困倦封顶 0.92、睡前晚间单调攀升不反向提神，并在晨起时段平滑回落），之后三项均以两小时半衰期追随当日的昼夜节律锚点（与初始化同一曲线）；困倦映射和节律跟随属于Avenlo适配。不设定时器、文本检测或睡着状态；饥渴和困倦不拒绝、延迟或缩短任务。

显式 avenlo_companion_vitals 事件和确认完成的桌宠入睡、喂食会修改落盘值。ate使饥饿减.22，drank使口渴减.55，slept使困倦减.35，stayed_up使困倦加.05，结果夹到[0,1]。可选额外 delta 仅允许这三维，须为有限数且在[-.25,.25]。slept下降复用原件夜间醒来的数值，原文本事件处理器对睡觉和熬夜反而都加困倦。写入持锁读取最新盘值、先结算，记录真实根Session及下一个Store eventNo，验证完整域后原子提交。用户吃饭、偏好与健康陈述都不是搭子生理事件。

姿态是根Session的简短标签及可选约束。attach/detach只处理姿态，不重置全局心情或生理。心情/生理/姿态工具检查确切live根Agent。子任务经未修改的官方平面看见全局人设、成长、心情和生理，不能写这些状态。用户[搭子页与记忆簿](../../client/ui-avenlo-memory/README.zh.md)读取同一Store并控制成长，不发送模型请求。globalCurrent无须Agent，返回人设及已结算全局状态、不含姿态，检查取消和插件生命周期；原current会话读取及全部写要求保持不变。

maxSnapshotBytes 默认16384、可下调至512。人设/心情/生理按完整 global 条目及未来24小时的结算计字节，六个数值轴各预留26字节，姿态按完整 Session 条目计；超限在提交或发布前拒绝，不在组装时截断。卸载等待排队写入完成。

认证owner界面的savePersona及全局成长操作无需Session。用户查看人设新旧值后确认保存，Store锁内重验该基础版本。成长增改共享原模型工具的保留检查，来源由Host标记为用户界面输入。非owner、缺少invocation、取消及卸载拒绝这些用户写接口；不登记模型工具、不放松原根会话和确认规则。名称/设定/风格及成长保存在 `persona` 键中，心情与生理在 `companion_kv` 中独立保存。

<a id="source-reuse"></a>
## 来源复用

风格、成长排序、数值心情、生理、周期、日记/复盘、承诺及作息/日程字段与确定性逻辑来自固定dsh-dafeiyu-home@1.3.4，[MIT归属及适配说明](THIRD_PARTY_NOTICES.md)保留。Avenlo接管持久化、来源核验、时间与DSH工具/Remote接线，不搬QQ/NapCat、参考IO、ChatEngine、私有生成或后台学习。事实记忆仍由avenlo-memory拥有。

-----

<a id="model-experience"></a>
## 模型体验

### 人设与当前表达

#### 模型看到什么

既有 `plugin-state:current` required runtime-context provider 向存活根 Agent 投影量化后的全局 `avenlo-companion` 域（以及根会话自身的 `avenlo-companion-posture`）。每个已安装根 Agent 在自身 `agent.ctx` 作用域内注册 `plugin-state:current` 影子上下文：非无痕会话原样透传全局 `<current_plugin_state>`（零全局 `pluginState` 重写、零跨会话 KV-Cache 击穿），仅在 `readMemorySessionLens` 为 `'incognito'` 时通过 `redactIncognitoCompanionPluginStateText` 将本会话可见的 `avenlo-companion` `value.growth` 脱敏为 `[]`。此外，`src/index.ts` 为根 Agent 注册两段静态 `systemPrompt.section`（`COMPANION_PERSONA_STATIC_SECTION_NAME` = `'avenlo-companion:persona-static'`，order 235；以及 `'avenlo-companion:tutoring-affect-guide'`，order 350，均为 `interpolate: false`）与三项 required `systemPrompt.context`（`'avenlo-companion:tutoring-affect'`，order 238，投影 `teachingStyle` 与近期学习微轨迹；`'avenlo-companion:expression'`，order 239，投影心情、模拟日常、桌宠余韵、脱敏桌面脉冲、关系阶段与主观洞察；以及 `'avenlo-companion:task'`，order 240，投影已领取生成任务资料）。在 `'incognito'` 滤镜下，`'avenlo-companion:expression'` 同时剥离 `subjectiveInsights`、`sharedMemoryCount`、`duePromises` 与 `relationship`，`avenlo_companion_get` 将返回的 `persona.growth` 与 `current.growth` 置为 `[]`，`avenlo_companion_life`（`action: 'get'`）将可见日记、复盘与承诺严格限定为当前 `agent.session.id`。花括号原样保留。

#### Token 影响

状态域和任务资料分别受字节上限约束，活跃任务资料上限24KiB。实际token数量取决于所用模型，任务资料随当前请求参与上下文预算。

#### KV Cache 影响

静态人设与教学边界文本置于低序 `systemPrompt.section` 以常驻系统前缀缓存。针对动态的 `avenlo-companion:expression` 与 `avenlo-companion:tutoring-affect`，`CompanionContextCache`（`kv-cache-shield.ts`）将紧急状态键（静默开关、人设/心情/生活修订号、`teachingStyle`）与受 30 分钟粗分桶及 20 分钟冻结冷却窗保护的环境漂移分离（可通过 `contextCacheTelemetry()` 观测）。在被动 `agent/request` 重采样与常规状态发布（如高频轻桌宠互动）期间，`quantizeCompanionSnapshotForPluginState` 将连续心情与生理浮点量化到 `0.01`，且 `floatDriftOnly` 在离散结构（`zeroCompanionContinuousFloats`）未跃迁且未显式传入 `forcePluginState: true`（仅 `avenlo_companion_mood`、`avenlo_companion_vitals` 显式工具写入强制刷新）时跳过覆写全局 `pluginState`，阻断连续浮点漂移引发的跨会话 KV-Cache 击穿。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 心情、生理与成长是模拟，不证明用户情绪、健康或真实事件。姿态随根会话释放，不作持久任务历史。
- SQLite WAL 事务在 `avenlo-core.sqlite` 内串行化并发写入，但不承诺跨进程热更新。提交前取消防止写入，提交后保留真实状态。
- 无入口标记的 /plan/SDK 来源不能静默追加成长，请使用已核实的用户对话入口。可信 Host 代码不在 fiber 防护范围内。
- 语音、桌宠渲染、真实模型及 Windows/Electron 另行验收。
- 日程剩余子项通过itemOffset/itemLimit续读；完整任务投影仍受24KiB上限约束。任务上下文及Remote的当前验证状态见项目工作记录。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
