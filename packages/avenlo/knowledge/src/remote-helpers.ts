/**
 * Internal pure helpers and stateless orchestration routines extracted from `knowledge/src/remote.ts`.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/remote-helpers
 */

import { lstat } from 'node:fs/promises'
import { parse } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { realpathNormalize, WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { z } from 'zod'
import type { WorkspaceKnowledgeAccess, WorkspaceKnowledgeAccessManager } from './access.ts'
import { readBailianEmbeddingKey } from './bailian-embedding.ts'
import { createDiskFileStream } from './disk-file-stream.ts'
import { normalizeEmbeddingProbeEndpoint, testEmbeddingConnection as probeEmbeddingConnection } from './embedding-probe.ts'
import { debugKnowledgeOptionalError, emitKnowledgeRevisionChanged } from './events.ts'
import { isMissing, UnavailableOriginalError } from './raglite/originals.ts'
import { isPlainRecord, pickDefined } from './shared/utils.ts'
import { MAX_KB_VERIFICATION_ANSWER_CHARS, type KbTurnCoordinator } from './turn-coordination.ts'
import type {
  EmbeddingProbeRequest, EmbeddingProbeResult, KnowledgeSearchFilter, KnowledgeUploadResult,
} from './types.ts'
import { handleKnowledgeUpload, KNOWLEDGE_ORIGINAL_PATH, KNOWLEDGE_REVISION_ID, KNOWLEDGE_UPLOAD_PATH, KnowledgeUploadError } from './upload.ts'
import { computeWorkspaceHash, getWorkspaceDirectoryPath, resolveOptionalAgentWorkspaceRoot } from './workspace.ts'
import { isLiveRootAgent } from './tools.ts'

/** Strict 64-character lowercase SHA-256 hex pattern. */
export const SHA256_HEX = /^[a-f0-9]{64}$/u

/** Owner-only JSON endpoint verifying settled assistant answers against retained turn KB excerpts. */
export const KNOWLEDGE_VERIFY_CITATIONS_PATH = '/api/avenlo/knowledge/verify-citations'

const MAX_VERIFY_CITATIONS_BODY_BYTES = 256 * 1024
const verifyCitationsRequestSchema = z.object({
  sessionId: z.string().trim().min(1).max(256),
  answerText: z.string().max(MAX_KB_VERIFICATION_ANSWER_CHARS),
  turn: z.number().int().nonnegative().optional(),
})

/** Sandbox security headers attached to every verified original download response. */
export const ORIGINAL_SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "sandbox; default-src 'none'",
} as const

const BAILIAN_OFFICIAL_HOSTS = new Set(['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com'])

/** Schema validating paired SHA-256 and revision identifiers for optimistic concurrency. */
export const revisionPairSchema = z.object({
  expectedSha256: z.string().regex(SHA256_HEX),
  expectedRevisionId: z.string().regex(KNOWLEDGE_REVISION_ID),
})

const querySchema = z.string().trim().min(1).max(256)

/** Schema rejecting absolute or rooted paths in partial workspace sync requests. */
export const syncPathsSchema = z.array(z.string()).refine(paths => paths.every(path => parse(path.trim()).root === ''))

/** Discriminated target selector for workspace vs standalone library store operations. */
export type StoreTargetSpec =
  | { readonly kind: 'workspace'; readonly workspaceId: string }
  | { readonly kind: 'library'; readonly libraryId: string; readonly workspaceId?: string }

/** Resolved store handle paired with its re-validation guard. */
export interface ResolvedTargetStore {
  readonly store: WorkspaceKnowledgeAccess
  readonly validate: () => Promise<void>
  readonly workspaceId?: string
  readonly libraryId?: string
}

interface SessionTargetBase {
  readonly workspaceId: string | undefined
}

/** Resolved session-bound knowledge access target. */
export type SessionTarget =
  | (SessionTargetBase & { readonly kind: 'agent'; readonly agent: Agent; readonly store: WorkspaceKnowledgeAccess | null })
  | (SessionTargetBase & { readonly kind: 'session'; readonly sessionId: string; readonly store: WorkspaceKnowledgeAccess })

/** Resolved registered workspace store along with its canonical directory metadata. */
export interface RegisteredStoreResolution {
  readonly store: WorkspaceKnowledgeAccess
  readonly validate: () => Promise<void>
  readonly path: string
  readonly hash: string
  readonly title: string | undefined
}

function isRootOriginRecord(value: unknown): boolean {
  if (!isPlainRecord(value)) return false
  const header: unknown = value['header']
  const origin: unknown = isPlainRecord(header) ? header['origin'] : undefined
  return origin !== 'subagent'
}

