# Avenlo 当前工作记录

长度例外：本文件集中保留当前授权、完整AV验收表、B类未解决项及历史切片证据。当前任务位于顶部，历史记录保留原时间和来源以支持复查。

桌宠消息与待办：用户澄清消息卡片优先在宠物上方，普通文字卡片宽度上限410像素，图片保留原尺寸。个人待办现由桌宠与搭子页面共用同一Host存储，两页面前台可见且未编辑时每5秒刷新；坏文件拒绝覆盖，旧版本编辑或删除会冲突并保留草稿。到期提醒候选代码使用同机租约、10秒显示回执后确认以及阿里云TTS播放回执；同一Client的通话开始会取消语音。用户于2026-11-16明确要求不要禁用工具，模型侧 `avenlo_companion_todo` 的 `add/update/remove` 已开放并复用同一 `avenloPetTodos` 存储，仅在用户明确要求时操作；搭子页此前用 `Reflect.get(ctx.remote,'avenloPet')` 访问可选命名空间会在生产代理抛错，已改为 `ctx.get('remote.avenloPet')`，待办页签不再崩溃。其他Client/Host的通话状态尚无共享的空闲证明；真实窗口、跨进程完整投递、阿里云合成和设备播放尚未验收。

碎碎念：旧手动路径实际写入Session的反例已复现；候选改为不追加Session的临时生成，输入或前台工作取消在途请求，自动功能默认关闭，开启后随机60–180分钟（可调整）并使用同机租约。当前仅读所属Session表面最后最多64个节点内的最多4条用户角色文字，不读取助手或工具内容；角色标签本身不证明真人来源。长期记忆因跨Host撤权后缓存新鲜度未证明而关闭；非DeepSeek或未显式支持临时调用的模型可能不可用。真实模型及桌面展示尚未验收。

本轮构建与检查：单包Typert从源码生成成功；语音Host/Client配置分离以避免Host引入Client，相关定向类型检查通过。Session、pet、Agent Loop、LLM、DeepSeek、memory、companion Host及语音、桌宠和搭子Client与Desktop源码制品分别构建成功；最终十一文件285项离线测试及待办锁/调度16项通过（合成数据，jsdom媒体播放未实现）。Terra最终复审核对待办版本/租约与受限上下文读取，未发现限定范围内新的阻断项；跨Client语音状态等已知缺口仍在。OCR规则已定点读取，全仓预览因现有大量未提交文件未完成。未重启用户正在使用的程序，未运行真实模型、阿里云或设备验收，未完成整个仓库正式构建及安装包检查。

记忆顺序实验：三个隔离用例表明，跨模型调用持有记忆文件锁会使另一个Host的撤权在现有2秒锁等待后失败，并可因回调重入造成等待；另一方面，临时请求对取消先返回不等于底层已停止，立即放锁不能证明撤权先于迟到发送。实验未访问真实记忆或模型，长期记忆继续失败关闭，需单独设计可确认的请求发送与撤权协调。

## 当前施工：六项内核缺口复核与修复（2026-11-16）

用户本轮授权按已复现证据修复四项内核问题，并对PTC规划切换、Workflow清理停止两项风险先构造反例再定性；不提交、不推送、不安装依赖、不调用真实模型/语音/付费服务、不读取凭据或用户私有数据。工作树既有修改全部保留；按独立文件所有权分派多个写入代理，主线程负责差异核对、合并与最终验证。当前会话的Agent路由不提供 Terra，未伪称使用 Terra/max。

- **requestId 领取窗口重复执行（已修复）**：`SessionCommandController` 原先只查 inbox 待处理项和已写入的 `user/message`；消息被 `claim` 后、写入前两处都查不到。现在控制器订阅 `agent/inbox/claimed`，按 Host root 共享、以 live Session 为键记录已领取 requestId，并在 `turn/end`、提交 `user/message`、`session/disposed` 时清除；`hasPromptRequest` 同时检查该运行态集合。另修复 fork 子会话误用父历史：已提交扫描通过 `session.isOwnSeq()` 限定子 Session 自有事件，父 requestId 不会吞掉子输入；并补多控制器共享领取窗口、Goal 票据只暂存一次、并发 twin、拒绝/取消/完成后重试、fork 子会话等回归。跨进程重开时运行态集合为空；已领取未提交的消息本就不会落盘，重试会被接受，已完成 ID 仍从日志去重。该保证不是跨重启完全幂等。
- **旧 runtime-context 快照污染（已修复）**：请求组装现在只保留 `deriveMessages()` 中最新一条 `runtime-context`，历史事件仍完整保留，不删改用户消息；状态更新、清除、多域、每步、overflow重试、provider卸载和 fork 子会话均只发送最新状态。压缩摘要器回放输入也过滤 loop 自有的 `runtime-context`，避免把旧状态写进 checkpoint；选区、shadowedSeqs、token 计价和 Session 事件不变。测试扩展到 11 项并改用原始 text block 断言（原先 JSON 字符串负向断言空转），覆盖 OLD→NEW→清除、多域、用户同文消息不被过滤、顺序/身份、fork 子状态、同一步重试、压缩前后和 provider 卸载。原始日志、导出、其他 `deriveMessages()` 消费者及既有历史摘要仍可能含旧值；未声称已擦除已发送数据。
- **Job 结果先消费后丢失（已修复）**：`JobRegistry` 新增 `stageRead`／`ackRead`／`releaseRead` 兼容接口，Local 注册器暂存游标与 result；`job_output` 在 `tools/result` 后等待真实 `tool/result` 事件落盘才 ack，失败、阻断、取消、append 抛错或插件卸载时 release，重试可重读同一结果。ack 只消费 stage 快照，之后到达的字节保留到下一次消费；并发暂存拒绝，`drop`/disposal 清理未决 token。回归覆盖完成后重试、append 前仍暂存、append 抛错后重试、成功后只交付一次、release 后重读、并发暂存和游标裁剪。该契约是新增可选接口，默认实现保持旧注册器立即消费语义；PTC 嵌套/无持久 append 的调用只能在 `tools/result` 提交，真实进程/所有宿主读取路径未验。
- **Workflow 普通阶段失败不可见（已修复）**：新增可选 `stageFailures`，在 `parallel()`／`pipeline()` 普通异常转为 null 时计数，不混入 `agentActivity`，也不把脚本过滤 null 判为整体失败；PTC 引擎在正常/错误结算时总是报告（含0），终止且无法观察时省略；取消结果若已观察计数则携带。结果文本、foreground/background 作业详情和 `workflow/end` 均携带；后台 `run.dispose()` 拒绝计入 `cleanupFailures`，不再被静默吞掉。回归覆盖 pipeline 过滤 null、parallel+pipeline 计数、真实 child failure 计数为0、取消携带、畸形计数、正常完成、工具渲染和后台 job。
- **PTC 规划切换（已复现并修复）**：真实 Node 逐调用进程在 `workspace-write` 下写入 started 标记后，提交 `plan/mode active`；修复前程序继续执行并写出 `after-plan.txt`，修复后运行被中止且文件不存在。`NodePtcRuntime` 以 global session 事件监听按 Session 跟踪 live run，在 `plan/mode` active 提交时中止；不改 sandbox、不声称 OS 沙箱绕过。持久 REPL 同一事件清空保留变量；无 Session 身份、其他 Session、inactive 值、启动前竞争、空闲内核和 runtime disposal 均有回归（12项）。规划切换排队到下一次 durable 提交时生效；排队中的意图本身不会中止当前程序，这是本运行时无法观察的边界。真实宿主 UI 未验。
- **Workflow 清理失败仍报全部停止（已复现并修复）**：`JobOutcome`／`JobView`／`job/settled` 新增可选 `cleanupFailures`；workflow producer 把宿主观察到的子清理失败带入 Job，`isProducerReportedForStop` 对 `workflow` Job 要求显式报告且为0，报告大于0、缺失、NaN或负数都失败关闭，因此 `stopOwnedWork` 返回 `session/stop-unconfirmed`，不再以 `ownedStopped: true` 冒充全部停止。新增真实 LocalJobRegistry 清理回执回归和停止事务回归。停止仍只证明 Job 终态与生产者兑现，不证明 OS 进程、句柄或外部副作用已释放；清理失败会删除子记录，孤儿身份不可恢复；旧版 workflow 失败 Job 缺少 cleanup 字段时会被保守判为未确认。
- **验证**：最终合并回归 34 文件 897 项全部通过（exit 0，66.62s），覆盖 requestId、Goal、Agent Loop、plugin-state、compaction-basic、jobs 全目录、workflow 全目录和 PTC 规划中止；其中 jobs 204、workflow 237、compaction+plugin-state 164、PTC 12。`pnpm run typecheck` 5门 exit 0（57.73s）；`build:artifacts` 7门 exit 0（73.32s）；`build:check` 2门 exit 0（22.92s）。`session-controller` 整目录 1025通过/1跳过/1失败，失败为既有客户端用例 `session.client.spec.ts:626`（重复 session/cancel，未改文件、单独复现）。真实模型、真实语音、浏览器、Electron窗口和安装包未验。
- **接口与文档**：新增 `JobReadStage`、`JobRegistry.stageRead/ackRead/releaseRead`、`JobOutcome.cleanupFailures`、`JobView.cleanupFailures`、`WorkflowResult.stageFailures`，均为可选或向后兼容扩展；已更新 jobs/workflow/workflow-ptc/tool-workflow/session-controller/agent-loop/plan-mode/ptc-runtime-node/compaction-basic 中英README、类型JSDoc与 docs/subsystems 的 JobView/JobOutcome/JobSettledData/WorkflowResult 粘贴块，并重录了本轮 8 组 README 翻译配对哈希。`test:docs` 仍失败：6 个既有 type-equiv 漂移（Agent/PreparedLlmCall/Session/ToolDefinition/ToolGuard/TypertGateway）、若干既有 Summary/Model Experience/CRLF/翻译配对问题；本轮的 WorkflowResult 与 Job 类型漂移已消除。

## 当前施工：五项运行缺口（2026-11-15）

用户要求解决上轮列出的模型路由、规划与停止、Goal续行、Workflow结果和Shell回滚问题。维持DSH原生Loop、Session格式及MessageSourceMap；不访问真实模型或用户数据，不新增第三方依赖。下述方案和停止范围已由用户确认，不把施工中的改动当成验收完成。

本轮已完成：Bash／PowerShell在任务注册、前台移除、后台卸载及注入作用域被重入处置时，尽力恢复前台工具并清理已经登记的后台工具；清理或恢复失败时保留本层观察到的错误。三路Terra的只读审查提供反例，其中PowerShell的卸载失败与重入残留均先复现为失败再修复；恢复后可重新加载任务注册表。Workflow工具的`meta`和`phases` schema不再声明接受实际会拒绝的额外字段，`args`仍允许额外字段；工具参数错误码从`META_INVALID`变为`INVALID_ARGS`，已补双语升级指南。非空字符串仍由既有引擎校验，不能称schema已覆盖全部约束。

本轮验证：PowerShell与Workflow共4文件160项通过（exit 0），见[定向回归](.artifacts/native-prompts-20261115/main/reliability-final-regression.log)；Windows下官方Bash用例按上游配置跳过，另用内存中的Cordis组合检查Bash五种故障和重载（exit 0），不等同真实Bash进程测试。三包定向TypeScript检查、tsdown库构建、定向oxlint、工具目录检查与双语升级指南检查均exit 0。离线`teaching-task-policy`快照刷新和回放各1项通过；只更新workflow工具schema，系统提示和Session JSONL与备份相同。未调用真实模型、启动产品服务、修改用户数据、提交或推送。

2026-11-15用户确认：Workflow模型路由采用下述方案A，规划模式限制为可确认只读的调用（未知副作用失败关闭）；明确停止时选择方案B，停止**本会话全部活动工作**，允许影响同会话以前仍在运行的任务，其他会话和单纯打断语音不受影响；Goal续轮与Workflow结果采用下述方案A。保留待处理用户输入与其他Session；无法确认停止的工作不得报已停止。这些是已确认的施工边界，不代表实现或验收完成。

用户复查后再次要求立即修复。当前分工：Goal与网页来源、Plan提示及继承、停止与真实工作反馈分别负责独占文件；主会话处理Loop停止唤醒、生成协议和集成验证。维护期间停止后旧输入误唤醒已先复现再修复，Loop三文件159项通过；Plan两文件90项和单包类型检查通过，Goal/停止的跨包接线及真实入口仍在回归。旧构建、旧截图、子代理自评均不是当前版本验收。

后续核对：用户明确要求本轮后续子代理统一使用Terra，已按最新要求接续。Goal三包离线回归185项、Gateway 48项和Session Controller进程内入口16项通过；这些不是已认证网页或真实模型验收。Terra复查发现，公开`browserPeer`可由同进程插件直接传给`Gateway.invoke`，当前判定不能证明请求经过网页认证；工作反馈也可能使本轮合法Web凭据失效，自动轮Goal结果可能因同步重入返回旧版本。重复停止旧子任务的反例已复现，相关修复及集成验证仍在进行。官方Typert生成、完整类型检查和交付入口未完成。

新的有效证据：Goal工作反馈和自动轮重入的真实调用链反例先失败、后定向通过；当前源码的Goal三文件共203项通过（exit 0）。停止事务的最终版本完整文件195项通过（exit 0）。隔离Loader反例以临时目录证明，父规划期间可新建独立preset子任务，已有子任务的三个写操作实际创建了文件（4失败、4通过，exit 1）；修复候选已写，尚待回归。

操作事故：一次子代理未按指定的`node`入口而运行`pnpm exec`，触发全部376个workspace的依赖处理和postinstall，随后Vitest因不支持`--minWorkers`而未执行用例。日志显示`Packages: +3 -9`、`downloaded 0`；`pnpm-lock.yaml`、`node_modules/.modules.yaml`被更新，内层DSH的`config.worktree`与dsh-hooks被同步。原工作树和依赖本来已有修改，缺少紧邻事发前的完整快照，不能推断所有逐项差异，也未擅自回退、删除或再次安装。日志见[dsh/.artifacts/plan-isolation-20261115/red-candidate-01.log](dsh/.artifacts/plan-isolation-20261115/red-candidate-01.log)。依赖变化前的回归不能自动作为事故后的最终集成证据。

最新检查点：隔离Loader下Plan回归12项、既有Plan回归90项通过；Job本地注册器118项通过。已复现并修复异常Job终态误报、同步重入第二次停止漏捕获和误取消后续工作，最终停止文件203项通过（均exit 0，离线合成任务）。用户确认网页来源及Job只读核验方案后，网页来源的真实隔离HTTP反例已复现：Gateway与Session/Goal分别有3项把直接调用误认为已认证网页；认证正例和其他对照通过。Connection/Gateway生产修复正在进行，真实浏览器、模型、类型检查及正式Typert生成尚未完成。Plan期间先前已在运行的PTC程序和独立子preset的只读工具呈现有源码风险，尚未经真实路径复现，不能算作已修或声称已失效。

当前中间证据：Workflow未授权显式模型路由在真实本地Session／子代理组合中先复现、后拒绝；该组合回归11项及同名覆盖／并发、注册失败回滚反例通过，正式Loader与真实模型未验。Plan原先允许未分类写操作、同名替换绕过、PTC运行中切换错误均已复现；加入实际执行定义核验和组装前切换后，离线Loop／fake PTC单文件10项通过，子孙只读、停止和失败清理仍在施工。Goal无决议误续及迟到决议反例已复现并局部转绿；driver全文件首次回归为54通过、14失败，正在逐项核对旧测试前提及实际缺陷。网页消息凭据已接源码，真实Gateway的owner/non-owner/跨Agent/去重定向通过；编辑／撤回测试的未修改对照未通过，不能称整个入口验证完成。Workflow活动统计、迟到调用与清理异常修复后，guest／Host／工具三文件137项通过，真实PTC定向测试通过；正式完整组合与真实模型仍未验。这些均为中间证据。

用户质疑测试合理性后，独立Terra按官方源码逐项核对14项：多项旧测试期待没有决议也持续到轮次上限，需在具体测试响应中明确提交并验证continue，不可给全局fixture自动补决定；热装、revision竞态、checkpoint与retry各有独立覆盖，不机械删除。已确认Goal拒绝预检后真人队列可能无人唤醒、伪造user可从旧resume路径绕过、子任务通知可能被误认成人类输入；这些是实际机制问题，不靠修改测试消除。Gateway一次对照测试错误假设同一turn领取多个next-turn，现按源码逐轮验证。`round:0`曾是旧Session格式中的Goal变更，官方v1→v2迁移会转换为`goal/change`事件和plugin来源；当前live Goal轮次为正，旧测试构造的无change的round 0消息与当前投影约定冲突，保留历史迁移并核对测试目的，不能把它当作从不存在的格式。

本地OCR委派清单列出509项，当前6个相关源码／测试文件按规则和实际差异审阅，其余按范围或默认规则跳过；第三方及其他AI工作保留原状。

### 2026-11-15 独立只读复审与文档同步（当前）

5路独立只读核查覆盖系统提示／教学、规划、Session/Goal/Workflow、Shell/网页/Job、测试与事故五个方向；本轮未运行测试、构建或模型；复审阶段未改运行逻辑，随后同步文档/提示，并为生成器补齐 JSDoc 注释（仅注释）与生成器映射。

- 数字核对：Plan 12+90、Goal 61+79+63=203、停止整文件203、Gateway+Session 77、Connection 108、票据9项，均与 `.artifacts/plan-isolation-20261115/`、`.artifacts/goal-repair-20261115/` 日志一致；其中“203”是停止测试整文件项数，不是203条停止断言。
- 证据时效缺口：Plan/Goal测试早于21:05依赖写入；Stop 203项早于 `jobs-local/src/index.ts` 22:33的改动；Connection 108项早于22:15的测试改动；票据9项仍有效。
- 依赖事故：`red-candidate-01.log` 的mtime为20:16，而锁文件／`.modules.yaml`／`config.worktree`／dsh-hooks的mtime为21:05:29-32，说明至少还有一次未记录的安装；`+3/-9` 的具体包无法确认，未做frozen install；不得擅自清理或回滚。
- 生成与类型：全仓 host/client 聚合类型检查与 `build:check` 已 exit 0（2026-11-16，证据见 `.artifacts/docs-repair-20261115/host-aggregate-final.log`、`client-aggregate-final.log`、`build-check-final.log`）。JSDoc completeness 177处已补齐（仅注释；桌宠/companion 修改已获用户确认）；`gen-cordis-api` 通过并生成127个产物，`gen-tool-catalog`、`gen-doc-graphs` 均fresh。新增 `docs/subsystems/avenlo-services(.zh).md` 承载 pet/companion/memory 服务面，`pluginState` 归入 `core.md`，`working-directory/*` 归入 `working-directory.md`；`api-catalog.ts`、session/goal/system-prompt 等生成区已刷新，滞后标注已移除。
- 规划残余风险：已运行的PTC程序仍可通过Node子进程直接读写文件，规划模式不改sandbox；`tool-agent-team` 的观察类工具（`list_agents`／`wait_agent`／`team_task_list`／`team_task_get`）已声明只读，创建、发消息、中断与任务变更仍被拒绝；`web_search`／`web_fetch`／`skill`、`read_image`、MCP 资源读取、`get_goal`、legacy `list_agents`／`list_subagent_models` 也已声明只读，规划期可用。规划提示已在base与standard/ptc/cordis修正为“工具面可能变化、子代理运行时继承”；plan-mode/core-tools README及session-controller/ui-subagent文档已同步。
- Goal／停止残余：非Web入口不能创建／恢复Goal或清hold；被 `suppressCompletionWake` 的Job完成通知可能被Goal当成新输入而误暂缓（推断，未复现）；JobId复用与wake抑制竞态未测。
- 结论：方向符合已确认范围，但复杂度和未验证项超出可交付状态；本轮不升级AV-01至AV-14中的任何验收状态。
- 文档同步（2026-11-15/16）：已更新本文件、`docs/architecture(.zh).md`、四个包README中英配对、base与三个预设提示、`docs/tool-catalog(.zh).md`、`docs/subsystems/README(.zh).md` 与新增 `avenlo-services` 页面；移除三处滞后标注；三套生成器 `--check` 通过，12组相关中英配对检查通过，`git diff --check` 通过。未运行构建／测试／模型；生成器脚本与源码 JSDoc 有改动，运行逻辑未改。证据日志在 `.artifacts/docs-repair-20261115/`。

### 2026-11-16 比赛向内核优化：教学帮助级别与规划只读研究

外网检索不可用（WebSearch、DuckDuckGo、WebFetch 均被环境拦截），按规则未擅自调用 Tavily；依据改为本地权威材料：Claude Code learning-mode 提取、旧学习项目《帮助分级与独立证据》、现有产品要求。未引入强制 TODO(human)、固定行数、学习账本或新状态。

- 教学：`packages/core/system-prompt/src/teaching-policy.ts` 第2条加入五级帮助链（复述目标/约束 → 概念提示 → 定位/下一步 → 局部示例 → 完整实现，只在用户请求或确实卡住时升级）、worked example→用户改/扩展、熟练/明确要答案时跳过脚手架；反馈条补具体对错、可观察下一步、不以追问/小测验代替帮助。`teaching-policy.spec.ts` 7项exit0；`teaching-task-policy` 快照 refresh/replay 各1项exit0。
- 规划：`web_search`／`web_fetch`／`skill` 声明 `planAccess: 'read'`，规划期可查资料/加载技能；未改guard，写入/未分类/PTC仍拒绝。web/skill的 `declares read-only plan access` 各1项exit0；tool-web整文件通过；tool-skill整文件6项失败是测试环境读取了 `~/.dsh/skills` 的89个真实技能，与本次声明无关。
- 定向tsc：system-prompt/tool-web/tool-skill/plan-mode exit0；`git diff --check` exit0。
- 未验证：真实模型是否遵循新教学级别、真实浏览器/Electron、规划期实际web/skill网络调用（只验证声明+通用read guard）；快照为离线keyless。`tool-agent-team` 仍无 `planAccess`，规划期全拒。

### CR-ORCH-ROUTE：Workflow模型选择（方案A已确认，施工中）

现状：普通subagent使用会话级开关和精确白名单，Workflow的`agent()`覆盖路径未执行同等校验。方案A：在现有`SubagentModelSelectionConfig`服务上提供随scope和Session安装／卸载的运行态授权引用；Workflow启动时捕获当前会话与当前预设有效策略，调用现有合并、白名单和LLM路由预检，校验通过后才创建子任务。不选模型时继续继承；显式选择时允许从父路由补齐缺项，补齐后的完整路由仍必须获授权；缺策略、缺基线或预检失败时拒绝，不能静默回退。沿用现有Session事件与设置，不新增持久真源、Loop或Session格式；需新增内部服务接口、类型依赖及现有包的文档／回归。自定义workflow-only或未启用模型选择的预设将不能显式覆盖。运行中的workflow持有启动时有效授权，取消和provider变更须重新检查；既有禁用Session未写策略事件时在预设重组后可能重新采样设置，须与原工具实际策略一致，不能无证据声称跨重组绝对冻结。

备选方案B：在通用`startActivation`入口强制所有调用者的覆盖；覆盖面更广，但必须先区分可信部署默认与模型提供的覆盖，涉及更大核心接口和调用方迁移。推荐A先堵已确认的Workflow入口，不声称未来新增入口自动受控。单独provider/model补齐比一律要求成对更兼容现有脚本，代价是需要核验后端默认路由；不能核验时拒绝。

### CR-ORCH-STOP：规划只读与停止范围（规划只读及停止方案B已确认，施工中）

现状：plan-mode只是提示；fresh/fork子任务、PTC或工具自身注册不能仅靠提示保障只读。普通Session取消只请求当前回合停止，已发布子任务与后台Job可能继续；现有`drainDescendants`属于永久封闭根Agent的teardown，不能直接用作可继续聊天的停止。

规划模式候选：沿用既有`plan/mode`与工具执行guard，在根／子Agent及PTC实际调用处限制文件修改和外部副作用，对无法证明只读的能力失败关闭；保留已批准后的退出时序。需核对工具能力和自定义插件，未知能力可能在规划期不可用，不把文件sandbox等同于网络／GUI只读。

显式停止候选A：精确停止**当前任务树**及其产生的活动子任务／Job，保留其他Session、已有无关后台工作和待处理用户输入；需要可信的运行态任务归属、停止栅栏与迟到结果处理，无法确认归属的工作应报告未确认而非误称停止。用户选择方案B：停止本Session所有活动工作，可能停止同会话较早且无关的后台工作。语音“打断发声”与显式停止任务分别处理；等待用户贡献不是取消。仍须核对可信Session归属和迟到结果，不能通过停止其他Session或无归属任务冒充完成。

Job失败回执（用户已确认，已实施，待完整验收）：生产者`done`正常兑现后可返回`failed`，但注册表也会把拒绝或强制结算记成`failed`；现有停止检查一概报未确认。用户同意在既有JobRegistry增加按精确Job和Session查询生产者兑现事实的非持久只读接口，只有正常兑现才按现有合同确认，异常或无证据仍报未确认；它不是对物理资源释放的绝对证明。同一SessionId下前后Agent的活动Job均在停止范围内。另发现极小概率的已删除Job ID复用可能混淆当前`captured/late`去重；现有事件没有稳定代际，精确原子取消可能需要额外接口，先核对并保守报告，不能把已确认的只读查询当成这个问题也已修复。实现位于`jobs-local/src/index.ts`的`isProducerReportedForStop`／`suppressCompletionWake`与新增`completion.ts`，测试见118+71+9项；仍不证明OS资源释放，JobId复用与wake抑制竞态未验。

发现的独立显示风险（待验证／方案未确认）：子会话执行器按精确live owner继承父Plan，现有UI却读取只随子Session日志推进的raw plan投影；父Plan改变时子日志不变，界面可能与当前实际权限不一致。不能用父Session ID猜owner、伪造子seq或向子日志写父Plan镜像。候选是在既有Session control上注册非持久的有效Plan派生视图并使用独立修订与重连基线；涉及公共流接口与UI，尚未实施，也不能用fake测试冒充真实窗口验证。本轮未实施，仍为待确认。

### CR-ORCH-GOAL：旧Goal与未收集结果（方案A已确认，施工中）

普通人类消息目前只让Goal暂时排队，空闲后旧`active + armed`目标仍可能续轮；消息来源本身不能证明用户是闲聊、改目标还是要求暂缓。候选A：由现有主模型按当前请求提交继续／让出／等待的结构化决定，决定缺失时暂不发下一自动轮；等待只影响依赖用户贡献的续轮，已授权的独立工作继续。可复用active+disarmed，不把等待默认为durable paused；需新增工具动作或等价信号及短暂运行态决策栅栏，模型漏判可能使目标暂缓。候选B：继续仅靠现有提示和Goal工具，无接口变化，但不能保证停止误续。桌宠／语音输入必须核对可信用户身份，不能把所有插件来源自动提升为用户授权。

来源缺口：当前Web消息和搭子内部生成消息都可写成`source.kind === 'user'`，部分还带形同真实请求的`rpcId`；仅凭持久消息字段无法证明真人入口。用户已确认先接网页：在已有Goal服务中保存仅供宿主签发的短暂接纳凭据，限定经过认证的Web Session Remote入口，将确切Agent实例、消息身份及内容绑定，入队失败或编辑撤回时失效；插件自行`followup`不能取得凭据，重启后旧凭据不恢复。现有实现只核验公开的`browserPeer`身份与活动Gateway调用，同进程插件能借公开`Gateway.invoke`直接使用该Peer，因此尚不能证明请求经过HTTP认证；进程内测试不能代表已认证网页验收。SDK、语音和桌宠须分别接入可信入口，当前由其他AI施工的语音／桌宠不擅动；未证明来源时不能借模型恢复授权，用户显式Goal控件仍可使用。

