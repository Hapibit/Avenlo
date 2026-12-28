/**
 * KV-Cache-safe main-session adaptive reasoning-effort routing (`@deepseek-ai/dsh-avenlo-companion/adaptive-routing`).
 *
 * Attaches single-step `PreStepEffortDecision.ephemeralEffort` overrides via
 * `ctx.on('agent/pre-step', ..., { prepend: true, global: true })` (zero dependency on deprecated `agent/request`)
 * so intra-model `reasoningEffort` scales bidirectionally per step without cross-model KV-cache breaks,
 * without header poisoning across turns/resumes, without overriding explicit user `model/selection` locks,
 * and while preserving voice/inner ephemeral effort priority.
 *
 * @module @deepseek-ai/dsh-avenlo-companion/adaptive-routing
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  Agent,
  PreStepDecision,
  PreStepEffortDecision,
  SourcedModelSelection,
} from '@deepseek-ai/dsh-agent'
import {
  LlmError,
  ReasoningEffortId,
  type LlmResolvedModelInfo,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import {
  DEFAULT_HEAVY_EFFORT_ORDER,
  DEFAULT_LIGHT_EFFORT_ORDER,
  DEFAULT_MEDIUM_EFFORT_ORDER,
  INTERNAL_INJECTED_MESSAGE_SOURCES,
  OFF_EFFORT_IDS,
  classifyStepComplexity,
  isGuiAutomationToolName,
  resolveEffortForTier,
  type StepComplexityClassification,
  type StepComplexityInput,
  type StepComplexityTier,
} from './adaptive-routing-heuristics.ts'
import { getOptionalService, isAgentInReadOnlyPlanMode, isLiveRootAgent, isRecord, lruSet, pickDefined } from './shared.ts'

export {
  classifyStepComplexity,
  isGuiAutomationToolName,
  resolveEffortForTier,
  type StepComplexityClassification,
  type StepComplexityInput,
  type StepComplexityTier,
}

/** Cordis plugin name for main-session adaptive reasoning-effort routing. */
export const name = 'avenlo-adaptive-routing'

/** Required host services injected before registering the adaptive routing hooks. */
export const inject = ['agents', 'llm']

/** Host-only session-projection key folded over `0 .. session.seq - 1` (including resumed seeds). */
const ADAPTIVE_ROUTING_PROJECTION_KEY = 'avenloAdaptiveRouting'

const MAX_TRACKED_SESSIONS = 256

/** Configuration for the adaptive reasoning-effort routing plugin. */
export interface Config {
  /** Enable adaptive reasoning-effort routing (default `true`). */
  enabled?: boolean
  /** Restrict routing to live root agents only (default `false` so read-only subagents downgrade cleanly). */
  rootAgentsOnly?: boolean
  /** Preserve explicit user `model/selection` effort locks untouched (default `true`). */
  preserveExplicitEffort?: boolean
  /** Elevate hard/failing/architecture steps to `'xhigh'`/`'max'` when supported by the model (default `true`). */
  enableCapabilityElevation?: boolean
  /** Ordered effort preference list for `'light'` steps. */
  lightEffortOrder?: string[]
  /** Ordered effort preference list for `'medium'` steps. */
  mediumEffortOrder?: string[]
  /** Ordered effort preference list for `'heavy'` steps. */
  heavyEffortOrder?: string[]
}

/** Resolved configuration with all defaults applied. */
export interface ResolvedAdaptiveRoutingConfig {
  readonly enabled: boolean
  readonly rootAgentsOnly: boolean
  readonly preserveExplicitEffort: boolean
  readonly enableCapabilityElevation: boolean
  readonly lightEffortOrder: string[]
  readonly mediumEffortOrder: string[]
  readonly heavyEffortOrder: string[]
}

/** Schemastery schema validating adaptive reasoning-effort routing configuration. */
export const Config: z<Config, ResolvedAdaptiveRoutingConfig> = z.object({
  enabled: z.boolean().default(true),
  rootAgentsOnly: z.boolean().default(false),
  preserveExplicitEffort: z.boolean().default(true),
  enableCapabilityElevation: z.boolean().default(true),
  lightEffortOrder: z.array(z.string().min(1)).default([...DEFAULT_LIGHT_EFFORT_ORDER]),
  mediumEffortOrder: z.array(z.string().min(1)).default([...DEFAULT_MEDIUM_EFFORT_ORDER]),
  heavyEffortOrder: z.array(z.string().min(1)).default([...DEFAULT_HEAVY_EFFORT_ORDER]),
})

