---
description: "Avenlo 会话头部电脑观察隐私状态提示胶囊与一键停止撤权控件。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-observation

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-client-ui-avenlo-observation` 在 `conversation.session.header.utilities` 挂载实时电脑观察安全提示胶囊与一键「停止」撤权按钮。仅当当前会话存在活跃的 `observe` 或 `control` 授权时展示醒目状态，支持用户随时一键收回权限。

## 目录

- [实时状态流与一键撤权](#live-stream-and-instant-revocation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="live-stream-and-instant-revocation"></a>
## 实时状态流与一键撤权

插件在挂载 `@deepseek-ai/dsh-avenlo-observation/remote` 后通过 `ctx.inject(['remote.avenloObservation'])` 访问 `remote.avenloObservation`。`ObservationCapsule` 订阅 `watch(sessionId)` 实时流，区分只读观察（`正在观察：<目标>`）与高危输入控制（`已开启控制授权：<目标>`）两级视觉警示；无活跃授权时自动隐藏。点击「停止」按钮立即调用 `revoke(sessionId)`，清空会话级授权、中断未决确认弹窗并清除该会话的 `avenlo-observation` `pluginState` 状态域。

-----

同一顶栏插槽显示自主实践保护。拥有者可用 DSH 文件夹选择器选定目录，或输入工作区相对路径，再确认开启保护。胶囊显示当前根会话已生效的保护路径。请求解除时使用现有确认卡。切换会话时取消上一会话的状态订阅和确认请求。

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
