---
description: "Avenlo 交互式讲解微件与按需只读 PTC 根会话 Host 工具。"
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-explain

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-avenlo-explain` 为根会话提供两项 Host 工具（`avenlo_explain_widget` 离线交互式讲解微件与挂载 `ctx.ptcRuntime` 时按需提供的只读脚本聚合工具 `avenlo_readonly_ptc`），并导出 `./tool-deferral` 动态工具延迟加载服务（`AvenloToolDeferralService` 与 `avenlo_tools_search`），按需激活非核心 Avenlo 工具 schema。经校验清洗的内联 HTML 片段直接写入会话日志 `tool/result` 的结构化 `meta` 中，不向工作区写文件，确保跨重启确定性回放。

## 目录

- [校验与持久性](#validation-and-durability)
- [来源复用](#source-reuse)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="validation-and-durability"></a>
## 校验与持久性

仅存活的非子代理根 Agent（`ctx.agents.roots()` 且 `session.header.origin !== 'subagent'`）注册 `avenlo_explain_widget`，并在 `peekPtcRuntime(ctx)?.supportsStrictReadOnlyProcess === true` 时注册 `avenlo_readonly_ptc`；委托子任务不挂载这两项工具。两项工具均声明 `planAccess: 'read'`，可在计划模式（Plan Mode）下安全生成讲解卡片或执行只读聚合脚本而不改动工作区文件；其中 `avenlo_explain_widget` 声明 `isConcurrencySafe: () => true`，而 `avenlo_readonly_ptc` 声明 `isConcurrencySafe: () => false` 以串行化顶层脚本运行。

`prepareExplainWidgetMeta` 执行可配置的 UTF-8 体积上限校验（`maxWidgetBytes`，默认 128 KiB），剥离外层 `<!doctype>`、`<html>`、`<head>`、`<body>`、`<base>` 以及 `<meta http-equiv="content-security-policy" | "refresh">`，保留内联 `<style>` 与 `<script>`，并拒绝外部 `http(s)` 脚本、样式、媒体链接以及嵌套 `<iframe>`、`<object>`、`<embed>` 标签。

`registerReadonlyPtcTool`（`src/readonly-ptc.ts`）在严格只读进程沙箱（`strictReadOnly: true`、`sandboxPolicy.mode = 'read-only'`，要求 `runtime.supportsStrictReadOnlyProcess === true`）中执行 JavaScript 异步代码（`code`，UTF-8 上限 `MAX_READONLY_PTC_CODE_BYTES` = 32 KiB，可选 `purpose`）。`collectReadonlyTools` 仅将当前根 Agent 可见的静态 `planAccess === 'read'` 工具绑定至全局 `tools` 命名空间，并显式排除所有 `mcp__*` 外部 MCP 工具与 `READONLY_PTC_EXCLUDED_TOOLS`（`avenlo_readonly_ptc`、`run_code`、`workflow`、`web_fetch`、`web_search`、`avenlo_observe_act`、`avenlo_browser_act`、`avenlo_observe_ptc`、`avenlo_observe_save_skill`、`avenlo_observe_replay_skill`、`avenlo_observe_l1`、`avenlo_explain_widget`、`avenlo_tools_search`、`avenlo_voice_hangup`）。所有嵌套 `tools.<name>(args)` 调用均经 `agent.ctx.tools.execute` 通过完整守卫链与沙箱校验，脚本内最大并发度限制为 `MAX_READONLY_PTC_CONCURRENCY`（4），并受 `MAX_READONLY_PTC_TOOL_CALLS`（40 次）、`READONLY_PTC_TIMEOUT_MS`（60 秒）及 `MAX_READONLY_PTC_OUTPUT_BYTES`（经 `truncateUtf8Bytes` 截断在 16 KiB UTF-8 内）约束。

`AvenloToolDeferralService`（`./tool-deferral`、`src/tool-deferral.ts`）在根 Agent 上通过双语 BM25 检索工具 `avenlo_tools_search` 管理按需加载的 Avenlo 工具目录（默认 `strictEagerAllowlist: true` 下仅 `DEFAULT_EAGER_AVENLO_TOOLS` 中的 `avenlo_tools_search`、`avenlo_memory_search`、`avenlo_memory_remember`、`avenlo_memory_correct` 与仅在实时语音通话期间注册的 `avenlo_voice_hangup` 在首轮常驻，其余工具按检索或自然语言预热动态注册至 `agent.ctx.tools`，除非显式配置 `eagerTools` 或关闭 `strictEagerAllowlist`，使 DeepSeek 原生与 `llm-pi-ai` 适配器均可接收提升后的 schema 而不受 `deferLoading` 剥离影响）。挂载 `ctx.avenloToolDeferral` 时，`avenlo_explain_widget` 与 `avenlo_readonly_ptc` 自动以延迟模式注册。

<a id="source-reuse"></a>
## 来源复用

`presentationMeta` 持久回放模式与沙箱卡片边界参考 [`@nagi-ovo/dsh-visualize`](https://github.com/Nagi-ovo/dsh-visualize)（`0.1.9`，BSD-3-Clause），详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。与 `dsh-visualize` 不同，`avenlo-explain` 强制执行零外部 CDN 的纯离线内联策略，且不在磁盘额外落盘卡片副本。

-----

<a id="model-experience"></a>
## 模型体验

### 内联讲解微件工具

#### 模型看到什么

根 Agent 获得接收 `title`、可选 `summary`、`html` 与可选 `preferredHeight` 的 `avenlo_explain_widget` 工具 schema，以及在挂载 `ctx.ptcRuntime` 时接收 `code` 与可选 `purpose` 的 `avenlo_readonly_ptc` schema。完整的交互微件约束（纯离线内联 HTML、`--avenlo-explain-*` 主题变量、禁 `100vh` 滚动陷阱、禁强塞测验与重复底栏按钮、`window.avenloExplain` / `window.avenloMath`）直接收敛在 `avenlo_explain_widget` 工具描述中，不再动态改写 `systemPrompt` 段落。微件调用成功后返回单行确认，只读 PTC 返回按 UTF-8 截断的文本输出。

#### Token 影响

挂载 `AvenloToolDeferralService` 时，根 Agent 首轮仅承担精简的 `avenlo_tools_search` schema（将 40 工具目录的首轮 schema 字节压缩约 79%）并按需激活 `avenlo_explain_widget` 或 `avenlo_readonly_ptc`，子任务 Agent 零开销。由于完整微件标记保存在 `presentationMeta` 中而 `output.render` 只返回短确认文本，数十 KB 的交互微件不会在后续步骤翻倍占用上下文 Token；`avenlo_readonly_ptc` 的返回文本亦严格截断在 16 KiB UTF-8 内。

#### KV Cache 影响

由于完整微件规则随 `avenlo_explain_widget` 工具 schema 交付且不再挂载 `system-prompt/assemble` 钩子，会话中途经 `avenlo_tools_search` 激活微件时 `systemPrompt` 段落保持字节级不变，跨步与压缩前后均不击穿首轮 KV-Cache 前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **Strictly offline inline execution** — 外部 CDN 脚本、样式表与远程字体在工具校验与前端 CSP 双重拦截下均不可用；微件须在 128 KiB 上限内使用内联 HTML、CSS、SVG、Canvas 或 `data:` 资源。
- **Root-Session scope and strict read-only PTC runtime requirement** — 委托子任务既不挂载 `avenlo_explain_widget` 也不挂载 `avenlo_readonly_ptc`，须将结论交回所属根会话统一展示；`avenlo_readonly_ptc` 另要求宿主挂载支持 `supportsStrictReadOnlyProcess === true` 的 `ctx.ptcRuntime`。
- **No `avenlo_readonly_ptc` on partial OS sandboxes (including Windows)** — Windows ACL 后端（`windows-acl`）仅报告 `enforcement: 'partial'`，较旧的 Linux Landlock ABI 也可能报告 `'partial'`；除非宿主提供完整只读进程沙箱（如 macOS Seatbelt 或 Linux `bwrap`），否则 `avenlo_readonly_ptc` 会被有意跳过挂载，并通过 `ctx.logger.info` 输出一次性诊断日志。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
