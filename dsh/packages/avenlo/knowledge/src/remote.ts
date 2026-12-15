/**
 * Owner-only Typert Remote surface for Session and registered workspace knowledge bases.
 * Never imports or writes `pluginState`.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/remote
 */

import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { parse } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-client-connection'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { realpathNormalize, WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { WorkspaceKnowledgeAccess, WorkspaceKnowledgeAccessManager } from './access.ts'
import { readBailianEmbeddingKey } from './bailian-embedding.ts'
import {
  normalizeEmbeddingProbeEndpoint,
  testEmbeddingConnection as probeEmbeddingConnection,
} from './embedding-probe.ts'
import { emitKnowledgeRevisionChanged } from './events.ts'
import { discoverLocalEmbeddingEndpoints } from './local-embedding-discovery.ts'
import {
  inspectLocalPdfOcr as inspectLocalPdfOcrDirectories,
  resolveBundledLocalPdfOcrPaths,
} from './local-pdf-ocr.ts'
import { verifyRagliteSearch } from './raglite/citations.ts'
import type {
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
  KnowledgeUploadResult,
  LocalEmbeddingProbeOutcome,
  RagflowConnectionState,
  RagflowRuntimeStatus,
  WorkspaceLibraryBinding,
} from './types.ts'
import {
  handleKnowledgeUpload, KNOWLEDGE_ORIGINAL_PATH, KNOWLEDGE_REVISION_ID, KNOWLEDGE_UPLOAD_PATH, KnowledgeUploadError,
} from './upload.ts'
import { computeWorkspaceHash, resolveOptionalAgentWorkspaceRoot } from './workspace.ts'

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

/**
 * Exposes index inspection and synchronization to the owner through Session and workspace entry points.
 */
export class KnowledgeUiRemote extends TypertRemoteService {
  /**
   * @param ctx - Host plugin fiber context.
   * @param manager - Process-level workspace knowledge store registry.
   * @param lifetime - Host plugin lifetime abort signal.
   */
  constructor(
    ctx: Context,
    private readonly manager: WorkspaceKnowledgeAccessManager,
    private readonly lifetime: AbortSignal,
    private readonly ragflow?: RagflowSettingsAccess,
    private readonly getLocalPdfOcrStatus?: () => KnowledgeLocalPdfOcrStatus,
    private readonly onStoreMutated?: () => void,
  ) {
    super(ctx, 'avenloKnowledgeUi', { namespace: 'avenloKnowledge' })
    ctx.inject(['connection'], (scope) => {
      scope.effect(() => scope.connection.fetch.register({
        path: KNOWLEDGE_UPLOAD_PATH,
        methods: ['POST'],
        requestBody: 'streaming',
        fetch: request => handleKnowledgeUpload(request, (...args) => this.uploadRegisteredWorkspace(...args)),
      }), 'avenlo-knowledge: original upload route')
      scope.effect(() => scope.connection.fetch.register({
        path: KNOWLEDGE_ORIGINAL_PATH, methods: ['GET'], requestBody: 'buffered',
        fetch: request => this.openOriginal(request),
      }), 'avenlo-knowledge: verified original route')
    })
  }

  private async uploadRegisteredWorkspace(
    workspaceId: string | undefined, libraryId: string | undefined, name: string,
    body: ReadableStream<Uint8Array> | null, signal: AbortSignal,
    expectedSha256?: string, expectedRevisionId?: string,
  ): Promise<KnowledgeUploadResult> {
    const combined = AbortSignal.any([this.lifetime, signal])
    try {
      combined.throwIfAborted()
      let store: WorkspaceKnowledgeAccess
      let validateWorkspace: () => Promise<void>
      if (workspaceId !== undefined) {
        const resolved = await this.resolveRegisteredStore(workspaceId, combined).catch((error: unknown) => {
          throw new KnowledgeUploadError('knowledge/workspace-unavailable', '所选工作区未登记或目录不可用。', { cause: error })
        })
        store = resolved.store
        validateWorkspace = async () => {
          try {
            await resolved.validate()
          } catch (error) {
            throw new KnowledgeUploadError('knowledge/workspace-unavailable', '工作区登记或目录已变化，请重试。', { cause: error })
          }
        }
      } else if (libraryId !== undefined) {
        if (this.manager.libraries === undefined) {
          throw new KnowledgeUploadError('knowledge/workspace-unavailable', '当前知识库后端不支持独立资料库上传。')
        }
        const resolved = await this.manager.libraries.forLibrary(libraryId, undefined, combined).catch((error: unknown) => {
          throw new KnowledgeUploadError('knowledge/workspace-unavailable', '所选资料库不存在或不可用。', { cause: error })
        })
        store = resolved.store
        validateWorkspace = () => {
          combined.throwIfAborted()
          return Promise.resolve()
        }
      } else {
        throw new KnowledgeUploadError('knowledge/workspace-unavailable', '缺少目标工作区或资料库。')
      }
      if (expectedSha256 !== undefined && store.original === undefined) {
        throw new KnowledgeUploadError('knowledge/version-conflict', '当前后端不支持替换指定版本。')
      }
      const value = await store.importOriginal({
        name, body, signal: combined, validateWorkspace,
        ...(libraryId === undefined ? {} : { libraryId }),
        ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
        ...(expectedRevisionId === undefined ? {} : { expectedRevisionId }),
        reportIncomplete: (error) => {
          this.ctx.logger.warn('avenlo-knowledge: 上传清理或索引未完成（%s）', error instanceof Error ? error.name : typeof error)
        },
      })
      await validateWorkspace()
      this.onStoreMutated?.()
      const resolvedLibraryId = value.file?.libraryId ?? libraryId
      emitKnowledgeRevisionChanged(this.ctx, {
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(resolvedLibraryId === undefined ? {} : { libraryId: resolvedLibraryId }),
        reason: expectedSha256 !== undefined || expectedRevisionId !== undefined
          ? 'document-replaced'
          : 'document-imported',
      })
      return { ok: true, value }
    } catch (error) {
      if (body !== null && !body.locked) void body.cancel().catch(() => undefined)
      if (combined.aborted) {
        return { ok: false, error: { code: 'knowledge/upload-cancelled', message: '上传已取消。', details: {} } }
      }
      if (error instanceof KnowledgeUploadError) {
        return { ok: false, error: { code: error.code, message: error.message, details: {} } }
      }
      this.ctx.logger.warn('avenlo-knowledge: 上传失败（%s）', error instanceof Error ? error.name : typeof error)
      return { ok: false, error: { code: 'knowledge/upload-failed', message: '无法保存资料，请检查工作区目录权限后重试。', details: {} } }
    }
  }

