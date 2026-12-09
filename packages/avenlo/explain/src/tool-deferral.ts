/**
 * Dual-route safe deferred tool loading and local BM25 discovery/activation hub
 * (`ctx.avenloToolDeferral`) for Avenlo domain tools.
 *
 * When mounted, low-frequency Avenlo tools stay out of Turn-1 `request/header`
 * schemas across both DeepSeek native and `llm-pi-ai` routes (0 schema bytes on Turn 1),
 * and are dynamically promoted via `agent.ctx.tools.register(...)` when matched by
 * `avenlo_tools_search` — triggering `core/agent-loop`'s native `{ type: 'tool-addition' }`
 * developer update without invalidating the initial KV-Cache prefix.
 *
 * @module @deepseek-ai/dsh-avenlo-explain/tool-deferral
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'

/** Tool name for the unified Avenlo deferred-tool discovery and activation tool. */
export const AVENLO_TOOLS_SEARCH_NAME = 'avenlo_tools_search'

/** Core Avenlo tools that stay eagerly mounted on Turn 1 by default. */
export const DEFAULT_EAGER_AVENLO_TOOLS: ReadonlySet<string> = new Set([
  AVENLO_TOOLS_SEARCH_NAME,
  'avenlo_memory_search',
  'avenlo_memory_remember',
  'avenlo_memory_correct',
  'avenlo_memory_index',
  'avenlo_kb_search',
  'avenlo_kb_read',
  'avenlo_kb_outline',
])

/** Registration metadata for an Avenlo tool opting into optional deferred loading. */
export interface DeferredToolRegisterOptions {
  /** Logical domain category (e.g. `'memory'`, `'knowledge'`, `'graph'`, `'pet'`, `'companion'`, `'observation'`, `'practice'`, `'explain'`). */
  readonly category?: string
  /** Bilingual search keywords supplementing the tool's name and description. */
  readonly keywords?: readonly string[]
  /** Force immediate eager registration regardless of the default eager set. */
  readonly eager?: boolean
}

/** Optional structural service contract exposed on `ctx.avenloToolDeferral`. */
export interface AvenloToolDeferralContract {
  /**
   * Register a root-agent tool either eagerly or in that agent's deferred BM25 catalog.
   * @param agent - Owning Agent scope.
   * @param definition - Complete tool definition to register or defer.
   * @param options - Optional category, keywords, and eager override.
   * @returns Idempotent disposer removing the tool from either the deferred catalog or active registry.
   */
  registerAgentTool(
    agent: Agent,
    definition: ToolDefinition,
    options?: DeferredToolRegisterOptions,
  ): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional Avenlo deferred-tool discovery and dynamic activation hub. */
    avenloToolDeferral?: {
      registerAgentTool(
        agent: Agent,
        definition: ToolDefinition,
        options?: {
          readonly category?: string
          readonly keywords?: readonly string[]
          readonly eager?: boolean
        },
      ): () => void
    }
  }
}

/** Validated deployment configuration for `AvenloToolDeferralService`. */
export interface AvenloToolDeferralConfig {
  /** Enable deferred loading for non-core Avenlo tools (default `true`). When `false`, every tool registers eagerly. */
  enabled: boolean
  /** Extra tool names kept eagerly mounted on Turn 1 in addition to {@link DEFAULT_EAGER_AVENLO_TOOLS}. */
  eagerTools: string[]
  /** Maximum tools returned and promoted per `avenlo_tools_search` call (1..12, default `5`). */
  maxResultsPerSearch: number
}

/** Schemastery configuration schema for {@link AvenloToolDeferralService}. */
export const AvenloToolDeferralConfigSchema: z<AvenloToolDeferralConfig> = z.object({
  enabled: z.boolean().default(true),
  eagerTools: z.array(z.string()).default([]),
  maxResultsPerSearch: z.number().step(1).min(1).max(12).default(5),
})

/** Indexed metadata for one deferred Avenlo tool entry. */
export interface IndexedDeferredTool {
  readonly name: string
  readonly category: string
  readonly description: string
  readonly keywords: readonly string[]
  readonly parametersSummary: string
  readonly activated: boolean
}

