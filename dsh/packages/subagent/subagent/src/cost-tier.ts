/**
 * Cost-tier routing for delegated child agents. Maps coarse task tiers
 * (`light`, `standard`, `heavy`) onto child `AgentOptions` using optional
 * deployment-configured tier routes or conservative reasoning-effort and
 * output-token defaults while preserving caller override precedence.
 *
 * @module @deepseek-ai/dsh-subagent/cost-tier
 */

import type { AgentOptions } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { assertNever } from '@deepseek-ai/dsh-util-values'

/** Supported task cost tiers for delegated child routing. */
export const SUBAGENT_COST_TIERS = ['light', 'standard', 'heavy'] as const

/** Coarse cost/capability tier selected for a delegated child task. */
export type SubagentCostTier = (typeof SUBAGENT_COST_TIERS)[number]

/** Optional route and token-budget override bound to one cost tier. */
export interface SubagentTierRoute {
  /** LLM provider route for this tier. */
  readonly provider?: string
  /** Provider-owned exact model id for this tier. */
  readonly model?: string
  /** Adapter-owned reasoning effort for this tier. */
  readonly reasoningEffort?: ReasoningEffortId
  /** Maximum output tokens for each child model request in this tier. */
  readonly maxTokens?: number
}

/** Per-tier route overrides consulted before built-in tier defaults. */
export interface SubagentTierRoutes {
  /** Route and budget for read-only search, extraction, or inventory subtasks. */
  readonly light?: SubagentTierRoute | undefined
  /** Route and budget for scoped implementation and verification subtasks. */
  readonly standard?: SubagentTierRoute | undefined
  /** Route and budget for complex debugging, architecture, or blind review subtasks. */
  readonly heavy?: SubagentTierRoute | undefined
}

/** Conservative output-token ceiling applied to `light`-tier children without an explicit tier cap. */
export const DEFAULT_LIGHT_TIER_MAX_TOKENS = 4_096

const LOW_OR_OFF_EFFORTS: ReadonlySet<string> = new Set(['off', 'none', 'minimal', 'low'])
const HIGH_EFFORTS: ReadonlySet<string> = new Set(['high', 'xhigh', 'max'])

const REASONING_EFFORT_RANK: Readonly<Record<string, number>> = {
  off: 0,
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
}

/** Supported effort descriptor accepted by {@link clampReasoningEffort}. */
export type SupportedReasoningEffort = string | { readonly id: ReasoningEffortId }

/**
 * Clamp a target reasoning effort against one model's supported effort list,
 * selecting the exact match or the closest supported effort less than or equal
 * to `targetEffort` so cost-saving tiers never escalate upward.
 *
 * When no supported effort is less than or equal to a known `targetEffort`, falls
 * back to `'off'` if supported, otherwise the lowest-ranked supported effort.
 * Returns `undefined` when `supportedEfforts` is empty or `targetEffort` has an
 * unrecognized non-standard rank without an exact match.
 *
 * @param targetEffort - desired reasoning effort id.
 * @param supportedEfforts - model-supported effort ids or descriptors.
 * @returns clamped supported effort id, or `undefined` when non-reasoning or unmappable.
 */
export function clampReasoningEffort(
  targetEffort: ReasoningEffortId | string,
  supportedEfforts: readonly SupportedReasoningEffort[],
): ReasoningEffortId | undefined {
  if (supportedEfforts.length === 0) return undefined
  const ids = supportedEfforts.map(entry => typeof entry === 'string' ? entry : entry.id)
  if (ids.includes(targetEffort)) return ReasoningEffortId(targetEffort)

  const targetRank = REASONING_EFFORT_RANK[targetEffort]
  if (targetRank === undefined) return undefined

  let bestId: string | undefined
  let bestRank = -Infinity
  let lowestId: string | undefined
  let lowestRank = Infinity

  for (const id of ids) {
    const rank = REASONING_EFFORT_RANK[id]
    if (rank === undefined) continue
    if (rank <= targetRank && rank > bestRank) {
      bestRank = rank
      bestId = id
    }
    if (rank < lowestRank) {
      lowestRank = rank
      lowestId = id
    }
  }

  if (bestId !== undefined) return ReasoningEffortId(bestId)
  if (ids.includes('off')) return ReasoningEffortId('off')
  if (lowestId !== undefined) return ReasoningEffortId(lowestId)
  return ids[0] === undefined ? undefined : ReasoningEffortId(ids[0])
}

/**
 * Runtime type guard for untrusted model or configuration cost-tier strings.
 * @param value - candidate value from a tool or configuration boundary.
 * @returns whether `value` is one of `'light'`, `'standard'`, or `'heavy'`.
 */
