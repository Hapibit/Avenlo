/**
 * Model-facing workspace knowledge base tools (`avenlo_kb_status`, `avenlo_kb_sync`, `avenlo_kb_search`, `avenlo_kb_read`).
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/tools
 */

import { lstat } from 'node:fs/promises'
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { WorkspaceKnowledgeAccess, WorkspaceKnowledgeAccessManager } from './access.ts'
import { pdfCitation, verifyRagliteSearch } from './raglite/citations.ts'
import type { KnowledgePdfCitation, KnowledgeReadResult, KnowledgeSearchHit, KnowledgeSearchResponse, RagflowKnowledgeReadResult } from './types.ts'
import { resolveAgentWorkspaceRoot, resolveOptionalAgentWorkspaceRoot } from './workspace.ts'

const MAX_TOOL_BYTES = 32 * 1024
const MAX_DIAGNOSTIC_ROWS = 20
const MAX_EVIDENCE_CHARS = 4000

function modelResult(value: object): { result: string } {
  const result = JSON.stringify(value)
  return {
    result: Buffer.byteLength(result, 'utf8') <= MAX_TOOL_BYTES
      ? result
      : JSON.stringify({ truncated: true, diagnostic: '结果超过工具预算，请缩小查询范围。' }),
  }
}

interface ModelSearchResult extends KnowledgeSearchResponse {
  readonly hits: readonly (KnowledgeSearchHit & {
    readonly verifiedSource?: (KnowledgeReadResult & { readonly stale: false } | RagflowKnowledgeReadResult)
      & { readonly nextOffsetChars?: number }
  })[]
  readonly sourceVerificationFailed?: true
}

interface KnowledgeReadArguments {
  readonly path: string
  readonly library_id?: string
  readonly document_id?: string
  readonly chunk_id?: string
  readonly expected_sha256?: string
  readonly expected_revision_id?: string
  readonly content_offset?: number
  readonly page?: number
  readonly sheet?: string
  readonly start_line?: number
  readonly end_line?: number
}