/** Scored search hit returned by {@link searchDeferredTools}. */
export interface DeferredToolSearchHit {
  readonly name: string
  readonly category: string
  readonly description: string
  readonly parametersSummary: string
  readonly score: number
  readonly activated: boolean
}

/** Measured static Turn-1 schema reduction summary from {@link measureToolDeferralSavings}. */
export interface ToolDeferralSavingsReport {
  readonly totalTools: number
  readonly eagerTools: number
  readonly deferredTools: number
  readonly fullSchemaBytes: number
  readonly deferredTurn1SchemaBytes: number
  readonly savedBytes: number
  readonly savedPercent: number
  readonly estimatedFullTokens: number
  readonly estimatedDeferredTurn1Tokens: number
}

const HAN_RUN_RE = /[\p{Script_Extensions=Han}]+/gu
const ASCII_TOKEN_RE = /[a-z0-9]+/gu

/**
 * Tokenize English words, snake_case/camelCase identifiers, and Chinese unigrams/bigrams
 * for zero-dependency local BM25 tool matching.
 * @param text - Raw query or tool metadata text.
 * @returns Normalized lowercase token array.
 */
export function tokenizeToolSearchText(text: string): string[] {
  const normalized = text
    .normalize('NFKC')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replaceAll(/[_./:-]+/g, ' ')
    .toLowerCase()
  const tokens: string[] = []
  for (const match of normalized.matchAll(ASCII_TOKEN_RE)) {
    const token = match[0]
    if (token.length >= 2 || /^\d+$/.test(token)) tokens.push(token)
  }
  for (const match of normalized.matchAll(HAN_RUN_RE)) {
    const chars = Array.from(match[0])
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i]
      if (ch !== undefined) tokens.push(ch)
      const next = chars[i + 1]
      if (ch !== undefined && next !== undefined) tokens.push(`${ch}${next}`)
    }
  }
  return tokens
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function summarizeToolParameters(parameters: unknown): string {
  if (!isPlainRecord(parameters)) return '()'
  const rawProps = parameters['properties']
  const props = isPlainRecord(rawProps) ? rawProps : parameters
  const rawRequired = parameters['required']
  const requiredList = Array.isArray(rawRequired)
    ? new Set(rawRequired.filter((v): v is string => typeof v === 'string'))
    : new Set<string>()
  const parts: string[] = []
  for (const [key, raw] of Object.entries(props)) {
    if (key === 'type' || key === 'additionalProperties' || key === 'required' || key === 'properties') continue
    if (!isPlainRecord(raw)) {
      parts.push(key)
      continue
    }
    const kind = typeof raw['type'] === 'string' ? raw['type'] : 'any'
    const isReq = requiredList.has(key) || raw['required'] === true
    parts.push(`${key}${isReq ? '' : '?'}: ${kind}`)
    if (parts.length >= 12) break
  }
  return `(${parts.join(', ')})`
}

function inferCategoryFromToolName(name: string): string {
  const match = /^avenlo_([a-z]+)_/u.exec(name)
  if (match?.[1]) {
    if (match[1] === 'kb') return 'knowledge'
    if (match[1] === 'observe') return 'observation'
    if (match[1] === 'recent') return 'memory'
    if (match[1] === 'readonly') return 'explain'
    return match[1]
  }
  return 'general'
}

/**
 * Rank deferred tool entries against a user/model query using weighted local BM25 + exact-name boosting.
 * @param entries - Candidate deferred tool catalog entries.
 * @param query - Natural language or identifier query (Chinese/English).
 * @param options - Optional category filter and result limit.
 * @returns Ranked tool hits, highest score first.
 */