网页来源修正（用户已确认，已实施，待完整验收）：仅在Connection实际HTTP路由通过`admit`后，为精确请求及Peer签发一次性短暂能力，经bridge和内部RPC交给Gateway；Gateway只为此路径登记可供Goal接纳的活动调用，取消、结束或重放失效。直接`Gateway.invoke`和`createSharedFetchHandler`仅凭公开Peer不能取得该能力。须保持普通Remote调用兼容，并检验并发、取消、Electron转发及webworker直连路径：后者没有HTTP入口，用户同意暂不自动取得网页Goal资格。此方案需扩展Connection/Gateway内部契约及认证测试；进程内任意恶意JS与具体真人操作仍不在此机制的证明范围。实现位于`rpc-host.ts`：仅在admit后为browserPeer HTTP路径签票，Gateway以`isActiveBrowserInvocation`／Goal以`hasWebPromptAdmission`绑定；普通聊天与direct/shared-fetch仍可用但不得Goal资格；WebWorker、真实浏览器与Electron未验。

内部工作反馈（方案A已由用户确认，施工中）：真实子代理进度／结算和后台Job结算也进入inbox，若一律当成未知真人请求，会错误暂停已获准的独立工作；若只信消息kind，又可被仿造。既有SubagentManager在实际发送窗口持有精确activation、目标Agent和消息的一次性证明；JobRegistry在真实settled事件分发期间核验精确Job／owner及官方一致的通知内容，Goal仅读取这些短暂证明。它们只表示工作反馈，不授权创建、修改或恢复Goal；失败时保守暂停，现有人工控制仍可用。需要扩展既有manager／JobRegistry内部接口并共享Job通知的规范生成逻辑，不新增服务或持久格式，也不构成同进程恶意插件沙箱。真实producer/序列化和错误路径仍须验证。

Workflow子任务失败后可被脚本处理或恢复，也可被丢弃；当前`completed`只证明脚本返回。候选A：按每个已受理调用记录可观察的失败／未完成事实，并在清理后向调用方呈现，不擅自断言失败是否已处理；需扩展既有结果契约并处理取消、未发布与异常统计。候选B：任何失败直接判整次失败，简单但会误伤已恢复任务。推荐A，仍需明确结果字段、消费者和兼容性后实施。

## 当前施工：教学与任务提示优化（2026-11-14）

### 2026-11-15 测试有效性复查与提示修正（当前）

用户授权多路检查此前新增的测试，删除无用部分并继续优化。三路Terra分别核对Profile／预设、Headless／快照和已改官方测试；按真实覆盖判断，不因旧快照失败而删除。三份新增测试都保留了独有覆盖，因此没有认定整份文件无用。

- 删除重复的Profile模板用例、合并重复教学用例，移除冗余和不能证明上下文行为的断言；SDK原有测试不再复制整段前缀，改查配置形态。修正排序及section筛选的假通过，保留complete、required context、作用域、卸载与provider变化检查。此前SDK-minimal旧断言已更新为实际覆盖表达式；原始失败证据见 `test-audit-baseline.log`。
- 原 `packages/bundle/base/tests/native-headless-prompt.spec.ts` 是有用的真实CLI/Loader检查，但错误地依赖单测入口未保证构建的产物；已迁至 `apps/cli/tests/profiles/headless/tests/native-headless-prompt.expected.e2e.ts`。检查改为基于实际隔离overlay与最终组合确认回放路线及真实Provider禁用；这不是网络隔离证明。
- 保留 `teaching-task-policy` 回放场景，用离线replay刷新后复验通过。仅系统提示与工具schema两个expected文件变化，原始Session JSONL和配置文件哈希未变；改前备份位于 `.artifacts/native-prompts-20261115/test-audit-before/`。
- 生产提示继续修正：九个Profile／预设允许用户请求虚构或模拟背景，同时区分真实用户事实、AI经历和共同经历；Web minimal首句改为通用助手，覆盖上轮“保留旧首句”的实现记录。教学规则正文未改。
- Bash／PowerShell只在当前可见工具定义属于本插件时输出对应结果提示，修复作用域内同名工具覆盖后仍给出旧格式指导。复现原问题后，内存组合检查覆盖正常、同名覆盖、Job切换、PTC和卸载；注册异常检查覆盖无遗留注册。Workflow描述区分普通阶段异常与致命基础设施错误。
- 验证：相关单测19文件340项通过；Headless构建后检查1项通过；离线快照刷新、回放各1项通过；shell包与workflow包tsc和库构建通过。Windows按上游规则不运行Bash官方单测；同名覆盖在内存组合中验证，不等于真实Bash进程验收。真实模型行为、运行中用户预设及窗口未验证。
- 仍待处理：Workflow模型／提供方选择的执行时授权、规划期子任务只读与整树停止都不是单靠提示即可保证；shell在Job注册异常时的旧回滚路径经静态审查仍有缺口，未在本轮改权限或执行机制。

### 2026-11-15 原生提示续改与 Terra 复核（上轮；快照及同名提示问题已在上节处理）

用户指出上轮误把测试和局部前缀当成完整交付，要求继续修改DSH生产提示、并用Terra多路复核。继续沿用已确认教学规则，本轮未修改教学正文，也未新增或修改测试文件。实际变更与前像保存在 `.artifacts/native-prompts-20261115/followup-before/`。

- Base及Web standard/PTC/Cordis的现有规划提示：按需追踪入口、调用与数据流；规划时向子任务明确只读要求。四个Web预设补充停止／中断处理；standard、PTC和Cordis采用通用助手工作身份，minimal保留原始首句并补充对话／学习／非编程支持。用户人格仍由原有提供方决定。
- `packages/goal/tool-goal/src/index.ts`：普通长任务不强制创建持久Goal；继续请求须指向当前Goal，区分状态和剩余轮次；把自动轮次的阻塞阈值与用户直接要求区分。相应system section和工具schema均已调整。
- `packages/workflow/tool-workflow/src/index.ts`：跟踪输入与阶段结果，避免把失败或缺项过滤成完成；澄清`agent()`失败的null可传到后续阶段，阶段元数据不选择模型路由，覆盖模型／提供方须获授权。调整system section和工具schema，未修改执行器。
- `packages/shell/tool-bash/src/index.ts`与`tool-pwsh/src/index.ts`：提示按作用域内工具可见性输出；区分Native文本标记与PTC结构化结果，检查后台、超时及可选sandbox结果。相关包README及生成工具目录已同步。
- 离线复核：10文件239项既有回归通过；四包tsc与库构建通过，模型提示通过真实Cordis组装检查；禁用真实提供方的CLI/Loader请求中已观察到Goal与Workflow新正文，规划模式开启／关闭的组装检查通过。工具目录生成校验、五组双语配对和定向oxlint通过。
- **未关闭：**现有`teaching-task-policy`离线快照回放因Goal／Workflow schema仍是旧预期而失败（exit 1）；未修改快照，见 `.artifacts/native-prompts-20261115/main/final-snapshot-replay.log`。模型实际遵循效果、运行中应用和用户保存的预设未验证；工作树保留其余WIP。一次tsdown workspace过滤未命中、exit 1，随后按包编译构建通过。
- 复核发现的机制边界：plan-mode对子任务只读没有执行器强制；Workflow模型／提供方覆盖未见与subagent模型选择设置相同的执行时校验；已armed的旧Goal可能继续调度；同名工具在子作用域覆盖时仍可能继承Shell提示。这些仅记录为待处理，不把提示词当成硬权限控制。

