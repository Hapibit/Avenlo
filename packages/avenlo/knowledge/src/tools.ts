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
  pdfCitation,
  verifyRagliteSearch,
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
import {
  citedOutput,
  computeQueryTokenGrounding,
  evidencePage,
  jsonTextOutput,
  modelResult,
  modelSearchResult,
  resolveOptionalClaimCheck,
} from './tools-output.ts'
import type {
  KnowledgeOutlineResult,
  KnowledgeReadResult,
  KnowledgeSearchHit,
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

interface OptionalPlanModeService {
  isRestricted?(agent: Agent): boolean
  get?(agent: Agent): { readonly active?: boolean; readonly pending?: boolean } | undefined
}

interface OptionalAgentPresetsLookup {
  serviceFor?(agent: Agent, name: 'planMode'): OptionalPlanModeService | undefined
}

function isPlanModeBlocked(agent: Agent): boolean {
  const lookup: OptionalKnowledgeServiceReader = agent.ctx
  const agentPresets = lookup.get('agentPresets') as OptionalAgentPresetsLookup | undefined
  const rawPlanMode: unknown = agentPresets?.serviceFor?.(agent, 'planMode') ?? lookup.get('planMode')
  if (typeof rawPlanMode !== 'object' || rawPlanMode === null) return false
  const planMode = rawPlanMode as OptionalPlanModeService
  if (typeof planMode.isRestricted === 'function' && planMode.isRestricted(agent)) return true
  if (typeof planMode.get === 'function') {
    const state = planMode.get(agent)
    if (state?.active === true || state?.pending === true) return true
  }
  return false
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
    execute(rawArgs, exec) {
      return tool.execute(normalize(rawArgs), exec)
    },
  }
}

const MAX_DIAGNOSTIC_ROWS = 20
const MAX_OUTLINE_FALLBACK_BYTES = 100 * 1024 * 1024
const MAX_OUTLINE_FILE_SCAN = 2000
const VISUAL_DENSE_PDF_HINT = '该页可能含图表/公式或为扫描页，请结合原文坐标谨慎核对细节'
const RETRIEVAL_EXCERPT_WINDOW_CHARS = 1_200
const RETRIEVAL_EXCERPT_STRIDE_CHARS = 1_100
const MAX_READ_EXCERPT_SLICES = 4

function pushHitExcerpts(
  out: string[],
  hit: KnowledgeSearchHit & { readonly verifiedSource?: { readonly content: string } },
): void {
  const verified = hit.verifiedSource?.content.trim() ?? ''
  const snippet = hit.snippet.trim()
  if (verified.length > 0) out.push(verified)
  if (snippet.length > 0 && (verified.length === 0 || !verified.slice(0, RETRIEVAL_EXCERPT_WINDOW_CHARS).includes(snippet))) {
    out.push(snippet)
  }
}

function collectSearchRetrievalExcerpts(
  hits: readonly (KnowledgeSearchHit & { readonly verifiedSource?: { readonly content: string } })[],
  supportingHits?: readonly (KnowledgeSearchHit & { readonly verifiedSource?: { readonly content: string } })[],
): string[] {
  const excerpts: string[] = []
  for (const hit of hits) pushHitExcerpts(excerpts, hit)
  for (const support of supportingHits ?? []) pushHitExcerpts(excerpts, support)
  return excerpts
}

