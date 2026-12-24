/**
 * Owner-only Typert Remote surface for Session, registered workspace, and standalone library knowledge bases.
 * Never imports or writes `pluginState`.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/remote
 */

import { lstat } from 'node:fs/promises'
import { parse } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-client-connection'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { realpathNormalize, WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { z } from 'zod'
import type { WorkspaceKnowledgeAccess, WorkspaceKnowledgeAccessManager } from './access.ts'
import { readBailianEmbeddingKey } from './bailian-embedding.ts'
import { createDiskFileStream } from './disk-file-stream.ts'
import { normalizeEmbeddingProbeEndpoint, testEmbeddingConnection as probeEmbeddingConnection } from './embedding-probe.ts'
import { debugKnowledgeOptionalError, emitKnowledgeRevisionChanged } from './events.ts'
import { discoverLocalEmbeddingEndpoints } from './local-embedding-discovery.ts'
import { inspectLocalPdfOcr as inspectLocalPdfOcrDirectories, resolveBundledLocalPdfOcrPaths } from './local-pdf-ocr.ts'
import { EMPTY_ISOLATED_KNOWLEDGE_STORE, readSessionMemoryLens, type SessionMemoryLens } from './memory-lens.ts'
import {
  readCitationPreview as readCitationPreviewFromStore,
  readSourcePassageFromStore,
  type SessionSourcePassageRequest,
  type SessionSourcePassageResult,
} from './raglite/citation-grounding.ts'
import { verifyRagliteSearch } from './raglite/citations.ts'
import { isMissing, UnavailableOriginalError } from './raglite/originals.ts'
import { isPlainRecord, pickDefined } from './shared/utils.ts'
import type {
  CitationPreviewRequest, CitationPreviewResult, EmbeddingProbeRequest, EmbeddingProbeResult, KnowledgeFilePage,
  KnowledgeLibrarySummary, KnowledgeLocalPdfOcrStatus, KnowledgeOcrInspectionResult, KnowledgeSearchFilter,
  KnowledgeSearchResponse, KnowledgeStatus, KnowledgeSyncSummary, KnowledgeUploadResult, LocalEmbeddingProbeOutcome,
  RagflowConnectionState, RagflowRuntimeStatus, WorkspaceLibraryBinding,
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

const SHA256_HEX = /^[a-f0-9]{64}$/u
const ORIGINAL_SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "sandbox; default-src 'none'",
} as const
const BAILIAN_OFFICIAL_HOSTS = new Set(['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com'])

const revisionPairSchema = z.object({
  expectedSha256: z.string().regex(SHA256_HEX),
  expectedRevisionId: z.string().regex(KNOWLEDGE_REVISION_ID),
})
const querySchema = z.string().trim().min(1).max(256)
const syncPathsSchema = z.array(z.string()).refine(paths => paths.every(path => parse(path.trim()).root === ''))

type StoreTargetSpec =
  | { readonly kind: 'workspace'; readonly workspaceId: string }
  | { readonly kind: 'library'; readonly libraryId: string; readonly workspaceId?: string }

interface ResolvedTargetStore {
  readonly store: WorkspaceKnowledgeAccess
  readonly validate: () => Promise<void>
  readonly workspaceId?: string
  readonly libraryId?: string
}

interface SessionTargetBase {
  readonly workspaceId: string | undefined
  readonly lens: SessionMemoryLens
}

type SessionTarget =
  | (SessionTargetBase & { readonly kind: 'agent'; readonly agent: Agent; readonly store: WorkspaceKnowledgeAccess | null })
  | (SessionTargetBase & { readonly kind: 'session'; readonly sessionId: string; readonly store: WorkspaceKnowledgeAccess })

function isRootOriginRecord(value: unknown): boolean {
  if (!isPlainRecord(value)) return false
  const header: unknown = value['header']
  const origin: unknown = isPlainRecord(header) ? header['origin'] : undefined
  return origin !== 'subagent'
}

