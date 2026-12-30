/**
 * Public types and durable index schema for `@deepseek-ai/dsh-avenlo-knowledge`.
 * @module @deepseek-ai/dsh-avenlo-knowledge/types
 */

/** Verified regions for the shared DashScope API endpoints. */
export const BAILIAN_EMBEDDING_REGIONS = ['beijing', 'singapore'] as const

/** Text embedding models available at both supported endpoints. */
export const BAILIAN_EMBEDDING_MODELS = ['text-embedding-v4', 'qwen3.7-text-embedding'] as const

/** Host profile's explicit retrieval provider choice exposed in client settings. */
export const KNOWLEDGE_EMBEDDING_MODES = ['lexical', 'local', 'bailian'] as const

/** Retrieval provider choice saved in the Host profile and rendered by client settings. */
export type KnowledgeEmbeddingMode = typeof KNOWLEDGE_EMBEDDING_MODES[number]

/** Host-side retrieval provider choices, including built-in offline ONNX embeddings. */
export const KNOWLEDGE_HOST_EMBEDDING_MODES = ['lexical', 'local', 'builtin-local', 'bailian'] as const

/** Host-side retrieval provider choice (superset of UI-selectable modes). */
export type KnowledgeHostEmbeddingMode = typeof KNOWLEDGE_HOST_EMBEDDING_MODES[number]

/** Persisted consent to use Bailian on the selected registered workspace. */
export interface BailianEmbeddingSettings {
  readonly region: typeof BAILIAN_EMBEDDING_REGIONS[number]
  readonly model: typeof BAILIAN_EMBEDDING_MODELS[number]
  readonly workspaceIds: readonly string[]
}

/** Supported optional rerank provider modes for workspace retrieval. */
export const KNOWLEDGE_RERANK_MODES = ['off', 'local', 'bailian'] as const

/** Optional rerank provider mode saved in the Host profile. */
export type KnowledgeRerankMode = typeof KNOWLEDGE_RERANK_MODES[number]

/** Supported DashScope rerank models with verified endpoint protocols. */
export const BAILIAN_RERANK_MODELS = ['qwen3-rerank', 'gte-rerank-v2'] as const

/** DashScope rerank model identifier. */
export type BailianRerankModel = typeof BAILIAN_RERANK_MODELS[number]

/** Loopback endpoint and model configuration for optional local reranking. */
export interface LocalRerankSettings {
  readonly endpoint: string
  readonly model: string
}

/** Explicit workspace-scoped consent to send queries and `.avenlo/knowledge/` candidates to Bailian reranking. */
export interface BailianRerankSettings {
  readonly region: typeof BAILIAN_EMBEDDING_REGIONS[number]
  readonly model: BailianRerankModel
  readonly workspaceIds: readonly string[]
}

/** Supported document format families extracted by the workspace knowledge base. */
export type KnowledgeFileFormat = 'pdf' | 'docx' | 'pptx' | 'xlsx' | 'csv' | 'tsv' | 'text'

/** Extraction and indexing status recorded per workspace file. */
export type KnowledgeFileStatus = 'indexed' | 'ocr_required' | 'unsupported' | 'error'

/** Recognized text attributed to a single original PDF page. */
export interface KnowledgeOcrPage {
  readonly page: number
  readonly text: string
}

/** OCR provider for pages where PDF text extraction produced no text. */
export interface KnowledgePdfOcr {
  /** Stable identifier for the provider and recognition settings. */
  readonly key: string
  /**
   * @param bytes - Original PDF bytes, borrowed read-only.
   * @param pages - Exact 1-based page numbers requiring recognition.
   * @param signal - Cancellation for the owning index operation.
   * @returns Successful recognitions, which may omit unreadable pages.
   */
  recognizePages(bytes: Uint8Array, pages: readonly number[], signal?: AbortSignal): Promise<readonly KnowledgeOcrPage[]>
}

