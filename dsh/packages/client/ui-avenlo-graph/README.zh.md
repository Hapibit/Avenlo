---
description: "Avenlo 右侧 React Flow 图工作台：支持协同编辑 .graph.json 图表、同步会话选区、折叠属性检查器以及合并工作区外部改动。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-graph

[English](README.md) | 中文

## 概述

在任何会话的右侧边栏或主工作区面板中编辑、检查并协同创作结构化图表。用户可拖拽 React Flow 节点、区域框与材质卡片，套用 14 种分层与 UML 起始模板，按视口宽度折叠节点属性检查器，打开或保存 `.graph.json` 文件，并围绕选中项向当前会话模型发起追问。每个会话独立保存撤销/重做历史、本地草稿持久化以及与 AI 写盘的三路合并状态。未显式保存的画布改动仅暂存于浏览器本地，当前图绑定及选区摘要在容量上限内进入模型上下文。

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

在 Web 组合中随 `@deepseek-ai/dsh-avenlo-graph` 一同挂载本插件，即可在任意会话旁打开交互式图工作台。

### 何时选择

当用户或 agent（智能体）需要构建、检视与协同编辑分层知识关系、系统架构、学习探索、实践流程、项目结构、对话思维图，或经典流程、状态机、类图、ER、用例、组件、部署与时序图时选择本包。独立本地文件浏览请使用 [Document Preview](../ui-sidebar-documentpreview/README.zh.md)，对话消息内的沙箱化交互讲解卡片请使用 `@deepseek-ai/dsh-client-ui-avenlo-explain`。

### 最小配置

本包不定义插件配置字段；随产品交付的 Web 组合已在 `dsh.client` 插件列表中与 Host 图服务一同启用它。

```yaml
- id: ui-avenlo-graph
  name: '@deepseek-ai/dsh-client-ui-avenlo-graph'
```

服务清单见生成的[配置目录](../../../docs/config-catalog.zh.md)。当 Host 侧未挂载 `@deepseek-ai/dsh-avenlo-graph` 时，本地画布编辑、浏览器文件打开/保存、剪贴板导入与导出仍可独立运行，仅不提供实时选区投影与工作区写盘监听。

### 编辑、检查器与持久化

可通过会话头部工具按钮、输入框左侧入口按钮或左侧栏「图」面板入口打开工作台。双击画布空白处新建节点，从端口拖线连接边，拖入文件或粘贴 URL 与笔记生成材质卡片（可在 `GraphReader` 中阅读与编辑），并可折叠或展开区域框而不丢失成员归属。`GraphToolbar` 提供画布顶部悬浮工具栏，整合图切换菜单、层级面包屑、子图创建与跳转、形状/模板/排版/搜索/保存/导出/发送/更多菜单（含「保存到工作区并绑定」与「另存为」）、重命名弹窗和冲突恢复横幅；按 `?` 可打开 `GraphShortcutsModal` 快捷键速查弹窗。

节点搜索只在输入非空关键词后提示无结果。再次点击工具栏放大镜、点击搜索框关闭按钮或按 `Esc`，都会清空查询、移除搜索高亮，并将焦点移回工具栏放大镜。

选中非区域框节点会打开右侧节点属性检查器（包含 `label`、`description`、`certainty`、`sources` 以及按形状展示的 `attributes`、`methods`、由 `SequenceEditor` 提供的支持中文输入法防误触的时序参与者标签与实/虚线消息卡编辑及单步撤销合并，或由 `GraphMathView` 渲染的 2D SVG 函数/分布图、数值导数/积分与可拖拽旋转 3D 曲面画布）。检查器支持一键折叠，并在 `localStorage` 中分别记住宽屏（`> 540 px`）与窄屏（`<= 540 px`）下的折叠偏好。

画布变更按会话防抖（`350 ms`）持久化至 `localStorage`（`avenlo.graph.v1:<sessionId>` 与 `:meta`），内存中最多保留 `50` 步撤销/重做历史，跨页面刷新保留最多 `12` 步紧凑历史快照（`Ctrl/Cmd+Z`、`Ctrl/Cmd+Shift+Z`、`Ctrl/Cmd+Y`）。当已绑定的本地文件句柄（`2000 ms` 轮询）或 Host `watchWrites` 推送新的 `.graph.json` 修订时，节点与边级三路合并会自动无损合并无冲突修改并压入一步撤销历史，或在发生语义冲突时展示内联横幅供选择载入外部版本或保留本地编辑。

