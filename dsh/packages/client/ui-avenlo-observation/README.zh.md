---
description: "Avenlo Skydive 语音控屏启动器/浮条、统一观察设置页与 12 张观察工具卡片。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-observation

[English](README.md) | 中文

## 概述

在 DSH 中以克制的界面管理桌面观察与 Skydive 实时语音控屏。仅当当前对话存在活跃看屏/控屏授权、实时画面或进行中的操作时，对话头部会按需显现 `ObservationStatusCapsule` 并提供一键收回。通过侧栏底部的 `SkydiveLauncher` 打开 `SkydiveFloatingBar`，查看实时只读字幕、媒体状态徽章与语音状态（底层由隔离的控屏会话承载）；在 `ObservationSettingsPage` 开关全局电脑控制、L0 环境场景感知、定位/共驾设置、管理已保存桌面技能或一键全局撤权；并通过 12 张专用 `tool.call.toolview` 卡片查看桌面工具执行结果。

## 目录

- [实时状态流与一键撤权](#live-stream-and-instant-revocation)
- [观察与环境感知设置页](#observation-settings-page)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="live-stream-and-instant-revocation"></a>
## 实时状态流与一键撤权

插件经 `mountObservationUi`（`src/client/mount.ts`）挂载 `@deepseek-ai/dsh-avenlo-observation/remote` 并通过 `ctx.inject(['remote:avenloObservation'])` 访问 `remote.avenloObservation`。插件不在 `shell.overlay` 注册任何组件，而是将按需显现的 `ObservationStatusCapsule` 注册到 `conversation.session.header.utilities`（`id: 'avenlo-observation-status'`，`order: -12`），将 `SkydiveLauncher` 注册到 `sidebar.footer.action`，将 `ObservationSettingsPage` 注册到 `settings.section`，并通过 `registerAvenloToolViews` 将 12 张工具卡片（`OBSERVATION_TOOLVIEW_NAMES`，由 `ObservationToolView` 渲染）原子注册到 `tool.call.toolview`。当前会话无活跃 `observe`/`control` 授权、实时画面或控屏操作时，`ObservationStatusCapsule` 返回 `null`；否则展示状态并提供一键 `revoke(sessionId)`（不含任何 R2 确认弹窗）。桌面观察与控制授权状态通过 `watch` 订阅，并由 `ObservationStatusCapsule`、`SkydiveLauncher` / `SkydiveFloatingBar` 或 `ObservationSettingsPage`（`revokeAllGlobal`）统一撤销。

### Skydive 控屏浮条与独立控屏会话

Skydive 为每次开启分配独立的控屏会话，继承可用的当前模型选择和工作目录。普通对话、已有授权和草稿不会复制。控屏记录不出现在普通会话列表和搜索中，仍遵循 DSH 会话和附件留存规则。需要授权时应用单独显示确认弹窗。退出会撤销该任务的权限并等待语音和任务停止，双击 Esc 保留紧急撤权。

浮条显示「语音控屏」和当前状态。深蓝色圆角指针停靠在蓝云中心，青色色带从内部缓慢流过。亮度和云边起伏随通话音量变化。静音或启用系统的减少动态效果选项时，蓝云保持静止。网页版可拖动蓝云，双击回到顶部。只有桌面版能在其他应用上方标记已核实的 Windows 鼠标落点。

网页和桌面浮条显示当前控屏会话的语音转写与助手正文。首段立即显示，后续片段按 40 毫秒合并更新，最终正文直接替换预览。生成过程中识别到允许的工具名称时显示准备提示，收到工具请求后提示正在等待结果。两者均不表示已输入键鼠，待确认时优先显示审批状态。浮条不回放历史，也不展示推理内容、工具参数或原始回执。

<a id="observation-settings-page"></a>
## 观察与环境感知设置页

`ObservationSettingsPage`（`src/client/ObservationSettingsPage.tsx`）挂载于 `settings.section`（`OBSERVATION_SETTINGS_SECTION_ID = 'avenlo-observation'`，order `48`），消费 `getSettings`、`watchSettings`、`setControlEnabled`、`setAmbientEnabled`、`revokeAllGlobal`、可选的 `setFeatureSettings` 与桌面技能配方回调（`ObservationSkillsPanel`，`src/client/ObservationSkillsPanel.tsx`），并在 `connection/reset` 时自动刷新。拥有者可热开关全局桌面键鼠控制（`avenlo_observe_act`）、开关 L0 零 Token 前台节奏感知并查看当前脱敏场景标签（`coding`、`terminal`、`browser`、`video`、`docs`、`chat`、`meeting`、`game`、`idle`、`blind`、`dnd`、`other`）、配置 Vision Grounder / 共驾 / 聚光灯选项、查看活跃观察/控制会话计数、查看或删除已保存的桌面技能，以及一键全局撤销全部会话授权。

`ObservationToolView`（`src/client/observation-toolviews.tsx`）渲染 12 张专用 `tool.call.toolview` 卡片：`avenlo_observe_screen`、`avenlo_observe_zoom`、`avenlo_observe_act`、`avenlo_observe_ptc`、`avenlo_observe_windows`、`avenlo_observe_clear`、`avenlo_browser_act`、`avenlo_observe_list_skills`、`avenlo_observe_save_skill`、`avenlo_observe_replay_skill`、`avenlo_observe_l1` 与 `avenlo_voice_hangup`。卡片复用 `@deepseek-ai/dsh-client-ui-avenlo-kit/client` 的 `resolveAvenloToolStatus` 与 `stripOpaqueIds` 解析生命周期状态并剥离 UUID / SHA-256 内部标识，经 `loadImage` 按需加载缩略图，同时隐藏内部警告原文和 `<spoken>` 提示标记。

Skydive 只接收实时通话指令。字幕只供阅读，浮条没有文字输入、发送、排队或录音提交入口。未配置百炼实时通话时会显示重连提示。普通聊天中的文字输入和听写保持独立。

从侧栏或通过 `Ctrl/Cmd+Shift+Space` 开启通话，并允许共享已授权的窗口。麦克风按钮切换静音，离线时可重新连接。方形停止按钮撤销当前任务权限并静音，保留通话。点麦克风后可继续。点 × 挂断并退出，双击 `Esc` 触发急停。切换聊天时停止原控屏会话。未确认的退出仍可重试。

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

- **不注册覆盖层审批宿主**——`ui-avenlo-observation` 有意不在 `shell.overlay` 注册任何组件；`ObservationStatusCapsule`（`conversation.session.header.utilities`，`order: -12`）仅提供只读状态展示与一键撤权，不含任何 R2 确认弹窗。
- **粗粒度一键撤权**——收回权限会一次性清空本会话（或在 `ObservationSettingsPage` 全局清空所有会话）的全部观察与控制目标授权，不提供按单个窗口逐项保留或局部降级的细粒度面板。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