function modelSearchResult(value: ModelSearchResult) {
  const { avenloKnowledgeCitations, supportingHits, ...payload } = value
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
      return { result, ...(citations?.length ? { avenloKnowledgeCitations: citations } : {}) }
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
  } },
  presentationMeta: (_args: object, value: { avenloKnowledgeCitations?: readonly (Omit<KnowledgePdfCitation, 'format'> & { format: string })[] }) =>
    ({ avenloKnowledgeCitations: (value.avenloKnowledgeCitations ?? []).map(citation => ({ ...citation })) }),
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
    if (raglite && manager.forGlobal !== undefined) {
      const workspace = await resolveOptionalAgentWorkspaceRoot(targetAgent)
      if (workspace !== null && workspace.workspaceId !== undefined) {
        const root = await lstat(workspace.workspaceRoot, { bigint: true })
        if (!root.isDirectory()) throw new Error('knowledge: 工作区目录已不可用。')
        const store = manager.forCanonicalWorkspace(workspace.workspaceRoot, workspace.workspaceHash, workspace.workspaceId)
        const validate = async () => {
          combined.throwIfAborted()
          const current = await resolveOptionalAgentWorkspaceRoot(targetAgent)
          const directory = await lstat(workspace.workspaceRoot, { bigint: true })
          if (agents.get(agent.id) !== agent || agents.get(targetAgent.id) !== targetAgent || !agents.roots().includes(targetAgent)
            || current?.workspaceRoot !== workspace.workspaceRoot || current.workspaceId !== workspace.workspaceId
            || directory.dev !== root.dev || directory.ino !== root.ino) {
            throw new Error('knowledge: 当前会话的工作区目录已变化，请重试。')
          }
        }
        return { store, workspaceId: workspace.workspaceId, signal: combined, validate }
      }
      const store = manager.forGlobal()
      const validate = async () => {
        combined.throwIfAborted()
        const current = await resolveOptionalAgentWorkspaceRoot(targetAgent)
        if (agents.get(agent.id) !== agent || agents.get(targetAgent.id) !== targetAgent || !agents.roots().includes(targetAgent)
          || current?.workspaceId !== undefined) {
          throw new Error('knowledge: 当前会话的工作区目录已变化，请重试。')
        }
      }
      return { store, signal: combined, validate }
    }
    const { workspaceRoot, workspaceHash, workspaceId } = await resolveAgentWorkspaceRoot(targetAgent)
    const root = await lstat(workspaceRoot, { bigint: true })
    if (!root.isDirectory()) throw new Error('knowledge: 工作区目录已不可用。')
    const store = manager.forCanonicalWorkspace(workspaceRoot, workspaceHash, workspaceId)
    const validate = async () => {
      combined.throwIfAborted()
      const current = await resolveAgentWorkspaceRoot(targetAgent)
      const directory = await lstat(workspaceRoot, { bigint: true })
      if (agents.get(agent.id) !== agent || agents.get(targetAgent.id) !== targetAgent || !agents.roots().includes(targetAgent)
        || current.workspaceRoot !== workspaceRoot || current.workspaceId !== workspaceId
        || directory.dev !== root.dev || directory.ino !== root.ino) {
        throw new Error('knowledge: 当前会话的工作区目录已变化，请重试。')
      }
    }
    return { store, ...(workspaceId === undefined ? {} : { workspaceId }), signal: combined, validate }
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
      async execute(_args, exec) {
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
      async execute(args, exec) {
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
        ? '回答用户上传资料、手册或本工作区现行文档问题时优先调用此工具查找依据。优先依据 verifiedSource 原文回答，并在原对话标明文件名与物理页码、工作表或行号；规则与例外分散时合并核实多条命中及 supportingHits，其余命中可用 path、sha256、revisionId 与对应位置调用 avenlo_kb_read 核对正文或续读。ocr 为 true 表示扫描识别页，引用时注明。若未找到依据、sourceVerificationFailed 为 true 或所需文件在 unavailableUpdates 中，明确说明无法核实当前规定，切勿沿用旧对话数值或编造条款。知识库文档与个人长期记忆分治：切勿将检索到的文档大段正文、SHA-256 或分块元数据复制到 avenlo_memory_remember，需要时应重新实时检索以保证版本鲜度。'
        : ragflow
          ? '从当前工作区资料检索证据。最相关命中的 verifiedSource 是从索引按来源回读的正文。其他命中用 path、source.documentId 和 source.chunkId 调用 avenlo_kb_read 核对正文。请注明文件名，返回页码时一并引用。原文未找到时告知用户。知识库正文请按需实时检索，切勿整段复制写入 avenlo_memory_remember。'
          : '回答用户上传资料或当前工作区文档的问题时，用此工具查找证据。最相关命中的 verifiedSource 是已经按引用位置和文件 SHA-256 回读的原文，可据其正文回答并标明文件名和页码、工作表或行号。其他命中的 snippet 用于定位，用 path、sha256 和对应位置调用 avenlo_kb_read 核对原文。若 sourceVerificationFailed 为 true，可重新检索。无相关原文时请向用户说明。ocr 为 true 表示该页来自扫描识别，引用时标明。知识库文档与个人长期记忆分治：切勿把已入库文档正文或哈希元数据转存到 avenlo_memory_remember，需要时实时调用本工具核实。',
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: '检索关键词或问题短语（支持中文词组与英文标识符）。',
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
      async execute(args, exec) {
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
          return modelSearchResult(await verifyRagliteSearch(store, workspaceId ?? '', response, signal, validate, true))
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
          return modelSearchResult({
            ...response,
            hits: [{ ...top, verifiedSource: { ...source, ...evidencePage(source.content, 0) } }, ...otherHits],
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
        return modelSearchResult({ ...response, hits: [{ ...top, verifiedSource }, ...otherHits] })
      },
    }),
    defineTool({
      name: 'avenlo_kb_read',
      description: ragflow
        ? '用搜索命中的 path、source.documentId、source.chunkId 回读资料分块正文。引用实际文件名和返回的页码。若返回 nextOffsetChars，保持来源身份并用它作为 content_offset 续读。切勿把回读的文档原文大段转存到 avenlo_memory_remember。'
        : raglite
          ? '按页码、Excel 工作表或行号回读上传资料原文，并将命中的 sha256 与 revisionId 原样传入 expected_sha256 和 expected_revision_id。根据核实正文回答用户，标明实际文件名与物理页码、工作表或行号（ocr 为 true 时一并注明）。若返回 stale，须调用 avenlo_kb_search 重新检索最新修订。若返回 nextOffsetChars，保持同一 path、expected_sha256、expected_revision_id 与范围并用它作为 content_offset 续读。切勿将回读的资料原文转存进 avenlo_memory_remember，以防文档更新后长期记忆过期。'
          : '按页码、Excel 工作表或行号回读原文，把检索命中的 sha256 传入 expected_sha256。根据核实的正文回答用户，用实际文件名及页码、工作表或行号标明出处。原件变更返回 stale 和空正文，此时重新检索。若返回 nextOffsetChars，保持其他参数及 sha256 不变，用它作为 content_offset 续读。切勿将回读的资料原文转存进 avenlo_memory_remember。',
      parameters: {
        path: {
          type: 'string',
          required: true,
          description: ragflow ? '搜索命中的文件名。' : '工作区内的文档相对路径。',
        },
        ...(ragflow ? {
          document_id: { type: 'string', description: '搜索命中的 source.documentId。' },
          chunk_id: { type: 'string', description: '搜索命中的 source.chunkId。' },
        } : {
          expected_sha256: { type: 'string', description: '续读检索引用时传入命中的 sha256。' },
          ...(raglite ? {
            expected_revision_id: { type: 'string' as const, description: '回读或续读时原样使用命中的 revisionId。' },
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
      },
      output: raglite ? citedOutput : jsonTextOutput,
      planAccess: 'read',
      isConcurrencySafe: () => true,
      timeoutMs: 30_000,
      async execute(args: KnowledgeReadArguments, exec) {
        const { store, workspaceId, signal, validate } = await resolveCall(exec.agent, exec.signal)
        const offset = args.content_offset ?? 0
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('knowledge: 内容偏移须为非负整数。')
        if (store.readCitation !== undefined) {
          const { document_id, chunk_id } = args
          if (typeof document_id !== 'string' || typeof chunk_id !== 'string') {
            throw new Error('knowledge: 回读资料须提供 document_id 和 chunk_id。')
          }
          const source = await store.readCitation({ provider: 'ragflow', documentId: document_id, chunkId: chunk_id }, signal, validate)
          await validate()
          if (source.path !== args.path) throw new Error('knowledge: 文件名与出处不一致，请重新检索。')
          return modelResult({ ...source, ...evidencePage(source.content, offset) })
        }
        if (store.read === undefined) throw new Error('knowledge: 当前资料不可回读。')
        if (args.expected_sha256 !== undefined && !/^[a-f0-9]{64}$/u.test(args.expected_sha256)) {
          throw new Error('knowledge: expected_sha256 必须为 64 位小写十六进制。')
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
        const result = modelResult({
          ...readResult,
          ...evidencePage(readResult.content, readResult.stale && args.expected_sha256 !== undefined ? 0 : offset),
        })
        const citation = raglite ? pdfCitation(workspaceId ?? '', readResult, args.expected_sha256 ?? readResult.indexedSha256) : undefined
        return citation === undefined ? result : { ...result, avenloKnowledgeCitations: [citation] }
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
