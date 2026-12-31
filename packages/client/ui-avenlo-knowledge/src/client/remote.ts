/** Type-safe client adapter over the generated `avenloKnowledge` Remote namespace. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-avenlo-knowledge/remote'
import type {
  CitationPreviewRequest,
  CitationPreviewResult,
  EmbeddingProbeRequest,
  EmbeddingProbeResult,
  KnowledgeFilePage,
  KnowledgeLibrarySummary,
  KnowledgeLocalPdfOcrStatus,
  KnowledgeOcrInspectionResult,
  KnowledgeSearchFilter,
  KnowledgeSearchResponse,
  KnowledgeStatus,
  KnowledgeSyncSummary,
  LocalEmbeddingProbeOutcome,
  WorkspaceLibraryBinding,
} from '@deepseek-ai/dsh-avenlo-knowledge/types'
import type { SettingsFormActions } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { EmbeddingSettingsState, KnowledgeProfileConfig } from './embedding-settings.ts'
import type { OcrSettingsState } from './ocr-settings.ts'
import type { RerankSettingsState } from './rerank-settings.ts'
import type { UploadWorkspaceFile } from './workspace-upload.ts'
import type { PrefillKnowledgeDraft, RenderKnowledgeOriginal } from './KnowledgeCitations.tsx'

interface RagflowConnection {
  readonly active: boolean
  readonly endpoint: string
  readonly keyConfigured: boolean
}

/** Owner operations available for optional external knowledge base settings. Credentials have no readback action. */
export interface RagflowActions {
  readonly profile: ConfigForm<KnowledgeProfileConfig>
  readonly connection: (signal?: AbortSignal) => Promise<RagflowConnection>
  readonly setKey: (endpoint: string, key: string, signal?: AbortSignal) => Promise<boolean>
  readonly create: (workspaceId: string, signal?: AbortSignal) => Promise<string>
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The active knowledge backend does not support standalone library management. */
    'knowledge/libraries-unsupported': Record<string, never>
  }
}

/** Mounted `remote.avenloKnowledge` namespace type. */
export type KnowledgeRemoteNamespace = Context['remote']['avenloKnowledge']

/** Standalone independent library & multi-library workspace binding actions. */
export interface KnowledgeLibraryActions {
  readonly listLibraries: (signal: AbortSignal) => Promise<readonly KnowledgeLibrarySummary[]>
  readonly createLibrary: (name: string, signal: AbortSignal) => Promise<KnowledgeLibrarySummary>
  readonly renameLibrary: (libraryId: string, name: string, signal: AbortSignal) => Promise<KnowledgeLibrarySummary>
  readonly deleteLibrary: (libraryId: string, signal: AbortSignal) => Promise<void>
  readonly workspaceLibraries: (workspaceId: string, signal: AbortSignal) => Promise<WorkspaceLibraryBinding>
  readonly setWorkspaceLibraries: (
    workspaceId: string,
    attachedLibraryIds: readonly string[],
    defaultLibraryId: string | null,
    signal: AbortSignal,
  ) => Promise<WorkspaceLibraryBinding>
  readonly libraryStatus: (libraryId: string, signal: AbortSignal) => Promise<KnowledgeStatus>
  readonly libraryFiles: (libraryId: string, offset: number, limit: number, signal: AbortSignal) => Promise<KnowledgeFilePage>
  readonly syncLibrary: (
    libraryId: string,
    workspaceId: string | undefined,
    signal: AbortSignal,
  ) => Promise<KnowledgeSyncSummary>
  readonly searchLibrary: (
    libraryId: string,
    query: string,
    signal: AbortSignal,
    filter?: KnowledgeSearchFilter,
    workspaceId?: string,
  ) => Promise<KnowledgeSearchResponse>
  readonly removeLibraryOriginal: (
    libraryId: string,
    path: string,
    expectedSha256: string,
    expectedRevisionId: string,
    signal: AbortSignal,
  ) => Promise<void>
  readonly listLinkedFolders?: (libraryId: string, signal: AbortSignal) => Promise<readonly string[]>
  readonly linkLibraryFolder?: (libraryId: string, folderPath: string, signal: AbortSignal) => Promise<readonly string[]>
  readonly unlinkLibraryFolder?: (libraryId: string, folderPath: string, signal: AbortSignal) => Promise<readonly string[]>
}

/** Remote reader verifying a citation excerpt and live source SHA-256 hash. */
export type ReadCitationPreview = (request: CitationPreviewRequest, signal: AbortSignal) => Promise<CitationPreviewResult>

