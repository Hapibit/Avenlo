---
description: "供各 Avenlo 包共享的零依赖 SQLite 表结构、墓碑哈希原语、服务端口接口与运行时守卫。"
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-contracts

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-avenlo-contracts` 是供 Avenlo 宿主包（`memory`、`companion`、`pet` 与 `qq`）共享的零依赖叶子契约包。它作为唯一真相源统一维护共享 SQLite DDL（`am_budget`、`am_state`、`am_credit` 与 `memory_tombstones`）、辅助模型每日预算窗口常量、零明文墓碑规范化与 SHA-256/shingle 哈希（同时兼容半角 `:` 与全角 `：` 说话人前缀并保留 URL）、最小服务端口接口（`AvenloCoreDbPort`、`SharedLocalEmbeddingPort`、`AuxiliaryBudgetWindowState`）以及运行时安全守卫（`isPlainRecord`、`sliceUtf16Safe`、`hasBlockedWindowsDevicePrefix`）。

## 目录

- [导出清单](#exports)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="exports"></a>
## 导出清单

- `src/schema.ts`：`AM_BUDGET_TABLE_SQL`、`AM_BUDGET_SCHEMA_SQL`、`MEMORY_TOMBSTONES_TABLE_SQL`、`SHARED_AUX_BUDGET_WINDOW_PREFIX`、`SHARED_AUX_CALLS_WINDOW_PREFIX`、`SHARED_AUX_COMPANION_WINDOW_PREFIX`、`SHARED_AUX_DEFAULT_TOKEN_GRANT`、`utcDay`
- `src/tombstone.ts`：`SPEAKER_PREFIX_RE`、`stripLeadingSpeakerPrefixes`、`canonicalFactText`、`normalizeForTombstoneHash`、`computeTombstoneContentHash`、`shingleDigestHex`、`extractTombstoneShingleDigests`
- `src/ports.ts`：`AvenloCoreDomain`、`AvenloCoreDomainEvent`、`AvenloCoreDomainListener`、`AvenloCoreDbReadOnlyPort`、`AvenloCoreDbPort`、`SharedLocalEmbeddingResult`、`SharedLocalEmbeddingPort`、`AuxiliaryBudgetWindowState`、`isAvenloCoreDbReadOnlyPort`、`isAvenloCoreDbPort`
- `src/guards.ts`：`isPlainRecord`、`sliceUtf16Safe`、`hasBlockedWindowsDevicePrefix`

<a id="model-experience"></a>
## 模型体验

无。本包仅导出无状态契约与纯辅助函数，不向模型请求注入任何内容。

#### KV Cache 影响

无影响；本包既不组装也不发送任何模型请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 本包仅包含无状态契约与纯 Node 内置辅助函数；不打开 SQLite 连接、不注册 Cordis 服务，也不负责既有数据库文件的迁移。
- 说话人前缀剥离使用有界正则匹配最多 32 个字符的单行前导标签并保留 `http://` 与 `https://` URL；以短标签加冒号开头的任意文本也会被视为说话人前缀。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
