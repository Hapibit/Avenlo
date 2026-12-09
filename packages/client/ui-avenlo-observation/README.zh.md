---
description: "Avenlo 会话头部电脑观察胶囊、统一观察与环境感知设置页及自主实践边界胶囊。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-observation

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-client-ui-avenlo-observation` 在 `conversation.session.header.utilities` 挂载 `ObservationCapsule` 与 `PracticeCapsule`，并在 `settings.section`（`id: 'avenlo-observation'`，order `48`）注册 `ObservationSettingsPage`。当前会话存在活跃 `observe` 或 `control` 授权时，`ObservationCapsule` 展示分级警示并支持一键收回；`ObservationSettingsPage` 管理全局二级控制、L0 环境感知与全局一键撤权；`PracticeCapsule` 管理根会话的自主实践分工边界。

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

插件经 `mountObservationUi`（`src/client/mount.ts`）挂载 `@deepseek-ai/dsh-avenlo-observation/remote` 并通过 `ctx.inject(['remote.avenloObservation'])` 访问 `remote.avenloObservation`。`ObservationCapsule` 订阅 `watch(sessionId)` 实时流，区分只读观察（`正在观察：<目标>`）与高危输入控制（`已开启控制授权：<目标>`）两级视觉警示；无活跃授权时自动隐藏。点击「停止」按钮立即调用 `revoke(sessionId)`，清空会话级授权、中断未决确认弹窗并清除该会话的 `avenlo-observation` `pluginState` 状态域。

<a id="observation-settings-page"></a>
## 观察与环境感知设置页

`ObservationSettingsPage`（`src/client/ObservationSettingsPage.tsx`）挂载于 `settings.section`（`OBSERVATION_SETTINGS_SECTION_ID = 'avenlo-observation'`，order `48`），消费 `getSettings`、`watchSettings`、`setControlEnabled`、`setAmbientEnabled` 与 `revokeAllGlobal`（并在 `connection/reset` 时自动刷新）。拥有者可热开关全局二级键鼠控制（`avenlo_observe_act`）、开关 L0 零 Token 前台节奏感知并查看当前脱敏场景标签（`coding`、`terminal`、`browser`、`video`、`docs`、`chat`、`meeting`、`game`、`idle`、`blind`、`dnd`、`other`）、查看活跃观察/控制会话计数，以及一键全局撤销全部会话授权。

<a id="practice-boundary-capsule"></a>
## 自主实践边界胶囊

`mountPracticeUi`（`src/client/mount.ts`）挂载 `@deepseek-ai/dsh-avenlo-practice/remote` 并在 `conversation.session.header.utilities` 注册 `PracticeCapsule`（`src/client/PracticeCapsule.tsx`）。胶囊以有界重连退避订阅根会话的实时 `PracticeUiStatus` 流，支持通过组合的 `conversation.session.header.directoryFlow` 目录选择器或手工输入工作区相对 `protectedGlobs` 与 `allowGlobs`（附 `practice-path-preview.ts` 本地路径预览）、检视协作槽位（`inspectSlots` / `listProtectedSlots`）、放行单条路径（`grantAllowPath`）、查看或撤销当前回合移交租约（`revokeTurnLease`），以及发起确认解除（`clear` / `clearDirect`）。切换会话时自动取消上一会话订阅与在途请求。

-----

<a id="model-experience"></a>
## 模型体验

### 隐私撤权效果

#### 模型看到什么

本前端包自身不新增任何工具 schema 或系统提示词段落；当用户点击「停止」撤权后，`revoke` 会立即清空所属会话的 `avenlo-observation` 状态域，使下一步模型请求的 `<current_plugin_state>` 不再携带桌面观察快照。

#### Token 影响

零额外 Token 开销；撤权清理后还会从后续 `runtime-context` 消息中移除最多 8192 UTF-8 字节的 `avenlo-observation` 投影内容。

#### KV Cache 影响

撤权仅通过官方 `pluginState` 清理后续步的 `runtime-context` 尾部，绝不改写 `system/message` 系统提示前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **仅在会话头部展示**——安全提示胶囊展示在当前会话头部工具栏内，不包含主窗口最小化后的操作系统级全局悬浮指示条。
- **会话级一键整体撤权**——点击「停止」会一次性清空本会话的全部观察与控制目标授权，不提供按单个窗口逐项保留或局部降级的细粒度面板。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
