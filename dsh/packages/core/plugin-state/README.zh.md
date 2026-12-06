---
description: "由内核服务拥有各域当前状态，并通过必需的逻辑模型上下文投影。"
kind: "package-reference"
---

# @deepseek-ai/dsh-plugin-state

[English](README.md) | 中文

## 概述

本内核服务在 Session 日志之外拥有当前状态。它注入 `systemPrompt`，在顺序 220 注册一个必需、原样输出文本的 context provider。AgentLoop、agent 和 system-prompt 不依赖本包。装配本服务不会注册任何产品域。

## 目录

- [域句柄](#domain-handles)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="domain-handles"></a>
## 域句柄

`ctx.pluginState.register(domain, options?)` 将域及作用域绑定到调用方 Cordis fiber，并返回冻结的 `DomainHandle`，仅提供 `write(value)`、`read()` 和 `clear()`。名字只是标识，不是权限依据：匿名 `ctx.inject` 回调同样可用。另一 fiber 不能注册同域同作用域。所有者重复注册返回同一句柄；注册后的字节上限和 `inheritToSubagents` 设置不能改变。

默认作用域为全局。会话作用域为 `{ kind: 'session', id: SessionId }`；默认（`inheritToSubagents: false`）只有该 Session 本身收到当前值，父会话的后续更新不会动态注入派生或分叉的子代理。显式设置 `inheritToSubagents: true`（仅对会话作用域有效）后，该会话域（例如根会话策略域）会沿运行时所有权或 `origin: 'subagent'` 血缘向下投影给子代理，但在非 subagent 根（含用户分叉出的根 Session）处停止上溯。每次写入先校验并分离无损 JSON，再按整个序列化域条目的 UTF-8 字节数检查上限，最后替换旧值。`maxBytes` 默认为 16,384，只允许降低此上限。被拒绝的写入保留旧值。返回值经过深冻结。`clear()` 撤销当前值但保留所有权。fiber 卸载会移除其域；服务卸载会使已保留句柄失效并移除 provider。

公开 API 没有按域名读取或读取全平面的操作。唯一 symbol 方法只向本包的 context provider 提供完整视图。已安装的 Host 代码仍被信任：此 API 不提供针对故意使用同进程反射或读取已记录会话消息的沙箱隔离。

<a id="model-experience"></a>
## 模型体验

### 当前状态

#### 模型看到的内容

带逻辑 Agent 的组装会收到标准 `runtime-context` 用户消息，其中包含 `<current_plugin_state>`、以 JSON 表示的完整适用域条目，以及 `</current_plugin_state>`。文本中的花括号保持原样。不带 Agent 的诊断组装和 `renderPrompt()` 不包含平面文本。空域不输出文本。状态注入不注册或执行工具。

#### Token 影响

每份被接纳的当前状态快照按完整文本占用 token。超限域值在写入时被拒绝，不会在组装时截断。官方刷新路径在每次请求尝试时重读本服务，包括 overflow 重试。压缩可以遮蔽旧快照；下一次对话请求会重新投影服务当前值。

#### KV Cache 影响

状态更新沿用官方 runtime-context 消息投影，不重写系统提示头，也不修改 Loop 的请求接纳流程。正常压缩可以替换历史前缀。本服务不增加模型调用。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 状态只覆盖一次 Host 生命周期；重启恢复和产品提供方不属于本内核切片。
- 单域上限不为完整平面预留 token；全平面 token 预算是后续独立工作。
- 压缩仍按官方 summarizer 策略处理会话历史。历史投影不是当前状态真源，也不会用于恢复本服务。

固定教学规则由独立入口 `@deepseek-ai/dsh-system-prompt/teaching-policy` 拥有，不进入本服务。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护工作上下文 — 点击展开</summary>

无。

</details>
