---
description: "Avenlo 沙箱化交互式讲解微件工具卡片，具备严格离线 CSP、主题桥接与原会话草稿追问回传。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-explain

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-client-ui-avenlo-explain` 将交互卡片 `ExplainWidgetCard` 提升挂载至 `'conversation.chat.node'`（经 `registerExplainConversationNode` 注册键名 `'avenlo-explain'`），并在 `'tool.call.toolview'`（键名 `'avenlo_explain_widget'`）注册紧凑单行工具回执 `ExplainToolRow`。已结算卡片直接从持久化的 `tool/result` `meta` 确定性渲染在无同源权限的 `<iframe sandbox="allow-scripts">` 中，由有界 LRU 保活池（`frame-pool.ts`）管理，内置严格离线内联 CSP、宿主亮暗色主题 CSS 变量同步、有界 `ResizeObserver` 高度自适应、独立离线 HTML5 导出（`export-standalone.ts`）、蒸馏到图事件（`EXPLAIN_DISTILL_GRAPH_EVENT`）、一键展开源码与重置微件，以及受父窗口安全校验的原会话输入框追问草稿桥接。

## 目录

- [沙箱隔离与输入框桥接](#sandbox-isolation-and-composer-bridge)
- [源码复用](#source-reuse)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="sandbox-isolation-and-composer-bridge"></a>
## 沙箱隔离与输入框桥接

在卡片页脚可以直接反馈理解情况或追问。普通视图和全屏实验台都可从「更多」进入「沉淀到图」和「动手练一下」。

所有讲解微件固定使用 `sandbox="allow-scripts"`（严禁添加 `allow-same-origin`），并在文档头内嵌 `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'`。宿主 `--dsw-alias-*` 令牌与亮暗色外观切换实时映射为 `:root` 上的 `--avenlo-explain-*` 变量；`ResizeObserver` 回报高度限制在 `MIN_FRAME_HEIGHT_PX`（120 px）至 `MAX_FRAME_HEIGHT_PX`（960 px）之间，防止撑破对话流。

`frame-pool.ts`（`ExplainFrameLruPool` / `explainFramePool`）按单会话上限 `MAX_ACTIVE_FRAMES_PER_SESSION = 4` 与全局上限 `MAX_ACTIVE_FRAMES_GLOBAL = 10` 管理存活 `<iframe srcDoc>` 实例，结合 `EXPLAIN_VIEWPORT_ROOT_MARGIN = '400px 0px'` 预加载视口边界；处于视口内或全屏实验台钉选中的卡片永不逐出，离屏冷卡片则进入保高休眠态。`explain-card-runtime.ts` 持有共享的 `ExplainStateSnapshotStore`、追问与反馈速率门限、快捷拆解追问模式（`counterexample`、`trace`、`analogy`）、搭子教学风格双向同步（`EXPLAIN_TEACHING_STYLE_CHANGED_EVENT`）、探索反馈广播（`'avenlo/explain-reaction'`），以及供右侧图工作台消费的蒸馏到图事件（`EXPLAIN_DISTILL_GRAPH_EVENT` = `'avenlo-explain:distill-graph'` 与 `EXPLAIN_DISTILL_GRAPH_CLEAR_EVENT` = `'avenlo-explain:distill-graph-clear'`）。`export-standalone.ts` 提供纯离线单文件 HTML5 导出（`buildStandaloneExplainHtml`、`downloadStandaloneExplainHtml` 与过滤 Windows 保留设备名并回退 `avenlo-explainer.html` 的 `buildExplainExportFilename`，完整复用离线 CSP、主题令牌、数学运行时与可选初始状态快照）及源码剪贴板复制（`copyExplainWidgetSource`）。

沙箱内提供冻结的 `window.avenloExplain.fillPrompt(text)` 与 `window.avenloExplain.sendPrompt(text)`。父窗口严格校验 `event.source === iframe.contentWindow`、实例关联令牌、2000 字符上限及 300 ms 速率门限：其中 `fillPrompt` 通过当前 `sessionId` 的 `conversation` 输入服务调用 `setDraft`（若已有未发送草稿则在末尾空行追加，绝不覆盖用户输入）；`sendPrompt` 会在卡片内渲染轻量确认条，展示待发预览并提供**发送**（通过所属 `sessions.using` 派发，不可用时回退至输入框提交）、**填入草稿**和**取消**三个动作。宿主亮暗色或主题变量切换时，父窗口通过 `avenlo-explain-theme` `postMessage` 原位推送新变量而不卸载重建 iframe。卡片头部同时支持一键展开/收起 HTML 源码与重置微件。

-----

<a id="source-reuse"></a>
## 源码复用

沙箱化工具视图布局、宿主主题变量桥接与父窗口草稿门禁改编自 [`@nagi-ovo/dsh-visualize`](https://github.com/Nagi-ovo/dsh-visualize)（`0.1.9`，BSD-3-Clause），详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

-----

<a id="model-experience"></a>
## 模型体验

### 交互式追问草稿

#### 模型看到什么

客户端卡片仅读取持久化的 `tool/result` `meta` 进行本地渲染，不发起后台模型请求；通过 `window.avenloExplain` 回传的追问会进入所属会话输入框草稿，仅在用户确认并发送后作为普通用户消息送达模型。

#### Token 影响

零自动 Token 开销；仅当用户主动发送草稿中的追问时才产生常规用户输入文本开销。

#### KV Cache 影响

渲染微件、展开源码、重置微件或写入未发送草稿均不改动会话事件日志，完整保留既有 KV Cache 前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **需用户确认后发送**——为防止不可信微件脚本越权代发消息，`fillPrompt` 写入（或追加至）原会话草稿，`sendPrompt` 则先显示带内容预览的确认条，须由用户点击「发送」「填入草稿」或「取消」后才执行。
- **跨重载的暂态帧内状态**——宿主切换亮暗主题时通过 `postMessage` 原位刷新 iframe 样式，不重建 iframe DOM，滑块等交互状态得以保留；点击「重置微件」或重新打开页面时仍恢复初始状态。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
