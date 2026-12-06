---
description: "Avenlo 交互式讲解微件 Host 工具，将离线内联 HTML 片段校验封装至持久化 tool/result 元数据。"
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-explain

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-avenlo-explain` 为根会话提供满足 AV-12 要求的 `avenlo_explain_widget` 交互式讲解微件工具（适用于算法步进器、参数滑块演示、协议状态机与概念自测卡片）。经校验清洗的内联 HTML 片段直接写入会话日志 `tool/result` 的结构化 `meta` 中，不向用户工作区写入任何文件，确保会话重开时确定性回放。

## 目录

- [校验与持久性](#validation-and-durability)
- [来源复用](#source-reuse)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="validation-and-durability"></a>
## 校验与持久性

仅存活的根 Agent（`ctx.agents.roots()`）注册 `avenlo_explain_widget`，委托子任务不挂载该工具。工具声明 `planAccess: 'read'` 与 `isConcurrencySafe: () => true`，可在计划模式（Plan Mode）下安全生成讲解卡片而不改动工作区文件。

`prepareExplainWidgetMeta` 执行可配置的 UTF-8 体积上限校验（`maxWidgetBytes`，默认 128 KiB），剥离外层 `<!doctype>`、`<html>`、`<head>`、`<body>`、`<base>` 以及 `<meta http-equiv="content-security-policy" | "refresh">`，保留内联 `<style>` 与 `<script>`，并拒绝外部 `http(s)` 脚本、样式、媒体链接以及嵌套 `<iframe>`、`<object>`、`<embed>` 标签。

<a id="source-reuse"></a>
## 来源复用

`presentationMeta` 持久回放模式与沙箱卡片边界参考 [`@nagi-ovo/dsh-visualize`](https://github.com/Nagi-ovo/dsh-visualize)（`0.1.9`，BSD-3-Clause），详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。与 `dsh-visualize` 不同，`avenlo-explain` 强制执行零外部 CDN 的纯离线内联策略，且不在磁盘额外落盘卡片副本。

-----

<a id="model-experience"></a>
## 模型体验

### 内联讲解微件工具

#### 模型看到什么

根 Agent 获得接收 `title`、可选 `summary`、`html` 与可选 `preferredHeight` 的 `avenlo_explain_widget` 工具 schema。该工具可用时，系统提示引导模型用离线 HTML 交付交互讲解、演示和实验，CSS 与 JavaScript 可直接内嵌。调用成功后返回单行确认。

#### Token 影响

工具仅在根 Agent 上增加一项精简 schema，子任务 Agent 零开销。由于完整标记保存在 `presentationMeta` 中而 `output.render` 只返回短确认文本，数十 KB 的交互微件不会在后续步骤翻倍占用上下文 Token。

#### KV Cache 影响

本包不注册动态系统提示词段落，也不改写历史消息，跨步请求与压缩前后均保持请求前缀稳定。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **Strictly offline inline execution** — 外部 CDN 脚本、样式表与远程字体在工具校验与前端 CSP 双重拦截下均不可用；微件须在 128 KiB 上限内使用内联 HTML、CSS、SVG、Canvas 或 `data:` 资源。
- **Root-Session scope only** — 委托子任务不挂载 `avenlo_explain_widget`，须将结论交回所属根会话统一向用户展示。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