/** One bounded text chunk with exact page, section, or line-range citation metadata. */
export interface KnowledgeChunk {
  /** 1-based page or slide number for paginated formats (PDF, PPTX). */
  readonly page?: number
  /** Heading, worksheet name, or slide title when available. */
  readonly section?: string
  /** First-row column header of an enclosing table when this chunk continues a multi-chunk table. */
  readonly tableHeader?: string
  /** 1-based starting line, paragraph, or row number. */
  readonly startLine?: number
  /** 1-based ending line, paragraph, or row number (inclusive). */
  readonly endLine?: number
  /** Extracted plain-text body of the chunk. */
  readonly text: string
}

/** Single hierarchical outline entry extracted from a document (PDF TOC, Markdown heading, slide title, or worksheet). */
export interface KnowledgeOutlineEntry {
  /** Heading, bookmark, slide title, or worksheet name. */
  readonly title: string
  /** 1-based structural nesting depth (`1` for top-level chapters, slides, or sheets). */
  readonly level: number
  /** 1-based page or slide number when applicable (PDF, PPTX). */
  readonly page?: number
  /** 1-based starting line or paragraph number when applicable (Markdown, DOCX). */
  readonly startLine?: number
  /** 1-based ending line or paragraph number (inclusive) when applicable. */
  readonly endLine?: number
  /** Exact worksheet name when applicable (XLSX). */
  readonly sheet?: string
}

/** Bounded structural outline returned by `extractDocumentOutline` and `avenlo_kb_outline`. */
export interface KnowledgeOutlineResult {
  /** Owning independent library identifier when resolved from a RAGLite library. */
  readonly libraryId?: string
  /** Owning independent library display name when available. */
  readonly libraryName?: string
  /** Forward-slash document path relative to the workspace or library. */
  readonly path: string
  /** Detected document format family. */
  readonly format: KnowledgeFileFormat
  /** Ordered outline entries capped to the configured bound. */
  readonly entries: readonly KnowledgeOutlineEntry[]
  /** Present and `true` when additional entries were omitted due to the entry cap. */
  readonly truncated?: boolean
  /** Total number of outline entries discovered prior to truncation. */
  readonly totalEntries: number
}

/** Durable per-file record stored in a workspace's `index.json`. */
export interface KnowledgeFileEntry {
  /** Forward-slash path relative to the canonical workspace root. */
  readonly relativePath: string
  /** Detected format family (or `'text'` fallback when unsupported). */
  readonly format: KnowledgeFileFormat
  /** File byte size observed at indexing time. */
  readonly size: number
  /** File modification time in milliseconds observed at indexing time. */
  readonly mtimeMs: number
  /** File metadata change time in milliseconds observed at indexing time. */
  readonly ctimeMs?: number
  /** Lowercase hex SHA-256 digest of the raw file bytes at indexing time. */
  readonly sha256: string
  /** Extraction outcome status. */
  readonly status: KnowledgeFileStatus
  /** Human-readable extraction diagnostic, including partial OCR. */
  readonly diagnostic?: string
  /** 1-based PDF page numbers without native or recognized text. */
  readonly blankPages?: readonly number[]
  /** Identity of the OCR provider attempted for this indexed source revision. */
  readonly ocrKey?: string
  /** Verified per-page OCR text for this indexed source revision. */
  readonly ocrPages?: readonly KnowledgeOcrPage[]
  /** Extracted chunks (`[]` when `status` is not `'indexed'`). */
  readonly chunks: readonly KnowledgeChunk[]
}

/** Files observed above the byte limit, with any legacy count-only scan kept separately. */
export interface KnowledgeOversizedFiles {
  /** Relative file path and observed byte size for each skipped file. */
  readonly sizes: Readonly<Record<string, number>>
  /** Older scan count whose individual paths were never recorded. */
  readonly legacyCount?: number
}

