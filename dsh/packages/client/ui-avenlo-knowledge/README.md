---
description: "Avenlo workspace knowledge controls in the Session header, chat citations, and system settings for default RAGLite multi-library, OCR/rerank/embedding, and optional Codfish/RAGFlow."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-knowledge

English | [中文](README.zh.md)

## Summary

The Session header, completed-turn citation bar, and system settings connect to the workspace knowledge service. The default local **RAGLite** settings surface manages standalone named libraries and workspace multi-library bindings, drag-and-drop uploads with version update/revocation, local scanned PDF OCR diagnostics, optional cross-encoder reranking, local/Bailian embedding discovery and connection probing, trial search, and verified physical-page PDF preview. Optional **Codfish** retains full-directory indexing with local/Bailian embedding settings, while optional remote-only **RAGFlow** manages an external service URL, private dataset, uploads, parsing status, and trial retrieval. [Host settings](../../avenlo/knowledge/README.md#workspace-scoping-caching-and-self-healing)

## Table of Contents

- [Header status and manual sync](#header-status-and-manual-sync)
- [Workspace settings](#workspace-settings)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="header-status-and-manual-sync"></a>
## Header status and manual sync

The Session header uses the generated `remote.avenloKnowledge` contribution. It shows document, parsed-document and chunk counts for the bound dataset. Trial search displays up to five cited matches. Closing the popover or switching workspaces cancels the pending search.

<a id="workspace-settings"></a>
## Workspace settings

Choose a library to upload files or link a folder. Manage libraries contains create, rename and delete actions. Expand workspace access to choose libraries and the default upload destination. Expand Test index search to try a query, or File details to update or remove a file. In Retrieval & parsing, selecting Local model reveals its fields. Reranking and scanned PDF recognition expand separately.

In Settings → Knowledge Base (`KnowledgeSettingsPage`), the default RAGLite backend organizes controls into dedicated modules:

- **`KnowledgeLibraryManager`**: Manages standalone named RAGLite libraries (create, rename, delete, select) and binds 0..N libraries to the active workspace with a designated default target library.
- **`KnowledgeUpload` & `KnowledgeFileActions`**: Handles explicit file selection and drag-and-drop uploads with per-file status feedback, name-conflict overwrite confirmation, and retryable error recovery; per-row **Update version** validates same-name replacements against observed SHA-256 and `revisionId`, while confirmed **Remove** revokes the original and all retained historical revisions.
- **`KnowledgeEmbeddingSettings`**: Configures `lexical`, `local` (with `discoverLocalEmbeddings` across Ollama, LM Studio, and OpenAI-compatible runtimes), and `bailian` modes with explicit workspace authorization and live `testEmbeddingConnection` probing.
- **`KnowledgeRerankSettings`**: Configures optional cross-encoder reranking (`off`, `local`, `bailian`) with isolated per-workspace Bailian rerank authorization.
- **`KnowledgeOcrSettings`**: Configures custom `localPdfOcr` runtime and PP-OCRv5 model directories with pre-save diagnostics (`inspectOcr`) and bundled desktop runtime status detection (`fetchOcrStatus`).
- **`KnowledgeIndexSearch` & `KnowledgeCitations`**: Runs trial retrieval with path-prefix and file-format filters (`pdf`, `docx`, `pptx`, `xlsx`, `csv`, `tsv`, `text`), retrieval/rerank diagnostics, highlighted excerpts, and verified PDF page buttons; `KnowledgeTurnCitations` mounts on `conversation.chat.turnTail` to render up to 20 Host-verified PDF citations below completed answers, opening exact physical pages via `documentPreviews.renderPdfOriginalPage` with optional composer follow-up draft prefill.

When the optional remote-only RAGFlow connector is mounted, `RagflowSettings` accepts an external RAGFlow URL and access key to create or bind a private dataset (built-in local Docker service orchestration has been removed).

-----

<a id="model-experience"></a>
## Model Experience

### Pure human status surface

#### What the model sees

Nothing: this client UI package registers no model tools, system-prompt sections, or `runtime-context` entries.

#### Token effect

Reading status and refreshing the document list use the owner-only Remote outside the Session model. Trial retrieval uses the active backend's configured retrieval mode (local FTS5/vector/rerank or authorized Bailian embedding/rerank under default RAGLite, or the external RAGFlow service when optionally mounted).

#### KV Cache effect

None: viewing or refreshing workspace index status in the header never alters Session messages or request headers.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Under default RAGLite, PDF citations verify immutable originals by workspace/library, path, SHA-256, and `revisionId`; when the optional remote-only RAGFlow backend is mounted, PDF page references depend on the positions returned by the external RAGFlow service and require its operator to initialize model providers before running embedding jobs.
- Image-only scanned PDF pages rely on the bundled desktop OCR runtime or valid custom `localPdfOcr` directories verified through `KnowledgeOcrSettings`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
