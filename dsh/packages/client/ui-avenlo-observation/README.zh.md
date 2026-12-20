---
description: "Avenlo 会话头部电脑观察胶囊、统一观察与环境感知设置页及自主实践边界胶囊。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-observation

[English](README.md) | 中文

## 概述

Skydive 为每次开启分配独立的控屏会话，继承可用的当前模型选择和工作目录。普通对话、已有授权和草稿不会复制。控屏记录不出现在普通会话列表和搜索中，仍遵循 DSH 会话和附件留存规则。需要授权时应用单独显示确认弹窗。退出会撤销该任务的权限并等待语音和任务停止，双击 Esc 保留紧急撤权。

浮条显示「语音控屏」和当前状态。深蓝色圆角指针停靠在蓝云中心，青色色带从内部缓慢流过。亮度和云边起伏随通话音量变化。静音或启用系统的减少动态效果选项时，蓝云保持静止。网页版可拖动蓝云，双击回到顶部。只有桌面版能在其他应用上方标记已核实的 Windows 鼠标落点。

网页和桌面浮条显示当前控屏会话的语音转写与助手正文。首段立即显示，后续片段按 40 毫秒合并更新，最终正文直接替换预览。生成过程中识别到允许的工具名称时显示准备提示，收到工具请求后提示正在等待结果。两者均不表示已输入键鼠，待确认时优先显示审批状态。浮条不回放历史，也不展示推理内容、工具参数或原始回执。

`@deepseek-ai/dsh-client-ui-avenlo-observation` 在 `conversation.session.header.utilities` 挂载 `ObservationCapsule` 与 `PracticeCapsule`，并在 `settings.section`（`id: 'avenlo-observation'`，order `48`）注册 `ObservationSettingsPage`。`ObservationCapsule` 仅托管当前会话的高危操作（R2）实时确认弹窗，不在会话头部工具栏渲染状态胶囊；`ObservationSettingsPage` 管理全局二级控制、L0 环境感知与全局一键撤权；`PracticeCapsule` 管理根会话的自主实践分工边界。

## 目录

- [实时状态流与一键撤权](#live-stream-and-instant-revocation)
- [观察与环境感知设置页](#observation-settings-page)
- [自主实践边界胶囊](#practice-boundary-capsule)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="live-stream-and-instant-revocation"></a>
## 实时状态流与一键撤权

插件经 `mountObservationUi`（`src/client/mount.ts`）挂载 `@deepseek-ai/dsh-avenlo-observation/remote` 并通过 `ctx.inject(['remote.avenloObservation'])` 访问 `remote.avenloObservation`。`ObservationCapsule` 订阅当前会话的高危操作实时确认流（`watchR2Prompt` / `getR2Preview`），仅在触发 R2 确认时以弹窗门户展示目标截图与确认操作，不在对话头部渲染红/黄色状态胶囊。桌面观察与控制授权的查看和撤权由控屏悬浮条与 `ObservationSettingsPage` 统一承担。

<a id="observation-settings-page"></a>
## 观察与环境感知设置页

`ObservationSettingsPage`（`src/client/ObservationSettingsPage.tsx`）挂载于 `settings.section`（`OBSERVATION_SETTINGS_SECTION_ID = 'avenlo-observation'`，order `48`），消费 `getSettings`、`watchSettings`、`setControlEnabled`、`setAmbientEnabled` 与 `revokeAllGlobal`（并在 `connection/reset` 时自动刷新）。拥有者可热开关全局二级键鼠控制（`avenlo_observe_act`）、开关 L0 零 Token 前台节奏感知并查看当前脱敏场景标签（`coding`、`terminal`、`browser`、`video`、`docs`、`chat`、`meeting`、`game`、`idle`、`blind`、`dnd`、`other`）、查看活跃观察/控制会话计数，以及一键全局撤销全部会话授权。

Skydive 只接收实时通话指令。字幕只供阅读，浮条没有文字输入、发送、排队或录音提交入口。未配置百炼实时通话时会显示重连提示。普通聊天中的文字输入和听写保持独立。

从侧栏或通过 `Ctrl/Cmd+Shift+Space` 开启通话，并允许共享已授权的窗口。麦克风按钮切换静音，离线时可重新连接。方形停止按钮撤销当前任务权限并静音，保留通话。点麦克风后可继续。点 × 挂断并退出，双击 `Esc` 触发急停。切换聊天时停止原控屏会话。未确认的退出仍可重试。

<a id="practice-boundary-capsule"></a>
## 自主实践边界胶囊

`mountPracticeUi`（`src/client/mount.ts`）挂载 `@deepseek-ai/dsh-avenlo-practice/remote` 并在 `conversation.session.header.utilities` 注册 `PracticeCapsule`（`src/client/PracticeCapsule.tsx`）。胶囊以有界重连退避订阅根会话的实时 `PracticeUiStatus` 流，支持通过组合的 `conversation.session.header.directoryFlow` 目录选择器或手工输入工作区相对 `protectedGlobs` 与 `allowGlobs`（附 `practice-path-preview.ts` 本地路径预览）、检视协作槽位（`inspectSlots` / `listProtectedSlots`）、放行单条路径（`grantAllowPath`）、查看或撤销当前回合移交租约（`revokeTurnLease`），以及发起确认解除（`clear` / `clearDirect`）。切换会话时自动取消上一会话订阅与在途请求。

-----

<a id="model-experience"></a>
## 模型体验

### 隐私撤权效果

#### 模型看到什么

本前端包自身不新增任何工具 schema 或系统提示词段落；当用户通过控屏浮条或 `ObservationSettingsPage` 收回权限后，`revoke` / `revokeAllGlobal` 会立即清空所属会话的 `avenlo-observation` 状态域，使下一步模型请求的 `<current_plugin_state>` 不再携带桌面观察快照。

#### Token 影响

零额外 Token 开销；撤权清理后还会从后续 `runtime-context` 消息中移除最多 8192 UTF-8 字节的 `avenlo-observation` 投影内容。

#### KV Cache 影响

撤权仅通过官方 `pluginState` 清理后续步的 `runtime-context` 尾部，绝不改写 `system/message` 系统提示前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **会话级 R2 弹窗宿主**——`ObservationCapsule` 仅在 `conversation.session.header.utilities` 作为无可见 DOM 的 R2 高危确认弹窗门户宿主，不在对话头部展示状态胶囊。
- **粗粒度一键撤权**——收回权限会一次性清空本会话（或在 `ObservationSettingsPage` 全局清空所有会话）的全部观察与控制目标授权，不提供按单个窗口逐项保留或局部降级的细粒度面板。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