function splitReadContentExcerpts(content: string): string[] {
  const trimmed = content.trim()
  if (trimmed.length === 0) return []
  if (trimmed.length <= RETRIEVAL_EXCERPT_WINDOW_CHARS) return [trimmed]
  const slices: string[] = []
  for (let start = 0; start < trimmed.length && slices.length < MAX_READ_EXCERPT_SLICES; start += RETRIEVAL_EXCERPT_STRIDE_CHARS) {
    let sliceStart = start
    if (sliceStart > 0 && /[\uDC00-\uDFFF]/u.test(trimmed.charAt(sliceStart))) sliceStart -= 1
    let sliceEnd = Math.min(trimmed.length, sliceStart + RETRIEVAL_EXCERPT_WINDOW_CHARS)
    if (sliceEnd < trimmed.length && /[\uDC00-\uDFFF]/u.test(trimmed.charAt(sliceEnd))) sliceEnd -= 1
    const chunk = trimmed.slice(sliceStart, sliceEnd).trim()
    if (chunk.length > 0) slices.push(chunk)
    if (sliceEnd >= trimmed.length) break
  }
  return slices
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

/** Optional configuration for {@link registerKnowledgeTools}. */
export interface RegisterKnowledgeToolsOptions {
  /** When `true`, omits mutating `avenlo_kb_sync` and binds read-only queries to the ancestor root workspace. */
  readonly readOnly?: boolean
  /** Callback invoked synchronously after a committed `avenlo_kb_sync` so manifest caches invalidate immediately. */
  readonly onSynced?: (store: WorkspaceKnowledgeAccess, workspaceId?: string) => void
  /** Callback invoked after `avenlo_kb_search` or `avenlo_kb_read` returns evidence for the caller session. */
  readonly onKbRetrieval?: (sessionId: string, excerpts: readonly string[]) => void
}

/**
 * Check whether `agent` is currently registered in `agents` as a live non-subagent root Agent.
 * @param agents - Active Agent registry.
 * @param agent - Candidate Agent instance.
 * @returns `true` when `agent` is live in `agents` and its session origin is not `'subagent'`.
 */
export function isLiveRootAgent(agents: AgentRegistry, agent: Agent): boolean {
  return agents.get(agent.id) === agent && agent.session.header.origin !== 'subagent'
}

/**
 * Resolve the live non-subagent root Agent owning `agent` (or `agent` itself if already a live root).
 * @param agents - Active Agent registry.
 * @param agent - Candidate root or delegated subagent.
 * @returns Owning live root Agent, or `undefined` when unreachable.
 */
export function resolveRootAgent(agents: AgentRegistry, agent: Agent): Agent | undefined {
  if (agents.get(agent.id) !== agent) return undefined
  let current: Agent | undefined = agent
  const visited = new Set<Agent>()
  while (current !== undefined && !visited.has(current)) {
    visited.add(current)
    if (isLiveRootAgent(agents, current)) return current
    const header: Agent['session']['header'] = current.session.header
    current = header.parentSession === undefined ? undefined : agents.get(header.parentSession)
  }
  return undefined
}

/**
 * Register workspace knowledge base tools on a live root `Agent` or read-only subset on a subagent scope.
 * Query tools (`avenlo_kb_status`, `avenlo_kb_search`, `avenlo_kb_read`, `avenlo_kb_outline`) remain read-only;
 * `avenlo_kb_sync` enforces preset-isolated `planMode` write protection while active or pending.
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
    const isSelfRoot = isLiveRootAgent(agents, agent)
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
        if (agents.get(agent.id) !== agent || !isLiveRootAgent(agents, targetAgent) || currentLens !== lens) {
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
          if (agents.get(agent.id) !== agent || !isLiveRootAgent(agents, targetAgent)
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
        if (agents.get(agent.id) !== agent || !isLiveRootAgent(agents, targetAgent)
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
      if (agents.get(agent.id) !== agent || !isLiveRootAgent(agents, targetAgent)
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
        ? '查看工作区知识库连接、数据集与解析状态（同工作区共用）。'
        : '查看工作区知识库索引状态（文档数、待 OCR 列表、分块数、同步时间；同工作区共用）。',
      parameters: {},
      output: jsonTextOutput,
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
        ? '刷新工作区已入库资料解析状态。'
        : '增量同步工作区知识库（PDF/Office/CSV/MD/代码，含本地 OCR）并清理已删分块；可按相对路径局部同步。',
      parameters: {
        ...(ragflow ? {} : {
          paths: {
            type: 'array',
            items: { type: 'string' as const },
            description: '可选。限定同步的工作区相对路径列表；省略则全量扫描。',
          },
        }),
      },
      output: jsonTextOutput,
      isConcurrencySafe: () => false,
      timeoutMs: 120_000,
      async execute(rawArgs, exec) {
        const args = normalizeKnowledgeSyncArgs(rawArgs, ragflow)
        const { store, workspaceId, signal, validate } = await resolveCall(exec.agent, exec.signal, true)
        const assertPlanWritable = (): void => {
          if (isPlanModeBlocked(agent)) {
            throw new Error('knowledge: Plan 模式下禁止调用 avenlo_kb_sync 写入或同步知识库索引，请先退出 Plan 模式。')
          }
        }
        assertPlanWritable()
        const validateWritable = async (): Promise<void> => {
          await validate()
          assertPlanWritable()
        }
        const summary = await store.sync({
          ...(args.paths === undefined ? {} : { paths: args.paths }),
          signal,
          validateWorkspace: validateWritable,
        })
        await validateWritable()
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
        ? '检索已上传/索引的 PDF/Office/资料库文档与工作区资料；查代码用 grep/read，查记忆用 avenlo_memory_search，查公网用 web_search。依据 verifiedSource 回答并标明文件名及页码/表/行号（ocr:true 注明）；其余命中用 avenlo_kb_read 核对；核实失败勿编造；勿把文档正文或哈希复制到 avenlo_memory_remember。'
        : ragflow
          ? '检索工作区已上传/索引的 PDF/Office/资料库文档；查代码用 grep/read，查记忆用 avenlo_memory_search，查公网用 web_search。依据 verifiedSource 回答并注文件名/页码，其他命中用 avenlo_kb_read 核对；勿把正文复制到 avenlo_memory_remember。'
          : '检索工作区 PDF/Office/资料库文档证据；查代码用 grep/read，查记忆用 avenlo_memory_search，查公网用 web_search。依据 verifiedSource 回答并注文件名与页码/表/行号（ocr:true 注明），其余命中用 avenlo_kb_read 核对；勿把正文或哈希转存到 avenlo_memory_remember。',
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: '检索词或问题（1–256字符）。',
        },
        top_k: {
          type: 'integer',
          description: '返回分块数（1–20，默认 6）。',
        },
        ...(ragflow ? {} : {
          path_prefix: {
            type: 'string',
            description: '可选。限定工作区相对路径前缀。',
          },
          ...(raglite ? {
            library_id: {
              type: 'string',
              description: '可选。限定独立资料库 ID。',
            },
          } : {}),
        }),
      },
      output: raglite ? citedOutput : jsonTextOutput,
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
          const excerpts = collectSearchRetrievalExcerpts(verified.hits, verified.supportingHits)
          if (excerpts.length > 0) options?.onKbRetrieval?.(agent.session.id, excerpts)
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
            const remainingHits = otherHits.filter(hit => hit.source?.documentId !== top.source?.documentId)
            const excerpts = collectSearchRetrievalExcerpts(remainingHits)
            if (excerpts.length > 0) options?.onKbRetrieval?.(agent.session.id, excerpts)
            return modelSearchResult({
              ...response, sourceVerificationFailed: true,
              hits: remainingHits,
            })
          }
          const enrichedHits = [{ ...top, verifiedSource: { ...source, ...evidencePage(source.content, 0) } }, ...otherHits]
          const excerpts = collectSearchRetrievalExcerpts(enrichedHits, response.supportingHits)
          if (excerpts.length > 0) options?.onKbRetrieval?.(agent.session.id, excerpts)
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
          const remainingHits = otherHits.filter(hit => hit.path !== top.path || hit.sha256 !== top.sha256)
          const excerpts = collectSearchRetrievalExcerpts(remainingHits)
          if (excerpts.length > 0) options?.onKbRetrieval?.(agent.session.id, excerpts)
          return modelSearchResult({
            ...response,
            sourceVerificationFailed: true,
            hits: remainingHits,
          })
        }
        const verifiedSource = { ...source, ...evidencePage(source.content, 0), stale: false as const }
        const enrichedHits = [{ ...top, verifiedSource }, ...otherHits]
        const excerpts = collectSearchRetrievalExcerpts(enrichedHits, response.supportingHits)
        if (excerpts.length > 0) options?.onKbRetrieval?.(agent.session.id, excerpts)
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
        ? '回读 PDF/Office/资料库文档分块正文（查代码用 grep/read，查记忆用 avenlo_memory_search，查公网用 web_search）；传 path、document_id、chunk_id。用 nextOffsetChars 作 content_offset 续读；勿把正文转存到 avenlo_memory_remember。'
        : raglite
          ? '按页码/表/行号回读 PDF/Office/资料库文档原文（查代码用 grep/read，查记忆用 avenlo_memory_search，查公网用 web_search）。可传可选的 expected_sha256 与 expected_revision_id（content_offset>0 时 expected_sha256 必填）；stale 时重调 avenlo_kb_search，nextOffsetChars 作 content_offset 续读；标明文件名与位置，勿将原文转存到 avenlo_memory_remember。'
          : '按页码/表/行号回读 PDF/Office/资料库文档原文（查代码用 grep/read，查记忆用 avenlo_memory_search，查公网用 web_search）。可传可选 expected_sha256（续读必填）；stale 时重新检索，nextOffsetChars 作 content_offset 续读；标明出处，勿转存到 avenlo_memory_remember。',
      parameters: {
        path: {
          type: 'string',
          required: true,
          examples: ['.avenlo/knowledge/manual.pdf'],
          description: ragflow ? '命中文件名。' : '文档相对路径。',
        },
        ...(ragflow ? {
          document_id: { type: 'string' as const, required: true as const, description: '命中 source.documentId。' },
          chunk_id: { type: 'string' as const, required: true as const, description: '命中 source.chunkId。' },
        } : {
          expected_sha256: {
            type: 'string',
            examples: ['e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
            description: '可选（续读必填）。64 位十六进制 sha256。',
          },
          ...(raglite ? {
            expected_revision_id: {
              type: 'string' as const,
              examples: ['rev_01J9X2K3M4N5P6Q7R8S9T0VWXY'],
              description: '可选。命中的 revisionId。',
            },
            library_id: { type: 'string' as const, description: '可选。命中的 libraryId。' },
          } : {}),
          page: { type: 'integer', description: '可选。1 起始页码/幻灯片号。' },
          sheet: { type: 'string', description: '可选。XLSX 工作表名。' },
          start_line: { type: 'integer', description: '可选。1 起始行/段落号。' },
          end_line: { type: 'integer', description: '可选。结束行/段落号（含）。' },
        }),
        content_offset: {
          type: 'integer',
          description: '可选。续读偏移（nextOffsetChars）。',
        },
        verify_claim: {
          type: 'string',
          description: '可选（<=1000字）。核对断言中的数值/条款是否有原文支撑。',
        },
      },
      output: raglite ? citedOutput : jsonTextOutput,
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
          const paged = evidencePage(source.content, offset)
          const readExcerpts = splitReadContentExcerpts(paged.content)
          if (readExcerpts.length > 0) options?.onKbRetrieval?.(agent.session.id, readExcerpts)
          return modelResult({
            ...source,
            ...paged,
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
        const readExcerpts = splitReadContentExcerpts(paged.content)
        if (readExcerpts.length > 0) options?.onKbRetrieval?.(agent.session.id, readExcerpts)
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
      description: '提取 PDF/Office/资料库文档章节目录（PDF 书签/MD 标题/PPTX 页/XLSX 表/DOCX 标题；查代码用 grep/read，查记忆用 avenlo_memory_search，查公网用 web_search），便于定位后调 avenlo_kb_read。',
      parameters: {
        path: {
          type: 'string',
          required: true,
          examples: ['.avenlo/knowledge/manual.pdf'],
          description: raglite ? '已入库文档相对路径。' : '工作区文档相对路径。',
        },
        ...(raglite ? {
          library_id: {
            type: 'string' as const,
            description: '可选。目标资料库 ID。',
          },
        } : {}),
      },
      output: jsonTextOutput,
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

  const disposers = definitions.map(definition => agent.ctx.tools.register(definition))
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const dispose of disposers) dispose()
  }
}
