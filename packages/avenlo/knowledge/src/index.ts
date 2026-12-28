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
export type { KnowledgeSearchOptions, KnowledgeSyncOptions } from './access.ts'
export type {
  DetectVisualDensePdfPageOptions,
  DocumentSliceOutput,
  DocumentSliceRequest,
  ExtractPdfPagesOptions,
  ExtractedPdfPages,
  ParseDocumentOptions,
  ParsedDocumentResult,
} from './parsers.ts'
export type { CitationSpanCheckResult } from './raglite/citations.ts'
export type { CitationPreviewDeps, CitationQuoteSpanMatch, CitationQuoteSpanOptions } from './raglite/citation-grounding.ts'
export type {
  LibraryFolderWatcherOptions,
  LinkedFolderControllerDeps,
  LinkedFolderEntryState,
  LinkedFolderStoreTarget,
  LinkedFolderSyncResult,
  ValidateLinkedFolderOptions,
} from './raglite/folder-watcher.ts'
export type { PreparedKnowledgeChunk, RankedKnowledgeItem } from './bm25.ts'
export { KnowledgeUiRemote } from './remote.ts'
export {
  DEFAULT_KB_EXCERPT_TTL_MS,
  KbTurnCoordinator,
  MAX_KB_COORDINATED_SESSIONS,
  MAX_KB_EXCERPT_CHARS,
  MAX_KB_EXCERPTS_PER_SESSION,
  normalizeKbCoordinationText,
  type KbTurnCoordinationService,
  type KbTurnCoordinatorOptions,
} from './turn-coordination.ts'
export type { KnowledgeRevisionChangedPayload } from './events.ts'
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
export type {
  EmbeddingProbeFailure,
  EmbeddingProbeFetch,
  EmbeddingProbeRequest,
  EmbeddingProbeResult,
  EmbeddingProbeSuccess,
  TestEmbeddingConnectionOptions,
} from './embedding-probe.ts'