interface RouteKey {
  readonly provider: string
  readonly model: string
}

const routeKeySchema = zod.object({
  provider: zod.string(),
  model: zod.string(),
})

const adaptiveRoutingProjectionSchema = zod.object({
  route: routeKeySchema.nullable(),
  explicitUserEffort: zod.string().nullable(),
  explicitRoute: routeKeySchema.nullable(),
  lastHeaderRoute: routeKeySchema.nullable(),
  lastHeaderEffort: zod.string().nullable(),
  lastUserText: zod.string(),
  activeTurn: zod.number().int().nonnegative(),
  turnToolNames: zod.array(zod.string()),
  turnErrorCount: zod.number().int().nonnegative(),
  currentStepToolNames: zod.array(zod.string()),
  currentStepHadError: zod.boolean(),
  lastStepToolNames: zod.array(zod.string()),
  lastStepHadError: zod.boolean(),
  writeTargets: zod.array(zod.string()),
  healthyGuiStepCount: zod.number().int().nonnegative().default(0),
  consecutiveGuiErrors: zod.number().int().nonnegative().default(0),
  lastDefaultEffort: zod.string().nullable().default(null),
})

type AdaptiveRoutingProjectionState = zod.infer<typeof adaptiveRoutingProjectionSchema>

function initProjectionState(): AdaptiveRoutingProjectionState {
  return {
    route: null, explicitUserEffort: null, explicitRoute: null, lastDefaultEffort: null,
    lastHeaderRoute: null, lastHeaderEffort: null, lastUserText: '', activeTurn: 0,
    turnToolNames: [], turnErrorCount: 0, currentStepToolNames: [], currentStepHadError: false,
    lastStepToolNames: [], lastStepHadError: false, writeTargets: [], healthyGuiStepCount: 0, consecutiveGuiErrors: 0,
  }
}

function extractTextFromUserMessage(message: UserMessage): string {
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text' && block.text.length > 0) parts.push(block.text)
  }
  return parts.join('\n')
}

function extractWritePath(toolName: string, rawArgs: string): string | undefined {
  if (toolName !== 'edit' && toolName !== 'write') return undefined
  try {
    const parsed: unknown = JSON.parse(rawArgs)
    if (!isRecord(parsed)) return undefined
    const candidate = parsed['path'] ?? parsed['file_path'] ?? parsed['filePath'] ?? parsed['targetFile']
    return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : undefined
  } catch {
    return undefined
  }
}

function readEffortSource(selection: unknown): string | undefined {
  if (!isRecord(selection)) return undefined
  const raw = selection['effortSource']
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined
}

function isExplicitEffortSource(source: string | undefined): boolean {
  return source === 'user' || source === 'explicit'
}

function isNonExplicitEffortSource(source: string | undefined): boolean {
  return source === 'default' || source === 'auto'
}

function hasPreStepEphemeralEffort(decision: PreStepDecision): boolean {
  return 'ephemeralEffort' in decision && decision.ephemeralEffort !== undefined
}

function parseModelSelectionEvent(event: SessionEvent): {
  readonly route: RouteKey
  readonly reasoningEffort: string | null
  readonly defaultEffort: string | null
} | undefined {
  if ((event.type as string) !== 'model/selection') return undefined
  const payload: unknown = (event as { readonly data?: unknown }).data
  if (!isRecord(payload)) return undefined
  const provider = payload['provider']
  const model = payload['model']
  if (typeof provider !== 'string' || typeof model !== 'string') return undefined
  const effort = payload['reasoningEffort']
  const effortStr = typeof effort === 'string' && effort.length > 0 ? effort : null
  const isNonExplicitEffort = isNonExplicitEffortSource(readEffortSource(payload))
  return {
    route: { provider, model },
    reasoningEffort: isNonExplicitEffort ? null : effortStr,
    defaultEffort: isNonExplicitEffort ? effortStr : null,
  }
}