  private async openOriginal(request: Request): Promise<Response> {
    const params = new URL(request.url).searchParams
    const id = params.get('workspaceId') || null
    const libraryId = params.get('libraryId') || null
    const path = params.get('path')
    const sha = params.get('sha256')
    const revisionId = params.get('revisionId')
    const sessionId = params.get('sessionId')
    const headers = {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "sandbox; default-src 'none'",
    }
    if ((!id && !libraryId) || !path || !sha || !/^[a-f0-9]{64}$/u.test(sha)
      || !revisionId || !KNOWLEDGE_REVISION_ID.test(revisionId)
      || (libraryId !== null && !KNOWLEDGE_REVISION_ID.test(libraryId))
      || sessionId === ''
      || ['workspaceId', 'libraryId', 'path', 'sha256', 'revisionId', 'sessionId'].some(key => params.getAll(key).length > 1)) {
      return new Response(null, { status: 400, headers })
    }
    const signal = AbortSignal.any([this.lifetime, request.signal])
    const resolveSessionWorkspace = async (): Promise<boolean> => {
      if (sessionId === null) return true
      const matches = this.ctx.get('workspaceRegistry')?.list().filter(ws => ws.sessionIds.some(s => s === sessionId))
      if (!id) {
        if (libraryId === null || this.manager.forGlobal === undefined || this.manager.libraries === undefined) {
          return false
        }
        if ((matches?.length ?? 0) > 1) return false
        const ws = matches?.length === 1 ? matches[0] : undefined
        if (ws !== undefined) {
          return this.manager.libraries.isLibraryAttached(ws.id, ws.path, ws.title, libraryId, signal)
        }
        return this.isAuthenticatedRootSession(sessionId, signal)
      }
      const ws = matches?.length === 1 ? matches[0] : undefined
      if (ws === undefined || ws.id !== id) return false
      if (libraryId !== null && this.manager.libraries !== undefined) {
        return this.manager.libraries.isLibraryAttached(ws.id, ws.path, ws.title, libraryId, signal)
      }
      return true
    }
    try {
      if (!await resolveSessionWorkspace()) return new Response(null, { status: 403, headers })
      if (id === null && libraryId !== null) {
        if (this.manager.libraries === undefined) return new Response(null, { status: 404, headers })
        const { store } = await this.manager.libraries.forLibrary(libraryId, undefined, signal)
        if (!store.original) return new Response(null, { status: 404, headers })
        const original = await store.original(path, sha, signal, revisionId)
        if (!await resolveSessionWorkspace()) return new Response(null, { status: 403, headers })
        return new Response(Uint8Array.from(original.bytes).buffer, {
          headers: { ...headers, 'content-type': original.format === 'pdf' ? 'application/pdf' : 'application/octet-stream' },
        })
      }
      if (id === null) return new Response(null, { status: 400, headers })
      const { store, validate } = await this.resolveRegisteredStore(id, signal)
      if (!store.original) return new Response(null, { status: 404, headers })
      const original = await store.original(path, sha, signal, revisionId, libraryId ?? undefined)
      await validate()
      if (!await resolveSessionWorkspace()) return new Response(null, { status: 403, headers })
      return new Response(Uint8Array.from(original.bytes).buffer, {
        headers: { ...headers, 'content-type': original.format === 'pdf' ? 'application/pdf' : 'application/octet-stream' },
      })
    } catch {
      signal.throwIfAborted()
      return new Response(null, { status: 404, headers })
    }
  }

