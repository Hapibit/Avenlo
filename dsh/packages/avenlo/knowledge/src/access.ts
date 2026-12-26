import type { SessionMemoryLens } from './memory-lens.ts'
import type { DocumentSliceRequest } from './parsers.ts'
import type {
  KnowledgeFileFormat, KnowledgeFilePage, KnowledgeLibrarySummary, KnowledgeOutlineResult, KnowledgeReadResult,
  KnowledgeSearchResponse, KnowledgeStatus, KnowledgeSyncSummary, KnowledgeUploadReceipt, RagflowKnowledgeReadResult,
  RagflowSource, WorkspaceLibraryBinding,
} from './types.ts'
import type { WorkspaceKnowledgeUpload } from './upload.ts'

/** Default maximum file byte size eligible for knowledge base indexing (100 MiB). */
export const DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024

/** Default maximum number of candidate files indexed per workspace scan. */
export const DEFAULT_MAX_INDEXED_FILES = 2_000

/** Options for knowledge index synchronization. */
export interface KnowledgeSyncOptions {
  /** Optional relative paths inside the workspace to sync selectively; omitted scans the full workspace. */
  readonly paths?: readonly string[]
  /** Optional attached library filter when multiple RAGLite libraries are mounted. */
  readonly libraryId?: string
  /** Cancellation signal propagated from tool execution or Host disposal. */
  readonly signal?: AbortSignal
  /** Recheck registered workspace identity before scanning and committing under the file lock. */
  readonly validateWorkspace?: () => Promise<void>
  /** Whether to rewrite `lastSyncedAt` when the scan finds no content changes. Defaults to `true`. */
  readonly touch?: boolean
  /** Retry unresolved or incomplete OCR for these source bytes. Automatic search synchronization opts out. Defaults to `true`. */
  readonly retryFailedOcr?: boolean
}

/** Options for workspace or library knowledge search. */
export interface KnowledgeSearchOptions {
  /** Maximum number of ranked hits to return (`1..20`, default `6`). */
  readonly topK?: number
  /** Optional relative directory or file prefix confining candidate files. */
  readonly pathPrefix?: string
  /** Optional attached library identifier restricting search scope. */
  readonly libraryId?: string
  /** Optional allowlist of document format families restricting candidate files. */
  readonly formats?: readonly KnowledgeFileFormat[]
  /** Whether to incrementally synchronize the workspace before searching. Defaults to `true`. */
  readonly autoSync?: boolean
  /** Cancellation signal propagated from tool execution or Host disposal. */
  readonly signal?: AbortSignal
  /** Caller-supplied proof that the workspace remains accessible for synchronization. */
  readonly validateWorkspace?: () => Promise<void>
}

/** Operations available to the owner Remote and root Agent tools. */
export interface WorkspaceKnowledgeAccess {
  status(signal?: AbortSignal): Promise<KnowledgeStatus>
  watchStatus(signal: AbortSignal): AsyncIterable<KnowledgeStatus>
  sync(options?: KnowledgeSyncOptions): Promise<KnowledgeSyncSummary>
  files(offset: number, limit: number, signal?: AbortSignal): Promise<KnowledgeFilePage>
  search(query: string, options?: KnowledgeSearchOptions): Promise<KnowledgeSearchResponse>
  importOriginal(upload: WorkspaceKnowledgeUpload): Promise<KnowledgeUploadReceipt>
  /** Open an authorized, immutable original (current or retained historical revision). */
  original?(
    path: string, sha256: string, signal?: AbortSignal, revisionId?: string, libraryId?: string,
  ): Promise<{ bytes: Uint8Array; format: KnowledgeFileFormat }>
  /** Remove the current original and revoke access to all its older references. */
  removeOriginal?(
    path: string, expectedSha256: string, signal?: AbortSignal, validateWorkspace?: () => Promise<void>, expectedRevisionId?: string,
    libraryId?: string,
  ): Promise<void>
  /** Read lightweight logical path and current revision references without paginated manifest reloads. */
  indexedFileRefs?(signal?: AbortSignal): Promise<ReadonlyMap<string, { readonly sha256: string; readonly revisionId: string }>>
  /** Batch-import multiple uploads atomically with a single manifest sort, commit, and status notification. */
  importOriginalsBatch?(
    uploads: readonly (WorkspaceKnowledgeUpload | (() => WorkspaceKnowledgeUpload | Promise<WorkspaceKnowledgeUpload>))[],
    signal?: AbortSignal,
  ): Promise<readonly KnowledgeUploadReceipt[]>
  /** Batch-remove multiple current revisions atomically with a single manifest commit and status notification. */
  removeOriginalsBatch?(
    items: readonly { readonly path: string; readonly expectedSha256: string; readonly expectedRevisionId?: string }[],
    signal?: AbortSignal,
    validateWorkspace?: () => Promise<void>,
  ): Promise<void>
  /** Read the active publications after a multi-source lookup to exclude late revocations. */
  currentRevisionIds?(signal?: AbortSignal, libraryId?: string): Promise<ReadonlySet<string>>
  read?(
    path: string,
    slice?: DocumentSliceRequest & { readonly expectedSha256?: string; readonly expectedRevisionId?: string; readonly libraryId?: string },
    signal?: AbortSignal,
  ): Promise<KnowledgeReadResult>
  /** Extract a bounded structural outline (PDF TOC, Markdown headings, slides, or worksheets) for a document. */
  outline?(
    path: string,
    options?: { readonly libraryId?: string },
    signal?: AbortSignal,
  ): Promise<KnowledgeOutlineResult>
  readCitation?(source: RagflowSource, signal: AbortSignal, validate: () => Promise<void>): Promise<RagflowKnowledgeReadResult>
  /** Release any background workers or listeners held for this workspace. */
  close?(): Promise<void> | void
}