/** Top-level JSON document persisted at `$DSH_HOME/avenlo/knowledge/<workspaceHash>/index.json`. */
export interface KnowledgeIndexDocument {
  /** Schema version (`1`). */
  readonly version: 1
  /** Canonical filesystem path of the owning workspace folder. */
  readonly workspaceRoot: string
  /** First 24 hex chars of `sha256(workspaceRoot)`. */
  readonly workspaceHash: string
  /** ISO-8601 UTC timestamp of the latest completed sync, or `null` before first sync. */
  readonly lastSyncedAt: string | null
  /** Count of supported workspace files skipped because their byte size exceeded `maxFileBytes`. */
  readonly skippedLargeFiles?: number
  /** Per-path oversized metadata when a newer scan has recorded it. */
  readonly oversizedFiles?: KnowledgeOversizedFiles
  /** Map from POSIX `relativePath` to its durable file entry. */
  readonly files: Readonly<Record<string, KnowledgeFileEntry>>
  /** Escape-free identity of the local embedding config for this committed generation. */
  readonly embeddingModel?: string
}

/** One file's extraction metadata, without text or search corpus data. */
export interface KnowledgeFileDetail {
  /** Owning independent RAGLite library identifier when managed as a library. */
  readonly libraryId?: string
  /** Owning library display name when managed as a library. */
  readonly libraryName?: string
  /** Publication identity, renewed even when a removed file is uploaded with identical bytes. */
  readonly revisionId?: string
  /** Hash of the original the owner may explicitly replace or remove. */
  readonly sha256?: string
  /** POSIX path relative to the registered workspace directory. */
  readonly path: string
  /** ID of a document managed by the workspace's explicit RAGFlow dataset. */
  readonly ragflowDocumentId?: string
  /** Detected source format. */
  readonly format: KnowledgeFileFormat
  /** Observed byte size. */
  readonly size: number
  /** Extraction or size-limit outcome. */
  readonly status: KnowledgeFileStatus | 'oversize' | 'pending' | 'processing' | 'cancelled'
  /** Number of searchable text chunks. */
  readonly chunkCount: number
  /** Embedding model identity recorded when dense vectors were committed for this file. */
  readonly embeddingModelKey?: string
  /** Parser diagnostic, when recorded. */
  readonly diagnostic?: string
  /** 1-based PDF pages with no extracted text, when recorded. */
  readonly blankPages?: readonly number[]
}

/** Receipt for an original saved inside the selected registered workspace. */
export interface KnowledgeUploadReceipt {
  readonly path: string
  readonly size: number
  /** The original is saved, but the selected Bailian vector operation failed. */
  readonly bailianEmbeddingFailed?: true
  /** Committed diagnostics for these bytes, or `null` when indexing is incomplete. */
  readonly file: KnowledgeFileDetail | null
  /** Whether the preserved original was submitted to the configured RAGFlow dataset. */
  readonly ragflow?: {
    readonly state: 'submitted' | 'upload_failed' | 'parse_not_started' | 'name_conflict'
    readonly documentId?: string
    readonly message?: string
  }
}

/** Expected failures of the workspace upload operation. */
export type KnowledgeUploadErrorCode = 'knowledge/workspace-unavailable' | 'knowledge/invalid-name'
  | 'knowledge/unsupported-format' | 'knowledge/file-too-large' | 'knowledge/empty-file'
  | 'knowledge/name-conflict' | 'knowledge/upload-cancelled' | 'knowledge/upload-failed'
  | 'knowledge/ragflow-unavailable' | 'knowledge/version-conflict'

/** JSON result of an authenticated binary upload into a registered workspace. */
export type KnowledgeUploadResult =
  | { readonly ok: true; readonly value: KnowledgeUploadReceipt }
  | {
    readonly ok: false
    readonly error: {
      readonly code: KnowledgeUploadErrorCode
      readonly message: string
      readonly details: Readonly<Record<string, never>>
    }
  }