  private control(signal: AbortSignal): AbortSignal {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new Error('knowledge: 仅拥有者的用户界面可以查看或同步工作区知识库状态。')
    }
    const combined = AbortSignal.any([this.lifetime, signal])
    combined.throwIfAborted()
    return combined
  }

  private readContextService(name: string): unknown {
    const getter: unknown = Reflect.get(this.ctx, 'get')
    if (typeof getter === 'function') {
      try {
        return Reflect.apply(getter, this.ctx, [name])
      } catch {
        return undefined
      }
    }
    return Reflect.get(this.ctx, name)
  }

  private async isAuthenticatedRootSession(sessionId: string, signal?: AbortSignal): Promise<boolean> {
    const agents = this.ctx.get('agents')
    const liveAgent = agents?.list().find(agent => agent.session.id === sessionId && agents.get(agent.id) === agent)
    if (liveAgent !== undefined) {
      return agents?.roots().includes(liveAgent) === true
    }
    const sessions = this.readContextService('sessions')
    if (typeof sessions === 'object' && sessions !== null) {
      const getFn: unknown = Reflect.get(sessions, 'get')
      const listFn: unknown = Reflect.get(sessions, 'list')
      let found: unknown = typeof getFn === 'function' ? Reflect.apply(getFn, sessions, [sessionId]) : undefined
      if (found === undefined && typeof listFn === 'function') {
        const items: unknown = Reflect.apply(listFn, sessions, [])
        if (Array.isArray(items)) {
          found = items.find((item: unknown) => typeof item === 'object' && item !== null && Reflect.get(item, 'id') === sessionId)
        }
      }
      if (typeof found === 'object' && found !== null) {
        const header: unknown = Reflect.get(found, 'header')
        const origin: unknown = typeof header === 'object' && header !== null ? Reflect.get(header, 'origin') : undefined
        return origin !== 'subagent'
      }
    }
    const persistence = this.readContextService('sessionPersistence')
    if (typeof persistence === 'object' && persistence !== null) {
      const statFn: unknown = Reflect.get(persistence, 'stat')
      if (typeof statFn === 'function') {
        try {
          const statArgs = signal === undefined ? [sessionId] : [sessionId, { signal }]
          const stored: unknown = await Promise.resolve(Reflect.apply(statFn, persistence, statArgs))
          if (typeof stored === 'object' && stored !== null) {
            const header: unknown = Reflect.get(stored, 'header')
            const origin: unknown = typeof header === 'object' && header !== null ? Reflect.get(header, 'origin') : undefined
            return origin !== 'subagent'
          }
        } catch {
          signal?.throwIfAborted()
          return false
        }
      }
    }
    return false
  }

  private async resolveSessionTarget(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<
    | { readonly kind: 'agent'; readonly agent: Agent; readonly store: WorkspaceKnowledgeAccess | null; readonly workspaceId: string | undefined }
    | { readonly kind: 'session'; readonly sessionId: string; readonly store: WorkspaceKnowledgeAccess; readonly workspaceId: string | undefined }
  > {
    const trimmed = sessionId.trim()
    if (trimmed.length === 0) {
      throw new Error('knowledge: sessionId 不能为空。')
    }
    const agents = this.ctx.get('agents')
    if (agents === undefined) {
      throw new Error('knowledge: 当前运行环境缺少 Agent 注册表。')
    }
    const liveAgent = agents.list().find(agent => agent.session.id === trimmed && agents.get(agent.id) === agent)
    if (liveAgent !== undefined) {
      if (!agents.roots().includes(liveAgent)) {
        throw new Error(`knowledge: 会话 ${trimmed} 不是当前存活的根会话 Agent。`)
      }
      const workspace = await resolveOptionalAgentWorkspaceRoot(liveAgent)
      if (workspace !== null && workspace.workspaceId !== undefined) {
        return {
          kind: 'agent',
          agent: liveAgent,
          store: this.manager.forCanonicalWorkspace(workspace.workspaceRoot, workspace.workspaceHash, workspace.workspaceId),
          workspaceId: workspace.workspaceId,
        }
      }
      if (this.manager.forGlobal !== undefined) {
        return {
          kind: 'agent',
          agent: liveAgent,
          store: this.manager.forGlobal(),
          workspaceId: undefined,
        }
      }
      return {
        kind: 'agent',
        agent: liveAgent,
        store: workspace === null
          ? null
          : this.manager.forCanonicalWorkspace(workspace.workspaceRoot, workspace.workspaceHash, workspace.workspaceId),
        workspaceId: workspace?.workspaceId,
      }
    }
    if (this.manager.forGlobal === undefined || !await this.isAuthenticatedRootSession(trimmed, signal)) {
      throw new Error(`knowledge: 会话 ${trimmed} 不是当前存活的根会话 Agent。`)
    }
    const matches = this.ctx.get('workspaceRegistry')?.list().filter(ws => ws.sessionIds.some(s => s === trimmed)) ?? []
    if (matches.length > 1) {
      throw new Error('knowledge: 当前会话具有多个官方工作区成员关系，拒绝歧义检索。')
    }
    const ws = matches[0]
    if (ws !== undefined) {
      const resolved = await this.resolveRegisteredStore(ws.id, signal ?? this.lifetime)
      return {
        kind: 'session',
        sessionId: trimmed,
        store: resolved.store,
        workspaceId: ws.id,
      }
    }
    return {
      kind: 'session',
      sessionId: trimmed,
      store: this.manager.forGlobal(),
      workspaceId: undefined,
    }
  }

  private sameSessionTarget(
    left: Awaited<ReturnType<KnowledgeUiRemote['resolveSessionTarget']>>,
    right: Awaited<ReturnType<KnowledgeUiRemote['resolveSessionTarget']>>,
  ): boolean {
    if (left.kind !== right.kind || left.workspaceId !== right.workspaceId || left.store !== right.store) {
      return false
    }
    return left.kind !== 'agent' || right.kind !== 'agent' || left.agent === right.agent
  }

  private async resolveRegisteredStore(workspaceId: string, signal: AbortSignal): Promise<{
    readonly store: WorkspaceKnowledgeAccess
    readonly validate: () => Promise<void>
    readonly path: string
    readonly hash: string
    readonly title: string | undefined
  }> {
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined) throw new Error('knowledge: 工作区注册表尚未就绪。')
    const id = WorkspaceId(workspaceId)
    const entry = registry.get(id)
    const registeredPath = entry?.path
    if (registeredPath === undefined) {
      this.manager.evictWorkspace?.(id)
      throw new Error('knowledge: 工作区未登记或已移除。')
    }
    const readDirectory = async () => {
      signal.throwIfAborted()
      if (registry.get(id)?.path !== registeredPath || await realpathNormalize(registeredPath) !== registeredPath) {
        this.manager.evictWorkspace?.(id)
        throw new Error('knowledge: 已登记工作区目录发生变化，请重新打开工作区。')
      }
      const info = await lstat(registeredPath, { bigint: true })
      if (!info.isDirectory() || registry.get(id)?.path !== registeredPath) {
        this.manager.evictWorkspace?.(id)
        throw new Error('knowledge: 已登记工作区目录已失效。')
      }
      signal.throwIfAborted()
      return info
    }
    const directory = await readDirectory()
    const hash = computeWorkspaceHash(registeredPath)
    const store = this.manager.forCanonicalWorkspace(registeredPath, hash, id, entry?.title)
    return {
      store,
      path: registeredPath,
      hash,
      title: entry?.title,
      async validate() {
        const latest = await readDirectory()
        if (latest.dev !== directory.dev || latest.ino !== directory.ino) {
          throw new Error('knowledge: 已登记工作区目录发生变化，请重试。')
        }
      },
    }
  }

  /**
   * Read the active backend's non-secret connection state.
   * @param signal - Request cancellation signal.
   * @returns Current non-secret RAGFlow connection summary.
   */
  @Remote
  async ragflowConnection(signal: AbortSignal): Promise<RagflowConnectionState> {
    const combined = this.control(signal)
    const result = await this.ragflow?.connection()
    combined.throwIfAborted()
    return result ?? { active: false, endpoint: '', keyConfigured: false }
  }

  /**
   * Save a credential for this self-managed service endpoint in the Host credential store.
   * @param endpoint - Normalized external RAGFlow endpoint URL.
   * @param key - API key issued by the external RAGFlow service.
   * @param signal - Request cancellation signal.
   * @returns True when the credential store accepted the key.
   */
  @Remote
  async setRagflowCredential(endpoint: string, key: string, signal: AbortSignal): Promise<boolean> {
    const combined = this.control(signal)
    if (this.ragflow === undefined) throw new Error('knowledge: 当前知识库未使用 RAGFlow。')
    return this.ragflow.setCredential(endpoint, key, combined)
  }

  /**
   * Provision a private dataset for the explicitly requested registered workspace.
   * @param workspaceId - Registered workspace identity.
   * @param signal - Request cancellation signal.
   * @returns Provisioned private dataset identifier.
   */
  @Remote({ resources: { workspace: WorkspaceId } })
  async createPrivateDataset(workspaceId: string, signal: AbortSignal): Promise<string> {
    const combined = this.control(signal)
    if (this.ragflow === undefined) throw new Error('knowledge: 当前知识库未使用 RAGFlow。')
    const { validate } = await this.resolveRegisteredStore(workspaceId, combined)
    return this.ragflow.createPrivateDataset(workspaceId, combined, validate)
  }

  /**
   * Inspect local RAGFlow runtime availability (remote-only mode returns unavailable).
   * @param signal - Request cancellation signal.
   * @returns Current runtime status summary.
   */
  @Remote
  async ragflowRuntimeStatus(signal: AbortSignal): Promise<RagflowRuntimeStatus> {
    const combined = this.control(signal)
    if (this.ragflow?.runtime !== undefined) return this.ragflow.runtime.status(combined)
    return UNAVAILABLE_RAGFLOW_RUNTIME_STATUS
  }

  /**
   * Legacy local RAGFlow runtime start hook (remote-only mode returns unavailable).
   * @param signal - Request cancellation signal.
   * @returns Current runtime status summary.
   */
  @Remote
  async ragflowRuntimeStart(signal: AbortSignal): Promise<RagflowRuntimeStatus> {
    const combined = this.control(signal)
    if (this.ragflow?.runtime !== undefined) return this.ragflow.runtime.start(combined)
    return UNAVAILABLE_RAGFLOW_RUNTIME_STATUS
  }

  /**
   * Legacy local RAGFlow runtime stop hook (remote-only mode returns unavailable).
   * @param signal - Request cancellation signal.
   * @returns Current runtime status summary.
   */
  @Remote
  async ragflowRuntimeStop(signal: AbortSignal): Promise<RagflowRuntimeStatus> {
    const combined = this.control(signal)
    if (this.ragflow?.runtime !== undefined) return this.ragflow.runtime.stop(combined)
    return UNAVAILABLE_RAGFLOW_RUNTIME_STATUS
  }

  /**
   * Probe loopback Ollama and LM Studio endpoints for ready local embedding models.
   * @param signal - Request cancellation signal.
   * @returns Per-target probe outcomes in default target order.
   */
  @Remote
  async discoverLocalEmbeddings(signal: AbortSignal): Promise<readonly LocalEmbeddingProbeOutcome[]> {
    const combined = this.control(signal)
    const { outcomes } = await discoverLocalEmbeddingEndpoints({ signal: combined })
    combined.throwIfAborted()
    return outcomes
  }

  /**
   * Test connectivity and vector dimensions for a local loopback or remote HTTPS embedding endpoint.
   * Automatically resolves stored Bailian credentials when testing an official DashScope HTTPS host without an explicit key.
   * @param request - Target provider hint, endpoint URL, model identifier, and optional API key.
   * @param signal - Request cancellation signal.
   * @returns Discriminated probe result with dimensions and latency, or a secret-redacted error message.
   */
  @Remote
  async testEmbeddingConnection(
    request: EmbeddingProbeRequest,
    signal: AbortSignal,
  ): Promise<EmbeddingProbeResult> {
    const combined = this.control(signal)
    let normalizedEndpoint: string
    try {
      normalizedEndpoint = normalizeEmbeddingProbeEndpoint(request.endpoint)
    } catch (error) {
      return {
        ok: false,
        latencyMs: 0,
        error: error instanceof Error ? error.message : String(error),
      }
    }

    const explicitKey = request.apiKey?.trim()
    let resolvedKey = explicitKey !== undefined && explicitKey.length > 0 ? explicitKey : undefined
    const provider = request.provider?.trim().toLowerCase()
    const parsedEndpoint = URL.parse(normalizedEndpoint)
    const isOfficialBailianHttps = parsedEndpoint !== null
      && parsedEndpoint.protocol === 'https:'
      && (parsedEndpoint.hostname === 'dashscope.aliyuncs.com' || parsedEndpoint.hostname === 'dashscope-intl.aliyuncs.com')

    if (resolvedKey === undefined && provider === 'bailian' && !isOfficialBailianHttps) {
      return {
        ok: false,
        latencyMs: 0,
        error: '百炼词向量仅支持官方 DashScope HTTPS 接口地址。',
      }
    }

    if (resolvedKey === undefined && (provider === 'bailian' || (provider === undefined && isOfficialBailianHttps))) {
      resolvedKey = await readBailianEmbeddingKey(this.ctx.get('credentials'), process.env)
      combined.throwIfAborted()
      if (resolvedKey === undefined && provider === 'bailian') {
        return {
          ok: false,
          latencyMs: 0,
          error: '请先在「模型」或「语音通话」设置中保存百炼 API 密钥。',
        }
      }
    }

    return probeEmbeddingConnection(
      {
        ...(request.provider === undefined ? {} : { provider: request.provider }),
        endpoint: normalizedEndpoint,
        model: request.model,
        ...(resolvedKey === undefined ? {} : { apiKey: resolvedKey }),
      },
      { signal: combined },
    )
  }

  /**
   * Read the effective source (`custom`, `bundled`, or `none`) and built-in desktop availability
   * of local CPU PP-OCRv5 runtime and model directories.
   * @param signal - Request cancellation signal.
   * @returns Current local PDF OCR source and built-in readiness indicator.
   */
  @Remote
  localPdfOcrStatus(signal: AbortSignal): Promise<KnowledgeLocalPdfOcrStatus> {
    return Promise.resolve().then(() => {
      this.control(signal)
      if (this.getLocalPdfOcrStatus !== undefined) {
        return this.getLocalPdfOcrStatus()
      }
      const bundledAvailable = resolveBundledLocalPdfOcrPaths() !== undefined
      return { source: bundledAvailable ? 'bundled' : 'none', bundledAvailable }
    })
  }

  /**
   * Inspect candidate local OCR runtime and PP-OCRv5 model directories in a 5-second disposable subprocess.
   * When both directory inputs are blank and the desktop built-in runtime is present, inspects the built-in paths.
   * @param runtimeDirectory - Candidate absolute path to the external OCR runtime directory (or empty for bundled check).
   * @param modelDirectory - Candidate absolute path to the PP-OCRv5 model directory (or empty for bundled check).
   * @param signal - Request cancellation signal.
   * @returns Whitelisted package, model hash, and CPU engine initialization diagnostics.
   */
  @Remote
  async inspectLocalPdfOcr(
    runtimeDirectory: string,
    modelDirectory: string,
    signal: AbortSignal,
  ): Promise<KnowledgeOcrInspectionResult> {
    const combined = this.control(signal)
    if (runtimeDirectory.trim().length === 0 && modelDirectory.trim().length === 0) {
      const bundled = resolveBundledLocalPdfOcrPaths()
      if (bundled !== undefined) {
        return inspectLocalPdfOcrDirectories(bundled, combined)
      }
    }
    return inspectLocalPdfOcrDirectories({ runtimeDirectory, modelDirectory }, combined)
  }

  /**
   * Read index status for a registered workspace, including those without open Sessions.
   * @param workspaceId - Registered workspace identity.
   * @param signal - Request cancellation signal.
   * @returns Current committed index status.
   */
  @Remote({ resources: { workspace: WorkspaceId } })
  async workspaceStatus(workspaceId: string, signal: AbortSignal): Promise<KnowledgeStatus> {
    const combined = this.control(signal)
    const { store, validate } = await this.resolveRegisteredStore(workspaceId, combined)
    const status = await store.status(combined)
    await validate()
    return status
  }

  /**
   * Revoke the owner-selected original and its retained revisions after checking the observed version.
   * @param workspaceId - Registered workspace identity.
   * @param path - Logical `.avenlo/knowledge/` document path.
   * @param expectedSha256 - Observed current SHA-256 digest.
   * @param expectedRevisionId - Observed current UUIDv4 revision identifier.
   * @param signal - Request cancellation signal.
   */
  @Remote({ resources: { workspace: WorkspaceId } })
  async removeWorkspaceOriginal(
    workspaceId: string, path: string, expectedSha256: string, expectedRevisionId: string, signal: AbortSignal,
  ): Promise<void> {
    const combined = this.control(signal)
    if (!/^[a-f0-9]{64}$/u.test(expectedSha256) || !KNOWLEDGE_REVISION_ID.test(expectedRevisionId)) throw new Error('knowledge: 资料版本无效。')
    const { store, validate } = await this.resolveRegisteredStore(workspaceId, combined)
    if (!store.removeOriginal) throw new Error('knowledge: 当前后端不支持移除原件。')
    try {
      await store.removeOriginal(path, expectedSha256, combined, validate, expectedRevisionId)
      this.onStoreMutated?.()
      emitKnowledgeRevisionChanged(this.ctx, {
        workspaceId,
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

  /**
   * Follow committed index updates for a registered workspace.
   * @param workspaceId - Registered workspace identity.
   * @param signal - Stream cancellation signal.
   * @returns Initial and subsequent committed status snapshots.
   */
  @Remote({ mode: 'stream', resources: { workspace: WorkspaceId } })
  async * watchWorkspaceStatus(workspaceId: string, signal: AbortSignal): AsyncIterable<KnowledgeStatus> {
    const combined = this.control(signal)
    const { store, validate } = await this.resolveRegisteredStore(workspaceId, combined)
    for await (const status of store.watchStatus(combined)) {
      await validate()
      if (combined.aborted) return
      yield status
    }
  }

  /**
   * Incrementally synchronize the registered workspace or selected relative paths within it.
   * @param workspaceId - Registered workspace identity.
   * @param paths - Relative targets or undefined for a complete scan.
   * @param signal - Request cancellation signal.
   * @returns Committed index synchronization summary.
   */
  @Remote({ resources: { workspace: WorkspaceId } })
  async syncWorkspace(workspaceId: string, paths: readonly string[] | undefined, signal: AbortSignal): Promise<KnowledgeSyncSummary> {
    const combined = this.control(signal)
    if (paths?.some(path => parse(path.trim()).root !== '') === true) {
      throw new Error('knowledge: 局部同步只接受工作区内的相对路径。')
    }
    const { store, validate } = await this.resolveRegisteredStore(workspaceId, combined)
    const summary = await store.sync({ ...(paths === undefined ? {} : { paths }), signal: combined, validateWorkspace: validate })
    this.onStoreMutated?.()
    emitKnowledgeRevisionChanged(this.ctx, {
      workspaceId,
      reason: 'workspace-synced',
    })
    return summary
  }

  /**
   * Return a page of file diagnostics for the registered workspace's existing index.
   * @param workspaceId - Registered workspace identity.
   * @param offset - Zero-based first row.
   * @param limit - Page size between 1 and 100.
   * @param signal - Request cancellation signal.
   * @returns Sorted file metadata without the underlying document text.
   */
  @Remote({ resources: { workspace: WorkspaceId } })
  async workspaceFiles(workspaceId: string, offset: number, limit: number, signal: AbortSignal): Promise<KnowledgeFilePage> {
    const combined = this.control(signal)
    const { store, validate } = await this.resolveRegisteredStore(workspaceId, combined)
    const page = await store.files(offset, limit, combined)
    await validate()
    return page
  }

  private normalizeSearchFilter(filter: KnowledgeSearchFilter | undefined): KnowledgeSearchFilter {
    if (filter === undefined) return {}
    const trimmedPrefix = filter.pathPrefix?.trim()
    const trimmedLibraryId = filter.libraryId?.trim()
    return {
      ...(trimmedPrefix !== undefined && trimmedPrefix.length > 0 ? { pathPrefix: trimmedPrefix } : {}),
      ...(trimmedLibraryId !== undefined && trimmedLibraryId.length > 0 ? { libraryId: trimmedLibraryId } : {}),
      ...(filter.formats === undefined ? {} : { formats: filter.formats }),
    }
  }

  /**
   * Incrementally synchronize the registered workspace and search its index with optional path/format filters.
   * @param workspaceId - Registered workspace identity.
   * @param query - Non-empty search text of at most 256 characters after trimming.
   * @param filter - Optional relative path prefix and file-format allowlist.
   * @param signal - Request cancellation signal.
   * @returns Up to five ranked, cited excerpts after refreshing changed workspace files.
   */
  @Remote({ resources: { workspace: WorkspaceId } })
  async searchWorkspaceIndex(
    workspaceId: string,
    query: string,
    filter: KnowledgeSearchFilter | undefined,
    signal: AbortSignal,
  ): Promise<KnowledgeSearchResponse> {
    const combined = this.control(signal)
    const text = this.validateQuery(query)
    const normalizedFilter = this.normalizeSearchFilter(filter)
    const { store, validate } = await this.resolveRegisteredStore(workspaceId, combined)
    const result = await store.search(text, {
      topK: 5,
      ...normalizedFilter,
      signal: combined,
      validateWorkspace: validate,
    })
    await validate()
    if (store.original) return verifyRagliteSearch(store, workspaceId, result, combined, validate, false)
    return result
  }

  private validateQuery(query: string): string {
    const text = query.trim()
    if (text.length === 0 || text.length > 256) throw new Error('knowledge: 检索词须为 1–256 个字符。')
    return text
  }

  /**
   * Read the workspace knowledge base index status for a live root Session, or `null` when the Session has no workspace directory.
   * @param sessionId - Live root Session identifier.
   * @param signal - Request cancellation signal.
   * @returns Current workspace knowledge status, or `null` if no workspace folder is associated.
   */
  @Remote
  async status(sessionId: string, signal: AbortSignal): Promise<KnowledgeStatus | null> {
    const combined = this.control(signal)
    const target = await this.resolveSessionTarget(sessionId, combined)
    if (target.store === null) return null
    const status = await target.store.status(combined)
    const latest = await this.resolveSessionTarget(sessionId, combined)
    if (!this.sameSessionTarget(target, latest)) return null
    return status
  }

  /**
   * Follow committed index changes for the owner-selected root Session's current workspace.
   * @param sessionId - Live or historical root Session identifying the workspace association.
   * @param signal - Stream cancellation signal.
   * @returns Current status followed by committed workspace or global changes, or `null` if unbound.
   */
  @Remote({ mode: 'stream' })
  async * watchStatus(sessionId: string, signal: AbortSignal): AsyncIterable<KnowledgeStatus | null> {
    const combined = this.control(signal)
    const target = await this.resolveSessionTarget(sessionId, combined)
    if (target.store === null) {
      if (!combined.aborted) yield null
      return
    }
    for await (const next of target.store.watchStatus(combined)) {
      const latest = await this.resolveSessionTarget(sessionId, combined)
      if (!this.sameSessionTarget(target, latest)) return
      if (combined.aborted) return
      yield next
    }
  }

  /** Incrementally synchronize the selected workspace and verify retrieval against its committed index.
   * @param sessionId - Live or historical root Session identifying the workspace association.
   * @param query - Non-empty search text of at most 256 characters after trimming.
   * @param filter - Optional relative path prefix and file-format allowlist.
   * @param signal - Request cancellation signal.
   * @returns Up to five ranked, cited excerpts after refreshing changed workspace files.
   */
  @Remote
  async searchIndex(
    sessionId: string,
    query: string,
    filter: KnowledgeSearchFilter | undefined,
    signal: AbortSignal,
  ): Promise<KnowledgeSearchResponse> {
    const combined = this.control(signal)
    const text = this.validateQuery(query)
    const normalizedFilter = this.normalizeSearchFilter(filter)
    const target = await this.resolveSessionTarget(sessionId, combined)
    const store = target.store
    if (store === null) throw new Error('knowledge: 当前会话未关联工作区，无法检索。')
    const validateWorkspace = async () => {
      combined.throwIfAborted()
      const latest = await this.resolveSessionTarget(sessionId, combined)
      if (!this.sameSessionTarget(target, latest)) {
        throw new Error('knowledge: 工作区关联已变化，请重试。')
      }
    }
    const result = await store.search(text, { topK: 5, ...normalizedFilter, signal: combined, validateWorkspace })
    await validateWorkspace()
    if (store.original !== undefined) {
      return verifyRagliteSearch(store, target.workspaceId, result, combined, validateWorkspace, false)
    }
    return result
  }

  /**
   * Run an incremental synchronization on the workspace or global store associated with a root Session.
   * @param sessionId - Live or historical root Session identifier.
   * @param signal - Request cancellation signal.
   * @returns Synchronization summary for the Session's knowledge scope.
   */
  @Remote
  async sync(sessionId: string, signal: AbortSignal): Promise<KnowledgeSyncSummary> {
    const combined = this.control(signal)
    const target = await this.resolveSessionTarget(sessionId, combined)
    const store = target.store
    if (store === null) {
      throw new Error('knowledge: 当前会话未关联工作区目录，无法执行同步。')
    }
    const summary = await store.sync({
      signal: combined,
      validateWorkspace: async () => {
        combined.throwIfAborted()
        const latest = await this.resolveSessionTarget(sessionId, combined)
        if (!this.sameSessionTarget(target, latest)) {
          throw new Error('knowledge: 工作区关联已变化，请重试。')
        }
      },
    })
    this.onStoreMutated?.()
    emitKnowledgeRevisionChanged(this.ctx, {
      ...(target.workspaceId === undefined ? {} : { workspaceId: target.workspaceId }),
      reason: 'workspace-synced',
    })
    return summary
  }

  /**
   * Import one local file from a Host sibling plugin directly into the Session's knowledge store.
   * @param sessionId - Live or historical root Session identifier.
   * @param filePath - Canonical readable local file path.
   * @param name - Display filename for the upload.
   * @param signal - Request cancellation signal.
   * @returns Upload result preserving structured `KnowledgeUploadError` details.
   */
  async importLocalFileForSession(
    sessionId: string,
    filePath: string,
    name: string,
    signal: AbortSignal,
  ): Promise<KnowledgeUploadResult> {
    const combined = AbortSignal.any([this.lifetime, signal])
    try {
      combined.throwIfAborted()
      const target = await this.resolveSessionTarget(sessionId, combined)
      if (target.store === null) {
        return {
          ok: false,
          error: {
            code: 'knowledge/workspace-unavailable',
            message: '当前会话未关联工作区或资料库，无法存入知识库。',
            details: {},
          },
        }
      }
      const validateWorkspace = async () => {
        combined.throwIfAborted()
        const latest = await this.resolveSessionTarget(sessionId, combined)
        if (!this.sameSessionTarget(target, latest)) {
          throw new KnowledgeUploadError('knowledge/workspace-unavailable', '工作区或会话状态已变化，请重试。')
        }
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const stream = createReadStream(filePath)
          stream.on('data', (chunk) => {
            controller.enqueue(typeof chunk === 'string' ? Buffer.from(chunk) : new Uint8Array(chunk))
          })
          stream.once('end', () => {
            controller.close()
          })
          stream.once('error', (error) => {
            controller.error(error)
          })
          combined.addEventListener('abort', () => {
            stream.destroy()
          }, { once: true })
        },
      })
      const value = await target.store.importOriginal({
        name,
        body,
        signal: combined,
        validateWorkspace,
        reportIncomplete: (error) => {
          const tag = error instanceof Error ? error.name : typeof error
          this.ctx.logger.warn('avenlo-knowledge: 桌宠导入清理或索引未完成（%s）', tag)
        },
      })
      await validateWorkspace()
      this.onStoreMutated?.()
      emitKnowledgeRevisionChanged(this.ctx, {
        ...(target.workspaceId === undefined ? {} : { workspaceId: target.workspaceId }),
        ...(value.file?.libraryId === undefined ? {} : { libraryId: value.file.libraryId }),
        reason: 'document-imported',
      })
      return { ok: true, value }
    } catch (error) {
      if (combined.aborted) {
        return { ok: false, error: { code: 'knowledge/upload-cancelled', message: '导入已取消。', details: {} } }
      }
      if (error instanceof KnowledgeUploadError) {
        return { ok: false, error: { code: error.code, message: error.message, details: {} } }
      }
      const tag = error instanceof Error ? error.name : typeof error
      this.ctx.logger.warn('avenlo-knowledge: 桌宠导入知识库失败（%s）', tag)
      return {
        ok: false,
        error: {
          code: 'knowledge/upload-failed',
          message: '无法存入知识库，请检查文件格式或目录权限后重试。',
          details: {},
        },
      }
    }
  }

  /**
   * Read a bounded knowledge-base passage for a Host sibling plugin (e.g. `avenlo_graph_read_material` resolving `kb` sources).
   * Attempts direct `store.read` by path/page/line first, falling back to a bounded index search when exact path lookup misses.
   * @param sessionId - Live or historical root Session identifier.
   * @param request - Target knowledge source coordinates (`path`, `label`, `page`, `line`, `maxChars`).
   * @param signal - Optional cancellation signal.
   * @returns Structured excerpt result with `found: true` and bounded content, or `found: false` when unavailable.
   */
  async readSourceForSession(
    sessionId: string,
    request: {
      readonly path?: string
      readonly label?: string
      readonly page?: number
      readonly line?: number
      readonly maxChars?: number
    },
    signal?: AbortSignal,
  ): Promise<{
    readonly found: boolean
    readonly path?: string
    readonly content?: string
    readonly page?: number
    readonly startLine?: number
    readonly endLine?: number
    readonly section?: string
    readonly libraryName?: string
    readonly truncated?: boolean
    readonly reason?: string
  }> {
    const combined = signal === undefined ? this.lifetime : AbortSignal.any([this.lifetime, signal])
    combined.throwIfAborted()
    const target = await this.resolveSessionTarget(sessionId, combined)
    const store = target.store
    if (store === null) {
      return { found: false, reason: 'no-knowledge-store' }
    }
    const maxChars = Math.max(256, Math.min(32_000, Math.trunc(request.maxChars ?? 16_000)))
    const cleanPath = typeof request.path === 'string' ? request.path.trim() : ''
    const cleanLabel = typeof request.label === 'string' ? request.label.trim() : ''
    const clipContent = (raw: string): { readonly content: string; readonly truncated: boolean } => {
      if (raw.length <= maxChars) return { content: raw, truncated: false }
      return { content: raw.slice(0, maxChars), truncated: true }
    }

    if (cleanPath !== '' && typeof store.read === 'function') {
      const slice = {
        ...(typeof request.page === 'number' && Number.isFinite(request.page) && request.page >= 1
          ? { page: Math.trunc(request.page) }
          : {}),
        ...(typeof request.line === 'number' && Number.isFinite(request.line) && request.line >= 1
          ? { startLine: Math.max(1, Math.trunc(request.line) - 10), endLine: Math.trunc(request.line) + 30 }
          : {}),
      }
      try {
        const readResult = await store.read(cleanPath, slice, combined)
        const clipped = clipContent(readResult.content)
        return {
          found: true,
          path: readResult.path,
          content: clipped.content,
          ...(readResult.page === undefined ? {} : { page: readResult.page }),
          ...(readResult.startLine === undefined ? {} : { startLine: readResult.startLine }),
          ...(readResult.endLine === undefined ? {} : { endLine: readResult.endLine }),
          ...(readResult.libraryName === undefined ? {} : { libraryName: readResult.libraryName }),
          ...(clipped.truncated ? { truncated: true } : {}),
        }
      } catch {
        // Fall through to indexed search when direct path lookup does not match exact stored key.
      }
    }

    const queryText = (cleanLabel !== '' ? cleanLabel : cleanPath).slice(0, 256).trim()
    if (queryText === '') {
      return { found: false, reason: 'empty-source' }
    }
    try {
      const searchRes = await store.search(queryText, {
        topK: 5,
        ...(cleanPath !== '' ? { pathPrefix: cleanPath } : {}),
        signal: combined,
      })
      const hits = searchRes.hits.length > 0
        ? searchRes.hits
        : (cleanPath !== ''
          ? (await store.search(queryText, { topK: 5, signal: combined })).hits
          : [])
      const best = hits.find(hit => (
        (cleanPath === '' || hit.path === cleanPath || hit.path.endsWith(`/${cleanPath}`))
        && (request.page === undefined || hit.page === request.page)
      )) ?? hits[0]
      if (best === undefined) {
        return { found: false, reason: 'not-found' }
      }
      const clipped = clipContent(best.snippet)
      return {
        found: true,
        path: best.path,
        content: clipped.content,
        ...(best.page === undefined ? {} : { page: best.page }),
        ...(best.startLine === undefined ? {} : { startLine: best.startLine }),
        ...(best.endLine === undefined ? {} : { endLine: best.endLine }),
        ...(best.section === undefined ? {} : { section: best.section }),
        ...(best.libraryName === undefined ? {} : { libraryName: best.libraryName }),
        ...(clipped.truncated ? { truncated: true } : {}),
      }
    } catch {
      return { found: false, reason: 'search-failed' }
    }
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

  /**
   * List all standalone RAGLite libraries, automatically adopting any legacy workspace directories.
   * @param signal - Request cancellation signal.
   * @returns Sorted independent library summaries with attachment metadata.
   */
  @Remote
  async listLibraries(signal: AbortSignal): Promise<readonly KnowledgeLibrarySummary[]> {
    const combined = this.control(signal)
    return this.requireLibraries().listLibraries(combined)
  }

  /**
   * Create a new named independent RAGLite library.
   * @param name - Display name (1–80 characters).
   * @param signal - Request cancellation signal.
   * @returns Newly created library summary.
   */
  @Remote
  async createLibrary(name: string, signal: AbortSignal): Promise<KnowledgeLibrarySummary> {
    const combined = this.control(signal)
    const created = await this.requireLibraries().createLibrary(name, combined)
    emitKnowledgeRevisionChanged(this.ctx, {
      libraryId: created.id,
      reason: 'library-created',
    })
    return created
  }

  /**
   * Rename an independent RAGLite library without re-indexing its contents.
   * @param libraryId - Independent library identifier.
   * @param name - New display name (1–80 characters).
   * @param signal - Request cancellation signal.
   * @returns Updated library summary.
   */
  @Remote
  async renameLibrary(libraryId: string, name: string, signal: AbortSignal): Promise<KnowledgeLibrarySummary> {
    const combined = this.control(signal)
    return this.requireLibraries().renameLibrary(libraryId, name, combined)
  }

  /**
   * Permanently delete an independent library and detach it from all workspaces.
   * @param libraryId - Independent library identifier.
   * @param signal - Request cancellation signal.
   */
  @Remote
  async deleteLibrary(libraryId: string, signal: AbortSignal): Promise<void> {
    const combined = this.control(signal)
    await this.requireLibraries().deleteLibrary(libraryId, combined)
    this.onStoreMutated?.()
    emitKnowledgeRevisionChanged(this.ctx, {
      libraryId,
      reason: 'library-deleted',
    })
  }

  /**
   * Read the libraries mounted on a registered workspace together with the global library catalog.
   * @param workspaceId - Registered workspace identifier.
   * @param signal - Request cancellation signal.
   * @returns Current workspace library attachments and default upload target.
   */
  @Remote({ resources: { workspace: WorkspaceId } })
  async workspaceLibraries(workspaceId: string, signal: AbortSignal): Promise<WorkspaceLibraryBinding> {
    const combined = this.control(signal)
    const { path, title } = await this.resolveRegisteredStore(workspaceId, combined)
    return this.requireLibraries().workspaceLibraries(WorkspaceId(workspaceId), path, title, combined)
  }

  /**
   * Replace the mounted library list and default upload target for a registered workspace.
   * @param workspaceId - Registered workspace identifier.
   * @param attachedLibraryIds - Ordered library identifiers attached to this workspace.
   * @param defaultLibraryId - Default upload target library ID, or `null` when detached.
   * @param signal - Request cancellation signal.
   * @returns Updated workspace binding state.
   */
  @Remote({ resources: { workspace: WorkspaceId } })
  async setWorkspaceLibraries(
    workspaceId: string,
    attachedLibraryIds: readonly string[],
    defaultLibraryId: string | null,
    signal: AbortSignal,
  ): Promise<WorkspaceLibraryBinding> {
    const combined = this.control(signal)
    const { path, title } = await this.resolveRegisteredStore(workspaceId, combined)
    const binding = await this.requireLibraries().setWorkspaceLibraries(
      WorkspaceId(workspaceId), attachedLibraryIds, defaultLibraryId, path, title, combined,
    )
    this.onStoreMutated?.()
    emitKnowledgeRevisionChanged(this.ctx, {
      workspaceId,
      ...(binding.defaultLibraryId === null ? {} : { libraryId: binding.defaultLibraryId }),
      reason: 'workspace-libraries-updated',
    })
    return binding
  }

  /**
   * Read index statistics for a specific standalone RAGLite library.
   * @param libraryId - Independent library identifier.
   * @param signal - Request cancellation signal.
   * @returns Committed index summary for the target library.
   */
  @Remote
  async libraryStatus(libraryId: string, signal: AbortSignal): Promise<KnowledgeStatus> {
    const combined = this.control(signal)
    const { store } = await this.requireLibraries().forLibrary(libraryId, undefined, combined)
    return store.status(combined)
  }

  /**
   * Read paginated file diagnostics for a specific standalone RAGLite library.
   * @param libraryId - Independent library identifier.
   * @param offset - Zero-based starting row.
   * @param limit - Page size between 1 and 100.
   * @param signal - Request cancellation signal.
   * @returns File diagnostic page including vector model keys.
   */
  @Remote
  async libraryFiles(libraryId: string, offset: number, limit: number, signal: AbortSignal): Promise<KnowledgeFilePage> {
    const combined = this.control(signal)
    const { store } = await this.requireLibraries().forLibrary(libraryId, undefined, combined)
    return store.files(offset, limit, combined)
  }

  /**
   * Synchronize a specific standalone RAGLite library (optionally within an attached consented workspace).
   * @param libraryId - Independent library identifier.
   * @param workspaceId - Optional attached workspace supplying Bailian consent.
   * @param signal - Request cancellation signal.
   * @returns Synchronization summary for the library.
   */
  @Remote
  async syncLibrary(
    libraryId: string,
    workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<KnowledgeSyncSummary> {
    const combined = this.control(signal)
    const consent = await this.resolveConsentWorkspace(libraryId, workspaceId, combined)
    const { store } = await this.requireLibraries().forLibrary(libraryId, consent, combined)
    const summary = await store.sync({ signal: combined })
    this.onStoreMutated?.()
    emitKnowledgeRevisionChanged(this.ctx, {
      ...(consent?.workspaceId === undefined ? {} : { workspaceId: consent.workspaceId }),
      libraryId,
      reason: 'library-synced',
    })
    return summary
  }

  /**
   * Search a specific standalone RAGLite library with optional path/format filters.
   * @param libraryId - Independent library identifier.
   * @param query - Non-empty search query (1–256 chars).
   * @param filter - Optional path prefix and format filter.
   * @param workspaceId - Optional attached workspace supplying Bailian consent and citation binding.
   * @param signal - Request cancellation signal.
   * @returns Verified search hits and PDF page citations.
   */
  @Remote
  async searchLibrary(
    libraryId: string,
    query: string,
    filter: KnowledgeSearchFilter | undefined,
    workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<KnowledgeSearchResponse> {
    const combined = this.control(signal)
    const text = this.validateQuery(query)
    const normalizedFilter = this.normalizeSearchFilter(filter)
    const consent = await this.resolveConsentWorkspace(libraryId, workspaceId, combined)
    const { store } = await this.requireLibraries().forLibrary(libraryId, consent, combined)
    const validate = () => {
      combined.throwIfAborted()
      return Promise.resolve()
    }
    const result = await store.search(text, { topK: 5, ...normalizedFilter, signal: combined, validateWorkspace: validate })
    if (store.original) {
      return verifyRagliteSearch(store, consent?.workspaceId ?? '', result, combined, validate, false)
    }
    return result
  }

  /**
   * Revoke an original stored inside a specific standalone RAGLite library.
   * @param libraryId - Independent library identifier.
   * @param path - Logical `.avenlo/knowledge/` path.
   * @param expectedSha256 - Observed SHA-256 digest.
   * @param expectedRevisionId - Observed UUIDv4 revision identifier.
   * @param signal - Request cancellation signal.
   */
  @Remote
  async removeLibraryOriginal(
    libraryId: string,
    path: string,
    expectedSha256: string,
    expectedRevisionId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const combined = this.control(signal)
    if (!/^[a-f0-9]{64}$/u.test(expectedSha256) || !KNOWLEDGE_REVISION_ID.test(expectedRevisionId)) {
      throw new Error('knowledge: 资料版本无效。')
    }
    const { store } = await this.requireLibraries().forLibrary(libraryId, undefined, combined)
    if (!store.removeOriginal) throw new Error('knowledge: 当前后端不支持移除原件。')
    try {
      await store.removeOriginal(path, expectedSha256, combined, undefined, expectedRevisionId)
      this.onStoreMutated?.()
      emitKnowledgeRevisionChanged(this.ctx, {
        libraryId,
        reason: 'document-removed',
      })
    } catch (error) {
      if (error instanceof KnowledgeUploadError && error.code === 'knowledge/version-conflict') {
        throw new RemoteError(error.code, error.message, {}, { cause: error })
      }
      throw error
    }
  }
}
