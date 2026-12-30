/**
 * Owner-only Typert Remote surface for Session, registered workspace, and standalone library knowledge bases.
 * Never imports or writes `pluginState`.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/remote
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { WorkspaceKnowledgeAccessManager } from './access.ts'
import { debugKnowledgeOptionalError, emitKnowledgeRevisionChanged } from './events.ts'
import { discoverLocalEmbeddingEndpoints } from './local-embedding-discovery.ts'
import { inspectLocalPdfOcr as inspectLocalPdfOcrDirectories, resolveBundledLocalPdfOcrPaths } from './local-pdf-ocr.ts'
import {
  readCitationPreview as readCitationPreviewFromStore,
  readSourcePassageFromStore,
  type SessionSourcePassageRequest,
  type SessionSourcePassageResult,
} from './raglite/citation-grounding.ts'
import { verifyRagliteSearch } from './raglite/citations.ts'
import {
  importLocalFileIntoSession,
  normalizeSearchFilter,
  probeEmbeddingEndpointForOwner,
  registerKnowledgeFetchRoutes,
  resolveRegisteredStoreAccess,
  resolveSessionTargetAccess,
  revisionPairSchema,
  sameSessionTarget,
  syncPathsSchema,
  validateQuery,
  type ResolvedTargetStore,
  type SessionTarget,
  type StoreTargetSpec,
} from './remote-helpers.ts'
import type { CitationSpanCheckResult } from './raglite/citation-span-check.ts'
import { pickDefined } from './shared/utils.ts'
import type { KbTurnCoordinator } from './turn-coordination.ts'
import type {
  CitationPreviewRequest, CitationPreviewResult, EmbeddingProbeRequest, EmbeddingProbeResult, KnowledgeFilePage,
  KnowledgeLibrarySummary, KnowledgeLocalPdfOcrStatus, KnowledgeOcrInspectionResult, KnowledgeSearchFilter,
  KnowledgeSearchResponse, KnowledgeStatus, KnowledgeSyncSummary, KnowledgeUploadResult, LocalEmbeddingProbeOutcome,
  RagflowConnectionState, RagflowRuntimeStatus, WorkspaceLibraryBinding,
} from './types.ts'
import { KnowledgeUploadError } from './upload.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Owner UI Remote service for workspace knowledge base status and manual synchronization. */
    avenloKnowledgeUi: KnowledgeUiRemote
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The owner action refers to a publication that has since changed. */
    'knowledge/version-conflict': Record<string, never>
    /** The active knowledge backend does not support standalone library management. */
    'knowledge/libraries-unsupported': Record<string, never>
  }
}

/** Canonical response for legacy local RAGFlow Docker orchestration RPCs after remote-only convergence. */
export const UNAVAILABLE_RAGFLOW_RUNTIME_STATUS: RagflowRuntimeStatus = {
  state: 'unavailable',
  message: '内置 6 容器 Docker 编排已移除，请直接连接外部 RAGFlow 服务。',
}

/** Owner-only RAGFlow settings actions for the mounted backend. */
export interface RagflowSettingsAccess {
  connection(): Promise<RagflowConnectionState>
  setCredential(endpoint: string, key: string, signal: AbortSignal): Promise<boolean>
  createPrivateDataset(workspaceId: string, signal: AbortSignal, validate: () => Promise<void>): Promise<string>
  readonly runtime?: {
    status(signal: AbortSignal): Promise<RagflowRuntimeStatus>
    start(signal: AbortSignal): Promise<RagflowRuntimeStatus>
    stop(signal: AbortSignal): Promise<RagflowRuntimeStatus>
  }
}

/** Host Remote endpoints allowing the owner UI to inspect status and sync workspace knowledge bases. */
export class KnowledgeUiRemote extends TypertRemoteService {
  constructor(
    ctx: Context,
    private readonly manager: WorkspaceKnowledgeAccessManager,
    private readonly lifetime: AbortSignal,
    private readonly ragflow?: RagflowSettingsAccess,
    private readonly getLocalPdfOcrStatus?: () => KnowledgeLocalPdfOcrStatus,
    private readonly onStoreMutated?: () => void,
    private readonly coordinator?: KbTurnCoordinator,
  ) {
    super(ctx, 'avenloKnowledgeUi', { namespace: 'avenloKnowledge' })
    registerKnowledgeFetchRoutes({ ctx, manager, lifetime, onStoreMutated, coordinator })
  }

  /**
   * Verify a settled assistant reply against retained KB excerpts for an authorized owner Session.
   * @param sessionId - Owning root Session identifier.
   * @param answerText - Settled assistant plain-text answer to check against turn evidence.
   * @param turn - Optional turn index scoping evidence strictly to that turn.
   * @param signal - Cancellation signal for the RPC invocation.
   * @returns Grounding verification summary, or `null` when no unexpired KB evidence exists.
   */
  async verifyAnswerCitations(
    sessionId: string,
    answerText: string,
    turn: number | undefined,
    signal: AbortSignal,
  ): Promise<CitationSpanCheckResult | null> {
    const combined = this.control(signal)
    await this.resolveSessionTarget(sessionId, combined)
    return this.coordinator?.verifyAnswerCitations(sessionId, answerText, turn) ?? null
  }