工具栏可以切换工作区图文件。每张绑定工作区的图在当前会话和工作区内独立保留草稿、撤销历史和视口。进入关联子图后，可从面包屑返回父图及进入下一级时选中的节点。后台已打开过的图更新后，在下次切回时合并草稿与磁盘文件。

Host 图接口可用时，粘贴或拖入 PDF、DOC、DOCX 会把原件字节交给原生附件存储。画布和浏览器草稿只保存引用，资料阅读器可以下载原件。切到另一张工作区图后才完成的上传，仍进入发起上传的图草稿。

在同一会话发起 AI 原位修改时，输入框草稿绑定图文件与磁盘版本。提交后图工具从实际用户消息解析请求凭据，切换画布不影响目标。文件版本变化或凭据到期时，从原图重新发起修改。

已打开的根会话在图页签关闭时仍订阅 Host 图文件写入。AI 成功写入新版本后更新对应会话的画布，当前显示该会话时打开右侧图页签。若画布有未保存的修改，且未绑定到本次写入的工作区文件，则保留修改并提供外部版本供选择。后台会话更新自己的画布，不切换前台页签。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

### 设计理念

`src/index.ts` 仅导出空的 Node 侧 `apply()` 钩子，工作台逻辑全部运行在浏览器端。`src/client/index.ts` 将 `@deepseek-ai/dsh-avenlo-graph/remote` 挂载到 `ctx.remote`，注入 `remote.avenloGraph`，并注册 `avenlo-graph` 右侧边栏页签（`GraphTab`）、主区域面板（`GraphPanel`）、左侧栏图标（`GraphIcon`）、会话头部与输入框入口按钮（`GraphButton`）以及输入框选区提示条（`GraphSelectionChip`）。

`GraphTab` 与 `GraphPanel` 通过 `useSyncExternalStore` 共用同一个按会话隔离的 `GraphSessionStore`（`src/client/session-store.ts`）。`selection-state.ts` 在字节上限内序列化当前图元信息及选中节点/边，由 `GraphSessionStore` 独立于画布表面拥有发布与限次重连。

`write-supervisor.ts` 为已打开的根会话保留 Host 写入和选区订阅。断开后限次重连，根会话开始运行时可立即恢复两个订阅，停止跟踪会话或卸载插件时释放订阅。写入通知与已知版本相符，或读取后核验画布代次、工作区身份、路径及 SHA-256 均相符时，才推进重放游标。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 仅浏览器端插件的空 Host/Node 入口 |
| [`src/client/index.ts`](src/client/index.ts) | 客户端插件入口：挂载 `avenloGraph` Remote 并注册 slot 与中英语典 |
| [`src/client/GraphTab.tsx`](src/client/GraphTab.tsx) | React Flow 画布、可折叠检查器、快捷键与追问/发送编排 |
| [`src/client/GraphToolbar.tsx`](src/client/GraphToolbar.tsx) | 顶部悬浮工具栏、层级面包屑、图切换/更多菜单、重命名弹窗与版本恢复横幅 |
| [`src/client/GraphTabOverlays.tsx`](src/client/GraphTabOverlays.tsx) | 悬浮覆盖层宿主，组合 `GraphSendMenuHost`、`GraphWorkspaceLeadOverlays`、搜索、菜单与画布控件 |
| [`src/client/GraphShortcutsModal.tsx`](src/client/GraphShortcutsModal.tsx) | 按 `?` 呼出的无障碍快捷键速查弹窗 |
| [`src/client/GraphMathView.tsx`](src/client/GraphMathView.tsx) | 交互式数学绘图节点视图，支持 2D SVG 函数/分布曲线、微积分叠加与可旋转 3D 曲面画布 |
| [`src/client/SequenceEditor.tsx`](src/client/SequenceEditor.tsx) | 时序图结构化检查器编辑组件，支持参与者标签与实/虚线消息卡 |
| [`src/client/GraphPanel.tsx`](src/client/GraphPanel.tsx) | 跟随当前活动会话的主列包装视图 |
| [`src/client/GraphSelectionChip.tsx`](src/client/GraphSelectionChip.tsx) | 输入框左侧只读选区提示条，展示同步计数并支持一键清除 |
| [`src/client/session-store.ts`](src/client/session-store.ts) | 按会话共享的外部存储、防抖 `localStorage` 持久化、撤销/重做与 Host 同步 |
| [`src/client/selection-state.ts`](src/client/selection-state.ts) | 选区摘要构建器，上限 `100` 项且序列化后不超过 `10_000` 字节 |
| [`src/client/merge.ts`](src/client/merge.ts) | 节点与边级三路合并及冲突分类 |
| [`src/client/frames.ts`](src/client/frames.ts) | 区域框包含判定与折叠区域投影辅助逻辑 |
| [`src/client/GraphReader.tsx`](src/client/GraphReader.tsx) | 材质节点的停靠/覆盖层阅读器与正文编辑器 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

