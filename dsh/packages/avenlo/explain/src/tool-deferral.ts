/**
 * Dual-route safe deferred tool loading and local BM25 discovery/activation hub
 * (`ctx.avenloToolDeferral`) for Avenlo and low-frequency inherited preset tools.
 *
 * @module @deepseek-ai/dsh-avenlo-explain/tool-deferral
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool, RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import type { PostToolDecision, ToolDefinition, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import {
  ToolCallReliabilityTracker,
  enrichInvalidToolArgsContent,
  formatExactDeferredActivationMessage,
  formatNearMissDeferredToolMessage,
  resolveSearchToolLimit,
  summarizeDirectSelectFeedback,
} from './tool-call-diagnostics.ts'
import type { ToolCallReliabilitySnapshot } from './tool-call-diagnostics.ts'
import {
  AVENLO_TOOLS_SEARCH_NAME,
  DEFAULT_EAGER_AVENLO_TOOLS,
  DEFAULT_EAGER_INHERITED_TOOLS,
  DEFERRED_TOOL_CATEGORIES,
  GOAL_MODE_REQUIRED_TOOLS, PLAN_MODE_REQUIRED_TOOLS, SKYDIVE_MODE_REQUIRED_TOOLS, isSkydiveTurnActiveOnContext,
  SEARCH_TOOL_DESCRIPTION,
  SEARCH_TOOL_PARAMETERS,
  SHELL_FALLBACK_TOOLS,
  detectPlainLanguageToolPrewarm,
  inferCategoryFromToolName,
  mergeSearchKeywords,
} from './tool-deferral-catalog.ts'
import {
  buildSearchToolResultJson,
  classifyModeEvent,
  extractPlainUserText,
  formatDiscoveryCircuitBreakerMessage,
  isGoalModeActiveForAgent,
  isPlanModeActiveForAgent,
  parseAgentRouteKey,
  planDiscoveryCircuitBreakerRecovery,
  prewarmMessageKey,
  readSessionProjectionState,
  resolveAgentRouteKey,
  resolveModelToolUpdateMode,
} from './tool-deferral-recovery.ts'
import type { AgentRouteKey, ToolUpdateMode } from './tool-deferral-recovery.ts'
import {
  clearToolSearchIndexCache,
  extractTextFromBlocks,
  findDeferredMcpSearchHintsFromSchemas,
  findNearMissDeferredToolsInCatalog,
  getToolSearchIndexCacheStats,
  isPlainRecord,
  measureToolDeferralSavings,
  parseDirectSelectQuery,
  safeJsonStringify,
  searchDeferredTools,
  summarizeToolParameters,
  tokenizeToolSearchText,
} from './tool-deferral-search.ts'
import type { DeferredToolSearchHit, IndexedDeferredTool, ToolDeferralSavingsReport } from './tool-deferral-search.ts'

export {
  AVENLO_TOOLS_SEARCH_NAME,
  DEFAULT_EAGER_AVENLO_TOOLS,
  DEFAULT_EAGER_INHERITED_TOOLS,
  DEFERRED_TOOL_CATEGORIES,
  SHELL_FALLBACK_TOOLS,
  clearToolSearchIndexCache,
  detectPlainLanguageToolPrewarm,
  getToolSearchIndexCacheStats,
  measureToolDeferralSavings,
  searchDeferredTools,
  tokenizeToolSearchText,
}
export type { DeferredToolSearchHit, IndexedDeferredTool, ToolCallReliabilitySnapshot, ToolDeferralSavingsReport, ToolUpdateMode }

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Policy-level deferred tool counts recorded for a root agent session. */
    'avenlo/tool-deferral': { deferredTools: number; activeTools?: number }
  }
}

/** Registration metadata for an Avenlo tool opting into optional deferred loading. */
export interface DeferredToolRegisterOptions {
  readonly category?: string
  readonly keywords?: readonly string[]
  readonly eager?: boolean
}

/** Default number of unused user turns before a non-pinned prewarmed tool automatically re-defers. */
export const DEFAULT_PREWARM_TTL_TURNS = 2

/** Read-only deferred tool snapshot exposed exclusively for strict read-only PTC binding discovery. */
export interface DeferredReadonlyToolDescriptor {
  readonly name: string
  readonly definition: ToolDefinition
  readonly schema: ToolSchema
}

/** Optional structural service contract exposed on `ctx.avenloToolDeferral`. */
export interface AvenloToolDeferralContract {
  registerAgentTool(
    agent: Agent,
    definition: ToolDefinition,
    options?: DeferredToolRegisterOptions,
  ): () => void
  listReadonlyDeferredTools?(agent: Agent): readonly DeferredReadonlyToolDescriptor[]
  invokeReadonlyDeferredTool?<T>(agent: Agent, toolName: string, runner: () => Promise<T>): Promise<T>
  getToolCallStats?(agent: Agent): ToolCallReliabilitySnapshot
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional Avenlo deferred-tool discovery and dynamic activation hub. */
    avenloToolDeferral?: AvenloToolDeferralContract
  }
}

/** Validated deployment configuration for `AvenloToolDeferralService`. */
export interface AvenloToolDeferralConfig {
  enabled?: boolean
  eagerTools?: string[]
  strictEagerAllowlist?: boolean
  deferInheritedTools?: boolean
  maxResultsPerSearch?: number
  prewarmTtlTurns?: number
}

/** Schemastery configuration schema for {@link AvenloToolDeferralService}. */
export const AvenloToolDeferralConfigSchema: z<AvenloToolDeferralConfig> = z.object({
  enabled: z.boolean().default(true),
  eagerTools: z.array(z.string()).default([]),
  strictEagerAllowlist: z.boolean().default(true),
  deferInheritedTools: z.boolean().default(true),
  maxResultsPerSearch: z.number().step(1).min(1).max(12).default(5),
  prewarmTtlTurns: z.number().step(1).min(1).max(20).default(DEFAULT_PREWARM_TTL_TURNS),
})

interface StoredDeferredEntry {
  readonly source: 'registered' | 'inherited'
  readonly definition: ToolDefinition
  readonly category: string
  readonly keywords: readonly string[]
  readonly parametersSummary: string
  activated: boolean
  prewarmedAtTurn?: number | undefined
  activeDisposer?: (() => void) | undefined
  cachedReadonlyDescriptor?: DeferredReadonlyToolDescriptor | undefined
}