/** One bounded page of sorted file details from the committed index. */
export interface KnowledgeFilePage {
  /** Number of known file paths, including oversized files. */
  readonly total: number
  /** Zero-based offset within the known paths. */
  readonly offset: number
  /** Oversize count from an older scan without per-file details. May overlap newer scoped observations. */
  readonly undocumentedOversizedCount: number
  /** Files in path order for local indexes and server order for RAGFlow datasets. */
  readonly items: readonly KnowledgeFileDetail[]
}

/** Diagnostic summary item for a non-indexed file (`ocr_required` or `error`). */
export interface KnowledgeFileDiagnostic {
  /** Forward-slash path relative to the workspace root. */
  readonly path: string
  /** Reason the file was not entered into the searchable chunk index. */
  readonly diagnostic: string
}

/** Compact metadata for an indexed workspace file. */
export interface KnowledgeIndexedFile {
  /** Owning independent library identifier when managed via RAGLite libraries. */
  readonly libraryId?: string
  /** Owning independent library display name when available. */
  readonly libraryName?: string
  /** POSIX path relative to the workspace root. */
  readonly path: string
  /** Document format recorded at indexing time. */
  readonly format: KnowledgeFileFormat
  /** Searchable chunks extracted from the file. */
  readonly chunkCount: number
}

/** Compact per-library metrics embedded inside {@link KnowledgeStatus}. */
export interface KnowledgeStatusLibrary {
  readonly id: string
  readonly name: string
  readonly indexedFileCount: number
  readonly totalChunks: number
}

/** Independent named RAGLite library summary across workspaces. */
export interface KnowledgeLibrarySummary {
  readonly id: string
  readonly name: string
  readonly fileCount: number
  readonly indexedFileCount: number
  readonly totalChunks: number
  readonly lastSyncedAt: string | null
  readonly attachedWorkspaceIds: readonly string[]
  readonly linkedFolders?: readonly string[]
}

/** Multi-library attachment and default upload target for a registered workspace. */
export interface WorkspaceLibraryBinding {
  readonly workspaceId: string
  readonly attachedLibraryIds: readonly string[]
  readonly defaultLibraryId: string | null
  readonly libraries: readonly KnowledgeLibrarySummary[]
}

/** Current index status returned by `avenlo_kb_status`. */
export interface KnowledgeStatus {
  /** This workspace uses the embedded revision-aware RAGLite backend. */
  readonly raglite?: true
  /** The active RAGFlow connection and dataset status for this workspace. */
  readonly ragflow?: RagflowKnowledgeStatus
  /** Canonical directory path of the workspace. */
  readonly workspaceRoot: string
  /** Deterministic 24-character workspace hash. */
  readonly workspaceHash: string
  /** Attached independent library IDs active in this scope. */
  readonly attachedLibraryIds?: readonly string[]
  /** Default attached library ID used for uploads without an explicit target. */
  readonly defaultLibraryId?: string | null
  /** Compact metrics per attached library when multi-library mode is active. */
  readonly libraries?: readonly KnowledgeStatusLibrary[]
  /** Count of indexed files observed. RAGFlow reports the inspected-page coverage in `ragflow`. */
  readonly indexedFileCount: number
  /** Up to 12 indexed files in path order. */
  readonly indexedFiles?: readonly KnowledgeIndexedFile[]
  /** PDFs without an extractable text layer (`status === 'ocr_required'`). */
  readonly ocrRequiredFiles: readonly KnowledgeFileDiagnostic[]
  /** Files whose extraction failed or format was rejected (`status === 'error' | 'unsupported'`). */
  readonly errorFiles: readonly KnowledgeFileDiagnostic[]
  /** Count of supported workspace files skipped during the latest full scan because they exceeded `maxFileBytes`. */
  readonly skippedLargeFiles: number
  /** Total searchable chunks across all indexed files. */
  readonly totalChunks: number
  /** ISO-8601 UTC timestamp of the latest sync, or `null` if never synced. */
  readonly lastSyncedAt: string | null
}