export function searchDeferredTools(
  entries: readonly IndexedDeferredTool[],
  query: string,
  options: { readonly category?: string; readonly limit?: number } = {},
): DeferredToolSearchHit[] {
  const limit = Math.max(1, Math.min(12, options.limit ?? 5))
  const categoryFilter = options.category?.trim().toLowerCase()
  const scoped = categoryFilter !== undefined && categoryFilter.length > 0
    ? entries.filter(entry => entry.category.toLowerCase() === categoryFilter)
    : entries
  if (scoped.length === 0) return []

  const trimmedQuery = query.trim().toLowerCase()
  const queryTokens = [...new Set(tokenizeToolSearchText(trimmedQuery))]
  if (queryTokens.length === 0) {
    return scoped.slice(0, limit).map(entry => ({
      name: entry.name,
      category: entry.category,
      description: entry.description,
      parametersSummary: entry.parametersSummary,
      score: 1,
      activated: entry.activated,
    }))
  }

  const docTokenCounts = scoped.map((entry) => {
    const counts = new Map<string, number>()
    const addWeighted = (text: string, weight: number): void => {
      for (const tok of tokenizeToolSearchText(text)) {
        counts.set(tok, (counts.get(tok) ?? 0) + weight)
      }
    }
    addWeighted(entry.name, 5)
    addWeighted(entry.category, 3)
    for (const kw of entry.keywords) addWeighted(kw, 3)
    addWeighted(entry.description, 1.5)
    addWeighted(entry.parametersSummary, 1)
    let length = 0
    for (const value of counts.values()) length += value
    return { entry, counts, length: Math.max(1, length) }
  })

  const docCount = docTokenCounts.length
  const avgDocLen = docTokenCounts.reduce((acc, item) => acc + item.length, 0) / Math.max(1, docCount)
  const docFreq = new Map<string, number>()
  for (const token of queryTokens) {
    let df = 0
    for (const doc of docTokenCounts) {
      if (doc.counts.has(token)) df += 1
    }
    docFreq.set(token, df)
  }

  const k1 = 1.2
  const b = 0.75
  const scored: DeferredToolSearchHit[] = []
  for (const { entry, counts, length } of docTokenCounts) {
    let score = 0
    if (entry.name.toLowerCase() === trimmedQuery) score += 20
    else if (trimmedQuery.length >= 3 && entry.name.toLowerCase().includes(trimmedQuery)) score += 8
    for (const token of queryTokens) {
      const tf = counts.get(token) ?? 0
      if (tf === 0) continue
      const df = docFreq.get(token) ?? 0
      const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5))
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (length / Math.max(1, avgDocLen)))))
    }
    if (score > 0) {
      scored.push({
        name: entry.name,
        category: entry.category,
        description: entry.description,
        parametersSummary: entry.parametersSummary,
        score: Number(score.toFixed(4)),
        activated: entry.activated,
      })
    }
  }
  scored.sort((aHit, bHit) => bHit.score - aHit.score || aHit.name.localeCompare(bHit.name))
  return scored.slice(0, limit)
}

/**
 * Measure exact Turn-1 JSON schema byte and estimated token savings when deferring non-core Avenlo tools.
 * @param definitions - Full set of candidate tool schema objects (`name`, `description`, `parameters`).
 * @param options - Optional extra eager tool names and search-tool schema byte cost.
 * @returns Byte and estimated token comparison report.
 */
export function measureToolDeferralSavings(
  definitions: readonly Pick<ToolDefinition, 'name' | 'description' | 'parameters'>[],
  options: { readonly eagerTools?: readonly string[]; readonly searchToolSchemaBytes?: number } = {},
): ToolDeferralSavingsReport {
  const eagerSet = new Set<string>([...DEFAULT_EAGER_AVENLO_TOOLS, ...(options.eagerTools ?? [])])
  const searchOverhead = options.searchToolSchemaBytes ?? 680
  let fullSchemaBytes = 0
  let deferredTurn1SchemaBytes = 0
  let eagerCount = 0
  let deferredCount = 0

  for (const def of definitions) {
    const bytes = Buffer.byteLength(
      JSON.stringify({ name: def.name, description: def.description, parameters: def.parameters }),
      'utf8',
    )
    fullSchemaBytes += bytes
    if (eagerSet.has(def.name)) {
      eagerCount += 1
      deferredTurn1SchemaBytes += bytes
    } else {
      deferredCount += 1
    }
  }
  if (deferredCount > 0 && !definitions.some(def => def.name === AVENLO_TOOLS_SEARCH_NAME)) {
    deferredTurn1SchemaBytes += searchOverhead
  }
  const savedBytes = Math.max(0, fullSchemaBytes - deferredTurn1SchemaBytes)
  const savedPercent = fullSchemaBytes > 0 ? Number(((savedBytes / fullSchemaBytes) * 100).toFixed(1)) : 0
  return {
    totalTools: definitions.length,
    eagerTools: eagerCount,
    deferredTools: deferredCount,
    fullSchemaBytes,
    deferredTurn1SchemaBytes,
    savedBytes,
    savedPercent,
    estimatedFullTokens: Math.ceil(fullSchemaBytes / 3.5),
    estimatedDeferredTurn1Tokens: Math.ceil(deferredTurn1SchemaBytes / 3.5),
  }
}

