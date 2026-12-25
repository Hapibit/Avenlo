/**
 * Model-facing workspace knowledge base tools
 * (`avenlo_kb_status`, `avenlo_kb_sync`, `avenlo_kb_search`, `avenlo_kb_read`, `avenlo_kb_outline`).
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/tools
 */

import { lstat, readFile, stat } from 'node:fs/promises'
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { WorkspaceKnowledgeAccess, WorkspaceKnowledgeAccessManager } from './access.ts'
import { EMPTY_ISOLATED_KNOWLEDGE_STORE, resolveEffectiveMemoryLens } from './memory-lens.ts'
import { detectVisualDensePdfPage, extractDocumentOutline } from './parsers.ts'
import {
  documentPreviewCitation,
  type KnowledgePreviewCitation,
  pdfCitation,
  verifyCitationSpans,
  verifyRagliteSearch,
  type CitationSpanCheckResult,
} from './raglite/citations.ts'
import {
  normalizeKnowledgeOutlineArgs,
  normalizeKnowledgeReadArgs,
  normalizeKnowledgeSearchArgs,
  normalizeKnowledgeStatusArgs,
  normalizeKnowledgeSyncArgs,
  type KnowledgeOutlineArguments,
  type KnowledgeReadArguments,
  type KnowledgeSearchArguments,
} from './tools-arg-aliases.ts'
import type {
  KnowledgeOutlineResult,
  KnowledgePdfCitation,
  KnowledgeReadResult,
  KnowledgeSearchHit,
  KnowledgeSearchResponse,
  RagflowKnowledgeReadResult,
} from './types.ts'
import {
  assertRealpathInsideWorkspace,
  resolveAgentWorkspaceRoot,
  resolveInsideWorkspace,
  resolveOptionalAgentWorkspaceRoot,
} from './workspace.ts'

interface OptionalKnowledgeServiceReader {
  get(name: string, strict?: boolean): unknown
}

interface ToolDeferralRegistrar {
  registerAgentTool(
    agent: Agent,
    definition: ToolDefinition,
    options: { readonly category: string; readonly keywords?: readonly string[]; readonly eager?: boolean },
  ): unknown
}

function isToolDeferralRegistrar(value: unknown): value is ToolDeferralRegistrar {
  return typeof value === 'object' && value !== null && 'registerAgentTool' in value && typeof value.registerAgentTool === 'function'
}

function isDisposerFn(value: unknown): value is () => void {
  return typeof value === 'function'
}

function registerKnowledgeToolWithDeferral(
  agent: Agent,
  definition: ToolDefinition,
  options: { readonly category: string; readonly keywords?: readonly string[]; readonly eager?: boolean },
): () => void {
  const reader: OptionalKnowledgeServiceReader = agent.ctx
  const deferral = reader.get('avenloToolDeferral')
  if (isToolDeferralRegistrar(deferral)) {
    const disposer = deferral.registerAgentTool(agent, definition, options)
    return isDisposerFn(disposer) ? () => { disposer() } : () => {}
  }
  return agent.ctx.tools.register(definition)
}

function withRagflowReadAliases(tool: ToolDefinition): ToolDefinition {
  const normalize = (rawArgs: unknown): unknown => {
    if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) return rawArgs
    const next: Record<string, unknown> = { ...(rawArgs as Record<string, unknown>) }
    for (const [alias, canonical] of [['documentId', 'document_id'], ['chunkId', 'chunk_id']] as const) {
      if (!Object.hasOwn(next, alias) || next[alias] === undefined) continue
      if (Object.hasOwn(next, canonical) && next[canonical] !== undefined) {
        throw new ToolArgsError([`knowledge: 请勿同时传入冲突的参数名：${canonical}, ${alias}`])
      }
      next[canonical] = next[alias]
      Reflect.deleteProperty(next, alias)
    }
    return next
  }
  return {
    ...tool,
    ...(tool.isConcurrencySafe === undefined ? {} : { isConcurrencySafe: args => tool.isConcurrencySafe?.(normalize(args)) ?? false }),
    ...(typeof tool.planAccess === 'function'
      ? { planAccess: args => (typeof tool.planAccess === 'function' ? tool.planAccess(normalize(args)) : undefined) }
      : {}),
    execute(rawArgs, exec) {
      return tool.execute(normalize(rawArgs), exec)
    },
  }
}

const MAX_TOOL_BYTES = 32 * 1024
const MAX_DIAGNOSTIC_ROWS = 20
const MAX_EVIDENCE_CHARS = 4000
const MAX_OUTLINE_FALLBACK_BYTES = 100 * 1024 * 1024
const MAX_OUTLINE_FILE_SCAN = 2000
const VISUAL_DENSE_PDF_HINT = '该页可能含图表/公式或为扫描页，请结合原文坐标谨慎核对细节'
const DEFERRED_KB_ADMIN_KEYWORDS = ['知识库', '同步', '状态', 'kb', 'sync', 'status'] as const

const TRIMMABLE_RESULT_ARRAY_KEYS = [
  'hits', 'supportingHits', 'documents', 'entries', 'files',
  'ocrRequiredFiles', 'errorFiles', 'added', 'updated', 'removed', 'ocrRequired', 'errors',
] as const