阅读以下页面以了解图工作台周边的右侧边栏生命周期、slot 约定及 Host 持久化边界。

- [右侧 Sidebar](../../../docs/subsystems/sidebar-right.zh.md)——页签注册、焦点与右侧面板生命周期。
- [Slots](../../../docs/subsystems/slots.zh.md)——slot 声明、运行时席位与 `inject` 装配机制。
- [Host 图插件](../../avenlo/graph/src/index.ts)——`avenlo_graph_read` / `avenlo_graph_write` 工具、`avenlo-graph-selection` 状态域与文件锁。
- [客户端包映射](../README.zh.md)——相邻浏览器 UI 包与工程规范。
- [第三方声明](THIRD_PARTY_NOTICES.md)——ThoughtDAG MIT 归属说明与内置 `@xyflow/react` 声明。

-----

<a id="model-experience"></a>
## 模型体验

### 同步的图选区

#### 模型看到什么

挂载 `@deepseek-ai/dsh-avenlo-graph` 时，会话 Store 会通过 `remote.avenloGraph.update` 将 `GraphSelectionState` 写入所属根会话的 `avenlo-graph-selection` `pluginState` 状态域。它包含图元信息、已绑定文件的安全工作区相对路径、节点/边总数以及选中节点与边的 ID、标签、截断描述和确定性标注。关闭图表面仍保留绑定；点击 `GraphSelectionChip` 的清除按钮只更新空选区。已绑定图携带不透明的工作区身份，其他工作区不能沿用同相对路径成为编辑目标。

#### Token 影响

条件性有界注入：当 Host Remote 未挂载或该会话没有活跃图表面时为零 Token；处于活跃状态时，在 `<current_plugin_state>` 中最多占用客户端设定的 `10_000` 字节序列化预算（位于 Host 状态域 12 KiB 上限之内）。

#### KV Cache 影响

选区更新仅通过 Host `pluginState` 状态域变更动态 `runtime-context` 尾部，绝不修改 `system/message` 前缀或追加会话历史事件。

### 用户主动发起的追问与发送

#### 模型看到什么

工作台自身不发起后台模型请求。「追问选中项」追加包含选中项的草稿，会话输入服务缺失时可直接入队。「请 AI 原位修改当前图」将准确绑定路径、图 JSON、选区摘要和先读后按 `expected_hash` 写回的要求追加到所属会话输入框，等用户补充要求后发送。「发送到会话」的其他操作将图 JSON 和选区摘要发送到所选会话。

#### Token 影响

零自动 Token 开销；仅在用户主动触发发送时携带精简的选区追问文本或用户选定发送的图 JSON 负载及引导头。

#### KV Cache 影响

写入输入框草稿在用户提交前不改动会话日志；确认发送会在目标会话历史尾部追加一条普通用户消息，不使既有前缀缓存失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

以下限制界定了当前客户端图工作台的边界。

- **未落盘的画布编辑仅保存在当前浏览器源内**——防抖写入 `localStorage`（`avenlo.graph.v1:<sessionId>`）的草稿可在同一浏览器配置下跨刷新保留，但写入工作区 `.graph.json` 文件或本地磁盘仍需显式保存、Host `writeGraph` 或文件系统句柄。
- **选区投影受容量与会话生命周期约束**——`buildSelectionState` 会截断超过 `100` 项或 `10_000` 字节的选区，关闭最后一个图表面仍保留 Host 图绑定。选区流限次重连，在连接重置或会话重新运行时恢复。
- **语义三路合并冲突需要人工抉择**——同时修改同一节点、边或图元信息的并发改动无法自动合并，会弹出内联横幅由用户选择载入外部版本或保留本地编辑。
- **单元与 jsdom 测试不等同于真实窗口验收**——组件与存储单测不能替代真实桌面/Web 窗口下的 React Flow 拖拽、缩放、中文输入法及尺寸自适应验证。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
