---
description: "Avenlo 电脑界面观察插件，支持只读观察与键鼠控制分级确认、win32 真实截图采集及会话级插件状态投影。"
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-observation

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-avenlo-observation` 为根会话逻辑模型提供只读桌面观察工具（`avenlo_observe_windows`、`avenlo_observe_screen`）、显式撤权清理工具（`avenlo_observe_clear`）、在后端提供 `performAction` 时挂载的独立审批桌面输入工具（`avenlo_observe_act`），以及面向会话头部安全胶囊的 `avenloObservation` Remote 服务（`status`、`watch`、`revoke`）。每个运行中的根 Session 在 `ctx.pluginState` 中注册独立的 `avenlo-observation` 会话域（硬上限 8192 UTF-8 字节）；委托子任务不注册任何 `avenlo_observe_*` 工具。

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
- 第二级（`control`）覆盖 `click`、`type_text`、`press_key` 输入操作，必须弹出独立的风险确认提示，明确告知本次授权涉及键鼠输入控制。
- 拥有 `observe` 权限绝不自动授权 `control`。`performControlAction` 在发起确认前记录 `states.generation(sessionId)` 与 `consent.controlGeneration(sessionId)`，并在 `authorize` 返回后结合 `!signal.aborted` 再次校验，确保等待确认期间发生的撤权能够阻断输入执行。
- 当会话轮次被中止（`turn/end` 且 `reason.kind === 'aborted'`）时，自动收回该会话的高危 `control` 临时授权，同时保留只读 `observe` 授权。

每次成功的只读观察都会向所属会话的 `avenlo-observation` 状态域写入 `{ observedAt, target, windows?, activeWindow?, elementsSummary?, screenshotAttachmentId?, epistemicNote }`。调用 `avenlo_observe_clear`、点击前端「停止」触发 `ObservationUiRemote.revoke`、销毁 Agent 或卸载插件，都会清理投影状态并撤销全部授权。

<a id="backend-seam-and-windows-png-capture"></a>
## 后端接口与 Windows PNG 截图

宿主组合可通过提供 `ctx.avenloObservationBackend`（实现 `ObservationBackend`）接入自定义窗口读取、截图或键鼠驱动。未外部注册时，插件默认挂载 `createLocalObservationBackend`：

- 在 `win32` 上，`listWindows` 以无配置文件、非交互方式运行只读 PowerShell 查询可见 `MainWindowTitle` 列表（`windowListLimit` 默认 30，`commandTimeoutMs` 默认 5000 ms）；非 `win32` 环境在无外部提供方时返回 `[]`。
- 在 `win32` 上，只读后端按各屏幕的 DPI 和有符号桌面坐标采集。窗口截图使用 `PrintWindow`，并在 DWM 提供可见边界时裁去不可见边框。截图失败时仅返回匹配窗口的元数据和原因。PNG 宽高上限为 4096 px，采集子进程默认超时为 8000 ms，成功后可经 `ctx.attachments` 保存图像。
- `performAction` 仅在已挂载支持输入控制的后端时委托执行，否则抛出结构化的 `ACTION_DRIVER_UNAVAILABLE` 错误。

-----

<a id="model-experience"></a>
## 模型体验

### 观察投影与工具

#### 模型看到什么

根逻辑模型在官方 `runtime-context` 用户消息的 `<current_plugin_state>` 中读取当前 `avenlo-observation` JSON 条目，其中固定携带认知边界说明（`epistemicNote`），提醒可见界面本身不自动证明用户情绪、卡住或程序正确。`avenlo_observe_windows` 与 `avenlo_observe_screen` 声明 `planAccess: 'read'`，而 `avenlo_observe_act` 不声明 `planAccess`，在计划模式（Plan Mode）下保持阻断。

#### Token 影响

单会话 `avenlo-observation` 的完整 `pluginState` 封装按 Unicode 码点安全截断至不超过 `maxStateBytes`（默认及上限均为 8192 UTF-8 字节）。PNG 截图通过 `ctx.attachments` 落盘并仅在状态域保留 `screenshotAttachmentId`，避免将原始图像字节塞入状态平面。

#### KV Cache 影响

观察快照更新不会改写 `system/message` 系统头。官方 `plugin-state:current` 在每步及同一步 overflow 重试时重新投影 `<current_plugin_state>`，对话历史压缩可以覆盖旧快照，而下一次模型请求仍能看到当前的 `avenlo-observation` 状态。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **Read-only default driver for input actions** — 默认本地后端支持窗口枚举与 `win32` 真实 PNG 截图采集，在未挂载外部 `avenloObservationBackend` 驱动时不注入鼠标或键盘事件。
- **In-memory session grants** — 会话级授权仅保存在当前运行中根 Session 的宿主内存内，执行 `avenlo_observe_clear`、前端一键停止撤权、销毁 Agent 或重启宿主后均会清空（`control` 授权在轮次中止时也会自动收回）。
- **Point-in-time snapshots** — 单次观察快照仅反映 `observedAt` 时刻的可见窗口或屏幕截图；桌面后续变化需重新调用 `avenlo_observe_windows` 或 `avenlo_observe_screen` 刷新。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
