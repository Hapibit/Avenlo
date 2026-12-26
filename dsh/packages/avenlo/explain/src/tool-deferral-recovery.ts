/**
 * Route-aware tool-update capability helpers and KV-cache-safe lazy-loading
 * discovery circuit-breaker recovery for `@deepseek-ai/dsh-avenlo-explain`.
 *
 * Pure and deterministic (zero LLM calls): provides route capability helpers and
 * ensures weak models escape consecutive `UNKNOWN_TOOL` / empty-search loops
 * without ever removing tools on `addition-only` or static (`none`) routes.
 *
 * @module @deepseek-ai/dsh-avenlo-explain/tool-deferral-recovery
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import {
  AVENLO_TOOLS_SEARCH_NAME,
  GOAL_MODE_REQUIRED_TOOLS,
  PLAN_MODE_REQUIRED_TOOLS,
  SKYDIVE_MODE_REQUIRED_TOOLS,
  inferCategoryFromToolName,
  isSkydiveTurnActiveOnContext,
} from './tool-deferral-catalog.ts'
import {
  boundedDamerauLevenshtein,
  findNearMissDeferredToolsInCatalog,
  formatActivatedParameterSummary,
  isPlainRecord,
  searchDeferredTools,
  tokenizeToolSearchText,
} from './tool-deferral-search.ts'
import type { DeferredToolSearchHit, IndexedDeferredTool } from './tool-deferral-search.ts'

interface OptionalServiceLookup { get(name: string): unknown }
interface SessionProjectionReader { stateOf?(session: Session, key: string): unknown }
interface PlanModeGuardLookup {
  isRestricted?(agent: Agent): boolean
  get?(agent: Agent): { readonly active?: boolean; readonly pending?: boolean } | undefined
}
interface PresetServiceLookup { serviceFor?(agent: Agent, name: string): unknown }

/**
 * Read an optional session projection state slice from `ctx.sessionProjections`.
 * @param ctx - Cordis context providing optional `sessionProjections`.
 * @param session - Target session to query.
 * @param key - Projection registration key.
 * @returns Projection state value, or `undefined` when unavailable.
 */
export function readSessionProjectionState(ctx: Context, session: Session, key: string): unknown {
  const projections = (ctx as OptionalServiceLookup).get('sessionProjections')
  if (!isPlainRecord(projections)) return undefined
  const reader: SessionProjectionReader = projections
  return typeof reader.stateOf === 'function' ? reader.stateOf(session, key) : undefined
}

/** Check whether a resolved `planMode` service marks plan mode active or pending for `agent`. */
export function checkPlanModeService(candidate: unknown, agent: Agent): boolean {
  if (!isPlainRecord(candidate)) return false
  const planService: PlanModeGuardLookup = candidate
  if (typeof planService.isRestricted === 'function' && planService.isRestricted(agent)) {
    return true
  }
  if (typeof planService.get === 'function') {
    const state = planService.get(agent)
    if (isPlainRecord(state) && (state['active'] === true || state['pending'] === true)) {
      return true
    }
  }
  return false
}

/**
 * Resolve the effective `planMode` service for `agent`, preferring preset-isolated
 * `agentPresets.serviceFor(agent, 'planMode')` before falling back to `ctx.get('planMode')`.
 * @param ctx - Cordis context to query.
 * @param agent - Target root agent.
 * @returns Resolved `planMode` service candidate, or `undefined`.
 */
export function resolvePlanModeService(ctx: Context, agent: Agent): unknown {
  const lookup: OptionalServiceLookup = ctx
  const agentPresets = lookup.get('agentPresets') as PresetServiceLookup | undefined
  return agentPresets?.serviceFor?.(agent, 'planMode') ?? lookup.get('planMode')
}

/**
 * Check whether `/plan` mode is active or pending for `agent`.
 * @param ctx - Host Cordis context.
 * @param agent - Target root agent.
 * @returns `true` when plan mode is active or pending on `agent`.
 */
export function isPlanModeActiveForAgent(ctx: Context, agent: Agent): boolean {
  if (checkPlanModeService(resolvePlanModeService(agent.ctx, agent), agent)) return true
  const raw = readSessionProjectionState(ctx, agent.session, 'plan')
  if (!isPlainRecord(raw)) return false
  if (raw['active'] === true || raw['wanted'] === true || raw['ownActive'] === true || raw['ownWanted'] === true) {
    return true
  }
  const running = raw['running']
  return isPlainRecord(running) && running['wanted'] === true
}