/** Trim and prune optional search filter fields without introducing empty keys. */
export function normalizeSearchFilter(filter: KnowledgeSearchFilter | undefined): KnowledgeSearchFilter {
  if (filter === undefined) return {}
  const pathPrefix = filter.pathPrefix?.trim()
  const libraryId = filter.libraryId?.trim()
  return pickDefined({
    pathPrefix: pathPrefix !== undefined && pathPrefix.length > 0 ? pathPrefix : undefined,
    libraryId: libraryId !== undefined && libraryId.length > 0 ? libraryId : undefined,
    formats: filter.formats,
  })
}

/** Validate and normalize a user search query string. */
export function validateQuery(query: string): string {
  const parsed = querySchema.safeParse(query)
  if (!parsed.success) throw new Error('knowledge: 检索词须为 1–256 个字符。')
  return parsed.data
}

/** Parse and validate query parameters for verified original document downloads. */
export function parseOriginalParams(params: URLSearchParams) {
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

/** Convert upload errors or aborts into the typed Remote upload result shape. */
export function translateUploadFailure(
  ctx: Context,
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
  ctx.logger.warn('%s（%s）', logPrefix, error instanceof Error ? error.name : typeof error)
  return { ok: false, error: { code: 'knowledge/upload-failed', message: fallbackMessage, details: {} } }
}

function readContextService(ctx: Context, name: string): unknown {
  const ctxObj: unknown = ctx
  if (typeof ctxObj === 'object' && ctxObj !== null && 'get' in ctxObj && typeof ctxObj.get === 'function') {
    try {
      return (ctxObj as { get(key: string): unknown }).get(name)
    } catch (error) {
      debugKnowledgeOptionalError(ctx, `context-service-${name}`, error)
      return undefined
    }
  }
  return Reflect.get(ctx, name)
}

/** Verify whether a session ID corresponds to an authenticated root (non-subagent) session. */
export async function isAuthenticatedRootSession(
  ctx: Context,
  sessionId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const agents = ctx.get('agents')
  const liveAgent = agents?.list().find(agent => agent.session.id === sessionId && agents.get(agent.id) === agent)
  if (liveAgent !== undefined) return agents !== undefined && isLiveRootAgent(agents, liveAgent)

  const sessions = readContextService(ctx, 'sessions')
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

  const persistence = readContextService(ctx, 'sessionPersistence')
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
        debugKnowledgeOptionalError(ctx, 'session-persistence-stat', error)
      }
      return false
    }
  }
  return false
}

/** Resolve and validate a registered workspace knowledge store with directory identity guard. */
export async function resolveRegisteredStoreAccess(
  ctx: Context,
  manager: WorkspaceKnowledgeAccessManager,
  workspaceId: string,
  signal: AbortSignal,
): Promise<RegisteredStoreResolution> {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) throw new Error('knowledge: 工作区注册表尚未就绪。')
  const id = WorkspaceId(workspaceId)
  const entry = registry.get(id)
  const registeredPath = getWorkspaceDirectoryPath(registry, entry)
  if (registeredPath === undefined) {
    manager.evictWorkspace?.(id)
    throw new Error('knowledge: 工作区未登记或已移除。')
  }
  const readDirectory = async () => {
    signal.throwIfAborted()
    if (
      getWorkspaceDirectoryPath(registry, registry.get(id)) !== registeredPath
      || await realpathNormalize(registeredPath) !== registeredPath
    ) {
      manager.evictWorkspace?.(id)
      throw new Error('knowledge: 已登记工作区目录发生变化，请重新打开工作区。')
    }
    const info = await lstat(registeredPath, { bigint: true })
    if (!info.isDirectory() || getWorkspaceDirectoryPath(registry, registry.get(id)) !== registeredPath) {
      manager.evictWorkspace?.(id)
      throw new Error('knowledge: 已登记工作区目录已失效。')
    }
    signal.throwIfAborted()
    return info
  }
  const directory = await readDirectory()
  const hash = computeWorkspaceHash(registeredPath)
  const store = manager.forCanonicalWorkspace(registeredPath, hash, id, entry?.title)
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