function applyProjectionEvent(
  state: AdaptiveRoutingProjectionState,
  event: SessionEvent,
): AdaptiveRoutingProjectionState {
  const modelSelection = parseModelSelectionEvent(event)
  if (modelSelection !== undefined) {
    return {
      ...state,
      route: modelSelection.route,
      explicitUserEffort: modelSelection.reasoningEffort,
      explicitRoute: modelSelection.reasoningEffort === null ? null : modelSelection.route,
      lastDefaultEffort: modelSelection.defaultEffort,
    }
  }

  switch (event.type) {
    case 'request/header': {
      const cfg = event.data.header.config
      return {
        ...state,
        lastHeaderRoute: { provider: cfg.provider, model: cfg.model },
        lastHeaderEffort: cfg.reasoningEffort ?? null,
      }
    }
    case 'turn/start':
      return {
        ...state,
        activeTurn: event.data.turn,
        lastUserText: '',
        turnToolNames: [],
        turnErrorCount: 0,
        currentStepToolNames: [],
        currentStepHadError: false,
        lastStepToolNames: [],
        lastStepHadError: false,
        writeTargets: [],
        healthyGuiStepCount: 0,
        consecutiveGuiErrors: 0,
      }
    case 'user/message': {
      const kind = event.data.source.kind
      const text = extractTextFromUserMessage(event.data).trim()
      if (text.length === 0 || text === state.lastUserText) return state
      if (kind === 'user') return { ...state, lastUserText: text }
      if (!INTERNAL_INJECTED_MESSAGE_SOURCES.has(kind) && state.lastUserText.length === 0) {
        return { ...state, lastUserText: text }
      }
      return state
    }
    case 'tool/call': {
      const target = extractWritePath(event.data.name, event.data.arguments)
      const nextTargets = target !== undefined && !state.writeTargets.includes(target)
        ? [...state.writeTargets, target]
        : state.writeTargets
      return {
        ...state,
        turnToolNames: [...state.turnToolNames, event.data.name],
        currentStepToolNames: [...state.currentStepToolNames, event.data.name],
        writeTargets: nextTargets,
      }
    }
    case 'tool/result':
      if (!event.data.message.isError) return state
      return {
        ...state,
        turnErrorCount: state.turnErrorCount + 1,
        currentStepHadError: true,
      }
    case 'step/end': {
      const stepHadOnlyGuiTools = state.currentStepToolNames.length > 0
        && state.currentStepToolNames.every(isGuiAutomationToolName)
      const stepHadAnyGuiTool = state.currentStepToolNames.some(isGuiAutomationToolName)
      const healthyGuiStepCount = stepHadOnlyGuiTools && !state.currentStepHadError
        ? state.healthyGuiStepCount + 1
        : state.healthyGuiStepCount
      const consecutiveGuiErrors = !state.currentStepHadError
        ? 0
        : stepHadAnyGuiTool
          ? state.consecutiveGuiErrors + 1
          : state.consecutiveGuiErrors
      return {
        ...state,
        lastStepToolNames: state.currentStepToolNames,
        lastStepHadError: state.currentStepHadError,
        currentStepToolNames: [],
        currentStepHadError: false,
        healthyGuiStepCount,
        consecutiveGuiErrors,
      }
    }
    default:
      return state
  }
}

interface ModelSelectionSnapshot {
  readonly lastUsed: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
    readonly effortSource?: string
  } | null
  readonly pending: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
    readonly effortSource?: string
  } | null
}

interface SessionProjectionsService {
  register?(definition: {
    readonly key: string
    readonly stateVersion: number
    readonly stateSchema: zod.ZodType<AdaptiveRoutingProjectionState>
    readonly init: () => AdaptiveRoutingProjectionState
    readonly apply: (state: AdaptiveRoutingProjectionState, event: SessionEvent) => AdaptiveRoutingProjectionState
  }): () => void
  stateOf?(session: Session, key: string): unknown
}

interface DynamicInjector {
  inject(deps: readonly string[], callback: (scoped: Context) => void): unknown
}

function readSessionProjectionState(ctx: Context, session: Session, key: string): unknown {
  const projections = getOptionalService(ctx, 'sessionProjections')
  if (!isRecord(projections)) return undefined
  const reader = projections as SessionProjectionsService
  if (typeof reader.stateOf !== 'function') return undefined
  return reader.stateOf(session, key)
}