/**
 * Check whether an unfinished `/goal` is active for `agent`.
 * @param ctx - Host Cordis context.
 * @param agent - Target root agent.
 * @returns `true` when an unfinished goal exists on `agent.session`.
 */
export function isGoalModeActiveForAgent(ctx: Context, agent: Agent): boolean {
  const raw = readSessionProjectionState(ctx, agent.session, 'goal')
  const current = isPlainRecord(raw) ? raw['current'] : undefined
  return isPlainRecord(current) && typeof current['phase'] === 'string' && current['phase'] !== 'complete'
}

/** Action derived from a session lifecycle event for mode-pinned deferred tools. */
export type ModeEventAction = 'promote-plan' | 'promote-goal' | 'sync' | 'none'

/**
 * Classify a session event into a mode-pinned tool promotion or sync action.
 * @param event - Committed session lifecycle event to inspect.
 * @returns Promotion or sync action to perform.
 */
export function classifyModeEvent(event: SessionEvent): ModeEventAction {
  const type: string = event.type
  const data: unknown = event.data
  if (type === 'plan/mode') {
    return isPlainRecord(data) && data['active'] === true ? 'promote-plan' : 'sync'
  }
  if (type === 'goal/change') {
    if (isPlainRecord(data)) {
      const action = typeof data['action'] === 'string' ? data['action'] : ''
      const phase = typeof data['phase'] === 'string' ? data['phase'] : ''
      if (action !== 'clear' && phase !== 'complete') return 'promote-goal'
    }
    return 'sync'
  }
  if (type === 'command/run' && isPlainRecord(data)) {
    const trimmed = (typeof data['args'] === 'string' ? data['args'] : '').trim().toLowerCase()
    if (data['name'] === 'plan' && trimmed !== 'off') return 'promote-plan'
    if (data['name'] === 'goal' && trimmed.length > 0 && trimmed !== 'clear' && trimmed !== 'pause') {
      return 'promote-goal'
    }
  }
  return 'none'
}

/**
 * Extract plain text blocks from a message `content` array.
 * @param content - Raw message content block list.
 * @returns Newline-joined plain text extracted from text blocks.
 */
export function extractPlainUserText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isPlainRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
      parts.push(block['text'])
    }
  }
  return parts.join('\n')
}

/**
 * Compute a stable deduplication key for a user message prewarm pass.
 * @param id - Optional unique message identifier.
 * @param text - Extracted plain user message text.
 * @returns Stable deduplication key for the current turn message.
 */
export function prewarmMessageKey(id: unknown, text: string): string {
  return typeof id === 'string' && id.length > 0 ? id : `text:${text}`
}

interface SearchDisplayMatch {
  readonly name: string
  readonly category: string
  readonly parametersSummary: string
  readonly description: string
}

/**
 * Format the JSON result string returned by `avenlo_tools_search`.
 * @param input - Search hits, activation summary, catalog metadata, and optional circuit-breaker payload.
 * @returns Serialized JSON response string for the model.
 */