/** Incremental synchronization report returned by `avenlo_kb_sync`. */
export interface KnowledgeSyncSummary {
  /** Connection and dataset status when refreshing RAGFlow file state. */
  readonly ragflow?: RagflowKnowledgeStatus
  /** A Bailian request failed and affected documents were committed for keyword retrieval. */
  readonly bailianEmbeddingFailed?: true
  /** Canonical directory path of the workspace. */
  readonly workspaceRoot: string
  /** Deterministic 24-character workspace hash. */
  readonly workspaceHash: string
  /** Newly indexed or recorded relative paths. */
  readonly added: readonly string[]
  /** Existing relative paths re-parsed due to content changes. */
  readonly updated: readonly string[]
  /** Previously tracked relative paths purged because they were deleted or excluded. */
  readonly removed: readonly string[]
  /** Existing tracked files retained without re-parsing because bytes were unchanged. */
  readonly unchangedCount: number
  /** Current workspace files requiring OCR (`status === 'ocr_required'`). */
  readonly ocrRequired: readonly KnowledgeFileDiagnostic[]
  /** Current workspace files with parse errors or unsupported format (`status === 'error' | 'unsupported'`). */
  readonly errors: readonly KnowledgeFileDiagnostic[]
  /** Count of supported workspace files skipped because they exceeded `maxFileBytes`. */
  readonly skippedLargeFiles: number
  /** Total indexed files after sync. */
  readonly indexedFileCount: number
  /** Up to 12 indexed files in path order after sync. */
  readonly indexedFiles?: readonly KnowledgeIndexedFile[]
  /** Total searchable chunks after sync. */
  readonly totalChunks: number
  /** ISO-8601 UTC timestamp stamped on the committed index. */
  readonly syncedAt: string
}

/** Ranked chunk hit returned by `avenlo_kb_search`. */
export interface KnowledgeSearchHit {
  /** Owning independent library identifier when searched across RAGLite libraries. */
  readonly libraryId?: string
  /** Owning independent library display name when available. */
  readonly libraryName?: string
  /** Publication identity used to reject a hit from a removed original. */
  readonly revisionId?: string
  /** Forward-slash path relative to the workspace root. */
  readonly path: string
  /** Document format family. */
  readonly format: KnowledgeFileFormat
  /** Indexed file SHA-256 digest at the time the chunk was extracted. */
  readonly sha256?: string
  /** RAGFlow source used to read the current indexed chunk directly. */
  readonly source?: RagflowSource
  /** 1-based page or slide number when applicable. */
  readonly page?: number
  /** Inclusive last PDF page when the cited RAGFlow chunk spans several pages. */
  readonly endPage?: number
  /** Present when the cited page's text was recognized by OCR. */
  readonly ocr?: true
  /** Section heading or worksheet name when applicable. */
  readonly section?: string
  /** First-row table column header inherited by continuation chunks of a multi-chunk table. */
  readonly tableHeader?: string
  /** 1-based starting line, paragraph, or row number when applicable. */
  readonly startLine?: number
  /** 1-based ending line, paragraph, or row number when applicable. */
  readonly endLine?: number
  /** Hybrid BM25 + substring score rounded to 4 decimal places. */
  readonly score: number
  /** Excerpt around the matched terms. */
  readonly snippet: string
}

/** Optional path-prefix and file-format filters for owner test retrieval. */
export interface KnowledgeSearchFilter {
  /** Optional attached library identifier restricting search scope. */
  readonly libraryId?: string
  /** Relative directory or file prefix inside the workspace (local backends only). */
  readonly pathPrefix?: string
  /** Allowed document format families restricting candidate files. */
  readonly formats?: readonly KnowledgeFileFormat[]
}

