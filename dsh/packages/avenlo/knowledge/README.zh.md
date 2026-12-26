---
description: "Avenlo 工作区知识库插件，默认提供原生 node:sqlite FTS5/词向量与不可变原件引文，可选纯远端 RAGFlow。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-avenlo-knowledge

[English](README.md) | 中文

## 概述

知识库组合包一并启停工作区索引与设置界面。默认 Web 和桌面 profile 选用跨平台原生 `./raglite`（[cordis.patch.yml](cordis.patch.yml)），在常驻 Worker 池上运行 `node:sqlite` FTS5 与向量 RRF 融合检索；每个已登记工作区保留不可变原件、已核实的物理页 PDF 链接、版本替换与吊销以及相邻支持分片，不依赖外部 CPython 或 DuckDB 二进制。

纯远端 `./ragflow` 直接连接外部 RAGFlow 服务。移除原件后，该文件的全部页面链接随即失效。[来源与许可证](THIRD_PARTY_NOTICES.md)

## 目录

- [工作区作用域、缓存与自愈](#workspace-scoping-caching-and-self-healing)
- [多格式与 PDF 正文提取](#multi-format-and-pdf-extraction)
- [来源复用](#source-reuse)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="workspace-scoping-caching-and-self-healing"></a>
## 工作区作用域、缓存与自愈

默认 `./raglite` 模式下，每个已登记工作区在 Host 私有目录通过常驻 Worker 池（`node:sqlite`）维护 `raglite-sqlite-v1.sqlite`（FTS5 + Float32 词向量）与不可变原件槽位，按 16 上限 LRU 淘汰并释放过期存储；每个 Worker 同时维护有界 LRU 稠密向量矩阵缓存（`8` 项 / `32 MiB`，随修订替换、移除或数据库关闭立即失效），并支持基于 `SharedArrayBuffer` 的协作式读取取消。多资料库挂载（`src/access.ts` 与 `src/raglite/multi-access.ts` 中的 `KnowledgeLibraryAccessManager`，经 `avenloKnowledge` Remote 暴露 `listLibraries`、`createLibrary`、`renameLibrary`、`deleteLibrary`、`workspaceLibraries` 与 `setWorkspaceLibraries`）支持拥有者创建独立命名 RAGLite 资料库并挂载到任意工作区（含默认写入库 `defaultLibraryId`）、在无工作区的 `forGlobal()` 视图跨库检索，并通过带分数下限的多库 RRF（`fuseMultiLibraryHits`）融合结果。会话隐私滤镜（`src/memory-lens.ts` 中的 `readSessionMemoryLens` / `resolveEffectiveMemoryLens`）在工作区目录清单（`avenlo-knowledge:manifest`）、模型工具、`avenloKnowledge` 会话接口、`isLibraryAttached` 与 `/api/avenlo/knowledge/original` 全链路实施隔离：`incognito` 始终输出空清单、将包括已绑定工作区与 `./ragflow` 在内的所有后端路由至 `EMPTY_ISOLATED_KNOWLEDGE_STORE` 并以 HTTP `403` 拦截带会话参数的原件下载；`workspace` 禁用 `forGlobal()` 回退，并在内存中将 `mode: 'custom'` 挂载过滤为当前工作区独占资料库而不改写磁盘 `registry.json` 绑定。

可选交叉编码器精排（`src/rerank.ts`，动态 `Config` 字段 `rerankMode`：`'off' | 'local' | 'bailian'`、`localRerank` 与 `bailianRerank`）支持通过本机环回精排接口（`resolveLocalRerankConfig` / `createLocalRerankProvider`）或工作区显式授权的北京／新加坡阿里云百炼精排接口（`createBailianRerankProvider`）对有界 RRF 候选重排，单段截断至 `2,000` 字符并受 `RERANK_TIMEOUT_MS`（`3,500 ms`）硬超时约束，超时或上游故障时无感降级回 RRF（标记 `rerankDegraded: true`）。设置页连通性自检由 `testEmbeddingConnection`（`src/embedding-probe.ts`，同时在包入口与 `avenloKnowledge` Remote 暴露）执行防 SSRF 与凭据脱敏探测（`redirect: 'error'`、`credentials: 'omit'`、超时 `<= 8,000 ms`、所有错误路径经 `redactEmbeddingProbeSecrets` 清洗），返回向量维度 `dimensions` 与耗时 `latencyMs`。

显式挂载 `./ragflow` 连接器时，可在「设置 → 知识库」配置外部 RAGFlow 地址与 API 密钥（或使用 `RAGFLOW_BASE_URL` 与 `RAGFLOW_API_KEY`）。内置多容器 Docker 编排与对应设置页本地服务按钮已移除，旧版启停状态接口保留兼容返回 `unavailable`，由用户直接连接外部独立服务。

<a id="multi-format-and-pdf-extraction"></a>
## 多格式与 PDF 正文提取

本地摄取在工作区规范边界内解析 PDF、DOCX、PPTX、XLSX、CSV/TSV、Markdown 与纯文本，同时对 OOXML 压缩包施加解压体积上限（`MAX_OFFICE_UNCOMPRESSED_BYTES`）与 XML 嵌套深度上限（`MAX_OFFICE_XML_DEPTH = 64`），并在配置本机 OCR 时按页识别扫描 PDF。PDF 摄取提取原生 `pdfjs` 书签目录（`extractPdfOutline`、`extractDocumentOutline`、`buildPdfPageSectionMap`）写入分片 `section` 字段以激活 BM25F 章节加权（`section: 2.0`），标注图表密集页（`detectVisualDensePdfPage`、`visualHint`），并通过线性时间校验器 `verifyCitationSpans`（`src/raglite/citations.ts`）核验引文片段。在默认 `./raglite` 下，上传原件按 `.avenlo/knowledge/` 逻辑路径入库，提供 SHA-256 与 UUIDv4 发布修订绑定、设置页更新版本与确认删除、及聊天与检索面板的物理页 PDF 预览。

<a id="source-reuse"></a>
## 来源复用

默认 `./raglite` 入口基于原生 `node:sqlite` FTS5 + 词向量 RRF + 常驻 Worker 池（`lib/index-worker.js`，零外部 CPython/DuckDB 子进程），`./ragflow` 为纯远端 RAGFlow 接口适配；许可见[第三方声明](THIRD_PARTY_NOTICES.md)。

-----

<a id="model-experience"></a>
## 模型体验

### 按需检索与引用工具

#### 模型看到什么

根会话通过可选 `ctx.avenloToolDeferral` 以 `{ eager: true }` 注册 `avenlo_kb_search`、`avenlo_kb_read` 与 `avenlo_kb_outline`，并以延迟模式注册 `avenlo_kb_status` 与 `avenlo_kb_sync`（在默认 `strictEagerAllowlist: true` 下经 `avenlo_tools_search` 或自然语言预热按需激活，配置 `eagerTools` 或 `strictEagerAllowlist: false` 时首轮常驻）。在默认 `./raglite` 后端下，`avenlo_kb_outline` 在深读前返回文档目录与章节结构，`avenlo_kb_search` 与 `avenlo_kb_read` 返回绑定 `.avenlo/knowledge/` 逻辑路径、原件 SHA-256、UUIDv4 `revisionId`、物理 PDF 页码或工作表／行号坐标的已核实正文分片、复合规则跨分片时的相邻 `supportingHits`，以及确定性引文片段核验（查询含数值/条款时的 `queryTokenGrounding` 与向 `avenlo_kb_read` 传入 `verify_claim` 时的 `citationVerification`）；`avenloKnowledgeCitations` 元数据仅驱动前端物理页预览而不进入提示词正文。纯远端 `./ragflow` 返回绑定数据集的 `documentId`、`chunkId` 及服务端报告的 PDF 页码。

#### Token 影响

检索与回读结果受 `32 KiB` 工具输出上限约束（`avenlo_kb_read` 按 `4,000` 字符分页并通过 `nextOffsetChars` 续读），未命中的工作区资料不占用模型上下文 token；问答与语音沿用对话选定的模型。在默认 `./raglite` 下，词向量可经本机环回的 Ollama 或 OpenAI 兼容接口（`127.0.0.1`、`localhost`、`[::1]`）在本地生成、经显式授权工作区的北京或新加坡阿里云百炼（`text-embedding-v4` / `qwen3.7-text-embedding`）批量生成，或直接以纯词法模式运行（`node:sqlite` FTS5，零词向量调用）；仅在纯远端 `./ragflow` 下，词向量任务在外部 RAGFlow 服务端执行。

#### KV Cache 影响

本包不注册动态系统提示词段落，也不改写历史消息节点，跨步保留既有请求前缀；工具 schema 在根 Agent 生命周期内保持稳定，仅随插件本身的加载或卸载变化。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 「设置 → 知识库」支持为 `./raglite` 在线覆写本地扫描 PDF OCR 运行时目录与 PP-OCRv5 模型目录（`localPdfOcr` 动态配置）；Windows（`win-x64`）桌面安装包已在 `resources/runtime/ocr`（`AVENLO_BUNDLED_OCR_DIR`）内置经过校验的 CPU OCR 运行时（`mupdf`、`ppu-paddle-ocr`、`onnxruntime`、`ppu-ocv`、`@napi-rs/canvas`、`@techstark/opencv-js`）与 PP-OCRv5 模型并默认开箱即用；未携带内置资源且未配置有效自定义路径的独立运行环境下，纯图片扫描页保持 `ocr_required` 诊断状态。
- 默认 `./raglite` 的稠密向量检索对当前工作区活跃分片执行精确 Float32 余弦扫描（未引入近似 ANN 索引）；每个 Worker 最多缓存 `8` 项 / `32 MiB` 连续向量矩阵，单个工作区向量表超出 `32 MiB` 时自动回退为 SQLite 流式遍历。
- 显式选用纯远端 `./ragflow` 后端时，需先在外部 RAGFlow 服务内配置百炼模型提供方再创建 `text-embedding-v4@Tongyi-Qianwen` 数据集（RAGFlow 访问密钥与百炼凭据分属不同服务）；远端引用定位到已发布文档与分片（不含本地原件 SHA-256 与修订槽位），真实服务与协议仿真验证见[容量验收说明](../../../scripts/verify-avenlo-ragflow-capacity.md)。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

构建 Host 和 Client 后，在本包目录执行 `pnpm pack`，再把归档和输出目录分别以 `--host-tarball`、`--output-directory` 传给[离线包脚本](../../../scripts/pack-avenlo-knowledge-plugin.mjs)。得到的归档包含界面、独立 `lib/index-worker.js` 和构建平台的生产依赖，由配套 DSH 安装提供声明的对等依赖。对于尚未预装此插件的版本，从「插件」页选择本地包安装。Avenlo 已预装该插件，可在同一页面启停。[容量验收说明](../../../scripts/verify-avenlo-ragflow-capacity.md)记录了独立 RAGFlow 测试后端的运行条件。

桌面安装包（`app.asar`）会把 `lib/index-worker.js` 与 `assets/local-pdf-ocr.mjs` 一并解包至 `app.asar.unpacked`，确保 Node `worker_threads` 与本地 OCR 子进程可在解包目录直接执行，不依赖随包 CPython 或 DuckDB。

</details>