  private assertOwner(): void {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new Error('knowledge: 仅拥有者的用户界面可以查看或同步工作区知识库状态。')
    }
  }

  private control(signal: AbortSignal): AbortSignal {
    this.assertOwner()
    const combined = AbortSignal.any([this.lifetime, signal])
    combined.throwIfAborted()
    return combined
  }

  private resolveRegisteredStore(workspaceId: string, signal: AbortSignal) {
    return resolveRegisteredStoreAccess(this.ctx, this.manager, workspaceId, signal)
  }

  private resolveSessionTarget(sessionId: string, signal?: AbortSignal): Promise<SessionTarget> {
    return resolveSessionTargetAccess(this.ctx, this.manager, this.lifetime, sessionId, signal)
  }

  private requireLibraries() {
    const libraries = this.manager.libraries
    if (libraries === undefined) {
      throw new RemoteError('knowledge/libraries-unsupported', 'knowledge: 当前知识库后端不支持独立资料库管理。', {})
    }
    return libraries
  }

  private async resolveConsentWorkspace(
    libraryId: string,
    workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<{ readonly root: string; readonly hash: string; readonly workspaceId: string } | undefined> {
    const trimmed = workspaceId?.trim()
    if (!trimmed) return undefined
    const resolved = await this.resolveRegisteredStore(trimmed, signal)
    const libs = this.requireLibraries()
    if (!await libs.isLibraryAttached(WorkspaceId(trimmed), resolved.path, resolved.title, libraryId, signal)) {
      throw new Error('knowledge: 所选资料库未挂载到当前工作区。')
    }
    return { root: resolved.path, hash: resolved.hash, workspaceId: WorkspaceId(trimmed) }
  }

  private async resolveTargetStore(target: StoreTargetSpec, combined: AbortSignal): Promise<ResolvedTargetStore> {
    if (target.kind === 'workspace') {
      const { store, validate } = await this.resolveRegisteredStore(target.workspaceId, combined)
      return { store, validate, workspaceId: target.workspaceId }
    }
    const consent = await this.resolveConsentWorkspace(target.libraryId, target.workspaceId, combined)
    const { store } = await this.requireLibraries().forLibrary(target.libraryId, consent, combined)
    const validate = async () => {
      combined.throwIfAborted()
      if (target.workspaceId !== undefined) await this.resolveConsentWorkspace(target.libraryId, target.workspaceId, combined)
    }
    return {
      store,
      validate,
      libraryId: target.libraryId,
      ...pickDefined({ workspaceId: consent?.workspaceId }),
    }
  }

  private async runStoreStatus(target: StoreTargetSpec, combined: AbortSignal): Promise<KnowledgeStatus> {
    const { store, validate } = await this.resolveTargetStore(target, combined)
    const status = await store.status(combined)
    await validate()
    return status
  }

  private async runStoreFiles(
    target: StoreTargetSpec,
    offset: number,
    limit: number,
    combined: AbortSignal,
  ): Promise<KnowledgeFilePage> {
    const { store, validate } = await this.resolveTargetStore(target, combined)
    const page = await store.files(offset, limit, combined)
    await validate()
    return page
  }

  private async runStoreSync(
    target: StoreTargetSpec,
    paths: readonly string[] | undefined,
    combined: AbortSignal,
  ): Promise<KnowledgeSyncSummary> {
    if (paths !== undefined && !syncPathsSchema.safeParse(paths).success) {
      throw new Error('knowledge: 局部同步只接受工作区内的相对路径。')
    }
    const { store, validate, workspaceId, libraryId } = await this.resolveTargetStore(target, combined)
    const summary = await store.sync({
      ...pickDefined({ paths }),
      signal: combined,
      validateWorkspace: validate,
    })
    this.onStoreMutated?.()
    emitKnowledgeRevisionChanged(this.ctx, {
      ...pickDefined({ workspaceId, libraryId }),
      reason: 'workspace-synced',
    })
    return summary
  }

  private async runStoreSearch(
    target: StoreTargetSpec,
    query: string,
    filter: KnowledgeSearchFilter | undefined,
    combined: AbortSignal,
  ): Promise<KnowledgeSearchResponse> {
    const text = validateQuery(query)
    const normalizedFilter = normalizeSearchFilter(filter)
    const { store, validate, workspaceId } = await this.resolveTargetStore(target, combined)
    const result = await store.search(text, {
      topK: 5,
      ...normalizedFilter,
      signal: combined,
      validateWorkspace: validate,
    })
    await validate()
    return store.original !== undefined
      ? verifyRagliteSearch(store, workspaceId ?? '', result, combined, validate, false)
      : result
  }

  private async runRemoveOriginal(
    target: StoreTargetSpec,
    path: string,
    expectedSha256: string,
    expectedRevisionId: string,
    combined: AbortSignal,
  ): Promise<void> {
    if (!revisionPairSchema.safeParse({ expectedSha256, expectedRevisionId }).success) {
      throw new Error('knowledge: 资料版本无效。')
    }
    const { store, validate, workspaceId, libraryId } = await this.resolveTargetStore(target, combined)
    if (!store.removeOriginal) throw new Error('knowledge: 当前后端不支持移除原件。')
    try {
      await store.removeOriginal(path, expectedSha256, combined, validate, expectedRevisionId)
      this.onStoreMutated?.()
      emitKnowledgeRevisionChanged(this.ctx, {
        ...pickDefined({ workspaceId, libraryId }),
        reason: 'document-removed',
      })
    } catch (error) {
      if (error instanceof KnowledgeUploadError && error.code === 'knowledge/version-conflict') {
        throw new RemoteError(error.code, error.message, {}, { cause: error })
      }
      throw error
    }
    await validate()
  }

  private sessionWorkspaceValidator(sessionId: string, target: SessionTarget, combined: AbortSignal): () => Promise<void> {
    return async () => {
      combined.throwIfAborted()
      const latest = await this.resolveSessionTarget(sessionId, combined)
      if (!sameSessionTarget(target, latest)) throw new Error('knowledge: 工作区关联已变化，请重试。')
    }
  }

  private requireRagflow(): RagflowSettingsAccess {
    if (this.ragflow === undefined) throw new Error('knowledge: 当前知识库未使用 RAGFlow。')
    return this.ragflow
  }

  /**
   * Inspect whether the external RAGFlow connection is configured, reachable, and authenticated.
   * @param signal - Abort signal cancelling the RPC.
   * @returns Current RAGFlow connection state snapshot.
   */
  @Remote
  async ragflowConnection(signal: AbortSignal): Promise<RagflowConnectionState> {
    this.assertOwner()
    this.control(signal).throwIfAborted()
    if (this.ragflow === undefined) return { active: false, endpoint: '', keyConfigured: false }
    return this.ragflow.connection()
  }

  /**
   * Store or update the external RAGFlow endpoint URL and API key.
   * @param endpoint - External RAGFlow server base URL.
   * @param key - RAGFlow API credential key.
   * @param signal - Abort signal cancelling the RPC.
   * @returns `true` once the credential is persisted.
   */
  @Remote
  async setRagflowCredential(endpoint: string, key: string, signal: AbortSignal): Promise<boolean> {
    this.assertOwner()
    const combined = this.control(signal)
    return this.requireRagflow().setCredential(endpoint, key, combined)
  }

  /**
   * Provision a private dataset for the explicitly requested registered workspace.
   * @param workspaceId - Registered workspace identifier.
   * @param signal - Abort signal cancelling the RPC.
   * @returns Identifier of the created private dataset.
   */
  @Remote({ resources: { workspace: WorkspaceId } })
  async createPrivateDataset(workspaceId: string, signal: AbortSignal): Promise<string> {
    this.assertOwner()
    const combined = this.control(signal)
    const ragflow = this.requireRagflow()
    const { validate } = await this.resolveRegisteredStore(workspaceId, combined)
    return ragflow.createPrivateDataset(workspaceId, combined, validate)
  }

  /**
   * Inspect local RAGFlow runtime availability (remote-only mode returns unavailable).
   * @param signal - Abort signal cancelling the RPC.
   * @returns Local RAGFlow runtime status descriptor.
   */
  @Remote
  async ragflowRuntimeStatus(signal: AbortSignal): Promise<RagflowRuntimeStatus> {
    this.assertOwner()
    const combined = this.control(signal)
    return this.ragflow?.runtime !== undefined ? this.ragflow.runtime.status(combined) : UNAVAILABLE_RAGFLOW_RUNTIME_STATUS
  }

  /**
   * Legacy local RAGFlow runtime start hook (remote-only mode returns unavailable).
   * @param signal - Abort signal cancelling the RPC.
   * @returns Resulting local RAGFlow runtime status descriptor.
   */
  @Remote
  async ragflowRuntimeStart(signal: AbortSignal): Promise<RagflowRuntimeStatus> {
    this.assertOwner()
    const combined = this.control(signal)
    return this.ragflow?.runtime !== undefined ? this.ragflow.runtime.start(combined) : UNAVAILABLE_RAGFLOW_RUNTIME_STATUS
  }

  /**
   * Legacy local RAGFlow runtime stop hook (remote-only mode returns unavailable).
   * @param signal - Abort signal cancelling the RPC.
   * @returns Resulting local RAGFlow runtime status descriptor.
   */
  @Remote
  async ragflowRuntimeStop(signal: AbortSignal): Promise<RagflowRuntimeStatus> {
    this.assertOwner()
    const combined = this.control(signal)
    return this.ragflow?.runtime !== undefined ? this.ragflow.runtime.stop(combined) : UNAVAILABLE_RAGFLOW_RUNTIME_STATUS
  }

  /**
   * Probe loopback Ollama and LM Studio endpoints for ready local embedding models.
   * @param signal - Abort signal cancelling the discovery probe.
   * @returns Probe outcomes for each inspected local embedding endpoint.
   */
  @Remote
  async discoverLocalEmbeddings(signal: AbortSignal): Promise<readonly LocalEmbeddingProbeOutcome[]> {
    this.assertOwner()
    const result = await discoverLocalEmbeddingEndpoints({ signal: this.control(signal) })
    return result.outcomes
  }

  /**
   * Test connectivity and vector dimensions for a local loopback or remote HTTPS embedding endpoint.
   * @param request - Target embedding endpoint, model, provider, and optional API key.
   * @param signal - Abort signal cancelling the probe.
   * @returns Connectivity result, latency, and detected embedding dimension or error.
   */
  @Remote
  async testEmbeddingConnection(request: EmbeddingProbeRequest, signal: AbortSignal): Promise<EmbeddingProbeResult> {
    this.assertOwner()
    return probeEmbeddingEndpointForOwner(this.ctx, request, this.control(signal))
  }

  /**
   * Read the effective source (`custom`, `bundled`, or `none`) and availability of local PDF OCR.
   * @param signal - Abort signal cancelling the RPC.
   * @returns Effective local PDF OCR source and bundled availability flag.
   */
  @Remote
  async localPdfOcrStatus(signal: AbortSignal): Promise<KnowledgeLocalPdfOcrStatus> {
    this.assertOwner()
    this.control(signal)
    if (this.getLocalPdfOcrStatus !== undefined) return await Promise.resolve(this.getLocalPdfOcrStatus())
    const bundledAvailable = resolveBundledLocalPdfOcrPaths() !== undefined
    return await Promise.resolve({ source: bundledAvailable ? 'bundled' : 'none', bundledAvailable })
  }

  /**
   * Inspect candidate local OCR runtime and PP-OCRv5 model directories in a disposable subprocess.
   * @param runtimeDirectory - Candidate OCR runtime directory path (empty to fall back to bundled).
   * @param modelDirectory - Candidate PP-OCRv5 model directory path (empty to fall back to bundled).
   * @param signal - Abort signal cancelling the inspection subprocess.
   * @returns OCR runtime and model verification result.
   */
  @Remote
  async inspectLocalPdfOcr(
    runtimeDirectory: string,
    modelDirectory: string,
    signal: AbortSignal,
  ): Promise<KnowledgeOcrInspectionResult> {
    this.assertOwner()
    const combined = this.control(signal)
    if (runtimeDirectory.trim().length === 0 && modelDirectory.trim().length === 0) {
      const bundled = resolveBundledLocalPdfOcrPaths()
      if (bundled !== undefined) return inspectLocalPdfOcrDirectories(bundled, combined)
    }
    return inspectLocalPdfOcrDirectories({ runtimeDirectory, modelDirectory }, combined)
  }

  /**
   * Read index status for a registered workspace, including those without open Sessions.
   * @param workspaceId - Registered workspace identifier.
   * @param signal - Abort signal cancelling the RPC.
   * @returns Current workspace knowledge base index status.
   */
  @Remote({ resources: { workspace: WorkspaceId } })
  async workspaceStatus(workspaceId: string, signal: AbortSignal): Promise<KnowledgeStatus> {
    this.assertOwner()
    return this.runStoreStatus({ kind: 'workspace', workspaceId }, this.control(signal))
  }

  /**
   * Revoke the owner-selected original and its retained revisions after checking the observed version.
   * @param workspaceId - Registered workspace identifier.
   * @param path - Relative document path inside the workspace store.
   * @param expectedSha256 - Expected lowercase SHA-256 hex digest of the active original.
   * @param expectedRevisionId - Expected active revision identifier.
   * @param signal - Abort signal cancelling the RPC.
   */
  @Remote({ resources: { workspace: WorkspaceId } })
  async removeWorkspaceOriginal(
    workspaceId: string, path: string, expectedSha256: string, expectedRevisionId: string, signal: AbortSignal,
  ): Promise<void> {
    this.assertOwner()
    await this.runRemoveOriginal({ kind: 'workspace', workspaceId }, path, expectedSha256, expectedRevisionId, this.control(signal))
  }

  private async * streamWorkspaceStatus(workspaceId: string, combined: AbortSignal): AsyncIterable<KnowledgeStatus> {
    const { store, validate } = await this.resolveRegisteredStore(workspaceId, combined)
    for await (const status of store.watchStatus(combined)) {
      await validate()
      if (combined.aborted) return
      yield status
    }
  }

  /**
   * Follow committed index updates for a registered workspace.
   * @param workspaceId - Registered workspace identifier.
   * @param signal - Abort signal ending the stream.
   * @returns Async stream of committed workspace knowledge status snapshots.
   */
  @Remote({ mode: 'stream', resources: { workspace: WorkspaceId } })
  watchWorkspaceStatus(workspaceId: string, signal: AbortSignal): AsyncIterable<KnowledgeStatus> {
    this.assertOwner()
    return this.streamWorkspaceStatus(workspaceId, this.control(signal))
  }

  /**
   * Incrementally synchronize the registered workspace or selected relative paths within it.
   * @param workspaceId - Registered workspace identifier.
   * @param paths - Optional workspace-relative paths to sync selectively.
   * @param signal - Abort signal cancelling the synchronization.
   * @returns Synchronization summary statistics.
   */
  @Remote({ resources: { workspace: WorkspaceId } })
  async syncWorkspace(workspaceId: string, paths: readonly string[] | undefined, signal: AbortSignal): Promise<KnowledgeSyncSummary> {
    this.assertOwner()
    return this.runStoreSync({ kind: 'workspace', workspaceId }, paths, this.control(signal))
  }

  /**
   * Return a page of file diagnostics for the registered workspace's existing index.
   * @param workspaceId - Registered workspace identifier.
   * @param offset - Zero-based starting record offset.
   * @param limit - Maximum number of file entries to return.
   * @param signal - Abort signal cancelling the RPC.
   * @returns Paginated file index diagnostic entries.
   */
  @Remote({ resources: { workspace: WorkspaceId } })
  async workspaceFiles(workspaceId: string, offset: number, limit: number, signal: AbortSignal): Promise<KnowledgeFilePage> {
    this.assertOwner()
    return this.runStoreFiles({ kind: 'workspace', workspaceId }, offset, limit, this.control(signal))
  }

  /**
   * Search the registered workspace index with optional path/format filters.
   * @param workspaceId - Registered workspace identifier.
   * @param query - Non-empty search query (1–256 characters).
   * @param filter - Optional path prefix, library ID, or format filters.
   * @param signal - Abort signal cancelling the search.
   * @returns Verified search response with matching passages.
   */
  @Remote({ resources: { workspace: WorkspaceId } })
  async searchWorkspaceIndex(
    workspaceId: string, query: string, filter: KnowledgeSearchFilter | undefined, signal: AbortSignal,
  ): Promise<KnowledgeSearchResponse> {
    this.assertOwner()
    return this.runStoreSearch({ kind: 'workspace', workspaceId }, query, filter, this.control(signal))
  }

  /**
   * Read the workspace knowledge base index status for a live root Session, or `null` when unbound.
   * @param sessionId - Target root session identifier.
   * @param signal - Abort signal cancelling the RPC.
   * @returns Current session knowledge base status, or `null` if no store is bound.
   */
  @Remote
  async status(sessionId: string, signal: AbortSignal): Promise<KnowledgeStatus | null> {
    this.assertOwner()
    const combined = this.control(signal)
    const target = await this.resolveSessionTarget(sessionId, combined)
    if (target.store === null) return null
    const status = await target.store.status(combined)
    const latest = await this.resolveSessionTarget(sessionId, combined)
    return sameSessionTarget(target, latest) ? status : null
  }

  private async * streamStatus(sessionId: string, combined: AbortSignal): AsyncIterable<KnowledgeStatus | null> {
    const target = await this.resolveSessionTarget(sessionId, combined)
    if (target.store === null) {
      if (!combined.aborted) yield null
      return
    }
    for await (const next of target.store.watchStatus(combined)) {
      const latest = await this.resolveSessionTarget(sessionId, combined)
      if (!sameSessionTarget(target, latest) || combined.aborted) return
      yield next
    }
  }

  /**
   * Follow committed index changes for the owner-selected root Session's current workspace.
   * @param sessionId - Target root session identifier.
   * @param signal - Abort signal ending the stream.
   * @returns Async stream of committed status snapshots (or `null` when unbound).
   */
  @Remote({ mode: 'stream' })
  watchStatus(sessionId: string, signal: AbortSignal): AsyncIterable<KnowledgeStatus | null> {
    this.assertOwner()
    return this.streamStatus(sessionId, this.control(signal))
  }

  /**
   * Search and verify retrieval against the selected root Session's committed index.
   * @param sessionId - Target root session identifier.
   * @param query - Non-empty search query (1–256 characters).
   * @param filter - Optional path prefix, library ID, or format filters.
   * @param signal - Abort signal cancelling the search.
   * @returns Verified search response with matching passages.
   */
  @Remote
  async searchIndex(
    sessionId: string, query: string, filter: KnowledgeSearchFilter | undefined, signal: AbortSignal,
  ): Promise<KnowledgeSearchResponse> {
    this.assertOwner()
    const combined = this.control(signal)
    const text = validateQuery(query)
    const normalizedFilter = normalizeSearchFilter(filter)
    const target = await this.resolveSessionTarget(sessionId, combined)
    const store = target.store
    if (store === null) throw new Error('knowledge: 当前会话未关联工作区，无法检索。')
    const validateWorkspace = this.sessionWorkspaceValidator(sessionId, target, combined)
    const result = await store.search(text, { topK: 5, ...normalizedFilter, signal: combined, validateWorkspace })
    await validateWorkspace()
    return store.original !== undefined
      ? verifyRagliteSearch(store, target.workspaceId, result, combined, validateWorkspace, false)
      : result
  }

  /**
   * Run an incremental synchronization on the workspace or global store associated with a root Session.
   * @param sessionId - Target root session identifier.
   * @param signal - Abort signal cancelling the synchronization.
   * @returns Synchronization summary statistics.
   */
  @Remote
  async sync(sessionId: string, signal: AbortSignal): Promise<KnowledgeSyncSummary> {
    this.assertOwner()
    const combined = this.control(signal)
    const target = await this.resolveSessionTarget(sessionId, combined)
    const store = target.store
    if (store === null) throw new Error('knowledge: 当前会话未关联工作区目录，无法执行同步。')
    const summary = await store.sync({
      signal: combined,
      validateWorkspace: this.sessionWorkspaceValidator(sessionId, target, combined),
    })
    this.onStoreMutated?.()
    emitKnowledgeRevisionChanged(this.ctx, { ...pickDefined({ workspaceId: target.workspaceId }), reason: 'workspace-synced' })
    return summary
  }

  /**
   * Import one local file from a Host sibling plugin directly into the Session's knowledge store.
   * @param sessionId - Target root session identifier.
   * @param filePath - Local filesystem path to stream from disk.
   * @param name - Display filename persisted in the knowledge store.
   * @param signal - Abort signal cancelling the import.
   * @returns Typed import outcome with imported file metadata or structured error.
   */
  importLocalFileForSession(
    sessionId: string, filePath: string, name: string, signal: AbortSignal,
  ): Promise<KnowledgeUploadResult> {
    return importLocalFileIntoSession(
      { ctx: this.ctx, manager: this.manager, lifetime: this.lifetime, onStoreMutated: this.onStoreMutated },
      sessionId, filePath, name, signal,
    )
  }

  /**
   * Read a bounded knowledge-base passage for a Host sibling plugin (direct path lookup with search fallback).
   * @param sessionId - Target root session identifier.
   * @param request - Direct path or search query request parameters.
   * @param signal - Optional abort signal cancelling the read.
   * @returns Bounded passage text and citation metadata, or not-found reason.
   */
  async readSourceForSession(
    sessionId: string,
    request: SessionSourcePassageRequest,
    signal?: AbortSignal,
  ): Promise<SessionSourcePassageResult> {
    const combined = signal === undefined ? this.lifetime : AbortSignal.any([this.lifetime, signal])
    combined.throwIfAborted()
    const target = await this.resolveSessionTarget(sessionId, combined)
    if (target.store === null) return { found: false, reason: 'no-knowledge-store' }
    return readSourcePassageFromStore(
      target.store,
      request,
      combined,
      (error) => { debugKnowledgeOptionalError(this.ctx, 'remote-direct-path-read', error) },
    )
  }

  /**
   * List all standalone RAGLite libraries, automatically adopting any legacy workspace directories.
   * @param signal - Abort signal cancelling the RPC.
   * @returns Summary descriptors for all standalone libraries.
   */
  @Remote
  async listLibraries(signal: AbortSignal): Promise<readonly KnowledgeLibrarySummary[]> {
    this.assertOwner()
    return this.requireLibraries().listLibraries(this.control(signal))
  }

  /**
   * Create a new standalone named RAGLite library.
   * @param name - Human-readable library display name.
   * @param signal - Abort signal cancelling the RPC.
   * @returns Summary descriptor of the newly created library.
   */
  @Remote
  async createLibrary(name: string, signal: AbortSignal): Promise<KnowledgeLibrarySummary> {
    this.assertOwner()
    const created = await this.requireLibraries().createLibrary(name, this.control(signal))
    emitKnowledgeRevisionChanged(this.ctx, { libraryId: created.id, reason: 'library-created' })
    return created
  }

  /**
   * Rename an existing standalone RAGLite library.
   * @param libraryId - Standalone library identifier.
   * @param name - New display name for the library.
   * @param signal - Abort signal cancelling the RPC.
   * @returns Updated library summary descriptor.
   */
  @Remote
  async renameLibrary(libraryId: string, name: string, signal: AbortSignal): Promise<KnowledgeLibrarySummary> {
    this.assertOwner()
    return this.requireLibraries().renameLibrary(libraryId, name, this.control(signal))
  }

  /**
   * Delete an independent RAGLite library and revoke all workspace bindings and files owned by it.
   * @param libraryId - Standalone library identifier to remove.
   * @param signal - Abort signal cancelling the RPC.
   */
  @Remote
  async deleteLibrary(libraryId: string, signal: AbortSignal): Promise<void> {
    this.assertOwner()
    await this.requireLibraries().deleteLibrary(libraryId, this.control(signal))
    this.onStoreMutated?.()
    emitKnowledgeRevisionChanged(this.ctx, { libraryId, reason: 'library-deleted' })
  }

  /**
   * Read the libraries mounted on a registered workspace together with the global library catalog.
   * @param workspaceId - Registered workspace identifier.
   * @param signal - Abort signal cancelling the RPC.
   * @returns Workspace library attachment state and default upload target.
   */
  @Remote({ resources: { workspace: WorkspaceId } })
  async workspaceLibraries(workspaceId: string, signal: AbortSignal): Promise<WorkspaceLibraryBinding> {
    this.assertOwner()
    const combined = this.control(signal)
    const { path, title } = await this.resolveRegisteredStore(workspaceId, combined)
    return this.requireLibraries().workspaceLibraries(WorkspaceId(workspaceId), path, title, combined)
  }

  /**
   * Replace the mounted library list and default upload target for a registered workspace.
   * @param workspaceId - Registered workspace identifier.
   * @param attachedLibraryIds - Ordered list of library IDs to attach to the workspace.
   * @param defaultLibraryId - Default upload target library ID, or `null` to clear.
   * @param signal - Abort signal cancelling the RPC.
   * @returns Persisted workspace library binding state.
   */
  @Remote({ resources: { workspace: WorkspaceId } })
  async setWorkspaceLibraries(
    workspaceId: string, attachedLibraryIds: readonly string[], defaultLibraryId: string | null, signal: AbortSignal,
  ): Promise<WorkspaceLibraryBinding> {
    this.assertOwner()
    const combined = this.control(signal)
    const { path, title } = await this.resolveRegisteredStore(workspaceId, combined)
    const binding = await this.requireLibraries().setWorkspaceLibraries(
      WorkspaceId(workspaceId), attachedLibraryIds, defaultLibraryId, path, title, combined,
    )
    this.onStoreMutated?.()
    emitKnowledgeRevisionChanged(this.ctx, {
      workspaceId,
      ...pickDefined({ libraryId: binding.defaultLibraryId ?? undefined }),
      reason: 'workspace-libraries-updated',
    })
    return binding
  }

  /**
   * Read index statistics for a specific standalone RAGLite library.
   * @param libraryId - Standalone library identifier.
   * @param signal - Abort signal cancelling the RPC.
   * @returns Current library index status snapshot.
   */
  @Remote
  async libraryStatus(libraryId: string, signal: AbortSignal): Promise<KnowledgeStatus> {
    this.assertOwner()
    return this.runStoreStatus({ kind: 'library', libraryId }, this.control(signal))
  }

  /**
   * Read paginated indexed file metadata for a specific standalone RAGLite library.
   * @param libraryId - Standalone library identifier.
   * @param offset - Zero-based starting record offset.
   * @param limit - Maximum number of file entries to return.
   * @param signal - Abort signal cancelling the RPC.
   * @returns Paginated file index diagnostic entries.
   */
  @Remote
  async libraryFiles(libraryId: string, offset: number, limit: number, signal: AbortSignal): Promise<KnowledgeFilePage> {
    this.assertOwner()
    return this.runStoreFiles({ kind: 'library', libraryId }, offset, limit, this.control(signal))
  }

  /**
   * Synchronize a specific standalone RAGLite library (optionally within an attached consented workspace).
   * @param libraryId - Standalone library identifier.
   * @param workspaceId - Optional attached workspace ID granting consent scope.
   * @param signal - Abort signal cancelling the synchronization.
   * @returns Synchronization summary statistics.
   */
  @Remote
  async syncLibrary(libraryId: string, workspaceId: string | undefined, signal: AbortSignal): Promise<KnowledgeSyncSummary> {
    this.assertOwner()
    return this.runStoreSync({ kind: 'library', libraryId, ...pickDefined({ workspaceId }) }, undefined, this.control(signal))
  }

  /**
   * Search a specific standalone RAGLite library with optional path/format filters.
   * @param libraryId - Standalone library identifier.
   * @param query - Non-empty search query (1–256 characters).
   * @param filter - Optional path prefix, library ID, or format filters.
   * @param workspaceId - Optional attached workspace ID granting consent scope.
   * @param signal - Abort signal cancelling the search.
   * @returns Verified search response with matching passages.
   */
  @Remote
  async searchLibrary(
    libraryId: string,
    query: string,
    filter: KnowledgeSearchFilter | undefined,
    workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<KnowledgeSearchResponse> {
    this.assertOwner()
    return this.runStoreSearch({ kind: 'library', libraryId, ...pickDefined({ workspaceId }) }, query, filter, this.control(signal))
  }

  /**
   * Revoke an original stored inside a specific standalone RAGLite library.
   * @param libraryId - Standalone library identifier.
   * @param path - Relative document path inside the library store.
   * @param expectedSha256 - Expected lowercase SHA-256 hex digest of the active original.
   * @param expectedRevisionId - Expected active revision identifier.
   * @param signal - Abort signal cancelling the RPC.
   */
  @Remote
  async removeLibraryOriginal(
    libraryId: string, path: string, expectedSha256: string, expectedRevisionId: string, signal: AbortSignal,
  ): Promise<void> {
    this.assertOwner()
    await this.runRemoveOriginal({ kind: 'library', libraryId }, path, expectedSha256, expectedRevisionId, this.control(signal))
  }

  private async mutateLibraryFolder(
    action: 'link' | 'unlink',
    libraryId: string,
    folderPath: string,
    combined: AbortSignal,
  ): Promise<readonly string[]> {
    const libs = this.requireLibraries()
    const folders = action === 'link'
      ? await libs.linkLibraryFolder?.(libraryId, folderPath, combined)
      : await libs.unlinkLibraryFolder?.(libraryId, folderPath, combined)
    if (folders === undefined) throw new RemoteError('knowledge/libraries-unsupported', 'knowledge: 当前后端不支持本地目录关联。', {})
    this.onStoreMutated?.()
    emitKnowledgeRevisionChanged(this.ctx, { libraryId, reason: action === 'link' ? 'library-folder-linked' : 'library-folder-unlinked' })
    return folders
  }

  /**
   * Return canonical local folders linked to a standalone RAGLite library.
   * @param libraryId - Standalone library identifier.
   * @param signal - Abort signal cancelling the RPC.
   * @returns Canonical linked local folder paths.
   */
  @Remote
  async listLinkedFolders(libraryId: string, signal: AbortSignal): Promise<readonly string[]> {
    this.assertOwner()
    return this.requireLibraries().listLinkedFolders?.(libraryId, this.control(signal)) ?? []
  }

  /**
   * Link an arbitrary local folder to a standalone library and perform initial delta indexing.
   * @param libraryId - Standalone library identifier.
   * @param folderPath - Local directory path to link and index.
   * @param signal - Abort signal cancelling the RPC.
   * @returns Updated list of canonical linked folder paths.
   */
  @Remote
  async linkLibraryFolder(libraryId: string, folderPath: string, signal: AbortSignal): Promise<readonly string[]> {
    this.assertOwner()
    return this.mutateLibraryFolder('link', libraryId, folderPath, this.control(signal))
  }

  /**
   * Unlink a local folder from a standalone library and purge its indexed documents.
   * @param libraryId - Standalone library identifier.
   * @param folderPath - Local directory path to unlink.
   * @param signal - Abort signal cancelling the RPC.
   * @returns Updated list of canonical linked folder paths.
   */
  @Remote
  async unlinkLibraryFolder(libraryId: string, folderPath: string, signal: AbortSignal): Promise<readonly string[]> {
    this.assertOwner()
    return this.mutateLibraryFolder('unlink', libraryId, folderPath, this.control(signal))
  }

  /**
   * Read a verified citation excerpt with exact quote highlight offsets and live SHA-256 staleness state.
   * @param request - Citation lookup target, path, revision, and quote excerpt parameters.
   * @param signal - Abort signal cancelling the preview read.
   * @returns Verified citation preview with highlight span and staleness status.
   */
  @Remote
  async readCitationPreview(request: CitationPreviewRequest, signal: AbortSignal): Promise<CitationPreviewResult> {
    this.assertOwner()
    const combined = this.control(signal)
    return readCitationPreviewFromStore(
      {
        resolveStoreTarget: (target, sig) => {
          const cleanWorkspaceId = target.workspaceId?.trim()
          const validWorkspaceId = cleanWorkspaceId !== undefined && cleanWorkspaceId !== '' ? cleanWorkspaceId : undefined
          if (target.libraryId !== undefined) {
            return this.resolveTargetStore({ kind: 'library', libraryId: target.libraryId, ...pickDefined({ workspaceId: validWorkspaceId }) }, sig)
          }
          if (validWorkspaceId !== undefined) {
            return this.resolveTargetStore({ kind: 'workspace', workspaceId: validWorkspaceId }, sig)
          }
          if (this.manager.forGlobal !== undefined) {
            return Promise.resolve({ store: this.manager.forGlobal(), validate: () => { sig.throwIfAborted(); return Promise.resolve() } })
          }
          return Promise.reject(new Error('knowledge: 请先指定资料库或工作区。'))
        },
        resolveLibraryStorage: (id, sig) => this.manager.libraries?.resolveLibraryStorage?.(id, sig) ?? Promise.resolve(undefined),
      },
      request,
      combined,
    )
  }
}