function normalizeSearchFilter(filter: KnowledgeSearchFilter | undefined): KnowledgeSearchFilter {
  if (filter === undefined) return {}
  const pathPrefix = filter.pathPrefix?.trim()
  const libraryId = filter.libraryId?.trim()
  return pickDefined({
    pathPrefix: pathPrefix !== undefined && pathPrefix.length > 0 ? pathPrefix : undefined,
    libraryId: libraryId !== undefined && libraryId.length > 0 ? libraryId : undefined,
    formats: filter.formats,
  })
}

function validateQuery(query: string): string {
  const parsed = querySchema.safeParse(query)
  if (!parsed.success) throw new Error('knowledge: 检索词须为 1–256 个字符。')
  return parsed.data
}

function parseOriginalParams(params: URLSearchParams) {
  const keys = ['workspaceId', 'libraryId', 'path', 'sha256', 'revisionId', 'sessionId'] as const
  if (keys.some(key => params.getAll(key).length > 1)) return null
  const workspaceId = params.get('workspaceId') || null
  const libraryId = params.get('libraryId') || null
  const path = params.get('path')
  const sha256 = params.get('sha256')
  const revisionId = params.get('revisionId')
  const sessionId = params.get('sessionId')
  if ((!workspaceId && !libraryId) || !path || !sha256 || !SHA256_HEX.test(sha256)
    || !revisionId || !KNOWLEDGE_REVISION_ID.test(revisionId)
    || (libraryId !== null && !KNOWLEDGE_REVISION_ID.test(libraryId))
    || sessionId === '') {
    return null
  }
  return { workspaceId, libraryId, path, sha256, revisionId, sessionId }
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
        path: KNOWLEDGE_ORIGINAL_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: request => this.openOriginal(request),
      }), 'avenlo-knowledge: verified original route')
    })
  }

  private translateUploadFailure(
    error: unknown,
    combined: AbortSignal,
    cancelMessage: string,
    fallbackMessage: string,
    logPrefix: string,
  ): KnowledgeUploadResult {
    if (combined.aborted) {
      return { ok: false, error: { code: 'knowledge/upload-cancelled', message: cancelMessage, details: {} } }
    }
    if (error instanceof KnowledgeUploadError) {
      return { ok: false, error: { code: error.code, message: error.message, details: {} } }
    }
    this.ctx.logger.warn('%s（%s）', logPrefix, error instanceof Error ? error.name : typeof error)
    return { ok: false, error: { code: 'knowledge/upload-failed', message: fallbackMessage, details: {} } }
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
        name,
        body,
        signal: combined,
        validateWorkspace,
        ...pickDefined({ libraryId, expectedSha256, expectedRevisionId }),
        reportIncomplete: (error) => {
          this.ctx.logger.warn('avenlo-knowledge: 上传清理或索引未完成（%s）', error instanceof Error ? error.name : typeof error)
        },
      })
      await validateWorkspace()
      this.onStoreMutated?.()
      emitKnowledgeRevisionChanged(this.ctx, {
        ...pickDefined({ workspaceId, libraryId: value.file?.libraryId ?? libraryId }),
        reason: expectedSha256 !== undefined || expectedRevisionId !== undefined ? 'document-replaced' : 'document-imported',
      })
      return { ok: true, value }
    } catch (error) {
      if (body !== null && !body.locked) {
        void body.cancel().catch((cancelErr: unknown) => {
          debugKnowledgeOptionalError(this.ctx, 'upload-body-cancel', cancelErr)
        })
      }
      return this.translateUploadFailure(
        error, combined, '上传已取消。', '无法保存资料，请检查工作区目录权限后重试。', 'avenlo-knowledge: 上传失败',
      )
    }
  }

  private async openOriginal(request: Request): Promise<Response> {
    const headers = ORIGINAL_SECURITY_HEADERS
    const parsed = parseOriginalParams(new URL(request.url).searchParams)
    if (parsed === null) return new Response(null, { status: 400, headers })
    const { workspaceId: id, libraryId, path, sha256, revisionId, sessionId } = parsed
    const signal = AbortSignal.any([this.lifetime, request.signal])
    const readLens = (): SessionMemoryLens | undefined => (sessionId === null ? undefined : readSessionMemoryLens(this.ctx, sessionId))

    const resolveSessionWorkspace = async (lens: SessionMemoryLens | undefined): Promise<boolean> => {
      if (sessionId === null) return true
      if (lens === 'incognito') return false
      const allowGlobalAutoAttach = lens === undefined || lens === 'full'
      const matches = this.ctx.get('workspaceRegistry')?.list().filter(ws => ws.sessionIds.some(s => s === sessionId))
      if (!id) {
        if (!allowGlobalAutoAttach || libraryId === null || !this.manager.forGlobal || !this.manager.libraries) return false
        if ((matches?.length ?? 0) > 1) return false
        const ws = matches?.length === 1 ? matches[0] : undefined
        if (ws !== undefined) return this.manager.libraries.isLibraryAttached(ws.id, ws.path, ws.title, libraryId, signal, { lens })
        return this.isAuthenticatedRootSession(sessionId, signal)
      }
      const ws = matches?.length === 1 ? matches[0] : undefined
      if (ws === undefined || ws.id !== id) return false
      if (libraryId !== null && this.manager.libraries !== undefined) {
        return this.manager.libraries.isLibraryAttached(ws.id, ws.path, ws.title, libraryId, signal, { lens, allowGlobalAutoAttach })
      }
      return true
    }

    try {
      const initialLens = readLens()
      if (!await resolveSessionWorkspace(initialLens)) return new Response(null, { status: 403, headers })
      let original: { bytes: Uint8Array; format: string }
      if (id === null && libraryId !== null) {
        if (this.manager.libraries === undefined) return new Response(null, { status: 404, headers })
        const { store } = await this.manager.libraries.forLibrary(libraryId, undefined, signal)
        if (!store.original) return new Response(null, { status: 404, headers })
        original = await store.original(path, sha256, signal, revisionId)
      } else {
        if (id === null) return new Response(null, { status: 400, headers })
        const { store, validate } = await this.resolveRegisteredStore(id, signal, initialLens)
        if (!store.original) return new Response(null, { status: 404, headers })
        original = await store.original(path, sha256, signal, revisionId, libraryId ?? undefined)
        await validate()
      }
      if (!await resolveSessionWorkspace(readLens())) return new Response(null, { status: 403, headers })
      return new Response(Uint8Array.from(original.bytes).buffer, {
        headers: { ...headers, 'content-type': original.format === 'pdf' ? 'application/pdf' : 'application/octet-stream' },
      })
    } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof UnavailableOriginalError) && !isMissing(error)) {
        debugKnowledgeOptionalError(this.ctx, 'open-original', error)
      }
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
    const ctxObj: unknown = this.ctx
    if (typeof ctxObj === 'object' && ctxObj !== null && 'get' in ctxObj && typeof ctxObj.get === 'function') {
      try {
        return (ctxObj as { get(key: string): unknown }).get(name)
      } catch (error) {
        debugKnowledgeOptionalError(this.ctx, `context-service-${name}`, error)
        return undefined
      }
    }
    return Reflect.get(this.ctx, name)
  }

  private async isAuthenticatedRootSession(sessionId: string, signal?: AbortSignal): Promise<boolean> {
    const agents = this.ctx.get('agents')
    const liveAgent = agents?.list().find(agent => agent.session.id === sessionId && agents.get(agent.id) === agent)
    if (liveAgent !== undefined) return agents?.roots().includes(liveAgent) === true

    const sessions = this.readContextService('sessions')
    if (isPlainRecord(sessions)) {
      let found: unknown = typeof sessions['get'] === 'function'
        ? (sessions as { get(id: string): unknown }).get(sessionId)
        : undefined
      if (found === undefined && typeof sessions['list'] === 'function') {
        const items: unknown = (sessions as { list(): unknown }).list()
        if (Array.isArray(items)) found = items.find((item: unknown) => isPlainRecord(item) && item['id'] === sessionId)
      }
      if (found !== undefined) return isRootOriginRecord(found)
    }

    const persistence = this.readContextService('sessionPersistence')
    if (isPlainRecord(persistence) && typeof persistence['stat'] === 'function') {
      const statService = persistence as { stat(id: string, opts?: { readonly signal?: AbortSignal }): unknown }
      try {
        const stored: unknown = await Promise.resolve(
          signal === undefined ? statService.stat(sessionId) : statService.stat(sessionId, { signal }),
        )
        if (stored !== undefined) return isRootOriginRecord(stored)
      } catch (error) {
        signal?.throwIfAborted()
        if (!isMissing(error)) {
          debugKnowledgeOptionalError(this.ctx, 'session-persistence-stat', error)
        }
        return false
      }
    }
    return false
  }

  private async resolveSessionTarget(sessionId: string, signal?: AbortSignal): Promise<SessionTarget> {
    const trimmed = sessionId.trim()
    if (trimmed.length === 0) throw new Error('knowledge: sessionId 不能为空。')
    const agents = this.ctx.get('agents')
    if (agents === undefined) throw new Error('knowledge: 当前运行环境缺少 Agent 注册表。')
    const lens = readSessionMemoryLens(this.ctx, trimmed)
    const empty = EMPTY_ISOLATED_KNOWLEDGE_STORE

    const liveAgent = agents.list().find(agent => agent.session.id === trimmed && agents.get(agent.id) === agent)
    if (liveAgent !== undefined) {
      if (!agents.roots().includes(liveAgent)) throw new Error(`knowledge: 会话 ${trimmed} 不是当前存活的根会话 Agent。`)
      if (lens === 'incognito') return { kind: 'agent', agent: liveAgent, store: empty, workspaceId: undefined, lens }
      const workspace = await resolveOptionalAgentWorkspaceRoot(liveAgent)
      if (workspace !== null && workspace.workspaceId !== undefined) {
        const store = this.manager.forCanonicalWorkspace(
          workspace.workspaceRoot, workspace.workspaceHash, workspace.workspaceId, undefined, { lens },
        )
        return { kind: 'agent', agent: liveAgent, store, workspaceId: workspace.workspaceId, lens }
      }
      if (this.manager.forGlobal !== undefined) {
        return { kind: 'agent', agent: liveAgent, store: lens === 'full' ? this.manager.forGlobal() : empty, workspaceId: undefined, lens }
      }
      const store = workspace === null
        ? null
        : this.manager.forCanonicalWorkspace(
          workspace.workspaceRoot, workspace.workspaceHash, workspace.workspaceId, undefined, { lens },
        )
      return { kind: 'agent', agent: liveAgent, store, workspaceId: workspace?.workspaceId, lens }
    }

    if (this.manager.forGlobal === undefined || !await this.isAuthenticatedRootSession(trimmed, signal)) {
      throw new Error(`knowledge: 会话 ${trimmed} 不是当前存活的根会话 Agent。`)
    }
    if (lens === 'incognito') return { kind: 'session', sessionId: trimmed, store: empty, workspaceId: undefined, lens }
    const matches = this.ctx.get('workspaceRegistry')?.list().filter(ws => ws.sessionIds.some(s => s === trimmed)) ?? []
    if (matches.length > 1) throw new Error('knowledge: 当前会话具有多个官方工作区成员关系，拒绝歧义检索。')
    const ws = matches[0]
    if (ws !== undefined) {
      const resolved = await this.resolveRegisteredStore(ws.id, signal ?? this.lifetime, lens)
      return { kind: 'session', sessionId: trimmed, store: resolved.store, workspaceId: ws.id, lens }
    }
    return { kind: 'session', sessionId: trimmed, store: lens === 'full' ? this.manager.forGlobal() : empty, workspaceId: undefined, lens }
  }

  private sameSessionTarget(left: SessionTarget, right: SessionTarget): boolean {
    return left.kind === right.kind
      && left.lens === right.lens
      && left.workspaceId === right.workspaceId
      && left.store === right.store
      && (left.kind !== 'agent' || right.kind !== 'agent' || left.agent === right.agent)
  }

  private async resolveRegisteredStore(workspaceId: string, signal: AbortSignal, lens?: SessionMemoryLens): Promise<{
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
    const store = this.manager.forCanonicalWorkspace(registeredPath, hash, id, entry?.title, lens === undefined ? undefined : { lens })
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
      if (!this.sameSessionTarget(target, latest)) throw new Error('knowledge: 工作区关联已变化，请重试。')
    }
  }

  private requireRagflow(): RagflowSettingsAccess {
    if (this.ragflow === undefined) throw new Error('knowledge: 当前知识库未使用 RAGFlow。')
    return this.ragflow
  }

  /** Inspect whether the external RAGFlow connection is configured, reachable, and authenticated. */
  @Remote
  async ragflowConnection(signal: AbortSignal): Promise<RagflowConnectionState> {
    this.control(signal).throwIfAborted()
    if (this.ragflow === undefined) return { active: false, endpoint: '', keyConfigured: false }
    return this.ragflow.connection()
  }

  /** Store or update the external RAGFlow endpoint URL and API key. */
  @Remote
  async setRagflowCredential(endpoint: string, key: string, signal: AbortSignal): Promise<boolean> {
    const combined = this.control(signal)
    return this.requireRagflow().setCredential(endpoint, key, combined)
  }

  /** Provision a private dataset for the explicitly requested registered workspace. */
  @Remote({ resources: { workspace: WorkspaceId } })
  async createPrivateDataset(workspaceId: string, signal: AbortSignal): Promise<string> {
    const combined = this.control(signal)
    const ragflow = this.requireRagflow()
    const { validate } = await this.resolveRegisteredStore(workspaceId, combined)
    return ragflow.createPrivateDataset(workspaceId, combined, validate)
  }

  /** Inspect local RAGFlow runtime availability (remote-only mode returns unavailable). */
  @Remote
  async ragflowRuntimeStatus(signal: AbortSignal): Promise<RagflowRuntimeStatus> {
    const combined = this.control(signal)
    return this.ragflow?.runtime !== undefined ? this.ragflow.runtime.status(combined) : UNAVAILABLE_RAGFLOW_RUNTIME_STATUS
  }

  /** Legacy local RAGFlow runtime start hook (remote-only mode returns unavailable). */
  @Remote
  async ragflowRuntimeStart(signal: AbortSignal): Promise<RagflowRuntimeStatus> {
    const combined = this.control(signal)
    return this.ragflow?.runtime !== undefined ? this.ragflow.runtime.start(combined) : UNAVAILABLE_RAGFLOW_RUNTIME_STATUS
  }

  /** Legacy local RAGFlow runtime stop hook (remote-only mode returns unavailable). */
  @Remote
  async ragflowRuntimeStop(signal: AbortSignal): Promise<RagflowRuntimeStatus> {
    const combined = this.control(signal)
    return this.ragflow?.runtime !== undefined ? this.ragflow.runtime.stop(combined) : UNAVAILABLE_RAGFLOW_RUNTIME_STATUS
  }

  /** Probe loopback Ollama and LM Studio endpoints for ready local embedding models. */
  @Remote
  async discoverLocalEmbeddings(signal: AbortSignal): Promise<readonly LocalEmbeddingProbeOutcome[]> {
    const result = await discoverLocalEmbeddingEndpoints({ signal: this.control(signal) })
    return result.outcomes
  }

  /** Test connectivity and vector dimensions for a local loopback or remote HTTPS embedding endpoint. */
  @Remote
  async testEmbeddingConnection(request: EmbeddingProbeRequest, signal: AbortSignal): Promise<EmbeddingProbeResult> {
    const combined = this.control(signal)
    let normalizedEndpoint: string
    try {
      normalizedEndpoint = normalizeEmbeddingProbeEndpoint(request.endpoint)
    } catch (error) {
      return { ok: false, latencyMs: 0, error: error instanceof Error ? error.message : String(error) }
    }
    const explicitKey = request.apiKey?.trim()
    let apiKey = explicitKey !== undefined && explicitKey.length > 0 ? explicitKey : undefined
    const provider = request.provider?.trim().toLowerCase()
    const parsedEndpoint = URL.parse(normalizedEndpoint)
    const isOfficialBailianHttps = parsedEndpoint?.protocol === 'https:' && BAILIAN_OFFICIAL_HOSTS.has(parsedEndpoint.hostname)

    if (apiKey === undefined && provider === 'bailian' && !isOfficialBailianHttps) {
      return { ok: false, latencyMs: 0, error: '百炼词向量仅支持官方 DashScope HTTPS 接口地址。' }
    }
    if (apiKey === undefined && (provider === 'bailian' || (provider === undefined && isOfficialBailianHttps))) {
      apiKey = await readBailianEmbeddingKey(this.ctx.get('credentials'), process.env)
      combined.throwIfAborted()
      if (apiKey === undefined && provider === 'bailian') {
        return { ok: false, latencyMs: 0, error: '请先在「模型」或「语音通话」设置中保存百炼 API 密钥。' }
      }
    }
    return probeEmbeddingConnection(
      { endpoint: normalizedEndpoint, model: request.model, ...pickDefined({ provider: request.provider, apiKey }) },
      { signal: combined },
    )
  }

  /** Read the effective source (`custom`, `bundled`, or `none`) and availability of local PDF OCR. */
  @Remote
  localPdfOcrStatus(signal: AbortSignal): Promise<KnowledgeLocalPdfOcrStatus> {
    return Promise.resolve().then(() => {
      this.control(signal)
      if (this.getLocalPdfOcrStatus !== undefined) return this.getLocalPdfOcrStatus()
      const bundledAvailable = resolveBundledLocalPdfOcrPaths() !== undefined
      return { source: bundledAvailable ? 'bundled' : 'none', bundledAvailable }
    })
  }

  /** Inspect candidate local OCR runtime and PP-OCRv5 model directories in a disposable subprocess. */
  @Remote
  async inspectLocalPdfOcr(
    runtimeDirectory: string,
    modelDirectory: string,
    signal: AbortSignal,
  ): Promise<KnowledgeOcrInspectionResult> {
    const combined = this.control(signal)
    if (runtimeDirectory.trim().length === 0 && modelDirectory.trim().length === 0) {
      const bundled = resolveBundledLocalPdfOcrPaths()
      if (bundled !== undefined) return inspectLocalPdfOcrDirectories(bundled, combined)
    }
    return inspectLocalPdfOcrDirectories({ runtimeDirectory, modelDirectory }, combined)
  }

  /** Read index status for a registered workspace, including those without open Sessions. */
  @Remote({ resources: { workspace: WorkspaceId } })
  async workspaceStatus(workspaceId: string, signal: AbortSignal): Promise<KnowledgeStatus> {
    return this.runStoreStatus({ kind: 'workspace', workspaceId }, this.control(signal))
  }

  /** Revoke the owner-selected original and its retained revisions after checking the observed version. */
  @Remote({ resources: { workspace: WorkspaceId } })
  async removeWorkspaceOriginal(
    workspaceId: string, path: string, expectedSha256: string, expectedRevisionId: string, signal: AbortSignal,
  ): Promise<void> {
    await this.runRemoveOriginal({ kind: 'workspace', workspaceId }, path, expectedSha256, expectedRevisionId, this.control(signal))
  }

  /** Follow committed index updates for a registered workspace. */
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

  /** Incrementally synchronize the registered workspace or selected relative paths within it. */
  @Remote({ resources: { workspace: WorkspaceId } })
  async syncWorkspace(workspaceId: string, paths: readonly string[] | undefined, signal: AbortSignal): Promise<KnowledgeSyncSummary> {
    return this.runStoreSync({ kind: 'workspace', workspaceId }, paths, this.control(signal))
  }

  /** Return a page of file diagnostics for the registered workspace's existing index. */
  @Remote({ resources: { workspace: WorkspaceId } })
  async workspaceFiles(workspaceId: string, offset: number, limit: number, signal: AbortSignal): Promise<KnowledgeFilePage> {
    return this.runStoreFiles({ kind: 'workspace', workspaceId }, offset, limit, this.control(signal))
  }

  /** Search the registered workspace index with optional path/format filters. */
  @Remote({ resources: { workspace: WorkspaceId } })
  async searchWorkspaceIndex(
    workspaceId: string, query: string, filter: KnowledgeSearchFilter | undefined, signal: AbortSignal,
  ): Promise<KnowledgeSearchResponse> {
    return this.runStoreSearch({ kind: 'workspace', workspaceId }, query, filter, this.control(signal))
  }

  /** Read the workspace knowledge base index status for a live root Session, or `null` when unbound. */
  @Remote
  async status(sessionId: string, signal: AbortSignal): Promise<KnowledgeStatus | null> {
    const combined = this.control(signal)
    const target = await this.resolveSessionTarget(sessionId, combined)
    if (target.store === null) return null
    const status = await target.store.status(combined)
    const latest = await this.resolveSessionTarget(sessionId, combined)
    return this.sameSessionTarget(target, latest) ? status : null
  }

  /** Follow committed index changes for the owner-selected root Session's current workspace. */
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
      if (!this.sameSessionTarget(target, latest) || combined.aborted) return
      yield next
    }
  }

  /** Search and verify retrieval against the selected root Session's committed index. */
  @Remote
  async searchIndex(
    sessionId: string, query: string, filter: KnowledgeSearchFilter | undefined, signal: AbortSignal,
  ): Promise<KnowledgeSearchResponse> {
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

  /** Run an incremental synchronization on the workspace or global store associated with a root Session. */
  @Remote
  async sync(sessionId: string, signal: AbortSignal): Promise<KnowledgeSyncSummary> {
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

  /** Import one local file from a Host sibling plugin directly into the Session's knowledge store. */
  async importLocalFileForSession(
    sessionId: string, filePath: string, name: string, signal: AbortSignal,
  ): Promise<KnowledgeUploadResult> {
    const combined = AbortSignal.any([this.lifetime, signal])
    let body: ReadableStream<Uint8Array> | undefined
    try {
      combined.throwIfAborted()
      const target = await this.resolveSessionTarget(sessionId, combined)
      if (target.store === null) {
        return {
          ok: false,
          error: { code: 'knowledge/workspace-unavailable', message: '当前会话未关联工作区或资料库，无法存入知识库。', details: {} },
        }
      }
      const validateWorkspace = async () => {
        combined.throwIfAborted()
        const latest = await this.resolveSessionTarget(sessionId, combined)
        if (!this.sameSessionTarget(target, latest)) {
          throw new KnowledgeUploadError('knowledge/workspace-unavailable', '工作区或会话状态已变化，请重试。')
        }
      }
      body = createDiskFileStream(filePath, combined)
      const value = await target.store.importOriginal({
        name,
        body,
        signal: combined,
        validateWorkspace,
        reportIncomplete: (error) => {
          this.ctx.logger.warn('avenlo-knowledge: 桌宠导入清理或索引未完成（%s）', error instanceof Error ? error.name : typeof error)
        },
      })
      await validateWorkspace()
      this.onStoreMutated?.()
      emitKnowledgeRevisionChanged(this.ctx, {
        ...pickDefined({ workspaceId: target.workspaceId, libraryId: value.file?.libraryId }),
        reason: 'document-imported',
      })
      return { ok: true, value }
    } catch (error) {
      if (body !== undefined && !body.locked) {
        void body.cancel().catch((cancelErr: unknown) => {
          this.ctx.logger.debug('knowledge: import stream cancel skipped: %s', cancelErr)
        })
      }
      return this.translateUploadFailure(
        error, combined, '导入已取消。', '无法存入知识库，请检查文件格式或目录权限后重试。', 'avenlo-knowledge: 桌宠导入知识库失败',
      )
    }
  }

  /** Read a bounded knowledge-base passage for a Host sibling plugin (direct path lookup with search fallback). */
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

  /** List all standalone RAGLite libraries, automatically adopting any legacy workspace directories. */
  @Remote
  async listLibraries(signal: AbortSignal): Promise<readonly KnowledgeLibrarySummary[]> {
    return this.requireLibraries().listLibraries(this.control(signal))
  }

  /** Create a new standalone named RAGLite library. */
  @Remote
  async createLibrary(name: string, signal: AbortSignal): Promise<KnowledgeLibrarySummary> {
    const created = await this.requireLibraries().createLibrary(name, this.control(signal))
    emitKnowledgeRevisionChanged(this.ctx, { libraryId: created.id, reason: 'library-created' })
    return created
  }

  /** Rename an existing standalone RAGLite library. */
  @Remote
  async renameLibrary(libraryId: string, name: string, signal: AbortSignal): Promise<KnowledgeLibrarySummary> {
    return this.requireLibraries().renameLibrary(libraryId, name, this.control(signal))
  }

  /** Delete an independent RAGLite library and revoke all workspace bindings and files owned by it. */
  @Remote
  async deleteLibrary(libraryId: string, signal: AbortSignal): Promise<void> {
    await this.requireLibraries().deleteLibrary(libraryId, this.control(signal))
    this.onStoreMutated?.()
    emitKnowledgeRevisionChanged(this.ctx, { libraryId, reason: 'library-deleted' })
  }

  /** Read the libraries mounted on a registered workspace together with the global library catalog. */
  @Remote({ resources: { workspace: WorkspaceId } })
  async workspaceLibraries(workspaceId: string, signal: AbortSignal): Promise<WorkspaceLibraryBinding> {
    const combined = this.control(signal)
    const { path, title } = await this.resolveRegisteredStore(workspaceId, combined)
    return this.requireLibraries().workspaceLibraries(WorkspaceId(workspaceId), path, title, combined)
  }

  /** Replace the mounted library list and default upload target for a registered workspace. */
  @Remote({ resources: { workspace: WorkspaceId } })
  async setWorkspaceLibraries(
    workspaceId: string, attachedLibraryIds: readonly string[], defaultLibraryId: string | null, signal: AbortSignal,
  ): Promise<WorkspaceLibraryBinding> {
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

  /** Read index statistics for a specific standalone RAGLite library. */
  @Remote
  async libraryStatus(libraryId: string, signal: AbortSignal): Promise<KnowledgeStatus> {
    return this.runStoreStatus({ kind: 'library', libraryId }, this.control(signal))
  }

  /** Read paginated indexed file metadata for a specific standalone RAGLite library. */
  @Remote
  async libraryFiles(libraryId: string, offset: number, limit: number, signal: AbortSignal): Promise<KnowledgeFilePage> {
    return this.runStoreFiles({ kind: 'library', libraryId }, offset, limit, this.control(signal))
  }

  /** Synchronize a specific standalone RAGLite library (optionally within an attached consented workspace). */
  @Remote
  async syncLibrary(libraryId: string, workspaceId: string | undefined, signal: AbortSignal): Promise<KnowledgeSyncSummary> {
    return this.runStoreSync({ kind: 'library', libraryId, ...pickDefined({ workspaceId }) }, undefined, this.control(signal))
  }

  /** Search a specific standalone RAGLite library with optional path/format filters. */
  @Remote
  async searchLibrary(
    libraryId: string,
    query: string,
    filter: KnowledgeSearchFilter | undefined,
    workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<KnowledgeSearchResponse> {
    return this.runStoreSearch({ kind: 'library', libraryId, ...pickDefined({ workspaceId }) }, query, filter, this.control(signal))
  }

  /** Revoke an original stored inside a specific standalone RAGLite library. */
  @Remote
  async removeLibraryOriginal(
    libraryId: string, path: string, expectedSha256: string, expectedRevisionId: string, signal: AbortSignal,
  ): Promise<void> {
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

  /** Return canonical local folders linked to a standalone RAGLite library. */
  @Remote
  async listLinkedFolders(libraryId: string, signal: AbortSignal): Promise<readonly string[]> {
    return this.requireLibraries().listLinkedFolders?.(libraryId, this.control(signal)) ?? []
  }

  /** Link an arbitrary local folder to a standalone library and perform initial delta indexing. */
  @Remote
  async linkLibraryFolder(libraryId: string, folderPath: string, signal: AbortSignal): Promise<readonly string[]> {
    return this.mutateLibraryFolder('link', libraryId, folderPath, this.control(signal))
  }

  /** Unlink a local folder from a standalone library and purge its indexed documents. */
  @Remote
  async unlinkLibraryFolder(libraryId: string, folderPath: string, signal: AbortSignal): Promise<readonly string[]> {
    return this.mutateLibraryFolder('unlink', libraryId, folderPath, this.control(signal))
  }

  /** Read a verified citation excerpt with exact quote highlight offsets and live SHA-256 staleness state. */
  @Remote
  async readCitationPreview(request: CitationPreviewRequest, signal: AbortSignal): Promise<CitationPreviewResult> {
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
