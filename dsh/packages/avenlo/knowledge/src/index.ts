/**
 * Avenlo workspace-scoped knowledge base Host plugin (`@deepseek-ai/dsh-avenlo-knowledge`).
 * Operates independently per workspace directory without altering shared session state or touching memory stores.
 * @module @deepseek-ai/dsh-avenlo-knowledge
 */

export { apply, Config, name } from './raglite.ts'

export type {
  BailianRerankModel,
  BailianRerankSettings,
  CitationPreviewRequest,
  CitationPreviewResult,
  KnowledgeChunk,
  KnowledgeFileDiagnostic,
  KnowledgeFileDetail,
  KnowledgeFileEntry,
  KnowledgeFileFormat,
  KnowledgeFilePage,
  KnowledgeFileStatus,
  KnowledgeIndexDocument,
  KnowledgeLibrarySummary,
  KnowledgeLocalPdfOcrStatus,
  KnowledgeOcrCheckItem,
  KnowledgeOcrInspectionResult,
  KnowledgeOcrPage,
  KnowledgeOutlineEntry,
  KnowledgeOutlineResult,
  KnowledgeOversizedFiles,
  KnowledgePdfCitation,
  KnowledgePdfOcr,
  KnowledgeReadResult,
  KnowledgeRerankMode,
  KnowledgeSearchFilter,
  KnowledgeSearchHit,
  KnowledgeSearchResponse,
  KnowledgeStatus,
  KnowledgeStatusLibrary,
  KnowledgeStoreLimits,
  KnowledgeSyncSummary,
  KnowledgeUploadErrorCode,
  KnowledgeUploadReceipt,
  KnowledgeUploadResult,
  LocalRerankSettings,
  RagflowKnowledgeReadResult,
  RagflowKnowledgeStatus,
  RagflowConnectionState,
  RagflowRuntimeStatus,
  RagflowSource,
  WorkspaceLibraryBinding,
} from './types.ts'
export {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_INDEXED_FILES,
} from './access.ts'
export type { KnowledgeSearchOptions, KnowledgeSyncOptions } from './access.ts'
export { createRagliteLibraryManager } from './raglite/multi-access.ts'
export { createNodeRagliteEngine, RagliteWorkspaceStore } from './raglite/store.ts'
export {
  MAX_DOCUMENT_OUTLINE_ENTRIES,
  MAX_OFFICE_UNCOMPRESSED_BYTES,
  MAX_PDF_OUTLINE_DEPTH,
  MAX_PDF_OUTLINE_ENTRIES,
  PDF_OCR_REQUIRED_DIAGNOSTIC,
  buildPdfPageSectionMap,
  detectKnowledgeFormat,
  detectVisualDensePdfPage,
  extractDocumentOutline,
  extractPdfOutline,
  extractPdfPages,
  parseDocumentBytes,
  readDocumentSlice,
  yieldToEventLoop,
} from './parsers.ts'
export type {
  DetectVisualDensePdfPageOptions,
  DocumentSliceOutput,
  DocumentSliceRequest,
  ExtractPdfPagesOptions,
  ExtractedPdfPages,
  ParseDocumentOptions,
  ParsedDocumentResult,
} from './parsers.ts'
export { verifyCitationSpans } from './raglite/citations.ts'
export type { CitationSpanCheckResult } from './raglite/citations.ts'
export { locateCitationQuoteSpan, readCitationPreview } from './raglite/citation-grounding.ts'
export type { CitationPreviewDeps, CitationQuoteSpanMatch, CitationQuoteSpanOptions } from './raglite/citation-grounding.ts'
export {
  LibraryFolderWatcher,
  createLinkedFolderLibraryHandlers,
  linkedFolderTag,
  linkedLogicalPrefix,
  purgeLinkedFolderDocuments,
  readLinkedFolderState,
  resolveLinkedDiskFile,
  syncLinkedFolder,
  validateLinkedFolderPath,
} from './raglite/folder-watcher.ts'
export type {
  LibraryFolderWatcherOptions,
  LinkedFolderControllerDeps,
  LinkedFolderEntryState,
  LinkedFolderStoreTarget,
  LinkedFolderSyncResult,
  ValidateLinkedFolderOptions,
} from './raglite/folder-watcher.ts'
export {
  prepareKnowledgeChunk,
  rankKnowledgeChunks,
  rankPreparedKnowledgeChunks,
  tokenizeKnowledgeText,
} from './bm25.ts'
export type { PreparedKnowledgeChunk, RankedKnowledgeItem } from './bm25.ts'
export {
  assertRealpathInsideWorkspace,
  canonicalWorkspaceRoot,
  computeWorkspaceHash,
  resolveAgentWorkspaceRoot,
  resolveInsideWorkspace,
} from './workspace.ts'
export { MAX_WORKSPACE_STORES } from './store-lru.ts'
export { registerKnowledgeTools } from './tools.ts'
export { KnowledgeUiRemote, UNAVAILABLE_RAGFLOW_RUNTIME_STATUS } from './remote.ts'
export { emitKnowledgeRevisionChanged } from './events.ts'
export type { KnowledgeRevisionChangedPayload } from './events.ts'
export {
  DEFAULT_LOCAL_EMBEDDING_DISCOVERY_TIMEOUT_MS,
  DEFAULT_LOCAL_EMBEDDING_TARGETS,
  discoverLocalEmbeddingEndpoints,
  isLikelyEmbeddingModel,
  rankEmbeddingModels,
} from './local-embedding-discovery.ts'
export type {
  DiscoverLocalEmbeddingOptions,
  LocalEmbeddingCandidate,
  LocalEmbeddingDiscoveryFetch,
  LocalEmbeddingDiscoveryResult,
  LocalEmbeddingProbeNoEmbeddingModel,
  LocalEmbeddingProbeOutcome,
  LocalEmbeddingProbeReady,
  LocalEmbeddingProbeTarget,
  LocalEmbeddingProbeUnreachable,
  LocalEmbeddingRuntimeKind,
} from './local-embedding-discovery.ts'
export {
  DEFAULT_EMBEDDING_PROBE_TIMEOUT_MS,
  MAX_EMBEDDING_PROBE_TIMEOUT_MS,
  normalizeEmbeddingProbeEndpoint,
  redactEmbeddingProbeSecrets,
  testEmbeddingConnection,
} from './embedding-probe.ts'
export type {
  EmbeddingProbeFailure,
  EmbeddingProbeFetch,
  EmbeddingProbeRequest,
  EmbeddingProbeResult,
  EmbeddingProbeSuccess,
  TestEmbeddingConnectionOptions,
} from './embedding-probe.ts'
