import type { DocumentSliceRequest } from './parsers.ts'
import type { KnowledgeSearchOptions, KnowledgeSyncOptions } from './store.ts'
import type {
  KnowledgeFileFormat, KnowledgeFilePage, KnowledgeLibrarySummary, KnowledgeOutlineResult, KnowledgeReadResult,
  KnowledgeSearchResponse, KnowledgeStatus, KnowledgeSyncSummary, KnowledgeUploadReceipt, RagflowKnowledgeReadResult,
  RagflowSource, WorkspaceLibraryBinding,
} from './types.ts'
import type { WorkspaceKnowledgeUpload } from './upload.ts'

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
    workspaceId: string, workspaceRoot: string, workspaceTitle: string | undefined, libraryId: string, signal?: AbortSignal,
  ): Promise<boolean>
}

/** Provide access using the workspace identity captured for the current request. */
export interface WorkspaceKnowledgeAccessManager {
  forCanonicalWorkspace(root: string, hash: string, workspaceId?: string, workspaceTitle?: string): WorkspaceKnowledgeAccess
  /** Provide a workspace-free view over all existing global RAGLite libraries. */
  forGlobal?(): WorkspaceKnowledgeAccess
  readonly libraries?: KnowledgeLibraryAccessManager
  evictWorkspace?(workspaceId: string): void
  pruneUnregistered?(): void
  close?(): Promise<void> | void
}