export function buildSearchToolResultJson(input: {
  readonly query: string
  readonly hits: readonly DeferredToolSearchHit[]
  readonly newlyActivated: readonly string[]
  readonly alreadyActive: readonly string[]
  readonly catalog: readonly IndexedDeferredTool[]
  readonly lookupParams: (toolName: string) => unknown
  readonly selectFeedback?: Record<string, unknown> | undefined
  readonly mcpHints?: { readonly mcpSearchTools: readonly string[]; readonly matchedDeferredMcpTools: readonly string[] } | undefined
  readonly ptcMode: boolean
  readonly circuitBreaker?: {
    readonly consecutiveMisses: number
    readonly availableCategories: readonly string[]
    readonly topCategory?: string
    readonly autoExpanded: readonly IndexedDeferredTool[]
    readonly message: string
  } | undefined
}): string {
  const mcpRedirect = input.mcpHints !== undefined && input.mcpHints.mcpSearchTools.length > 0
    ? {
      mcpSearchTools: input.mcpHints.mcpSearchTools,
      ...(input.mcpHints.matchedDeferredMcpTools.length > 0 ? { mcpDeferredStubs: input.mcpHints.matchedDeferredMcpTools } : {}),
      hint: input.ptcMode
        ? `MCP 工具由各自服务器的 search_tools 管理（可用：${input.mcpHints.mcpSearchTools.join(', ')}），请在 ${RUN_CODE_NAME} 中调用 await tools.<server_search_tool>(...) 检索并激活；avenlo_tools_search 不会直接激活 deferLoading MCP 存根。`
        : `MCP 工具由各自服务器的 search_tools 管理（可用：${input.mcpHints.mcpSearchTools.join(', ')}），请调用对应 mcp__<server>__search_tools 检索并激活；avenlo_tools_search 不会直接激活 deferLoading MCP 存根。`,
    }
    : undefined
  const combinedNewlyActivated = input.circuitBreaker === undefined
    ? input.newlyActivated
    : [...input.newlyActivated, ...input.circuitBreaker.autoExpanded.map(item => item.name)]
  const displayMatches: readonly SearchDisplayMatch[] =
    input.hits.length > 0 ? input.hits : (input.circuitBreaker?.autoExpanded ?? [])
  const emptyHints = input.hits.length === 0
    ? (mcpRedirect ?? {
      availableCategories: [...new Set(input.catalog.map(item => item.category))].sort(),
      hint: input.circuitBreaker !== undefined
        ? input.circuitBreaker.message
        : '未匹配到工具，请尝试更短的关键词、指定 category，或用 "select:工具名1,工具名2" 精确激活。',
      ...(input.circuitBreaker === undefined ? {} : {
        categoryRecovery: {
          consecutiveMisses: input.circuitBreaker.consecutiveMisses,
          ...(input.circuitBreaker.topCategory === undefined ? {} : { topCategory: input.circuitBreaker.topCategory }),
          autoExpanded: input.circuitBreaker.autoExpanded.map(item => item.name),
          availableCategories: input.circuitBreaker.availableCategories,
          message: input.circuitBreaker.message,
        },
      }),
    })
    : {}
  return JSON.stringify({
    query: input.query,
    newlyActivated: combinedNewlyActivated,
    alreadyActive: input.alreadyActive,
    matches: displayMatches.map((hit) => {
      const params = input.lookupParams(hit.name)
      return {
        name: hit.name,
        category: hit.category,
        parameters: hit.parametersSummary,
        ...(params === undefined ? {} : { parametersDetail: formatActivatedParameterSummary(params) }),
        description: hit.description.slice(0, 260),
        activated: true,
      }
    }),
    ...input.selectFeedback,
    ...emptyHints,
  })
}

/** Normalized provider/model dynamic tool-update capability mode. */
export type ToolUpdateMode = 'none' | 'addition-only' | 'in-history'

/** Normalized provider/model dynamic system-prompt update capability mode. */
export type SystemPromptUpdateMode = 'none' | 'in-history'

/** Resolved dynamic tool and system-prompt update capabilities for an LLM route. */
export interface ResolvedModelUpdateCapabilities {
  readonly toolUpdate: ToolUpdateMode
  readonly systemPromptUpdate: SystemPromptUpdateMode
}

/** Maximum deduplicated user-message keys retained per root agent across batched turns. */
export const MAX_PREWARMED_MESSAGE_KEYS = 64

/** Queued plain-language prewarm candidate awaiting route capability resolution. */
export interface PendingPrewarmMessage {
  readonly msgKey: string
  readonly text: string
  readonly batchKey?: string | undefined
}

/**
 * Record `msgKey` in a bounded LRU `Set` (`maxEntries`), returning `true` only on first sight.
 * @param seen - Per-agent LRU set of already-processed user message keys.
 * @param msgKey - Stable message deduplication key.
 * @param maxEntries - Maximum retained entries before evicting least-recently-used key.
 * @returns `true` if `msgKey` was newly added, or `false` if already processed.
 */
export function recordBoundedPrewarmKey(
  seen: Set<string>,
  msgKey: string,
  maxEntries = MAX_PREWARMED_MESSAGE_KEYS,
): boolean {
  if (seen.has(msgKey)) {
    seen.delete(msgKey)
    seen.add(msgKey)
    return false
  }
  while (seen.size >= maxEntries) {
    const oldest = seen.values().next().value
    if (oldest === undefined) break
    seen.delete(oldest)
  }
  seen.add(msgKey)
  return true
}

