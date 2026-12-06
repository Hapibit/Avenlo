---
description: "Avenlo 会话头部和系统设置中的工作区知识库控制。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-knowledge

[English](README.md) | 中文

## 概述

本插件在会话顶栏和系统设置连接工作区知识服务。默认 RAGFlow 页面管理服务地址、专属私有数据集、上传和解析进度，以及试检索。Codfish 兼容后端保留本机和百炼向量设置。[Host 设置](../../avenlo/knowledge/README.zh.md#workspace-scoping-caching-and-self-healing)

## 目录

- [头部状态与手动同步](#header-status-and-manual-sync)
- [工作区设置](#workspace-settings)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="header-status-and-manual-sync"></a>
## 头部状态与手动同步

会话顶栏挂载生成的 `remote.avenloKnowledge` 接口，显示所属工作区的文档总数、已解析数量及片段数。试检索最多展示五条带来源的结果，关闭浮层或切换工作区会取消在途检索。

<a id="workspace-settings"></a>
## 工作区设置

在「设置 → 知识库」中，默认本地后端提供工作区状态查看、手动同步、试检索以及本机或百炼词向量配置。

当显式挂载可选的 RAGFlow 连接器时，拥有者可填写外部 RAGFlow 服务地址与访问密钥并创建或绑定私有数据集（内置本机多容器 Docker 编排已移除）。

启用 RAGLite 后，PDF 条目的「更新版本」接收同名 PDF，并核对条目显示的版本标识和 SHA。「移除」经确认后撤销原件及其历史版本。试检索和原会话只为 Host 已回读核实的 PDF 来源显示页码按钮。预览通过鉴权的 Host 按工作区、路径、版本标识和 SHA 加载原件，并渲染引用所在的物理页。

-----

<a id="model-experience"></a>
## 模型体验

### 纯人机状态界面

#### 模型看到什么

无影响：本客户端包不注册任何模型工具、系统提示词段落或 `runtime-context` 注入项。

#### Token 影响

查看状态和刷新文件列表通过拥有者专用的 Remote 完成。试检索可能调用 RAGFlow 服务配置的向量或重排模型。

#### KV Cache 影响

无影响：在会话头部查看或刷新知识库索引不会修改任何会话历史事件或请求头。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- PDF 页码取决于 RAGFlow 返回的位置。文档和片段 ID 的访问范围限定在绑定的工作区。
- 自管服务需要由管理员先初始化并配置模型提供方，随后才能运行向量任务。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
