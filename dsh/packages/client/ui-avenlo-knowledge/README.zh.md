---
description: "Avenlo 工作区知识库前端控件：覆盖默认 RAGLite 多资料库、OCR/精排/嵌入设置、会话引文预览与可选 Codfish/RAGFlow。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-knowledge

[English](README.md) | 中文

## 概述

本插件在会话顶栏、完成回答的引文栏和系统设置中连接工作区知识服务。默认的本地 **RAGLite** 设置界面支持独立命名资料库与工作区多库挂载、拖拽上传与版本更新/吊销、本地扫描 PDF OCR 诊断、可选交叉编码器精排、本地/百炼嵌入发现与连通性自检、试检索及已核实物理页 PDF 预览。可选 **Codfish** 保留全目录索引与本地/百炼词向量设置，可选纯远端 **RAGFlow** 管理外部服务地址、私有数据集、文档上传、解析进度和试检索。[Host 设置](../../avenlo/knowledge/README.zh.md#workspace-scoping-caching-and-self-healing)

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

选择文档库后，可直接上传文档或关联文件夹。在「管理文档库」中新建、重命名或删除文档库。展开「工作区可见范围」可选择可用文档库和默认上传位置。展开「验证索引检索」可试查，展开「文件明细」可更新或移除文件。「检索与解析设置」仅在选择「本机模型」时显示本机服务配置，结果精排和扫描 PDF 文字识别可分别展开。

在「设置 → 知识库」（`KnowledgeSettingsPage`）中，默认 RAGLite 后端按功能拆分为以下模块：

- **`KnowledgeLibraryManager`**：管理独立命名的 RAGLite 资料库（新建、重命名、删除、切换），并为当前工作区绑定 0..N 个资料库及指定默认写入库。
- **`KnowledgeUpload` 与 `KnowledgeFileActions`**：支持选文件与拖拽上传、逐文件状态回执、同名冲突覆写确认及可重试错误恢复；文件行的「更新版本」校验同名替换并核对观测到的 SHA-256 与 `revisionId`，经确认的「移除」会吊销原件及全部历史版本。
- **`KnowledgeEmbeddingSettings`**：配置 `lexical`、`local`（支持经 `discoverLocalEmbeddings` 探测 Ollama、LM Studio 与 OpenAI 兼容服务）和 `bailian` 模式，提供工作区显式授权与实时 `testEmbeddingConnection` 连通性测试。
- **`KnowledgeRerankSettings`**：配置可选交叉编码器精排（`off`、`local`、`bailian`）及按工作区隔离的百炼精排授权。
- **`KnowledgeOcrSettings`**：配置自定义 `localPdfOcr` 运行时与 PP-OCRv5 模型目录，提供保存前环境诊断（`inspectOcr`）与桌面内置运行时可用性检测（`fetchOcrStatus`）。
- **`KnowledgeIndexSearch` 与 `KnowledgeCitations`**：支持按路径前缀和文件格式（`pdf`、`docx`、`pptx`、`xlsx`、`csv`、`tsv`、`text`）筛选的试检索、检索/精排诊断、高亮摘要及已核实 PDF 页码按钮；`KnowledgeTurnCitations` 挂载于 `conversation.chat.turnTail`，在完成回答下方展示最多 20 条经 Host 核实的 PDF 引文，通过 `documentPreviews.renderPdfOriginalPage` 打开对应物理页并支持向输入框预填追问草稿。

当显式挂载可选的纯远端 RAGFlow 连接器时，`RagflowSettings` 支持填写外部 RAGFlow 服务地址与访问密钥并创建或绑定私有数据集（内置本机多容器 Docker 编排已移除）。

-----

<a id="model-experience"></a>
## 模型体验

### 纯人机状态界面

#### 模型看到什么

无影响：本客户端包不注册任何模型工具、系统提示词段落或 `runtime-context` 注入项。

#### Token 影响

查看状态和刷新文件列表通过拥有者专用的 Remote 完成。试检索按当前启用后端的检索模式执行（默认 RAGLite 下的本地 FTS5/向量/精排或授权百炼嵌入与精排，或显式挂载时的外部 RAGFlow 服务）。

#### KV Cache 影响

无影响：在会话头部查看或刷新知识库索引不会修改任何会话历史事件或请求头。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 默认 RAGLite 下的 PDF 引文按工作区/资料库、路径、SHA-256 与 `revisionId` 本地核验不可变原件；仅当显式挂载可选纯远端 RAGFlow 后端时，PDF 页码取决于外部 RAGFlow 返回的位置且需先由管理员初始化其模型提供方。
- 纯图片扫描 PDF 页依赖随桌面包内置的 OCR 运行时，或通过 `KnowledgeOcrSettings` 核验有效的自定义 `localPdfOcr` 目录。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