function modelResult(value: object, contentBaseOffset = 0): { result: string } {
  const result = JSON.stringify(value)
  if (Buffer.byteLength(result, 'utf8') <= MAX_TOOL_BYTES) {
    return { result }
  }
  const record = { ...(value as Record<string, unknown>) }
  let changed = false
  for (let pass = 0; pass < 8; pass += 1) {
    let largestKey: string | undefined
    let largestLen = 0
    for (const key of TRIMMABLE_RESULT_ARRAY_KEYS) {
      const candidate = record[key]
      if (Array.isArray(candidate) && candidate.length > largestLen) {
        largestLen = candidate.length
        largestKey = key
      }
    }
    if (largestKey === undefined || largestLen <= 1) break
    const arr = record[largestKey] as unknown[]
    const nextLen = Math.max(1, Math.floor(arr.length / 2))
    record[largestKey] = arr.slice(0, nextLen)
    changed = true
    const candidateJson = JSON.stringify({
      ...record,
      truncated: true,
      diagnostic: '结果较长，已按工具预算保留靠前条目；可缩小 path_prefix、library_id 或分页参数查看其余部分。',
    })
    if (Buffer.byteLength(candidateJson, 'utf8') <= MAX_TOOL_BYTES) {
      return { result: candidateJson }
    }
  }
  if (typeof record['content'] === 'string' && record['content'].length > 512) {
    const rawContent = record['content']
    const baseOffset = Number.isSafeInteger(contentBaseOffset) && contentBaseOffset >= 0 ? contentBaseOffset : 0
    for (let limit = Math.min(rawContent.length - 256, 2000); limit >= 256; limit = Math.floor(limit / 2)) {
      let end = limit
      if (end < rawContent.length && /[\uDC00-\uDFFF]/u.test(rawContent.charAt(end))) end -= 1
      const candidateJson = JSON.stringify({
        ...record,
        content: rawContent.slice(0, end),
        nextOffsetChars: baseOffset + end,
        truncated: true,
        diagnostic: '正文超出单次工具预算，已截断并返回 nextOffsetChars 供续读。',
      })
      if (Buffer.byteLength(candidateJson, 'utf8') <= MAX_TOOL_BYTES) {
        return { result: candidateJson }
      }
    }
  }
  if (changed) {
    for (const key of TRIMMABLE_RESULT_ARRAY_KEYS) {
      if (Array.isArray(record[key])) record[key] = []
    }
    const emptyTrimmed = JSON.stringify({
      ...record,
      truncated: true,
      diagnostic: '结果超过工具预算，已清空明细列表，请缩小查询范围。',
    })
    if (Buffer.byteLength(emptyTrimmed, 'utf8') <= MAX_TOOL_BYTES) {
      return { result: emptyTrimmed }
    }
  }
  return {
    result: JSON.stringify({ truncated: true, diagnostic: '结果超过工具预算，请缩小查询范围。' }),
  }
}

interface ModelSearchResult extends KnowledgeSearchResponse {
  readonly hits: readonly (KnowledgeSearchHit & {
    readonly verifiedSource?: (KnowledgeReadResult & { readonly stale: false } | RagflowKnowledgeReadResult)
      & { readonly nextOffsetChars?: number }
  })[]
  readonly sourceVerificationFailed?: true
  readonly queryTokenGrounding?: CitationSpanCheckResult
  readonly avenloKnowledgePreviewCitations?: readonly KnowledgePreviewCitation[]
}

const MAX_VERIFY_CLAIM_CHARS = 1000

function computeQueryTokenGrounding(
  query: string,
  hits: ModelSearchResult['hits'],
  supportingHits?: readonly (KnowledgeSearchHit & {
    readonly verifiedSource?: { readonly content: string }
  })[],
): CitationSpanCheckResult | undefined {
  const evidenceTexts: string[] = []
  for (const hit of hits) {
    if (hit.verifiedSource !== undefined && hit.verifiedSource.content.length > 0) {
      evidenceTexts.push(hit.verifiedSource.content)
    }
    if (hit.snippet.length > 0) evidenceTexts.push(hit.snippet)
  }
  for (const support of supportingHits ?? []) {
    if (support.verifiedSource !== undefined && support.verifiedSource.content.length > 0) {
      evidenceTexts.push(support.verifiedSource.content)
    }
    if (support.snippet.length > 0) evidenceTexts.push(support.snippet)
  }
  if (evidenceTexts.length === 0) return undefined
  const check = verifyCitationSpans(query, evidenceTexts)
  return check.matchedTokens.length + check.unsupportedTokens.length > 0 ? check : undefined
}

function resolveOptionalClaimCheck(
  rawClaim: string | undefined,
  evidenceText: string,
): CitationSpanCheckResult | undefined {
  if (rawClaim === undefined) return undefined
  const claim = rawClaim.trim()
  if (claim.length === 0) return undefined
  if (claim.length > MAX_VERIFY_CLAIM_CHARS) {
    throw new Error(`knowledge: verify_claim 不能超过 ${String(MAX_VERIFY_CLAIM_CHARS)} 个字符。`)
  }
  if (evidenceText.trim().length === 0) return undefined
  return verifyCitationSpans(claim, [evidenceText])
}

