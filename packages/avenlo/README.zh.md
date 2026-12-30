---
description: "avenlo 包组：基于官方 DSH 接口的 Avenlo 私有宿主产品服务、工具及语音/图共编集成。"
kind: "package-group"
---

# avenlo/ — Avenlo 产品包

[English](README.md) | 中文

## 概述

`avenlo/` 包组基于官方 DSH 接口提供 Avenlo 的搭子、记忆、桌面宠物、工作区知识库、电脑观察、交互式讲解、图共编、插件状态、QQ 分身通道与实时语音能力。每个包各自维护本地持久化、模型工具与认证用户 Remote，不引入替代 agent loop（智能体循环）或共享 Core 服务。宿主接口见 [Core](../../docs/subsystems/core.zh.md) 与 [system-prompt](../../docs/subsystems/system-prompt.zh.md)，各包的具体配置与约定见下文对应 README。

## 目录

- [包](#packages)
- [相关文档](#related-documentation)
- [开发备注](#dev-note)

-----

<a id="packages"></a>
## 包

下方每个直属包各负责一项能力域；浏览器侧界面组件位于 [client 包](../client/README.zh.md)。

| 包 | 职责 |
|---|---|
| [`companion`](companion/README.zh.md) | 全局人设、模拟心情/生理、生活任务与根会话表达姿态 |
| [`contracts`](contracts/README.zh.md) | 零依赖共享 SQLite DDL、墓碑规范化/哈希、最小服务端口接口与运行时安全守卫 |
| [`explain`](explain/README.zh.md) | 交互式离线 HTML 讲解微件工具，结果持久写入 `tool/result` 元数据 |
| [`graph`](graph/README.zh.md) | 工作区 `.graph.json` 图文件工具、原子写盘同步与根会话 `avenlo-graph-selection` 状态 |
| [`knowledge`](knowledge/README.zh.md) | 工作区文件夹级多格式解析（PDF 文本层、OOXML、CSV/TSV、Markdown/代码）、BM25 检索与页码/行号引用，不写入 `pluginState` |
| [`memory`](memory/README.zh.md) | 范围化记忆、回合内演化、有界近期要点与记忆簿操作 |
| [`observation`](observation/README.zh.md) | 观察与控制两级权限拆分、只读窗口/屏幕采集与会话级 `avenlo-observation` 状态 |
| [`pet`](pet/README.zh.md) | 绑定原会话的桌宠动作、用户控制的形态成长与已确认渲染状态；人格与记忆归原拥有者 |
| [`plugin-state`](plugin-state/README.zh.md) | 归属 Cordis fiber 的全局与会话域状态，通过可选逻辑模型运行时上下文投影 |
| [`qq`](qq/README.zh.md) | OneBot v11 WebSocket QQ 分身通道，提供三层 MemoryLens 隔离、云端 TTS 与 `24 kHz` SILK 语音条、无白边表情包以及多厂商视觉/辅助模型路由 |
| [`voice`](voice/README.zh.md) | 多厂商实时语音组合包（阿里云百炼与 OpenAI 兼容端点）、绑定会话的委托与 ASR/TTS 交接及音色试听磁盘缓存 |

<a id="related-documentation"></a>
## 相关文档

- [Avenlo 产品服务](../../docs/subsystems/avenlo-services.zh.md)——桌宠、搭子、记忆及同级服务自动生成的宿主 UI Cordis Remote 接口。
- [Core 子系统](../../docs/subsystems/core.zh.md)——底层 Agent、上下文与生命周期接口。
- [系统提示词子系统](../../docs/subsystems/system-prompt.zh.md)——运行时上下文与系统提示词组装。
- [工具子系统](../../docs/subsystems/tools.zh.md)——工具注册、Plan Mode 门控与单调工具守卫。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