interface AgentDeferralState {
  readonly entries: Map<string, StoredDeferredEntry>
  readonly ownRegisteredNames: Set<string>
  readonly nonRestrictableNames: Set<string>
  readonly deniedInheritedNames: Set<string>
  readonly searchActivatedNames: Set<string>
  readonly tempReadonlyExposureCounts: WeakMap<StoredDeferredEntry, number>
  userTurnCount: number
  discoveryMissStreak: number
  disposeDeny?: (() => void) | undefined
  searchToolDisposer?: (() => void) | undefined
  lastPrewarmedMessageKey?: string | undefined
  lastEmittedDeferredTools?: number | undefined
  pendingDeferralReport: boolean
  reportFlushScheduled: boolean
  cachedCatalog?: readonly IndexedDeferredTool[] | undefined
  cachedNonMcpCatalog?: readonly IndexedDeferredTool[] | undefined
}

function invalidateDeferralCatalogCache(state: AgentDeferralState): void {
  state.cachedCatalog = undefined
  state.cachedNonMcpCatalog = undefined
}

function countDeferredEntries(state: AgentDeferralState): number {
  let count = 0
  for (const entry of state.entries.values()) {
    if (!entry.activated) count += 1
  }
  return count
}

function clampFiniteInt(raw: number | undefined, fallback: number, min: number, max: number): number {
  const candidate = raw !== undefined && Number.isFinite(raw) ? Math.trunc(raw) : fallback
  return Math.max(min, Math.min(max, candidate))
}

interface OptionalServiceLookup { get(name: string): unknown }
interface LlmModelInfoLookup { resolveModelInfo?(provider: string, model: string): Promise<unknown> }