/** Resolved `(provider, model)` routing identity for a root agent. */
export interface AgentRouteKey {
  readonly provider: string
  readonly model: string
}

/** Structured outcome computed when the lazy-loading failure circuit breaker trips. */
export interface DiscoveryCircuitBreakerPlan {
  readonly consecutiveMisses: number
  readonly availableCategories: readonly string[]
  readonly topCategory?: string
  readonly candidatesToExpand: readonly string[]
}

const DEFAULT_MAX_CIRCUIT_BREAKER_EXPAND = 4

const CATEGORY_RECOVERY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  memory: ['memory', 'remember', 'recall', 'forget', 'fact', 'preference', '记忆', '记住', '偏好', '纠错', '遗忘'],
  knowledge: ['knowledge', 'kb', 'rag', 'doc', 'docs', 'document', 'outline', 'manual', '知识库', '文档', '手册', '目录'],
  graph: ['graph', 'diagram', 'flowchart', 'mindmap', 'canvas', 'topology', 'node', 'edge', '画图', '图谱', '流程图', '架构图', '思维导图'],
  explain: ['explain', 'widget', 'demo', 'visual', 'visualize', 'simulation', 'ptc', '图解', '演示', '可视化', '实验台'],
  observation: ['observe', 'observation', 'screen', 'screenshot', 'window', 'windows', 'desktop', 'gui', 'click', 'macro', 'skill', 'excel', 'word', '截屏', '截图', '屏幕', '窗口', '桌面', '点击', '宏'],
  companion: ['companion', 'mood', 'vitals', 'posture', 'persona', 'diary', '搭子', '心情', '人设', '作息', '日记'],
  pet: ['pet', 'avatar', 'animation', 'dance', '桌宠', '宠物', '动作'],
  schedule: ['schedule', 'reminder', 'cron', 'timer', 'alarm', 'calendar', '定时', '提醒', '日程', '闹钟'],
  goal: ['goal', 'objective', 'milestone', '目标', '长期目标'],
  workflow: ['workflow', 'pipeline', 'orchestrate', '工作流', '编排', '流水线'],
  delegation: ['subagent', 'delegate', 'delegation', 'fork', 'worker', 'spawn', '子代理', '委托', '分身'],
  web: ['web', 'browser', 'http', 'url', 'fetch', 'internet', 'webpage', 'cdp', '联网', '网页', '浏览器'],
  jobs: ['job', 'jobs', 'background', 'stdout', '后台任务', '日志'],
  skill: ['skill', 'skills', 'playbook', '技能', '能力包'],
  deliverables: ['present', 'deliverable', 'artifact', '交付', '交付物', '成果'],
}

/**
 * Normalize raw `resolveModelInfo` metadata into a strict {@link ToolUpdateMode}.
 * @param info - Raw model metadata returned by `ctx.llm.resolveModelInfo`.
 * @returns `'in-history'`, `'addition-only'`, or `'none'`.
 */
export function resolveModelToolUpdateMode(info: unknown): ToolUpdateMode {
  if (!isPlainRecord(info)) return 'none'
  const raw = info['toolUpdate']
  if (raw === 'in-history') return 'in-history'
  if (raw === 'addition-only') return 'addition-only'
  return 'none'
}

/**
 * Normalize raw `resolveModelInfo` metadata into `{ toolUpdate, systemPromptUpdate }` capabilities.
 * @param info - Raw model metadata returned by `ctx.llm.resolveModelInfo`.
 * @returns Normalized dynamic tool and system-prompt update capability modes.
 */
export function resolveModelUpdateCapabilities(info: unknown): ResolvedModelUpdateCapabilities {
  if (!isPlainRecord(info)) return { toolUpdate: 'none', systemPromptUpdate: 'none' }
  return {
    toolUpdate: resolveModelToolUpdateMode(info),
    systemPromptUpdate: info['systemPromptUpdate'] === 'in-history' ? 'in-history' : 'none',
  }
}

interface LlmModelInfoLookup {
  resolveModelInfo?(provider: string, model: string): Promise<unknown>
}

/**
 * Generation-guarded per-service cache resolving `(provider, model)` tool and system-prompt update modes.
 */
export class ModelUpdateCapabilityCache {
  private readonly cache = new Map<string, ResolvedModelUpdateCapabilities>()
  private readonly pending = new Map<string, Promise<void>>()
  private readonly pendingSelectedRoutes = new WeakMap<Session, AgentRouteKey>()
  private adapterGeneration = 0