/** Actions injected into {@link KnowledgeEntry} after `remote.avenloKnowledge` is mounted. */
export interface KnowledgeEntryInjected {
  /** Registered workspace operations that can serve a restored Session before Agent activation. */
  readonly workspaceActions?: Pick<KnowledgeEntryInjected, 'status' | 'watchStatus' | 'searchIndex' | 'sync'>
  /** Read current workspace index statistics for `sessionId`, or `null` when unassociated. */
  readonly status: (sessionId: string, signal?: AbortSignal) => Promise<KnowledgeStatus | null>
  /** Follow the current snapshot and subsequent committed indexes for the Session's workspace. */
  readonly watchStatus?: (sessionId: string, signal: AbortSignal) => AsyncIterable<KnowledgeStatus | null>
  /** Subscribe to Host reconnection for a fresh authoritative status stream. */
  readonly subscribeReset?: (refresh: () => void) => () => void
  /** Preview up to five cited matches from the committed workspace index with optional path/format filters. */
  readonly searchIndex?: (
    sessionId: string,
    query: string,
    signal: AbortSignal,
    filter?: KnowledgeSearchFilter,
  ) => Promise<KnowledgeSearchResponse>
  /** Run an incremental workspace index synchronization for `sessionId`. */
  readonly sync: (sessionId: string, signal?: AbortSignal) => Promise<KnowledgeSyncSummary>
  /** Render a verified PDF citation page from its authenticated original. */
  readonly renderOriginal?: RenderKnowledgeOriginal
  /** Verify a citation quote against its source original and detect stale indexed SHA-256. */
  readonly readCitationPreview?: ReadCitationPreview
  /** Pre-fill a lightweight follow-up draft into a Session's composer without submitting it. */
  readonly prefillDraft?: PrefillKnowledgeDraft
  /** Direct file upload into the active workspace's default attached library. */
  readonly uploadWorkspaceFile?: UploadWorkspaceFile
  /** Standalone library listing, creation, and workspace binding toggles inside the header popover. */
  readonly libraries?: Pick<KnowledgeLibraryActions, 'workspaceLibraries' | 'setWorkspaceLibraries'> & {
    readonly listLibraries?: KnowledgeLibraryActions['listLibraries']
    readonly createLibrary?: KnowledgeLibraryActions['createLibrary']
  }
  /** Open the Knowledge Base section inside application Settings. */
  readonly openSettings?: () => void
  /** Live embedding configuration mirror used to display retrieval readiness badges in the header popover. */
  readonly embeddingSettings?: HostObservable<EmbeddingSettingsState>
  /** Live local OCR configuration mirror used to display scan-recognition readiness in the header popover. */
  readonly ocrSettings?: HostObservable<OcrSettingsState>
  /** Probe active local PDF OCR source and bundled engine readiness. */
  readonly localPdfOcrStatus?: (signal: AbortSignal) => Promise<KnowledgeLocalPdfOcrStatus>
}

/** Settings actions bound to workspace IDs and the current main Session observable. */
export type KnowledgeSettingsInjected = {
  readonly ragflow?: RagflowActions
  readonly libraries?: KnowledgeLibraryActions
  readonly workspaceStatus: Unwrapped<KnowledgeRemoteNamespace['workspaceStatus']>
  readonly watchWorkspaceStatus?: KnowledgeRemoteNamespace['watchWorkspaceStatus']
  readonly syncWorkspace: Unwrapped<KnowledgeRemoteNamespace['syncWorkspace']>
  readonly searchWorkspaceIndex: (
    workspaceId: string,
    query: string,
    signal?: AbortSignal,
    filter?: KnowledgeSearchFilter,
  ) => Promise<KnowledgeSearchResponse>
  readonly workspaceFiles: Unwrapped<KnowledgeRemoteNamespace['workspaceFiles']>
  readonly uploadWorkspaceFile: UploadWorkspaceFile
  readonly removeWorkspaceOriginal?: Unwrapped<KnowledgeRemoteNamespace['removeWorkspaceOriginal']>
  readonly discoverLocalEmbeddings?: (signal: AbortSignal) => Promise<readonly LocalEmbeddingProbeOutcome[]>
  readonly testEmbeddingConnection?: (
    request: EmbeddingProbeRequest,
    signal: AbortSignal,
  ) => Promise<EmbeddingProbeResult>
  readonly inspectLocalPdfOcr?: (
    runtimeDirectory: string,
    modelDirectory: string,
    signal?: AbortSignal,
  ) => Promise<KnowledgeOcrInspectionResult>
  readonly localPdfOcrStatus?: (signal: AbortSignal) => Promise<KnowledgeLocalPdfOcrStatus>
  readonly renderOriginal?: RenderKnowledgeOriginal
  readonly readCitationPreview?: ReadCitationPreview
  readonly subscribeReset?: KnowledgeEntryInjected['subscribeReset']
  readonly embedding: SettingsFormActions
  readonly rerank?: SettingsFormActions
  readonly ocr?: SettingsFormActions
  readonly hooks: {
    readonly settingsSession: HostObservable<string | undefined>
    readonly embeddingSettings: HostObservable<EmbeddingSettingsState>
    readonly rerankSettings?: HostObservable<RerankSettingsState>
    readonly ocrSettings?: HostObservable<OcrSettingsState>
  }
}

type Unwrapped<Action> = Action extends (...args: infer Args) => Promise<RemoteResult<infer Value>>
  ? (...args: Args) => Promise<Value>
  : never

/**
 * Unwrap a `RemoteResult`, throwing the remote `Error` when `ok` is `false`.
 * @param pending - Promise returned by a generated Typert Remote method.
 * @returns Resolved value when `ok` is `true`.
 */
export async function unwrapKnowledgeRemote<T>(pending: Promise<RemoteResult<T>>): Promise<T> {
  const reply = await pending
  if (!reply.ok) throw reply.error
  return reply.value
}