export function isSubagentCostTier(value: unknown): value is SubagentCostTier {
  return value === 'light' || value === 'standard' || value === 'heavy'
}

/**
 * Resolve child `AgentOptions` for one optional cost tier over inherited parent options.
 *
 * When `tier` is omitted, parent options are returned unchanged as a detached copy.
 * When `tier` is provided, matching `tierRoutes[tier]` fields override inherited
 * values; changing the provider/model route without specifying a tier effort clears
 * the parent's route-owned reasoning effort when `supportedEfforts` is omitted, or
 * applies the tier's default clamped against `supportedEfforts` when provided.
 * Without an overriding tier route, `light` defaults to `'low'` (keeping `'off'`/`'none'`/`'minimal'`/`'low'`
 * if already lower), `standard` defaults to `'medium'` (keeping lower parent efforts),
 * and `heavy` preserves the parent's full route and reasoning effort. Whenever
 * `supportedEfforts` is supplied, synthesized/inherited tier efforts are clamped
 * via {@link clampReasoningEffort} without escalating upward.
 *
 * @param parentOptions - inherited parent or baseline `AgentOptions`.
 * @param tier - optional task cost tier (`'light'`, `'standard'`, or `'heavy'`).
 * @param tierRoutes - optional per-tier route overrides.
 * @param supportedEfforts - optional target-model supported efforts used to clamp non-explicit tier efforts.
 * @returns detached `AgentOptions` with tier routing applied.
 */
export function resolveTierAgentOptions(
  parentOptions: Readonly<AgentOptions>,
  tier: SubagentCostTier | undefined,
  tierRoutes?: SubagentTierRoutes,
  supportedEfforts?: readonly SupportedReasoningEffort[],
): AgentOptions {
  const inherited: AgentOptions = {
    ...parentOptions.provider !== undefined ? { provider: parentOptions.provider } : {},
    ...parentOptions.model !== undefined ? { model: parentOptions.model } : {},
    ...parentOptions.reasoningEffort !== undefined ? { reasoningEffort: parentOptions.reasoningEffort } : {},
    ...parentOptions.maxTokens !== undefined ? { maxTokens: parentOptions.maxTokens } : {},
  }
  if (tier === undefined) return inherited

  const route = tierRoutes?.[tier]
  const provider = route?.provider ?? parentOptions.provider
  const model = route?.model ?? parentOptions.model
  const routeChanged = provider !== parentOptions.provider || model !== parentOptions.model

  let reasoningEffort: ReasoningEffortId | undefined
  if (route?.reasoningEffort !== undefined) {
    reasoningEffort = route.reasoningEffort
  } else if (routeChanged) {
    if (supportedEfforts !== undefined) {
      const targetEffort = defaultTierReasoningEffort(tier, undefined)
      reasoningEffort = targetEffort === undefined
        ? undefined
        : clampReasoningEffort(targetEffort, supportedEfforts)
    } else {
      reasoningEffort = undefined
    }
  } else {
    const targetEffort = defaultTierReasoningEffort(tier, parentOptions.reasoningEffort)
    reasoningEffort = targetEffort === undefined || supportedEfforts === undefined
      ? targetEffort
      : clampReasoningEffort(targetEffort, supportedEfforts)
  }

  let maxTokens: number | undefined
  if (route?.maxTokens !== undefined) {
    maxTokens = route.maxTokens
  } else if (tier === 'light') {
    maxTokens = parentOptions.maxTokens === undefined
      ? DEFAULT_LIGHT_TIER_MAX_TOKENS
      : Math.min(parentOptions.maxTokens, DEFAULT_LIGHT_TIER_MAX_TOKENS)
  } else {
    maxTokens = parentOptions.maxTokens
  }

  return {
    ...provider !== undefined ? { provider } : {},
    ...model !== undefined ? { model } : {},
    ...reasoningEffort !== undefined ? { reasoningEffort } : {},
    ...maxTokens !== undefined ? { maxTokens } : {},
  }
}

function defaultTierReasoningEffort(
  tier: SubagentCostTier,
  parentEffort: ReasoningEffortId | undefined,
): ReasoningEffortId | undefined {
  switch (tier) {
    case 'light':
      if (parentEffort === undefined) return ReasoningEffortId('low')
      return LOW_OR_OFF_EFFORTS.has(parentEffort) ? parentEffort : ReasoningEffortId('low')
    case 'standard':
      if (parentEffort === undefined) return ReasoningEffortId('medium')
      return HIGH_EFFORTS.has(parentEffort) ? ReasoningEffortId('medium') : parentEffort
    case 'heavy':
      return parentEffort
    /* v8 ignore next 2 -- Closed union handled exhaustively above. */
    default:
      return assertNever(tier)
  }
}