/** Search response payload returned by `avenlo_kb_search`. */
export interface KnowledgeSearchResponse {
  /** Superseded originals whose new versions are not yet searchable in this scope. */
  readonly unavailableUpdates?: readonly KnowledgeFileDiagnostic[]
  /** Adjacent passages from the same current original that supplement the independently ranked hits. */
  readonly supportingHits?: readonly KnowledgeSearchHit[]
  /** PDF locations verified against authorized original bytes for the owner UI. */
  readonly avenloKnowledgeCitations?: readonly KnowledgePdfCitation[]
  /** Bailian vector processing failed during this search; keyword results are still available. */
  readonly bailianEmbeddingFailed?: true
  /** Optional rerank model refined the top candidate order. */
  readonly reranked?: true
  /** Optional rerank timed out or failed; RRF rankings were returned without interrupting retrieval. */
  readonly rerankDegraded?: true
  /** Canonical directory path of the workspace. */
  readonly workspaceRoot: string
  /** Whether the search created or repaired the index automatically. */
  readonly autoSynced: boolean
  /** Total matching chunks counted by the local backend, or available on the RAGFlow result page. */
  readonly totalHits: number
  /** Top ranked chunk hits with source citations. */
  readonly hits: readonly KnowledgeSearchHit[]
  /** Ranking lanes that contributed candidates to this search. */
  readonly retrievalMode?: 'lexical' | 'vector' | 'hybrid'
}

/** A verified physical PDF page in one immutable workspace original. */
export interface KnowledgePdfCitation {
  readonly workspaceId: string
  readonly libraryId?: string
  readonly libraryName?: string
  readonly revisionId: string
  readonly path: string
  readonly sha256: string
  readonly page: number
  readonly format: 'pdf'
}

/** RAGFlow's connection and aggregate dataset metadata. */
export interface RagflowKnowledgeStatus {
  readonly state: 'unconfigured' | 'unbound' | 'unavailable' | 'ready'
  readonly datasetId?: string
  readonly message?: string
  readonly documentCount?: number
  readonly parsedDocumentCount?: number
  readonly embeddingModel?: string
  readonly embeddingProvider?: 'bailian' | 'other' | 'unknown'
  /** Changes when an inspected document changes ingestion state or chunk count. */
  readonly fileRevision?: string
  /** Number of file states examined to build this status snapshot. */
  readonly inspectedFileCount?: number
}

/** Owner-visible connection fields for configuring the RAGFlow backend. */
export interface RagflowConnectionState {
  readonly active: boolean
  readonly endpoint: string
  readonly keyConfigured: boolean
}

/** Service state reported by legacy managed-runtime RPCs (now remote-only). */
export interface RagflowRuntimeStatus {
  readonly state: 'unavailable' | 'missing' | 'stopped' | 'starting' | 'ready' | 'stopping' | 'failed'
  readonly endpoint?: string
  readonly message?: string
}

/** Provider-issued IDs scoped to the bound workspace dataset. */
export interface RagflowSource {
  readonly provider: 'ragflow'
  readonly documentId: string
  readonly chunkId: string
}

/** Text read from the RAGFlow index at the provider-issued citation. */
export interface RagflowKnowledgeReadResult {
  readonly path: string
  readonly source: RagflowSource
  readonly format: KnowledgeFileFormat
  readonly page?: number
  readonly endPage?: number
  readonly content: string
}

/** Exact cited slice returned by `avenlo_kb_read` with SHA-256 freshness verification. */
export interface KnowledgeReadResult {
  /** Owning independent library identifier when read from a RAGLite library. */
  readonly libraryId?: string
  /** Owning independent library display name when available. */
  readonly libraryName?: string
  /** Publication identity of the original opened for this read. */
  readonly revisionId?: string
  /** Forward-slash path relative to the workspace root. */
  readonly path: string
  /** Document format family. */
  readonly format: KnowledgeFileFormat
  /** Current SHA-256 digest of the file on disk. */
  readonly currentSha256: string
  /** Indexed SHA-256 digest recorded in `index.json`, when present. */
  readonly indexedSha256?: string
  /** `true` when the file is absent from `index.json` or its current SHA-256 differs from `indexedSha256`. */
  readonly stale: boolean
  /** Cited 1-based page/slide number when read by page. */
  readonly page?: number
  /** Present when the cited slice came from the current revision's OCR text. */
  readonly ocr?: true
  /** Cited worksheet name when read from a specific XLSX sheet. */
  readonly sheet?: string
  /** Cited 1-based starting line/row/paragraph number when read by line range. */
  readonly startLine?: number
  /** Cited 1-based ending line/row/paragraph number when read by line range. */
  readonly endLine?: number
  /** Optional lightweight caution attached when a PDF page is likely visual-dense, formula-heavy, or OCR-derived. */
  readonly visualHint?: string
  /** Extracted text of the requested page or line slice. */
  readonly content: string
}