interface StoredDeferredEntry {
  readonly definition: ToolDefinition
  readonly category: string
  readonly keywords: readonly string[]
  readonly parametersSummary: string
  activated: boolean
  activeDisposer?: (() => void) | undefined
}

interface AgentDeferralState {
  readonly entries: Map<string, StoredDeferredEntry>
  searchToolDisposer?: (() => void) | undefined
}

const SEARCH_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      result: { type: 'string', required: true },
    },
  },
  render: (_args: object, value: { result: string }) => [{ type: 'text' as const, text: value.result }],
} as const

/**
 * Cordis Host service providing dual-route deferred tool registration and dynamic activation
 * (`avenlo_tools_search`) for root Avenlo Agents.
 */
export default class AvenloToolDeferralService extends Service implements AvenloToolDeferralContract {
  static readonly inject = ['agents', 'tools'] as const
  static readonly Config = AvenloToolDeferralConfigSchema

  private readonly enabled: boolean
  private readonly eagerTools: ReadonlySet<string>
  private readonly maxResultsPerSearch: number
  private readonly agentStates = new Map<Agent, AgentDeferralState>()
  private disposed = false

  constructor(ctx: Context, config: Partial<AvenloToolDeferralConfig> = {}) {
    super(ctx, 'avenloToolDeferral')
    this.enabled = config.enabled ?? true
    this.eagerTools = new Set([...DEFAULT_EAGER_AVENLO_TOOLS, ...(config.eagerTools ?? [])])
    this.maxResultsPerSearch = Math.max(1, Math.min(12, config.maxResultsPerSearch ?? 5))

    ctx.on('agent/disposed', ({ agent }) => {
      this.cleanupAgent(agent)
    })
    ctx.effect(() => () => {
      this.disposed = true
      for (const agent of [...this.agentStates.keys()]) {
        this.cleanupAgent(agent)
      }
      this.agentStates.clear()
    })
  }

  /**
   * Register a tool for an Agent eagerly (if core or disabled) or into that Agent's deferred catalog.
   * @param agent - Owning Agent scope.
   * @param definition - Complete tool definition.
   * @param options - Category, keywords, and eager override.
   * @returns Idempotent disposer unregistering the tool from whichever plane owns it.
   */
  registerAgentTool(
    agent: Agent,
    definition: ToolDefinition,
    options: DeferredToolRegisterOptions = {},
  ): () => void {
    const isRoot = this.ctx.get('agents')?.roots().includes(agent) === true
      && agent.session.header.origin !== 'subagent'
    if (
      this.disposed
      || !this.enabled
      || options.eager === true
      || this.eagerTools.has(definition.name)
      || !isRoot
    ) {
      return agent.ctx.tools.register(definition)
    }

    const state = this.ensureAgentState(agent)
    const previous = state.entries.get(definition.name)
    if (previous !== undefined) {
      previous.activeDisposer?.()
      previous.activeDisposer = undefined
    }
    const entry: StoredDeferredEntry = {
      definition,
      category: options.category ?? inferCategoryFromToolName(definition.name),
      keywords: options.keywords ?? [],
      parametersSummary: summarizeToolParameters(definition.parameters),
      activated: false,
    }
    state.entries.set(definition.name, entry)
    this.ensureSearchToolMounted(agent, state)

    let removed = false
    return () => {
      if (removed) return
      removed = true
      const current = state.entries.get(definition.name)
      if (current === entry) {
        state.entries.delete(definition.name)
        current.activeDisposer?.()
        current.activeDisposer = undefined
      }
      if (state.entries.size === 0) {
        this.cleanupAgent(agent)
      }
    }
  }