const SEARCH_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { result: { type: 'string', required: true } },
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
  private readonly strictEagerAllowlist: boolean
  private readonly deferInheritedTools: boolean
  private readonly eagerAvenloTools: ReadonlySet<string>
  private readonly eagerInheritedTools: ReadonlySet<string>
  private readonly maxResultsPerSearch: number
  private readonly prewarmTtlTurns: number
  private readonly agentStates = new Map<Agent, AgentDeferralState>()
  private readonly reliabilityTracker = new ToolCallReliabilityTracker()
  private readonly autoActivatedTokens = new WeakSet<object>()
  private readonly reconcilingAgents = new WeakSet<Agent>()
  private readonly pendingSelectedRoutes = new WeakMap<Session, AgentRouteKey>()
  private readonly modelToolUpdateCache = new Map<string, ToolUpdateMode>()
  private readonly pendingModelToolUpdateResolutions = new Map<string, Promise<void>>()
  private reconciling = false
  private reconcilePending = false
  private selfTriggeredToolsChangeDepth = 0
  private externalToolsChanged = false
  private disposed = false

  constructor(ctx: Context, config: Partial<AvenloToolDeferralConfig> = {}) {
    super(ctx, 'avenloToolDeferral')
    this.enabled = config.enabled ?? true
    this.strictEagerAllowlist = config.strictEagerAllowlist ?? true
    this.deferInheritedTools = config.deferInheritedTools ?? true
    this.eagerAvenloTools = new Set([...DEFAULT_EAGER_AVENLO_TOOLS, ...(config.eagerTools ?? [])])
    this.eagerInheritedTools = new Set([
      ...DEFAULT_EAGER_INHERITED_TOOLS,
      ...DEFAULT_EAGER_AVENLO_TOOLS,
      ...(config.eagerTools ?? []),
    ])
    this.maxResultsPerSearch = clampFiniteInt(config.maxResultsPerSearch, 5, 1, 12)
    this.prewarmTtlTurns = clampFiniteInt(config.prewarmTtlTurns, DEFAULT_PREWARM_TTL_TURNS, 1, 20)

    ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
      const downstream = await next()
      if (!this.disposed && this.enabled && exec.agent !== undefined) {
        const execState = this.agentStates.get(exec.agent)
        if (execState !== undefined && !(result.isError && result.error.info?.code === 'UNKNOWN_TOOL')) {
          const usedEntry = execState.entries.get(exec.name)
          if (usedEntry?.activated && usedEntry.prewarmedAtTurn !== undefined) {
            usedEntry.prewarmedAtTurn = execState.userTurnCount
          }
        }
        if (execState !== undefined && !result.isError && downstream.kind !== 'block' && exec.name !== AVENLO_TOOLS_SEARCH_NAME) {
          execState.discoveryMissStreak = 0
        }
      }
      const recovered = this.recoverUnknownDeferredToolCall(exec, result, downstream)
      if (recovered !== downstream) return recovered
      return this.enrichInvalidToolArgsFailure(exec, result, downstream)
    }, { global: true })

    ctx.on('tools/result', (exec, result) => {
      if (this.disposed || exec.agent === undefined) return
      const deferredAutoActivated = this.autoActivatedTokens.has(exec)
      this.autoActivatedTokens.delete(exec)
      this.reliabilityTracker.recordOutcome(exec.agent, exec.name, exec.arguments, result, { deferredAutoActivated })
    }, { global: true })

    ctx.on('agent/created', ({ agent }) => {
      this.deferInheritedToolsForAgent(agent)
      this.syncModeRequiredTools(agent)
      return this.prefetchModelToolUpdate(agent).then(() => undefined)
    })
    ctx.on('agent/disposed', ({ agent }) => { this.cleanupAgent(agent) })
    ctx.on('tools/change', () => {
      if (this.selfTriggeredToolsChangeDepth > 0) return
      this.externalToolsChanged = true
      if (this.reconciling) {
        this.reconcilePending = true
        return
      }
      this.reconcileAllRootAgents()
    })
    ctx.on('llm/adapters-updated', () => {
      this.modelToolUpdateCache.clear()
      for (const agent of this.ctx.agents.roots()) void this.prefetchModelToolUpdate(agent)
    })
    ctx.on('system-prompt/pre-assemble', async (context) => {
      if (context.readonly === true || context.agent === undefined) return
      await this.prefetchModelToolUpdate(context.agent)
      this.syncModeRequiredTools(context.agent)
    }, { global: true })
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      if (this.disposed || !this.enabled || !this.isRootAgent(agent) || message.source.kind !== 'user') return
      const text = extractPlainUserText(message.content)
      this.handlePlainLanguagePrewarm(agent, prewarmMessageKey(message.id, text), text)
    }, { global: true })
    ctx.on('session/event', (session, event) => {
      if (this.disposed || !this.enabled || event.type === 'avenlo/tool-deferral') return
      const agent = this.findRootAgentBySession(session)
      if (agent === undefined) return
      if (event.type === 'request/header') {
        const pending = this.pendingSelectedRoutes.get(session)
        const cfg = event.data.header.config
        if (pending !== undefined && pending.provider === cfg.provider && pending.model === cfg.model) {
          this.pendingSelectedRoutes.delete(session)
        }
        void this.prefetchModelToolUpdate(agent)
      } else if ((event.type as string) === 'model/selection') {
        const selected = parseAgentRouteKey((event as { readonly data?: unknown }).data)
        if (selected !== undefined) {
          this.pendingSelectedRoutes.set(session, selected)
          void this.prefetchModelToolUpdate(agent)
        }
      }
      if (event.type === 'user/message' && event.data.source.kind === 'user') {
        const text = extractPlainUserText(event.data.content)
        this.handlePlainLanguagePrewarm(agent, prewarmMessageKey(event.data.id, text), text)
      }
      const action = classifyModeEvent(event)
      if (action === 'promote-plan') this.promoteDeferredTools(agent, PLAN_MODE_REQUIRED_TOOLS)
      else if (action === 'promote-goal') this.promoteDeferredTools(agent, GOAL_MODE_REQUIRED_TOOLS)
      else if (action === 'sync') this.syncModeRequiredTools(agent)
      const state = this.agentStates.get(agent)
      if (state?.pendingDeferralReport && agent.session.seq > 0) {
        this.scheduleDeferralReport(agent, state)
      }
    }, { global: true })

    for (const agent of ctx.agents.roots()) {
      this.deferInheritedToolsForAgent(agent)
      this.syncModeRequiredTools(agent)
      void this.prefetchModelToolUpdate(agent)
    }
    ctx.effect(() => () => {
      this.disposed = true
      for (const agent of [...this.agentStates.keys()]) this.cleanupAgent(agent)
      this.agentStates.clear()
      this.reliabilityTracker.clear()
      this.modelToolUpdateCache.clear()
      this.pendingModelToolUpdateResolutions.clear()
    })
  }

  private mutateAgentTools<T>(agent: Agent, fn: () => T): T {
    return this.runSelfToolMutation(() => this.withReconcilingGuard(agent, fn))
  }

  private disposeSearchTool(agent: Agent, state: AgentDeferralState): void {
    if (state.searchToolDisposer === undefined) return
    this.mutateAgentTools(agent, () => { state.searchToolDisposer?.() })
    state.searchToolDisposer = undefined
  }

  /** Register a tool for an Agent eagerly (if allowlisted or disabled) or into that Agent's deferred catalog. */
  registerAgentTool(
    agent: Agent,
    definition: ToolDefinition,
    options: DeferredToolRegisterOptions = {},
  ): () => void {
    if (this.disposed || !this.enabled || !this.isRootAgent(agent)) {
      return agent.ctx.tools.register(definition)
    }
    const isReadOrEdit = definition.name === 'read' || definition.name === 'edit'
    const isEager = definition.name.startsWith('mcp__')
      || this.eagerAvenloTools.has(definition.name)
      || (!this.strictEagerAllowlist && options.eager === true)

    if (isEager) {
      const state = this.ensureAgentState(agent)
      state.ownRegisteredNames.add(definition.name)
      const rawDisposer = this.mutateAgentTools(agent, () => agent.ctx.tools.register(definition))
      if (isReadOrEdit) this.deferInheritedToolsForAgent(agent)
      let removed = false
      return () => {
        if (removed) return
        removed = true
        state.ownRegisteredNames.delete(definition.name)
        this.mutateAgentTools(agent, () => { rawDisposer() })
        if (isReadOrEdit && this.agentStates.has(agent)) this.deferInheritedToolsForAgent(agent)
      }
    }

    const state = this.ensureAgentState(agent)
    state.ownRegisteredNames.add(definition.name)
    const previous = state.entries.get(definition.name)
    if (previous !== undefined) {
      this.mutateAgentTools(agent, () => { previous.activeDisposer?.() })
      previous.activeDisposer = undefined
    }
    const entry: StoredDeferredEntry = {
      source: 'registered',
      definition,
      category: options.category ?? inferCategoryFromToolName(definition.name),
      keywords: mergeSearchKeywords(definition.name, options.keywords),
      parametersSummary: summarizeToolParameters(definition.parameters),
      activated: false,
    }
    state.entries.set(definition.name, entry)
    invalidateDeferralCatalogCache(state)
    this.mutateAgentTools(agent, () => { this.ensureSearchToolMounted(agent, state) })
    if (isReadOrEdit) this.deferInheritedToolsForAgent(agent)
    this.scheduleDeferralReport(agent, state)

    let removed = false
    return () => {
      if (removed) return
      removed = true
      const current = state.entries.get(definition.name)
      if (current === entry) {
        state.entries.delete(definition.name)
        invalidateDeferralCatalogCache(state)
        state.ownRegisteredNames.delete(definition.name)
        this.mutateAgentTools(agent, () => { current.activeDisposer?.() })
        current.activeDisposer = undefined
      }
      if (isReadOrEdit && this.agentStates.has(agent)) this.deferInheritedToolsForAgent(agent)
      if (state.entries.size === 0 && state.deniedInheritedNames.size === 0) {
        if (state.searchActivatedNames.size === 0) {
          this.cleanupAgent(agent)
        } else {
          this.disposeSearchTool(agent, state)
          this.scheduleDeferralReport(agent, state)
        }
      } else if (this.agentStates.has(agent)) {
        this.scheduleDeferralReport(agent, state)
      }
    }
  }

  private getCachedCatalog(state: AgentDeferralState): readonly IndexedDeferredTool[] {
    if (state.cachedCatalog === undefined) {
      state.cachedCatalog = [...state.entries.values()].map(entry => ({
        name: entry.definition.name,
        category: entry.category,
        description: entry.definition.description,
        keywords: entry.keywords,
        parametersSummary: entry.parametersSummary,
        activated: entry.activated,
      }))
    }
    return state.cachedCatalog
  }

  private getCachedNonMcpCatalog(state: AgentDeferralState): readonly IndexedDeferredTool[] {
    if (state.cachedNonMcpCatalog === undefined) {
      const all = this.getCachedCatalog(state)
      state.cachedNonMcpCatalog = all.some(item => item.name.startsWith('mcp__'))
        ? all.filter(item => !item.name.startsWith('mcp__'))
        : all
    }
    return state.cachedNonMcpCatalog
  }

  /** Return per-agent tool-call reliability, error taxonomy, and 1-hop self-healing telemetry. */
  getToolCallStats(agent: Agent): ToolCallReliabilitySnapshot {
    return this.reliabilityTracker.snapshot(agent)
  }

  /**
   * Return the cached deferred-tool catalog registered for `agent`.
   * @param agent - Target root agent whose deferred catalog should be read.
   * @returns Cached indexed deferred tools (empty array if none registered).
   */
  listDeferredTools(agent: Agent): readonly IndexedDeferredTool[] {
    const state = this.agentStates.get(agent)
    return state === undefined ? [] : this.getCachedCatalog(state)
  }

  /** List unactivated deferred tools strictly declaring static `planAccess === 'read'` for `agent`. */
  listReadonlyDeferredTools(agent: Agent): readonly DeferredReadonlyToolDescriptor[] {
    if (this.disposed || !this.enabled || !this.isRootAgent(agent)) return []
    const state = this.agentStates.get(agent)
    if (state === undefined) return []
    const out: DeferredReadonlyToolDescriptor[] = []
    for (const entry of state.entries.values()) {
      const def = entry.definition
      if (entry.activated || def.name.startsWith('mcp__') || def.planAccess !== 'read') continue
      if (entry.cachedReadonlyDescriptor === undefined) {
        const parsed: unknown = JSON.parse(safeJsonStringify(def.parameters))
        const clonedParams: Record<string, unknown> = isPlainRecord(parsed) ? parsed : {}
        entry.cachedReadonlyDescriptor = {
          name: def.name,
          definition: def,
          schema: { name: def.name, description: def.description, parameters: clonedParams },
        }
      }
      out.push(entry.cachedReadonlyDescriptor)
    }
    return out
  }

  /** Temporarily expose one approved `planAccess === 'read'` deferred tool across `runner`. */
  async invokeReadonlyDeferredTool<T>(
    agent: Agent,
    toolName: string,
    runner: () => Promise<T>,
  ): Promise<T> {
    if (this.disposed || !this.enabled || !this.isRootAgent(agent)) {
      throw new Error('avenlo_readonly_ptc: 当前 Agent 无有效的只读延迟工具上下文。')
    }
    const state = this.agentStates.get(agent)
    const entry = state?.entries.get(toolName)
    if (state === undefined || entry === undefined || entry.definition.name.startsWith('mcp__') || entry.definition.planAccess !== 'read') {
      throw new Error(`avenlo_readonly_ptc: 工具 "${toolName}" 不在已批准的只读延迟允许列表中。`)
    }

    const prevCount = state.tempReadonlyExposureCounts.get(entry) ?? 0
    state.tempReadonlyExposureCounts.set(entry, prevCount + 1)
    let exposed = false
    try {
      if (!entry.activated && prevCount === 0) {
        this.mutateAgentTools(agent, () => {
          if (entry.source === 'registered') {
            if (entry.activeDisposer === undefined) entry.activeDisposer = agent.ctx.tools.register(entry.definition)
          } else if (state.deniedInheritedNames.has(toolName)) {
            const nextDeny = [...state.deniedInheritedNames].filter(n => n !== toolName)
            const prevDisposer = state.disposeDeny
            const nextDisposer = nextDeny.length > 0 ? agent.ctx.tools.restrict({ deny: nextDeny }) : undefined
            state.deniedInheritedNames.delete(toolName)
            state.disposeDeny = nextDisposer
            exposed = true
            prevDisposer?.()
          }
        })
        exposed = true
      }
      return await runner()
    } finally {
      if (exposed || prevCount > 0 || entry.activated) {
        this.restoreReadonlyExposure(agent, state, toolName, entry)
      } else {
        const cur = Math.max(0, (state.tempReadonlyExposureCounts.get(entry) ?? 1) - 1)
        if (cur === 0) state.tempReadonlyExposureCounts.delete(entry)
        else state.tempReadonlyExposureCounts.set(entry, cur)
      }
    }
  }

  private restoreReadonlyExposure(
    agent: Agent,
    state: AgentDeferralState,
    toolName: string,
    entry: StoredDeferredEntry,
  ): void {
    const nextCount = Math.max(0, (state.tempReadonlyExposureCounts.get(entry) ?? 1) - 1)
    if (nextCount === 0) state.tempReadonlyExposureCounts.delete(entry)
    else state.tempReadonlyExposureCounts.set(entry, nextCount)
    const stillTracked = this.agentStates.get(agent) === state && state.entries.get(toolName) === entry
    if (nextCount !== 0 || !stillTracked || entry.activated || this.disposed) return
    try {
      this.mutateAgentTools(agent, () => {
        if (entry.source === 'registered') {
          entry.activeDisposer?.()
          entry.activeDisposer = undefined
        } else if (!state.deniedInheritedNames.has(toolName)) {
          const prevDisposer = state.disposeDeny
          const nextDisposer = agent.ctx.tools.restrict({ deny: [...state.deniedInheritedNames, toolName] })
          state.deniedInheritedNames.add(toolName)
          state.disposeDeny = nextDisposer
          prevDisposer?.()
        }
      })
    } catch (error: unknown) {
      console.warn(`explain: restoreReadonlyExposure failed for "${toolName}" (${error instanceof Error ? error.message : String(error)})`)
    }
  }

  private recoverUnknownDeferredToolCall(
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    downstream: PostToolDecision,
  ): PostToolDecision {
    if (downstream.kind === 'block' || downstream.value !== undefined) return downstream
    if (this.disposed || !this.enabled || exec.agent === undefined || !this.isRootAgent(exec.agent)
      || !result.isError || result.error.info?.code !== 'UNKNOWN_TOOL') {
      return downstream
    }
    const state = this.agentStates.get(exec.agent)
    if (state === undefined) return downstream

    const ptcMode = this.isPtcMode(exec.agent)
    const exact = state.entries.get(exec.name)
    if (exact !== undefined) {
      this.promoteDeferredTools(exec.agent, [exec.name])
      if (exec.agent.ctx.tools.get(exec.name, exec.agent) === undefined) return downstream
      state.discoveryMissStreak = 0
      this.autoActivatedTokens.add(exec)
      const text = formatExactDeferredActivationMessage({
        name: exec.name,
        description: exact.definition.description,
        parameters: exact.definition.parameters,
        rawArgs: exec.arguments,
        ptcMode,
      })
      return {
        kind: 'accept',
        ...(downstream.additionalContexts !== undefined ? { additionalContexts: downstream.additionalContexts } : {}),
        content: [{ type: 'text', text }],
      }
    }

    state.discoveryMissStreak += 1
    const catalog = this.getCachedCatalog(state)
    const candidates = findNearMissDeferredToolsInCatalog(catalog, exec.name)
    const existingText = extractTextFromBlocks(downstream.content ?? result.content)
    const nearMissText = formatNearMissDeferredToolMessage(candidates, existingText, ptcMode)
    const recoveryBlock = state.discoveryMissStreak >= 2
      ? this.applyDiscoveryCircuitBreaker(exec.agent, state, exec.name, undefined, ptcMode).message
      : undefined
    const baseText = nearMissText ?? (recoveryBlock !== undefined ? existingText : undefined)
    if (baseText === undefined) return downstream
    const combinedText = recoveryBlock === undefined
      ? baseText
      : (baseText.length > 0 ? `${baseText}\n\n${recoveryBlock}` : recoveryBlock)
    return {
      kind: 'accept',
      ...(downstream.additionalContexts !== undefined ? { additionalContexts: downstream.additionalContexts } : {}),
      content: [{ type: 'text', text: combinedText }],
    }
  }

  private applyDiscoveryCircuitBreaker(
    agent: Agent,
    state: AgentDeferralState,
    rawInput: string,
    explicitCategory: string | undefined,
    ptcMode: boolean,
  ): {
    readonly consecutiveMisses: number
    readonly availableCategories: readonly string[]
    readonly topCategory?: string
    readonly autoExpanded: readonly IndexedDeferredTool[]
    readonly message: string
  } {
    const catalog = this.getCachedNonMcpCatalog(state)
    const mode = this.resolveToolUpdateMode(agent)
    const plan = planDiscoveryCircuitBreakerRecovery({
      catalog,
      rawInput,
      explicitCategory,
      consecutiveMisses: state.discoveryMissStreak,
      canAutoExpand: !ptcMode && (mode === 'in-history' || mode === 'addition-only'),
    })
    let autoExpanded: IndexedDeferredTool[] = []
    if (plan.candidatesToExpand.length > 0) {
      const { newlyActivated } = this.promoteDeferredTools(agent, plan.candidatesToExpand, { pin: true })
      const updatedCatalog = this.getCachedNonMcpCatalog(state)
      const byName = new Map(updatedCatalog.map(item => [item.name, item]))
      autoExpanded = newlyActivated
        .map(name => byName.get(name))
        .filter((item): item is IndexedDeferredTool => item !== undefined)
    }
    const message = formatDiscoveryCircuitBreakerMessage({
      consecutiveMisses: plan.consecutiveMisses,
      availableCategories: plan.availableCategories,
      topCategory: plan.topCategory,
      autoExpanded,
      catalog,
      ptcMode,
    })
    return {
      consecutiveMisses: plan.consecutiveMisses,
      availableCategories: plan.availableCategories,
      ...(plan.topCategory === undefined ? {} : { topCategory: plan.topCategory }),
      autoExpanded,
      message,
    }
  }

  private enrichInvalidToolArgsFailure(
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    downstream: PostToolDecision,
  ): PostToolDecision {
    if (downstream.kind === 'block' || downstream.value !== undefined) return downstream
    if (this.disposed || exec.agent === undefined || !result.isError) return downstream
    const code = result.error.info?.code
    if (code !== 'INVALID_ARGS' && code !== 'TOOL_ARGS_INVALID' && code !== 'JSON_SCHEMA_INVALID') {
      return downstream
    }
    const visibleDef = exec.agent.ctx.tools.get(exec.name, exec.agent)
    if (visibleDef === undefined) return downstream
    const existingText = extractTextFromBlocks(downstream.content ?? result.content)
    const enriched = enrichInvalidToolArgsContent(exec.name, visibleDef.parameters, exec.arguments, existingText)
    if (enriched === undefined) return downstream
    return {
      kind: 'accept',
      ...(downstream.additionalContexts !== undefined ? { additionalContexts: downstream.additionalContexts } : {}),
      content: [{ type: 'text', text: enriched }],
    }
  }

  private isRootAgent(agent: Agent): boolean {
    return this.ctx.agents.roots().includes(agent) && agent.session.header.origin !== 'subagent'
  }

  private findRootAgentBySession(session: Session): Agent | undefined {
    return this.ctx.agents.roots().find(c => c.session === session && c.session.header.origin !== 'subagent')
  }

  private syncModeRequiredTools(agent: Agent): void {
    if (this.disposed || !this.enabled || !this.isRootAgent(agent)) return
    if (isPlanModeActiveForAgent(this.ctx, agent)) this.promoteDeferredTools(agent, PLAN_MODE_REQUIRED_TOOLS)
    if (isGoalModeActiveForAgent(this.ctx, agent)) this.promoteDeferredTools(agent, GOAL_MODE_REQUIRED_TOOLS)
    if (isSkydiveTurnActiveOnContext(this.ctx, agent.session.id)) {
      this.promoteDeferredTools(agent, SKYDIVE_MODE_REQUIRED_TOOLS)
    }
  }
  private isPtcMode(agent: Agent): boolean { return agent.ctx.tools.get(RUN_CODE_NAME, agent) !== undefined }

  private resolveAgentRoute(agent: Agent): AgentRouteKey | undefined {
    return resolveAgentRouteKey(
      agent,
      this.pendingSelectedRoutes.get(agent.session),
      readSessionProjectionState(this.ctx, agent.session, 'modelSelection'),
    )
  }

  private resolveToolUpdateMode(agent: Agent): ToolUpdateMode {
    const route = this.resolveAgentRoute(agent)
    if (route === undefined) return 'none'
    return this.modelToolUpdateCache.get(`${route.provider}\0${route.model}`) ?? 'none'
  }

  private async prefetchModelToolUpdate(agent: Agent): Promise<void> {
    const route = this.resolveAgentRoute(agent)
    if (route === undefined) return
    const key = `${route.provider}\0${route.model}`
    if (this.modelToolUpdateCache.has(key)) return
    const inflight = this.pendingModelToolUpdateResolutions.get(key)
    if (inflight !== undefined) {
      await inflight
      return
    }
    const llm = (this.ctx as OptionalServiceLookup).get('llm')
    if (!isPlainRecord(llm)) return
    const modelInfoLookup: LlmModelInfoLookup = llm
    if (typeof modelInfoLookup.resolveModelInfo !== 'function') return
    const task = (async () => {
      try {
        const info = await modelInfoLookup.resolveModelInfo?.(route.provider, route.model)
        if (this.disposed) return
        this.modelToolUpdateCache.set(key, resolveModelToolUpdateMode(info))
      } catch (error: unknown) {
        const logger = Reflect.get(this.ctx, 'logger') as { debug?: (msg: string, ...args: unknown[]) => void } | undefined
        logger?.debug?.('explain: model toolUpdate probe failed (%s)', error instanceof Error ? error.name : typeof error)
      } finally {
        this.pendingModelToolUpdateResolutions.delete(key)
      }
    })()
    this.pendingModelToolUpdateResolutions.set(key, task)
    await task
  }

  private isToolModePinned(agent: Agent, name: string): boolean {
    return (PLAN_MODE_REQUIRED_TOOLS.includes(name) && isPlanModeActiveForAgent(this.ctx, agent))
      || (GOAL_MODE_REQUIRED_TOOLS.includes(name) && isGoalModeActiveForAgent(this.ctx, agent))
      || (SKYDIVE_MODE_REQUIRED_TOOLS.includes(name) && isSkydiveTurnActiveOnContext(this.ctx, agent.session.id))
  }

  private handlePlainLanguagePrewarm(agent: Agent, msgKey: string, text: string): void {
    const state = this.agentStates.get(agent)
    if (state === undefined || state.lastPrewarmedMessageKey === msgKey) return
    state.lastPrewarmedMessageKey = msgKey
    state.userTurnCount += 1
    const currentTurn = state.userTurnCount

    const sessionRecord: unknown = agent.session
    const isTurn2Plus = isPlainRecord(sessionRecord) && typeof sessionRecord['requestHeader'] === 'function'
      && agent.session.requestHeader() !== undefined
    const ptcMode = this.isPtcMode(agent)
    const toolUpdateMode = this.resolveToolUpdateMode(agent)
    const allowPrewarmThisTurn = !(isTurn2Plus && (ptcMode || toolUpdateMode === 'none'))
    const prewarmTools = allowPrewarmThisTurn ? detectPlainLanguageToolPrewarm(text) : []
    const matchedSet = new Set(prewarmTools)
    const allowDemoteThisTurn = !ptcMode && toolUpdateMode === 'in-history'

    const expiredNames: string[] = []
    for (const [name, entry] of state.entries) {
      if (!entry.activated || entry.prewarmedAtTurn === undefined) continue
      if (state.searchActivatedNames.has(name) || this.isToolModePinned(agent, name)) {
        entry.prewarmedAtTurn = undefined
        continue
      }
      if (matchedSet.has(name)) {
        entry.prewarmedAtTurn = currentTurn
        continue
      }
      if (allowDemoteThisTurn
        && currentTurn - entry.prewarmedAtTurn >= this.prewarmTtlTurns
        && (state.tempReadonlyExposureCounts.get(entry) ?? 0) === 0) {
        expiredNames.push(name)
      }
    }

    if (expiredNames.length > 0) this.demotePrewarmedTools(agent, expiredNames)
    if (prewarmTools.length > 0) this.promoteDeferredTools(agent, prewarmTools, { pin: false, prewarmTurn: currentTurn })
  }

  private demotePrewarmedTools(agent: Agent, names: readonly string[]): void {
    if (this.isPtcMode(agent) || this.resolveToolUpdateMode(agent) !== 'in-history') return
    const state = this.agentStates.get(agent)
    if (state === undefined) return
    let inheritedMaskChanged = false
    let demotedCount = 0

    this.mutateAgentTools(agent, () => {
      for (const name of names) {
        const entry = state.entries.get(name)
        if (entry === undefined || !entry.activated || state.searchActivatedNames.has(name) || this.isToolModePinned(agent, name)) {
          continue
        }
        if (entry.source === 'registered') {
          entry.activeDisposer?.()
          entry.activeDisposer = undefined
        } else {
          state.deniedInheritedNames.add(name)
          inheritedMaskChanged = true
        }
        entry.activated = false
        entry.prewarmedAtTurn = undefined
        demotedCount += 1
      }
      if (demotedCount > 0) invalidateDeferralCatalogCache(state)
      if (inheritedMaskChanged) this.syncDenyRestriction(agent, state)
    })

    if (demotedCount > 0) this.scheduleDeferralReport(agent, state)
  }

  private scheduleDeferralReport(agent: Agent, state: AgentDeferralState): void {
    const deferredTools = countDeferredEntries(state)
    if ((state.lastEmittedDeferredTools === undefined && deferredTools === 0) || deferredTools === state.lastEmittedDeferredTools) {
      state.pendingDeferralReport = false
      return
    }
    state.pendingDeferralReport = true
    if (agent.session.seq === 0 || state.reportFlushScheduled) return
    state.reportFlushScheduled = true
    queueMicrotask(() => {
      state.reportFlushScheduled = false
      this.flushDeferralReport(agent)
    })
  }

  private flushDeferralReport(agent: Agent): void {
    if (this.disposed || !this.enabled) return
    const state = this.agentStates.get(agent)
    if (state === undefined || !state.pendingDeferralReport || !this.isRootAgent(agent) || agent.session.seq === 0) return
    const deferredTools = countDeferredEntries(state)
    if ((state.lastEmittedDeferredTools === undefined && deferredTools === 0) || deferredTools === state.lastEmittedDeferredTools) {
      state.pendingDeferralReport = false
      return
    }
    const activeTools = agent.ctx.tools.schemas(agent).length
    state.pendingDeferralReport = false
    agent.session.append('avenlo/tool-deferral', { deferredTools, activeTools })
    state.lastEmittedDeferredTools = deferredTools
  }

  private runSelfToolMutation<T>(fn: () => T): T {
    this.selfTriggeredToolsChangeDepth += 1
    try {
      return fn()
    } finally {
      this.selfTriggeredToolsChangeDepth -= 1
    }
  }

  private promoteDeferredTools(
    agent: Agent,
    names: readonly string[],
    options: { readonly pin?: boolean; readonly prewarmTurn?: number } = {},
  ): { readonly newlyActivated: string[]; readonly alreadyActive: string[] } {
    const state = this.agentStates.get(agent)
    if (state === undefined) return { newlyActivated: [], alreadyActive: [] }
    const pin = options.pin !== false
    const newlyActivated: string[] = []
    const alreadyActive: string[] = []
    let inheritedMaskChanged = false

    this.mutateAgentTools(agent, () => {
      for (const name of names) {
        const entry = state.entries.get(name)
        if (entry === undefined) continue
        if (pin) {
          state.searchActivatedNames.add(name)
          entry.prewarmedAtTurn = undefined
        }
        if (entry.activated) {
          if (!pin && entry.prewarmedAtTurn !== undefined && options.prewarmTurn !== undefined) {
            entry.prewarmedAtTurn = options.prewarmTurn
          }
          alreadyActive.push(name)
          continue
        }
        if (entry.source === 'registered') {
          if (entry.activeDisposer === undefined && agent.ctx.tools.get(name, agent) === undefined) {
            entry.activeDisposer = agent.ctx.tools.register(entry.definition)
          }
        } else {
          state.deniedInheritedNames.delete(name)
          inheritedMaskChanged = true
        }
        entry.activated = true
        invalidateDeferralCatalogCache(state)
        if (!pin) entry.prewarmedAtTurn = options.prewarmTurn ?? state.userTurnCount
        newlyActivated.push(name)
      }
      if (inheritedMaskChanged) this.syncDenyRestriction(agent, state)
    })

    if (newlyActivated.length > 0) this.scheduleDeferralReport(agent, state)
    return { newlyActivated, alreadyActive }
  }

  private withReconcilingGuard<T>(agent: Agent, fn: () => T): T {
    const alreadyGuarded = this.reconcilingAgents.has(agent)
    if (!alreadyGuarded) this.reconcilingAgents.add(agent)
    try {
      return fn()
    } finally {
      if (!alreadyGuarded) this.reconcilingAgents.delete(agent)
    }
  }

  private hasDedicatedReadEditTools(agent: Agent, state: AgentDeferralState): boolean {
    const has = (name: string): boolean => agent.ctx.tools.get(name, agent) !== undefined || state.entries.has(name)
    return has('read') && has('edit')
  }

  private consumePendingReconcile(): boolean {
    if (!this.reconcilePending || this.disposed) return false
    this.reconcilePending = false
    return true
  }

  private reconcileAllRootAgents(): void {
    if (this.disposed || !this.enabled || !this.deferInheritedTools) return
    if (this.reconciling) {
      this.reconcilePending = true
      return
    }
    this.reconciling = true
    this.reconcilePending = true
    try {
      while (this.consumePendingReconcile()) {
        const forceRefresh = this.externalToolsChanged
        this.externalToolsChanged = false
        for (const agent of this.ctx.agents.roots()) this.deferInheritedToolsForAgent(agent, forceRefresh)
      }
    } finally {
      this.reconciling = false
      this.reconcilePending = false
      this.externalToolsChanged = false
    }
  }

  private isInheritedToolExemptFromDeferral(
    state: AgentDeferralState,
    name: string,
    hasReadEdit: boolean,
    skydiveActive: boolean,
  ): boolean {
    const existing = state.entries.get(name)
    if (
      name === RUN_CODE_NAME
      || name === AVENLO_TOOLS_SEARCH_NAME
      || name.startsWith('mcp__')
      || this.eagerInheritedTools.has(name)
      || state.ownRegisteredNames.has(name)
      || state.nonRestrictableNames.has(name)
      || state.searchActivatedNames.has(name)
      || (skydiveActive && SKYDIVE_MODE_REQUIRED_TOOLS.includes(name))
      || (existing !== undefined && (state.tempReadonlyExposureCounts.get(existing) ?? 0) > 0)
    ) {
      return true
    }
    if (existing?.activated && existing.prewarmedAtTurn !== undefined) return true
    return !hasReadEdit && SHELL_FALLBACK_TOOLS.has(name)
  }

  private syncDenyRestriction(agent: Agent, state: AgentDeferralState): void {
    const prevDisposer = state.disposeDeny
    const nextDisposer = state.deniedInheritedNames.size > 0
      ? agent.ctx.tools.restrict({ deny: [...state.deniedInheritedNames] })
      : undefined
    state.disposeDeny = nextDisposer
    prevDisposer?.()
  }

  private collectVisibleDefs(agent: Agent): Map<string, ToolDefinition> {
    const defs = new Map<string, ToolDefinition>()
    for (const schema of agent.ctx.tools.schemas(agent)) {
      const def = agent.ctx.tools.get(schema.name, agent)
      /* v8 ignore next -- every visible schema resolves to its live ToolDefinition */
      if (def !== undefined) defs.set(schema.name, def)
    }
    return defs
  }

  private deferInheritedToolsForAgent(agent: Agent, forceRefresh = false): void {
    if (this.disposed || !this.enabled || !this.deferInheritedTools || !this.isRootAgent(agent)) return
    if (this.reconcilingAgents.has(agent)) return

    this.withReconcilingGuard(agent, () => {
      const state = this.ensureAgentState(agent)
      const skydiveActive = isSkydiveTurnActiveOnContext(this.ctx, agent.session.id)
      const liveVisibleDefs = this.collectVisibleDefs(agent)
      const visibleReadEdit = (liveVisibleDefs.has('read') || state.entries.has('read'))
        && (liveVisibleDefs.has('edit') || state.entries.has('edit'))
      const hasNewToDeny = [...liveVisibleDefs.keys()].some(
        name => !this.isInheritedToolExemptFromDeferral(state, name, visibleReadEdit, skydiveActive)
          && !state.deniedInheritedNames.has(name),
      )
      const hasDeniedExempt = [...state.deniedInheritedNames].some(
        name => this.isInheritedToolExemptFromDeferral(state, name, visibleReadEdit, skydiveActive),
      )
      const hasStaleShell = !visibleReadEdit && [...SHELL_FALLBACK_TOOLS].some(
        shellName => state.entries.get(shellName)?.source === 'inherited',
      )
      if (!forceRefresh && !hasNewToDeny && !hasDeniedExempt && !hasStaleShell) {
        if (state.entries.size > 0) this.runSelfToolMutation(() => { this.ensureSearchToolMounted(agent, state) })
        else if (state.searchToolDisposer !== undefined) this.disposeSearchTool(agent, state)
        this.syncModeRequiredTools(agent)
        this.scheduleDeferralReport(agent, state)
        return
      }

      if (state.disposeDeny !== undefined) {
        this.runSelfToolMutation(() => { state.disposeDeny?.() })
        state.disposeDeny = undefined
      }

      const liveDefs = this.collectVisibleDefs(agent)
      for (const [name, entry] of state.entries) {
        if (entry.source === 'inherited' && (!liveDefs.has(name) || name.startsWith('mcp__'))) {
          state.entries.delete(name)
          invalidateDeferralCatalogCache(state)
        }
      }
      for (const name of [...state.deniedInheritedNames]) {
        if (!liveDefs.has(name) || name.startsWith('mcp__')) state.deniedInheritedNames.delete(name)
      }
      for (const name of [...state.nonRestrictableNames]) {
        if (!liveDefs.has(name) || name.startsWith('mcp__')) state.nonRestrictableNames.delete(name)
      }

      const hasDedicatedReadEdit = this.hasDedicatedReadEditTools(agent, state)
      if (!hasDedicatedReadEdit) {
        for (const shellName of SHELL_FALLBACK_TOOLS) {
          state.deniedInheritedNames.delete(shellName)
          if (state.entries.get(shellName)?.source === 'inherited') {
            state.entries.delete(shellName)
            invalidateDeferralCatalogCache(state)
          }
        }
      }

      const targetDeny = [...liveDefs.keys()].filter(
        name => !this.isInheritedToolExemptFromDeferral(state, name, hasDedicatedReadEdit, skydiveActive),
      )
      if (targetDeny.length === 0) {
        state.deniedInheritedNames.clear()
        if (state.entries.size === 0 && state.searchToolDisposer !== undefined) this.disposeSearchTool(agent, state)
        this.syncModeRequiredTools(agent)
        this.scheduleDeferralReport(agent, state)
        return
      }

      const applied = this.runSelfToolMutation(() => this.applyDenyRestriction(agent, targetDeny))
      for (const ignored of applied.nonRestrictable) state.nonRestrictableNames.add(ignored)
      state.disposeDeny = applied.disposer
      state.deniedInheritedNames.clear()

      for (const name of applied.denied) {
        state.deniedInheritedNames.add(name)
        const def = liveDefs.get(name)
        /* v8 ignore next -- only names resolved from liveDefs enter targetDeny */
        if (def === undefined) continue
        const existing = state.entries.get(name)
        if (existing === undefined || existing.definition !== def) {
          state.entries.set(name, {
            source: 'inherited',
            definition: def,
            category: inferCategoryFromToolName(name),
            keywords: mergeSearchKeywords(name),
            parametersSummary: summarizeToolParameters(def.parameters),
            activated: false,
          })
          invalidateDeferralCatalogCache(state)
        }
      }

      if (state.entries.size > 0) this.runSelfToolMutation(() => { this.ensureSearchToolMounted(agent, state) })
      this.syncModeRequiredTools(agent)
      this.scheduleDeferralReport(agent, state)
    })
  }

  private applyDenyRestriction(
    agent: Agent,
    names: readonly string[],
  ): { readonly disposer?: () => void; readonly denied: readonly string[]; readonly nonRestrictable: readonly string[] } {
    try {
      return { disposer: agent.ctx.tools.restrict({ deny: names }), denied: names, nonRestrictable: [] }
    } catch {
      const partitioned = this.partitionRestrictable(agent, names)
      const disposer = partitioned.restrictable.length > 0
        ? agent.ctx.tools.restrict({ deny: partitioned.restrictable })
        : undefined
      return {
        ...(disposer === undefined ? {} : { disposer }),
        denied: partitioned.restrictable,
        nonRestrictable: partitioned.nonRestrictable,
      }
    }
  }

  private partitionRestrictable(agent: Agent, names: readonly string[]): {
    readonly restrictable: string[]
    readonly nonRestrictable: string[]
  } {
    try {
      agent.ctx.tools.restrict({ deny: names })()
      return { restrictable: [...names], nonRestrictable: [] }
    } catch {
      if (names.length === 1) return { restrictable: [], nonRestrictable: [...names] }
      const mid = Math.floor(names.length / 2)
      const left = this.partitionRestrictable(agent, names.slice(0, mid))
      const right = this.partitionRestrictable(agent, names.slice(mid))
      return {
        restrictable: [...left.restrictable, ...right.restrictable],
        nonRestrictable: [...left.nonRestrictable, ...right.nonRestrictable],
      }
    }
  }

  private ensureAgentState(agent: Agent): AgentDeferralState {
    let state = this.agentStates.get(agent)
    if (state === undefined) {
      state = {
        entries: new Map(),
        ownRegisteredNames: new Set(),
        nonRestrictableNames: new Set(),
        deniedInheritedNames: new Set(),
        searchActivatedNames: new Set(),
        tempReadonlyExposureCounts: new WeakMap(),
        userTurnCount: 0,
        discoveryMissStreak: 0,
        pendingDeferralReport: false,
        reportFlushScheduled: false,
      }
      this.agentStates.set(agent, state)
    }
    return state
  }

  private findDeferredMcpSearchHints(agent: Agent, query: string): {
    readonly mcpSearchTools: string[]
    readonly matchedDeferredMcpTools: string[]
  } {
    return findDeferredMcpSearchHintsFromSchemas(agent.ctx.tools.schemas(agent), query)
  }

  private ensureSearchToolMounted(agent: Agent, state: AgentDeferralState): void {
    if (state.searchToolDisposer !== undefined) return
    const searchTool = defineTool({
      name: AVENLO_TOOLS_SEARCH_NAME,
      description: SEARCH_TOOL_DESCRIPTION,
      planAccess: 'read',
      isConcurrencySafe: () => true,
      timeoutMs: 10_000,
      parameters: SEARCH_TOOL_PARAMETERS,
      output: SEARCH_OUTPUT,
      execute: (args, exec) => {
        exec.signal.throwIfAborted()
        const agents = this.ctx.get('agents')
        if (this.disposed || exec.agent !== agent || agent.session.header.origin === 'subagent'
          || agents?.get(agent.id) !== agent || !agents.roots().includes(agent)) {
          throw new Error('avenlo_tools_search: live root agent required')
        }
        const effectiveLimit = resolveSearchToolLimit({ ...args }, args.limit, args.query, this.maxResultsPerSearch)
        const catalog = this.getCachedNonMcpCatalog(state)
        const directSelectNames = parseDirectSelectQuery(args.query)
        const hits = searchDeferredTools(catalog, args.query, {
          ...(args.category === undefined ? {} : { category: args.category }),
          limit: effectiveLimit,
        })
        const { newlyActivated, alreadyActive } = this.promoteDeferredTools(agent, hits.map(hit => hit.name))
        const isVisible = (toolName: string): boolean => agent.ctx.tools.get(toolName, agent) !== undefined
        const selectFeedback = directSelectNames !== undefined
          ? summarizeDirectSelectFeedback(directSelectNames, hits.map(h => h.name), catalog, isVisible)
          : undefined
        const mcpHints = hits.length === 0 ? this.findDeferredMcpSearchHints(agent, args.query) : undefined
        const ptcMode = this.isPtcMode(agent)
        const hasMcpRedirect = mcpHints !== undefined && mcpHints.mcpSearchTools.length > 0
        if (hits.length === 0) state.discoveryMissStreak += 1
        const circuitBreaker = hits.length === 0 && !hasMcpRedirect && state.discoveryMissStreak >= 2
          ? this.applyDiscoveryCircuitBreaker(agent, state, args.query, args.category, ptcMode)
          : undefined
        return Promise.resolve({
          result: buildSearchToolResultJson({
            query: args.query,
            hits,
            newlyActivated,
            alreadyActive,
            catalog,
            lookupParams: toolName => state.entries.get(toolName)?.definition.parameters,
            selectFeedback,
            mcpHints,
            ptcMode,
            circuitBreaker,
          }),
        })
      },
    })
    state.searchToolDisposer = agent.ctx.tools.register(searchTool)
  }

  private cleanupAgent(agent: Agent): void {
    this.reliabilityTracker.cleanup(agent)
    const state = this.agentStates.get(agent)
    if (state === undefined) return
    this.agentStates.delete(agent)
    this.pendingSelectedRoutes.delete(agent.session)
    state.pendingDeferralReport = false
    this.runSelfToolMutation(() => {
      try {
        state.searchToolDisposer?.()
      } finally {
        state.searchToolDisposer = undefined
        try {
          state.disposeDeny?.()
        } finally {
          state.disposeDeny = undefined
          state.deniedInheritedNames.clear()
          for (const entry of state.entries.values()) {
            try {
              entry.activeDisposer?.()
            } finally {
              entry.activeDisposer = undefined
              entry.activated = false
            }
          }
          state.entries.clear()
          invalidateDeferralCatalogCache(state)
          state.ownRegisteredNames.clear()
          state.nonRestrictableNames.clear()
          state.searchActivatedNames.clear()
        }
      }
    })
  }
}