/** Configuration fields for workspace indexing limits. */
export interface KnowledgeStoreLimits {
  /** Maximum file size in bytes eligible for indexing (defaults to 100 MiB). */
  readonly maxFileBytes?: number
  /** Target character length per text chunk (defaults to 1000). */
  readonly chunkTargetChars?: number
  /** Maximum number of candidate files indexed per workspace scan (defaults to 2000). */
  readonly maxIndexedFiles?: number
}

/** Verification status for a single whitelisted OCR dependency, model file, or engine check. */
export interface KnowledgeOcrCheckItem {
  /** Whitelisted package name, model filename, or `'PaddleOcrService'`. */
  readonly name: string
  /** Check category within the fixed whitelist. */
  readonly kind: 'package' | 'model' | 'engine'
  /** Pinned version string or verified byte-size summary. */
  readonly expected: string
  /** Verification result for this whitelisted item. */
  readonly status: 'ok' | 'missing' | 'version_mismatch' | 'corrupt' | 'failed' | 'skipped'
  /** Sanitized installed version string when `status === 'version_mismatch'` or `'ok'`. */
  readonly actual?: string
}

/** Sandboxed pre-save diagnostic report returned by `inspectLocalPdfOcr`. */
export interface KnowledgeOcrInspectionResult {
  /** True only when all 7 pinned packages, 3 PP-OCRv5 models, and CPU engine initialization succeeded. */
  readonly ready: boolean
  /** Fixed-whitelist check outcomes (never enumerates arbitrary directory files). */
  readonly items: readonly KnowledgeOcrCheckItem[]
  /** High-level failure category when inspection failed before or during initialization. */
  readonly failureReason?:
    | 'invalid_paths'
    | 'runtime_missing'
    | 'model_dir_missing'
    | 'timeout'
    | 'subprocess_crashed'
    | 'engine_init_failed'
}

/** Effective availability and source of the local CPU PP-OCRv5 runtime and model directories. */
export interface KnowledgeLocalPdfOcrStatus {
  /** Active OCR configuration source (`'custom'` override, `'bundled'` built-in desktop runtime, or `'none'`). */
  readonly source: 'custom' | 'bundled' | 'none'
  /** True when a valid built-in PP-OCRv5 runtime directory pair exists via `AVENLO_BUNDLED_OCR_DIR`. */
  readonly bundledAvailable: boolean
}

/** Supported loopback local embedding runtime protocols. */
export type LocalEmbeddingRuntimeKind = 'ollama' | 'lmstudio' | 'openai-compatible'

/** Ready embedding endpoint and model candidate validated for local vector retrieval. */
export interface LocalEmbeddingCandidate {
  /** Local server protocol that exposed this model. */
  readonly runtime: LocalEmbeddingRuntimeKind
  /** Normalized loopback `/v1/embeddings` URL validated via `resolveLocalEmbeddingConfig`. */
  readonly endpoint: string
  /** Exact trimmed model identifier advertised by the local server. */
  readonly model: string
  /** Human-readable label combining the model identifier and runtime name. */
  readonly displayName: string
}

/** Probe result for a reachable runtime that advertises at least one embedding model. */
export interface LocalEmbeddingProbeReady {
  readonly status: 'ready'
  readonly runtime: LocalEmbeddingRuntimeKind
  readonly baseUrl: string
  readonly endpoint: string
  readonly models: readonly LocalEmbeddingCandidate[]
}

