---
description: "Avenlo 图文件 Host 插件：提供工作区/全局 .graph.json 读写、增量补丁与节点资料工具、同构复合布局引擎及根会话选区投影。"
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-graph

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-avenlo-graph` 提供 `.graph.json` 读取、整图写入、结构化增量补丁与节点资料读取工具（`avenlo_graph_read`、`avenlo_graph_write`、`avenlo_graph_patch`、`avenlo_graph_read_material`），导出零依赖 `./compound-layout` DAG 布局引擎与 `./memory-projection` 记忆拓扑投影模块，并为根会话维护 `avenlo-graph-selection` 选区投影与画布写盘通知。无工作区会话默认回退至 `$DSH_HOME/avenlo/graphs`。写入在跨进程锁内以 SHA-256 `expected_hash` 校验后原子替换；子代理共享主会话写盘通知且不另建选区域，`avenloGraph` 提供拥有者专属 Remote 读写而不维护独立图数据库。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

当 Agent 组合需要工作区 `.graph.json` 共编与实时选区感知时，与 `pluginState`、`agents` 和 `tools` 一并挂载本插件。共享的 [`@deepseek-ai/dsh-base`](../../bundle/base/README.zh.md) 组合包已默认包含 `avenlo-graph` 配置行。

### 何时选择

当模型与用户需要在会话工作目录内协作编辑结构化 `.graph.json` 文件、并要求并发冲突检测与实时选区上下文时，选择 `@deepseek-ai/dsh-avenlo-graph`。若只需将自包含的离线 HTML 讲解卡片写入 `tool/result` 元数据而无需落盘图文件，请改用 [`@deepseek-ai/dsh-avenlo-explain`](../explain/README.zh.md)。

### 最小配置

本插件不声明任何 Cordis 配置键；在 `cordis.yml` 中于 `pluginState` 之后挂载即可：

```yaml
- name: '@deepseek-ai/dsh-plugin-state'
- name: '@deepseek-ai/dsh-avenlo-graph'
```

每个存活的 Agent 都会注册 `avenlo_graph_read`（声明 `planAccess: 'read'`）、`avenlo_graph_read_material`（`planAccess: 'read'`、并发安全，只读读取单个节点的资料文本、工作区附件摘录与关联本地源码片段）、`avenlo_graph_write` 以及 `avenlo_graph_patch`（基于 `src/patch.ts`，单次执行 1–100 步 `add_node` / `update_node` / `remove_node` / `add_edge` / `update_edge` / `remove_edge` / `set_meta` 补丁，保留未改动节点、坐标、附件与扩展字段并在 `remove_node` 时清理悬空边）。工具优先解析会话的显式工作区目录，无工作区的纯学习会话自动回退至 `defaultGlobalGraphDirectory`（`$DSH_HOME/avenlo/graphs` 或 `~/.dsh/avenlo/graphs`，绝不回退到宿主部署的 `workingDirectory.defaultDirectory`）。工具通过 `realpath` 与 `lstat` 校验真实目录边界，限制单文件不超过 2 MiB，接受通过 `parseGraphJson` 校验的 `.graph.json` 或 `.json` 文件。当文件超过 128 KiB 或传入 `summary_only` 时，`avenlo_graph_read` 返回附带全文件精确 `hash` 的结构索引，引导模型使用 `avenlo_graph_patch` 增量修改或用 `avenlo_graph_read_material` 按 `node_id` 查阅详情。

`avenlo_graph_write` 与 `avenlo_graph_patch` 工具描述直接承载完整的可编辑图工作台规范（不动态改写 `systemPrompt` 段落，且禁止退回 Mermaid/SVG），引导明确新建的图写到 `.avenlo/graphs/<topic>.graph.json`。用户要求“改当前图”时，目标来自当前会话投影的 `graph.filePath`；选区只限定修改范围，空选区仍保留同一文件目标，不另建图替代。修改前先读最新内容与 hash，保留未涉及的节点、边、坐标和用户改动；图有未保存改动或缺少绑定路径时先处理草稿或确认目标。工具写入省略坐标时，由 `src/compound-layout.ts`（同步发布于 `@deepseek-ai/dsh-avenlo-graph/compound-layout`，零依赖、浏览器安全的同构复合 DAG 布局引擎，导出 `layoutCompoundGraph` 与 `defaultNodeBox`，支持 `LR`/`TB`/`auto` 方向与 `frame` 分组）自动排版防重叠，显式提供的有限坐标和其他图字段原样保留。磁盘图文件和拥有者界面写入仍要求提供两个坐标。

### 并发校验、选区与 Remote 接口

目标文件已存在时，`avenlo_graph_write` 与 `avenlo_graph_patch` 均须携带 `avenlo_graph_read` 返回的精确 `expected_hash`（仅 `avenlo_graph_write` 新建文件时可省略；`avenlo_graph_patch` 始终要求传入并返回新版本 SHA-256 `hash`）。写入在 `withFileLock` 锁内核验文件存在性或其磁盘字节的 SHA-256，再执行 `writeFileAtomic`。发生冲突时先重新读取并合并改动。成功后若执行会话与所属根会话共用工作目录，则向根会话入队 `{ filePath, sha256, updatedAt }` 通知，队列上限 32 条。

宿主仅在存活的根 Agent（`ctx.agents.roots()`）上挂载 `avenlo-graph-selection` `pluginState` 域（上限 12 KiB）。认证后的拥有者界面通过 `GraphUiRemote`（`ctx.avenloGraphUi`，命名空间 `avenloGraph`）调用 `update`、`clear`、`current`、`watch`、`watchWrites`、`readGraph`、`writeGraph`、`listGraphs`、`listGraphSummaries`（返回按更新时间排序的 `filePath`、`name`、`graphType`、`parentGraph`、`parentNodeId`、`nodeCount`、`edgeCount` 与 `updatedAt` 摘要列表）、`createChildGraph`（按确定性排序文件锁原子创建或幂等复用 `.avenlo/graphs/` 下的关联子图，并同步写入子图 `parentGraph`/`parentNodeId` 与父节点 `childGraph`）、`storeAttachment`、`readAttachment` 与 `prepareEdit`；所有 Remote 方法均同时校验 `principal.kind === 'owner'` 与存活根 `sessionId`。

`storeAttachment` 和 `readAttachment` 使用原生附件服务保存、读取不超过 8 MiB 的原件。附件别名绑定图的规范工作区。读取核对当前工作区，原生服务核对字节长度与哈希。引用保存在图文件里，原件由保存该附件的 Host 提供。

`prepareEdit` 为当前图的路径、工作区和磁盘哈希签发临时凭据。图工具从根会话当前回合的实际用户消息解析凭据，核对提交目标和版本。会话替换使凭据失效，磁盘原图变化后需要重新发起编辑。

取消选择时用 `update` 上报空选区并保留图绑定。`clear` 清空整份图与选区投影。绑定的 `graph.workspaceId` 是规范工作目录的 64 位十六进制 SHA-256，校验后以小写随有效 `graph.filePath` 投影。工具目标与绑定路径一致时，读取和写入都要求工作区身份可验证。旧绑定缺少身份或工作区不符时，可重新绑定到当前工作区文件后继续编辑。其他图路径仍在当前工作目录内解析。由于本插件不追加任何 `systemPrompt` 段落，全部改图规则随工具描述与 required `plugin-state` 上下文交付，即使 `complete: true` 人设也能在激活工具时获得完整规范且不破坏缓存前缀。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节概述运行时所有权与校验架构；完整外部约定见[使用本包](#use-this-package)。

### 设计理念

[`apply`](src/index.ts) 在插件 fiber 上注册 `GraphUiRemote`，仅为存活根 Agent 挂载 `avenlo-graph-selection` 域，并为每个存活 Agent 安装 `avenlo_graph_read`、`avenlo_graph_write`、`avenlo_graph_patch` 与 `avenlo_graph_read_material`。委托写入时，`resolveRootSessionId` 优先沿运行时拥有者向上查找，创建者不在注册表时，再从 subagent 的会话头查找存活的父 Agent。`GraphSelectionRegistry` 按根会话维护状态域、选区修订号及写盘队列。Agent 销毁或插件卸载时清空该域与队列。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口（`avenlo-graph`）：根会话解析、选区域挂载/卸载、`defaultGlobalGraphDirectory` 导出及工具注册 |
| [`src/tools.ts`](src/tools.ts) | `avenlo_graph_read`、`avenlo_graph_write`、`avenlo_graph_patch`、`avenlo_graph_read_material`、`defaultGlobalGraphDirectory`、规范 `realpath` 边界校验与带锁原子写 |
| [`src/patch.ts`](src/patch.ts) | 结构化增量补丁引擎（`MAX_GRAPH_PATCH_OPS = 100`），保留未修改节点、坐标、附件与扩展字段 |
| [`src/compound-layout.ts`](src/compound-layout.ts) | 零依赖同构复合 DAG 布局引擎（`./compound-layout`），供 Host 工具与前端图工作台共享 |
| [`src/memory-projection.ts`](src/memory-projection.ts) | 零依赖同构记忆转图视觉投影模块（`./memory-projection`），生成场景/主题复合分组框、CaMeL 信任与新鲜度元数据及确定性排版 |
| [`src/graph-file.ts`](src/graph-file.ts) | 纯函数 `parseGraphJson` 格式校验（`format`、`version`、`graphType`、节点、边、`sources`、`certainty`） |
| [`src/selection.ts`](src/selection.ts) | `GraphSelectionRegistry`、字段规范化、12 KiB `pluginState` 域与 32 条写盘事件流 |
| [`src/selection-types.ts`](src/selection-types.ts) | 选区、图类型、节点形状、边类型与写盘事件的纯 JSON 类型定义 |
| [`src/remote.ts`](src/remote.ts) | 仅限拥有者的 `GraphUiRemote`（`avenloGraph`），负责选区同步、写盘流订阅、`listGraphSummaries`、`createChildGraph`、附件与工作区图读写 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

如需了解宿主组合、工具守卫与 Remote 传输约定，请继续阅读相邻文档。

- [Avenlo 包组总览](../README.zh.md)——同级 Avenlo 服务端包概览。
- [Base 组合包](../../bundle/base/README.zh.md)——默认挂载 `avenlo-graph` 的共享配置层。
- [工具子系统](../../../docs/subsystems/tools.zh.md)——工具注册、Plan Mode 门控与工具守卫。
- [Typert 子系统](../../../docs/subsystems/typert.zh.md)——生成的 Remote 约定与客户端绑定。

-----

<a id="model-experience"></a>
## 模型体验

### 图工具与选区投影

#### 模型看到什么

`<current_plugin_state>` 中的 `avenlo-graph-selection` 快照包括图名、可选 `graphType`、脏标记和保存标记、数量及有界选区摘要。已绑定工作区图文件可在同一 12 KiB 域内携带通过校验的相对 `graph.filePath`。根会话向所属的委托子代理投影该域的当前值，各独立根会话各自持有图状态。

#### Token 影响

`avenlo_graph_read` 对 128 KiB 以内文件返回完整已校验 JSON 原文（超出 128 KiB 或传入 `summary_only` 时返回紧凑结构索引，单文件上限 2 MiB）与 SHA-256 `hash`。`avenlo_graph_read_material` 按 `node_id` 返回有界节点资料与本地源码摘录。`avenlo_graph_write` 在一行中返回节点数、边数及文件相对路径；`avenlo_graph_patch` 无需整图重写即可应用最多 100 步精准修改并返回新 `hash`。

#### KV Cache 影响

本包不注册 `system/message` 段落，且工具定义在 Agent 生命周期内保持恒定。选区变化仅在每步及 overflow 重试时替换 `runtime-context` 中的 `<current_plugin_state>`，不改写既有消息历史。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

以下约束界定了当前 Host 图包的能力边界。

- **工作目录边界与 2 MiB 上限**。图文件操作要求关联项目目录，拒绝符号链接、跳出工作区的目录联接和超过 2 MiB 的载荷。
- **乐观哈希校验与画布合并**。Host 覆写前核验最新的 `expected_hash`。画布会将外部更新与本地编辑合并。有冲突时可预览并采纳无冲突内容，冲突字段保留用户自己的修改。
- **内存选区与有界写盘队列**——`avenlo-graph-selection` 状态与 32 条容量的写盘队列（`MAX_WRITE_QUEUE = 32`）在 Agent 销毁或插件卸载时清空；未消费的突发写盘超过 32 条时会丢弃最旧通知并累加丢弃计数。
- **画布渲染与桌面验收另行负责**——React Flow 渲染、节点交互及窗口级共编验收归属 `@deepseek-ai/dsh-client-ui-avenlo-graph` 与桌面端集成测试。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
