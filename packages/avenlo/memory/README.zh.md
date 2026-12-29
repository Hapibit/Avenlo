---
description: "Avenlo 的范围化记忆、回合内演化与有界近期要点。"
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-memory

[English](README.md) | 中文

## 概述

一个 Host 通过 `dshHomePath` 拥有唯一的权威 `node:sqlite` WAL 数据库 `$DSH_HOME/avenlo/avenlo-core.sqlite`（经 `ctx.avenloCoreDb` 共享给同级 Avenlo 插件），取代历史 `memories.json`、`recent.json`、`cues.json` 以及副库 `episodic.sqlite` / `memory-budget.sqlite` / `memory-vectors.sqlite`。记忆默认直接生效；可选谨慎模式先留草稿。三类归属保持 `user_fact`、`ai_background`、`shared_experience`。知识库仍由原拥有者管理，搭子与桌宠的领域表共存于同一核心 SQLite 数据库中。

## 目录

- [所有权与写入](#ownership-and-writes)
- [近期要点](#recent-events)
- [来源复用](#source-reuse)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="ownership-and-writes"></a>
## 所有权与写入

全局用户管理通过同一Store的认证owner RPC进行，不需要Agent或选中Session。管理可读整库，记录仍保留模型使用范围。Host生成owner-ui来源，记录操作身份与用户直接输入，nature固定reported，不伪造Session或转录序号；近期要点仍要求真实会话来源。模型工具及MemoryView保持原限制，owner方法不成为模型工具。

用户写入先由Host保存精确快照，只提交一次性ID；敏感、范围、草稿等确认在管理页展示该预览，客户端owner/confirmed/source字段不能授权。锁内提交拒绝库内容变化、官方成员关系变化、到期、取消和重放；备份I/O后、首次业务原子写入前再验准入。无变化读取和未命中召回不写回、不升级旧库。

所有长期事实、草稿、审批、演化审计、近期要点、偏好、海马体线索、墓碑、操作日志、派生运行时/向量索引、情景 FTS 事件及记忆预算账本均存放在 `avenlo-core.sqlite` 的规范化表中（启用 `PRAGMA journal_mode = WAL`、`foreign_keys = ON`、`busy_timeout = 5000`）。SQLite 级联触发器（`trg_memories_cascade_persona_evidence_update` 与 `trg_memories_cascade_persona_evidence_delete`）在记忆删除或失效时自动物理清理 `persona_insight_evidence` 及孤儿 `persona_insights` 行（孤儿率 `0%`）。`files/cards/**/*.md` 下的 Markdown 卡片降级为单向只读导出，绝不反向覆盖 SQLite 真源，导出失败不影响已提交的 SQLite 事务。统一的 `todo` / `promise` / `prospective` 承诺记录存放在共享的 `commitments` 与 `commitment_tombstones` 表中，通过因果水位线不变量阻止迟到写入复活已完结条目。

remember/correct 对文字等价事实去重，取代明确目标或有限识别的同类事实，合并明确互补目标。取代使派生事实失效；忘记新值不会复活旧行。事实与演化审计在同一 SQLite 事务中原子提交。撤销创建新版本并重映射受影响派生链；并发更改或已经忘记的结果拒绝陈旧撤销。

有限匹配支持「我/用户」「喜欢/偏好」的完整等价、同对象偏好正反更正、称呼与明确当前住所；同一时间和行动的完整计划可列出全部任务来补充合并。不同时间、行动或范围不自动归并，不推断未表达的任务。默认写入与谨慎批准复用同一提交；每次提交都检查实际失效闭包之外的同槽现状，包括显式指定目标的写入，同批互斥草稿整批失败，不悄悄覆盖新现状。冲突按能否共同可见判断：global与任意较窄范围冲突，当前view内session/workspace也共同检查；不同会话的私有条目不互伤。自动选更正目标仍限同一scope。撤销复用这套冲突检查，无冲突仍通过新版本恢复。来源确认、手动编辑或范围变更均不能绕过谨慎模式。

称呼、个人偏好默认 global，项目事实与已核实经历采用官方 workspaceRegistry 的当前工作区。没有工作区或内容属于临时近况时，默认仅限会话；显式选择 workspace 时缺失成员身份会失败。SDK-minimal 不按 cwd 推定成员身份。检索和用户列表按当前范围过滤。expiresAt 严格使用 ISO UTC；到期后仅留历史。模型召回更新 lastUsedAt/useCount，用户查看不增加用量。

范围分类无需工作区身份。显式将项目内容提升为 global 时需要确认。到期读取按当前时间和当前版本的定向历史依赖判定，全部到期项仍按各自范围结算。合并来源保留外部依赖。撤销后恢复的独立分支不继承仅由被撤销版本引入的依赖。

缺少可选范围/用量字段时按 global、无到期、零次数、lastUsedAt=createdAt 读取；缺少演化/谨慎字段时按空审计、谨慎关闭读取。非法字段上抛，不清空库数据。密钥、密码、口令、证件及银行卡等在草稿、长期或近期写入前拒绝；其他敏感内容先确认。

模型工具在分句匹配前检查已核验源全文与候选；Host在确认前、Store各写入口在提交前再次检查。明确标签检查覆盖括号说明、无冒号凭据值、标签后的保留动词、PIN/护照及分组卡号，普通技术话题仍可保存。源全文通过非持久的 verifiedSourceText 调用参数传递，不是模型参数或文件字段；直接用户输入未提取时以正文自身为源。不提供确认后保存凭据的路径。

敏感保留检查同时覆盖实际保存的正文与 source.detail，包括有界识别的“我有糖尿病”“我有高血压”等陈述；未保存的原话本身不额外触卡。卡片展示这两项、范围和显式或自动解析的演化引用；目标在确认前固定，等待中新出现的自动目标须重新操作。保留许可不能使谨慎草稿生效，也不自动紧接第二张批准卡；敏感共享要点复用原分享卡。草稿审批在出卡前按当前 view 校验更正、合并与派生引用，另一 Session 不能借全局草稿取得私有旧值。省略view时，审批和忘记仅允许global条目及引用；可信内部按ID读取的语义保留。

Host 用 source_seq 绑定当前 Session 自有原生用户输入；仅一条合格输入或多轮对话本轮只有唯一合格输入时可省；同回合存在多条需消歧输入时，缺参错误返回最近最多8条会话来源（`source_refs`）供模型明确指定后重试，不静默猜测。直接授权还要求 owner 标记、当前工具所属回合及本地安全门禁校验：owner user-rpc 标记或带有 `voice-final` 的最终语音转写（及受控核验的 Omni ASR 原文）；内部语音交接仍为 `avenlo-voice`（只读兼容历史 `dsh-livevoice`），不具直接授权资格。运行时 context、继承或外会话序号拒绝。没有入口标记的 user 消息（包括 /plan）不能证明真人授权，须确认；SDK/ACP 同受此限。否定保存也不能写成草稿。基础人设、含糊删除和升为 global 继续走官方 userQuestions；模型自报 approved 无效。

用户侧 avenloMemory Remote 通过[记忆簿](../../client/ui-avenlo-memory/README.zh.md)操作同一 Store：手动记下、更正、忘记、改范围、撤销演化、读取脱敏摘要与谨慎开关，并在对话内提供一键撤销芯片作为人类兜底；已核验的桌宠输入统一进入主 `Session`（通过 `avenloPetPresence` 核验 `avenlo-pet` 来源），历史隔离线索键 `avenlo-pet:<petId>` 仍独立存放且绝不占用主会话序号空间。会话侧与 Owner 全局备份导入分别采用强类型边界契约 `MemoryBackupImportInput`（`importMemory`）与 `MemoryOwnerBackupImportInput`（`importOwnerMemory`），在 Host 严格边界校验下完整保留元数据（`domain`、`kind`、`topic`、`tags`、`pinned`、`expiresAt`），且 Owner 导入要求显式合法作用域而不静默升格为 `global`。可选草稿处理每条一道单选；跳过或仅文字保留草稿。

记住、更正、草稿和近期工具在守住密钥/证件、拒写手势、问句/假言、陌生注入词、未知技术实体/姓名编造与同主题极性反转等硬安全红线的前提下，允许云端模型进行合理的自然语义归纳、跨语种总结与自然更正；同时保留精确子句、否定词与 C++ 等技术标识的快速通道。「请记住，」「记住：」可用；「取消这次」「取消吧」等整行手势及后续输入会阻止保存；「刚才那条」只定位本 Session 自有输入形成的唯一最近事实，不能指向其他会话更新的全局条目。海马体 0-Token 环形线索缓冲（`memory_cues` 表）在手动整理、压缩提示或睡前做梦时复用当前会话模型单飞提取，并保持未通过校验或失败线索不被误标记。

只读演化投影附undone标记，在私有过滤与分页前按完整审计计算。标记不暴露隐藏的撤销记录，只表示已发生撤销，不保证其他撤销前提成立；持久format1审计不保存该字段。

### 健康维护、FSRS 学习复习与多 Agent 桥接

- **本地健康审计（`memory-health.ts`）**：`inspectMemoryHealth` 执行零 LLM 的确定性本地审计，输出 0–100 综合健康分与评级（`healthy`、`attention`、`rot_risk`）、重复聚类、同槽与双语正反极性冲突、待复核条目、抗腐化候选（低保持率与陈旧会话条目，豁免置顶/不变量/已掌握条目）、第三层主题目录，以及基于检索效用历史标记的低可靠性程序性条目 `flakyProcedures`。
- **Auto-Dream 2.0 安全维护（`dream-hygiene.ts`）**：`runDreamHygieneStaging` 消费健康审计的重复聚类，在通过同作用域/同类别与凭据安全校验后，100% 幂等地暂存可人工审阅的合并草稿（默认上限 3 条，钳制在 1–5），绝不静默删除或覆写用户记忆，并汇总诊断性的 `flakyProceduralIds`。
- **第三层主题索引（`avenlo_memory_index`）**：基于 `memory-index-dir.ts` 的只读并发安全工具，按 `domain`/`topic` 返回结构化主题桶、条数、关键词提示及高层健康计数，便于 `chat` 根 Agent 在调用 `avenlo_memory_search` 前先了解记忆覆盖面。
- **FSRS-6 学习复习（`fsrs.ts`、`avenlo_memory_study_review`）**：以 21 参数 FSRS-6 DSR 幂律遗忘模型追踪学习域（`domain: 'study'`、`kind: 'mistake' | 'weak_concept'`）条目。`avenlo_memory_study_review` 仅允许基于用户最新一轮真实作答（`source_seq`）提交 `1`（Again）至 `4`（Easy）评分，且至少经历 2 次跨间隔（`>= 20 h`）复测并达到 `stabilityDays >= 21` 才晋升 `mastered`。
- **双时态 PPR、二跳冲突闭包、程序性技能蒸馏、MemRL Q 值重排与预设静态工具冻结（`validity.ts`、`experience.ts`、`store-recall.ts`、`runtime-db.ts`）**：`runBipartitePPR` 按 `validFrom`/`validTo` 有效时间窗裁剪过期边（`isRecordValidAtTime`），事实替代时沿二跳因果依赖传播将下游受影响记录标记为 `stale_suspect` 且不改写用户置顶条目。`distillProceduralSkill` 提炼结构化成功/失败程序性规则（含触发条件、步骤护栏与反模式），`rerankProceduralCandidatesWithQValue` 基于历史检索效用执行 MemRL 二阶段 Q 值重排。在 `agent/created` 时根 Agent 按 `agent.session.header.agentPreset` 静态冻结工具表：`standard` 和 `super-agent` 注册三个核心记忆工具（`avenlo_memory_search`、`avenlo_memory_remember`、`avenlo_memory_correct`），并通过 `avenlo_memory_experience` 保存已核验的工具执行经验。`chat` 注册全部十个记忆工具。
- **子代理治理桥接（`subagent-bridge.ts`）**：采用对称根会话守卫 `isLiveNonSubagentRoot` 与双沿血缘上溯 `resolveRootSessionId`。委托子代理无法直改 `memories` 表、无法调用根会话长期记忆工具且不弹出审批卡；独立 `spawn`/队友子代理（`inheritedEventCount === 0`）在 `agent/pre-step` 获得最小权限只读 `<workspace_memory_readonly>` 快照（上限 2048 字节，仅含当前工作区非敏感约定/决策/踩坑/参考及非学习反馈，按 `projectedIds` 支持精准 `<memory_invalidation>`）与只追加提案箱工具 `avenlo_memory_propose`（拒绝凭据与拒写指令，接触外部非受信工具或中继时 Fail-Closed 标记 `taintedByExternal` 为 `T3_UNTRUSTED` 而非 `T2_CONSOLIDATED`，待同根兄弟子代理空闲后由根会话 Lead-Gate 结算仲裁）。

程序性恢复卡使用有长度上限的失败摘要，来源于同一已完成回合中发生在成功调用之前的工具失败。记忆服务先检查原始诊断文本，再缩短摘要，并按 UTF-8 字节数限制技能字段的长度。

<a id="recent-events"></a>
## 近期要点

唯一近窗 context 为 avenlo-memory:recent，order230、required、interpolate:false，只给 live 根 Agent，完整 UTF-8 上限 4096 字节，按三段保底预算组合 `<recent_memory>`、`<core_memory>`（含置顶、工作区、用户事实及重要共同经历/AI 背景）与纯本地预召回 `<recalled_memory>`，单条超长按预算截断不整段归零。要点保留来源与记忆关联；共享要点先取得分享选择；不可信来源的会话内要点也须确认。事实失效与同源清理移除关联近期内容及旧版复制项；用户已接受同源保守清理，可能连带移除同一输入中的独立事件。来源仍在正文时去重；压缩只标记已有要点来源，不自动从正文生成摘要。实时语音投影 `avenloMemoryContext.renderForSession` 在 1200 字符上限内按 UTF-8 字节预算输出语音摘要与近期要点，不重复拼接 `<core_memory>`。

复制只认规范化全文相等；显式 memoryIds 和同源关联仍保留。先有近窗、后形成长期事实时，同源或全文旧副本也随更正/取代失效，不影响不同来源的无关要点。忘记合并结果会追溯全部历史来源并清理旧近窗；撤销拆回的独立分支保持分离。近期引用对历史来源的覆盖用于关联/清理，新版本 ID 不能让已取代的旧正文重新生效。

<a id="source-reuse"></a>
## 来源复用

固定版本的 slow-stack/mneme 源码提供 BM25 排序、向量序列化及 SQLite 元数据、混合排序与结构化回执。事实存储和权限仍由 Avenlo 管理。适配细节及 MIT 归属见[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

-----

<a id="model-experience"></a>
## 模型体验

### 近期上下文与检索

#### 模型看到什么

根逻辑模型在官方 runtime-context 用户消息（`avenlo-memory:recent`）中看到 `<recent_memory>`。在 `agent/pre-step` 阶段，存活根 Agent 还会按需获得增量 `<memory_invalidation>` 与 `<memory_update>` 差量通知（保护前缀缓存而不改写前文 `<core_memory>`）、当轮预召回 `<recalled_memory>`，以及检测到复习意图时的 `<study_review_due>`（插在 `skill-invocation` 消息之前）。长期事实按范围和到期过滤后经 `avenlo_memory_index` 与有界 `avenlo_memory_search` 进入。委托子代理不能直接修改 `memories` 表或调用根会话长期记忆工具；通过 `subagent-bridge.ts`，独立子代理在 `agent/pre-step` 接收最小权限只读 `<workspace_memory_readonly>` 快照（撤权时仅下发定向 `<memory_invalidation>`）并获得只追加提案工具 `avenlo_memory_propose` 交由主会话 Lead-Gate 结算，官方 fork 则沿用复制的父会话历史且不重复注入快照。

#### Token 影响

近窗按字节限长。检索默认5、最多20条现状。空白返回空结果，草稿、到期、失效和越范围的条目不进入召回。`Config` 支持热切换的 `embeddingMode`、本机环回 `localEmbedding`、`bailianEmbedding`、通用 OpenAI 兼容 `remoteEmbedding`（支持 `authorizeGlobal`、`authorizeSession`、`workspaceIds` 三域显式授权）与 `recallStrategy`（`'model-first' | 'embedding-only' | 'lexical'`，默认 `'model-first'`，与设置页及 web-app bundle 一致）；配置嵌入后支持混合召回，未配置或不可用时报告实际词法模式。`runtime-db.ts` 将移植的 Mneme SQLite 向量索引（按记录修订和模型指纹跨重启复用、可删除重建，不存正文与授权）与内存有界 2-hop 二分图 Personalized PageRank（`runBipartitePPR`，默认 `alpha = 0.55`，抑制邻接超过 48 的超级实体噪声）结合。`retrieval-harness.ts` 在可重建 SQLite `meta.memo_harness_state` 中持久化 MemoHarness 反馈自校准状态，按全局及 `project`、`study`、`daily` 三域独立调优有界阈值（`lexicalNoiseRatio`、`pprMinScore`、`recommendedLimit`、`listwiseTriggerCount`，单域累计满 3 次观测后经 `inferRecallQueryDomain` 与 `resolveHarnessKnobsForDomain` 独立生效），结合拉普拉斯平滑贝叶斯可靠度乘子（`[0.72, 1.38]`）与回合后采纳归因（`computeAdoptedMemoryIds`，核对回复文本与工具参数中的词法、中文二元组、主题和标签重叠）。计划模式不写索引、校准反馈或使用量。检索和变更工具提供结构化回执，沿用原渲染文字。

#### KV Cache 影响

不重写系统头。官方 refresh 每次 attempt（含 overflow 重试）重投影保留要点，旧快照可被压缩覆盖；会话中途新增或撤销的核心记忆通过 `agent/pre-step` 追加增量 `<memory_update>` / `<memory_invalidation>`，不改写此前已缓存的 `<core_memory>`；长期演化不另注册 context。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 有限规则无法理解任意改写；含糊或不支持的指令拒绝或询问。Host 与问答提供方是可信代码，不防恶意插件。
- SQLite WAL 配合 `BEGIN IMMEDIATE` 事务串行化并发写入，并在 `avenlo-core.sqlite` 内原子提交长期失效、近期清理、墓碑记录与人格洞察级联触发器。单向只读 Markdown 卡片导出在核心事务外执行，导出失败会被隔离，不影响已提交的数据库状态。不保证跨进程热更新。会话记忆透镜（`full` / `workspace` / `incognito`）持久化到 `memory_meta`，同一会话重开后恢复；单项会话忽略列表仅驻留本次运行。
- 取消在原子提交前有效；提交后保留真实事实和审计，即使官方工具响应随后变为取消。停止不等于回滚。
- 逻辑忘记排除未来检索和近期投影，不清除审计历史、原 Session 或已发送的远端上下文。
- 真实模型、浏览器/设备交互和安装包另行验收。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