  /** Monotonic generation incremented on every `llm/adapters-updated` event. */
  get generation(): number {
    return this.adapterGeneration
  }

  /** Invalidate cached model capabilities and discard any in-flight probes from older adapter registrations. */
  onAdaptersUpdated(): void {
    this.adapterGeneration += 1
    this.cache.clear()
    this.pending.clear()
  }

  /** Track a mid-session `model/selection` route transition before its next `request/header`. */
  recordPendingSelection(session: Session, selected: AgentRouteKey): void {
    this.pendingSelectedRoutes.set(session, selected)
  }

  /** Clear tracked `model/selection` state once `request/header` commits the matching route. */
  clearConfirmedSelection(session: Session, provider: string, model: string): void {
    const pending = this.pendingSelectedRoutes.get(session)
    if (pending !== undefined && pending.provider === provider && pending.model === model) {
      this.pendingSelectedRoutes.delete(session)
    }
  }

  /** Release session-scoped pending route metadata on agent cleanup. */
  cleanupSession(session: Session): void {
    this.pendingSelectedRoutes.delete(session)
  }

  /** Resolve the active or pending `(provider, model)` route key for `agent`. */
  resolveRoute(ctx: Context, agent: Agent): AgentRouteKey | undefined {
    return resolveAgentRouteKey(
      agent,
      this.pendingSelectedRoutes.get(agent.session),
      readSessionProjectionState(ctx, agent.session, 'modelSelection'),
    )
  }

  private lookupResolver(ctx: Context): LlmModelInfoLookup | undefined {
    const llm = (ctx as OptionalServiceLookup).get('llm')
    if (!isPlainRecord(llm)) return undefined
    const lookup: LlmModelInfoLookup = llm
    return typeof lookup.resolveModelInfo === 'function' ? lookup : undefined
  }

  /** Return `true` when `agent`'s current route capabilities are already cached or no async `llm` probe exists. */
  isWarmForAgent(ctx: Context, agent: Agent): boolean {
    const route = this.resolveRoute(ctx, agent)
    if (route === undefined) return true
    if (this.cache.has(`${route.provider}\0${route.model}`)) return true
    return this.lookupResolver(ctx) === undefined
  }

  /** Read cached capabilities for `agent`'s current route, defaulting to `{ toolUpdate: 'none', systemPromptUpdate: 'none' }`. */
  getCapabilities(ctx: Context, agent: Agent): ResolvedModelUpdateCapabilities {
    const route = this.resolveRoute(ctx, agent)
    if (route === undefined) return { toolUpdate: 'none', systemPromptUpdate: 'none' }
    return this.cache.get(`${route.provider}\0${route.model}`) ?? { toolUpdate: 'none', systemPromptUpdate: 'none' }
  }

  /** Probe and cache `resolveModelInfo` for `agent`'s active route, discarding stale-generation writes. */
  async prefetch(ctx: Context, agent: Agent, isDisposed: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (isDisposed()) return
      const route = this.resolveRoute(ctx, agent)
      if (route === undefined) return
      const key = `${route.provider}\0${route.model}`
      if (this.cache.has(key)) return
      const inflight = this.pending.get(key)
      if (inflight !== undefined) {
        const waitGeneration = this.adapterGeneration
        await inflight
        if (this.cache.has(key) || isDisposed()) return
        const latestRoute = this.resolveRoute(ctx, agent)
        const latestKey = latestRoute === undefined ? undefined : `${latestRoute.provider}\0${latestRoute.model}`
        if (this.adapterGeneration === waitGeneration && latestKey === key) return
        continue
      }
      const resolver = this.lookupResolver(ctx)
      if (resolver === undefined) return
      const capturedGeneration = this.adapterGeneration
      const task = (async () => {
        try {
          const info = await resolver.resolveModelInfo?.(route.provider, route.model)
          if (isDisposed() || this.adapterGeneration !== capturedGeneration) return
          this.cache.set(key, resolveModelUpdateCapabilities(info))
        } catch (error: unknown) {
          const logger = Reflect.get(ctx, 'logger') as { debug?: (msg: string, ...args: unknown[]) => void } | undefined
          logger?.debug?.('explain: model toolUpdate probe failed (%s)', error instanceof Error ? error.name : typeof error)
        }
      })()
      this.pending.set(key, task)
      try {
        await task
      } finally {
        if (this.pending.get(key) === task) {
          this.pending.delete(key)
        }
      }
      if (this.cache.has(key) || isDisposed()) return
      const latestRoute = this.resolveRoute(ctx, agent)
      const latestKey = latestRoute === undefined ? undefined : `${latestRoute.provider}\0${latestRoute.model}`
      if (this.adapterGeneration === capturedGeneration && latestKey === key) return
    }
  }
}

