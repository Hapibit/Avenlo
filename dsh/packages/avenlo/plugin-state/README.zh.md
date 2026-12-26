---
description: "由独立 Avenlo 服务拥有各域当前状态，并通过可选逻辑模型运行时上下文投影。"
kind: "package-reference"
---

# @deepseek-ai/dsh-plugin-state

[English](README.md) | 中文

## 概述

本服务在 Session 日志之外拥有当前状态。它注入 `systemPrompt`，在 `PLUGIN_STATE_CURRENT_CONTEXT_ORDER = 225` 注册一个原样输出文本的运行时上下文 provider（`plugin-state:current`），不再无条件设置 `required: true`，使禁用可选 runtime context 的 preset 可以干净抑制该投影。在 `agentPreset !== 'chat'` 时会剥离 `avenlo-companion` 域，保留 `avenlo-graph` 及其他域。

## 目录

- [域句柄](#domain-handles)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="domain-handles"></a>
## 域句柄

`ctx.pluginState.register(domain, options?)` 将域及作用域绑定到调用方 Cordis fiber，并返回冻结的 `DomainHandle`，仅提供 `write(value)`、`read()` 和 `clear()`。名字只是标识，不是权限依据。另一 fiber 不能注册同域同作用域。所有者重复注册返回同一句柄；注册后的字节上限、`inheritToSubagents` 和 `rootsOnly` 设置不能改变。

默认作用域为全局。会话作用域为 `{ kind: 'session', id: SessionId }`；默认（`inheritToSubagents: false`）只有该 Session 本身收到当前值。显式设置 `inheritToSubagents: true`（仅对会话作用域有效）后，该会话域会沿 `origin: 'subagent'` 会话头血缘向下投影给子代理，并在非 subagent 根处停止上溯。设置 `rootsOnly: true`（仅对全局作用域有效）会将该全局域对子代理隐藏。

<a id="model-experience"></a>
## 模型体验

### 当前状态

#### 模型看到什么

带逻辑 Agent 的组装会收到标准 `runtime-context` 用户消息，其中包含 `<current_plugin_state>`、适用的域条目 JSON，以及 `</current_plugin_state>`。花括号保持原样。不带 Agent 的诊断组装和 `renderPrompt()` 不包含平面文本。空域不输出文本。

#### Token 影响

每个已注册域均受其单域 UTF-8 字节上限约束（默认 `16,384` 字节）。实际 token 消耗取决于模型分词器，仅随当前 Agent 作用域内非空活跃域增长。

#### KV Cache 影响

该 provider 写入动态 `runtime-context` 用户消息而非静态系统提示词前缀，因此域状态更新不会使已缓存的系统提示词前缀失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 状态只覆盖一次 Host 生命周期；重启恢复和产品提供方不属于本包。
- 单域上限（16,384 UTF-8 字节）不为完整平面预留 token。
- 压缩仍按官方 summarizer 策略处理会话历史。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