function readModelSelectionProjection(ctx: Context, session: Session): ModelSelectionSnapshot | undefined {
  const raw = readSessionProjectionState(ctx, session, 'modelSelection')
  if (!isRecord(raw)) return undefined
  const parseEntry = (entry: unknown) => {
    if (!isRecord(entry) || typeof entry['provider'] !== 'string' || typeof entry['model'] !== 'string') return null
    const effort = entry['reasoningEffort'], effortSource = entry['effortSource']
    return {
      provider: entry['provider'], model: entry['model'],
      ...pickDefined({
        reasoningEffort: typeof effort === 'string' && effort.length > 0 ? effort : undefined,
        effortSource: typeof effortSource === 'string' && effortSource.length > 0 ? effortSource : undefined,
      }),
    }
  }
  return { lastUsed: parseEntry(raw['lastUsed']), pending: parseEntry(raw['pending']) }
}

function readAdaptiveProjection(ctx: Context, session: Session): AdaptiveRoutingProjectionState | undefined {
  const raw = readSessionProjectionState(ctx, session, ADAPTIVE_ROUTING_PROJECTION_KEY)
  if (!isRecord(raw)) return undefined
  const parsed = adaptiveRoutingProjectionSchema.safeParse(raw)
  return parsed.success ? parsed.data : undefined
}

interface PresetServiceLookup {
  composedPreset?(targetCtx: Context): unknown
}

function normalizeNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function readAgentPresetsComposed(ctx: Context, agentCtx: Context): string | undefined {
  const presets = getOptionalService(ctx, 'agentPresets')
  if (!isRecord(presets)) return undefined
  const presetLookup: PresetServiceLookup = presets
  if (typeof presetLookup.composedPreset !== 'function') return undefined
  return normalizeNonEmptyString(presetLookup.composedPreset(agentCtx))
}

function readAgentPresetProjection(ctx: Context, session: Session): string | undefined {
  return normalizeNonEmptyString(readSessionProjectionState(ctx, session, 'agentPreset'))
}

function resolveAgentPreset(ctx: Context, agent: Agent, fallbackAgentPreset: string | undefined): string | undefined {
  return readAgentPresetsComposed(ctx, agent.ctx)
    ?? readAgentPresetProjection(ctx, agent.session)
    ?? fallbackAgentPreset
    ?? normalizeNonEmptyString(agent.session.header.agentPreset)
}

function readPlanModeActive(ctx: Context, agent: Agent, fallbackPlanActive: boolean): boolean {
  if (isAgentInReadOnlyPlanMode(ctx, agent)) return true

  const raw = readSessionProjectionState(ctx, agent.session, 'plan')
  if (isRecord(raw)) {
    if (
      raw['active'] === true
      || raw['wanted'] === true
      || raw['ownActive'] === true
      || raw['ownWanted'] === true
    ) {
      return true
    }
    const running = raw['running']
    return isRecord(running) && running['wanted'] === true
  }
  return fallbackPlanActive
}

function readActiveGoal(ctx: Context, agent: Agent, fallbackGoalActive: boolean): boolean {
  const raw = readSessionProjectionState(ctx, agent.session, 'goal')
  if (isRecord(raw)) {
    const current = raw['current']
    if (current === null) return false
    if (isRecord(current)) {
      return current['phase'] === 'active'
    }
  }
  return fallbackGoalActive
}

interface SessionRuntimeState {
  route?: RouteKey | undefined
  baselineCaptured: boolean
  baselineEffort?: ReasoningEffortId | undefined
  lastRoutedEffort?: ReasoningEffortId | undefined
  pendingUserText?: { readonly turn: number; readonly text: string; readonly isUser: boolean } | undefined
  fallbackPlanActive: boolean
  fallbackGoalActive: boolean
  fallbackAgentPreset?: string | undefined
  fallbackProjection: AdaptiveRoutingProjectionState
}

function createInitialRuntimeState(): SessionRuntimeState {
  return {
    baselineCaptured: false,
    fallbackPlanActive: false,
    fallbackGoalActive: false,
    fallbackProjection: initProjectionState(),
  }
}

