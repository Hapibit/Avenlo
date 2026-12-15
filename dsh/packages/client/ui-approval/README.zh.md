---
description: "通过作用域交互路径响应 Host 权限请求的浏览器批准界面。"
kind: "package-reference"
---
# @deepseek-ai/dsh-client-ui-approval

[English](README.md) | 中文

## 概述

基于 Agent-scoped Remote Event waterfall 的浏览器审批界面。插件通过 `ctx.uiSession` 发布每个待处理请求、接管 Conversation composer、按需渲染关联的 Tool 详情，并将用户决定返回给等待中的 Host 请求。当浏览器必须为等待中的 Host 操作收集批准时，请使用它。

## 目录

- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

`ApprovalPanel` 提供三项决策按钮——**允许一次**（`'allowed-once'`）、**本会话同类始终允许**（`'allowed-session'`，会话级白名单）和**拒绝**（`'rejected'`）——以及可选的**拒绝并附带纠偏说明**输入框（`.feedbackInput`）。输入框非空时，拒绝按钮文案变为**拒绝并说明**，并提交 `{ outcome: 'rejected', feedback }`（在输入框内非 IME 组合态按下无修饰键的 Enter，或在详情区按下 Esc 时同样附带该说明）。聚焦审批详情区域后，Enter 触发允许一次（`'allowed-once'`），Esc 触发拒绝。插件挂载期间，这两个按键不能分配给可编辑快捷键。聚焦操作按钮后，Enter 保留该按钮的原生操作。输入控件与输入法候选保留各自的按键。键盘和指针操作共用同一待处理请求锁；已撤销或替换的请求不能再次作答，较早请求的失败也不会解锁替代请求。

<a id="model-experience"></a>
## 模型体验

无，因为本包只在浏览器中呈现审批请求，不注册任何面向模型的内容。

#### KV Cache 影响

无；审批请求和响应的呈现不会改变模型请求。

## 已知限制与暂缓事项

<a id="known-limitations-and-deferred-work"></a>

- **面板只提供单次与会话级决定**——它支持允许一次（`'allowed-once'`）、本会话同类始终允许（`'allowed-session'`）以及可附带纠偏说明的拒绝（`'rejected'` 或 `{ outcome: 'rejected', feedback }`）；跨会话的持久权限策略仍由 Host 侧审批包拥有。请求方提供的本地化展示文案跟随界面语言，不改写审计原因，也不翻译模型生成的文本。


<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