async function resolveFallbackOutline(
  store: WorkspaceKnowledgeAccess,
  raglite: boolean,
  workspaceRoot: string | undefined,
  rawPath: string,
  libraryId: string | undefined,
  signal: AbortSignal,
): Promise<KnowledgeOutlineResult> {
  if (store.outline !== undefined) {
    return store.outline(rawPath, raglite && libraryId !== undefined ? { libraryId } : undefined, signal)
  }
  if (store.readCitation !== undefined) {
    throw new Error('knowledge: 当前远程 RAGFlow 后端暂不支持提取文档原生目录，请改用 avenlo_kb_search 检索章节。')
  }
  if (raglite && store.original !== undefined) {
    const normalized = rawPath.replace(/\\/gu, '/').replace(/^\.\//u, '')
    if (normalized.includes('\0') || normalized.startsWith('/') || normalized.split('/').includes('..')) {
      throw new Error(`knowledge: 路径超出知识库目录边界：${rawPath}`)
    }
    let offset = 0
    while (offset < MAX_OUTLINE_FILE_SCAN) {
      signal.throwIfAborted()
      const page = await store.files(offset, 200, signal)
      const matched = page.items.find(item =>
        item.path === normalized
        && (libraryId === undefined || item.libraryId === libraryId),
      )
      if (matched !== undefined) {
        if (matched.sha256 === undefined) {
          throw new Error(`knowledge: 资料尚未就绪或缺少校验摘要，无法提取目录：${matched.path}`)
        }
        const { bytes } = await store.original(matched.path, matched.sha256, signal, matched.revisionId, matched.libraryId)
        const outline = await extractDocumentOutline(matched.path, bytes, signal)
        return {
          ...(matched.libraryId === undefined ? {} : { libraryId: matched.libraryId }),
          ...(matched.libraryName === undefined ? {} : { libraryName: matched.libraryName }),
          ...outline,
        }
      }
      if (page.items.length === 0 || offset + page.items.length >= page.total) break
      offset += page.items.length
    }
    throw new Error(`knowledge: 工作区或资料库中未找到该文档：${rawPath}`)
  }
  if (workspaceRoot !== undefined) {
    const confined = resolveInsideWorkspace(workspaceRoot, rawPath)
    if (confined.relativePath.length === 0) {
      throw new Error('knowledge: avenlo_kb_outline 需要指定具体文档路径，不能读取工作区根目录。')
    }
    await assertRealpathInsideWorkspace(workspaceRoot, confined.absolutePath)
    let info
    try {
      info = await stat(confined.absolutePath)
    } catch (error: unknown) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
        throw new Error(`knowledge: 工作区文档不存在：${confined.relativePath}`)
      }
      throw error
    }
    if (!info.isFile()) {
      throw new Error(`knowledge: 目标路径不是普通文件：${confined.relativePath}`)
    }
    if (info.size > MAX_OUTLINE_FALLBACK_BYTES) {
      throw new Error(`knowledge: 文档超过大小上限（${MAX_OUTLINE_FALLBACK_BYTES} 字节），拒绝读取目录：${confined.relativePath}`)
    }
    const bytes = await readFile(confined.absolutePath)
    signal.throwIfAborted()
    return extractDocumentOutline(confined.relativePath, bytes, signal)
  }
  throw new Error('knowledge: 当前资料后端暂不支持提取文档目录。')
}

function modelSearchResult(value: ModelSearchResult) {
  const { avenloKnowledgeCitations, avenloKnowledgePreviewCitations, supportingHits, ...payload } = value
  const hits = [...payload.hits]
  const nearby = [...supportingHits ?? []]
  while (hits.length > 0 || nearby.length > 0) {
    const truncated = hits.length < payload.hits.length || nearby.length < (supportingHits?.length ?? 0)
    const result = JSON.stringify({
      ...payload, hits, ...(nearby.length ? { supportingHits: nearby } : {}), ...(truncated ? { truncated: true } : {}),
    })
    if (Buffer.byteLength(result, 'utf8') <= MAX_TOOL_BYTES) {
      const kept = [...hits, ...nearby]
      const citations = avenloKnowledgeCitations?.filter(c => kept.some(hit =>
        (c.libraryId === undefined || hit.libraryId === c.libraryId)
        && hit.path === c.path
        && hit.sha256 === c.sha256
        && hit.revisionId === c.revisionId
        && hit.page === c.page))
      const previewCitations = avenloKnowledgePreviewCitations?.filter(pc => kept.some(hit =>
        (pc.libraryId === undefined || hit.libraryId === pc.libraryId)
        && hit.path === pc.path
        && hit.sha256 === pc.sha256
        && hit.format !== 'pdf'
        && (hit.revisionId === undefined || pc.revisionId === undefined || hit.revisionId === pc.revisionId)
        && (hit.page === undefined || pc.page === hit.page)
        && (hit.startLine === undefined || pc.startLine === hit.startLine)))
      return {
        result,
        ...(citations?.length ? { avenloKnowledgeCitations: citations } : {}),
        ...(previewCitations?.length ? { avenloKnowledgePreviewCitations: previewCitations } : {}),
      }
    }
    if (hits.length > 2 || !nearby.length) hits.pop()
    else nearby.pop()
  }
  return modelResult({ ...payload, hits, ...(payload.hits.length ? { truncated: true } : {}) })
}

function evidencePage(content: string, offset: number): { content: string; nextOffsetChars?: number } {
  if (offset > content.length || (offset > 0 && /[\uDC00-\uDFFF]/u.test(content.charAt(offset)))) {
    throw new Error('knowledge: 内容偏移无效，请使用前一次续读返回的 nextOffsetChars。')
  }
  let end = Math.min(content.length, offset + MAX_EVIDENCE_CHARS)
  if (end < content.length && /[\uDC00-\uDFFF]/u.test(content.charAt(end))) end -= 1
  return { content: content.slice(offset, end), ...(end < content.length ? { nextOffsetChars: end } : {}) }
}

const jsonTextOutput = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      result: { type: 'string', required: true },
    },
  },
  render: (_args: object, value: { result: string }) => [{ type: 'text' as const, text: value.result }],
} as const

const citedOutput = {
  ...jsonTextOutput,
  schema: { ...jsonTextOutput.schema, properties: { ...jsonTextOutput.schema.properties,
    avenloKnowledgeCitations: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
      workspaceId: { type: 'string', required: true }, libraryId: { type: 'string' }, libraryName: { type: 'string' },
      path: { type: 'string', required: true },
      sha256: { type: 'string', required: true }, revisionId: { type: 'string', required: true },
      page: { type: 'integer', required: true }, format: { type: 'string', required: true },
    } } },
    avenloKnowledgePreviewCitations: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
      workspaceId: { type: 'string', required: true }, libraryId: { type: 'string' }, libraryName: { type: 'string' },
      path: { type: 'string', required: true },
      sha256: { type: 'string', required: true }, revisionId: { type: 'string' },
      format: { type: 'string', required: true },
      page: { type: 'integer' }, startLine: { type: 'integer' }, endLine: { type: 'integer' },
      quote: { type: 'string', required: true },
    } } },
  } },
  presentationMeta: (
    _args: object,
    value: {
      avenloKnowledgeCitations?: readonly (Omit<KnowledgePdfCitation, 'format'> & { format: string })[]
      avenloKnowledgePreviewCitations?: readonly KnowledgePreviewCitation[]
    },
  ) => ({
    avenloKnowledgeCitations: (value.avenloKnowledgeCitations ?? []).map(citation => ({ ...citation })),
    ...(value.avenloKnowledgePreviewCitations?.length
      ? { avenloKnowledgePreviewCitations: value.avenloKnowledgePreviewCitations.map(citation => ({ ...citation })) }
      : {}),
  }),
} as const