function applyFallbackLifecycleFlags(runtime: SessionRuntimeState, event: SessionEvent): void {
  const eventType = event.type as string
  const eventData: unknown = event.data
  if (eventType === 'plan/mode') {
    if (isRecord(eventData) && typeof eventData['active'] === 'boolean') runtime.fallbackPlanActive = eventData['active']
  } else if (eventType === 'command/run' && isRecord(eventData) && eventData['name'] === 'plan') {
    const args = typeof eventData['args'] === 'string' ? eventData['args'] : ''
    runtime.fallbackPlanActive = args.trim().toLowerCase() !== 'off'
  } else if (eventType === 'goal/change' && isRecord(eventData)) {
    const action = typeof eventData['action'] === 'string' ? eventData['action'] : ''
    const phase = typeof eventData['phase'] === 'string' ? eventData['phase'] : ''
    if (action === 'clear' || phase === 'complete' || phase === 'paused' || phase === 'blocked') runtime.fallbackGoalActive = false
    else if (phase === 'active' || action === 'create' || action === 'resume') runtime.fallbackGoalActive = true
  } else if (eventType === 'agent-preset/selected') {
    const selected = isRecord(eventData) ? normalizeNonEmptyString(eventData['agentPreset']) : undefined
    if (selected !== undefined) runtime.fallbackAgentPreset = selected
  }
}

function sameRoute(left: RouteKey | null | undefined, right: RouteKey): boolean {
  return left !== null && left !== undefined && left.provider === right.provider && left.model === right.model
}

function hasExplicitEffortLock(
  ctx: Context,
  agent: Agent,
  selection: Readonly<SourcedModelSelection>,
  activeRoute: RouteKey,
  projected: AdaptiveRoutingProjectionState,
  runtime: SessionRuntimeState,
): boolean {
  const selectionSource = readEffortSource(selection)
  if (selection.reasoningEffort !== undefined && isExplicitEffortSource(selectionSource)) {
    return true
  }
  const msSnapshot = readModelSelectionProjection(ctx, agent.session)
  const pending = msSnapshot?.pending
  if (pending != null && pending.provider === activeRoute.provider && pending.model === activeRoute.model) {
    if (pending.reasoningEffort === undefined) return false
    if (isExplicitEffortSource(pending.effortSource)) return true
    if (isNonExplicitEffortSource(pending.effortSource)) return false
    return projected.explicitUserEffort !== null
      || !sameRoute(projected.route, activeRoute)
      || pending.reasoningEffort !== projected.lastDefaultEffort
  }
  if (isNonExplicitEffortSource(selectionSource)) return false
  const lastUsed = msSnapshot?.lastUsed
  if (
    pending == null
    && selection.reasoningEffort !== undefined
    && lastUsed != null
    && lastUsed.provider === activeRoute.provider
    && lastUsed.model === activeRoute.model
    && lastUsed.reasoningEffort !== undefined
  ) {
    if (isExplicitEffortSource(lastUsed.effortSource)) return true
    if (isNonExplicitEffortSource(lastUsed.effortSource)) return false
  }
  if (projected.explicitUserEffort !== null && sameRoute(projected.explicitRoute, activeRoute)) {
    return true
  }
  return runtime.lastRoutedEffort !== undefined
    && selection.reasoningEffort !== undefined
    && selection.reasoningEffort !== runtime.lastRoutedEffort
    && (!runtime.baselineCaptured || selection.reasoningEffort !== runtime.baselineEffort)
}

/**
 * Install KV-cache-safe bidirectional adaptive reasoning-effort routing on `ctx`.
 *
 * @param ctx - Host or test Cordis context providing `agents` and `llm`.
 * @param rawConfig - Optional plugin configuration overrides.
 */