/** Return `true` when `name` is currently pinned by an active `/plan`, `/goal`, or Skydive mode on `agent`. */
export function isToolModePinnedForAgent(ctx: Context, agent: Agent, name: string): boolean {
  return (PLAN_MODE_REQUIRED_TOOLS.includes(name) && isPlanModeActiveForAgent(ctx, agent))
    || (GOAL_MODE_REQUIRED_TOOLS.includes(name) && isGoalModeActiveForAgent(ctx, agent))
    || (SKYDIVE_MODE_REQUIRED_TOOLS.includes(name) && isSkydiveTurnActiveOnContext(ctx, agent.session.id))
}

function partitionRestrictableTools(agent: Agent, names: readonly string[]): {
  readonly restrictable: string[]
  readonly nonRestrictable: string[]
} {
  try {
    agent.ctx.tools.restrict({ deny: names })()
    return { restrictable: [...names], nonRestrictable: [] }
  } catch {
    if (names.length === 1) return { restrictable: [], nonRestrictable: [...names] }
    const mid = Math.floor(names.length / 2)
    const left = partitionRestrictableTools(agent, names.slice(0, mid))
    const right = partitionRestrictableTools(agent, names.slice(mid))
    return {
      restrictable: [...left.restrictable, ...right.restrictable],
      nonRestrictable: [...left.nonRestrictable, ...right.nonRestrictable],
    }
  }
}

