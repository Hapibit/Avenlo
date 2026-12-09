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
 * the parent's route-owned reasoning effort so the selected model resolves its own
 * default. Without an overriding tier route, `light` downgrades higher reasoning
 * efforts to `'low'` (when an effort is present) and caps `maxTokens` conservatively,
 * `standard` downgrades `'high'`/`'xhigh'`/`'max'` to `'medium'`, and `heavy` preserves
 * the parent's full route and reasoning effort.
 *
 * @param parentOptions - inherited parent or baseline `AgentOptions`.
 * @param tier - optional task cost tier (`'light'`, `'standard'`, or `'heavy'`).
 * @param tierRoutes - optional per-tier route overrides.
 * @returns detached `AgentOptions` with tier routing applied.
 */
export function resolveTierAgentOptions(
  parentOptions: Readonly<AgentOptions>,
  tier: SubagentCostTier | undefined,
  tierRoutes?: SubagentTierRoutes,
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
    reasoningEffort = undefined
  } else {
    reasoningEffort = defaultTierReasoningEffort(tier, parentOptions.reasoningEffort)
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
  if (parentEffort === undefined) return undefined
  switch (tier) {
    case 'light':
      return LOW_OR_OFF_EFFORTS.has(parentEffort) ? parentEffort : ReasoningEffortId('low')
    case 'standard':
      return HIGH_EFFORTS.has(parentEffort) ? ReasoningEffortId('medium') : parentEffort
    case 'heavy':
      return parentEffort
    /* v8 ignore next 2 -- Closed union handled exhaustively above. */
    default:
      return assertNever(tier)
  }
}