export function apply(ctx: Context, rawConfig: Config = {}): void {
  const config = Config(rawConfig)
  const sessions = new Map<SessionId, SessionRuntimeState>()
  const modelInfoCache = new Map<string, Promise<LlmResolvedModelInfo | undefined>>()
  let hasLiveProjection = false

  const injector: DynamicInjector = ctx
  injector.inject(['sessionProjections'], (scoped) => {
    const projections = getOptionalService(scoped, 'sessionProjections')
    if (typeof projections !== 'object' || projections === null) return
    const service = projections as SessionProjectionsService
    if (typeof service.register !== 'function') return
    const unregister = service.register({
      key: ADAPTIVE_ROUTING_PROJECTION_KEY,
      stateVersion: 3,
      stateSchema: adaptiveRoutingProjectionSchema,
      init: initProjectionState,
      apply: applyProjectionEvent,
    })
    hasLiveProjection = true
    scoped.effect(() => () => {
      hasLiveProjection = false
      unregister()
    })
  })

  const touchRuntimeState = (sessionId: SessionId): SessionRuntimeState => {
    const state = sessions.get(sessionId) ?? createInitialRuntimeState()
    lruSet(sessions, sessionId, state, MAX_TRACKED_SESSIONS)
    return state
  }

  const isEligibleAgent = (agent: Agent): boolean => {
    if (!config.rootAgentsOnly) return true
    return isLiveRootAgent(ctx, agent)
  }

  const resolveCachedModelInfo = async (
    provider: string,
    model: string,
    signal: AbortSignal,
  ): Promise<LlmResolvedModelInfo | undefined> => {
    signal.throwIfAborted()
    const cacheKey = `${provider}\0${model}`
    let pending = modelInfoCache.get(cacheKey)
    if (pending === undefined) {
      const created = ctx.llm.resolveModelInfo(provider, model).catch((error: unknown) => {
        if (modelInfoCache.get(cacheKey) === created) modelInfoCache.delete(cacheKey)
        if (error instanceof LlmError && (error.code === 'NO_ADAPTER' || error.code === 'UNKNOWN_MODEL')) {
          return undefined
        }
        throw error
      })
      pending = created
      modelInfoCache.set(cacheKey, created)
    }
    const resolved = await pending
    signal.throwIfAborted()
    return resolved
  }

  ctx.on('llm/adapters-updated', () => {
    modelInfoCache.clear()
  }, { global: true })

  ctx.on('agent/disposed', ({ agent }) => {
    sessions.delete(agent.session.id)
  }, { global: true })

  ctx.on('session/disposed', (session) => {
    sessions.delete(session.id)
  }, { global: true })

  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    if (!config.enabled || !isEligibleAgent(agent)) return
    const text = extractTextFromUserMessage(message).trim()
    const isUser = message.source.kind === 'user'
    const runtime = touchRuntimeState(agent.session.id)
    if (isUser) {
      if (text.length > 0) runtime.pendingUserText = { turn, text, isUser: true }
    } else if (runtime.pendingUserText?.turn !== turn || !runtime.pendingUserText.isUser) {
      runtime.pendingUserText = { turn, text, isUser: false }
    }
  }, { global: true })

  ctx.on('agent/pre-step', async ({ agent, messages, turn, step, signal, modelSelection }, next): Promise<PreStepDecision> => {
    const decision = await next()
    signal.throwIfAborted()
    if (!config.enabled || decision.kind !== 'enter' || !isEligibleAgent(agent)) return decision

    const userMessages = decision.messages.filter(message => message.source.kind === 'user')
    if (userMessages.length > 0) {
      const combined = userMessages.map(extractTextFromUserMessage).filter(text => text.trim().length > 0).join('\n').trim()
      if (combined.length > 0) {
        touchRuntimeState(agent.session.id).pendingUserText = { turn, text: combined, isUser: true }
      }
    } else if (step === 1 && messages.length > 0) {
      const combined = messages.map(extractTextFromUserMessage).filter(text => text.trim().length > 0).join('\n').trim()
      const runtime = touchRuntimeState(agent.session.id)
      if (runtime.pendingUserText?.turn !== turn || !runtime.pendingUserText.isUser) {
        runtime.pendingUserText = { turn, text: combined, isUser: false }
      }
    }

    // Preserve any inner pre-step ephemeralEffort override (e.g. active voice/Skydive low-latency downgrade).
    if (hasPreStepEphemeralEffort(decision)) return decision

    const selection: Readonly<SourcedModelSelection> = modelSelection
    if (!selection.provider || !selection.model) return decision
    if (step <= 0 || turn <= 0) return decision

    const runtime = touchRuntimeState(agent.session.id)
    const activeRoute: RouteKey = { provider: selection.provider, model: selection.model }
    if (!sameRoute(runtime.route, activeRoute)) {
      runtime.route = activeRoute
      runtime.baselineCaptured = false
      runtime.baselineEffort = undefined
      runtime.lastRoutedEffort = undefined
    }

    const projected = (hasLiveProjection ? readAdaptiveProjection(ctx, agent.session) : undefined)
      ?? runtime.fallbackProjection

    if (config.preserveExplicitEffort && hasExplicitEffortLock(ctx, agent, selection, activeRoute, projected, runtime)) {
      return decision
    }

    const modelInfo = await resolveCachedModelInfo(selection.provider, selection.model, signal)
    if (modelInfo?.reasoning === undefined || modelInfo.reasoning.efforts.length <= 1) {
      return decision
    }

    if (!runtime.baselineCaptured) {
      runtime.baselineCaptured = true
      const sessionHeaderCfg = typeof agent.session.requestHeader === 'function'
        ? agent.session.requestHeader()?.config
        : undefined
      const sessionHeaderRoute = sessionHeaderCfg !== undefined
        ? { provider: sessionHeaderCfg.provider, model: sessionHeaderCfg.model }
        : undefined
      const priorHeaderEffort = sameRoute(projected.lastHeaderRoute, activeRoute)
        ? projected.lastHeaderEffort
        : (sameRoute(sessionHeaderRoute, activeRoute) ? sessionHeaderCfg?.reasoningEffort : undefined)
      const hadPriorHeaderOnRoute = sameRoute(projected.lastHeaderRoute, activeRoute)
        || sameRoute(sessionHeaderRoute, activeRoute)
      runtime.baselineEffort = priorHeaderEffort != null && OFF_EFFORT_IDS.has(priorHeaderEffort)
        ? ReasoningEffortId(priorHeaderEffort)
        : hadPriorHeaderOnRoute
          ? modelInfo.reasoning.defaultEffort
          : (selection.reasoningEffort ?? modelInfo.reasoning.defaultEffort)
    }

    const inActiveProjectedTurn = projected.activeTurn === turn
    const userText = runtime.pendingUserText?.turn === turn
      ? runtime.pendingUserText.text
      : (inActiveProjectedTurn ? projected.lastUserText : '')

    const planModeActive = readPlanModeActive(ctx, agent, runtime.fallbackPlanActive)
    const activeGoal = readActiveGoal(ctx, agent, runtime.fallbackGoalActive)
    const agentPreset = resolveAgentPreset(ctx, agent, runtime.fallbackAgentPreset)

    const classification = classifyStepComplexity({
      userText,
      step,
      turnToolNames: inActiveProjectedTurn ? projected.turnToolNames : [],
      turnErrorCount: inActiveProjectedTurn ? projected.turnErrorCount : 0,
      lastStepToolNames: inActiveProjectedTurn ? projected.lastStepToolNames : [],
      lastStepHadError: inActiveProjectedTurn ? projected.lastStepHadError : false,
      distinctWriteTargets: inActiveProjectedTurn ? projected.writeTargets.length : 0,
      planModeActive,
      activeGoal,
      agentPreset,
      healthyGuiStepCount: inActiveProjectedTurn ? projected.healthyGuiStepCount : 0,
      consecutiveGuiErrors: inActiveProjectedTurn ? projected.consecutiveGuiErrors : 0,
      isSubagent: agent.session.header.origin === 'subagent',
    })

    const chosenEffort = resolveEffortForTier(
      classification.tier,
      classification.escalateToMax,
      modelInfo,
      runtime.baselineEffort,
      config,
    )
    if (chosenEffort === undefined) return decision

    runtime.lastRoutedEffort = chosenEffort
    const effectiveBaseline = selection.reasoningEffort ?? modelInfo.reasoning.defaultEffort
    if (effectiveBaseline === chosenEffort) return decision
    const routed: PreStepEffortDecision = {
      ...decision,
      ephemeralEffort: {
        effort: chosenEffort,
        reason: classification.reason,
        preserveExplicitEffort: config.preserveExplicitEffort,
      },
    }
    return routed
  }, { prepend: true, global: true })

  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (event.type === 'turn/end') {
      const runtime = sessions.get(session.id)
      if (runtime?.pendingUserText?.turn === event.data.turn) runtime.pendingUserText = undefined
    }
    const eventType: string = event.type
    const existing = sessions.get(session.id)
    const runtime = existing ?? createInitialRuntimeState()
    applyFallbackLifecycleFlags(runtime, event)
    if (!hasLiveProjection) {
      runtime.fallbackProjection = applyProjectionEvent(runtime.fallbackProjection, event)
    }
    if (existing !== undefined || !hasLiveProjection
      || eventType === 'plan/mode' || eventType === 'command/run'
      || eventType === 'goal/change' || eventType === 'agent-preset/selected') {
      lruSet(sessions, session.id, runtime, MAX_TRACKED_SESSIONS)
    }
  }, { global: true })

  ctx.effect(() => () => {
    sessions.clear()
    modelInfoCache.clear()
  })
}

/** Cordis plugin definition for `@deepseek-ai/dsh-avenlo-companion/adaptive-routing`. */
export default { name, inject, Config, apply }
