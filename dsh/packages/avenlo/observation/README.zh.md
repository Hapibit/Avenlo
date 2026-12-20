---
description: "Avenlo 电脑界面观察插件，支持观察/控制分级确认、L0 环境节奏感知、UI Automation 快照、常驻 Win32 PowerShell 宿主与 9 项设置/撤权 Remote。"
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-observation

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-avenlo-observation` 为根会话提供只读桌面观察工具（`avenlo_observe_windows`、`avenlo_observe_screen`）、撤权工具（`avenlo_observe_clear`）、独立审批的桌面控制工具（`avenlo_observe_act`，含 UIA 语义 `invoke_element` 与动作后校验）、L0 环境脉冲（`avenloDesktopPulse`）、持久化设置（`ObservationSettingsStore`）及 9 项拥有者专属 `avenloObservation` Remote。每个活跃根 Session 维护上限 8192 UTF-8 字节的 `avenlo-observation` 状态域；子任务不挂载这些工具，且全部 4 项工具均支持经可选 `ctx.avenloToolDeferral` 延迟加载。

## 目录

- [分级确认、撤权守卫与 pluginState 所有权](#consent-revocation-guards-and-pluginstate-ownership)
- [后端接口与 Windows PNG 截图](#backend-seam-and-windows-png-capture)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="consent-revocation-guards-and-pluginstate-ownership"></a>
## 分级确认、撤权守卫与 pluginState 所有权

权限按根 `SessionId` 与规范化目标经 `ctx.userQuestions` 分级管理。已有的 `screen` 只覆盖主屏幕。指定 `screen:all` 可观察 Windows 桌面的所有屏幕，指定 `screen:N` 可观察设备名为 `DISPLAYN` 的屏幕。这些范围需要分别授予只读权限。

- 第一级（`observe`）覆盖只读窗口列表、界面摘要读取与可选 PNG 截图保存，用户可选择本会话只读观察、仅允许这一次或拒绝。
- 第二级（`control`）覆盖 `click`、`double_click`、`scroll`、`type_text`、`press_key`、`hotkey` 与 UIA 语义控件触发 `invoke_element`，必须弹出独立的风险确认提示，且严格限定在主屏幕（`screen`）或具体窗口目标内（`screen:all` 与 `screen:N` 仅限只读 `observe`）。
- 拥有 `observe` 权限绝不自动授权 `control`。`performControlAction` 在发起确认前记录 `states.generation(sessionId)` 与 `consent.controlGeneration(sessionId)`，并在 `authorize` 返回后结合 `!signal.aborted` 再次校验，确保等待确认期间发生的撤权能够阻断输入执行。
- 当会话轮次被中止（`turn/end` 且 `reason.kind === 'aborted'`）时，自动收回该会话的高危 `control` 临时授权，同时保留只读 `observe` 授权。

每次成功的只读观察都会向所属会话的 `avenlo-observation` 状态域写入 `{ target, windows?, activeWindow?, elementsSummary?, screenshotAttachmentId?, epistemicNote }`（`observedAt` 保留在内存 UI 快照与当次工具返回值中，不写入易变时间戳到 `pluginState`）。调用 `avenlo_observe_clear`、触发 `ObservationUiRemote.revoke` / `revokeAllGlobal` / `revokeAll`、销毁 Agent 或卸载插件，都会清理投影状态并撤销授权。

全局二级控制与 L0 环境感知开关由 `ObservationSettingsStore`（`src/settings-store.ts`）以 `0o600` 临时文件 + 原子重命名（含 Windows 短暂重命名冲突退避重试）持久化至 `$DSH_HOME/avenlo/observation/settings.json`（`{ format: 1, enableControl, ambientEnabled }`）。仅限拥有者的 `avenloObservation` Remote（`src/remote.ts` 中的 `ObservationUiRemote`）完整提供 9 个 RPC：`status` 与 `watch`（单会话状态及实时流）、`getSettings` 与 `watchSettings`（全局设置与活跃观察/控制会话计数）、`setControlEnabled`（热开关 `avenlo_observe_act`，关闭时立即同步撤销全部会话的二级 `control` 授权）、`setAmbientEnabled`（开关 L0 环境感知并在关闭时清空看屏帧缓冲）、`revoke`（单会话撤权），以及 `revokeAllGlobal` / `revokeAll`（跨全部会话的全局一键撤权，同步清空所有 `pluginState` 域与内存关键帧）。

`ctx.avenloDesktopPulse`（`src/ambient-sense.ts` 中的 `AmbientSenseMonitor`）提供隐私优先的 L0 零 Token 前台节奏感知（默认 20 秒轮询，绝不安装全局系统输入钩子、不落盘、不保留私密窗口原标题，内置密码库/会议/游戏/编码/终端分类，响应 `'avenlo/silent-changed'` 暂停并在 `'avenlo/panic-silent'` 下于 `<10 ms` 内急停），并在一级授权下维护 `64x36` 灰度 MAD 像素差分 2 帧易失内存环形缓冲（`WATCH_DIFF_POLL_MS = 2000`，静止 `< 6%`、捕获 `>= 12%`、支持自适应退避）。

<a id="backend-seam-and-windows-png-capture"></a>
## 后端接口与 Windows PNG 截图

宿主组合可通过提供 `ctx.avenloObservationBackend`（实现 `ObservationBackend`）接入自定义窗口读取、截图或键鼠驱动。未外部注册时，插件默认挂载 `createLocalObservationBackend`：

- 在 `win32` 上，`PersistentPowerShellHost`（`src/backend-win32-exec.ts`）维护常驻 NDJSON PowerShell 子进程（支持 `windows`、`screen`、`uia`、`act`、`sense`、`watch_thumb` 与 `focus_probe` 指令，空闲 `DEFAULT_PERSISTENT_IDLE_MS = 60000` 自动回收，单行 stdout 上限 16 MiB，具备逐请求超时与中止隔离），使 `listWindows`（`windowListLimit` 默认 30，`commandTimeoutMs` 默认 5000 ms）、按屏 DPI 感知与 `PrintWindow` + DWM 裁边 PNG 截图（宽高上限 4096 px，默认超时 8000 ms，经 `ctx.attachments` 落盘）、UI Automation 树读取以及动作后 `postActionDiff` 闭环校验（灰度 MAD 差分结合焦点控件探针）无需反复冷启动进程；非 `win32` 环境在无外部提供方时 `listWindows` 返回 `[]`。
- `UiTreeSnapshot`（`src/types.ts`，`op: 'uia'`）限定在单个已授权窗口内采集有界 UI Automation 控件树（物理 `'screen'` 坐标下的 `UiElementNode[]`，具备深度、访问节点数、元素数与超时硬顶，输出 120 字符以内的 `automationId` 与白名单 `patterns`，名称/值经敏感凭据脱敏，密码框标记 `isPassword: true` 且绝不读取 `value`、并被 `invoke_element` 跳过）。
- `performAction` 仅在全局 `enableControl` 与二级授权均生效时执行 Win32 坐标/UIA `invoke_element` 控制（并对返回回执中的敏感凭据字段脱敏）或委托外部后端，否则抛出结构化的 `ACTION_DRIVER_UNAVAILABLE` 错误。

-----

<a id="model-experience"></a>
## 模型体验

### 观察投影与工具

#### 模型看到什么

桌面端在任务开始时登记接管监听。主机收到当前任务的监听确认后才能派发输入。中断请求在 WebSocket 与 HTTP 之间复用同一请求编号，回执单独报告修饰键释放状态。动作进展按会话、轮次、步骤、源事件序号和调用编号配对。只有方向键可走本地快速通道，回车和空格需要常规控件风险检查。语音共享要求具体窗口的观察授权，所有整屏范围都不能进入语音通道。会话模型获准读取的工具截图仍按 DSH 附件策略处理。

Skydive 打开浏览器时会先观察桌面，再点击可见的浏览器入口。单步和批量操作均不允许直接调用系统打开网址。批次中断会返回已执行步数和停止原因。连续三轮没有可核实的进展就暂停自动继续。撤销控制会取消尚未执行的 Skydive 指令，保留普通聊天队列。开启语音共享后，语音模型可以接收已授权窗口的近期画面。仅有桌面控制授权不会将整屏发送给语音模型。

Skydive 将实时桌面控制拆分为三个归属插件实例的平面（零全局单例）：控制面（`SkydiveCapabilityService`）在热路径之外预武装 `PreparedControlCapability`（常驻工作进程预热、已确认的 CoDrive `WM_INPUT` 租约、`windowId`/`pid`/`exePath` 目标身份、感知/安全代次与 4 秒 UIA 覆盖有效期）；输入数据面（`FastInputDispatcher`）通过统一 `ActionEnvelope` 承接全部 Skydive 动作来源（`voice-reflex`、`omni`、`model-tool`、`stream` 与连续游玩），设 100 毫秒硬截止时间、仅做内存同步校验（键盘动作附带受限 `ES_PASSWORD` 焦点探针）、立即返回 `input_ack` 且绝不自动重试——严禁 `R2` 高风险动作进入快速通道（`R2` 始终在事务路径要求显式用户确认），同时保持普通非 Skydive 对话纯事务执行；异步验证面（`SkydiveInputVerificationService`）按同一 `requestId` 异步回报 `verified` 或 `unknown`，画面变化时立即作废旧能力，并严格区分五层事实（系统输入已送达 ≠ 物理光标已回读 ≠ 屏幕像素已变化 ≠ 目标应用已响应 ≠ 任务目标已完成）。

Skydive 只通过实时语音发起控屏任务。主机把定稿语音和内部续轮标记为 `source.skydive`。在开启桌面控制且会话模型支持看图时，主机可在语音交接消息中直接附带一张最新授权的主屏 JPEG 并写入坐标几何，让模型首轮即可按图操作而无需先多走一轮观察。支持看图时，本地 OCR 最多同步等待 40 毫秒，其余转入后台补齐；Skydive 在截图完成后即于后台预跑 UIA 安全扫描，保持原有密码框/R2 拦截规则与 4 秒缓存有效期不变。已授权多个控制目标时，免模型快捷操作与开口预热按当前前台窗口（或已授权主屏范围）择一命中，不再全盘失效。普通聊天不受影响。

使用 DeepSeek Flash 官方路由时，已核验的实时语音指令可在普通动作前选择 `action="stream"`。控屏工具先获取已授权的画面，再用同一模型单独发起关闭思考的规划请求。该功能从 [Freefall](https://github.com/walidboulanouar/freefall/tree/8fc22dd0255aebf05d1aa777dd2920ebdcdd472a) 移植到 TypeScript，保留 [MIT 许可](FREEFALL-LICENSE.txt)。模型生成时，完整指令逐行入队，每步重新通过工具策略和权限检查。界面变化时丢弃旧画面的后续动作。每次调用最多发起三次规划、执行六个动作，异常断流时丢弃残行。会话日志记录规划请求、图片引用和子操作结果。`firstLineMs` 与 `firstInputAckMs` 都从第一次规划开始计时，分别计到首条动作指令和首次后端输入确认，不包含初次采屏。`textAfterFirstInputAck` 出现时表示首次收到后端输入确认后，同一次规划流是否又收到非空白文本。该指标不能证明应用已经响应。

Windows 上，规划流等待首条完整指令最多 10 秒，后续有效文本间隔最多 4 秒。一次调用内多次规划共用 5 秒等待动作预算。重新采集的画面字节相同时，可以复用同一授权目标的图片引用。回执分开记录尝试步骤数 `attemptedCount`、后端确认的输入数 `acknowledgedInputs` 和已核验步骤数 `completedCount`。缺少结果、窗口切换或指令中断会停止后续输入与自动续跑。Windows UI 自动化在本地检查最多 300 个控件，给模型展示最多 90 个。缺树或明确采集失败时拦截需要检查的动作。部分树保留密码框和需确认的控件，不计作整窗扫描通过。

Windows 上的 Skydive 共用系统鼠标。每次前台鼠标操作后，工作进程都会读取实际物理坐标，批量操作也逐步读取。只有横纵坐标与预期终点的偏差都在一个像素内，且已开启协同操作和目标高亮时，桌面端才会收到确认落点。只有点击会触发波纹。实测坐标不会写入模型回执。读取失败不会重试操作，落点得到确认也不能证明应用已响应。

Skydive 在模型规划时可以提前启动 Windows 工作进程，预热不采屏、不发送键鼠输入。对已授权的指定窗口，缺少局部采样时可通过原窗口与进程标识获取小幅灰度图复核，禁止回退到整屏。首次复核未见变化时，可在原有稳定等待时间内再观察一次，不重复输入。输入送达、画面变化和任务成功分别判断。

根逻辑模型在官方 `runtime-context` 用户消息的 `<current_plugin_state>` 中读取当前 `avenlo-observation` JSON 条目，其中固定携带认知边界说明（`epistemicNote`），提醒可见界面本身不自动证明用户情绪、卡住或程序正确。`avenlo_observe_windows` 与 `avenlo_observe_screen` 声明 `planAccess: 'read'`，而 `avenlo_observe_act` 不声明 `planAccess`，在计划模式（Plan Mode）下保持阻断。

连续画面优先使用已授权的具体窗口。窗口取帧回退到常规截图时使用标准长边上限 1568 像素，显式高清和局部放大仍可按需使用。只有同一会话、同一目标的新截图与上一张逐字节相同时，才能复用同一提供方的成功 OCR 结果及相同画质下的动作截图附件。每次仍重新检查权限、窗口和坐标。

#### Token 影响

单会话 `avenlo-observation` 的完整 `pluginState` 封装按 Unicode 码点安全截断至不超过 `maxStateBytes`（默认及上限均为 8192 UTF-8 字节）。PNG 截图通过 `ctx.attachments` 落盘并仅在状态域保留 `screenshotAttachmentId`，避免将原始图像字节塞入状态平面。

#### KV Cache 影响

观察快照更新不会改写 `system/message` 系统头。官方 `plugin-state:current` 在每步及同一步 overflow 重试时重新投影 `<current_plugin_state>`，对话历史压缩可以覆盖旧快照，而下一次模型请求仍能看到当前的 `avenlo-observation` 状态。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **Platform and opt-in input control boundaries** — 内置输入控制（键鼠与 UIA `invoke_element`）在 `win32` 平台且全局开启 `enableControl` 与二级授权时可用；非 Windows 宿主在未挂载外部 `avenloObservationBackend` 驱动时保持只读。
- **In-memory session grants** — 会话级授权仅保存在当前运行中根 Session 的宿主内存内，执行 `avenlo_observe_clear`、前端一键停止撤权、销毁 Agent 或重启宿主后均会清空（`control` 授权在轮次中止时也会自动收回）。
- **Point-in-time snapshots** — 单次观察快照仅反映 `observedAt` 时刻的可见窗口或屏幕截图；桌面后续变化需重新调用 `avenlo_observe_windows` 或 `avenlo_observe_screen` 刷新。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