/** Apply `agent.ctx.tools.restrict({ deny })`, partitioning out own-layer tools that reject restriction. */
export function applyAgentDenyRestriction(
  agent: Agent,
  names: readonly string[],
): { readonly disposer?: () => void; readonly denied: readonly string[]; readonly nonRestrictable: readonly string[] } {
  try {
    return { disposer: agent.ctx.tools.restrict({ deny: names }), denied: names, nonRestrictable: [] }
  } catch {
    const partitioned = partitionRestrictableTools(agent, names)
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

/**
 * Parse a valid non-empty `(provider, model)` pair from an untrusted record (e.g. `model/selection`).
 * @param candidate - Unknown payload to inspect.
 * @returns Parsed route key, or `undefined` when invalid or incomplete.
 */
export function parseAgentRouteKey(candidate: unknown): AgentRouteKey | undefined {
  if (!isPlainRecord(candidate)) return undefined
  const provider = candidate['provider']
  const model = candidate['model']
  if (typeof provider !== 'string' || provider.length === 0 || typeof model !== 'string' || model.length === 0) {
    return undefined
  }
  return { provider, model }
}

/**
 * Resolve the active or pending `(provider, model)` route for `agent`, prioritizing mid-session
 * `model/selection` transitions before falling back to the latest logged `request/header` or `agent.options`.
 * @param agent - Target root agent.
 * @param pendingSelectedRoute - Optional in-memory pending route tracked from `model/selection` events.
 * @param modelSelectionProjection - Optional raw `sessionProjections.stateOf(session, 'modelSelection')` snapshot.
 * @returns Active or pending route key, or `undefined` when unavailable.
 */
export function resolveAgentRouteKey(
  agent: Agent,
  pendingSelectedRoute: AgentRouteKey | undefined,
  modelSelectionProjection: unknown,
): AgentRouteKey | undefined {
  if (isPlainRecord(modelSelectionProjection)) {
    const pending = parseAgentRouteKey(modelSelectionProjection['pending'])
    if (pending !== undefined) return pending
  }
  if (pendingSelectedRoute !== undefined) return pendingSelectedRoute

  const sessionRecord: unknown = agent.session
  const headerConfig = isPlainRecord(sessionRecord) && typeof sessionRecord['requestHeader'] === 'function'
    ? agent.session.requestHeader()?.config
    : undefined
  const fromHeader = parseAgentRouteKey(headerConfig)
  if (fromHeader !== undefined) return fromHeader

  if (isPlainRecord(modelSelectionProjection)) {
    const lastUsed = parseAgentRouteKey(modelSelectionProjection['lastUsed'])
    if (lastUsed !== undefined) return lastUsed
  }
  return parseAgentRouteKey(agent.options)
}

function stripSelectPrefix(rawInput: string): string {
  const trimmed = rawInput.trim()
  return /^select:/iu.test(trimmed) ? trimmed.slice('select:'.length).trim() : trimmed
}

/**
 * Infer a single clear top-scoring deferred-tool category from a missed tool name or empty search query.
 * Returns `undefined` when the input carries no clear signal or multiple categories tie closely.
 * @param catalog - Agent's deferred tool catalog (non-MCP entries).
 * @param rawInput - Missed `UNKNOWN_TOOL` name or empty `avenlo_tools_search` query.
 * @param explicitCategory - Optional explicit category argument supplied to `avenlo_tools_search`.
 * @returns Clear top-scoring category with at least one unactivated deferred tool, or `undefined`.
 */
export function inferTopDeferredCategory(
  catalog: readonly IndexedDeferredTool[],
  rawInput: string,
  explicitCategory?: string,
): string | undefined {
  const unactivatedCategories = new Set<string>()
  for (const item of catalog) {
    if (!item.activated) unactivatedCategories.add(item.category)
  }
  if (unactivatedCategories.size === 0) return undefined

  const trimmedExplicit = explicitCategory?.trim().toLowerCase()
  if (trimmedExplicit !== undefined && trimmedExplicit.length > 0 && unactivatedCategories.has(trimmedExplicit)) {
    return trimmedExplicit
  }

  const stripped = stripSelectPrefix(rawInput)
  if (stripped.length === 0) return undefined

  const scores = new Map<string, number>()
  const addScore = (category: string, points: number): void => {
    if (!unactivatedCategories.has(category) || points <= 0) return
    scores.set(category, (scores.get(category) ?? 0) + points)
  }

  const parts = stripped.split(/[\s,，;；]+/u).map(p => p.trim()).filter(p => p.length > 0)
  for (const part of parts) {
    const inferred = inferCategoryFromToolName(part.toLowerCase())
    if (inferred !== 'general') addScore(inferred, 10)
  }

  const tokens = [...new Set(tokenizeToolSearchText(stripped))].filter(tok => tok !== 'avenlo')
  for (const category of unactivatedCategories) {
    const lowerCat = category.toLowerCase()
    const aliases = CATEGORY_RECOVERY_ALIASES[lowerCat] ?? []
    for (const token of tokens) {
      if (token === lowerCat) {
        addScore(category, 6)
      } else if (aliases.includes(token)) {
        addScore(category, 4)
      } else if (
        token.length >= 4
        && lowerCat.length >= 4
        && boundedDamerauLevenshtein(token, lowerCat, 1) === 1
      ) {
        addScore(category, 4)
      }
    }
  }

  for (const nearMiss of findNearMissDeferredToolsInCatalog(catalog, stripped)) {
    addScore(nearMiss.category, 5)
  }
  for (const hit of searchDeferredTools(catalog, stripped, { limit: 6 })) {
    addScore(hit.category, hit.score)
  }

  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const top = ranked[0]
  const second = ranked[1]
  if (top === undefined || top[1] < 3) return undefined
  if (second !== undefined && top[1] < second[1] * 1.25 && top[1] - second[1] < 3) {
    return undefined
  }
  return top[0]
}

/**
 * Plan a KV-cache-safe circuit-breaker recovery response after `>= 2` consecutive discovery misses.
 * Only selects deferred tools for monotonic expansion when `canAutoExpand` is `true` and a clear
 * top-scoring category exists.
 * @param input - Catalog, missed query/name, streak count, and dynamic expansion eligibility.
 * @returns Structured recovery plan including bounded `candidatesToExpand` (`<= 4`).
 */
export function planDiscoveryCircuitBreakerRecovery(input: {
  readonly catalog: readonly IndexedDeferredTool[]
  readonly rawInput: string
  readonly explicitCategory?: string | undefined
  readonly consecutiveMisses: number
  readonly canAutoExpand: boolean
  readonly maxAutoExpand?: number
}): DiscoveryCircuitBreakerPlan {
  const availableCategories = [...new Set(input.catalog.map(item => item.category))].sort()
  const topCategory = inferTopDeferredCategory(input.catalog, input.rawInput, input.explicitCategory)
  const cap = Math.max(1, Math.min(4, input.maxAutoExpand ?? DEFAULT_MAX_CIRCUIT_BREAKER_EXPAND))

  const candidatesToExpand: string[] = []
  if (input.canAutoExpand && topCategory !== undefined) {
    const stripped = stripSelectPrefix(input.rawInput)
    const unactivatedInCat = input.catalog.filter(item => !item.activated && item.category === topCategory)
    const unactivatedSet = new Set(unactivatedInCat.map(item => item.name))
    const picked = new Set<string>()
    if (stripped.length > 0) {
      for (const hit of searchDeferredTools(unactivatedInCat, stripped, { category: topCategory, limit: cap })) {
        if (unactivatedSet.has(hit.name) && !picked.has(hit.name)) {
          picked.add(hit.name)
          candidatesToExpand.push(hit.name)
        }
      }
    }
    for (const item of unactivatedInCat) {
      if (candidatesToExpand.length >= cap) break
      if (!picked.has(item.name)) {
        picked.add(item.name)
        candidatesToExpand.push(item.name)
      }
    }
  }

  return {
    consecutiveMisses: input.consecutiveMisses,
    availableCategories,
    ...(topCategory === undefined ? {} : { topCategory }),
    candidatesToExpand,
  }
}

/**
 * Format an explicit model-facing category-recovery block emitted when the lazy-loading circuit breaker trips.
 * @param input - Streak count, categories, optional top category, auto-expanded entries, and PTC flag.
 * @returns Bounded recovery block text guiding the model to an exact tool call or category search.
 */
export function formatDiscoveryCircuitBreakerMessage(input: {
  readonly consecutiveMisses: number
  readonly availableCategories: readonly string[]
  readonly topCategory?: string | undefined
  readonly autoExpanded: readonly IndexedDeferredTool[]
  readonly catalog: readonly IndexedDeferredTool[]
  readonly ptcMode: boolean
}): string {
  const lines: string[] = [
    `Tool discovery recovery (circuit breaker — ${String(input.consecutiveMisses)} consecutive misses):`,
  ]
  if (input.availableCategories.length > 0) {
    lines.push(`Available deferred categories: ${input.availableCategories.join(', ')}.`)
  }
  if (input.autoExpanded.length > 0) {
    lines.push(
      `Auto-expanded ${String(input.autoExpanded.length)} deferred tool(s) from category "${input.topCategory ?? 'matched'}" for immediate use:`,
    )
    for (const tool of input.autoExpanded) {
      const desc = tool.description.trim().slice(0, 100)
      lines.push(`- \`${tool.name}\`${desc.length > 0 ? `: ${desc}` : ''} ${tool.parametersSummary}`)
    }
    lines.push('Invoke one of the activated tools above directly on your next step instead of guessing tool names.')
    return lines.join('\n')
  }

  if (input.topCategory !== undefined) {
    const categoryTools = input.catalog
      .filter(item => item.category === input.topCategory)
      .slice(0, 6)
      .map(item => item.name)
    const first = categoryTools[0]
    if (first !== undefined) {
      lines.push(`Tools in category "${input.topCategory}": ${categoryTools.join(', ')}.`)
      lines.push(
        input.ptcMode
          ? `Use \`${RUN_CODE_NAME}\` and call \`await tools.${AVENLO_TOOLS_SEARCH_NAME}({ query: "select:${first}", category: "${input.topCategory}" })\` to activate the exact tool.`
          : `Call \`${AVENLO_TOOLS_SEARCH_NAME}({ query: "select:${first}", category: "${input.topCategory}" })\` to inspect schemas and activate the exact tool.`,
      )
      return lines.join('\n')
    }
  }

  lines.push(
    input.ptcMode
      ? `Stop guessing tool names: inside \`${RUN_CODE_NAME}\`, call \`await tools.${AVENLO_TOOLS_SEARCH_NAME}({ query: "<short keyword>", category: "<category>" })\` using one of the categories above.`
      : `Stop guessing tool names: call \`${AVENLO_TOOLS_SEARCH_NAME}({ query: "<short keyword>", category: "<category>" })\` using one of the categories above.`,
  )
  return lines.join('\n')
}