/** Optional configuration for {@link registerKnowledgeTools}. */
export interface RegisterKnowledgeToolsOptions {
  /** When `true`, omits mutating `avenlo_kb_sync` and binds read-only queries to the ancestor root workspace. */
  readonly readOnly?: boolean
  /** Callback invoked synchronously after a committed `avenlo_kb_sync` so manifest caches invalidate immediately. */
  readonly onSynced?: (store: WorkspaceKnowledgeAccess, workspaceId?: string) => void
}

/**
 * Resolve the live non-subagent root Agent owning `agent` (or `agent` itself if already a live root).
 * @param agents - Active Agent registry.
 * @param agent - Candidate root or delegated subagent.
 * @returns Owning live root Agent, or `undefined` when unreachable.
 */
export function resolveRootAgent(agents: AgentRegistry, agent: Agent): Agent | undefined {
  if (agents.get(agent.id) !== agent) return undefined
  const roots = agents.roots()
  const all = agents.list()
  let current: Agent | undefined = agent
  const visited = new Set<Agent>()
  while (current !== undefined && !visited.has(current)) {
    visited.add(current)
    if (roots.includes(current) && current.session.header.origin !== 'subagent') return current
    const currentId: Agent['id'] = current.id
    const header: Agent['session']['header'] = current.session.header
    current = all.find(candidate => agents.isOwnedBy(currentId, candidate))
      ?? (header.origin === 'subagent' && header.parentSession !== undefined ? agents.get(header.parentSession) : undefined)
  }
  return undefined
}

/**
 * Register workspace knowledge base tools on a live root `Agent` or read-only subset on a subagent scope.
 * Query tools (`avenlo_kb_status`, `avenlo_kb_search`, `avenlo_kb_read`) declare `planAccess: 'read'`.
 * @param agent - Live root or delegated subagent owning the tool registrations.
 * @param manager - Process-level workspace store manager shared across same-folder root Sessions.
 * @param lifetime - Host plugin lifetime signal aborted when the plugin fiber unloads.
 * @param backend - Remote RAGFlow, embedded RAGLite, or the local compatibility entry.
 * @param options - Optional read-only restriction and sync completion hook.
 * @returns Idempotent disposer removing the registered tools from `agent.ctx.tools`.
 */