/** Probe result for a reachable runtime whose advertised models include no recognized embedding model. */
export interface LocalEmbeddingProbeNoEmbeddingModel {
  readonly status: 'reachable-no-embedding-model'
  readonly runtime: LocalEmbeddingRuntimeKind
  readonly baseUrl: string
  readonly endpoint: string
  readonly discoveredModels: readonly string[]
}

/** Probe result for an unreachable, timed-out, HTTP-error, or protocol-incompatible target. */
export interface LocalEmbeddingProbeUnreachable {
  readonly status: 'unreachable'
  readonly runtime: LocalEmbeddingRuntimeKind
  readonly baseUrl: string
  readonly reason: string
}

/** Discriminated outcome of probing one loopback local embedding runtime target. */
export type LocalEmbeddingProbeOutcome =
  | LocalEmbeddingProbeReady
  | LocalEmbeddingProbeNoEmbeddingModel
  | LocalEmbeddingProbeUnreachable

/** Request parameters for testing an OpenAI-compatible embedding endpoint connection. */
export interface EmbeddingProbeRequest {
  /** Optional provider hint (`'local'`, `'bailian'`, or custom) used to resolve stored keys when omitted. */
  readonly provider?: string
  /** Base URL or explicit embeddings endpoint URL to probe. */
  readonly endpoint: string
  /** Embedding model identifier sent in the probe payload. */
  readonly model: string
  /** Optional bearer API key overriding any stored provider credential. */
  readonly apiKey?: string
}

/** Successful outcome returned by {@link testEmbeddingConnection}. */
export interface EmbeddingProbeSuccess {
  readonly ok: true
  /** Length of the returned finite numeric vector `data[0].embedding`. */
  readonly dimensions: number
  /** End-to-end probe duration in rounded milliseconds. */
  readonly latencyMs: number
  /** Normalized embeddings endpoint URL that served the probe. */
  readonly endpoint: string
  /** Trimmed embedding model identifier sent in the probe. */
  readonly model: string
}

/** Failure outcome returned by {@link testEmbeddingConnection}. */
export interface EmbeddingProbeFailure {
  readonly ok: false
  /** Elapsed time in rounded milliseconds before failure or rejection. */
  readonly latencyMs: number
  /** Sanitized, secret-redacted diagnostic message. */
  readonly error: string
}

/** Discriminated outcome of testing an embedding endpoint connection. */
export type EmbeddingProbeResult = EmbeddingProbeSuccess | EmbeddingProbeFailure

/** Request payload for quote-and-retrieve citation verification and excerpt highlighting. */
export interface CitationPreviewRequest {
  readonly libraryId?: string
  readonly workspaceId?: string
  readonly path: string
  readonly quote?: string
  readonly page?: number
  readonly startLine?: number
  readonly endLine?: number
  readonly expectedSha256?: string
}

/** Grounded citation excerpt with exact highlight offsets and live SHA-256 staleness check. */
export interface CitationPreviewResult {
  readonly found: boolean
  readonly path: string
  readonly page?: number
  readonly startLine?: number
  readonly endLine?: number
  readonly excerpt: string
  readonly highlightStart: number
  readonly highlightEnd: number
  readonly stale: boolean
  readonly currentSha256?: string
}

/** Deterministic span-level grounding check result returned by `verifyCitationSpans`. */
export interface CitationSpanCheckResult {
  /** `true` when every extracted critical value and identifier in `answerText` is supported by `evidenceTexts`. */
  readonly verified: boolean
  /** Distinct extracted values and identifiers supported by at least one evidence passage. */
  readonly matchedTokens: readonly string[]
  /** Distinct extracted values and identifiers missing from all provided evidence passages. */
  readonly unsupportedTokens: readonly string[]
  /** Present and `true` when `answerText` exceeded `MAX_KB_VERIFICATION_ANSWER_CHARS` and could not be checked in full. */
  readonly truncated?: boolean
}
