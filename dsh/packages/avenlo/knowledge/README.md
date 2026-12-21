---
description: "Avenlo workspace knowledge base with built-in native node:sqlite FTS5/vector indexing, immutable originals, and optional remote RAGFlow backend."
kind: "package-bundle"
---

# @deepseek-ai/dsh-avenlo-knowledge

English | [中文](README.zh.md)

## Summary

The knowledge bundle activates workspace indexing and settings UI together. Default Web and Desktop profiles select `./raglite` ([cordis.patch.yml](cordis.patch.yml)), backed by native `node:sqlite` FTS5 and vector RRF fusion on a resident Worker pool. Each registered workspace keeps immutable originals, verified PDF physical-page links, versioned replacement and revocation, and adjacent supporting chunks without external CPython or DuckDB binaries.

Remote-only `./ragflow` connects to an external RAGFlow service. Removing an original revokes its page links. [Source and licenses](THIRD_PARTY_NOTICES.md)

## Table of Contents

- [Workspace scoping, caching, and self-healing](#workspace-scoping-caching-and-self-healing)
- [Multi-format and PDF extraction](#multi-format-and-pdf-extraction)
- [Source reuse](#source-reuse)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="workspace-scoping-caching-and-self-healing"></a>
## Workspace scoping, caching, and self-healing

In default `./raglite` mode, each registered workspace maintains a private Host-owned `raglite-sqlite-v1.sqlite` (FTS5 + Float32 vectors) and immutable revision slots via the resident Worker pool (`node:sqlite`), evicting least-recently-used stores beyond 16 entries. Each Worker also maintains a bounded LRU dense vector matrix cache (`8` entries / `32 MiB`) invalidated on revision replacements, removals, or database closure, and honors cooperative read cancellation via `SharedArrayBuffer`. Multi-library mounting (`KnowledgeLibraryAccessManager` in `src/access.ts` and `src/raglite/multi-access.ts`, exposed via `avenloKnowledge` Remote methods `listLibraries`, `createLibrary`, `renameLibrary`, `deleteLibrary`, `workspaceLibraries`, and `setWorkspaceLibraries`) lets owners attach standalone named RAGLite libraries to any workspace (with a designated `defaultLibraryId`), query across all libraries in workspace-free `forGlobal()` mode, and merge results via score-floored reciprocal rank fusion (`fuseMultiLibraryHits`). Session privacy lenses (`readSessionMemoryLens` / `resolveEffectiveMemoryLens` in `src/memory-lens.ts`) enforce strict isolation across manifests (`avenlo-knowledge:manifest`), model tools, `avenloKnowledge` session RPCs, `isLibraryAttached`, and `/api/avenlo/knowledge/original`: `incognito` returns an empty manifest, routes all backends (including bound workspaces and `./ragflow`) to `EMPTY_ISOLATED_KNOWLEDGE_STORE`, and rejects session-scoped original downloads with HTTP `403`, while `workspace` disables `forGlobal()` fallback and filters `mode: 'custom'` bindings in memory to workspace-exclusive libraries without mutating persisted `registry.json` bindings.

Optional cross-encoder reranking (`src/rerank.ts`, live `Config` fields `rerankMode`: `'off' | 'local' | 'bailian'`, `localRerank`, and `bailianRerank`) scores bounded RRF candidates via a loopback local rerank endpoint (`resolveLocalRerankConfig` / `createLocalRerankProvider`) or workspace-consented Beijing/Singapore Alibaba Bailian rerank endpoints (`createBailianRerankProvider`), clamping passages to `2,000` chars under a hard `RERANK_TIMEOUT_MS` (`3,500 ms`) budget and degrading cleanly back to RRF (`rerankDegraded: true`) on timeout or upstream error. For verifying embedding endpoints from Settings, `testEmbeddingConnection` (`src/embedding-probe.ts`, exposed on both the package entry and `avenloKnowledge` Remote) performs an SSRF- and credential-safe probe (`redirect: 'error'`, `credentials: 'omit'`, timeout `<= 8,000 ms`, secret redaction via `redactEmbeddingProbeSecrets`) returning vector `dimensions` and `latencyMs`.

When the optional `./ragflow` connector is mounted, Settings → Knowledge Base accepts an external RAGFlow URL and API key bound to the normalized address (or `RAGFLOW_BASE_URL` and `RAGFLOW_API_KEY`). Built-in local Docker orchestration and its settings UI buttons have been removed; legacy runtime lifecycle RPCs return an unavailable status while operators connect directly to external services.

<a id="multi-format-and-pdf-extraction"></a>
## Multi-format and PDF extraction

Local ingestion parses PDF, DOCX, PPTX, XLSX, CSV/TSV, Markdown, and text files inside canonical workspace boundaries, enforcing both OOXML archive inflation limits (`MAX_OFFICE_UNCOMPRESSED_BYTES`) and XML nesting depth caps (`MAX_OFFICE_XML_DEPTH = 64`), with optional page-level local OCR when configured for image-only PDFs. PDF ingestion extracts native `pdfjs` bookmark outlines (`extractPdfOutline`, `extractDocumentOutline`, `buildPdfPageSectionMap`) into chunk `section` metadata to drive BM25F section weighting (`section: 2.0`), flags visual-dense pages (`detectVisualDensePdfPage`, `visualHint`), and validates inline citation spans in linear time (`verifyCitationSpans` in `src/raglite/citations.ts`). Under default `./raglite`, uploaded originals are tracked under logical `.avenlo/knowledge/` paths with immutable revision IDs, SHA-256 verification, version updates, removal revocation, and physical PDF page preview.

<a id="source-reuse"></a>
## Source reuse

The default `./raglite` entry runs on native `node:sqlite` FTS5 + dense vector RRF + resident Worker pool (`lib/index-worker.js`) with zero CPython or DuckDB subprocesses, and `./ragflow` implements pure remote RAGFlow API integration; see [third-party notices](THIRD_PARTY_NOTICES.md).

-----

<a id="model-experience"></a>
## Model Experience

### On-demand retrieval and citation tools

#### What the model sees

Root Sessions register `avenlo_kb_search`, `avenlo_kb_read`, and `avenlo_kb_outline` with `{ eager: true }` plus `avenlo_kb_status` and `avenlo_kb_sync` as deferred tools through optional `ctx.avenloToolDeferral` (under default `strictEagerAllowlist: true`, they activate on demand via `avenlo_tools_search` or plain-language prewarm unless explicitly listed in `eagerTools` or `strictEagerAllowlist: false`). Under default `./raglite`, `avenlo_kb_outline` returns document heading/TOC structure before deep reads, while `avenlo_kb_search` and `avenlo_kb_read` return verified source excerpts bound to logical `.avenlo/knowledge/` paths, SHA-256 digests, UUIDv4 `revisionId` values, physical PDF page numbers or sheet/line coordinates, adjacent `supportingHits` when compound rules or exceptions span neighboring chunks, and deterministic span checks (`queryTokenGrounding` when queries contain numbers/clauses and `citationVerification` when `verify_claim` is passed to `avenlo_kb_read`); `avenloKnowledgeCitations` metadata drives PDF page preview without entering prompt text. Remote-only `./ragflow` returns dataset-scoped `documentId` and `chunkId` citations with service-reported PDF pages.

#### Token effect

Queries return a bounded JSON payload (capped at `32 KiB`, with `4,000`-character evidence pages and `nextOffsetChars` continuation in `avenlo_kb_read`) so unqueried workspace files consume zero context tokens; answer generation and speech stay on the conversation's selected models. Under default `./raglite`, embeddings run either locally via an Ollama or OpenAI-compatible loopback endpoint (`127.0.0.1`, `localhost`, or `[::1]`), through explicitly workspace-authorized Beijing or Singapore Alibaba Bailian (`text-embedding-v4` / `qwen3.7-text-embedding`), or not at all in lexical-only mode (`node:sqlite` FTS5); under remote-only `./ragflow`, embedding jobs execute on the external RAGFlow service.

#### KV Cache effect

The package registers no dynamic system-prompt sections and mutates no historical messages, preserving existing request prefixes across steps; tool schemas stay stable for the lifetime of the root Agent unless the plugin itself is loaded or unloaded.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Settings → Knowledge Base configures optional custom local scanned PDF OCR runtime and PP-OCRv5 model directories (`localPdfOcr` live Host config) for `./raglite`; on Windows (`win-x64`) desktop installations, a verified CPU OCR runtime (`mupdf`, `ppu-paddle-ocr`, `onnxruntime`, `ppu-ocv`, `@napi-rs/canvas`, `@techstark/opencv-js`) and PP-OCRv5 models are bundled under `resources/runtime/ocr` (`AVENLO_BUNDLED_OCR_DIR`) and active automatically out of the box, while standalone/custom deployments without those paths mark image-only PDF pages `ocr_required` until valid directories are provided.
- Dense vector retrieval in default `./raglite` performs an exact Float32 cosine scan over active workspace chunks rather than an approximate ANN index; each Worker caches contiguous vector matrices up to `8` entries / `32 MiB` and streams directly from SQLite when a workspace's vector table exceeds `32 MiB`.
- When using the optional remote-only `./ragflow` backend, configure the Alibaba Bailian provider inside the external RAGFlow service before creating a `text-embedding-v4@Tongyi-Qianwen` dataset (the RAGFlow API key and Bailian credential belong to separate services), note that `./ragflow` citations identify remote chunks without local SHA-256/revision slots, and see the [capacity guide](../../../scripts/verify-avenlo-ragflow-capacity.md) for live and simulated external dataset verification.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Build the Host and Client, then run `pnpm pack` in this package. Give that archive to [the portable pack script](../../../scripts/pack-avenlo-knowledge-plugin.mjs) with `--host-tarball` and `--output-directory`. The resulting archive includes the Client, self-contained `lib/index-worker.js`, and production dependencies for the build platform. It uses the matching DSH installation for the declared peers. Install it from the Plugins page in a profile whose installation does not already provide this bundle. Avenlo includes the bundle and exposes its activation switch on the same page. The [capacity verification](../../../scripts/verify-avenlo-ragflow-capacity.md) documents external RAGFlow test-backend requirements.

For desktop packaging (`app.asar`), `lib/index-worker.js` and `assets/local-pdf-ocr.mjs` are unpacked into `app.asar.unpacked` so Node `worker_threads` and OCR subprocesses execute directly outside the archive without external Python or DuckDB binaries.

</details>
