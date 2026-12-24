---
description: "Avenlo 可选会话级实践分工守卫插件，支持主从子代理边界继承与插件状态投影。"
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-practice

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-avenlo-practice` 为根逻辑会话及其名下所有 `subagent`、`subagent_fork` 与 `workflow` 子任务提供可选的会话级实践分工工具（`avenlo_practice_boundary`）与单调工具守卫（启用 `recheckAtDispatch` 与 `recheckBeforeOutput` 的 `ctx.tools.guard`）。所有会话默认处于 `mode: 'free'`，保留自由探索与通用委托能力；当用户与 AI 约定将核心文件留给本人亲手实现（`mode: 'protected-core'`）时，对应根 Session 在 `ctx.pluginState` 中注册独立的 `avenlo-practice` 状态域（硬上限 4096 UTF-8 字节）。

## 目录

- [边界模式与确认门控](#boundary-modes-and-confirmation)
- [继承式工具守卫与 pluginState](#inherited-tool-guard-and-pluginstate)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="boundary-modes-and-confirmation"></a>
## 边界模式与确认门控

实践边界按根 `SessionId` 独立维护：

- `mode: 'free'`（默认状态）不施加任何工具限制，也不向 `ctx.pluginState` 写入内容。
- `avenlo_practice_boundary(action="protect", protectedGlobs, allowGlobs?, note?)` 在模型提出开启或扩大保护时先列出具体路径。`allowGlobs` 优先于 `protectedGlobs`，保护范围之外按原权限协作。
- 模型提出限制、任何放宽请求和 `action="clear"` 都需通过 `ctx.userQuestions` 确认。确认通道不可用、用户取消或拒绝时，沿用现有分工。需要协作修改某个受保护文件或目录时，保留 `protectedGlobs`，请求确认将这次所需的路径加入 `allowGlobs`。
- 委托子代理可通过 `action="status"`（声明 `planAccess: 'read'`）查看继承自根会话的边界，而子代理发起的 `action="protect"` 与 `action="clear"` 会以 `SUBAGENT_DENIED` 拒绝。计划模式下 status 仍为只读，但保留所有者发起的开启/解除交互，不放开无关写工具。
- 保护生效时，诊断式脚手架闭环（`src/pedagogy.ts`：`diagnoseLearnerBlocker`、`resolveNextHintStep`、`buildTransferCheckEvent`）识别学习者卡点并按四阶提示阶梯渐进引导，全程不放宽 `slots.ts` 防代写硬锁，并在进入独立迁移检验时发射只读 Cordis 事件 `'avenlo/pedagogy-transfer-check'`。挂载 `ctx.avenloToolDeferral` 时，`avenlo_practice_boundary` 自动以延迟模式注册并可通过 `avenlo_tools_search` 检索激活。

拥有者可在所选根会话的顶栏查看已生效的保护，通过配置的文件夹选择器或手工填写工作区相对路径，并可单独输入放行路径。确认后，宿主校验所选路径是当前工作区内的文件夹，递归保护该目录及其后代。请求解除时核对界面所见版本，并进入工具所用的同一人工确认。

部署配置（`src/index.ts` 中的 `Config`）支持三个字段：`maxStateBytes`（`512..4096`，默认 `4096`）、`dshHome`（可选 `$DSH_HOME` 目录覆盖）以及 `locale`（`'zh' | 'en'`）。在保护生效期间进行单回合自然语言分工委托时，`parseExplicitHandoffDirective`（`src/handoff.ts`，由 `evaluateOwnerTurnHandoffEvent` 与 `resolveTurnOwnerHandoffFromEvents` 调用）仅从经核验的拥有者文本消息、`avenloVoicePresence` 核验的真 ASR 转写或 `avenloPetPresence` 核验的桌宠输入中提取显式路径与符号移交线索。

<a id="inherited-tool-guard-and-pluginstate"></a>
## 继承式工具守卫与 pluginState

单调守卫在工具派发前及输出返回前沿 `ctx.agents` 运行时所有权（`isOwnedBy`）与子代理 `parentSession` 链路向上追溯所属根 Session：

- 直接修改与移动文件的工具（`write`、`edit`、`multi_edit`、`apply_patch`、`patch`、`str_replace_editor` 的写入子命令、`create_file`、`replace_file`、`delete_file`、`notebook_edit`、`avenlo_graph_write` 及移动/重命名/复制工具）会结合调用方当前工作目录解析工作区相对路径，通过 `realpathSync` 校验已存在祖先目录以拦截经符号链接跳入受保护目录或逃逸工作区根的路径（同时避免剥离工作区外绝对路径的前导斜杠），并在已存在的非保护目标满足 `nlink > 1n` 时执行 O(1) 的 64 位 `BigInt` `(dev, ino)` 硬链接别名校验（`findProtectedHardlinkAlias`，普通单链接文件零额外扫描开销）。
- 协作槽位校验（`src/slots.ts`：`inspectFileSlots`、`validateProtectedFileEdit`）允许在带显式标记的受保护文件内执行结构化脚手架编辑，通过词法感知解析注释中的 `AVENLO:HUMAN-START/END`、`AVENLO:AI-START/END` 与 `TODO(human)` / `FIXME(human)` 指令。校验确保人类槽位零修改、变更不越出 AI 槽位，且脚手架满足防代写上限（`MAX_SCAFFOLD_FUNCTION_LOGIC_LINES = 3`、`MAX_SCAFFOLD_LINE_CHARS = 120`、`MAX_GO_OUTER_FUNCTION_LINES = 25`，拒绝控制流与代理辅助函数代写）。
- 在 `'protected-core'` 保护下运行白名单纯测试命令（`isPureTestCommand`）前，会对受保护文件采集 SHA-256、64 位 `BigInt` `(dev, ino, nlink)` 硬链接/inode 身份、权限位与时间戳及有界快照（`snapshotProtectedFiles`，上限 2,000 文件，单文件 1 MiB / 总计 32 MiB 以内驻留内存，超出部分溢出至独立 `0o700` 内容寻址临时备份目录，同时在任意层级跳过 `.git` 与 `node_modules`、仅在工作区顶层裁剪未命中的构建产物目录以完整保护 `src/target` 与 `src/build` 等嵌套源码目录，并以 `${dev}:${ino}` 访问集防环递归纳入基线工作区内符号链接/目录联接指向的目标文件），阻断后台任务提升，在执行后自动检测并原子还原受保护文件及硬链接/inode 篡改（对多链接硬链接或外来 inode 直接 `unlink` 而不调用 `chmod(0o666)` 污染外部只读文件；仅在基线符号链接/目录联接的真实目标严格位于工作区根内时安全重建，越界目标拒绝重建并如实报告未完全自动还原状态；输出 `tamperedPaths` 与 `failureReason`：`'tampered' | 'snapshot-overflow' | 'background-promoted'`），通过 `detectTestWeakening` 拦截测试断言弱化，并在 `'avenlo/practice-verified'` 广播结构化 `PracticeVerifiedEvent`（含 fail-closed 的流式槽位统计 `unscannedProtectedFiles` 与 `snapshotDiagnostics`）。
- 跨子代理策略委托（`src/mandate.ts`：`PolicyRevisionTracker`、`TaskMandateRegistry`、`createMandateToolGuard`）仅通过只读 Cordis 事件（`avenlo/practice-boundary-changed`、`avenlo/observation-consent-changed`、`avenlo/knowledge-revision-changed`、`avenlo/panic-silent`、`avenlo/silent-changed`）追踪单调递增的四域 `PolicyRevisionVector`（`practice`、`observation`、`knowledge`、`silent`），在子代理创建时签发不可变 `TaskMandate` 快照并实施三阶段单调守卫（`initial`、`dispatch`、`output`），阻断过期子代理调用并通过可选 `avenloAttentionGate` 上报 `mandate-stale` 升级。
- 保护期间拒绝原始 Shell 命令、交互式终端输入和工作流脚本（上述白名单纯测试命令除外）。工具守卫可根据显式路径解释拦截原因。根会话及受管子任务须先结束未经只读验证的原始执行、后台任务和交互终端，才能激活保护。
- 受保护的 `run_code` 仅由能证明完整只读的 runner 启动新 Node 进程。PTC 同时提供受守卫检查的结构化文件工具和实践边界工具作为直接入口。结构化写入无论直接调用或由 SDK 调用，均经过同一文件路径检查。子代理须使用已核验的进程内提供方，沿用父会话预设。
- 可继续只读查看和在对话中示范。未受保护及 `allowGlobs` 放行的路径按原权限使用结构化工具写入。拦截时说明具体命中路径。用户委托修改该处时，可按该路径请求确认放行。
- 每次 `protect` 与 `clear` 变更均原子写入 `$DSH_HOME/avenlo/practice/<sessionId>.json`，并在宿主重启或会话重载时自动恢复；若持久化 JSON 损坏，则生成 `.corrupt.` 备份文件并 fail-closed 保持保护。销毁会话实例或卸载插件仅清理内存状态与 `pluginState` 子 fiber，不删除磁盘持久化边界。

-----

<a id="model-experience"></a>
## 模型体验

### 实践边界投影与守卫

#### 模型看到什么

处于 `mode === 'free'` 时，`avenlo-practice` 不会在 `<current_plugin_state>` 中产生任何条目。处于 `mode === 'protected-core'` 时，逻辑模型在 `runtime-context` 的 `<current_plugin_state>` 中读取 `{ mode: 'protected-core', protectedGlobs, allowGlobs, turnLease?, note?, scaffolding?, guidance }`（省略易变时间戳以保持 `runtime-context` 缓存稳定，其中 `scaffolding` 随实践测试运行实时更新）；被拦截的写入调用会返回包含命中路径、命中规则与替代协作建议的明确反馈。

#### Token 影响

单个会话的 `avenlo-practice` 状态封装按 Unicode 码点安全控制在 `maxStateBytes`（默认及上限均为 4096 UTF-8 字节）以内，且在 `'free'` 模式下完全零占用。

#### KV Cache 影响

实践边界变更不会改写 `system/message` 系统头。官方 `plugin-state:current` 在每步及 overflow 重试时刷新 `<current_plugin_state>`，使激活中的实践边界在经过 `compaction-basic` 对话历史压缩后依然完整保留，同时不破坏系统提示前缀缓存。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 文件规则按用户指定的路径判定。若平台的沙箱 runner 只能提供部分约束，受保护的原始程序会被拒绝。结构化工具仍遵循本身的文件策略和实践路径规则。
- 边界持久化依赖 `$DSH_HOME/avenlo/practice/<sessionId>.json` 的读写完整性，文件损坏时默认按 fail-closed 保护并在用户确认前阻断修改。
- 真实浏览器确认卡片交互与多轮协作编程体验需在窗口级验收中另行核验。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