export function registerKnowledgeTools(
  agent: Agent,
  manager: WorkspaceKnowledgeAccessManager,
  lifetime: AbortSignal,
  backend: boolean | 'raglite' = false,
  options?: RegisterKnowledgeToolsOptions,
): () => void {
  const ragflow = backend === true
  const raglite = backend === 'raglite'
  const readOnly = options?.readOnly === true
  const resolveCall = async (
    caller: Agent | undefined,
    signal: AbortSignal,
    requireRoot = false,
  ): Promise<{
    readonly store: WorkspaceKnowledgeAccess
    readonly workspaceRoot?: string
    readonly workspaceId?: string
    readonly signal: AbortSignal
    readonly validate: () => Promise<void>
  }> => {
    const agents = agent.ctx.get('agents')
    if (agents === undefined || caller !== agent || agents.get(agent.id) !== agent) {
      throw new Error('knowledge: 调用方不是已登记该工具的运行中 Agent。')
    }
    const isSelfRoot = agents.roots().includes(agent) && agent.session.header.origin !== 'subagent'
    if (requireRoot && !isSelfRoot) {
      throw new Error('knowledge: 仅根会话 Agent 可直接调用该工作区知识库工具。')
    }
    const targetAgent = isSelfRoot ? agent : resolveRootAgent(agents, agent)
    if (targetAgent === undefined) {
      throw new Error('knowledge: 仅有效根会话及其子代理可调用工作区知识库工具。')
    }
    const combined = AbortSignal.any([lifetime, signal])
    combined.throwIfAborted()
    const lens = resolveEffectiveMemoryLens(agent.ctx, targetAgent.session.id, agent.session.id)
    if (lens === 'incognito') {
      const validate = () => {
        combined.throwIfAborted()
        const currentLens = resolveEffectiveMemoryLens(agent.ctx, targetAgent.session.id, agent.session.id)
        if (agents.get(agent.id) !== agent || agents.get(targetAgent.id) !== targetAgent
          || !agents.roots().includes(targetAgent) || currentLens !== lens) {
          throw new Error('knowledge: 当前会话的工作区目录或隐私模式已变化，请重试。')
        }
        return Promise.resolve()
      }
      return { store: EMPTY_ISOLATED_KNOWLEDGE_STORE, signal: combined, validate }
    }
    if (raglite && manager.forGlobal !== undefined) {
      const workspace = await resolveOptionalAgentWorkspaceRoot(targetAgent)
      if (workspace !== null && workspace.workspaceId !== undefined) {
        const root = await lstat(workspace.workspaceRoot, { bigint: true })
        if (!root.isDirectory()) throw new Error('knowledge: 工作区目录已不可用。')
        const store = manager.forCanonicalWorkspace(
          workspace.workspaceRoot,
          workspace.workspaceHash,
          workspace.workspaceId,
          undefined,
          { lens },
        )
        const validate = async () => {
          combined.throwIfAborted()
          const current = await resolveOptionalAgentWorkspaceRoot(targetAgent)
          const directory = await lstat(workspace.workspaceRoot, { bigint: true })
          const currentLens = resolveEffectiveMemoryLens(agent.ctx, targetAgent.session.id, agent.session.id)
          if (agents.get(agent.id) !== agent || agents.get(targetAgent.id) !== targetAgent || !agents.roots().includes(targetAgent)
            || currentLens !== lens
            || current?.workspaceRoot !== workspace.workspaceRoot || current.workspaceId !== workspace.workspaceId
            || directory.dev !== root.dev || directory.ino !== root.ino) {
            throw new Error('knowledge: 当前会话的工作区目录或隐私模式已变化，请重试。')
          }
        }
        return { store, workspaceRoot: workspace.workspaceRoot, workspaceId: workspace.workspaceId, signal: combined, validate }
      }
      const store = lens === 'full' ? manager.forGlobal() : EMPTY_ISOLATED_KNOWLEDGE_STORE
      const validate = async () => {
        combined.throwIfAborted()
        const current = await resolveOptionalAgentWorkspaceRoot(targetAgent)
        const currentLens = resolveEffectiveMemoryLens(agent.ctx, targetAgent.session.id, agent.session.id)
        if (agents.get(agent.id) !== agent || agents.get(targetAgent.id) !== targetAgent || !agents.roots().includes(targetAgent)
          || currentLens !== lens
          || current?.workspaceId !== undefined) {
          throw new Error('knowledge: 当前会话的工作区目录或隐私模式已变化，请重试。')
        }
      }
      return { store, signal: combined, validate }
    }
    const { workspaceRoot, workspaceHash, workspaceId } = await resolveAgentWorkspaceRoot(targetAgent)
    const root = await lstat(workspaceRoot, { bigint: true })
    if (!root.isDirectory()) throw new Error('knowledge: 工作区目录已不可用。')
    const store = manager.forCanonicalWorkspace(workspaceRoot, workspaceHash, workspaceId, undefined, { lens })
    const validate = async () => {
      combined.throwIfAborted()
      const current = await resolveAgentWorkspaceRoot(targetAgent)
      const directory = await lstat(workspaceRoot, { bigint: true })
      const currentLens = resolveEffectiveMemoryLens(agent.ctx, targetAgent.session.id, agent.session.id)
      if (agents.get(agent.id) !== agent || agents.get(targetAgent.id) !== targetAgent || !agents.roots().includes(targetAgent)
        || currentLens !== lens
        || current.workspaceRoot !== workspaceRoot || current.workspaceId !== workspaceId
        || directory.dev !== root.dev || directory.ino !== root.ino) {
        throw new Error('knowledge: 当前会话的工作区目录或隐私模式已变化，请重试。')
      }
    }
    return { store, workspaceRoot, ...(workspaceId === undefined ? {} : { workspaceId }), signal: combined, validate }
  }

  const definitions = [
    defineTool({
      name: 'avenlo_kb_status',
      description: ragflow
        ? '查看当前工作区知识库的连接、数据集与解析状态。同一工作区的对话共用这份资料。'
        : '查看当前会话所属工作区知识库的索引状态（工作区根目录、已入索引文档数、需 OCR 的扫描 PDF 列表、总分块数及最近同步时间）。同一工作区文件夹下的多个对话自动共用同一份知识库索引。',
      parameters: {},
      output: jsonTextOutput,
      planAccess: 'read',
      isConcurrencySafe: () => true,
      timeoutMs: 15_000,
      async execute(rawArgs, exec) {
        normalizeKnowledgeStatusArgs({ ...rawArgs })
        const { store, signal, validate } = await resolveCall(exec.agent, exec.signal)
        const status = await store.status(signal)
        await validate()
        return modelResult({
          ...status,
          ocrRequiredFiles: status.ocrRequiredFiles.slice(0, MAX_DIAGNOSTIC_ROWS),
          errorFiles: status.errorFiles.slice(0, MAX_DIAGNOSTIC_ROWS),
          ocrRequiredCount: status.ocrRequiredFiles.length,
          errorCount: status.errorFiles.length,
        })
      },
    }),
    ...(readOnly ? [] : [defineTool({
      name: 'avenlo_kb_sync',
      description: ragflow
        ? '刷新当前工作区已入库资料的解析状态。'
        : '增量同步当前工作区知识库索引，支持 PDF、DOCX、PPTX、XLSX、CSV/TSV、Markdown 与代码文本，并移除已删除资料的分块。配置本机 OCR 后可索引扫描页的识别文字，未识别的页会出现在诊断中。可按工作区内相对路径局部同步。',
      parameters: {
        ...(ragflow ? {} : {
          paths: {
            type: 'array',
            items: { type: 'string' as const },
            description: '可选。仅同步工作区内的指定相对路径列表；省略则扫描同步整个工作区目录。',
          },
        }),
      },
      output: jsonTextOutput,
      isConcurrencySafe: () => false,
      timeoutMs: 120_000,
      async execute(rawArgs, exec) {
        const args = normalizeKnowledgeSyncArgs(rawArgs, ragflow)
        const { store, workspaceId, signal, validate } = await resolveCall(exec.agent, exec.signal, true)
        const summary = await store.sync({
          ...(args.paths === undefined ? {} : { paths: args.paths }),
          signal,
          validateWorkspace: validate,
        })
        await validate()
        options?.onSynced?.(store, workspaceId)
        return modelResult({
          ...summary,
          added: summary.added.slice(0, MAX_DIAGNOSTIC_ROWS),
          updated: summary.updated.slice(0, MAX_DIAGNOSTIC_ROWS),
          removed: summary.removed.slice(0, MAX_DIAGNOSTIC_ROWS),
          ocrRequired: summary.ocrRequired.slice(0, MAX_DIAGNOSTIC_ROWS),
          errors: summary.errors.slice(0, MAX_DIAGNOSTIC_ROWS),
          addedCount: summary.added.length,
          updatedCount: summary.updated.length,
          removedCount: summary.removed.length,
          ocrRequiredCount: summary.ocrRequired.length,
          errorCount: summary.errors.length,
        })
      },
    })]),
    defineTool({
      name: 'avenlo_kb_search',
      description: raglite
        ? '仅用于用户上传的 PDF/Office/资料库文档（PDF/Office/知识库资料与工作区现行文档）；查本地代码用 grep/read，查个人偏好记忆用 avenlo_memory_search，查公网用 web_search。优先依据 verifiedSource 原文回答，并在原对话标明文件名与物理页码、工作表或行号；规则与例外分散时合并核实多条命中及 supportingHits，其余命中可用 path、sha256、revisionId 与对应位置调用 avenlo_kb_read 核对正文或续读。ocr 为 true 表示扫描识别页，引用时注明。若未找到依据、sourceVerificationFailed 为 true 或所需文件在 unavailableUpdates 中，明确说明无法核实当前规定，切勿沿用旧对话数值或编造条款。知识库文档与个人长期记忆分治：切勿将检索到的文档大段正文、SHA-256 或分块元数据复制到 avenlo_memory_remember，需要时应重新实时检索以保证版本鲜度。'
        : ragflow
          ? '仅用于用户上传的 PDF/Office/资料库文档（从当前工作区已上传/已索引的 PDF/Office/知识库资料检索证据）；查本地代码用 grep/read，查个人偏好记忆用 avenlo_memory_search，查公网用 web_search。最相关命中的 verifiedSource 是从索引按来源回读的正文。其他命中用 path、source.documentId 和 source.chunkId 调用 avenlo_kb_read 核对正文。请注明文件名，返回页码时一并引用。原文未找到时告知用户。知识库正文请按需实时检索，切勿整段复制写入 avenlo_memory_remember。'
          : '仅用于用户上传的 PDF/Office/资料库文档（PDF/Office/知识库资料与工作区文档证据）；查本地代码用 grep/read，查个人偏好记忆用 avenlo_memory_search，查公网用 web_search。最相关命中的 verifiedSource 是已经按引用位置和文件 SHA-256 回读的原文，可据其正文回答并标明文件名和页码、工作表或行号。其他命中的 snippet 用于定位，用 path、sha256 和对应位置调用 avenlo_kb_read 核对原文。若 sourceVerificationFailed 为 true，可重新检索。无相关原文时请向用户说明。ocr 为 true 表示该页来自扫描识别，引用时标明。知识库文档与个人长期记忆分治：切勿把已入库文档正文或哈希元数据转存到 avenlo_memory_remember，需要时实时调用本工具核实。',
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: '检索关键词或问题短语（1–256 个字符，支持中文词组与英文标识符）。',
        },
        top_k: {
          type: 'integer',
          description: '最多返回命中分块数，范围 1–20，默认 6。',
        },
        ...(ragflow ? {} : {
          path_prefix: {
            type: 'string',
            description: '可选。限定在工作区内某相对目录或文件路径前缀下检索。',
          },
          ...(raglite ? {
            library_id: {
              type: 'string',
              description: '可选。多库挂载时限定在当前工作区已挂载的某个独立资料库 ID 内检索。',
            },
          } : {}),
        }),
      },
      output: raglite ? citedOutput : jsonTextOutput,
      planAccess: 'read',
      isConcurrencySafe: () => true,
      timeoutMs: 45_000,
      async execute(rawArgs: KnowledgeSearchArguments, exec) {
        const args = normalizeKnowledgeSearchArgs(rawArgs)
        const query = args.query.trim()
        if (query.length === 0 || query.length > 256) throw new Error('knowledge: 检索词须为 1–256 个字符。')
        const { store, workspaceId, signal, validate } = await resolveCall(exec.agent, exec.signal)
        const response = await store.search(query, {
          ...(args.top_k === undefined ? {} : { topK: args.top_k }),
          ...(args.path_prefix === undefined ? {} : { pathPrefix: args.path_prefix }),
          ...(raglite && args.library_id !== undefined ? { libraryId: args.library_id } : {}),
          signal,
          validateWorkspace: validate,
        })
        await validate()
        if (raglite) {
          const verified = await verifyRagliteSearch(store, workspaceId ?? '', response, signal, validate, true)
          const queryTokenGrounding = computeQueryTokenGrounding(query, verified.hits, verified.supportingHits)
          return modelSearchResult({
            ...verified,
            ...(queryTokenGrounding === undefined ? {} : { queryTokenGrounding }),
          })
        }
        const [top, ...otherHits] = response.hits
        if (top === undefined) return modelResult(response)

        if (top.source !== undefined && store.readCitation !== undefined) {
          let source: RagflowKnowledgeReadResult | undefined
          try {
            source = await store.readCitation(top.source, signal, validate)
          } catch (_error) {
            signal.throwIfAborted()
            // The document or chunk might have been removed or parsed again.
          }
          await validate()
          if (source?.path !== top.path || source.content.trim() === '') {
            return modelSearchResult({
              ...response, sourceVerificationFailed: true,
              hits: otherHits.filter(hit => hit.source?.documentId !== top.source?.documentId),
            })
          }
          const enrichedHits = [{ ...top, verifiedSource: { ...source, ...evidencePage(source.content, 0) } }, ...otherHits]
          const queryTokenGrounding = computeQueryTokenGrounding(query, enrichedHits, response.supportingHits)
          return modelSearchResult({
            ...response,
            hits: enrichedHits,
            ...(queryTokenGrounding === undefined ? {} : { queryTokenGrounding }),
          })
        }
        if (top.sha256 === undefined || store.read === undefined) {
          throw new Error('knowledge: 搜索结果缺少可回读的资料来源。')
        }

        let source: KnowledgeReadResult | undefined
        try {
          source = await store.read(top.path, {
            expectedSha256: top.sha256,
            ...(top.page === undefined ? {} : { page: top.page }),
            ...(top.format === 'xlsx' && top.section !== undefined ? { sheet: top.section } : {}),
            ...(top.startLine === undefined ? {} : { startLine: top.startLine }),
            ...(top.endLine === undefined ? {} : { endLine: top.endLine }),
          }, signal)
        } catch (_error) {
          signal.throwIfAborted()
          // A file can disappear or become unreadable between indexing and rereading.
        }
        await validate()
        if (source === undefined || source.stale || source.currentSha256 !== top.sha256 || source.content.trim() === '') {
          return modelSearchResult({
            ...response,
            sourceVerificationFailed: true,
            hits: otherHits.filter(hit => hit.path !== top.path || hit.sha256 !== top.sha256),
          })
        }
        const verifiedSource = { ...source, ...evidencePage(source.content, 0), stale: false as const }
        const enrichedHits = [{ ...top, verifiedSource }, ...otherHits]
        const queryTokenGrounding = computeQueryTokenGrounding(query, enrichedHits, response.supportingHits)
        return modelSearchResult({
          ...response,
          hits: enrichedHits,
          ...(queryTokenGrounding === undefined ? {} : { queryTokenGrounding }),
        })
      },
    }),
    (ragflow ? withRagflowReadAliases : (tool: ToolDefinition) => tool)(defineTool({
      name: 'avenlo_kb_read',
      description: ragflow
        ? '仅用于用户上传的 PDF/Office/资料库文档（PDF/Office/知识库资料分块正文）；查本地代码用 grep/read，查个人偏好记忆用 avenlo_memory_search，查公网用 web_search。传入搜索命中的 path、source.documentId、source.chunkId。引用实际文件名和返回的页码。若返回 nextOffsetChars，保持来源身份并用它作为 content_offset 续读。切勿把回读的文档原文大段转存到 avenlo_memory_remember。'
        : raglite
          ? '仅用于用户上传的 PDF/Office/资料库文档（PDF/Office/知识库资料原文，按页码、Excel 工作表或行号回读）；查本地代码用 grep/read，查个人偏好记忆用 avenlo_memory_search，查公网用 web_search。核验检索命中时可原样传入可选的 expected_sha256（命中的 sha256）与 expected_revision_id（命中的 revisionId），其中 content_offset > 0 续读时 expected_sha256 必填。根据核实正文回答用户，标明实际文件名与物理页码、工作表或行号（ocr 为 true 时一并注明）。若返回 stale，须调用 avenlo_kb_search 重新检索最新修订。若返回 nextOffsetChars，保持同一 path、expected_sha256、expected_revision_id 与范围并用它作为 content_offset 续读。切勿将回读的资料原文转存进 avenlo_memory_remember，以防文档更新后长期记忆过期。'
          : '仅用于用户上传的 PDF/Office/资料库文档（PDF/Office/知识库资料原文，按页码、Excel 工作表或行号回读）；查本地代码用 grep/read，查个人偏好记忆用 avenlo_memory_search，查公网用 web_search。核验或续读时可传入可选的 expected_sha256（content_offset > 0 续读时必填）。根据核实的正文回答用户，用实际文件名及页码、工作表或行号标明出处。原件变更返回 stale 和空正文，此时重新检索。若返回 nextOffsetChars，保持其他参数及 sha256 不变，用它作为 content_offset 续读。切勿将回读的资料原文转存进 avenlo_memory_remember。',
      parameters: {
        path: {
          type: 'string',
          required: true,
          examples: ['.avenlo/knowledge/manual.pdf'],
          description: ragflow ? '搜索命中的文件名。' : '工作区内的文档相对路径。',
        },
        ...(ragflow ? {
          document_id: { type: 'string' as const, required: true as const, description: '搜索命中的 source.documentId。' },
          chunk_id: { type: 'string' as const, required: true as const, description: '搜索命中的 source.chunkId。' },
        } : {
          expected_sha256: {
            type: 'string',
            examples: ['e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
            description: '可选（content_offset > 0 续读时必填）。传入检索命中的 64 位十六进制 sha256 以校验文件版本。',
          },
          ...(raglite ? {
            expected_revision_id: {
              type: 'string' as const,
              examples: ['rev_01J9X2K3M4N5P6Q7R8S9T0VWXY'],
              description: '可选。核验检索命中或续读时原样传入命中的 revisionId 以防跨版本漂移。',
            },
            library_id: { type: 'string' as const, description: '可选。多库存在同名文件时传入命中的 libraryId。' },
          } : {}),
          page: { type: 'integer', description: '可选。1 起始页码或幻灯片编号（适用于 PDF、PPTX）。' },
          sheet: { type: 'string', description: '可选。XLSX 工作表名，可原样传入检索命中的 section。' },
          start_line: { type: 'integer', description: '可选。1 起始行号、段落号或表格行号。' },
          end_line: { type: 'integer', description: '可选。结束行号、段落号或表格行号（含）。' },
        }),
        content_offset: {
          type: 'integer',
          description: '可选。续读同一资料范围时传入前一次返回的 nextOffsetChars。',
        },
        verify_claim: {
          type: 'string',
          description: '可选（最多 1000 字符）。核对拟回答断言中的数值、日期、百分比或条款编号是否被本次回读原文支撑。',
        },
      },
      output: raglite ? citedOutput : jsonTextOutput,
      planAccess: 'read',
      isConcurrencySafe: () => true,
      timeoutMs: 30_000,
      async execute(rawArgs: KnowledgeReadArguments, exec) {
        const args = normalizeKnowledgeReadArgs(rawArgs)
        const { store, workspaceId, signal, validate } = await resolveCall(exec.agent, exec.signal)
        const offset = args.content_offset ?? 0
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('knowledge: 内容偏移须为非负整数。')
        if (store.readCitation !== undefined) {
          const { document_id, chunk_id } = args
          if (typeof document_id !== 'string' || typeof chunk_id !== 'string') {
            throw new ToolArgsError(['knowledge: 回读资料须提供 document_id 和 chunk_id。'])
          }
          const source = await store.readCitation({ provider: 'ragflow', documentId: document_id, chunkId: chunk_id }, signal, validate)
          await validate()
          if (source.path !== args.path) throw new Error('knowledge: 文件名与出处不一致，请重新检索。')
          const shouldAddVisualHint = source.format === 'pdf' && detectVisualDensePdfPage(source.content)
          const citationVerification = resolveOptionalClaimCheck(args.verify_claim, source.content)
          return modelResult({
            ...source,
            ...evidencePage(source.content, offset),
            ...(shouldAddVisualHint ? { visualHint: VISUAL_DENSE_PDF_HINT } : {}),
            ...(citationVerification === undefined ? {} : { citationVerification }),
          }, offset)
        }
        if (store.read === undefined) throw new Error('knowledge: 当前资料不可回读。')
        if (args.expected_sha256 !== undefined && !/^[a-f0-9]{64}$/u.test(args.expected_sha256)) {
          throw new Error('knowledge: expected_sha256 必须为 64 位十六进制 SHA-256。')
        }
        if (offset > 0 && args.expected_sha256 === undefined) {
          throw new Error('knowledge: 内容偏移须为非负整数，续读还须提供 expected_sha256。')
        }
        const readResult = await store.read(
          args.path,
          {
            ...(args.expected_sha256 === undefined ? {} : { expectedSha256: args.expected_sha256 }),
            ...(raglite && args.expected_revision_id !== undefined ? { expectedRevisionId: args.expected_revision_id } : {}),
            ...(raglite && args.library_id !== undefined ? { libraryId: args.library_id } : {}),
            ...(args.page === undefined ? {} : { page: args.page }),
            ...(args.sheet === undefined ? {} : { sheet: args.sheet }),
            ...(args.start_line === undefined ? {} : { startLine: args.start_line }),
            ...(args.end_line === undefined ? {} : { endLine: args.end_line }),
          },
          signal,
        )
        await validate()
        const shouldAddVisualHint = readResult.format === 'pdf'
          && !(readResult.stale && readResult.content.length === 0)
          && (readResult.ocr === true || detectVisualDensePdfPage(readResult.content))
        const citationVerification = resolveOptionalClaimCheck(args.verify_claim, readResult.content)
        const effectiveOffset = readResult.stale && args.expected_sha256 !== undefined ? 0 : offset
        const paged = evidencePage(readResult.content, effectiveOffset)
        const result = modelResult({
          ...readResult,
          ...paged,
          ...(shouldAddVisualHint ? { visualHint: VISUAL_DENSE_PDF_HINT } : {}),
          ...(citationVerification === undefined ? {} : { citationVerification }),
        }, effectiveOffset)
        const expectedSha = args.expected_sha256 ?? readResult.indexedSha256
        const citation = raglite ? pdfCitation(workspaceId ?? '', readResult, expectedSha) : undefined
        const previewCitation = raglite
          ? documentPreviewCitation(workspaceId ?? '', readResult, expectedSha, paged.content.slice(0, 280))
          : undefined
        return {
          ...result,
          ...(citation === undefined ? {} : { avenloKnowledgeCitations: [citation] }),
          ...(previewCitation === undefined ? {} : { avenloKnowledgePreviewCitations: [previewCitation] }),
        }
      },
    })),
    defineTool({
      name: 'avenlo_kb_outline',
      description: '仅用于用户上传的 PDF/Office/资料库文档章节目录树（PDF 原生书签页码、Markdown 标题行号区间、PPTX 幻灯片标题、XLSX 工作表列表或 DOCX 标题层级）；查本地代码用 grep/read，查个人偏好记忆用 avenlo_memory_search，查公网用 web_search。便于先定位目标章节再精准跳页调用 avenlo_kb_read 核对正文。',
      parameters: {
        path: {
          type: 'string',
          required: true,
          examples: ['.avenlo/knowledge/manual.pdf'],
          description: raglite
            ? '已入库文档相对路径（如 .avenlo/knowledge/manual.pdf）。'
            : '工作区内的文档相对路径。',
        },
        ...(raglite ? {
          library_id: {
            type: 'string' as const,
            description: '可选。多库存在同名文件时传入目标资料库 ID。',
          },
        } : {}),
      },
      output: jsonTextOutput,
      planAccess: 'read',
      isConcurrencySafe: () => true,
      timeoutMs: 30_000,
      async execute(rawArgs: KnowledgeOutlineArguments, exec) {
        const args = normalizeKnowledgeOutlineArgs(rawArgs)
        const trimmedPath = args.path.trim()
        if (trimmedPath.length === 0) throw new Error('knowledge: 文档路径不能为空。')
        const { store, workspaceRoot, signal, validate } = await resolveCall(exec.agent, exec.signal)
        const outline = await resolveFallbackOutline(store, raglite, workspaceRoot, trimmedPath, args.library_id, signal)
        await validate()
        return modelResult(outline)
      },
    }),
  ]

  const eagerToolNames = new Set(['avenlo_kb_search', 'avenlo_kb_read', 'avenlo_kb_outline'])
  const disposers = definitions.map(definition => (eagerToolNames.has(definition.name)
    ? registerKnowledgeToolWithDeferral(agent, definition, { eager: true, category: 'knowledge' })
    : registerKnowledgeToolWithDeferral(agent, definition, { category: 'knowledge', keywords: DEFERRED_KB_ADMIN_KEYWORDS })))
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const dispose of disposers) dispose()
  }
}