参考资料：本地六个Claude Code公开提取片段与第三方仓库固定提交 `7aca957f5570d857e4bfdd8e9df28cb4f06ca3e5` 字节一致；2026-11-15核对时其README及[官方发布页](https://github.com/anthropics/claude-code/releases/tag/v2.1.325)均标记2.1.325。[Anthropic文档](https://code.claude.com/docs/en/settings#change-a-setting)说明默认系统提示未公开；不同片段各有版本和生效条件，不宣称完整照搬或性能提升。

### 2026-11-15 原生系统提示重写（上轮；范围由上节纠正）

用户纠正：直接修改DSH原有系统提示，并要求多路实施；不能用新增通用任务section代替原提示修改。三路分别负责Profile、Web预设及原生委派文本，Terra独立核对；主会话整合。继续保留已确认的教学正文与恢复机制，不新增服务、状态或权限，不改Loop、Session格式、压缩或plugin-state。

- 五个随包Profile（web-app、headless、sdk-app、acp-app、sdk-minimal）及Web四个预设（standard、ptc、cordis、minimal）的原有persona前缀已重写；三处原有规划段落与三条原生子代理提示同步修改。指令覆盖语义与上下文理解、授权内行动、必要完整修改、用户贡献的依赖边界、取消与证据报告。保留PTC/Cordis工具约束、正式规划审批、minimal的complete及SDK环境覆盖语义，不新增工具。
- 已撤下上一轮的`agent:task-policy`额外section及其order；教学文本不因这次迁移重写。任务策略现在直接位于原始Profile/预设值。上文“人格”是既有DSH配置入口名称，不将Profile工作身份当作搭子人格真源。
- Terra发现固定“DSH”自称会与搭子人格冲突、预设覆盖部署前缀后遗漏部分规则、minimal缺少教学与required-context组合验证；均以反例测试修正。保留原生SDK自定义/空字符串覆盖，不往覆盖值后追加隐形指令。
- 基线19文件332项通过；原前缀、身份/覆盖、清理旧section及委派文案分别记录RED→GREEN。整合回归28文件385项通过、exit0，涵盖真实Persona/SystemPrompt组装、complete、required-context、压缩/裁剪及原生委派/规划。原始命令和输出见[当前证据目录](.artifacts/native-prompts-20261115/main/)。
- 新增原生Headless进程检查，经公开CLI/Loader启动真正随包默认前缀，不套快照套件的自定义persona覆盖；离线replay捕获的请求包含原生新前缀与教学，无额外任务section。该检查已计入上述385项。它不是付费模型行为评估；Web真实窗口与运行中用户配置未验证。
- `system-prompt`及`tool-subagent`包级tsc与库构建exit0。教学快照使用禁用真实提供方的官方lib回放路径刷新、再无写回回放，各1项通过、exit0，见`snapshot-refresh.log`/`snapshot-replay.log`。该套件自带persona覆盖，不用于证明原生默认前缀；原生前缀由上条独立CLI检查证明。历史Web/SDK录制不批量刷新。
- 收尾修正新预设测试的类型声明后，该文件11项重验通过；八个当前TS文件定向oxlint、七组README双语配对及`git diff --check`均exit0。OCR只使用本地`delegate preview/rule`，当前提示改动逐项审查，其余既有WIP明确跳过；源码索引与复查记录见当前证据目录。

边界：未安装、提交/推送、启动长期服务或调用真实模型；未覆盖用户已保存的Profile/预设，未重载应用。Goal仍不因“等待用户”文字自动暂停，提示不能替代运行态等待/唤醒。源码默认与组装验证通过，不代表真实模型执行质量或整产品验收通过。

### 2026-11-15 Claude Code 对照复检（历史；任务section方案已被上节替代）

用户继续授权直接核对教学与系统提示，并参考Claude Code优化。对照固定提取提交 `7aca957f5570d857e4bfdd8e9df28cb4f06ca3e5`：`learning-mode`、`act-when-ready`、`doing-tasks-no-unnecessary-additions`、`action-safety-and-truthful-reporting`、`communication-style`、`doing-tasks-software-engineering-focus`。来源为Piebald社区从安装包提取的片段，README汇总版本2.1.325；不是Anthropic正式规范，各片段有独立更新时间，不能推断其在所有模式同时生效。

本轮仅补齐：有意义且可观察的动手步骤、用户尝试后的具体反馈、等待约定用户贡献时不包办、完成必要修改而不顺手扩范围，以及操作边界和简明进展。保留用户已确认的“先给思路→用户动手→按卡点示范”和及时求助出口，不引入固定代码行数、强制TODO标记、强制停顿格式、专属工具名或自动提交/启动服务规则。只修改既有内核policy文本及其测试/文档/快照，不变更权限、状态或Loop。

基线95项exit0，原政策与测试已备份在 `.artifacts/prompt-policy-20261115/`。按实际提示文本与官方组装链先RED后GREEN；仅使用既有明确禁用真实提供方的离线回放组合，不调用真实模型。效果声明仍限于源码、组装和回放，不等同真实教学行为改善。

用户强调系统提示必须多路讨论后，候选冻结并由三路只读核对：Luna/max比对六份固定提取原文；Sol/max按四用户给出9个情境反例；另一Sol/max核对组装/complete/Goal续轮。两路Sol直接交叉讨论后收敛：仅等待当前请求或上下文已确立的用户贡献依赖部分，独立且已授权工作继续；AI建议不是必须提交的作业；工具/资料事实与授权分开，仍遵守适用规则和用户采用的需求。明确不按问号判断授权，结合请求语义、上下文、当前模式与权限判断。对应文本修改再次RED（3失败）后，11文件120项GREEN、exit0。

本轮交付证据：`.artifacts/prompt-policy-20261115/discussion-green.log` 为当前120项回归；包级tsc、tsdown、普通Node包exports组装均exit0，实际解析 `lib/teaching-policy.js` 并含新交接/暂停边界。`snapshot-refresh.log` 与 `snapshot-replay.log` 各1通过、exit0，均为已检查禁用真实提供方的lib模式离线官方headless链路；无真实模型行为测试或应用重启。两份政策代码/测试的定向oxlint、README双语配对和差异检查exit0。较早一次双语命令因从外层调用而缺tsx，已从dsh工作目录重跑通过，未安装依赖。源码模式启动和旧记忆综合场景的前次缺口保留，未重复无关测试，也未称全仓通过。未提交/推送。

Deferred（机制缺口，不冒充提示已解决）：`goal-round-driver`按active+armed+idle等状态继续驱动，不识别“现在等你”文本。自然语言交接不能保证静默等待，自动续轮不是用户输入、改分工或新增授权；只有观察到运行态才可报告已暂停。可能重复等待回复、消耗调用/轮次并触发轮次上限。真正的等待/唤醒接线需后续单独设计，本刀不新增状态/API、不改Goal或Loop；普通对话仍按原有回合结束。order为同一系统消息的组装顺序，不是可编程的权限等级。

授权：用户要求先优化教学规则与系统提示，随后明确否定“先选择自主练习”和“首次尝试绝不写核心”两道门槛，并要求参考旧项目 PRD 的四类用户。三路只读讨论已核对 `D:/project/learning-harness-agent/docs/需求/产品目标与用户画像.md`、`帮助分级与独立证据.md` 及《脚手架与代码验证.pdf》第1页；旧项目仅为设计参考，不算本项目进度，也不迁入 Pack、学习账本或第二套 Loop。

本刀范围：现有 `system-prompt/teaching-policy` 内核入口更新教学文本并注册普通任务策略 section；教学仍在 −500 且保留原恢复机制，任务策略位于 persona 之后、plan 之前，并遵守 complete 的原有替换语义。按当前请求提供讲解、示范、协作或委托帮助；用户明确保留独立思考空间时不抢写。默认先给思路、让用户动手，再按卡点示范，可随请求调整，不固定教学步骤。无新服务、状态、持久格式、产品插件或权限机制；Loop、Session 4、共享状态和压缩实现均不改。

状态：源码与限定验证完成，真实教学效果、运行中应用重载及整产品验收未完成。包内既有91项测试exit0；新增真实政策组装、排序、complete与卸载用例先RED（4失败）后GREEN，问句行动意图与用户默认帮助偏好也各经RED/GREEN。最后 `node node_modules/vitest/vitest.mjs run packages/core/system-prompt/tests packages/core/plugin-state/tests packages/compaction/compaction-basic/tests/runtime-context-admission.spec.ts packages/compaction/compaction-tool-result-pruner/tests --maxWorkers=1 --no-file-parallelism` 为11文件119通过、exit0，见[最终回归](.artifacts/prompt-policy-20261114/delivery-regression.log)。相关状态保留测试同步为“教学与任务全文压缩前后相同”，未改状态服务或压缩实现。

- `node node_modules/typescript/bin/tsc -b packages/core/system-prompt --pretty false`、该包tsdown库构建、普通Node从包exports导入并组装新政策均exit0；无源码alias掩盖，实际解析到 `lib/teaching-policy.js`。命名README双语配对exit0，三份政策/测试及独立快照fixture的定向oxlint exit0，差异检查exit0。
- 新增[teaching-task-policy](dsh/snapshots/session/teaching-task-policy/snapshot.yml)为当前Session 4的authored/keyless场景，仅验证官方请求内的政策文本与组装；隔离记忆、搭子身体和语音，显式禁用真实DeepSeek提供方并挂载官方replay。`DSH_SNAPSHOT=refresh DSH_EXAMPLE_MODE=lib` 刷新与 `DSH_SNAPSHOT=replay DSH_EXAMPLE_MODE=lib` 无写回回放均exit0、各1通过，见[刷新](.artifacts/prompt-policy-20261114/policy-snapshot-portable-refresh.log)和[回放](.artifacts/prompt-policy-20261114/policy-snapshot-delivery-replay.log)。这不证明模型教学行为有效。
- 未关闭：源码模式headless在30秒门限内无输出，exit1，根因未定位；旧记忆综合场景的默认成长UUID不能稳定比较，未算通过。尝试该场景时修正了测试时钟错误改写显式日期的问题，并在测试组合中禁用无关语音以避免其加载日志污染stdout；产品语音与搭子代码未改。原始失败日志全部保留。
- 一次新场景漏配replay误走真实服务，收到HTTP404（请求未得到有效模型结果，费用未核实）；已停止该路径并修正为上述明确的离线组合。不能将这次错误请求当作真实模型验收。
- 范围外检查：一次全局UI i18n检查报22处语音/桌宠文案，exit1，未处理；较宽oxlint还发现未修改行的3项旧风格问题，未扩大本刀。两处新引入的测试matcher类型告警已修正。独立两路审查未发现政策修改的P0/P1/P2；代码4文件按本地OCR规则逐项reviewed，其余范围外项skipped。未安装、启动长期服务、提交或推送。

Ruling：四类用户是设计场景，不是运行时给人贴固定等级；P4为支持角色，其发布检查不变成P1–P3的日常门槛。用户最新纠正覆盖旧第6节的首次尝试硬限制。用户随后明确选择默认“先给思路，让用户动手，按卡点示范”；已据此调整，不把默认顺序变成求助或完整示范的门槛。

## 当前施工：桌宠完整能力整改（含历史窗口验证，当前改动待复验）

### 2026-11-15 原件对照后的缺陷修复（In progress）

2026-11-15用户进一步明确要求补齐成长与添加宠物，并确认“采用该方案”：同一个PetStore管理多只宠物，每只独立形象、位置和桌面窗口，共用原搭子人格与Session；`pet.json`扩展为多宠格式，迁移前备份旧文件并保留原有宠物数据。此确认取代CR-PET-01中的单宠/format1限制，其他单一人格、原Session、权限和受限IPC约束保持。自动成长触发、阈值及阶段数仍待用户决定，不预造数值或把手动切换冒充自动成长。

当前施工：先修既有成长候选一致性与可撤销性、成长设置、菜单快捷键/配置位置；同时分路实现多宠持久格式迁移、按宠身份隔离的窗口与owner/UI接线。默认旧宠身份固定`avenlo-pet`；每宠动作/候选/代次/位置与迟到回执均须按宠隔离。迁移和测试使用合成隔离目录，实际用户资料和窗口仍不操作。旧格式备份、原子写入/失败恢复、并发增删、共享素材保留、跨宠IPC身份与至少一只宠物的边界须有针对性验证；不凭按钮或假窗口验收宣称多宠完成。

续作检查点：成长候选来源隔离、阶段映射一致性、快捷键和配置角落归位已实现；五文件176项中间回归exit0，候选来源保护35项exit0。format1原字节备份及format2集合、每宠Store运行态和多窗口租约已实现；集合/Owner初步Remote/原生四文件74项、Store三文件56项均exit0；多宠设置组件35项exit0。旧ID不可删除仍是兼容过渡，不算多宠完成。共享语音/多桥/设置装配和显式ID模型工具正在接线，按宠Remote已添加；独立实例测试不能代替完整联调。证据集中在`.artifacts/pet-run-20261114/growth-followup-20261115/`，当前源码仍在变更，须待冻结后整体重验。电脑控制依用户要求继续暂停，真实窗口/音频未验。

用户追加“宠物仍有bug、碎碎念未实现，多路审查”。三路交叉审查确认：碎碎念菜单目前禁用，缺原Session生成结果→指定宠物气泡的链；原件直接使用插件私有模型/历史，不能原样替代统一逻辑模型。多宠仍有跨Host共享文件时的运行态新鲜度、删除后桥清理、集合/单宠流断线恢复、旧默认宠删除、Host重启代次及共享通话静音/停止/换形续接等缺口，当前按反例修复，禁止把中间GREEN报成完整交付。手动触发、自动周期、沉默及费用授权需按产品边界分别处理，尚未调用真实模型。

追加审查与回归：跨Store新鲜度相关用例通过，但同时运行旧Store回归出现6个临时目录清理失败；进一步反例确认关闭时监听器刷新可能与写锁和目录清理竞态，外部文件持续损坏时可反复触发刷新，正在修正。集合和单宠流断开、设置页加载/失败态共4个反例失败，正在修复。另核实Host重启后宠物generation从1重置但Electron仍保留旧代次，且真实语音停止会吞掉Host错误、Host可能提前遗失关闭身份；这些问题尚未完成修复或真实窗口验收。

后续阶段结果：关闭监听与损坏文件重试修正后，`cross-store/store/collection/remote` 四文件75项exit0；集合/单宠流恢复与设置页状态修正后，`mount/page` 两文件53项exit0。语音停止确认及跨mount反例六项失败，正在修复；工作状态超预算通知与写入结果一致性三项反例失败，正在修复。以上均为隔离数据和离线fake，非当前最终源码或真实设备验收；同步读取无总字节上限的旧数据可能阻塞Host，待隔离基准评估。

本轮继续：work预算、动作与writer竞争修正后六文件76项exit0；旧默认宠删除的真实生产Loader、工具身份和重开等五文件50项exit0。语音端针对未确认停止、底层socket关闭、旧Host响应及启动结果丢失实施保护，五文件27项exit0，跨mount联合变更仍待窗口claim接线完成后复验；启动请求丢失且无token时当前协议无法证明关闭或自动恢复。当前空闲物理内存约925 MiB，未执行大文件性能基准。Electron重启代次的claim接线及碎碎念链仍在施工，禁止据此宣称全部完成。

本轮收口：多宠Host增删和旧默认宠删除、逐宠窗口owner claim及重连、成长候选隔离、手动碎碎念原会话归因与气泡链路、共享语音停止确认均已修改；自动碎碎念周期与设置开关仍未实现。最新源码受影响Host/Client/desktop定向TypeScript检查exit0；正式`build:artifacts`七门全过，日志见[构建](.artifacts/pet-run-20261114/growth-followup-20261115/current-build-artifacts.log)。最终桌面/Remote/碎碎念八文件226项exit0（jsdom无真实媒体播放）；语音Host六文件32项exit0，未调用真实语音或模型。电脑控制仍按用户要求暂停，真实窗口、置顶、菜单和气泡未复验，不能作为产品验收通过。

`build:check`在Host聚合检查期间将系统可用物理内存压至约56 MiB，为避免影响用户主动中止，故聚合检查未完成；中止后内存恢复。两组本轮中英文README配对检查通过；全仓`test:docs` exit1，包含voice README缺少双语配对、其他包README结构、参考文本换行及仓库引用等问题，详见[文档检查](.artifacts/pet-run-20261114/growth-followup-20261115/current-doc-check.log)，此前日志的本轮pet/UI README摘要和限制项已随后修改但未重跑全仓。`ocr delegate preview`此前在大工作树阻塞，目标规则仅对部分文件导出并人工审查，未完成全量OCR清单。模型工具新增逐宠参数尚缺录制Session回放，合成Agent/假窗口不能代替真实Host/模型/Windows验收。无token的语音启动响应丢失后会阻止重拨，当前协议尚无可确认恢复路径；多Store同步读取大文件成本未量化。

最终补查：桌面、碎碎念与Remote共八文件226项exit0；这包括布尔隐藏状态的最后代码修正。对12个相关源码文件直接运行oxlint exit1，报告171条诊断（含长行、类型规则等），完整[静态检查结果](.artifacts/pet-run-20261114/growth-followup-20261115/current-oxlint.json)保留；工作树含大量未跟踪代码，尚未逐项区分存量与本轮引入，不宣称lint通过。

用户要求继续后：三路分别处理桌宠Host、桌面和语音的上述静态诊断，碎碎念归因改为接收既有Session事件，不再同步扫描完整历史。最新定向oxlint对同一12文件仅剩语音`controller.ts`的一处既有`snapshotEvents`弃用诊断，未禁用规则，证据见[静态检查](.artifacts/pet-run-20261114/growth-followup-20261115/continuation-oxlint.json)。Host八文件90项、桌面及Remote六文件213项、语音六文件32项分别exit0；受影响Host/Client/desktop TypeScript项目检查exit0。上述是源码和离线验证；本次修改发生在前述七门构建之后，旧构建不再对应当前源码。当前可用物理内存低于600 MiB，为避免再次耗尽用户电脑内存，本轮未重跑正式构建或聚合检查。自动碎碎念策略仍待用户明确选择；电脑控制继续暂停，未验真实窗口、模型和语音。

继续核验：独立复审发现推理模型同时返回reasoning与正文时原逻辑会丢弃气泡；现仅提取text，拒绝工具及其他非文本内容，推理内容不进入气泡。离线真实Agent Loop与Remote三文件33项exit0，受影响TypeScript检查exit0；当前源码正式`build:artifacts`串行七门全部通过，日志见[续作构建](.artifacts/pet-run-20261114/growth-followup-20261115/continuation-build-artifacts.log)。未重跑曾令系统可用内存降至约56 MiB的聚合`build:check`；真实窗口、模型、语音仍未验。自动碎碎念仍未实现，不能用手动触发代替。

用户反馈大小和余额仍有问题后继续修复：宽度现独立保存在`profile.sizePx`，旧数据缺字段时保留原placement宽度，设置可恢复462px；原生窗口按宠物所在屏幕DIP工作区应用百分比，配置宽度不因限幅丢失，副屏首开依据已存位置选择显示器。余额按当前默认模型provider路由；`deepseek-account`复用账号服务，充值与赠金按币种精确相加，其他provider明确标为暂不支持。隔离数据和fake IPC的八文件245项exit0；新增Remote类型从公开入口导出后，正式`build:artifacts`七门通过，见[构建日志](.artifacts/pet-run-20261114/growth-followup-20261115/size-balance-build-retry.log)。真实窗口/DPI、用户实际余额和账号尚未操作或验收；API Key等其他provider的安全查询未接入。后续静态格式整理会使此构建证据失效，须待源码冻结重建。

用户随后明确授权按原插件接入其他余额渠道，当前正用固定provider及凭据引用实现，测试只用合成凭据和fake HTTP。执行`pnpm exec vitest`时意外触发依赖重解析与安装，未及时中止：输出为新增3、移除9、下载0，并执行了项目postinstall及DSH独立Git hooks同步。`pnpm-lock.yaml`、`node_modules/.modules.yaml`和`dsh/.git/config.worktree`时间已更新；当前worktree `core.hooksPath`指向`dsh/.git/dsh-hooks`，其中三个hook及标记也被同步。执行前配置和文件内容没有现场快照，不能断言具体差异或安全还原，未擅自回滚。此行为超出用户的“不要安装依赖/权限变更”边界，后续使用本地node直接调用已有工具，最终核验应标明环境发生变化。期间容量用例执行前代码已变化，不能作为有效RED。

用户明确要求后续子任务均用Terra、未经允许不能用Sol；此前本轮的尺寸及余额子代理使用了Sol，这一事实不追认成Terra，之后委派按用户最新要求指定Terra。经用户授权，余额已补DeepSeek官方、OpenCode Go和CommandCode固定接口及Host凭据引用，使用合成凭据与fake HTTP进行离线测试；真实服务、真实账号未查询。provider实现含取消、重定向拒绝、超时及响应容量限制。当前九文件259项通过，Host/Client/desktop定向类型检查通过；期间依赖环境已意外变化，不能与变化前证据混同。独立复审发现余额查询在单宠关闭或连续查询时可能回传过期结果，正在修复，先前构建不再代表最后源码。

后续Terra复审发现并修复余额请求在单宠关闭、重建或连续查询后迟到覆盖：每宠桥持有取消信号，回包校验窗口代次和请求身份。最终隔离回归九文件262项exit0；涉及尺寸、余额的十源码文件定向oxlint exit0，受影响TypeScript项目检查exit0。用本地node直接执行目标构建：Host/Typert、桌面bundle和最终Client bundle各exit0；没有在依赖环境意外变更后重跑完整七门或高内存聚合检查，不能沿用先前七门作为当前最终源码证据。真实余额服务、真实桌面窗口及DPI仍未验，电脑控制依用户要求暂停。自动碎碎念另待用户先前所问策略选择。

用户随后允许实际窗口验证。现有进程命令行指向历史隔离`pet-run-20261114`目录，真实设置页显示画框宽269、上限20，恢复462控件可见；尝试操作后窗口/进程退出，未观察到保存成功，菜单/尺寸未验收。该实例的设置默认打开账号页并显示已登录状态与余额，不能确认是否触发了真实账号网络请求；未主动点击余额查询，不记录账号和金额。历史隔离目录中出现近期图验证产物、窗口状态也变化，无法排除被其他任务共用，因此停止复用，不重启或覆盖该目录。当前可用物理内存约800 MiB，已请求用户释放内存或明确是否继续；需在全新隔离目录、独立端口和不读取用户凭据的配置下再验，不将本次观察算通过。

用户释放内存并授权继续后，创建全新隔离`pet-size-verify`并移除子进程敏感环境变量，使用仓库原件idle素材启动；真实桌宠出现，隔离配置的设置及placement宽均462、上限20。用户通过截图确认右键菜单可打开；截图或隔离落盘不证明真实像素测量与动作播放通过。用户追加配图、动作和语音胶囊距离问题：动作菜单不再遗漏catalog中未列入调度权重的分类与事件；配图按原件分组并走原Session的图片名称/描述生成；胶囊按视频画面中的人物位置定位。当前相关六文件216项exit0（jsdom媒体播放不可用），仍待最终源码构建和真实窗口验证。

本续作中一名子代理运行`pnpm exec`时再次意外触发未经授权的依赖同步，输出新增9、移除3、下载0，`subprocess-local` postinstall完成；锁文件与`node_modules/.modules.yaml`更新时间为15:39，未发现hooks时间在这次同步中更新。执行前无快照，未擅自回滚。后续禁止使用pnpm入口，改为直接运行现有本地node工具；该环境变化与前一次意外安装均须在交付说明。

用户再次截图确认动作子菜单落到主菜单左下方，明确要求顶部对齐；并要求使用对应skill和多路Terra核对原件。原版`position.ts`优先对齐触发行，当前按用户明确新要求改为父列顶部优先并按工作区夹紧。另修动作结束/取消/替换时清除旧前景造成空窗：实际停播后保留末帧，直到下一帧就绪或销毁。多路复核还修设置草稿冲突后的显式放弃/重载，以及聊天回执按消息与每次尝试身份匹配、失败恢复/移除和超时未确认；不改变Host去重身份。

当前相关八文件310项离线回归exit0（jsdom不实现真实媒体播放），四个受影响TypeScript项目逐个检查exit0；桌面与Client目标bundle直接使用本地node构建exit0。此前全项目`tsc -b`遇到其他模块`goal/src/index.ts`与`plan-mode/src/index.ts`的类型错误，不把局部检查称为全仓通过。用户通过物理Esc停止了电脑操作，未重新取得操作授权，最新菜单/真实视频/设备行为仍未实机复验；真实模型与语音未调用。自动碎碎念策略仍待用户选择。

用户再次明确允许隔离窗口验证，但新隔离实例启动后未出现可操作窗口即退出；stderr的`mandatory-status`无handler在源码中也可为开发环境未启用policy的预期路径，不能据此认定退出原因。随后用户要求继续修复并重新构建。Terra源码复查确认另一动作竞态：Host动作播放时，已排队的本地移动即使被播放器busy拒绝仍会启动；现检查Host命令并仅在本地播放受理后启动移动，Host结束后恢复调度。另修显示器工作区变化时打开的菜单不重排。动作菜单/播放器两文件117项exit0，desktop client项目类型检查和桌面bundle以本地node直接构建exit0，见[桌面构建](.artifacts/pet-size-verify/latest-action-desktop.log)。这些不证明真实视频或窗口验收。当前电脑可用内存约520 MiB，未为验证另起Electron；已存在的历史隔离实例可能由其他任务使用，未关闭或修改。

用户继续反馈点击动作时菜单飘移。两路Terra源码复查确认，原逻辑用展开后的整组宽度重新选择左右方向，可能使根列从x=606跳到x=282；该隔离反例已先失败再修复。现首次按空间为两列预选根列方向，右侧放得下时优先右侧，展开与返回不再因子列宽改变根锚；三级无法在同一侧连续放下时使用单列和返回，避免跨人物跳远或相互覆盖。四文件221项离线回归exit0，desktop client类型、目标文件oxlint和桌面bundle均exit0，见[桌面构建](.artifacts/pet-size-verify/menu-drift-desktop.log)。以上不能代替真实Windows鼠标、DPI、位置及视频验收；当前隔离实例退出原因尚无证据，运行中的共享实例没有被重启，未确认用户当前窗口加载新构建。

用户询问动作为什么少：此前为隔离窗口验证编写的`pet-size-verify/seed-actions.mjs`刻意只从每个动作池取样，共10项，另一个seed仅1项；该测试形象不能代表dsh-pet完整目录。原件生成清单含114项，素材114个均存在、合计约57.8MB。现从既有隔离测试中完整的不可变素材包复制到全新`pet-full-actions-check-v1`，使用合成初始设定创建独立测试profile，并通过PetStore打开确认目录含114项；未复制账号/凭据，也未修改用户日常profile。此操作仅证明目录可加载，不证明114项视频全部可播放，且没有把完整素材自动写入现有用户形象。当前机器空闲内存不足1GB，未为此再启动Electron，真实菜单与播放仍未验。

本轮续作：设置页为当前形象加载待机视频预览；将原先易误解的余额、碎碎念假开关改为“自动余额提示／自动碎碎念未接通”，分别说明右键手动入口。自动周期及开关仍未实现，真实服务和模型未调用。原版114项动作素材及固定摘要已纳入桌宠包，用户主动选择后按宠物与修订准备候选，确认成功前保留原形象；素材许可为CC BY-NC-SA 4.0。桌面传输增加分项ACK、超时、取消及迟到回执防护，但桥和主进程仍会暂存完整素材，未实测峰值内存。设置页、内置导入、桌面传输定向离线回归与相关项目类型检查通过；桌面和相关Host/Client目标bundle已重建。当前机器空闲内存再次降至约900 MiB，未启动新的隔离Electron；当前源码的真实窗口、视频播放、动作菜单以及安装包资源位置仍未验，不能将局部检查视为交付验收。

用户再次反馈动作少。复核发现原版素材的114个名称、池、分类及文件名与随包清单一致；旧形象不会自动换成完整包，之前的切换按钮又位于设置页下部，无法证明当前窗口已使用完整形象。设置页现将当前素材数量和完整形象入口前置，提示成功切换会退出当前成长阶段、已存阶段保留；不根据名称静默覆盖自定义形象。右键动作菜单补上原版素材中的5个吃白饭动作，睡眠三段仍通过睡觉/起来状态机控制；同包重复选择不触发导入，候选反馈按身份确认并对缺失状态作有界提示。设置页与桌面文档两文件143项离线回归通过，相关类型检查及两个目标bundle重建成功。运行中的进程不会自动加载新Host，安装版也不会自动替换。用户释放内存并再次授权后，以独立project、合成114动作资料和隔离环境启动测试进程，服务启动但无可操作的新窗口，可用内存降至约320 MiB，已停止该测试进程及其子进程；未操作原有实例。测试进程的短期本地访问token曾出现在工具日志输出，停止进程后已将本地日志中该token脱敏。实际安装形象、播放与菜单仍待验证。

用户随后要求立即重启验证。实际窗口重启前右键菜单仅有“待机”和“默认”，后者只有“女仆舞”“抛接球”；已使用应用内“重启应用与 Host”，重启后主窗口和桌宠均出现。真实设置页面显示当前形象`dafeiyu-form2 · 1`仅有3个素材，当前处于“第二形态”，新版完整动作入口可见。切换完整包会退出当前成长阶段但保留已存阶段，已明确说明并等待用户对当前持久形象切换的选择；完整包在该窗口的导入、实际播放和菜单尚未验。

用户明确同意切换后，真实设置页显示完整形象114项、第一与第二阶段仍保留；随后集合连接中断，桌宠窗口消失，重连仅短暂恢复。隔离回归复现集合及单宠订阅跨实例状态刷新竞态，相关源码已修并重建，但用户按Esc停止了电脑操作，无法据此断定就是现场断连原因或宣称实机恢复。用户后续截图确认完整菜单分类可见，要求鼠标悬停展开、移除箭头，并优化设置头像和成长区域；对应源码已修改、离线检查通过，真实鼠标及窗口尚未重验。用户选择第一、第二阶段使用同一完整大肥鱼形象：现提供对单个阶段显式绑定当前形象的能力，保留阶段名称、ID和旧素材，但尚未对真实阶段执行重新绑定；两个阶段共用后外观相同，不代表不同形态素材已补齐。

用户进一步要求移除草稿放弃按钮、素材许可展示与恢复默认按钮中的尺寸数字：设置页已按要求移除，实际默认值仍462；素材署名及许可保留在第三方声明中。用户指出碎碎念新建会话，源码确认此前首次触发会创建并缓存桌宠专用Session，现改为使用唯一活动主视图Session，无唯一会话时提示选择；会话切换取消旧请求并按身份阻止迟到结果，聊天已提交与未确认分开处理。当前活动会话使用DSH已有mainView引用，过渡期不唯一时保守拒绝，尚非公开selection真源。桌宠设置、菜单、桥接、原生IPC五文件289项离线回归通过，受影响四个TypeScript项目检查及Client/Desktop目标bundle构建通过；jsdom不播放真实视频。用户要求先完成代码，未再操作电脑。截图中的HTTP_404仅有错误状态，未读账号、日志或调用真实模型，具体来源未确认；两阶段完整形象的真实持久绑定、悬停与真实模型链仍未验。

用户明确右键根菜单应优先位于宠物右边。已移除为第二列提前翻左的规则：右侧能容纳根列时固定右侧，放不下才翻左；空间不足沿用紧凑单列返回，并处理悬停重绘后的误触及焦点。桌宠文档与窗口两文件134项离线回归、桌面Client类型检查和目标bundle构建通过；真实鼠标命中、边缘和DPI未重验，当前运行进程尚未因此重启。

用户圈出右键菜单要求去掉不需要的内容。已移除全为禁用占位的“显示位置”子菜单及“重载配置”；“停止动作”能中断当前动画且接到Host停止，按用户已要求的打断能力保留，不等于挂断语音或永久停用自动动作。含右侧定位与菜单清理的两文件135项离线回归、桌面Client类型检查及目标bundle构建通过；当前未操作电脑或重启，真实菜单效果待复验。

2026-11-16续作：用户要求随机不定时自动碎碎念、与对话无写入隔离、不占用前台任务，并授权只读少量当前对话和获准相关记忆。调度核心已实现随机区间、单飞、失效取消与迟到结果拦截，6项离线测试通过，但尚未接入产品；受控内核只读生成入口尚不存在，新增真实Agent/fake模型测试仍为红灯。现有动态模型路由和middleware、前台任务仲裁、跨Host唯一性尚不能证明该入口安全可用，不能启用开关或宣称已完成。默认随机区间30分钟至3小时只是向用户展示的候选，并非已确认值。

用户另要求阿里云ASR与可自定义TTS、样本复刻及文字设计、API地址/Key设置。源码新增独立ASR→所属Session逻辑模型→TTS路径并保留原Omni模式；音色绑定目标模型，提供审核状态查询、用户主动创建及恢复入口，地址限制官方域名，Key通过已有凭据服务存放并有部分保存状态提示。隔离DSH_HOME、无真实凭据及fake WebSocket/Session 下，19个定向文件79项及11个生命周期文件43项通过；Voice TypeScript和目标bundle通过。并发输入无法确认同一回复归属时保守不播；真实阿里云、音色创建、麦克风、设备播放和桌宠窗口均未验，未主动配置或调用真实云服务，配置误写见下。

本轮一次最初RED测试未正确隔离DSH_HOME，误写默认`~/.dsh/avenlo-voice/config.json`，将选中音色改为测试标记并可能覆盖旧音色选择；已及时通知用户并获授权核对备份，但未找到可证明旧值的备份，因此遵照授权未猜测恢复或再修改该文件。后续测试强制隔离DSH_HOME和mock读写。

用户在三路Terra原件审读后明确要求直接修改。本轮仅修菜单位置/尺寸稳定、透明区与浮层关闭、睡眠回执和抓取音效五类问题，保留单PetStore、原Session、受限IPC与现有运动链。上方及下方旧“窗口通过”结论不覆盖本轮已发现的缺陷；审查记录见[原件对照与反例](.artifacts/pet-run-20261114/logs/terra-review-20261115.json)。

本轮继续在当前含WIP的工作树修改，逐文件备份和哈希见[修前基线](.artifacts/pet-run-20261114/repair-20261115-013246/baseline.json)。不安装、提交/推送、打包或调用真实模型/语音；窗口复验仅使用既有隔离DSH_HOME及9331/9332/9339端口。普通修复直接执行，不再生成平行计划或重复请求批准。

- PETA-R1（In progress）：原生窗口改为固定透明余量，逻辑宠物bounds与viewport分开；控件矩形参与命中，正常placement只存本体位置尺寸。既有临时IPC增加布局投影与局部输入矩形，全部调用方同步，不改持久格式或权限。
- PETA-R2（Ready）：菜单按身体附近与可见工作区定位，逐列向右优先/翻边；开关菜单不移动原生窗口；睡眠阶段/取消失败、抓取和菜单音效用反例修补。主会话独占document/CSS。
- PETA-R3（Ready）：播放器同步失败与取消回执重入修补；随后统一定向回归、类型/构建检查、OCR本地规则审查与真实窗口验收。两个Terra实现者各有独立文件所有权；重测试runner和真实窗口归主会话。

退出条件：记录当前源码对应的定向测试/构建退出码与真实窗口坐标、菜单列/关闭、睡眠和声音结果。fake与原生证据分开，边缘/125% DPI/负坐标未完成项不得写成通过。其它聊天/通话并发审查项保留Deferred，本轮不扩大修复范围。

用户追加已授权：设置页也要修改，初始化大小与dsh-pet相同。原件`resolvePetSizePx`的20%限制的是人物本体（画框比例240/640），默认画框462px；当前实现错误限制整个画框，导致269px。补齐默认初值462、页面与桥接共用正确尺寸计算、同代配置立即应用和草稿保护；保持现有format1字段与已保存的用户尺寸，隔离运行样例通过正式设置入口验证。设置页沿用现有布局，Impeccable仅用于局部尺寸文案核对，不另起视觉方案。

用户随后追加启动置顶缺陷并要求多路Terra直接修改：新建/显示后显式重申置顶级别，可见时复用现有计时器低频恢复，隐藏/销毁停止，不抢键盘焦点。另一路已修设置即时生效、人物比例限宽、最小正整数与合法自定义大尺寸保护。修前反例分别见`red-topmost.log`、`red-settings.log`、`red-size-small.log`和`red-custom-size.log`，均有主会话确认的失败退出码；当前统一回归[delivery-final.log](.artifacts/pet-run-20261114/repair-20261115-013246/delivery-final.log)为10文件261项通过、exit0，受影响包tsc exit0，UI机械检查结果为空。

检查点：用户已明确“等会再控制我的电脑”，并按Esc停止了Computer Use；已停止原生窗口、CDP及其他实时应用操作。当前运行实例未重载最后一批尺寸/置顶改动，不得声称实窗问题已修好。源码继续离线构建/检查，恢复电脑控制须等用户明确允许。前次`build:check`失败来自全仓MessageSource类型及两处桌宠测试夹具；后两处已补契约，前者范围外保留日志，不能报整仓静态通过。没有安装依赖、提交/推送或打包。

本轮源码与离线构建交接：12份产品源码、7份测试已修订；当前10文件261项回归exit0，补齐标准运行时测试props后设置页19项复验exit0；受影响包tsc和Client聚合tsc均exit0。最终`build:artifacts`7门全过、exit0，产物对应最终源码。代码/产物哈希与完整分层证据见[交付记录](.artifacts/pet-run-20261114/repair-20261115-013246/delivery-summary.json)。外层文档本地目标存在；README、需求与EXECPLAN保留具名长度例外。目标oxlint仍有风格和可变回调条件诊断，前次Host聚合检查仍失败，均保留原日志而不冒充通过；不展开范围外格式重写。

类型收口检查点（2026-11-16）：全仓 Host 聚合错误 757→150→43→31→0，Client 聚合 0；修复包括测试侧 `HostConnectionService` 收窄、`rpcId` 联合类型、voice 声明产物重建、`surfaceOp` 夹具、测试 `JobKindMap` 合并与 `Inbox` 公开 API。`build:artifacts` 7门通过（74.10s），`build:check` 2门通过（13.22s），日志均在 `.artifacts/docs-repair-20261115/`。定向回归：gateway/session-controller 2文件77项、受改动14文件336项、教学/plan/web 8文件197项均 exit0。未提交/推送；真实模型、浏览器窗口与语音设备未验。

规划只读补全检查点（2026-11-16）：`tool-agent-team` 的 `list_agents`、`wait_agent`、`team_task_list`、`team_task_get`，以及 `get_goal`、`read_image`、三个 MCP 资源工具、legacy `list_agents`、`list_subagent_models` 声明 `planAccess: 'read'`；Avenlo 的 `avenlo_graph_read`、`avenlo_pet_get`、`avenlo_pet_catalog`、`avenlo_companion_get` 同样声明只读，写入／消息／中断／任务变更／图写入／宠物动作仍无声明。team+plan 4文件131项、相关5文件156项、Avenlo 3文件14项均 exit0；Host 聚合 0，`build:artifacts` 7门（63.08s）、`build:check` 2门（13.19s）通过。未验证真实模型在规划期实际调用这些工具；旧 `~/.dsh` web profile 与第三方 `dsh-livevoice` 的 `/live` 命令冲突仍应通过移除旧 bundle 解决。

记忆/历史功能补全检查点（2026-11-16）：后端 `MemoryOwnerQuery` 增加 `category`／`historyStatus`，`ownerOverview` 按分类、状态和搜索过滤现役、历史与演化，`MemoryOverview` 增加 `historyTotal`／`evolutionTotal`；UI 增加分类/范围/历史状态筛选、变更与演化分栏、关键词搜索、行内重要度/使用次数/最近使用、来源与演化前后文详情、筛选空态和清空入口。memory owner 16项、memory+resource 24项、UI 118项 exit0；Host 聚合 0，`build:artifacts` 7门（78.67s）、`build:check` 2门（81.32s）通过。`gen-cordis-api` 仍被既有类型链接分类缺口（`TodoRecord`／`TodoPatch`／`ReminderLease` 未登记）阻塞，未手改生成物；`experience-runtime` 6项既有失败自 2026-11-13 起存在，不是本轮改动引入。

演化入口检查点（2026-11-16）：成长附录新增“演化一次”，历史页新增“整理记忆”。两者都在 Host 后台用当前主 Agent 的 `tryGenerateEphemeral` 做一次有界临时生成；该路由不支持时回退到同一 provider/model 的 `ctx.llm.stream`。不向会话追加用户消息、不新建私有模型链或存储；成长结果直接写入现有成长附录，记忆整理只把建议显示在历史页，不直接改持久文件。新增/替换 `CompanionUiRemote.requestGrowthEvolution`、`MemoryUiRemote.requestReview` 及客户端按钮，Typert 产物已重建。相关 33 文件 456 项测试 exit0；Host 聚合 0，`build:artifacts` 7门（45.53s）、`build:check` 2门（13.07s）通过。浏览器实际点击：成长附录从 7 条增至 8 条，会话未新增消息；记忆整理显示“整理完成/没有发现需要整理的条目”，会话同样未新增消息。真实窗口与安装包未验。

DeepSeek 路由修正（2026-11-16）：本机 `DEEPSEEK_BASE_URL=https://api.deepseek.com` 是 OpenAI 兼容根，而 Messages 客户端请求 `${baseURL}/v1/messages`，导致 `/messages` 404。已在隔离 web-home profile 同时为 `llm-deepseek` 与 `llm-deepseek-account` 显式设置 `baseURL: https://api.deepseek.com/anthropic`；模型菜单同时显示“DeepSeek 账号”和“DeepSeek”两组模型。此前 404 是配置路径问题，不是账号登录失败。浏览器已用账号路由发送“你好”并收到 9 秒回复；旧 404 仅留在历史记录，不再影响新请求。

搭子视觉收口（2026-11-16）：页头增加记忆/待确认/变更/演化统计，顶部页签改为下划线式；记忆页压缩编辑器高度，保留分类/范围/来源筛选；历史页保留变更/演化分栏、状态筛选、搜索和行内元数据；成长与身体/周期保持原内容。相关 UI 124 项测试 exit0；Host 聚合 0，`build:artifacts` 7门（64.67s）、`build:check` 2门（54.03s）通过。浏览器已确认新页头与页签渲染、无控制台错误；真实窗口与窄屏/暗色仍需人工复验。

大肥鱼功能补齐（2026-11-16）：新增人格基准 `persona-baseline.json`（保存/恢复只改人设，不动成长/心情/生活）、成长“全量演化”（聚合全部 live 主会话最近互动）与“清空成长”（保留开关和其余状态）、记忆账本 `verifyLedger`（只读检查重复 ID、悬空演化引用、active 失效标记等）。相关 35 文件 477 项测试 exit0；Host 聚合 0，`build:artifacts` 7门（71.06s）、`build:check` 2门（27.19s）通过。真实窗口/安装包未验；账本为基础结构校验，不是大肥鱼的哈希链账本。

宠物语音播报（2026-11-16）：`PetProfile` 新增可选 `voiceBroadcast`，桌宠设置页提供“语音播报碎碎念”开关；碎碎念结果在桌面桥内通过 `synthesizeSpeech`（复用现有阿里云 TTS）合成并播放，通话占用、静音、窗口不可用或未配置 TTS 时跳过，文本气泡保持原样。宠物 UI 8文件206项、store 35项、语音播报偏好13项通过；`loader-composition` 的 legacy 移除用例仍有既有 AbortError（与本改动无关）；`build:artifacts` 7门（63.70s）、`build:check` 2门（48.99s）通过。真实阿里云 TTS、设备扬声器、桌面窗口未验。

语音设置界面重做（2026-11-16）：`LiveSettings` 改为卡片式分区，TTS 的语音路径/独立音色并排，试听文本、设计描述、创建按钮、音色状态列表和恢复入口分层；连接服务改为编号步骤、双列字段、Key 状态徽标与主次操作。保留全部字段、提交逻辑、aria-label 与测试契约，移除固定 260px 内联宽度和旧 `settingsSelect`。语音包 51 文件246项测试 exit0，`pnpm run typecheck` 5门（82.78s）、`build:artifacts` 7门（77.24s）、`build:check` 2门（81.69s）通过；真实浏览器截图核对通过。真实 TTS/语音服务调用未验。

待用户恢复电脑控制后的下一步：重启隔离实例加载本轮尺寸/置顶代码，通过正式设置应用462px并核对旧自定义值保护；再逐条验启动置顶、菜单1/2/3列与连续右键、透明区首次点击/300ms收起、三段睡眠与计分音效、屏边/负坐标/125%和150%混合DPI。当前AV-10与AV-14仍不标完整验收；真实模型/语音、个人资料和安装包仍未触碰。

用户要求按 PC2005-cloud/dsh-pet 完整行为链整改，采用方案B：保留现有 PetStore/受限 IPC/回执，迁移完整动作语义与本地调度；同时改为 GPT 式悬浮交互（悬停聊天/通话胶囊、聊天展开输入、通话新开默认工作区会话），不再要求手动绑定会话。形象仍使用用户的“大肥鱼”素材。

已实现并验证：
- 外观清单 v2：动作池（idle/turn/drag/click/move/category/event/sleep/baifan）、分类权重、noMirror、移动参数、睡眠三段；完整目录经 owner `catalog` 读取，不进入每次模型请求；manifest 独立字节预算，动作默认上限提高至128（不是硬上限32）。
- 本地调度：待机播完再按 top10/turn5/move5/category80 轮换，池内避重，固定/自由模式，转向播完翻转朝向；点击池反馈、拖拽反馈、移动窗口、三段睡眠（开始→循环→醒来）与睡眠中点击唤醒。
- 用户再次选择动作立即替换当前动作，Host/渲染均不再因 busy 拒绝；旧命令按身份收 cancelled 回执。
- 完整动作菜单改为 dsh-pet 式分层：对话、睡觉、固定模式、动作（待机/转向/拖拽/点击/移动/小分类等分类/事件/睡眠）、停止、隐藏。
- 设置页重排为卡片与分类动作组；导入成功不再悬挂“候选已准备”旧提示。
- 桌宠配置入口移入 Settings（`settings.section`），含内置形象 tab、名字/大小/屏宽上限、位置角落与偏移、工作状态/固定、物理参数（重力/弹性/摩擦/力度/顶部反弹）、动作频率（待机/转向/移动/随机动作）、全局开关位；余额/碎碎念/托盘/倾斜/碰撞震屏等未接通项明确标注，不用假数据。
- 点击音效复用原件 `assets/sound/click-duck.wav`（内联到桌宠文档，CSP 允许该本地音频）；右键菜单按 dsh-pet 顺序补齐查询/待办/碎碎念/对话/配图/睡觉/动作/显示位置/重载/回初始位置，未接通项禁用。
- 去掉本地动作/播放/停止/成长对 `boundSessionId` 的强制门槛；文字/通话通过客户端 `startChat` 新开默认工作区官方 Session（当前聊天复用同一新会话，通话强制新会话），工具仍从实际根 Agent 取身份并拒绝子 Agent。
- 新增只读 `avenlo_pet_catalog` 工具，供逻辑模型/语音经官方 Session 选择分类动作；`avenlo_pet_action` 受理不表示播放，仍以渲染回执为准。

证据（隔离 DSH_HOME=`D:\project\Avenlo\.artifacts\pet-run-20261114\dsh-home`，Electron 端口 9332/9339）：
- 114 动作测试包（`assets/full/manifest.json`，114 唯一、文件齐全、55.15MiB）已在隔离 home 装载；窗口实际轮换出现 `踢毽子`、`吃汤圆` 等分类动作；右键菜单出现全部子菜单；点击身体实际播放 `点击回应-开心跃动/傲娇生气`。
- 三段睡眠实测：`睡觉-开始 → 睡觉-循环 → 睡觉-起来 → 超大伸懒腰`。
- 设置页连续点击“女仆舞→抛接球”实测直接替换；最终窗口无连接失败横幅。
- 定向测试 14 文件 195 项通过、exit0；受影响 Host/Client/Desktop 类型检查 exit0；`pnpm run build:artifacts` 7 gate 全过、exit0。
- 截图：`logs/menu-memes-final.png`、`logs/meme-bubble-final2.png`、`logs/settings-layout-final.png`、`logs/drag-click-final2.png`、`logs/crossscreen-final.png`、`logs/crossscreen-click-final.png`、`logs/bubble-balance.png`；测试日志 `logs/tests-final-v7.log`；启动日志 `logs/desktop26.log`。
- 本轮真实窗口（`logs/desktop29.log`、`logs/motion-clean.json`、`motion-clean-01-click.png`、`motion-clean-02-landed.png`、`motion-clean-03-cross.png`）：点击后 `petSquash=0.55`；慢拖窗口 x20→52、y360→376 且松手回 idle；快甩 `vx=1981, vy=-429`，左右墙日志 `bounce left/right speed=966~1963`，落地 `impact=1010/1430` 后 idle；飞行中按下立即变 drag 并可放下；副屏 x=-1050 抛到主屏 x=1799 再回 x=-1231，未被主屏夹回；落地静止 2.2s 后点击仍触发 Q 弹，验证“移动后点不动”已消除。
- 右键菜单改为窄窗内逐级替换，配图 27 张缩略图可点并显示图片气泡；程序化跨屏实测窗口从 x=1522 移到左屏 x=-1707，副屏上点击仍触发点击回应；指针兜底极性已修，拖拽松手不再误触点击音效。
- 设置页按参考图改为内置形象/宠物列表/配置卡/物理/频率/移动端效果/全局开关；余额查询、待办文案、工作状态动画已接通；碎碎念/配图模型选择/托盘等仍标注未接通。
- 待办事项读取当前官方 Session 任务文案并显示；查看余额通过官方 `remote.account.getBalance` 查询（隔离 profile 未登录时如实返回不可用）；右键菜单改为浅色、右对齐快捷键与动作分组，和 dsh-pet 样式对齐。碎碎念/配图仍禁用，等待模型/图片提供方。

未完成/待确认（不能写成已交付）：
- Electron 内真实文字/通话到付费模型、真实语音与口型：本轮未调用（未获付费模型/真实语音授权）。文字已走 `sessions.create → avenlo-pet sendInput → agent.followup`，同一聊天复用 Session、重试沿用 requestId；语音按钮已改接 `avenloVoice` Cordis 服务取得该 Session 的唯一 `LiveClientSession`，但真实拨号、麦克风、Codex/阿里云提供方与付费音频未运行。
- 原件任务四态（thinking/working/waiting/result）、余额/碎碎念/待办/表情包、多宠碰撞、白饭 web 小游戏、显示位置/重载配置未接；事件动画已进入目录并可手动点播，但未绑定 Session 事件仲裁。
- 114 包通过隔离磁盘测试夹具安装；Playwright 50MB 上传限制导致未能走完整 UI 上传，产品导入对114动作的 Host 校验已通过但 UI 大包上传未验。
- 参考素材为 CC BY-NC-SA 4.0 形象授权，未装箱；产品分发需单独授权记录。未提交、推送或打包。

### 运动/文字/通话整改对照（2026-11-14 第二轮）

原件按清单提交 `c2538684…` 记录（本地 `dsh-plugins/dsh-pet` 无独立 `.git`，无法本地证实该提交）。物理纯函数直接迁入 `apps/desktop/src/client/pet-motion/`，保留 K=200/C=30、5px 阈值、200/150/150ms 采样、软钳速 3600、重力 1400、恢复 0.78、摩擦 2.5/s、8px 子步等原值；仅把坐标统一为屏幕 DIP、身体高度改为实际视频比例并增加逐屏 `displays` 下发。

| 原件能力 | 原件位置 | Avenlo 迁移位置 | 复用/适配 | 测试 | 真实窗口证据 | 未完成 |
|---|---|---|---|---|---|---|
| 点击阈值、点击回应、音效、100ms 去重 | `sprite/input.js:133-409`、`shared/constants.ts` | `pet-document.ts` 的 `body click`、`justDraggedUntil`、`clickSound` | 直接复用 5px/100ms 语义；音效仍用 `click-duck.wav` | `pet-document.spec` 27 项 | 点击后 `petSquash=0.55`、motion 保持 idle | 无 |
| 拖拽阈值、抓取偏移、过阻尼弹簧跟随 | `sprite/input.js:109-131`、`sprite/motion.js:54-90` | `pet-document.ts` `dragStep` / `finishDrag` | 直接复用 springStep、1/30s dt 上限；窗口增量用 screenX/Y | 阈值/慢拖/拖动后点击 | 慢拖 x20→52、y360→376；延时 2.2s 后点击仍响应 | 无 |
| 释放初速、停顿放下、方向、弹弓 | `shared/physics/release.ts` | `pet-motion/release.ts`、`finishDrag` | 直接复制 trim/stale/150ms 窗口/峰值/加速增益/死区/软钳速 | 22 项纯物理向量 | 快甩 `vx=1981,vy=-429`；慢拖松手回 idle | 无 |
| 抛物线、重力、摩擦、逐屏墙/顶/地、角落 | `shared/physics/throw.ts`、`contact.ts` | `pet-motion/throw.ts`、`contact.ts`、`startFlight` | 直接复制积分/接触分解；身体高度按视频盒传入 | 墙/顶/地/摩擦/静止/跨屏向量 | 日志 8 次左右墙反弹；落地 impact 1010/1430；落地后 idle | 多宠互撞未接 |
| 落地 Q 弹与点击挤压 | `shared/physics/squash.ts`、`sprite/motion.js:279-301` | `startSquash`（WAAPI，复用 `squashScale`） | 曲线原样；挤压层与镜像分离 | `pet-motion.spec` | 点击/落地 `petSquash=0.55`，截图 `motion-clean-*.png` | 无 |
| 飞行中抓取、拖拽接管、再释放 | `sprite/input.js:28-71,178-229` | `pointerdown` 先 `stopMotion`，`finishDrag` 再甩 | 从实时窗口位置接管 | 文档抓取测试 + 实机 | `flying → grabbed(drag) → afterGrab(idle)` | 无 |
| 自然移动、朝向、lead/tail、固定模式 | `client/pet/motion/move-action.ts`、`sprite/motion.js:11-40` | `startMove`/`planTravel` | 距离按 size/462 缩放；位置跟随 move 视频 currentTime；固定时跳过 move | `planTravel` 测试 | 本轮随机未捕获自然走位实机画面 | 实机自然走位待观察 |
| 睡眠、外观切换、窗口关闭中断 | `sprite/playback.js`、`sprite.js` | `startSleep`/`wake`/`initialize`/`destroy` | 睡眠不换拖拽动画；初始化清唯一运动帧 | 既有睡眠/激活测试 | 既有 `睡觉-开始→循环→起来` 记录保留 | 无 |
| 多屏、负坐标、任务栏 workArea、锁屏 | `shared/physics/throw.ts:163-276`、`sprite/motion.js:107-127` | `displays` IPC + `throwStepRegion`；主进程只传几何不夹回 | 逐屏 AABB + 面板邻屏放行；锁屏在释放时锁定所在屏 | 跨屏/负坐标/锁屏测试 | 副屏 x=-1050 → 主屏 x=1799 → 副屏 x=-1231，未被拉回 | 混合 DPI 实机仍待测 |
| 设置持久化与物理参数生效 | `config.jsonc`、physics 段 | `PetProfile`、behavior 指令（含 `fixed`） | 重力/弹性/摩擦/力度/顶部反弹/碰撞震屏/锁屏/点击音效接入实际行为 | 设置/行为测试 | 本轮窗口使用持久配置；未重启验证所有组合 | tilt/shake 为移动端能力，桌面不伪造 |
| 文字进入官方 Session、连续消息与重试 | 原件无对应产品链 | `desktop-bridge.startChat`、`mount.startChat` | 同一聊天复用 Session；`requestId` 由 Host 幂等去重；成功后打开该 Session | bridge 23 项、document 重试测试 | 未发送真实文本（避免真实模型调用） | 真实模型回复未验 |
| 桌宠发起真实语音通话 | `dsh-livevoice` 现有模块 | `desktop-bridge.startCall`、`avenloVoice` service、通话面板 | 新开默认工作区 Session，取得该 Session 唯一 `LiveClientSession`；connecting/connected/speaking/ended/failed 来自真实 state/outputLevel | bridge 通话/挂断/无模块测试、document 面板测试 | 未点击真实拨号（麦克风/付费语音未授权） | 真实 Codex/阿里云通话未验 |

“失追链”对应的实际函数：`onPointerMove → startDragFollow → dragStep`（拖拽追随），`onPointerDown → stopThrow`（抓取），`onPointerUp → estimateReleaseVelocity/slingshotVelocity → startThrow`（释放），`stopThrow/stopMove/resumeWork`（中断恢复）。没有另建简化物理循环；每只 Shape 只有一个 `motionFrame`，`motion.kind` 同时只会是 drag/flight/move 之一。

本轮修改文件：
- 桌面运动：`apps/desktop/src/client/pet-document.ts`（唯一运动状态机、点击/拖拽/释放/飞行/抓取/移动/通话面板）、`pet-motion/{types,constants,spring,release,contact,throw,squash,displays,index}.ts`（原件纯函数迁移及身体高度/逐屏适配）、`pet.css`（挤压层与通话状态）。
- 窗口与主进程：`apps/desktop/src/pet-window.ts`（逐屏 displays、透明余量不再夹回、命中兜底）、`apps/desktop/src/pet-desktop.ts`（displays 下发、behavior.fixed、call-control/notice 扩展）、`packages/avenlo/pet/src/desktop.ts`（协议类型）。
- 文字与语音：`packages/client/ui-avenlo-pet/src/client/desktop-bridge.ts`（真实发送状态、重试身份、通话状态/挂断/打断/静音）、`mount.ts`（默认工作区新会话、打开会话、avenloVoice 服务读取）、`locales.ts`；`packages/avenlo/voice/src/client/index.tsx`（提供唯一 `avenloVoice` 服务，不另建通话状态）。
- 测试：`apps/desktop/tests/{pet-motion,pet-document,pet-window,pet-desktop}.spec.ts`、`packages/client/ui-avenlo-pet/tests/desktop-bridge.client.spec.ts`。
- 证据脚本：`.artifacts/pet-run-20261114/verify-motion-clean.cjs`、`verify-click-after-rest.cjs`、`logs/motion-clean.json`、`logs/desktop29.log`。

命令与退出码：受影响类型检查（desktop client/host、ui-avenlo-pet、avenlo/voice）exit 0；`pnpm run build:artifacts` 7 gates 全过 exit 0；本轮 14 个定向测试文件 260 项通过 exit 0；真实窗口脚本 exit 0。

### 菜单/睡眠/计分回归修正（2026-11-15）

真实窗口又复现并修掉四个根因，均不是靠改样式掩盖：

1. **菜单项全部误触睡眠**：`container.dataset.petSleep` 生成了 `data-pet-sleep`，而菜单“睡觉”按钮也用 `[data-pet-sleep]`；`Element.closest` 把任意菜单项都命中成睡眠。改名 `data-pet-sleep-phase`，并给菜单打开补 `renderActions()`，标签不再残留“起来”。
2. **点击不醒/拖拽动画不出**：播放器拒绝 local→local，`wake` 先写 waking 再播音、失败后无回执；`.pet-anchor{pointer-events:none}` 又被 `.pet-body` 继承，真实鼠标点不到身体。移除播放器 local busy 守卫并在 `playLocal` 先取消旧 ambient；`.pet-body/.pet-composer/.pet-call-panel` 显式 `pointer-events:auto`；`wake` 对 waking 幂等，start/loop 被取消或失败时回 awake/重播 loop。
3. **右键后宠物变大/变位**：旧构建把菜单展开尺寸写进 placement（实测 1372×1520）。现在普通运动固定 `normalWindow`，主进程 `normalBounds` 只采纳 x/y、宽高恒定；菜单展开/收起全部 `transient:true` 不落盘；右键 `pointerdown` 不再先 closeMenu，展开基点用 `normalWindow/normalScreen`；bridge 对偏离 sizePercent 两倍以上的旧 placement 只保留位置并改回正常尺寸。
4. **点其它应用收不起**：新增主进程 120ms 指针兜底：浮层打开且光标先进入过窗口、随后离开整个窗口时，向渲染端发 `overlay-cancel`；渲染端同时处理 blur、mouseleave、Esc 和文档内透明区点击。聊天框提交/失败重开也同步输入状态。
5. **接住飞行宠物**：按下时仅当 motion=flight、|v|≥400、非 Ctrl/Cmd 时计分；显示原件同款 `+N / 速度 / 大小` 与 20 粒暖色粒子，弹窗 2.2s/点外/Esc 关闭；本次 click 早退，不播音效、不播点击动作。菜单项（余额/待办/动作/睡觉等）不再播放点击音效。

证据：`logs/fix-menu-3columns.png`（三列白底菜单与宠物并排、无重叠）、`logs/fix-menu-columns.png`、`logs/fix-score-final.png`（+分数/速度/大小与粒子）、`logs/desktop36.log`；脚本 `verify-menu-columns.cjs`、`verify-reopen-menu.cjs`（连续右键三次窗口/anchor 尺寸不变，placement 保持 241×241）、`verify-sleep-full.cjs`（start 10.04s→loop→点击→end→awake，菜单恢复“睡觉”）、`verify-score-dom.cjs`（真实渲染器内 flight→点击计分）、`verify-fixes.cjs`（点外部菜单/聊天框均收起）、`verify-balance-audio.cjs`（查看余额 Audio.play=0）。


## 当前施工：PC2005桌宠改造（2026-11-14，源码/隔离检查完成，真实装载待依赖链接授权）

来源：用户在本轮源码报告后明确要求“立刻多路，以第一个为基础进行改造”。已确认以PC2005-cloud/dsh-pet为主要源码基础，覆盖AV-10，不缩减成长与对话动作。工作树既有46项修改及全部未跟踪内容保留，不回退、不提交，不修改参考原件。按最新路由使用Sol/high实施者，主会话负责集成与验收。直接在用户指定工作目录施工，不另起缺少当前WIP的干净分支，不安装依赖或启动应用。

- PET-01（Complete，源码/隔离）：移植动作记录、回执及素材准入；修正playing替换、缺包回落和旧形态命令，相关RED/GREEN归档。
- PET-02（源码与构建完成，窗口未验）：接入既有Electron的沙箱透明窗、输入/生命周期及受限IPC；保留应用启动、DPI、托盘和退出策略。
- PET-03（源码/限定组合完成，外部联动待接）：原Session工具、plugin-state自有域、owner Remote和Client形态管理/保存恢复。人格/记忆沿用原拥有者；真实音频联动按下述剩余项继续，不当作已交付。

### CR-PET-01：持久形态与受限桌面桥（Accepted）

用户已在本轮确认卡明确回复“同意方案A，继续接通”。授权涵盖下述单一PetStore/pet.json format1、正式产品包与既有Electron内受限沙箱桌宠桥；不扩大为依赖安装、个人数据操作或启动应用/真实音频授权。

现有能力：Host产品包通过原Session工具执行，Electron主进程拥有窗口；目前没有桌宠形态文件或窗口业务IPC。原件只提供手动角色选择，无法满足AV-10的成长、保存和重开；完整helper会扩大现有应用的启动与权限范围。

方案A（推荐）：新增正式`packages/avenlo/pet`与`packages/client/ui-avenlo-pet`。一个Host侧PetStore拥有`$DSH_HOME/avenlo/pet/pet.json`（format 1），保存revision、用户选定形态/素材版本、成长开关/当前阶段/用户配置的阶段关联、有限已处理成长事件身份和窗口偏好；动作记录仅内存且有界，不复制Companion/Memory事实。形态素材清单与动作文件导入该拥有者的受控目录，解析仅允许本地包内素材、禁止路径穿越与任意模型URL，失败保留有效形态并报告。成长触发阈值/阶段数不预设，当前先支持用户配置及明确成长命令，自动触发规则仍待定。

现有Electron主进程创建`dsh-app://pet/index.html`专用沙箱文档和`preload-pet`。只新增桌宠显示/隐藏、几何/命中、带Session/形态版本的动作指令与实际回执通道，校验真实主frame、所属WebContents和窗口代际；不向桌宠文档暴露Host凭据、任意URL/文件、通用IPC或麦克风。原主渲染器继续拥有既有Remote连接，通过限定桌面桥转发执行数据。产品事件走`avenlo-pet`和官方followup/steer/inject，不伪装用户prompt；桌宠不读其他插件域。

备选B：保留PC独立helper和本地bridge，较接近原件，但增加第二套运行时、认证、打包与退出策略。备选C：只做浏览器overlay，没有独立桌面窗口，不能满足已确认目标。推荐A；具体持久化和桌面桥确认前，只推进不写盘、不注册特权接口的独立动作/素材和窗口工厂。

验收顺序：相关既有测试→新行为RED→模块GREEN→真实Loader/原Session工具与有界状态投影→两套合成形态切换/失败/保存/重开→Client/桌面桥/制品检查。窗口、多屏DPI、真实播放/音画和设备验收需另有实际输出；无启动或真实音频授权时明确列未验，不用mock替代。任何依赖安装、个人数据写入、应用启动、提交与发布保持原授权边界。

Ruling：Desktop的Host阶段Vite直接使用UI包已声明的`./src/client/player.ts`源码出口，内联到`lib/pet/pet.js`。原因是官方构建图先desktop-bundle后client-src，此时`./player`的Client产物不存在；不增加源码alias或假称制品出口已验证。独立审查确认与现有welcome源码资源模式一致，需验证无Client player.js时可构建、产物无TS路径/bare workspace import，并另验Client编译。

当前检查点：两席独立Sol/max审查的5个问题及其失败回滚、writer提交期残留均已按反例修复。隐藏prepare→Host确认持久化→activate→匹配activated回执后才就绪；IO期间失效的预备租约不被新形态继承。UI卸载有界等待租约归还，Host watch结束会隐藏窗口。原Session绑定、输入及用户动作复用官方冷会话resolver，历史输入去重用官方SessionQuery异步读取。未分叉Loop、未改Session格式4、MessageSourceMap基表或compaction。原件保持不变。

最终限定回归为16文件231项通过、exit0（[完整输出](.artifacts/pet-review-20261114/delivery-tests.log)）；源码引用构建及Host/Client两侧15个测试文件类型检查均exit0，定向oxlint exit0。Host、Client、Desktop静态产物构建均exit0。普通Node最早导入曾成功，但新增官方异步reader依赖后，最终导入因本机缺`@deepseek-ai/dsh-session-query`工作区链接而失败；不能沿用早期成功或用TS源码别名掩盖。现有离线链接确认卡仍未答复，未实际安装/链接。最终制品、命令与逐文件哈希见[verification.json](.artifacts/pet-review-20261114/verification.json)。官方Typert实际生成33包声明/codec，不手改生成物；首次和中途失败日志均保留。

本轮只完成本段源码范围，AV-10仍为Partial：Electron npm包为44.7.0，但本机可执行文件缺失，未运行可见悬浮窗、真实媒体、焦点/输入、混合DPI或设备验收；未打安装包。产品未装箱默认角色素材，需用户导入有权使用的形象包。通话按钮仅投递原会话意图，真实语音调用与实际音频驱动口型仍须语音路线接通，不能将speaking素材角色当已实现同步。全局bundle检查另受既有ACP测试fixture根格式阻断，本轮未改该范围文件。已有WIP全部保留，未提交/推送。

异常记录：Host作者文档命令意外触发pnpm11自动工作区同步，实际+3/-9、downloaded0及postinstall已完成，随后才中止文档命令。Root已停止各子代理pnpm调用并审计，未回退旧WIP，详情见[unexpected-sync-audit.json](.artifacts/pet-review-20261114/unexpected-sync-audit.json)。后续Root只离线生成锁文件（lockfile-only/ignore-scripts），未执行待确认的实际安装链接；前后检查module元数据/hooks及关键manifest无变化，冻结锁验证exit0。node_modules仍可能提示待同步，不能把已装npm元数据当Electron运行时就绪。

## 施工前调研归档：GPT式桌宠、对话动作与形态成长（2026-11-14）

以下保留施工前的事实与当时授权边界；当前源码进度和方案A确认以顶部施工记录为准。

用户明确Avenlo桌宠尚未开工，要求参考对应插件，以GPT原生桌宠为体验参照，支持语音/文字指挥动作，并再次强调成长变化。本轮仅调查与提出改造建议，未修改产品或参考原件。此前按用户当时要求使用三路gpt-6.1-terra/max；最新规则重读后不再发起该模型的新调用。初始记录为[GPT参考](.artifacts/pet-review-20261114/reference.md)、[现有接线](.artifacts/pet-review-20261114/current.md)、[插件复用](.artifacts/pet-review-20261114/reuse.md)。深入记录分别为[窗口与动作](.artifacts/pet-review-20261114/native-and-playback.md)、[形象与成长](.artifacts/pet-review-20261114/character-and-growth.md)、[原Session交互](.artifacts/pet-review-20261114/session-integration.md)、[Electron与Host边界](.artifacts/pet-review-20261114/host-integration.md)。

已确认行为见[产品要求第4节](docs/product/requirements.md#persona-pet)：逻辑模型统一理解动作意图；人格与形态分别成长，后者须实际换形并保存、重开恢复，当前形态与动作素材对应，用户可创建/替换形象及启停/调整成长。具体触发、阈值、阶段数、形态持久格式和接口仍为Proposed，不能照搬任务XP或把心情、等级变化当外观成长。GPT资产的九种状态与16视线方向只是参考，不固定Avenlo格式。

三路与主会话结论已归并。建议（Proposed）选择性提取暂选PC2005的窗口、菜单、动作播放，接Avenlo已有Electron；其完整main入口会改全局启动/DPI/退出策略，不直接嵌入。MerZlin借鉴角色包校验、换库释放、逐像素命中和混合DPI；dot借鉴所属Session/事件身份；whale-girl借鉴成长事件和分角色资源切换。PC独立LLM、memory.json和人设应改接原Session及既有拥有者。WebM、图集与Live2D需按素材适配，不据配置字段声称支持全部格式。

形态深查发现whale-girl的任务结算→XP/levelUp与手动switchCharacter并未连通，其文档仍把等级解锁外观列为未来功能；目标图片失败返回null，切换仍可能提交新角色。PC与MerZlin现有手动角色/素材切换也不构成完整成长链。形态版本需贯穿动作目录、执行和回执；新素材失败须按B6保留有效形态并报告，旧回调不得覆盖新形态。具体拥有者/存盘及事务策略待确认。

开工后建议先验证既有Electron内透明窗与单动作，再用两个合成形态验证切换、保存、重开和旧动作隔离，随后贯通原Session文字/语音→逻辑模型工具→实际播放回执。两个形态仅是测试输入，不是产品阶段数。真实用户输入与avenlo-pet产品事件分流，后者沿用followup/steer/inject，不伪装用户prompt。语音开口使用实际播放事实；现有voice直读companion、转写speaking与非零outputLevel缺失列为待对齐，不改另一AI所有的源码。

确定性证据：PC原件播放记录32项通过，exit0；另加“播放中A→下发B”反例失败，exit1，A仍为playing，源码SHA256前后一致。Avenlo桌面权限/转发3文件38项通过，exit0，均为mock/隔离测试。[原件日志](.artifacts/pet-review-20261114/upstream-playback-tests.log)、[反例](.artifacts/pet-review-20261114/playback-ownership-probe.json)、[桌面日志](.artifacts/pet-review-20261114/desktop-seam-tests.log)保留。实际窗口、多屏、音画、真实模型、成长重开及安装包未验。PC代码MIT与角色素材非商用许可分别核对；本轮没有桌宠产品实现或安装/启动授权扩展。

## 当前查询：大肥鱼参考音频（2026-11-14，用户已确认声线）

用户试听Fish Audio“蓝色大肥鱼”公开试听后明确确认“对，就是这个声音”。该MP3已确定为后续阿里云实时模型声音复刻的参考声源，文件SHA256再次核对一致，fish-blue-source.json已记录确认。阿里云创建音色仍待执行，Fish的源模型ID与阿里云复刻返回的voice_id分别记录。

用户试听后指出此前可爱/温柔两份与当前抖音、短视频常见声线有偏差，原选型状态改为未确认。现追溯到zbsdsb/dafeiyu-ai-vtuber抖音直播配置，明确使用Fish Audio公开音色“蓝色大肥鱼”，ID为fe50cdf3040449298470d58ff0991e1d。已下载该公开音色既有试听到[蓝色大肥鱼-Fish公开试听.mp3](.artifacts/dafeiyu-voice-reference-20261114/popular-candidates/蓝色大肥鱼-Fish公开试听.mp3)，逐帧读取为10.789秒、44.1kHz、单声道MP3，来源与SHA256在同目录fish-blue-source.json。未请求付费合成，用户已确认该声线，阿里云实际复刻未验。另保存同名RVC训练集两份原始切片作对照，其与SSR热门声线的直接来源关系未确认。

用户要求从GitHub等来源找到可供阿里云实时模型复刻的大肥鱼参考音频。已核对阿里云Omni声音复刻指南，从Esmerubphire/FeiyuVoice-CosyVoice3的Hugging Face发布版f37e9d1dda26e8b45b4e9f1b4c347c0a07b797e2下载两份参考音频及来源声明。温柔版gentle_N10.wav实测10.02秒、40kHz、单声道、PCM16、801644字节，文件头与数据一致，原样整理为[大肥鱼温柔参考音频](.artifacts/dafeiyu-voice-reference-20261114/大肥鱼-温柔-10秒-参考音频.wav)。可爱版2.74秒，未达到至少3秒的要求。技术检查与来源、SHA256见[validation.json](.artifacts/dafeiyu-voice-reference-20261114/validation.json)。阿里云实际创建音色尚未调用，跨平台复刻及商用授权尚未核实。当前项目默认目标模型为qwen3.8-omni-flash-realtime，创建音色时target_model需与实际通话模型一致。此次仅下载和离线检查素材，未修改语音产品代码或配置。

## 当前修正：旧空白初始档案接续（2026-11-14，In progress）

用户截图仍显示Avenlo空背景。源码默认已写入，但已有persona.json直接返回，遗漏旧初始模板接续。现由插件apply在发布状态、登记Remote之前调用同一Store的初始化接续：在文件锁内完整匹配旧空白模板才应用“大肥鱼”默认值，先校验当前预算，备份原字节到persona.json.before-builtin-defaults，再原子提交。旧模板与用户刻意设置成完全相同内容无法区分，这是本次限定匹配的实现取舍。自定义名、背景、口吻、关闭成长或非空成长均继续读取。

定向RED为6失败/7通过，首轮Store及global-view GREEN为17项通过。追加并发、取消及真实production Loader后20项通过，Loader验证旧档案经owner globalCurrent返回大肥鱼、完整背景、口吻及3条成长。独立复核发现UTF-8字符串备份不保留非法原字节，新增反例先红，再改Buffer读取/比较/备份。最终default-persona、profile-tools和production Loader三文件39项通过，包级编译与Host库构建exit0。小预算夹具改为同字节长度的自定义名，继续验证完整域预算拒绝。全部原始日志保存在既有证据目录legacy-starter-*及legacy-final-*。

只读核对当前开发档案dsh/.artifacts/dsh-home-dev/avenlo/companion/persona.json已由启动接续更新为大肥鱼，背景264字符、口吻84字符、成长3条，原档案备份存在。该证据证明当前持久档案已更新，页面截图仍需重新读取资源确认。源码修复归store.ts/index.ts及对应测试，测试资料隔离，未通过网页填写个人档案。

## 当前追加：插件内置“大肥鱼”初值与状态高亮（2026-11-14，In progress）

用户明确要求把默认值写进插件源码，名字定为“大肥鱼”，基础背景、自定义口吻、初始成长、作息、今天和明天日程及模拟周期由本轮补齐；心情标签增加区分色。沿用CompanionStore及其私有life/body子存储。模型与网页中的个人资料填写已停止，先前3088写入已恢复原字节。

默认作息采用09点醒、01点睡，首次建立两份确定性角色日程。模拟周期采用28天、经期5天、波动0，首次以本地初始化日往前11天作为固定起点。life初始化使用已有life-settings.json作为完成标记，在锁内保留存在文件并最后写标记；body仅在文件缺失时初始化。来源标为builtin-default并纳入现有生活投影，已存自定义及显式清空继续读取。上述默认值为本轮创作和实现选择，验证使用隔离资料。

源码、接线及样式已完成，默认人设、生命周期与相关用例均已按红灯实施。完整回归31文件416项中406项通过，10项旧空资料夹具失败；修正主目录及两个旧资料子目录夹具后，generation16项通过，lifestyle-runtime48项通过。当前有效证据合计覆盖416项，完整原始输出保留，包括失败记录。包级编译、Host库构建及Client库构建均exit0，README两对配对检查exit0，Impeccable机械扫描无报告项。独立Sol/max复核本次9个默认相关文件，未发现阻断或高严重项；并发和预置半成品恢复已测，真实写失败注入及跨日中断未测。

真实窗口曾定位并确认hidden被flex覆盖，之后已修复。最终窗口复验因Computer Use无法确认浏览器URL而被工具停止，本轮没有最新截图验收。真实计费模型、设备和安装包仍属未验。完整日志与逐文件审查归档在本机[本轮证据目录](dsh/.artifacts/terra-context-review-20261113/summary.md)。

前序最新有效证据为两包30文件394项通过、包级编译与Client/companion库构建exit0。此后独立审查发现受保护任务回合的添加指令可被扩大为删除，已补真实Loop红灯并收紧到首个明确指令的具体动作，待合并本次默认值后统一回归。整仓typecheck四门通过，Host聚合受另AI语音包的模块增强目标及测试错误阻断，详见[typecheck诊断](dsh/.artifacts/terra-context-review-20261113/typecheck-diagnosis.md)；本轮保持语音源码所有权边界。

## 当前修复：任务上下文与搭子编辑（2026-11-14，In progress）

用户已要求修复上轮复查问题，并追查普通文字及语音共同出现的 `Not Found`。本轮继续沿用下方复查报告，三路分别负责任务授权与官方队列身份、资料分页与任务投影、UI草稿与owner并发编辑。语音和桌宠由另一AI负责，本轮仅追查共用请求错误。最新全局规则限定Sol/Luna，旧Terra写入者已停止交接，仅留下新增反例，后续worker使用Sol/high。主会话统一运行定向红绿测试；完整窗口与真实模型验收另列。

实施裁定为15分钟限制生成写入权限，排队超期后仍保留有界任务身份和只读资料，领取时标记expired并拒绝写入。同一受保护生成目标仍要求票据与原CAS基线。日程编辑从同一Store读取实际已见基线，日记比较将被覆盖的正文、日期和心情。继续使用原CompanionStore，格式与核心Loop不变。新增查询参数及owner读取接口只补现有功能调用方。

当前检查确认代码及base bundle已注册搭子初始化入口，3088专用home已有persona/mood/vitals文件；检查时3088无监听进程，现运行实例初始化与请求编号根因尚未确认。修复证据继续保存于本机[复查目录](dsh/.artifacts/terra-context-review-20261113/summary.md)。

用户随后反馈Not Found已修复，本轮未定位其根因。用户明确授权按核验清单移走src编译残留，2,896项已逐文件SHA256校验后移动至同目录generated-src-backup-20261114，手写声明及TS保留。此前FiberState.UNLOADING加载失败随源码解析恢复消失。UI与life-store当前7文件136项通过，Host整包回归和类型检查仍在收尾。

用户追加可直接使用的初步人设，随后明确要求写进插件默认初始化源码。先前将初稿写入3088个人预览数据的处理已纠正，依据写入内容逐字段比对后恢复原文件并核对原字节，证据为persona-initial-20261114/reverted.json。3099网页提交因Host断连失败，检查页已关闭。本轮改为首次缺persona文件时创建268字角色背景、初始口吻及3条模拟成长设定，已有记录继续读取。名字沿用Avenlo，性格为温和、好奇、有主见、略俏皮，角色空间为有书桌书架和绿植的虚拟小屋；均属本次默认创作选择。新默认反例7项中4项预期失败、3项通过，正在按红灯实现源码。

真实3099窗口定位到未激活生活面板hidden=true但computed display=flex，来自父布局规则覆盖；已增加局部隐藏规则保留挂载草稿。用户另要求优化亲密度滑条，沿用DSH主题和原生0至400交互，整理为左侧名称、右侧数值、细轨道与清晰焦点。UI新测试和真实页面复验进行中。

## 当前复查：任务上下文与搭子UI（2026-11-13，发现待修项）

用户要求Terra多路复查，范围限定在本会话负责的记忆、人设、生活UI及任务上下文。三路gpt-6.1-terra/max分别检查取数投影、后端生命周期、UI与Host接线。前一批工具会话失去代理记录且无结论，已按相同范围恢复，最终三路报告均已保存。

主会话核到的重点为生成回合可省略request_id走普通写入，试说意图也未约束普通生活写入；官方队列steer触发discarded后删除登记，原消息却继续执行；未来日程空编辑器覆盖、生活顶层切页丢草稿、日记日期/心情的并发覆盖。作息嵌套分页、长hint尾部、近期计划参考和已有目标月复盘四项由纯内存合成探针复现，四个目标断言失败，命令exit1，源文件指纹一致。周期资料覆盖信息、重要度草稿残留及测试与新UI不一致另列待修。过期队列策略、锁等待跨期限、多任务预算分支单列待裁决或待证明可达性。

本轮完整Host/UI/浏览器复现与全量测试尚未运行。现场确认Typert生成物已包含enqueueStyleTrial，先前“未生成”已不代表当前磁盘状态。普通明确忘记及已批准的关联清理沿用用户决定，不增逐条审批。当前源码仍有明确缺口，修复与最新版本验收需继续。

报告与准确行号见本机[复查汇总](dsh/.artifacts/terra-context-review-20261113/summary.md)，该目录保存三路原报告、合成探针及完整reviewed/skipped清单。OCR规则与内层源码preview均exit0，主会话核对的关键源码指纹与报告一致。此次产品源码未修改。

## 当前施工：按操作提供任务上下文（2026-11-13，源码与用例已写，生成和验证待安排）

产品功能盘点补记（2026-11-13）。当前产品源码还新增了avenlo/voice并登记到web-app，包含Codex/阿里云提供方及设置/通话UI。源码中prompts.ts允许语音模型直接回复普通聊天，controller.ts的handleProviderAudio直接转发提供方音频，这与产品要求第3节由逻辑模型决定全部可说内容仍需对齐，真实通话验收待核。memory默认入口仍使用关键词/BM25检索，experience与semantic模块未进入默认工具链。companion的automation尚为unbound骨架。图、工作区知识库、产品观察、桌宠/形态成长及生成式讲解仍缺正式产品接入，教学执行边界、品牌和Electron安装交付仍待完成。此记录为源码盘点，当前运行验证继续延后。

用户在阅读规划后明确“那你去跑啊”，现按该规划实施，子代理使用`gpt-6.1-terra / max`，主会话负责接口定稿与整合。用户“待会再验证”的安排继续有效，当前写入源码与用例，运行验证另行安排。既有UI源码改动保留，交付目标仍为2026-11-15（Asia/Shanghai）。

三路已启动并冻结共用接口。`projectLifeForModel`补充显式today参数，新增`lifeReadAnchor(today, query)`统一周期末日取数及9999末日处理。第二路同时拥有companion/tsconfig.json的既有system-prompt引用接线。第三路补充拥有lifestyle-runtime.spec.ts和UI mount.client.spec.ts，覆盖实际工具与入口。身体采集时间统一ISO字符串，目标日期另属任务参数。各路完成前保持单一文件写入者。

三路Terra/max已交回源码和用例，主会话完成接口与调用方的源码整合。取数、任务required provider、生命周期、工具查询、owner试说Remote及Client回调均已写入。作息生成经主会话裁定，使用固定目标日所在ISO周，补齐同周历史日程，同时保留工具无参get的原近期语义。15分钟只限制写入授权，已领取任务的资料持续到当前turn结束。此次只编写和阅读源码，尚未运行测试、类型、Typert生成、构建或浏览器。

必须保留的交付边界包括官方fork仍继承已完成回合的历史快照，实时任务provider隔离不清除该历史。24KiB是单次完整投影上限，历史累计token需另验。异常旧日程超过1440个重叠原始项时，仅提供剩余位置，尾部需从原记录查看。新增Remote要求后续先生成Typert再检查Client，README配对也留待该阶段，旧通过记录不覆盖本次源码。

### 目标与现有能力

每次需要逻辑模型生成内容的操作，都在原根Session取得基础上下文和与该操作相关的生活资料。Session提供对话历史，既有plugin-state提供已批准人设、成长、心情和基础生理，memory近期provider及检索工具提供获准记忆。CompanionStore继续拥有life/body，知识库按产品要求第7节独立工作。

当前缺口在companion/src/generation.ts与lifestyle-tools.ts。生成入队正文包含类型、日期和请求标识，覆盖校验快照仅供Host使用。生活get固定当前日期，身体get遗漏note/alwaysPrompt/extraPrompt。已有FakeAdapter主要覆盖原会话调用和保存，尚未证明相关资料进入实际模型请求。

### 方案取舍

| 方案 | 收益与代价 | 规划结论 |
|---|---|---|
| 任务执行期间注册有界required context | 首次请求前取数，每step及overflow重试刷新，需补请求生命周期和清理 | 推荐，以下方案以此展开 |
| 由模型先调读取工具再生成 | 沿用工具结果，但保证先读需增加执行顺序约束，并可能增加模型轮次 | 保留为按需补充读取能力 |
| 点击时把资料正文附入用户消息 | 接线较短，但排队期间会过时，也会把资料混入真人消息来源 | 不采用 |

源码可行性已按当前文件核对。agent-loop/src/agent.ts的preStep先claim输入，再assemble。generation现有inbox/claimed同步监听可据此激活任务。system-prompt/src/index.ts的refreshContext会重新求值required provider，首次为空的已注册provider也可重新出现。此处为源码依据，运行验收仍待安排。

### 建议实现

companion包登记`avenlo-companion:task`，使用`systemPrompt.context({ required: true, interpolate: false, order: 240 })`。仅为实际被原根Agent领取的任务提供资料。基础人设和近期记忆仍通过各自现有入口读取。任务资料作为runtime-context的数据投影，保留来源、时间和模拟标记，资料正文不进入真人消息的事实来源。

provider和工具共用包内纯投影函数。建议新增`companion/src/context.ts`，职责限于日期选择、可见性过滤和有界呈现。它接收现有Store返回的DTO，不持有存储、调用模型或维护订阅。工具查询与自动上下文采用相同的来源规则，先筛选获准条目，再按目标日期、周期与优先级取数。

| 操作 | 自动提供的任务资料 |
|---|---|
| 日记、日复盘 | 目标日已有日记、当日日程、相关承诺、有效作息、当前身体说明 |
| 周/月复盘 | 按ISO周/自然月选择日记、复盘和日程，附范围、覆盖数量及缺失情况 |
| 指定日日程、明日计划 | 目标日已有计划、有效作息、目标日相关承诺、近期计划参考及当前身体说明 |
| 作息生成 | 当前作息、相关近期计划与说明、当前模拟身体状态 |
| 口吻试说 | 同一已保存人设、口吻、心情、近期记忆及当前身体说明 |
| 用户直接编辑、开关和模拟状态调整 | 沿用owner接口与当前Store值、版本/预览及来源，成功后发布更新 |

身体数据区分`capturedAt`对应的当前状态与任务`targetDate`。已有身体配置及当天有效的extraPrompt进入模型可见投影，敏感内容沿用现有保留规则过滤并标明省略。历史/未来日期不会被标成当前生理事实。日、ISO周、自然月范围复用calendarDate/periodKey，覆盖跨月、跨年、闰日和支持历法的边界。

建议接口由第一路先冻结，均属包内设计。

```ts
type LifeReadQuery = {
  date?: string
  period?: 'daily' | 'weekly' | 'monthly'
  offset?: number
  limit?: number
}
type TaskContextRequest =
  | { requestId: string; purpose: 'generation'; kind: CompanionGenerationKind; date: string }
  | { requestId: string; purpose: 'style-trial' }
```

第一路提供`resolveLifeRange(date, period)`、`projectLifeForModel(overview, sessionId, today, query)`、`projectBodyForModel(body, capturedAt)`及`renderTaskContexts(views, maxBytes)`，结果类型同文件拥有。第二路提供桥上的`renderContext(agent, signal)`和`enqueueTrial(agent, signal)`，第三路只消费这些接口。未传新查询参数的get保留现有近期视图与各集合上限，显式date默认按日筛选，显式period未给日期则采用当前日定位周期。分页offset从0开始，显式limit建议1至20，越界明确拒绝。write继续拒绝读取专用参数。

投影结果带`from/to`、`capturedAt`、可见条目数量、`hasMore`、分页位置和截断说明。建议同一Session全部活跃任务资料合计上限24KiB，作为待评估初值。优先保留目标、来源、时间、身体说明和直接相关产物，超出部分提供明确的条目索引和按日期/周期分页工具入口。敏感/不可见资料先过滤，缺失内容明确为空。是否需要更高上限留待模型请求大小验证，不把数量上限当成完整历史已读。

### 请求生命周期与提交

1. 点击时固定原根Session、操作种类、目标日期及覆盖校验基线。排队中的请求仅登记意图。
2. inbox/claimed后记录真实turn，provider从同一Store读取执行时资料。一个turn领取多个请求时全部列入有界任务清单。
3. 每step与同step overflow重试重新投影，读取操作保持无落盘副作用。目标产物的写入仍执行既有CAS和一次性授权。
4. 将“写入授权已消费”与“任务上下文仍活跃”分开表示，消费后拒绝复用写入票据，资料可持续到当前turn结束。
5. turn结束、丢弃、取消、Agent销毁及插件卸载时按对应请求清理。保留15分钟授权期限，过期提交明确失败。排队任务、其他根会话及子任务不得借用活跃任务资料。
6. 试说建议补owner Remote `enqueueStyleTrial(agent, signal)`，登记只读任务意图后进入原Session。它不发放生活产物覆盖票据。Client继续使用点击时捕获的Session，接口生成走现有Typert流程。

### Terra实施分工

所有路径以`dsh/packages/`为根。各路只写分配文件，公共接口由主会话定稿。第一路产出接口后，第二、三路并行接线，主会话负责整合和后续验收。

| 路线 | 独占文件 | 交付与依赖 |
|---|---|---|
| 1．取数、日期和投影 | avenlo/companion/src/context.ts（拟新增）、必要的life.ts日期函数、tests/context-selection.spec.ts（拟新增） | 复用并集中现有lifeView过滤规则，给出生命周期路和工具路共用的纯函数及边界用例源码 |
| 2．原Session任务上下文 | avenlo/companion/src/generation.ts、index.ts、package.json、tests/generation.spec.ts、tests/task-context.spec.ts（拟新增）、tests/lifestyle-loader.spec.ts | 活跃请求登记、provider、授权消费与清理，使用第一路投影；声明已有system-prompt工作区依赖 |
| 3．工具与入口 | avenlo/companion/src/lifestyle-tools.ts、remote.ts、tests/life-model.spec.ts、body-model.spec.ts；client/ui-avenlo-memory/src/client/style-trial.ts、mount.ts及对应style-trial测试 | get支持目标日期/周期/分页，补身体说明，接试说Remote；使用第一路投影和第二路桥接口 |

主会话处理接口冲突、文档、生成流程与最终差异。Session/Loop主干、format4、MessageSourceMap、compaction及plugin-state过滤保持既有实现。life/body继续由原CompanionStore私有持有。长期语义召回仍有独立未完成项，现有词法检索不能记作真实语义召回验收。

### 后续验证清单

- [ ] 先读取将改动包的既有检查证据，验证阶段按当前源码先补缺口反例再回归。用户安排验证前只编写源码和用例。
- [ ] 捕获模型实际请求，断言首次生成已包含对应资料，而非仅检查工具可调用或输出保存字样。
- [ ] 历史日期、ISO跨年周、月末、闰日、空资料、多个请求合并领取均选到正确范围。
- [ ] 排队期间资料变化、同step overflow重试、中途改说明及删除资料均读取当前有效内容。
- [ ] 另一根Session、子任务、未知旧来源、敏感旧记录和无权限条目得到正确隔离。
- [ ] 验证全局资料仍由单一Store拥有，任务结束/取消/过期/卸载后的有效投影无残留。
- [ ] 验证get省略日期的旧调用、已有写入参数、一次性授权、CAS及无Session的owner编辑入口。
- [ ] 验证试说绑定原会话、生成授权不误用于试说，以及完成写入后的下一步仍能读取任务资料。
- [ ] 验证资料上限、分页和截断标记，故意放错日期或漏掉说明时测试应失败。
- [ ] 最后统一执行typecheck/Typert、两包定向测试、正式库构建及隔离浏览器链。使用已装依赖，真实计费模型调用另按已有授权边界处理。

## 前序切片：实际窗口排版与操作分组（2026-11-13，源码整理完成，验证待安排）

用户补充要求每项模型操作都带相关上下文。当前源码核对发现后端仍有待补项。原Session历史、companion人设/心情/基础生理投影和memory近期provider已有接线。generation.ts的入队正文只带生成类型、日期和请求标识，目标快照用于覆盖校验，生活资料由模型另调get读取。lifestyle-tools.ts的身体get结果遗漏note/alwaysPrompt/extraPrompt，生活get固定按当前日期读取。需补齐任务相关资料与目标日期的上下文路径。此前FakeAdapter覆盖原会话工具保存，对上述上下文完整性覆盖不足。本次为源码核对，验证继续按用户要求延后。

用户随后明确“待会再验证”，要求继续调用模型修改UI代码。当前阶段转为源码整理，验证延后。两路Sol/high分别独占人设/口吻组件和记忆管理组件及各自局部CSS，Root独占生活页、公共样式与locale。此前99项测试及浏览器证据对应前一阶段，后续源码需在用户安排的验证阶段重新核对。

两路已交回写入权，Root完成源码整合。人设/口吻按档位、开关说明、词表、自定义口吻分组，成长的输入、编辑与管理分行，确认弹窗展示全部新旧设置字段。记忆管理保留默认展开录入，更正/置顶/忘记外显，来源与重要度展开查看，草稿显示选择数量。生活页将日记与承诺前置、生活设置后置，日期和编辑字段归组，手动操作和生成操作分组。新增两份局部CSS及两对locale键，沿用既有Host调用。用户延后验证之后未再运行测试、类型、构建或窗口检查，浏览器当前显示上一轮构建。

用户要求亲自打开显示器核对样式与排版。已用Computer Use打开实际Chrome中的3088，观察到周期表单三列加单项、字号偏小、滑条过宽和导航对齐问题。当前仅调整既有UI布局与样式，采用960px正文宽度、统一字号与间距、固定页头、按容器宽度切换表单和口吻选项列数，并并排呈现今日/明日日程。保留当前窗口的编辑现场，构建后另开预览核对。沿用Impeccable与Superpowers执行流程，验证受影响Client类型、99项既有UI测试及浏览器操作。

## 前序切片：生活UI与原Session工具链（2026-11-13，限定验收完成）

用户追加原逻辑模型接通、苹果风设置页及去掉全局记忆的冗余范围；最新确认内容同时做到“直观状态在前、详细指标可展开”和“通用称呼、不写死性别”。当前链为`owner点击→原根Session/官方Loop→逻辑模型工具→同一CompanionStore→Remote资源流→生活页`。life/body继续由原CompanionStore私有持有，不加第二Store、不进plugin-state或每请求提示；不接自动引擎、语音、桌宠及第一人称长期记忆。

已接生活/身体工具、一次性生成授权与目标锁内CAS，实际写入重验开关和真实工具回合。UI外层“她”改为“生活”，默认显示心情和身体感受；递质/激素、补充说明及可选周期展开查看。指标与周期配色来自固定home@1.3.4 BodyTab.vBar/PHASE_COLOR，保留MIT归属。owner记忆固定all查询、手工新增global，旧受限记录不迁移或放宽权限。

最终类型检查5门通过，UI官方入口6文件99项通过，Client库已重建；Host沿用本轮合并后21文件215项通过的对应源码证据。抽象界面2项先红后绿；独立Sol/max复查提出的展开状态重置，以真实body空窗反例先红后绿修复。Luna/max仅提取原件颜色，Root完成写入及验收。新增全局规则生效后不沿用此前Terra路由。

真实3088隔离Web/HTTP/WebSocket/浏览器通过11组检查：保存落盘、换月取消旧读流、保留展开、第二窗口不选原会话仍共享状态、日记手写、原Session生成工具保存、队列回执不冒充保存、作息、来源菜单键盘、明暗主题及窄窗口。FakeAdapter仅有初始化1请求及生成2请求/1工具调用；生成未新增Agent，仍回原Session。第二窗口由官方导航产生的无输入空会话与生成分开核对，不误当第二工作Loop。真实计费模型未调用，不将该证据写成Provider效果验收。

命令、退出码、逐文件指纹、原件对照、失败脚本处置、审查清单和截图见本机[交付证据](dsh/.artifacts/companion-complete-20261113/ui-delivery-validation.json)，原始浏览器报告为同目录`model-browser-final-3088.json`。3088已恢复原专用home；Goal仍由用户清除，未重建。pnpm仍报告既有companion清单/锁文件同步告警，本刀只用已装依赖，未自动安装或修改锁文件；干净安装、真实模型、Electron设备及安装包未验。未提交或推送，本刀停止，等待后续范围。

## 前序切片：life/body最小纵向链路（2026-11-13，代码及包级检查已通过，浏览器未验）

用户最新明确停止新增功能，只收尾`CompanionStore私有life/body→已有Remote→typert→Resource帧→owner页“她”→同一Store写回`。Host子存储不重写，不另起Store/browser store；不接第一人称工具、生成桥、自动/主动引擎、语音、桌宠。先前P1子代理已中断，已有文件保留未接入，不算本刀交付。用户已清除Goal跟踪，后续按本执行入口收尾，不自行重建Goal。

1. 已首跑`pnpm run typecheck`（已装依赖，环境禁止自动安装）：exit1。Host compiler通过；Host Typert因watchLifestyle未标stream而报symbol-keyed property；Host aggregate另有4份旧WIP测试夹具11条TS错误。Client两门因依赖失败跳过，完整日志`dsh/.artifacts/companion-complete-20261113/vertical-typecheck-initial.log`。
2. 已修`watchLifestyle`为官方`@Remote({mode:'stream'})`；Resource将裸DTO包成`{ok:true,value}`且abort直接返回。三项新帧/地址/abort反例先红后绿，resource共8项通过。
3. Terra/max仅编写新的CompanionLifestyle容器与测试，限定本地tab/day/month/revision和官方useResource；主会话随后挂owner/page专有“她”页签，生成按钮本刀不提供。
4. 旧WIP测试仅补类型夹具，不放宽断言、跳过检查或继续P1功能；最终统一重跑typecheck、companion与ui-avenlo-memory测试、真实3088合成资料读写/换月/卸载abort。

life/body不加入CompanionSnapshot或plugin-state，不改Session/Loop/format4/MessageSourceMap/compaction。沿用MIT归属；不安装、提交、推送或打安装包。包导出、说明及README配对在本刀最后同步；真实界面未完成验收前不标Complete。

## 前序授权：补齐参考插件功能链（2026-11-13，本刀未纳入项后续处理）

用户在五图功能复查后明确要求“自定义目标，把这些功能都接上”，并澄清“登录”为“动工”。功能范围已授权：口吻完整交互与原Session试说；全局记忆搜索、来源筛选、置顶/重要度和学习；心情控制、模拟身体/周期；日记、日周月复盘、承诺；日程作息；AI自身经历和语义召回。此前51项UI绿测只覆盖已有路径，不代表上述范围完成。持续Goal已建立，不改交付日。

主会话唯一写入及runner，子代理仅只读取证。85项当前源码/测试/文档副本保存于`dsh/.artifacts/companion-complete-20261113/`；不回退旧WIP。使用Superpowers的writing-plans/executing-plans和TDD，已有明确需求不再重复构思审批。继续原地施工以保留现有未提交实现和3088预览，不另建缺少这些改动的worktree。

| ID | 状态 | 本步产出与退出条件 |
|---|---|---|
| CF1 | In progress | 先跑三包既有测试；按原件恢复口吻档位按钮、推荐与说明，保持保存确认、草稿、CAS和键盘操作；新反例先红后绿 |
| CF2 | Ready / Accepted | 用户明确回答“同意，按原件结构完整接入”：原件身体/日记/复盘/承诺/作息/日程结构新增至CompanionStore目录；记忆置顶/重要度由原MemoryStore另存元数据，不复制事实，不升级现有长期库 |
| CF3 | Proposed | 接原Session按钮动作、记忆搜索/来源/置顶/重要度、主模型学习；真实Loader及HTTP验证，入队回执不能冒充生成成功 |
| CF4 | Proposed | 移植身体/周期纯逻辑、心情控制、日记/复盘/承诺、日程作息与官方调度；生成由同一逻辑模型完成，实际生成结果与Session事件关联 |
| CF5 | Proposed | AI真实经历来源及语义/混合召回；正文修订/范围/删除先过滤，真实嵌入服务及数据出站另需明确选择 |
| CF6 | Proposed | 全功能清单、三包回归、正式产物类型与exports、真实Web/HTTP/浏览器及独立审查；逐项报告未验，不用局部绿测替代完整能力 |

**CR-CF2初案（Superseded，未曾获用户确认）**：此前提出新增`life.json`聚合格式及长期库format3；用户要求直接用参考插件，进一步源码核对也表明这不是AI自身经历接入的必要前提，故不实施该初案。现有MemorySessionSource已能保存Session、任意合法事件seq及observed来源；真正待改的是tools.ts的真人消息专用途径，应保留原路径并增加Host核验真实工具事件的专用工具，不能把任意成功工具结果当作任意自然语言结论的证明。

**当前适配方向（Accepted）**：用户在具体落盘方案的确认卡回答“同意，按原件结构完整接入”。身体/周期、日记/复盘、承诺、作息和逐日日程搬原件字段与确定性操作，替换写死QQ目录、私有模型调用和全局缓存。继续由现有CompanionStore拥有角色产物；MemoryStore拥有事实和独立置顶/重要度元数据，不复制事实正文、不升级现有长期库。不迁移或覆盖用户已操作资料；测试只用隔离数据。用户主动生成按钮回原根Session，后台动作复用官方schedule及非真人来源。

**本轮已取得证据（仍在施工）**：基线29文件452项exit0；口吻档位反例2项先红后绿，随后试说及接线共59项UI通过；跨分页现状搜索/来源筛选连原Store及Remote，6文件83项exit0；身体周期纯移植5项、Mneme嵌入适配6项离线测试通过。新增Remote后首轮Client类型失败因生成协议未更新，按官方typert构建memory后复验类型exit0；未删类型约束或手改生成文件。身体/嵌入纯模块尚不能计作完整产品接入或真实语义验收。

**外部边界**：DSH现有聊天provider没有embedding接口。可先复用Mneme的余弦、RRF、指纹/失效纯逻辑并接可配置provider；真实语义验收需用户选择嵌入服务和数据/费用边界，不读取现有聊天密钥、下载模型或静默调用远端。不得提交、推送、安装新依赖或打安装包；已有3088预览授权继续沿用。

## 当前UI对齐：直接移植大肥鱼页面结构（2026-11-13，限定验收完成）

用户再次明确要求对照大肥鱼直接抄UI。本轮只对齐已支持的人设、人格演化、心情/生理、记忆管理：固定home@1.3.4 client.js的PanelHeader（6841起）、Card/Field/Btn（2356–2460）、PersonaTab名字人设双列表单（5290–5360）、PersonaEvoCard（4478起）及SafetyTab/LearnTab已有管理卡片；不再保留自行拼出的先只读再展开表单。保留原有Store、Owner接口、确认/CAS、记忆格式2及模型限制，不新增后端功能、模型、依赖或数据迁移。原件不适用的QQ/推送/周期等功能保持原范围。

Root唯一UI写入与runner；开工18项源码/测试/工程入口副本在dsh/.artifacts/dafeiyu-ui-20261113。表单常显反例、手动记忆输入框名称反例均先红后绿；已移植原卡片、双列表单、紧凑页签与保存行，不再要求先点“编辑人设”。表达设置有单独保存入口，继续保留既有确认及CAS。

- UI定向3文件51项exit0；包类型、Host/Client库构建及聚合类型门禁、README配对与限制/模型体验检查均exit0。Client聚合首轮发现测试误用不支持的exact选项，移除后通过，原失败输出保留。6项Client源码与生成source map逐项一致。
- 多路核对采用Impeccable保真、Web Interface Guidelines表单/可访问性及UI/UX Pro Max焦点/反馈检查。两路Sol/max独立只读审查分别覆盖本刀8项和7项文件；输入框可访问名称不含可见标签的问题已修并回归。暗色页签低对比候选经计算样式核实为切换动画未结束时截图，稳定文字为rgb(207,211,214)，未据此改配色。
- 隔离真实Web profile、HTTP RPC、浏览器及Store写入通过：无选中Session完成全局记忆新增/更正/忘记、人设保存、成长增改/置顶/停用，已核对落盘的记忆格式2及owner-ui来源。合成数据、Agent创建0、模型生成0；不是用户现有资料的写入验收。

[验收索引](dsh/.artifacts/dafeiyu-ui-20261113/validation.json)含命令/退出码、当前文件指纹、原件段落、审查处置及桌面明暗/窄屏截图。浏览器预览在http://127.0.0.1:3088/运行，沿用原专用home；重启前后4份用户已操作的数据文件哈希一致。现有标签页可能需要完整刷新以加载最新Client；未声称已核对用户当前标签页。未新增整仓GUI通过结论，既有无关Markdown预览超时仍单列；真实模型、设备及Electron安装包未验。未改后端、安装、提交、推送或打安装包，本刀结束。

<a id="companion-settings"></a>
## 前序修正：按大肥鱼移植可编辑设置与全局记忆管理（2026-11-13）

用户在真实3088页面指出人设只有展示、“记忆不是全局的吗”“用户如何修改”，并明确“就抄大肥鱼”。此前UI限定完成不能代表完整用户修改体验，该结论撤回为待补。原件依据是home@1.3.4 client.js的PersonaTab（5090起）、PersonaEvoCard（4478–4647）、SafetyTab全局记忆文本框（5551–5564、5609–5624、5871–5920）；保留编辑/保存/取消、条目增改/置顶/启停/删除及全局管理流程，换成DSH组件和既有Store。原件第二模型演化、基准重置/批量覆盖、周期/激素、知识库及home API不因UI移植获授权。

已授权的人设/成长修补：同一CompanionStore、用户专用Remote，不依赖选中Session；保存人设展示新旧值及全局影响，用户确认后以原值CAS提交。成长复用原保留校验，不改模型来源及鉴权。17项真实临时文件新反例已先红；Sol/high仅写companion后端/共享校验，Root写UI并统一runner。62项开工源码/测试副本在dsh/.artifacts/companion-settings-20261113。3088受管终端93790继续运行，数据目录为dsh/.artifacts/avenlo-browser-20261113/home，不自动改用户已操作的数据。

全局记忆管理的必要适配（Accepted，本地限定验收完成，证据见本页当前UI对齐）：用户已明确回答“同意，按此方案补全全局记忆管理”。原MemorySource和MemoryView必须携带Session，不能伪造会话来安置无会话编辑。保留同一MemoryStore，为人类UI增加Host私有管理能力和Host生成的owner-ui来源；模型原MemoryView/工具规则保持，记录的global/workspace/session范围不自动改变。管理视图可读与模型事实共同生效/冲突判断分开。敏感、范围扩大和草稿决定绑定Host保存的精确预览与一次性身份，不接受客户端owner/confirmed开关，凭据继续拒存。旧format1及其来源兼容读取，保留旧库备份，首次真实写入写format2；官方Session4和近期会话来源不改，不声称可降级。此批准来自用户回复，不来自Sol/max评审；真实运行目录中的用户数据不由测试或启动过程自动迁移。

<a id="companion-ui"></a>
## 当前交付：搭子导航与状态UI（2026-11-13，限定验收完成）

用户确认红框左侧导航位置后要求“补齐UI”，并指定参考插件、“能抄就抄”、沿用DSH组件。本刀在既有ui-avenlo-memory里增加官方sidebar.panellist/main配对入口，保留会话记忆簿；移植固定home@1.3.4 client.js的MoodCard数值条（4682–4693）和BodyTab分组（1039–1088），换用DSH令牌、Button/SegmentedTabs及现有Store数据。展示全局人设、成长、心情、生理，原记忆/历史/管理操作复用现有实现；不引入home后端、关键词、周期、激素或额外模型。

无选中会话时补同一CompanionStore的只读globalCurrent视图，仍可查看全局状态；记忆及变更确认绑定真实主会话，不造Session或绕过写权限。main页通过官方SessionProvider继承绑定，仅pending question/plan-review时嵌入官方conversation.content factory，保持操作组件挂载以免取消RPC。不新增状态真源、不改Loop/Session4/MessageSourceMap/压缩，不安装第三方、起开发服务、提交、推送或打安装包。

- [x] 基线与UI接线：UI既有3文件37项、搭子既有9文件85项exit0；新增生理展示/缺字段、导航及全局只读测试先红。原global-view红灯夹具缺systemPrompt的问题已先修夹具，再取得缺方法的有效红证据。
- [x] 实现：sidebar.panellist/main「搭子」入口、共享记忆/搭子内容、参考数值条、同Store只读全局Remote/resource及官方确认factory已接入。同步现有工作区声明及锁importer、MIT归属，无依赖安装或新增产品插件。
- [x] 限定验收：最终相关28文件408项通过；包类型、Host/Client库构建与两个聚合gate、正式exports/生成codec、文档检查均exit0。真实React/官方Sidebar的无服务器合成数据浏览器验收通过1440/390宽、明暗主题、键盘页签、中文输入跨页保留、滚动、无会话与错误态，截图有明确合成标签。Sol/max独立审查未发现已证实的重要产品代码缺陷；无会话截图夹具误带姿态已修正并补absence断言，原截图保留且标废。

本机[证据](dsh/.artifacts/companion-ui-20261113/validation.json)统一索引21项开工副本、文件/制品哈希、命令/退出码与全量审查处置。[桌面预览](dsh/.artifacts/companion-ui-20261113/companion-desktop-light.png)为实际组件+官方侧栏、合成数据，不是已运行产品Host。Root唯一UI写入/runner；Sol/high只写只读Remote及新测试，Luna只读提取原件，Sol/max审查。沿用Superpowers/Impeccable，不另建规范或平行计划。

未通过/未验边界：官方GUI套件656文件中652通过、1失败、3跳过；10942测试通过、1失败、7跳过。失败为未修改的markdown-body.client.spec.tsx:139 YAML frontmatter预览waitUntil超时，独立重跑仍15通过/1失败，git比对源码/该测试均无改动；不扩大本刀去修，未声称GUI全绿。官方Web主链需要的apps/cli/lib/bin.js和apps/web/dist/index.html仍不存在，故未跑完整test:web、未起开发服务；真实Host网络RPC、官方提问卡在完整应用中的交互、窗口/设备和安装包未验。基础人设编辑仍为原确认工具，不追认为完整配置编辑UI。未提交、推送或打包；当前切片停止，后续由用户指定。

<a id="companion-vitals"></a>
## 上一刀：搭子模拟生理（2026-11-12启动，本地限定验收 Complete）

用户以附件973fdb91明确授权本刀：优先拷贝home@1.3.4的vitals机制，只改companion及同包测试/README，不改memory源码或混入此前默认路径修补。先将UI三项独立收尾：23文件349项、原UI探针40项、实际Host27条跨页数据经生成parser的JSON往返均通过；浏览器client.js已实际重建且source map对应当前Entry/Row/locales，类型/Host-Client检查和文档门禁exit0。UI改动与前后副本/制品哈希独立冻结在本机 `dsh/.artifacts/same-companion-20261112/ui-fixes/validation.json`，真实窗口/RPC仍未验。

生理新切片以完成UI后的工作树为基线。按难度分工：Luna/max提取原件参数，Sol/high负责model/types及模型测试，Root负责Store/工具/投影集成，Sol/max复核边界；文件单一写入者，Root统一runner。生理阶段严禁写memory/UI源码，不新增生理面板。

已核实原件差异：reactToText对睡觉/熬夜均加困倦.05，没有睡后下降事件。按用户“睡后下降”的功能要求，slept适配原夜醒-.35、stayed_up取+.05，仅复用数值不搬状态机；困意提示不缩短/拒绝任务。舒适中位回落、清晨困意回落和sleepiness映射是明确的Avenlo适配，不能假称原样抄；源速率、follow、nightLevel与阈值分别做硬编码一致性测试。

新增vitals.json format1由CompanionStore唯一拥有；与mood三轴独立，无关键词/后台定时器/自动睡。只向既有avenlo-companion全局域写完整当前快照，根工具显式事件，子任务仅看投影。旧wire快照消费者保持兼容，Store实际输出必须含simulated:true的vitals。保留提交前取消、单域当前及24h未来预算和旧心情回落证据。不得新增body/激素/梦/亲密度/第二模型，不改Loop/Session4/MessageSourceMap/compaction或交付日，不安装、起服务、pack、提交或真实产品模型调用。

本刀19项产品源码/同包测试/说明增量已完成。最终27文件398项相关测试exit0，包含ate/drank/slept实际根工具、跨根投影、子任务拒写、同step真实overflow压缩、惰性结算/重开/24h帽、1200字节未来域预算和取消。独立复查发现Loader仅检查成功字样会误报，已用“输出字样后失败”的真实假模型反例先红后绿收紧为最终输出、completed及三次成功工具结果。原件来源数值与Avenlo适配逐项记录，心情三个纯函数正文保持一致；memory/UI的49个基线文件哈希未变，其余范围外基线也无新增修改。

包类型、库构建、Host/Client聚合检查、最终Host测试类型、正式exports与文档检查均exit0。plain Node无源码alias的已编译Store/正式Remote parser探针验证JSON往返保留vitals、跨根落盘、重开、取消与界限拒绝；不是网络RPC或真实模型。文件前后哈希、12条命令/退出码、8组默认场景、全量审查处置及原失败日志集中在本机[validation.json](dsh/.artifacts/companion-vitals/validation.json)，原件对应见[source-comparison.json](dsh/.artifacts/companion-vitals/source-comparison.json)。未新增生理UI；真实模型、窗口/设备及安装包仍未验，旧WIP备份保留。当前停止本刀，等待用户指定下一项。

<a id="ui-readiness-audit"></a>
## 历史复查：记忆簿UI就绪（2026-11-12，当时发现待修项，已由独立UI修补收尾）

用户询问当前功能、对应UI是否写好并要求多路检查。本轮仅检查源码、默认装配和测试，产品UI/Host源码未改；13项Client源码/测试哈希与上一刀开工副本一致。三路分别核对Slot/Remote/Store接线、交互逻辑、测试证据，主会话补当前DOM复现。默认web配置已登记Host与Client；当前新增UI主要是原Session标题栏的记忆簿。

已实现：记忆/历史与演化/搭子三个页签；近期/现状查看、手动保存、更正与到期编辑、范围、忘记、谨慎草稿处理、演化分页与撤销、成长和谨慎开关。缺口：名字/描述/表达设置、成长条目、心情/姿态没有直接编辑UI；手动新增固定user_fact，缺类别及新增到期输入；当前打开面板无实时更新，需刷新/重开。语音、图、知识库、观察、桌宠等Avenlo产品UI未实施或验收。

UI-01（P2）：更正输入只在行组件，切到搭子再返回丢失未保存内容；UI-02（P2）：等待更正时关闭面板，结果返回又强制打开。两项均已用实际React组件在jsdom复现，未修。UI-03（P3）：撤销状态仅查当前演化页，跨页的已撤销记录仍显示可撤销，Host会拒绝；此项为源码确认，未窗口复现。

本次官方定向3文件15项exit0；独立DOM探针2失败/1对照通过，与原15项合并命令为16通过/2失败、exit1。首轮分析夹具因根目录不直接依赖React导入失败，后在忽略的测试配置内解析现有Client依赖，未安装或改项目alias。机械detector返回空列表不能消除上述交互问题。不把旧325项/后端Remote方法测试当作真实UI验收。

尚未取得能对应当前源码的运行实例及窗口截图，未启动新服务；真实Remote序列化传输、中文输入、滚动/缩放/遮挡、Electron设备未验。本轮未修改或修复产品代码；仅更新本执行记录/README及本机 `dsh/.artifacts/same-companion-20261112/ui-readiness-audit/` 证据。待修项与功能矩阵、命令和当前哈希见该目录validation.json。下方四项默认路径属于已完成的后端限定修补，不因本次UI问题追认为完整界面已交付。

<a id="memory-default-paths"></a>
## 最近交付：长期记忆四处默认路径已完成限定修补（2026-11-12）

本轮按用户附件6e8d5a66指定的四项落地：同一可见视图的跨scope槽位冲突；保留动词后置、卡号/PIN/护照的凭据拒存；“我有糖尿病”等健康正文确认；省略view时审批/忘记的global-only可见性。跨scope规则由本附件明确，不再作为本刀待定项。产品改动限定memory及相关测试，不执行下方大肥鱼/语义提案。

主会话唯一代码写入，多路只读定位和最终复核。84项开工WIP已备份；本轮新跑23文件278项基线exit0。新增默认路径测试先得到27失败/164通过，最初一项合法闭包对照的前置scope错误单独修正，原失败日志保留。PIN紧邻数字另有6项红测；最终23文件325项通过，增加47项测试/对照。独立同一探针对开工副本为40失败/14对照通过，对修后源码为54项全通过，使用真实临时文件、Host问答和重开检查，不替代真实模型/RPC/窗口验收。

本刀三处源码为memory的store/evolution/approval，四份测试覆盖默认global新称呼及相反偏好、无view组卡/批准、凭据完整原话与健康正文的实际工具/Remote方法；get内部读取、自动目标同scope选择及分类器未改。原A/B带view、同scope撤销、合法闭包、病史detail、原高血压及普通话题对照均在最终回归中保持。

记忆包类型及库构建、Host/Client两个聚合gate、正式exports、无override官方源码回放、README配对/文档门禁和diff检查均exit0。当前不重跑已知缺入口产物的构建版CLI；真实模型、Remote序列化往返、完整GUI/设备、其它平台和安装包仍未验。未读取/迁移个人记忆数据。

原件、备份、红绿、文件/测试名/命令/退出码及逐项审查报告在本机 `dsh/.artifacts/same-companion-20261112/default-path-fix/validation.json` 和同目录review-inventory.json，不覆盖旧230/278项或已撤回证据。不改Loop、Session4、MessageSourceMap、compaction、plugin-state、心情、依赖或交付日；未安装、提交、起服务、pack或调用产品真实模型。本刀结束；下方完整记忆复用仍为Proposed，未获施工授权。

<a id="memory-reuse-plan"></a>
## 待确认：完整记忆业务复用规划（2026-11-12，Proposed）

授权仅为用户要求的“立刻多路进行规划”，并以“尽最大程度复用”校正规划方向。没有产品代码施工授权；下述新增接口、文件、来源字段和语义索引均待确认，不是落地事实。三路只读核对大肥鱼真实链路、官方事件挂点、方案取舍；主会话负责合并与裁决。原WIP、测试失败原件和四组修补证据保留；不改2026-11-15交付目标或原产品范围。

### 目标、缺口与方案

要求以[产品要求第4节](docs/product/requirements.md#persona-pet)为准：用户事实、AI背景/真实经历、共同经历各有来源；普通记忆默认生效，最近状态正常加载，过去经历按需语义召回。最大复用面向完整业务及调用路径；任何另写实现都须说明原件具体缺口或冲突，不能再用“保留官方Loop”笼统解释大量自写。

当前三类记忆有实际存取和筛选，但[工具来源](dsh/packages/avenlo/memory/src/tools.ts)只接受本Session真人消息，[文字匹配](dsh/packages/avenlo/memory/src/authority.ts)也围绕用户原话。它不能可靠表达AI自己执行过什么。`observed`目前由模型给出，不能当作工具证据；现状词法检索也不能代替过去经历或语义召回。原278项仅为已有行为证据。

| 可行路线 | 复用与成本 | 提案状态 |
|---|---|---|
| 大肥鱼业务迁植＋当前Store＋Mneme派生语义索引 | 复用学习、经历组织、记忆卡、召回业务；保留已有权限/失效链；适配索引存储接缝 | 推荐，未获用户选定 |
| 大肥鱼业务迁植＋Mneme成为唯一持久后端 | 复用更多原始SQLite存储，但须迁移现有类别、范围、到期、审计、撤销与旧文件 | 保留备选；未证明迁移成本更低 |

整包启动大肥鱼ChatEngine与另一套生成/存储不符合既有要求；只迁植部分业务后继续词法检索可以作为中间步骤，不能据此交付语义能力。

现有Store的权限/失效语义须保留，JSON文件并非不可替换。正式选路线前比较索引接缝、后端迁移、依赖闭包与同一组安全回归的改造成本；若完整迁用Mneme后端更省维护，应更新推荐，不因已有自写代码固守旧存储。本轮没有运行此类原型或数据迁移。

### 按模块最大复用

| 固定原件 | 迁植业务 | 必须适配的接缝 |
|---|---|---|
| [learn.mjs](dsh-plugins/dsh-dafeiyu-home/lib/learn.mjs) | 事实候选解析、scoreFact、去重候选、增改删业务、factsBlock呈现 | QQ人物ID换官方身份；learnAcrossAll的跨会话输入改为获准范围；抽取放主模型正常回合，提交走现有Store。相似度只找候选，不能覆盖否定、更正和授权检查 |
| [memory.mjs](dsh-plugins/dsh-dafeiyu-home/lib/memory.mjs) | extractKeywords、searchRelated、renderRelated、日期和近期组织 | 换官方来源；保持原文标识/否定，不把关键词叫语义；历史访问遵守当前scope，不扫描所有会话 |
| [sc/memory-card.mjs](dsh-plugins/dsh-dafeiyu-home/lib/sc/memory-card.mjs) | scoreMemory、对话配对、去重/分层、touchMemories、时间权重、渲染及归档组织；mergeMemories/redactForMemory等先核对入口 | 原json/md/inbox/full不成为第二真源；applyDailyDecay会移除forgotten条目，需改成排序/历史展示，不自动遗忘。模糊合并不得绕过现有失效图，脱敏不替代凭据拒存 |
| [sc/diary.mjs](dsh-plugins/dsh-dafeiyu-home/lib/sc/diary.mjs) | 第一人称、自我反思、从真实当天经历写起的提示规则，日期分组、条目选取、近期/历史呈现 | 改接同一记忆Store；主模型生成候选，不接每日定时器和generateDiary/generateReview的独立模型链；自我理解与客观事件分开 |
| [Mneme语义模块](dsh-plugins/Mneme/dsh-mneme/src/semantic.js)、[向量索引](dsh-plugins/Mneme/dsh-mneme/src/vector-index.js)、[查询装配](dsh-plugins/Mneme/dsh-mneme/src/service.js) | embedder、指纹/维度校验、向量生命周期、余弦与混合召回 | vector-index直接依赖store.db，不承诺复制即可插入JSON。索引只保存可重建派生值；主Store裁定正文/版本/权限；禁照搬晚过滤scope、静默词法降级和启动回填定时器 |

源码已证实：大肥鱼事实学习、AI日记、记忆卡及关键词历史确实进入回复链；记忆卡输入适配却固定isOwner/direct为false且使用QQ身份，其主人/pet配对不能算已正确接线。saveNote没有调用点，复盘结果影响人格未证实，不计为现成功能。模块另有first-meeting等函数，属于继续评估的复用候选，不自动新增为已确认产品功能；detectEmotionScore不能充当用户真实情绪证据。原模型入口、QQ/固定关系设定、多套权威存储和自动删除不能原样接入。人格/心情仍归现有companion，不由记忆包重新拥有。

### AI自身记忆的数据流与边界

官方对话/工具事件 → 受信Host解析来源 → 主逻辑模型选择值得记的事实、经历或解释 → 现有记忆工具 → 同一Store → 近期视图或按需历史/语义检索 → 原Session回应。

保留三类内容，另明确来源：用户表述、用户角色设定、官方事件、模型解释。建议在现有MemorySource中兼容增加来源种类和事件引用，身份/终态由Host填；旧observed不自动升级。用户事实仍核验原话；AI经历引用实际call/result/PTC及会话关系；共同经历引用参与的真实交互，不能据此推断用户掌握或情绪。助手承诺只能证明说过，工具退出0只能证明相应工具报告，模型反思不升级为客观成功。

工具引用必须是模型可用的callId或Host给出的有界来源候选，不要求猜内部seq；有歧义返回候选，不静默选最后事件。提交与召回重验当前scope/版本/删除状态；已忘记来源、fork旧副本、迟到索引不得洗回事实。子任务不直接写长期记忆；父模型可保存“子任务报告”，须保留真实归属。

普通获准记忆由主模型自主写入，无需用户逐条说“记住”；敏感、扩大范围、基础人设和不明删除沿用既有确认。factsBlock等呈现逻辑只处理当前获准且选中的有界内容，经现有近期投影或检索结果供逻辑模型使用，不照搬原件往system中追加整库的接法。模型正常工具往返可能增加请求轮次/token，不能宣称零成本。没有下一正常步骤时不额外wake，未选入长期库的原始事件仍按官方Session保存，不承诺所有经历零遗漏。

### 拟实施顺序与验收（全部待授权）

| 顺序 | 影响位置 | 完成条件 |
|---|---|---|
| RM1 来源与AI自身经历闭环 | memory/src的tools、authority、types、durable、store；拟移植到learn.ts、experience.ts，均Proposed | 真实对话/工具结果→主模型选记→写入→重开→按来源取回；失败、取消、只承诺、PTC内失败不伪装成功；旧格式兼容，已有权限/删除回归不退化 |
| RM2 学习、记忆卡、近期与过去经历 | 上述迁植文件、拟新增recall.ts及现有index/Store，均Proposed | 自主筛选有价值经历；近期有界；“上次做了什么”和“现在是什么”可区分。历史不复活已忘记/撤权内容；纯函数可隔离对照原件，不能执行原插件或偷偷连外部服务 |
| RM3 按需语义与混合召回 | 拟迁植semantic.ts、vector-index.ts并接recall/Store，均Proposed | 真实embedding下异词同义命中且拒绝反义干扰；候选topK前由当前Store限定可见有效ID/版本，取正文前再验，外scope近邻不挤掉可见结果；更正/遗忘/迟到索引交错重开不复活；明确报告semantic/hybrid/lexical及故障/未建索引，fake不能代替真实语义验收 |
| RM4 记忆簿与完整链路 | 原Host Remote、ui-avenlo-memory、官方Loader/回放入口 | 用户可分辨三类内容、事件出处、角色设定与模型解释，并更正/忘记；不增加无谓批准卡。验证主/子任务、并发、重启、压缩后召回、真实模型/embedding与窗口；报告请求数、token及耗时 |

各刀按先红后绿执行，先跑受影响既有测试，再新增能力与真实组合；不以类型、fake、旧278项或各段孤立通过替代整链验收。构建版CLI原缺入口产物，进入该层验收前需解决构建就绪，不记为业务通过。

### 待确认的变更

1. 推荐路线及兼容的MemorySource字段/派生索引持久方案。不能在本轮直接迁移用户数据、替换后端或新建库。
2. 语义嵌入采用本地或远端：本地涉及模型下载、资源和Windows/Electron兼容；远端涉及资料出站、费用、取消和密钥配置。具体模型、依赖、数据字段、缓存位置、预算尚未冻结，不读取凭据、不下载、不调用。

旧切片“词法、无额外模型、无向量库”不能永久取消产品语义要求；新增嵌入/索引及来源接口也不能由本次规划自动获批。不增加后台生成/每日演化，不修改官方Loop、Session4、MessageSourceMap或plugin-state，不把完整记忆库装入平面。仅记忆包内部必要接口与兼容读取作为待确认改造。

本轮是源码与文档规划，没有运行新产品测试、安装、模型调用、提交或打包。只读路线、源码定位、分歧裁决及前后指纹在本机 `dsh/.artifacts/same-companion-20261112/memory-reuse-plan/`；研究入口仍见[固定原件索引](docs/research/source-reference-index.md#memory)。下方四组修补为历史限定交付，不代表本规划完成。

## 历史：Terra确认四组残留已完成限定修补（2026-11-12）

用户明确要求“立刻多路进行修复”，本轮TQ-01至TQ-04限定修补完成。Root唯一产品代码写入，前段Terra只读准备、按最新路由规则由两路Sol/max收口；不改跨scope冲突优先级或合并TTL等未决语义，不进入其他功能。84项开工WIP已备份，新增反例先红后绿；当前23文件278项、原独立反例副本15项、三包类型、memory库构建、Host/Client聚合检查、正式exports与无override官方源码回放均exit0。16项增量的文件/指纹、命令和审查清单见下方证据；这不追认整套搭子或产品验收。

施工口径：凭据按明确类型字段/赋值识别，不以特定值格式作为放行理由，保留普通学科/策略/token预算对照；更正按实际失效闭包检查剩余同槽冲突；引用在出卡前按view验证；敏感确认覆盖实际持久的正文与source.detail，卡展示相同内容，原话未保存的病史不额外触卡。敏感保留许可不等于批准生效，谨慎模式仍留草稿且不在同次调用连弹两卡；分享复用原分享卡。本轮不新增服务、格式、密码管理或核心接口。

原测试质量报告及原始失败日志不改写；新证据在本机 `dsh/.artifacts/same-companion-20261112/terra-findings-fix/validation.json`，完整审查项见同目录review-inventory.json，账本追加既有progress.md。原私有值泄露反例副本接受明确出卡前拒绝，并额外验证原会话仍可审批；没有放宽为静默失败。确认卡同时展示实际正文、来源说明及显式/自动目标，等待期间新出现的自动目标使操作失败，不能追加用户未见的停用。

未验：额外已构建CLI回放因缺少apps/cli/lib/bin.js在启动前exit1，未运行该业务链；源码CLI/Loader回放已过。首次refresh超时及随后定位的测试输入参数副本不一致保留失败日志；已恢复有效原件、通过官方replay输入接口刷新，最终普通回放不带override。真实模型、生成Remote实际传输、完整GUI/设备、其他平台及安装包未验；未新增core/Loop/compaction等修改，未安装、起服务、提交或推送。结束本轮，等待下一步指示。

### 修前Terra测试质量审查（原件保留）

用户明确要求实际多路使用Terra。三路原生子代理调用均指定gpt-6.1-terra/max；主会话统一完成真实临时文件复现与进程内故障注入。本轮产品源码、既有测试与制品在审查前后无漂移，没有施工。控制组13项通过，七种人为退化均被现有测试检出；但独立新场景12项失败、2项控制通过，确认下表4组残留。230项绿测只能说明原覆盖有效，不能支撑六项已完整修复，当前结论撤回为待修。

| 编号 | 级别 | 主会话已实证的残留 |
| --- | --- | --- |
| TQ-01 | P1 | 带括号说明、无冒号口令及分组卡号仍可经三个入口写入，问题卡0 |
| TQ-02 | P2 | 有明确替换目标的谨慎更正未检查其他同槽事实，喜欢辣/不喜欢辣仍可同时active |
| TQ-03 | P1 | B不可读A私有旧事实，但打开global更正草稿时，Host问题卡参数仍包含该私有正文 |
| TQ-04 | P2 | 正文仅保存茶偏好时，病史可由source.detail未经敏感确认一起落盘；此为同链路额外发现，未自动扩修 |

原始调用、故障注入JSON、实际值与新失败日志保存在本机 `dsh/.artifacts/same-companion-20261112/combined-patch/recheck-fix/test-quality/`，以该目录validation.json和既有progress.md最新追加为本次索引。另有跨scope同槽冲突、合并吸收来源的到期继承需规格解释，未混入确认缺陷。真实生成Remote传输、确认等待期间磁盘状态、完整GUI仍未验，不以类型/导入/模拟回答代替。

### 上轮六项修补记录（原限定证据保留）

用户已明确一并修复两份复检确认项；Root唯一代码写入，多路只读并行准备。继续现有WIP，不reset/提交/安装/起服务。范围与证据追加在既有 `.artifacts/same-companion-20261112/progress.md`，本轮原件/指纹/日志在其 `combined-patch/`，旧日志保留。

上轮用户以附件bd643786限定RR-01至RR-06，Root统一写入。84项WIP另存recheck-fix/baseline，基线23文件192项exit0；修后23文件230项、原9反例、类型/构建/exports与官方回放均exit0。这些原始输出不改写，但本轮TQ反例否定了覆盖充分性及完整修复结论。不创建新服务、状态域、持久格式、凭据存储或产品插件，不开始下一刀。

上一轮复检时源码/产物与当时指纹一致；三路Sol/max只读审查后，主会话用真实Session/Loop/Host与临时JSON文件复现6组遗漏（1个P1、5个P2），9项新增反例全部失败、exit1。该轮整体验收Complete撤回；192项通过保留为原覆盖证据。失败原件、实际值、命令与清单保存在本机 `combined-patch/recheck/validation.json`、`observations.json` 和 `probes.log`，本轮修后证据另存recheck-fix，不覆盖它们。

| 编号 | 原级别 | 已覆盖行为及当前缺口 |
| --- | --- | --- |
| RR-01 | P1 | 既有格式与源参数拒绝仍有效；TQ-01明确凭据的其它常见写法仍漏 |
| RR-02 | P2 | 空目标批次冲突已挡；TQ-02有目标的更正仍漏其他同槽冲突 |
| RR-03 | P2 | undo前检查同范围/类别的新同事实冲突；无冲突仍可恢复新版本 |
| RR-04 | P2 | 先近窗后长期的无id旧副本也过滤；规范化同句清除，无关来源保留 |
| RR-05 | P2 | 原到期链样例仍绿；未结算更正分支缺独立只读断言，TQ-03审批载荷读取范围另有漏洞 |
| RR-06 | P2 | Host直接方法的显式global确认已过；生成Remote传输与答复前无写入尚未独立验 |

| 顺序 | 状态 | 交付 |
| --- | --- | --- |
| CP-0 | Complete | 保存84项开工WIP；23文件135项基线exit0 |
| CP-1 | Partial / 复检待修 | 原生命周期样例有效；额外组合语义与独立前置断言仍缺 |
| CP-2 | Complete | 前缀分隔标点及完整分句等值授权，不丢否定或C++标识 |
| CP-3 | Reopened | TQ-01凭据、TQ-03私有问题卡、TQ-04敏感元数据需修 |
| CP-4 | Complete | 现状/历史/演化独立分页，Remote生成及所有调用方同步 |
| CP-5 | Reopened | 空目标守卫有效；TQ-02非空目标更正冲突未覆盖 |
| CP-6 | Reopened | 230项原覆盖有效，七种退化检出；新反例12失败/2控制通过，不能称完整修复 |

暂不修仅列疑点；不改Loop、Session format4、MessageSourceMap、压缩、plugin-state过滤、心情回落公式，不重跑广域GUI。

已有修补证据使用真实临时JSON、Session/Loop/Host及正式Loader，外部模型为合成输入。本次新反例也经过真实Host/Store和磁盘重开；问题卡只验证发送参数，不宣称真实窗口显示。有限规则不能替规格中明确标注的凭据、同槽冲突或读取范围开脱；真实LLM、RPC/GUI、设备、其他平台及安装包仍未验。

上轮验收和复检原件保留于combined-patch/recheck/recheck-fix，原始结论与日志不回填。当前状态以本节及test-quality记录为准，账本继续追加既有progress.md。旧WIP及备份保留，未安装、提交、推送、起服务、调用产品真实模型或打安装包；未把旧广域GUI结果当本轮源码验收。

### 上一轮施工与复检记录

## 上一轮施工授权：同一持续搭子（2026-11-12）

用户授权按桌面《Avenlo-同一搭子施工提示词-2026-11-12.md》在现有 WIP 上继续，主会话唯一代码写入，多路只读核实。原件、开工副本、两项核实与命令日志在本机 dsh/.artifacts/same-companion-20261112/。不重做内核；不安装、真实模型调用、提交、发布或起服务。期限保持2026-11-15。

开工核实：官方工作区身份取 workspaceRegistry 的 Session 成员关系，不按 cwd 自造；/plan 无 rpcId，kind:user 不能单独证明真人授权，采用确认路径，runtime-context/非 user 等拒绝。取消在原子提交前有效，提交后真实审计保留；详细源码依据及边界已先写入施工记录。

| 任务 | 状态 | 完成条件 |
| --- | --- | --- |
| SC-0 基线 | Complete | 保存67项WIP副本，19文件91项既有测试退出0 |
| SC-1 全局搭子 | Partial / 复检待修 | 心情落盘与回落、独立姿态、默认成长且用户独占开关 |
| SC-2 记忆 | Partial / 复检待修 | 直接生效、scope/到期、确定性演化与撤销、来源授权 |
| SC-3 记忆簿 | Partial / 复检待修 | 原Host Remote提供查看与写入，真实反馈、无第二真源 |
| SC-4 交付核对 | Reopened / 原验收结论撤回 | 文档、类型、构建/exports、真实组合与回放、增量审查 |

本刀整体验收结论已撤回，当前为部分符合、复检待修。2026-11-12用户要求本人复检并明确指定Terra多路后，三路gpt-6.1-terra/max与主会话发现TA-01至TA-07七组实质问题：口令漏存、合并后忘记残留、跨Session指代误删、近窗/成长正文未绑定、自然演化不足、谨慎模式分支不一致、范围误判。主会话以真实隔离临时文件复现前两项，其余为实际方法的合成分支探针；未测真实LLM/窗口。产品代码与上轮交付指纹一致，问题属之前漏测漏审；135项定向与10914项GUI通过记录保留，不代表合同全覆盖。具体位置/条件/证据边界见既有 same-companion-20261112/validation.json 的 latestAudit 和 progress.md。本轮只更新执行/证据状态，不修产品代码、不擅自开始下一刀。

未验证：真实LLM对人格/来源提示的遵循、真实RPC往返与窗口/设备、Node22及macOS/Linux、安装包。SDK-minimal没有官方工作区服务/成员时，workspace写入明确失败；无owner user-rpc标记的CLI/SDK/plan来源需确认，缺问答服务则不写。不保证任意语义改写识别；单文件提交后取消不回滚审计，双文件忘记不声称断电事务。未安装依赖、提交/推送、打安装包或起开发服务器，原WIP与备份保留。本轮复检结束，已确认缺口尚未修复，等待补丁指令。

下方旧授权与结果仅为历史证据；本轮行为变化以当前合同为准，不把旧测试通过当作新行为验收。

### 历史施工记录

长度例外：保留历次施工合同与验收证据以便追溯；只有顶部当前章节是当前授权，历史不作新增实施依据。当前完整记忆提案按单一主题控制在4000正文汉字内。此次不批量迁移未施工部分或删除旧记录。

<a id="memory-companion-v5"></a>
## 历史施工授权：记忆与人设授权补丁（2026-11-11）

用户提供《Avenlo 记忆与人设补丁提示词》作为当前请求，要求主会话为唯一代码写入者，在现有未提交WIP上修复，不重写长期库，不进入其他产品切片。原件及23项开工WIP指纹/副本保存在本机 `dsh/.artifacts/avenlo-memory-companion-slice-1/authorization-patch/`。内层HEAD为b830ec9，外层HEAD为fc737bc8；既有用户改动与参考缓存保留。开工前两包10文件41项测试通过，退出0，使用已安装Node入口，避免pnpm隐式同步。

范围是：删除、基础人设与跨会话近窗必须由Host经官方userQuestions取得明确手势；多条草稿在一次请求中逐题单选，跳过/自由文字保留草稿；forget在同一序列操作内完成长期失效与近期磁盘清理；补严格source_seq、关闭空查询列库；增加用户可自己打开的轻量查看/批准入口。固定context、三类记忆、失效图、成长与心情原有分工保持。不改core、Loop、Session格式、MessageSourceMap、压缩、教学或requirements，不新增第三方依赖、提交/推送、打包或启动开发服务。

| 任务 | 状态 | 修改与验收 |
| --- | --- | --- |
| MP-A Host手势与批准卡 | Complete | 已TDD完成删除/分享Host、逐条单选/取消、基础人设确认及并发版本重验；无provider不落盘。 |
| MP-B 数据/来源一致性 | Complete | source_seq、双文件清理/重开、空查询已通过；用户明确接受同源要点关联和保守连带清理，任意语义改写仍不冒充完备识别。 |
| MP-C 用户自主入口 | Complete | 新最小Client复用会话标题Slot、原Host Remote与官方提问卡；源码/组件/资源/卸载及零模型请求入口测试通过。正式资源构建/视觉与整体核验归MP-D。 |
| MP-D 集成与复核 | Complete | 80项产品、57项web-app既有、49项主题/Client及55项GUI解析定向复验通过；Host/Client类型、3包库/exports、正式回放、依赖/文档与独立审查完成。真实浏览器等未验项保留。 |

已核对官方入口：`conversation.session.header.utilities`可挂按钮；现有UI没有Avenlo待批/已批/人设列表。最小Client仅负责该Slot内容与官方Remote调用，仍由原Host实例拥有数据和批准；官方Agent lookup可由Session恢复用于问答，不发送模型prompt。实现沿用官方Schedule弹层与Typert Remote惯例，不修改官方Client源码。

已确认来源策略：用户在看到具体实现后选择「采用同源关联与清理，接受保守连带处理」。同一原生用户消息只要关联到已记忆事实，该来源的近窗要点必须保留关联；忘记时同源遗留条目一并清理，允许连带影响该消息中的纯事件。任意跨来源自然语言改写不能靠类型/文字比对完备证明；必须明示这个边界，不新增模型调用或把有限匹配写成普遍语义保证。

本补丁限定验收Complete，停止等待用户审查。当前16文件80项产品回归、web-app既有7文件57项、主题/Client7文件49项、GUI包解析7文件55项均通过。GUI首轮完整执行为10849通过/6失败并有7个未启动suite；自有样式问题已修，bundle解析补本地既有包self-alias后通过，Markdown16项在混合复验中通过但该混合命令exit1，不宣称完整GUI重新全绿。Host/Client聚合类型、两Host+Client资源及正式exports、官方无override回放1项、86包依赖/68Client包/文档/源码alias检查均退出0；独立65项清单58 reviewed/7开工WIP字节相同skipped，未发现已证实P0/P1/P2。完整命令、退出码、失败/修复过程和最终指纹由本机`authorization-patch/validation.json`、`review-report.md`及清单保存。

保留的未验证范围：真实模型、Node22、macOS/Linux、音频设备、Electron安装包；本地实际组件预览已生成但file://被浏览器安全策略拒绝，没有截图或绕过该限制。没有启动开发服务器或制作安装包；仅编译工作区库和Client资源。`recordShadowed`仍只标记已有要点，不自动从压缩正文抽摘要。没有提交或推送。

### 历史交付：复用审查后的并行修正

## 历史授权：复用审查后的并行修正（2026-11-11）

用户已明确要求立即并行修正三路复用审查发现：memory 提取 Mneme 的纯 BM25 词法算法；companion 补齐既有工具的表达风格字段，并精确说明大肥鱼复用范围；同步本文件与包文档。代码与文档各有唯一写入者，主会话负责集成验收。本轮未新增 UI、core 修改、产品插件、后端或依赖，没有启动开发服务、调用真实 API、提交或推送。memory 保留旧子串优先并用 BM25 补词法候选，companion 既有工具开放 `swear_words`、`filler`、`self_mock`。本轮限定验收 Complete；下方 v5 Complete 保留为历史证据，不与本轮结果混算。

验证结果：开工前9文件30项通过；两包含Loader回归10文件41项通过，Host类型修正后相关22项复验通过。Host聚合、两包库构建及普通Node从正式exports导入均退出0。新增官方 `avenlo-memory-companion-reuse` 场景保留43条format4记录，refresh、普通回放和合成污染HOME/技能源回放均各1项通过；主会话最后普通回放退出0，其余166场景按过滤未运行。场景仅模拟外部模型、回答与不确定输入，真实Session/Loop/工具/IO保留；隔离本机指引、技能与未使用的平台shell输入，没有修改共享runner或normalizer。13项差异与8个场景文件的独立审查已关闭所报P2，未留P0/P1/P2阻断。命令、退出码、原始日志与指纹保存在本机 `dsh/.artifacts/avenlo-memory-companion-slice-1/reuse-validation.json` 及同目录报告，不随源码提交。真实模型/GUI、Node22、macOS/Linux及安装包仍未验。

执行备注：测试中的 `pnpm exec` 曾因notice-only清单变化自动同步既有workspace并运行postinstall，锁文件与依赖没有跟踪差异；缺少之前指纹的ignored元数据/hooks不能宣称未变。随后直接调用已安装Node工具，未显式安装或新增依赖。用户已有AGENTS/requirements及内核、压缩、MessageSourceMap、锁文件保持原字节或无跟踪差异。

当前事实：已批准内核状态平面、固定教学规则及上下文卸载基底已有实现；memory/companion Host 已存在。状态平面仅向逻辑模型投影，各插件只写自己拥有的域，不跨插件读状态；长期记忆及近期要点由 memory 保管，companion 不另养记忆。其他入口与完整产品验收仍未完成。

### 历史交付：插件第一刀 v5（2026-11-11）

用户提供 v5 作为本刀请求：在已接受的内核 WIP 上，只做 `@deepseek-ai/dsh-avenlo-memory` 与 `@deepseek-ai/dsh-avenlo-companion` 两个 Host 包，批准界面优先复用官方 userQuestions；一批草稿可以一次批准，未批准不生效。语义召回保留为后续目标。本刀不改 core、Loop、Session 格式、压缩与既有教学规则，不做图、知识库、观察或真实语音，不安装新第三方依赖，不提交/推送/打安装包/启动开发服务，不改 requirements.md。此授权覆盖下方历史阶段的“尚未开工”状态及旧施工顺序。

历史状态：v5 本刀实现和限定验证 Complete，等待用户审查，不开始后续切片。主会话唯一代码写入，按 Superpowers/TDD 保留开工指纹并核对增量。原始合同、账本和日志保存在本机 `dsh/.artifacts/avenlo-memory-companion-slice-1/`，不随源码提交；本节与两个包的README保留持久摘要。基线17文件、255通过/1跳过；最终26文件、285通过/1官方跳过，退出码0。Host聚合、两包库构建、普通Node从base依赖解析exports均通过；内核保护指纹未变。真实模型/GUI/音频/设备与安装包不在本刀验收，不能把这些模拟链路证据算成整套产品已交付。

用户随后明确授权本地提交已完成的内核基底和这两个Host包，覆盖上面的暂不提交限制；未授权推送或新增UI开工。当前只有Host与工具，记忆批准复用官方提问界面，没有另建人设/记忆工作台或Client包。

## 产品目标与历史授权记录

用户已选定名称 **Avenlo**，先在 `D:\project` 建立独立项目，依据本会话决定编写项目级AGENTS.md，全项目使用Superpowers。目录与调研归档已建立；项目规则本轮按用户反馈修订，见下方记录。最新目标为**2026-11-15（周日，Asia/Shanghai）完成全部已讨论功能**，包括成长形态、图协作编辑和恢复；不是演示版/缩减试用版，交付具体时刻尚未指定。

以下为源码取得和规划阶段的历史快照；其中“未开始/待审/未授权”只描述当时，当前施工状态以上方授权及 AV 表更新为准。

上一阶段完成复查与项目记录。用户随后明确授权先拉取源码；本轮已将官方锁版源码检出到`D:\project\Avenlo\dsh`，原件、提交、版本和完整性检查已完成。Avenlo业务改造、依赖安装、构建、服务/模型和设备验证尚未开始。其他项目或个人DSH里的已有工作不能自动算作Avenlo进度。完整目标已确认，实际工期尚未经过工程验证，不作全量按期完成的保证。

此前已完成的一次性授权为：在GitHub建立私有仓库，将整个Avenlo项目文件夹上传，供Codex云端接续。允许本次仓库初始化、提交和推送；不自动授权产品部署、真实模型调用或启动云端任务。目标为`Hapibit/Avenlo`。

当前新增授权为下载全部需要和参考的插件/项目源码到`dsh-plugins/`，并自主查找缺失名称的来源。源码取得与归档/逐文件校验已完成；完整索引见[dsh-plugins/README.md](dsh-plugins/README.md)，详情见本文件“参考源码下载”记录。未扩展为安装、执行第三方项目或提交推送。

用户随后明确要求调用Terra多路了解DSH插件。本轮三路以`gpt-6.1-terra / max`调用参数完成只读研究，主会话复核并归档[源码研究](docs/research/2026-11-10-terra-plugin-source-study.md)；这只覆盖本轮模型选择，不修改个人模型规则、主会话配置或全局默认值。

用户进一步明确知识库必须支持多种常见文件的实际解析，只有Markdown不合格。本次将此约束写入产品要求和AV-07，并补查解析器/索引/引用的整条链；尚未安装、运行解析或确认最终部署组合。

用户随后明确PDF识别不了的知识库插件不要；此为采用淘汰门槛，不是删除研究原件的指令。用户同时纠正语音识别：要讨论的是Agent意图识别和教学规则的产品改造，不是AGENTS.md措辞。本轮只核对运行挂点并提出改造建议，不改运行源码或安装插件。

## 历史补查：记忆插件与电脑观察（2026-11-11）

用户要求继续找记忆插件，同时点名`@copylee/dsh-computer-use`并澄清主要用作“眼睛”，电脑操作不是产品重点。本轮只读调研、整理现有文档与一份独立记忆专题，没有安装、运行候选或调用产品模型。

- 两路researcher按固定Luna/max分别核对五个轻量DSH候选和ReMe/MemSearch/Mneme，主会话核对高影响调用并补查公开原件。详细比较与旧候选表集中在[记忆专题](docs/research/2026-11-11-memory-plugins.md)，研究索引及综合报告改为引用，未形成新的采用决定。
- 优先移植评估建议为Mneme的原生DSH向量/CRUD/来源链，与dsh-mnemon＋Mnemon Native作比较；ReMe/MemSearch保留为较重后备。轻量五项未发现真实向量/模型语义排序链；新dsh-semantic-memory虽有embedding，低Star、许可冲突和召回边界问题尚未解决。不能恢复dsh-scribe的记忆模块，也不替换大肥鱼人格/角色状态方向。
- Mnemon CLI 0.2.13公开npm元数据已列Windows x64/arm64包，作者说明Windows支持Memory命令；这不是Mneme的Windows证据，也不是本机实测。embedding不可用时的降级不能冒充语义召回成功；三类经历、更正删除、rc.5及Electron均未验收。
- 电脑插件公开包0.8.3/固定提交3760a601…已核元数据和关键入口，主要复用截图/UIA读取；操作为次要按需能力。观察/操作分离、真实图像模型、持续观察和窗口副作用待验证，不把原包全部控制工具等同观察权限，不据此启动服务或操作设备。
- 本轮文档检查退出码0：7份相关文档的226个本地目标/锚点、29组表格有效，迁移保留24条候选/专项表行和26个来源目标；新记忆专题正文约2600汉字，原始冻结研究未变，14条AV保留、AV-11按观察用途更新，正式DSH源码无差异。没有产品/模型/设备运行验收。

## 共享上下文重新规划记录（2026-11-10）

历史规划口径（已被顶部当前边界覆盖）：共享上下文直接改官方DSH内核，当时写为所有插件读取同一份当前状态，逻辑模型必见；对话历史可压缩，插件状态不可被删除/摘要替代；逻辑模型决定全部可说内容，语音模型执行。桌宠发起绑定Session的实时通话已确认。**当时授权仅规划和核对，不写产品代码，不安装或开工。**

- 用户最新纠正知识库为工作区/文件夹级独立插件：同一文件夹下的对话使用其关联知识库，不要求Composer按Session选库，不纳入共享上下文状态平面。该口径覆盖旧研究和旧规划中的相反要求；PDF正文、多格式检索和原文引用门槛保留。
- 用户已确认上述原生共享方向及独立工作区知识库范围；[v0.3架构规划](docs/superpowers/specs/2026-11-10-b4-first-route-design.md)已剔除knowledge共享状态域，API、正式事件及具体算法仍为Proposed。[实施计划](docs/superpowers/plans/2026-11-10-b4-first-route-plan.md)所有任务未实施。
- 用户追加要求Terra审查dsh-scribe，已按`gpt-6.1-terra / high`调用只读子代理，主会话复核关键源码：[专项结论](docs/research/2026-11-10-terra-plugin-source-study.md#dsh-scribe)。1.1.0有工作区kb/索引及可达PDF文本层reader，但pdfjs-dist未声明、无OCR、默认混搜global、KB仅关键词检索，原件定位/rc.5/Electron未验；保留候选，不认定已采用或可直接运行，不新增共享状态依赖。
- 用户随后确认仅使用dsh-scribe的知识库能力，排除其独立记忆服务、自动记忆生命周期及相关后端；人格/长期记忆仍由其他插件提供。此前误输入的“对话时召回”不新增触发、频率或自动摘要要求。该局部复用范围已确认，能力缺口与未运行状态保持，未授权产品代码或安装。
- 工作区口径纠正及专项归档的文档检查退出码0：9份文档、247个本地目标/锚点、34组表格有效；14条AV保留，本次仅AV-03/07按新口径变化；shared-state清单已剔除知识库，PDF门槛仍在。正式DSH源码无差异、桌面原稿未变，未安装或运行被研究代码、产品测试或服务。
- **被否定/Superseded：**v0.1先建avenlo-context私有状态服务/SQLite，再经systemPrompt.context()/runtime-context同步，或先做知识库芯片＋context桥的路线。旧输入准入/工作收据方案不再充当本路线前置，不能由历史链接恢复为已批准设计。
- 三路只读核对原生Session/投影/请求、全部压缩入口、语音/图/桌宠状态与指挥链；主会话整合，并以固定Sol/max reviewer复核。没有产品代码、依赖、服务或模型运行证据。
- 静态证据：官方session-projection已有stateOf/snapshot同游标读面；compaction基本选择只特别保护系统头并留尾段。现有测试源码包含runtime-context被覆盖后重注入，不能声称已经实测必丢；但这不能替代公共状态平面和不可压缩保证。
- 语音现件prompts允许自行回答普通聊天/转述结果，与最新分工冲突；本地协议未证明严格文本发声、禁自动应答、音频身份/取消等能力，保留实际服务验证门。人格默认、近期状态/记忆及按需语义召回按产品要求；尽量复用大肥鱼实现而非另造搭子框架。

| 检查点 | 拟产物 | 当前状态 |
|---|---|---|
| T1 | 官方Session共享状态＋必需系统头＋压缩保护纵向闭环 | Proposed，未实施 |
| T2 | 重放/并发、pressure/overflow/手动/裁剪旁路、最终容量拒绝 | Proposed，未实施 |
| T3 | 各插件上报、官方公共读取、客户端与模型同版本状态 | Proposed，未实施 |
| T4 | 逻辑批准speech、语音严格执行、桌宠拨号与真实播放动作 | Proposed；服务能力待验证 |
| T5 | 格式/SDK、Loader/回放、Windows/Electron包内验收 | Proposed，未实施 |

下一步是用户审阅具体规划；获得明确开工授权后第一刀才是官方共享状态与压缩保护，不重新讨论用户已拍板的架构方向。本次不新增数据库选型或改变完整交付范围。

历史证据：原v0.1的[first-route-document-check.json](docs/research/evidence/2026-11-10-terra-plugin-study/first-route-document-check.json)仅对应当时文档/定位，不是v0.2验证或产品验收。本文件暂保留既有授权/验收与过程记录供审计；该存量长度例外不用于新增平行权威正文。

v0.2历史证据：当时三路只读规划及一次独立整合复核覆盖设计/计划2/2，无未解决P1/P2；保留路由/重试重建、并发撤销、严格语音服务三项实测门。当时文档检查退出码0：6份文档、89个本地目标/锚点、11组表格、25个现有源码位置及4个未实施落点有效；14条AV保留，仅AV-03/04/06/10更新。该记录不代替v0.3知识库范围纠正后的检查；没有产品测试/服务证据，也不构成开工授权。

## Agent意图与教学规则归属核对（2026-11-10）

- 用户已澄清此前语音中的词是“首次尝试”：自主练习首次阶段不代写核心或给完整答案，但可给提示、解释和外围支持；首次尝试后确实不会或需要更深帮助，应能逐步协作写核心，必要时给完整实现。不是永久禁写，也不把普通完整委托变成强制先练习。已同步产品要求，本轮未实现运行策略。文档检查退出码0：2份文档的21个本地目标有效，14条验收项仅AV-07与AV-13按用户连续要求变化，联合场景仅第2项更新；证据为`docs/research/evidence/2026-11-10-terra-plugin-study/first-attempt-document-check.json`。
- 当前产品原则仍见`docs/product/requirements.md`的“自主实践与通用委托”：自由探索、按任务约定用户/AI职责、用户可明确调整帮助范围，不全局强制教学。AGENTS保留工程规则与索引，不能替代应用内运行策略。
- 静态核对现成入口：systemPrompt的section/context可按Agent作用域注册；tools.restrict必须在Agent作用域使用，tools.guard可按执行主体检查且只能拒绝，不能覆盖其他拒绝。当前Avenlo业务策略尚未接线。
- 改造建议为原主Agent理解目标与分工，产品适配层保存当前Session/任务的有效约定，教学表达经提示和上下文注入，副作用经实际工具/文件/命令/GUI提供方检查；意图推断本身不扩大授权。具体状态结构、源码落点和运行回归尚未实施或定案。
- 无PDF正文reader的lemoncat知识库、仅默认Simple的Lite组合不列为本需求的知识库主基础；WeKnora完整PDF解析链保留待验，不能把未运行冒充通过，亦不能因未测试就断言没有源码能力。
- 本次文档检查实际退出码0：4份文档的132个本地目标/锚点有效，14条验收项仅AV-07按用户要求更新，正式DSH源码无差异；`git diff --check`退出码0。结果存于`docs/research/evidence/2026-11-10-terra-plugin-study/intent-teaching-document-check.json`，明确运行策略尚未实现、未运行测试。

## 知识库多格式硬门槛与核查（2026-11-10）

- 当前用户新增明确约束为多种常见文件的实际解析，上传/预览/空占位不能充当支持；产品要求和AV-07已据此定点更新。本次与此前范围快照相比有意改变AV-07，未改其他13条验收项。
- 两路Terra只读追踪WeKnora和三个本地候选，主会话复核关键门禁/分发/OCR条件。结果见[文件格式能力矩阵](docs/research/2026-11-10-knowledge-format-capability-matrix.md)。
- 固定WeKnora白名单允许36种后缀，但默认Lite/Simple不含PDF/Office；DocReader/Anydoc或其他配置的解析链才提供复杂格式路径。扫描PDF内置路线还要多模态识别，图片/音频各有VLM/ASR条件；TSV不在知识库上传白名单，视频明确拒绝。
- knowledge-base-local已有现代Office和PDF文本层抽取，但OCR、旧Office、原件引用和更新一致性有缺口；kb-rag reader主要是PDF/DOCX/TXT/MD；lemoncat不是通用附件解析器，不作为满足多格式要求的知识库主基础。
- 选型不能只确认WeKnora名称或Lite部署，必须确认完整解析、索引、会话约束、引用和Windows/Electron组合；尚未改变采用决定、安装或执行任何解析/模型/服务。实际文档/静态证据检查退出码0：4份文档的62个本地目标、21组源码行号有效，14条验收项仅AV-07按本次用户要求变化；解析声明快照哈希一致，正式DSH源码无差异，`git diff --check`退出码0。证据存于`docs/research/evidence/2026-11-10-terra-plugin-study/format-document-check.json`，不作为真实文件解析通过。

## Terra多路源码研究（2026-11-10）

- 用户询问其他参考的进展后，两路Terra进一步只读核对AIRI、Open WebUI、SillyTavern、MerZlin主动观察与两份TTS原件，主会话核对关键接线/许可声明，并有限阅读Super Agent契约接口。用途、限制和待读范围补入原研究报告，未增加已采用依赖。实际文档检查退出码0：2份文档的116个本地目标/锚点及81组源码行号有效，正式DSH源码无差异，`git diff --check`退出码0；证据为`docs/research/evidence/2026-11-10-terra-plugin-study/other-reference-document-check.json`，不构成插件运行验收。
- 用户进一步要求判断使用哪些插件改造。延续同一Terra研究补查了Mnemon可裁剪的本地后端、whale-girl成长实现、SVG/React Flow耦合、知识库资料格式与Lite部署边界；公开刷新9个仓库元数据。当前处于选型建议阶段，尚未将建议写成用户批准的采用决定，也未安装或修改运行源码。

- 三路范围：官方rc.5加载/生命周期/API与Slot；语音、桌宠、人格与三个记忆候选；图、生成式UI与三个知识库。深读15份重点外部原件/实现及官方机制，其余缓存候选未宣称全部审完。三路均未写文件、安装、启动、执行第三方代码、读取凭据或调用外部模型/语音/服务。
- 主会话核对高影响源码：livevoice上下文与委托、桌宠直接生成、官方prompt来源/幂等、WeKnora默认及读取范围、lemoncat引用版本检查、diagram版本写入、大肥鱼台词事实化、MemOS可见性/日志字段；详细调用链、源码位置及未读范围统一在研究报告。
- 该研究阶段的接线判断：语音工作交接不是共享全部模型上下文；桌宠有独立生成/历史；图选点/整树更新/布局保存不等同共编恢复；知识库当时按Composer单库边界比较，此项已被工作区级独立插件口径替代；删除记忆不自动证明备份、派生层与模型侧清除。
- 官方rc.5已有profile/Loader/Fiber、Session prompt/Agent、系统提示、工具guard、Composer与原生右栏入口；因此先按这些真实扩展点适配，不因下载插件或源码能力存在就改写原生Loop。具体方案仍未定案。
- 主会话用本机既有Node v24.16.0、semver 7.7.4对17份manifest复算宿主所用范围选项，退出码0；mindmap-live旧DSH peers与npm MemOS 2.0.21排除目标rc.5。宿主includePrerelease规则和默认semver可不同，不能将此计算冒充pnpm安装或真实兼容。证据存于`docs/research/evidence/2026-11-10-terra-plugin-study/manifest-scope-check.json`。
- 尚未运行插件或改变采用决定，AV-01至AV-14及B1至B8的产品验收状态保持。实际文档检查退出码0：4份本轮相关文档的108个本地目标、60组源码行号及17份manifest路径核对通过，结果PASS；证据存于`docs/research/evidence/2026-11-10-terra-plugin-study/document-check.json`。正式DSH源码无差异，`git diff --check`退出码0。

## 项目规则修订（2026-11-10，本轮）

用户指出项目仍有未解决问题，且此前项目级AGENTS不合格，随后明确选择“保留简明索引，详细研究移到引用文档”。本轮仅修订本地项目文档；此前已完成的上传授权不延伸为本轮提交/推送、安装依赖或启动产品。

- 原根AGENTS为320行、53,171字节，混合执行规则、产品细节、完整候选表和历史社区数字；改为执行约束、源码/命令入口及简明参考索引。
- 原第3至8节产品条目完整迁入[产品要求](docs/product/requirements.md)，图设计交付要求随图条目保存；原第9节研究内容迁入[研究索引](docs/research/source-reference-index.md)。根规则继续保留三项重点对象、十项图参考和六项原始知识库名称；候选状态、版本、许可限制与其他参考未删除。
- 修复B2/B3/B4/B5/B7对旧AGENTS章节的引用；AV-01至AV-14、B1至B8及五项联合场景保持原范围。未把本轮文档修订写成选型或产品实现完成。
- 从当前 `dsh/package.json` 核对Node/pnpm要求、测试/类型/静态检查/构建/文档脚本；本机 `dsh/node_modules` 不存在，本轮不执行安装、项目测试、构建或启动。
- 本轮文档检查已实际执行，退出码0：7份文档的78个本地链接/锚点有效；6个原产品章节正文、98个原外部引用URL、157个研究标识和108条研究表格行保留（其中1条只更新内部章节引用）；14条AV验收行及五项联合场景未改，B1至B8仍全部保留。表格、换行、脚本名称及Node/pnpm要求与当前清单核对通过；未联网验证外部URL。
- `git diff --check`退出码0；原始研究SHA-256保持`E808865F2976767EA198C0DBECEC0C8326B78371626C75A163D114A543B075C3`，DSH源码未改且基线tree仍为`83b5907ce7d490eaafc7f5acadb81876b25bb77a`。首轮修订时根AGENTS为87行、10,258字节。以上仅为文档修订证据，不是产品实现、运行或安装包验收。

### 三路复查与处置（2026-11-10）

- 用户要求多路复查后，三路分别检查规则可执行性、迁移完整性、源码入口/命令。全部只读，无安装、启动、外部模型、提交或推送。
- 确认1项P2：根规则把任务状态和运行证据排他限定在EXECPLAN，与Superpowers执行技能要求的独立任务记录、原始日志冲突。主会话核对技能原件后，改为EXECPLAN统一项目进度和验收结论，并索引详细记录，README同步必要摘要。
- 源码核对未发现命令或挂点的阻断错误；补充Windows原生构建跳过分支和doc-quick的覆盖范围，未把它们当作构建故障或完整验收。
- 迁移对照保留六段产品正文、固定原件/版本/许可限定、候选表及14项验收范围；图设计段移动和研究收敛措辞均保持原要求。“P0/P1/P2不改变完整交付范围”来自既有截止约束，不是新增降级或范围扩张。
- 两份链接统计的文件集合与计数对象不同：首检含云端说明、不含原研究；collector检查含原研究、不含云端说明。主会话统一8份文档复核后，83个本地目标/锚点、98个原唯一外部URL、157个研究标识和108条研究表格行均有效/保留，14条验收行及9条联合场景/执行编号项未改，退出码0；逐文件口径存于`dsh-plugins/_sources/document-verification.json`。

## 参考源码下载（2026-11-10）

用户明确要求把所有需要和参考的插件/项目源码下载到`D:\project\Avenlo\dsh-plugins`，按此前项目名称建目录保存。这次授权包含公开源码/发布包下载与本地解包，不包含依赖安装、执行第三方代码、模型服务调用、账号连接或发布。

- 范围以研究索引的全部具名仓库/发布包为主，补查原研究中遗漏的源码对象；包括仅参考/暂缓项，不把本地保存改称已采用或rc.5兼容。
- 已固定提交/版本优先取对应原件；无固定版本的记录当前取得的提交。仓库同名时使用作者子目录区分；不覆盖已有文件，来源与下载校验记录集中保存。
- 完成条件：逐项下载结果、源码路径、取得版本/提交、归档SHA-256和异常可追溯；核对清单覆盖及解包结果。来源失效或身份不唯一时保留明确记录，不下载相似名字冒充原项目。

- 取得结果：99个项目仓库及2个Git子模块源码、4个明确npm发布物，均有本地目录、来源、取得提交/版本和归档SHA-256记录。除正式DSH锁版原件在本地按原提交生成归档外，其余从公开上游取得；没有运行下载源码。
- dsh-tree旧仓库地址经实际HTTP重定向核对为JRJRJPRO/dsh-chat-tree，当前包名与旧名分别记录，并在旧名目录保存同归档镜像。dsh-workflow有四个独立原件，已按作者/项目分别保存，未宣称唯一确认旧讨论所指对象；旧dsh-external、icetomoyo仓库地址重定向到omdsh-dev的证据单存。
- 网络与恢复：首次直连慢；相同归档1MiB采样，直连27.41秒、现有代理1.20秒，随后只调整本任务进程的下载路径。临时TLS/IncompleteRead仅标传输失败，已单独有界重试完成。一次Windows目录重命名拒绝后，从同一完整暂存目录恢复；所有先前完成项目保持。
- 两批结果按ID合并后续跑；补充下载脚本已修正为任何失败均非零退出。项目与发布物下载进程输出103项downloaded，补齐Git子模块后为105项downloaded，均退出码0；旧名镜像另计1份。没有未完成下载或被略过的清单项。
- 子模块：按各父仓库固定提交，通过GitHub内容元数据核对gitlink SHA，取得mem0/evaluation和Open-LLM-VTuber/frontend；原先空目录已补齐，未跟随分支漂移，子模块内没有新的Git子模块。
- 主会话实际验证：106份来源/旧名镜像、112,842个常规文件、4,507,377,614字节与保存归档匹配；归档SHA-256、ZIP提交标识、逐文件CRC或SHA-256均通过，符号链接无异常，结果PASS。补齐子模块时复用未变更的104份既有有效证据，仅新增两份校验，命令退出码0。机器可读结果保存在`dsh-plugins/_sources/verification.json`。
- 正式`dsh/`源码、原研究归档和既有AV验收范围均未改。本次完成参考原件取得与保存完整性；插件采用、DSH rc.5接入、依赖/模型/语音服务、Windows设备和Electron功能验收仍未进行。

## 本次交付

- 建立 `D:\project\Avenlo`。
- 写入 README.md：记录用户已确认产品决策与版本边界。
- 写入 AGENTS.md：记录项目入口、Superpowers 工作方式与验证要求。
- 将桌面调研报告原文归档到 `docs/research/2026-11-09-plugin-architecture-research.md`，保留原件和来源语义。
- 初始化后核对文件存在、文档链接与研究原件摘要一致性。
- 按最新授权拉取官方DSH锁版源码至`dsh/`，保存`docs/upstream/dsh-source.json`，同步真实源码/开发说明入口。

## 规则补全（2026-11-10）

以下为此前补全阶段的历史记录：当时按用户要求把参考插件补入AGENTS正文；本轮修订已保留根文件中的关键名称索引，并将完整表移至研究索引，不新增选型结论。

- 分页读取当前会话全部可取得的用户消息与助手最终回复：8页、110条用户消息、83条助手最终回复；并核对已归档研究中的固定源码/发布包证据。
- 当时AGENTS第9节加入（完整内容现见[研究索引](docs/research/source-reference-index.md)）：状态定义、官方DSH源码挂点、livevoice/暂选桌宠/QQ大肥鱼的实际架构与改造点、用户点名的十项图参考、React Flow补充线索、AI界面候选、原始六项知识库及补充项、人格/记忆方案、共享上下文的同类实现、其他语音/桌宠线索、历史社区数字与下一步研究交付。
- 历史口径：当时记录为会话输入区选择已有库，现已被工作区级独立知识库要求替代。语音绑定具体Session、多个主会话/主从Agent、React Flow优先、2D桌宠及复用已有电脑能力等其余决定保持。
- 明确区分暂选、重点源码参考、待核实及低Star暂缓项；没有把历史推荐变成新决定，也没有把旧工作区能力写成Avenlo已实现。
- 本次是会话/既有证据的文档归整，没有新一轮联网核查。Star/Fork标注为2026-11-09快照，最新维护、发布原件、rc.5运行、声音/模型服务与Electron打包仍未验证。

补全检查已实际执行并退出码0：93个预期参考名称均出现；README/AGENTS/EXECPLAN的6个本地文档链接均存在；AGENTS表格列数一致；归档研究SHA-256仍与初始化原件一致。名称覆盖检查不等于93个项目全部经过源码/运行审查。

## 源码准备（2026-11-10）

- 正式源码位置：`D:\project\Avenlo\dsh`；产品规则和研究继续留在外层Avenlo目录，保留官方源码布局。
- 官方远端：`https://github.com/deepseek-ai/deepseek-harness.git`；tag：`dsh-v0.2.1-rc.5`；提交：`b830ec950faba0a46dda564be3e2d854afed94f1`。Git远端tag与GitHub API核对一致，实际HEAD和根package版本匹配。
- 已取得当前版本完整工作树，Git为单版本浅仓库、detached HEAD，不含完整上游历史；跟踪文件16,353个，`git status --porcelain`为空，`git fsck --full --no-reflogs`退出码0。没有创建功能分支或提交。
- 根清单为`@deepseek-ai/dsh-root@0.2.1-rc.5`，包管理器`pnpm@11.28.5`，Node要求`^22.19.0 || >=24.0.0`；`apps/desktop/package.json`已有Electron桌面包和Windows打包脚本。
- 已保留MIT许可，LICENSE SHA-256：`EBB4F09972AEE8608BE255DEBAF78451A68E95C290F55C240DEC2ECFA16EA6BE`。源码与校验原始字段见[源码锁定记录](docs/upstream/dsh-source.json)。依赖/插件/素材的分别许可仍待后续核查。
- 官方入口已定位：[中文开发说明](dsh/docs/development.zh.md)、[架构说明](dsh/docs/architecture.md)、[中文插件入门](dsh/docs/cordis-tutorial/01-first-plugin.zh.md)、[桌面工作区](dsh/apps/desktop)。本次仅检查入口与源文件，没有执行其中命令。
- 初始Git连接因本地代理未响应而失败；本次命令临时直连后tag可读，首次大包传输停滞，取消并确认进程退出后清理本次残留的shallow锁，改用HTTP/1.1完成抓取。未更改全局网络/Git代理设置；不是对网络根因的全面修复。
- 本轮没有安装依赖、执行项目脚本、构建/启动应用、拉取第三方插件、连接个人账号或调用模型/语音服务。
- 源码锁定记录与本地提交/tree/LICENSE摘要一致；外层三份文档的22个本地链接和表格检查通过，原始研究归档摘要未变。检查退出码0；仅证明源码准备和文档对应，不代表产品构建/运行通过。

## GitHub私有上传与云端接续（2026-11-10）

- 用户明确要求私有仓库、完整项目上传。已核对GitHub CLI登录为`Hapibit`，目标仓库当时不存在。
- 本地Git根建立在外层Avenlo；官方DSH的16,353个跟踪文件按`dsh/`前缀导入索引，未移动源文件或更改内层上游仓库。必须确认目录mode为tree而非gitlink，并在提交后去除对内层Git对象的临时借用、独立做完整性检查。
- 上传包含产品规则、计划、研究与源码锁定记录、完整DSH源码和项目级Superpowers流程。保留DSH与Superpowers的许可；不上传本机Git内部元数据、个人凭据、依赖缓存或机器配置。
- 项目流程保留Superpowers `7.0.1`的13项已启用专题及当前精简验证规则；被停用的通用启动和重复验证原版不恢复。文件入库只证明可供云端读取，不代表云端任务已实际调用。
- 云端指引已准备在`docs/cloud/README.md`：实际检出根、`dsh/`工作目录、Node/pnpm版本、原生开发说明、账号授权与设备验收边界；本次没有执行依赖安装或云端任务。
- 已创建并推送[私有仓库Hapibit/Avenlo](https://github.com/Hapibit/Avenlo)，默认分支`main`。首批完整提交为`739625ec9c246c9f0f1fcfc54629050d2ab699f0`，包含16,452个文件；后续交接文档提交不改变DSH源码子树。
- 本地外层仓库为独立非浅仓库，已复制所需Git对象并移除临时借用，`git fsck --full --no-reflogs`退出码0；提交后工作树无改动。原内层DSH仓库和官方源码均未改变。
- GitHub API已实际确认`isPrivate=true`、默认分支`main`、首批提交与本地一致；`dsh`为`040000 tree`而非`160000 gitlink`，tree为`83b5907ce7d490eaafc7f5acadb81876b25bb77a`，与锁定官方源码一致；远端项目技能目录包含14项。
- 35个本地文档链接、14项技能元数据/入口哈希检查通过；88份Superpowers专题文件与本机原件逐一哈希比对一致，原研究归档摘要未变。一次额外Git只读远端复查遇到连接重置，使用已成功的GitHub API独立确认上传状态，没有把网络错误当作上传结果未知或构建通过。
- GitHub仓库已经就绪；Codex云端环境的仓库授权、依赖准备、发布环境和任务启动仍未在本次执行，不能把上传成功称为云端运行通过。

## 本次完整验收范围（2026-11-10确认）

“全部功能”指本会话的产品能力，不是安装全部参考插件。以下通过条件用于把已有需求落到可检查结果，不指定尚未决定的数据库、协议或合并算法。用户未要求的多人协作、跨设备同步、3D和任意声音克隆不因本表自动加入。

| ID | 必交能力 | 可观察的通过条件 | 当前证据状态 |
|---|---|---|---|
| AV-01 | rc.5原生产品与品牌 | 实际锁定DSH `0.2.1-rc.5`，保留原生对话/Composer/Session/Loop；名称、图标、Logo、窗口标题为Avenlo。 | 官方源码已检出；尚未安装/启动或完成品牌改造 |
| AV-02 | 通用Agent与主从任务 | 主Agent按需派子Agent，结果回所属主会话；可保留多个用户主Session；任务范围、失败、取消和迟到结果可核对。 | 上游实现已落盘，Avenlo业务接线与运行未验 |
| AV-03 | 跨入口共享上下文 | 官方内核当前状态只给逻辑模型，插件只写自己的域；逻辑模型统一指挥。通话、图选区、观察及有效人设/模拟状态压缩后重投影；长期记忆按需检索，知识库独立。 | 内核基底未改；companion全局人设/心情/成长开关及根会话姿态已接入，135项相关离线回归通过；语音、图、观察及真实模型/设备仍未验 |
| AV-04 | 实时语音布置任务 | 通话绑定指定Session，逻辑模型决定全部可说内容，语音模型严格执行；任务由原Agent完成并回传；切到另一Session不改通话归属；断线/重连、打断及旧音频失效可验证。 | 服务严格发声/取消协议及rc.5设备链路未验 |
| AV-05 | 声音与启动招呼 | 用户可选择实际支持的声音；指定大肥鱼启动招呼有开关、动态台词与合法声音来源，不为每次招呼额外频繁调用模型。 | 目标音色、素材和服务支持未落实 |
| AV-06 | 人格与三类记忆 | 唯一人设、默认开启且用户控制的模拟成长；全局心情跨重启回落、会话姿态独立。三类记忆默认直接生效，global/workspace/session及到期边界清楚，回合内演化、更正/忘记/撤销可追溯；长期按需语义召回目标保留。 | 记忆簿、Host工具、范围/演化/回落与词法检索的离线链路已验；语义召回、其他入口和真实模型行为仍未完成 |
| AV-07 | 工作区知识库插件与多格式资料解析 | 知识库按工作区/文件夹关联，同文件夹内多个对话可使用其资料，不需会话选库或共享状态同步；不同工作区范围不串用。必须有可用PDF正文及多种常见文件解析、入索引、检索与原文引用；无PDF解析能力淘汰，不能仅Markdown、预览或空占位；资料更新/移除及解析依赖状态明确。 | 工作区级口径已确认；候选适配及PDF/多格式运行仍未验 |
| AV-08 | 六类分层图与AI解释 | 支持知识关系、系统架构、学习探索、实践流程、项目结构、对话思维图；顶层到细节一致，节点/边/区域/多选的上下文回原Session；保留来源、版本和不确定性。 | 渲染/生成/资产方案未落地 |
| AV-09 | 图共编、版本与恢复 | 用户拖动/改删与AI增改不被静默覆盖；冲突/过期结果可处理；历史、撤销/恢复与退出重开后状态可验，引用仍对应正确图版本。 | 尚无提交/冲突/恢复实现或验收 |
| AV-10 | 2D桌宠与成长 | 用户可创建/替换形象；可选成长真实改变形态并保存，停用/调整行为明确；右键动作、原Session消息、直接发起绑定Session的实时通话接同一搭子；开口动作由实际音频播放驱动。 | 桌宠发起实时通话已确认；尚未改造或验收 |
| AV-11 | 看界面和主动陪伴 | 主要复用@copylee/dsh-computer-use的截图和界面文字/控件读取观察选定IDE/界面；逻辑模型基于真实来源理解情境并可自然搭话；调皮/主动分别可调、静默生效。操作电脑为次要按需能力，不作为观察验收前置，不把推测写成事实。 | 用户已点名来源并澄清观察为主；包元数据/关键源码已核，实际模型/Windows/Electron未验 |
| AV-12 | AI生成交互式讲解 | 按需生成交互组件/图解，用户操作的上下文回到原Session；与图资产和电脑操作分清，不另开工作Loop/聊天工作区。 | 生成式UI方案未定 |
| AV-13 | 自由探索与实践职责 | 路线可选；自主练习首次尝试不代写核心，AI可提供提示、解释及获准外围和测试；尝试后确实不会或求助时可逐步协作核心、必要时给完整实现，不按轮数或失败次数机械解锁；普通完整委托不强制先练习，实际工具限制按本次职责和权限生效。 | 教学边界已按用户澄清更新；运行策略与真实行为未实现或验收 |
| AV-14 | 含插件的Electron交付 | 从同一源码/锁定依赖构建可安装包，包含获准插件与资源；在当前Windows目标环境实际安装启动，配置/资产持久化、权限和退出清理正常，关键用户流程在包内通过。 | 官方构建/打包入口已定位，未构建或验收产品包 |

用户控制“是否成长”是功能的一部分，不等于可以不实现成长能力。图共编指用户与AI共编，不自动扩成多人在线协作。

## 复查后的交付缺口与处置顺序

下表保留早期三路只读复查的缺口和处置顺序；除定点更新的 B4 外，其余状态是当时快照，当前实现与证据以上方授权及 AV 表为准。下表是待解决问题，不是已复现的产品故障；截止不自动授权安装、外部模型、凭据读取或发布。

| 顺序/问题 | 当前具体缺口与证据 | 下一阶段必须产出的结果 |
|---|---|---|
| B1 工程与交付起点 | 官方rc.5源码已拉取并核对，真实提交、开发说明和构建入口已登记；运行依赖和实际构建/启动尚未验证。 | 按真实开发说明核对环境和依赖闭包；在对应授权下取得原生Session启动与最小含插件Electron包的证据。旧工作区模块若需移植，逐项记录来源与兼容理由，不默认整仓搬入。 |
| B2 语音关键前提 | [语音原件与边界](docs/research/source-reference-index.md#voice-pet)及[研究报告](docs/research/2026-11-09-plugin-architecture-research.md)第4.5、12节：实时模型独立，动态更新/撤回未验证；已查版本使用Codex OAuth在线路径，不能只配置任意DSH API就认为可通话；目标声线和分发许可待核。 | 优先确认服务资格/调用授权/费用、初始化与更新实际效果、目标声线和许可；不支持某种更新时明确适配和重建方案，不悄悄改成ASR+TTS或取消共同上下文。未明确LICENSE不等于已证明项目没有许可证。 |
| B3 方案尚未收敛 | [研究索引](docs/research/source-reference-index.md#graphs)仍列有多套图/知识库/记忆候选；记录候选名称不是选型完成。 | 分别选定一套可交付真源/主要实现与固定原件，补足rc.5、许可、来源更新/引用/删除和成本证据；停止无关扩搜，不把93个参考项全部装进来。Star偏好不自动消失。 |
| B4 共享、会话与表达路由 | 用户已明确官方内核公共状态、压缩保留及逻辑模型指挥语音；[v0.3设计](docs/superpowers/specs/2026-11-10-b4-first-route-design.md)和[任务计划](docs/superpowers/plans/2026-11-10-b4-first-route-plan.md)已剔除独立工作区知识库；当前内核与 companion 投影已有实现，插件只写自有域、逻辑模型读取，无跨插件读取；语音/图等接线未验。 | 继续补齐语音/图等上报与严格受控语音/桌宠，并单独验证跨入口与设备。知识库按工作区插件单独实现和验收，不注册共享状态域。 |
| B5 图共编与恢复 | [图要求](docs/product/requirements.md#graphs-observation)/研究第4.6节已记需求，但缺图资产提交、并发修改、持久化与恢复边界。 | 确定节点/边稳定身份、基准版本、用户修改保护、冲突处理、历史/撤销/恢复与来源过期规则；用并发改图、重开恢复和原Session继续追问验收。不能把Slot或localStorage存在算作全部完成。 |
| B6 成长和音画联动 | 上一版仍把成长形态写为“研究”，简易开口动作没有明确登记；当前已纠正需求状态，实际功能仍空缺。 | 定义形态/人格各自的成长事件、素材与保存版本、用户启停/调整；验证实际形态变化、重启保持与重复事件处理；通话播放/停止驱动真实2D动作，素材失败保留有效形态并报告。 |
| B7 通用与学习的执行边界 | [实践要求](docs/product/requirements.md#practice)和[内核研究](docs/research/source-reference-index.md#dsh)已指出只靠提示词不够，Teams `writeScopes`不是硬权限，中断不自动释放owner。 | 把本次实践职责落实到真实文件、命令、GUI输入及子任务执行入口；验证合法委派与越界拒绝、取消后真实停止/owner处置和迟到结果。不能只管写文件而让其他通道绕过。 |
| B8 真实交付证据与资源 | 目前没有设备/服务/安装包证据，Logo、图标、形象与目标声音没有选定资源记录。原生依赖、媒体路径、OAuth/麦克风、重启持久化和卸载清理尚未验证。 | 从早期即验证打包链；记录品牌/声音/素材出处与许可。最终从实际安装包验证AV-01至AV-14和退出重开，不用开发页面、单测、构建或上游声明代替设备结果。 |

## 必须跑通的联合场景（待设计和实施）

1. **同一个搭子：**S1文字告知偏好→绑定S1通话使用→逻辑模型决定语音内容→语音纠正→文字/桌宠使用新值；图选区和通话状态由同一官方状态读取，压缩后仍完整可见；切到S2不移动S1通话/结果。知识库由所属工作区插件独立提供。一个任务只受理/执行一次。
2. **通过图理解与实践：**进入关联Docker资料库的工作区→由其知识库插件检索→生成带来源的顶层架构→逐层展开机制→选节点/边/区域在原Session追问→关联实践流程和用户项目；首次尝试由用户动手核心，AI提供提示/外围/测试，尝试后仍不会时能按求助逐步协作实现，并在各阶段遵守本次职责。执行Docker/真实命令仍按对应授权，设计示例不算运行证据。
3. **用户与AI共同改图：**用户改节点/位置，同时AI修改相关结构→双方修改保留或明确冲突→撤销/恢复→退出重开→图版本和原引用可核对，过期结果不覆盖新版本。
4. **陪伴与成长：**替换自建2D形象→右键动作/发消息/拨号→实际音频与简易开口动作一致；授权成长事件带来形态变化并保存，用户可暂停/调整；IDE观察促成可跳过的自然搭话，关闭主动后所有触发路径遵守。
5. **范围和恢复：**工作区知识库资料更新/移除、纠正/删除记忆、取消子任务、通话断线与应用重开后，不恢复已失效的资料或重复执行/补播旧内容；已发送到外部模型的数据按真实能力处理，不能承诺数据库删除就抹除对端上下文。

## 历史执行依赖（当时未实施，不是当前工期承诺）

本节保留早期顺序，当前并行授权与模块所有权见顶部。主会话对验收负责，未安排具体执行者的任务仍为待分配；当时全项目保持一个代码写入者。独立只读调研/验证可并行。具体任务、文件所有权、运行命令和估算在确认设计后按Superpowers写入本执行入口，不另建一套矛盾计划。

1. **前置验证先行：**B1工程/打包入口与B2语音/声线/许可先查清；B3限于解决当前选型，不再无限扩搜。新源码引入、依赖安装和真实服务调用按授权执行。
2. **原生共享状态与压缩保护先行：**按用户已拍板方向，在获准开工后先改官方状态接纳/共读、系统提示组装/刷新与compaction保护，再接各插件上报、语音指令和桌宠；具体事件/API待审，不先做知识库芯片＋context桥或私有共享服务。
3. **全部能力实现与持续集成：**按AV-01至AV-14推进，图共编/恢复、成长和学习执行边界必须排入本周完整范围；最小链路只作为中间检查点。
4. **截止前完整安装验收：**以同一版本安装包跑上述联合场景及功能表，形成真实结果/失败清单；如关键前提失败，立即报告影响、可行修复与工期变化，由用户决定结果，不擅自减功能或虚报完成。

## 上一阶段复查记录与边界

- 已按Superpowers并行审查三个独立范围：完整交付合同、跨入口接线缺口、实际工程/资源盘点；主会话核对文件和历史消息后整合。
- 该复查阶段仅同步README、AGENTS与EXECPLAN；原始研究报告保留不改，当时尚未引入源码、安装依赖、接入账号、调用模型/语音服务或运行/打包产品。后续源码拉取状态以上方源码准备记录为准。
- 该阶段检查对象为文档内容、范围覆盖、表格、本地链接和归档完整性；模型/设备/安装包能力仍未验，不能用文档复查宣称产品通过。
- 实际文档检查退出码0：AV-01至AV-14共14项且无重复、B1至B8共8项；8个本地链接均存在，表格列数一致；研究报告SHA-256与原归档一致。已重读全局与更新后的项目规则。

## 初始化证据

- 4份文件均已存在：README.md、AGENTS.md、EXECPLAN.md、研究报告。
- README与AGENTS中的6个本地链接已检查，目标均存在。
- 归档报告与桌面原件均为87,697字节，SHA-256一致：`E808865F2976767EA198C0DBECEC0C8326B78371626C75A163D114A543B075C3`。
- 已显式重读全局 `C:\Users\31973\.codex\AGENTS.md` 与项目 `D:\project\Avenlo\AGENTS.md`。
- 本轮为目录与文档交付，未运行软件测试。功能实现、插件安装和运行验证均未开始。