export type { SessionMemoryLens as KnowledgeMemoryLens }

/** Optional privacy-lens scoping when checking whether a library is attached to a workspace. */
export interface IsLibraryAttachedOptions {
  readonly lens?: SessionMemoryLens | undefined
  readonly allowGlobalAutoAttach?: boolean | undefined
}

/** Optional standalone named library manager exposed by backends supporting multi-library mounting. */
export interface KnowledgeLibraryAccessManager {
  listLibraries(signal?: AbortSignal): Promise<readonly KnowledgeLibrarySummary[]>
  createLibrary(name: string, signal?: AbortSignal): Promise<KnowledgeLibrarySummary>
  renameLibrary(libraryId: string, name: string, signal?: AbortSignal): Promise<KnowledgeLibrarySummary>
  deleteLibrary(libraryId: string, signal?: AbortSignal): Promise<void>
  workspaceLibraries(
    workspaceId: string, workspaceRoot?: string, workspaceTitle?: string, signal?: AbortSignal,
  ): Promise<WorkspaceLibraryBinding>
  setWorkspaceLibraries(
    workspaceId: string, attachedLibraryIds: readonly string[], defaultLibraryId: string | null,
    workspaceRoot?: string, workspaceTitle?: string, signal?: AbortSignal,
  ): Promise<WorkspaceLibraryBinding>
  forLibrary(
    libraryId: string, consentWorkspace?: { readonly root: string; readonly hash: string; readonly workspaceId: string },
    signal?: AbortSignal,
  ): Promise<{ readonly store: WorkspaceKnowledgeAccess; readonly name: string }>
  isLibraryAttached(
    workspaceId: string, workspaceRoot: string, workspaceTitle: string | undefined, libraryId: string,
    signal?: AbortSignal, options?: IsLibraryAttachedOptions,
  ): Promise<boolean>
  listLinkedFolders?(libraryId: string, signal?: AbortSignal): Promise<readonly string[]>
  linkLibraryFolder?(libraryId: string, folderPath: string, signal?: AbortSignal): Promise<readonly string[]>
  unlinkLibraryFolder?(libraryId: string, folderPath: string, signal?: AbortSignal): Promise<readonly string[]>
  syncLinkedFolders?(libraryId: string, signal?: AbortSignal): Promise<void>
  resolveLibraryStorage?(
    libraryId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly libraryDir: string; readonly linkedFolders: readonly string[] } | undefined>
}

/** Provide access using the workspace identity captured for the current request. */
export interface WorkspaceKnowledgeAccessManager {
  forCanonicalWorkspace(
    root: string,
    hash: string,
    workspaceId?: string,
    workspaceTitle?: string,
    options?: { readonly lens?: SessionMemoryLens },
  ): WorkspaceKnowledgeAccess
  /** Provide a workspace-free view over all existing global RAGLite libraries. */
  forGlobal?(): WorkspaceKnowledgeAccess
  readonly libraries?: KnowledgeLibraryAccessManager
  evictWorkspace?(workspaceId: string): void
  pruneUnregistered?(): void
  close?(): Promise<void> | void
}