/** Resolve the knowledge store target visible to a live root agent or authenticated persisted root session. */
export async function resolveSessionTargetAccess(
  ctx: Context,
  manager: WorkspaceKnowledgeAccessManager,
  lifetime: AbortSignal,
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionTarget> {
  const trimmed = sessionId.trim()
  if (trimmed.length === 0) throw new Error('knowledge: sessionId 不能为空。')
  const agents = ctx.get('agents')
  if (agents === undefined) throw new Error('knowledge: 当前运行环境缺少 Agent 注册表。')

  const liveAgent = agents.list().find(agent => agent.session.id === trimmed && agents.get(agent.id) === agent)
  if (liveAgent !== undefined) {
    if (!isLiveRootAgent(agents, liveAgent)) throw new Error(`knowledge: 会话 ${trimmed} 不是当前存活的根会话 Agent。`)
    const workspace = await resolveOptionalAgentWorkspaceRoot(liveAgent)
    if (workspace !== null && workspace.workspaceId !== undefined) {
      const store = manager.forCanonicalWorkspace(
        workspace.workspaceRoot, workspace.workspaceHash, workspace.workspaceId,
      )
      return { kind: 'agent', agent: liveAgent, store, workspaceId: workspace.workspaceId }
    }
    if (manager.forGlobal !== undefined) {
      return { kind: 'agent', agent: liveAgent, store: manager.forGlobal(), workspaceId: undefined }
    }
    const store = workspace === null
      ? null
      : manager.forCanonicalWorkspace(
        workspace.workspaceRoot, workspace.workspaceHash, workspace.workspaceId,
      )
    return { kind: 'agent', agent: liveAgent, store, workspaceId: workspace?.workspaceId }
  }

  if (manager.forGlobal === undefined || !await isAuthenticatedRootSession(ctx, trimmed, signal)) {
    throw new Error(`knowledge: 会话 ${trimmed} 不是当前存活的根会话 Agent。`)
  }
  const matches = ctx.get('workspaceRegistry')?.list().filter(ws => ws.sessionIds.some(s => s === trimmed)) ?? []
  if (matches.length > 1) throw new Error('knowledge: 当前会话具有多个官方工作区成员关系，拒绝歧义检索。')
  const ws = matches[0]
  if (ws !== undefined) {
    const resolved = await resolveRegisteredStoreAccess(ctx, manager, ws.id, signal ?? lifetime)
    return { kind: 'session', sessionId: trimmed, store: resolved.store, workspaceId: ws.id }
  }
  return { kind: 'session', sessionId: trimmed, store: manager.forGlobal(), workspaceId: undefined }
}

/** Check whether two session targets still point at the same agent, workspace, and store instance. */
export function sameSessionTarget(left: SessionTarget, right: SessionTarget): boolean {
  return left.kind === right.kind
    && left.workspaceId === right.workspaceId
    && left.store === right.store
    && (left.kind !== 'agent' || right.kind !== 'agent' || left.agent === right.agent)
}

/** Handle streaming upload into a registered workspace or standalone library store. */
export async function uploadRegisteredWorkspaceFile(
  deps: {
    readonly ctx: Context
    readonly manager: WorkspaceKnowledgeAccessManager
    readonly lifetime: AbortSignal
    readonly onStoreMutated?: (() => void) | undefined
  },
  workspaceId: string | undefined,
  libraryId: string | undefined,
  name: string,
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
  expectedSha256?: string,
  expectedRevisionId?: string,
): Promise<KnowledgeUploadResult> {
  const { ctx, manager, lifetime, onStoreMutated } = deps
  const combined = AbortSignal.any([lifetime, signal])
  try {
    combined.throwIfAborted()
    let store: WorkspaceKnowledgeAccess
    let validateWorkspace: () => Promise<void>
    if (workspaceId !== undefined) {
      const resolved = await resolveRegisteredStoreAccess(ctx, manager, workspaceId, combined).catch((error: unknown) => {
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
      if (manager.libraries === undefined) {
        throw new KnowledgeUploadError('knowledge/workspace-unavailable', '当前知识库后端不支持独立资料库上传。')
      }
      const resolved = await manager.libraries.forLibrary(libraryId, undefined, combined).catch((error: unknown) => {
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
        ctx.logger.warn('avenlo-knowledge: 上传清理或索引未完成（%s）', error instanceof Error ? error.name : typeof error)
      },
    })
    await validateWorkspace()
    onStoreMutated?.()
    emitKnowledgeRevisionChanged(ctx, {
      ...pickDefined({ workspaceId, libraryId: value.file?.libraryId ?? libraryId }),
      reason: expectedSha256 !== undefined || expectedRevisionId !== undefined ? 'document-replaced' : 'document-imported',
    })
    return { ok: true, value }
  } catch (error) {
    if (body !== null && !body.locked) {
      void body.cancel().catch((cancelErr: unknown) => {
        debugKnowledgeOptionalError(ctx, 'upload-body-cancel', cancelErr)
      })
    }
    return translateUploadFailure(
      ctx, error, combined, '上传已取消。', '无法保存资料，请检查工作区目录权限后重试。', 'avenlo-knowledge: 上传失败',
    )
  }
}

/** Serve a verified original document download guarded by workspace/library/session checks. */
export async function openOriginalRequest(
  deps: {
    readonly ctx: Context
    readonly manager: WorkspaceKnowledgeAccessManager
    readonly lifetime: AbortSignal
  },
  request: Request,
): Promise<Response> {
  const { ctx, manager, lifetime } = deps
  const headers = ORIGINAL_SECURITY_HEADERS
  const parsed = parseOriginalParams(new URL(request.url).searchParams)
  if (parsed === null) return new Response(null, { status: 400, headers })
  const { workspaceId: id, libraryId, path, sha256, revisionId, sessionId } = parsed
  const signal = AbortSignal.any([lifetime, request.signal])

  const resolveSessionWorkspace = async (): Promise<boolean> => {
    if (sessionId === null) return true
    const registry = ctx.get('workspaceRegistry')
    const matches = registry?.list().filter(ws => ws.sessionIds.some(s => s === sessionId))
    if (!id) {
      if (libraryId === null || !manager.forGlobal || !manager.libraries) return false
      if ((matches?.length ?? 0) > 1) return false
      const ws = matches?.length === 1 ? matches[0] : undefined
      if (ws !== undefined && registry !== undefined) {
        const wsPath = getWorkspaceDirectoryPath(registry, ws)
        if (wsPath === undefined) return false
        return manager.libraries.isLibraryAttached(ws.id, wsPath, ws.title, libraryId, signal)
      }
      return isAuthenticatedRootSession(ctx, sessionId, signal)
    }
    const ws = matches?.length === 1 ? matches[0] : undefined
    if (ws === undefined || ws.id !== id) return false
    if (libraryId !== null && manager.libraries !== undefined && registry !== undefined) {
      const wsPath = getWorkspaceDirectoryPath(registry, ws)
      if (wsPath === undefined) return false
      return manager.libraries.isLibraryAttached(ws.id, wsPath, ws.title, libraryId, signal)
    }
    return true
  }

  try {
    if (!await resolveSessionWorkspace()) return new Response(null, { status: 403, headers })
    let original: { bytes: Uint8Array; format: string }
    if (id === null && libraryId !== null) {
      if (manager.libraries === undefined) return new Response(null, { status: 404, headers })
      const { store } = await manager.libraries.forLibrary(libraryId, undefined, signal)
      if (!store.original) return new Response(null, { status: 404, headers })
      original = await store.original(path, sha256, signal, revisionId)
    } else {
      if (id === null) return new Response(null, { status: 400, headers })
      const { store, validate } = await resolveRegisteredStoreAccess(ctx, manager, id, signal)
      if (!store.original) return new Response(null, { status: 404, headers })
      original = await store.original(path, sha256, signal, revisionId, libraryId ?? undefined)
      await validate()
    }
    if (!await resolveSessionWorkspace()) return new Response(null, { status: 403, headers })
    return new Response(Uint8Array.from(original.bytes).buffer, {
      headers: { ...headers, 'content-type': original.format === 'pdf' ? 'application/pdf' : 'application/octet-stream' },
    })
  } catch (error) {
    signal.throwIfAborted()
    if (!(error instanceof UnavailableOriginalError) && !isMissing(error)) {
      debugKnowledgeOptionalError(ctx, 'open-original', error)
    }
    return new Response(null, { status: 404, headers })
  }
}

/** Stream one local file from disk into the resolved Session knowledge store. */
export async function importLocalFileIntoSession(
  deps: {
    readonly ctx: Context
    readonly manager: WorkspaceKnowledgeAccessManager
    readonly lifetime: AbortSignal
    readonly onStoreMutated?: (() => void) | undefined
  },
  sessionId: string,
  filePath: string,
  name: string,
  signal: AbortSignal,
): Promise<KnowledgeUploadResult> {
  const { ctx, manager, lifetime, onStoreMutated } = deps
  const combined = AbortSignal.any([lifetime, signal])
  let body: ReadableStream<Uint8Array> | undefined
  try {
    combined.throwIfAborted()
    const target = await resolveSessionTargetAccess(ctx, manager, lifetime, sessionId, combined)
    if (target.store === null) {
      return {
        ok: false,
        error: { code: 'knowledge/workspace-unavailable', message: '当前会话未关联工作区或资料库，无法存入知识库。', details: {} },
      }
    }
    const validateWorkspace = async () => {
      combined.throwIfAborted()
      const latest = await resolveSessionTargetAccess(ctx, manager, lifetime, sessionId, combined)
      if (!sameSessionTarget(target, latest)) {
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
        ctx.logger.warn('avenlo-knowledge: 桌宠导入清理或索引未完成（%s）', error instanceof Error ? error.name : typeof error)
      },
    })
    await validateWorkspace()
    onStoreMutated?.()
    emitKnowledgeRevisionChanged(ctx, {
      ...pickDefined({ workspaceId: target.workspaceId, libraryId: value.file?.libraryId }),
      reason: 'document-imported',
    })
    return { ok: true, value }
  } catch (error) {
    if (body !== undefined && !body.locked) {
      void body.cancel().catch((cancelErr: unknown) => {
        ctx.logger.debug('knowledge: import stream cancel skipped: %s', cancelErr)
      })
    }
    return translateUploadFailure(
      ctx, error, combined, '导入已取消。', '无法存入知识库，请检查文件格式或目录权限后重试。', 'avenlo-knowledge: 桌宠导入知识库失败',
    )
  }
}

/** Validate an embedding endpoint and probe connectivity/dimensions using saved Bailian credentials when needed. */
export async function probeEmbeddingEndpointForOwner(
  ctx: Context,
  request: EmbeddingProbeRequest,
  combined: AbortSignal,
): Promise<EmbeddingProbeResult> {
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
    apiKey = await readBailianEmbeddingKey(ctx.get('credentials'), process.env)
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

async function readBoundedRequestText(request: Request, maxBytes: number): Promise<string | null> {
  if (request.body === null) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder('utf-8').decode(merged)
}

/** Verify a settled assistant answer against retained KB excerpts for an authorized root Session. */
export async function verifyAnswerCitationsRequest(
  deps: {
    readonly ctx: Context
    readonly manager: WorkspaceKnowledgeAccessManager
    readonly lifetime: AbortSignal
    readonly coordinator?: KbTurnCoordinator | undefined
  },
  request: Request,
): Promise<Response> {
  const headers = { ...ORIGINAL_SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8' }
  const signal = AbortSignal.any([deps.lifetime, request.signal])
  signal.throwIfAborted()
  const rawBody = await readBoundedRequestText(request, MAX_VERIFY_CITATIONS_BODY_BYTES)
  if (rawBody === null) return new Response(JSON.stringify({ error: 'payload too large' }), { status: 413, headers })
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawBody)
  } catch {
    return new Response(JSON.stringify({ error: 'invalid json' }), { status: 400, headers })
  }
  const parsed = verifyCitationsRequestSchema.safeParse(parsedJson)
  if (!parsed.success) {
    return new Response(JSON.stringify({ error: 'invalid request' }), { status: 400, headers })
  }
  try {
    await resolveSessionTargetAccess(deps.ctx, deps.manager, deps.lifetime, parsed.data.sessionId, signal)
  } catch (error) {
    signal.throwIfAborted()
    debugKnowledgeOptionalError(deps.ctx, 'verify-citations-auth', error)
    return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403, headers })
  }
  const result = deps.coordinator?.verifyAnswerCitations(
    parsed.data.sessionId,
    parsed.data.answerText,
    parsed.data.turn,
  ) ?? null
  return new Response(JSON.stringify(result), { status: 200, headers })
}

/** Register owner-only upload, verified original download, and citation verification HTTP routes. */
export function registerKnowledgeFetchRoutes(deps: {
  readonly ctx: Context
  readonly manager: WorkspaceKnowledgeAccessManager
  readonly lifetime: AbortSignal
  readonly onStoreMutated?: (() => void) | undefined
  readonly coordinator?: KbTurnCoordinator | undefined
}): void {
  deps.ctx.inject(['connection'], (scope) => {
    scope.effect(() => scope.connection.fetch.register({
      path: KNOWLEDGE_UPLOAD_PATH,
      methods: ['POST'],
      requestBody: 'streaming',
      fetch: request => handleKnowledgeUpload(request, (...args) => uploadRegisteredWorkspaceFile(deps, ...args)),
    }), 'avenlo-knowledge: original upload route')
    scope.effect(() => scope.connection.fetch.register({
      path: KNOWLEDGE_ORIGINAL_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: request => openOriginalRequest(deps, request),
    }), 'avenlo-knowledge: verified original route')
    scope.effect(() => scope.connection.fetch.register({
      path: KNOWLEDGE_VERIFY_CITATIONS_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => verifyAnswerCitationsRequest(deps, request),
    }), 'avenlo-knowledge: verify answer citations route')
  })
}