  /**
   * List currently indexed deferred tool snapshots for an Agent (diagnostic/test inspection).
   * @param agent - Target Agent scope.
   * @returns Read-only snapshot of indexed deferred entries.
   */
  listDeferredTools(agent: Agent): readonly IndexedDeferredTool[] {
    const state = this.agentStates.get(agent)
    if (state === undefined) return []
    return [...state.entries.values()].map(entry => ({
      name: entry.definition.name,
      category: entry.category,
      description: entry.definition.description,
      keywords: entry.keywords,
      parametersSummary: entry.parametersSummary,
      activated: entry.activated,
    }))
  }

  private ensureAgentState(agent: Agent): AgentDeferralState {
    let state = this.agentStates.get(agent)
    if (state === undefined) {
      state = { entries: new Map() }
      this.agentStates.set(agent, state)
    }
    return state
  }

  private ensureSearchToolMounted(agent: Agent, state: AgentDeferralState): void {
    if (state.searchToolDisposer !== undefined) return
    const searchTool = defineTool({
      name: AVENLO_TOOLS_SEARCH_NAME,
      description:
        '按关键词或分类检索并即时激活 Avenlo 延迟加载工具（覆盖：graph 画图/补丁、explain 交互图解/只读PTC、practice 防代写实践保护、observation 看屏/窗口/操控、pet 桌宠、companion 搭子/心情/作息/待办、memory 忘记/审阅/复习/近期要点、knowledge 状态/同步）。命中后工具自动加入本会话可用列表，下一轮即可直接调用。',
      planAccess: 'read',
      isConcurrencySafe: () => true,
      timeoutMs: 10_000,
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: '搜索关键词或工具名（支持中英文，如 "画图", "桌宠", "看屏", "实践保护", "forget", "study_review"）。',
        },
        category: {
          type: 'string',
          enum: ['memory', 'knowledge', 'graph', 'explain', 'practice', 'observation', 'companion', 'pet'],
          description: '可选领域分类过滤。',
        },
        limit: {
          type: 'integer',
          description: '可选返回并激活的最大工具数（1–10，默认 5）。',
        },
      },
      output: SEARCH_OUTPUT,
      execute: (args, exec) => {
        exec.signal.throwIfAborted()
        const agents = this.ctx.get('agents')
        if (
          this.disposed
          || exec.agent !== agent
          || agent.session.header.origin === 'subagent'
          || agents?.get(agent.id) !== agent
          || !agents.roots().includes(agent)
        ) {
          throw new Error('avenlo_tools_search: live root agent required')
        }
        const effectiveLimit = Math.min(this.maxResultsPerSearch, Math.max(1, args.limit ?? this.maxResultsPerSearch))
        const catalog = this.listDeferredTools(agent)
        const hits = searchDeferredTools(catalog, args.query, {
          ...(args.category === undefined ? {} : { category: args.category }),
          limit: effectiveLimit,
        })
        const newlyActivated: string[] = []
        const alreadyActive: string[] = []
        for (const hit of hits) {
          const entry = state.entries.get(hit.name)
          if (entry === undefined) continue
          if (entry.activated) {
            alreadyActive.push(hit.name)
            continue
          }
          entry.activeDisposer = agent.ctx.tools.register(entry.definition)
          entry.activated = true
          newlyActivated.push(hit.name)
        }
        const categories = [...new Set(catalog.map(item => item.category))].sort()
        return Promise.resolve({
          result: JSON.stringify({
            query: args.query,
            newlyActivated,
            alreadyActive,
            matches: hits.map(hit => ({
              name: hit.name,
              category: hit.category,
              parameters: hit.parametersSummary,
              description: hit.description.slice(0, 160),
              activated: true,
            })),
            ...(hits.length === 0 ? { availableCategories: categories, hint: '未匹配到工具，请尝试更短的关键词或指定 category。' } : {}),
          }),
        })
      },
    })
    state.searchToolDisposer = agent.ctx.tools.register(searchTool)
  }

  private cleanupAgent(agent: Agent): void {
    const state = this.agentStates.get(agent)
    if (state === undefined) return
    this.agentStates.delete(agent)
    try {
      state.searchToolDisposer?.()
    } finally {
      state.searchToolDisposer = undefined
      for (const entry of state.entries.values()) {
        try {
          entry.activeDisposer?.()
        } finally {
          entry.activeDisposer = undefined
          entry.activated = false
        }
      }
      state.entries.clear()
    }
  }
}
