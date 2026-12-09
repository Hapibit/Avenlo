/** Child LLM route selection for the subagent tool. */

import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { AgentOptions } from '@deepseek-ai/dsh-agent'
import { SUBAGENT_COST_TIERS, isSubagentCostTier } from '@deepseek-ai/dsh-subagent'
import type { SubagentCostTier, SubagentTierRoutes } from '@deepseek-ai/dsh-subagent'
import z from '@deepseek-ai/schemastery'

/** One exact child LLM route authorized by a user setting. */
export interface AllowedModelRoute {
  /** Registered LLM provider id. */
  readonly provider: string
  /** Provider-owned exact model id. */
  readonly model: string
}

/** Schema shared by the Host setting and its deployment base. */
export const AllowedModelRouteSchema: z<AllowedModelRoute> = z.object({
  provider: z.string().min(1).required(),
  model: z.string().min(1).required(),
})

/** Route-selection authority captured by one delegation definition. */
export interface ModelSelectionPolicy {
  /** Exact provider/model routes authorized for explicit selection. */
  readonly routes: readonly AllowedModelRoute[]
}

/**
 * Stable identity for one provider/model pair.
 * @param route - Exact provider/model route.
 * @returns Opaque key for equality checks.
 */
export function modelRouteKey(route: AllowedModelRoute): string {
  return `${route.provider}\0${route.model}`
}

/**
 * Reject malformed or duplicate route policy entries at a durable or configuration boundary.
 * @param routes - Candidate exact routes to validate.
 * @returns an assertion that the candidate is a validated exact-route array.
 */
export function assertAllowedModelRoutes(routes: unknown): asserts routes is readonly AllowedModelRoute[] {
  if (!Array.isArray(routes)) {
    throw new Error('subagent model selection requires an array of routes')
  }
  const seen = new Set<string>()
  const candidates: readonly unknown[] = routes
  for (const candidate of candidates) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)
      || !('provider' in candidate) || typeof candidate.provider !== 'string'
      || !('model' in candidate) || typeof candidate.model !== 'string'
      || candidate.provider.length === 0 || candidate.model.length === 0) {
      throw new Error('subagent model selection requires non-empty provider and model ids')
    }
    const route = { provider: candidate.provider, model: candidate.model }
    const key = modelRouteKey(route)
    if (seen.has(key)) {
      throw new Error(`subagent model selection repeats route "${route.provider}/${route.model}"`)
    }
    seen.add(key)
  }
}

/** Model-facing child LLM route fields. */
export interface DelegationModelRequest {
  readonly provider?: string
  readonly model?: string
  readonly reasoning_effort?: string
}

/**
 * Whether a call explicitly selects any child LLM value.
 * @param request - Model-facing route fields from the tool call.
 * @returns Whether at least one route or effort field is present.
 */
export function hasDelegationModelRequest(request: DelegationModelRequest): boolean {
  return request.provider !== undefined
    || request.model !== undefined
    || request.reasoning_effort !== undefined
}

/** Reject an empty model-facing route value at the tool JSON boundary. */
function assertNonEmpty(value: string | undefined, field: keyof DelegationModelRequest): void {
  if (value !== undefined && value.length === 0) {
    throw new Error(`child LLM \`${field}\` must be non-empty`)
  }
}

/**
 * Merge model-supplied selection fields over configured child defaults.
 * Provider and model form one route and must be supplied together. Changing
 * that route without an effort clears the configured route-owned effort.
 * @param parentOptions - Current parent values that supply missing child values.
 * @param configured - Tool-instance child defaults.
 * @param request - Model-facing route override.
 * @param enabled - Whether this tool instance permits model-facing selection.
 * @returns Child Agent options, preserving omission when no layer contributes one.
 */
export function requestedAgentOptions(
  parentOptions: AgentOptions,
  configured: AgentOptions | undefined,
  request: DelegationModelRequest,
  enabled: boolean,
): AgentOptions | undefined {
  if (!hasDelegationModelRequest(request)) return configured
  if (!enabled) {
    throw new Error('child model selection is disabled for this tool instance')
  }
  assertNonEmpty(request.provider, 'provider')
  assertNonEmpty(request.model, 'model')
  assertNonEmpty(request.reasoning_effort, 'reasoning_effort')
  if ((request.provider === undefined) !== (request.model === undefined)) {
    throw new Error('child LLM `provider` and `model` must be supplied together')
  }

  const baselineProvider = configured?.provider ?? parentOptions.provider
  const baselineModel = configured?.model ?? parentOptions.model
  const routeChanged = request.provider !== undefined
    && (request.provider !== baselineProvider || request.model !== baselineModel)
  const { reasoningEffort: _configuredReasoningEffort, ...configuredWithoutReasoning } = configured ?? {}
  return {
    ...routeChanged && request.reasoning_effort === undefined ? configuredWithoutReasoning : configured,
    ...request.provider === undefined ? {} : { provider: request.provider, model: request.model },
    ...request.reasoning_effort === undefined
      ? {}
      : { reasoningEffort: ReasoningEffortId(request.reasoning_effort) },
  }
}

/** Untrusted cost-tier selection from model/tool JSON. */
export interface DelegationTierRequest {
  /** Candidate cost tier supplied in tool arguments. */
  readonly tier?: unknown
}

/**
 * Validate and extract the optional model-facing `tier` argument at the tool JSON boundary.
 * @param request - raw tool arguments containing optional `tier`.
 * @param enabled - whether this tool instance permits cost-tier routing.
 * @returns the validated cost tier, or `undefined` when omitted.
 */
export function resolveDelegationTier(
  request: DelegationTierRequest,
  enabled: boolean,
): SubagentCostTier | undefined {
  const value = request.tier
  if (value === undefined) return undefined
  if (!enabled) {
    throw new Error('child cost-tier routing is disabled for this tool instance')
  }
  if (!isSubagentCostTier(value)) {
    throw new Error(`child \`tier\` must be one of: ${SUBAGENT_COST_TIERS.join(', ')}`)
  }
  return value
}

/**
 * Validate deployment-configured `tierRoutes` at plugin load / direct `apply()`.
 * @param tierRoutes - optional per-tier route table from plugin config.
 */
export function assertValidTierRoutes(tierRoutes: SubagentTierRoutes | undefined): void {
  if (tierRoutes === undefined) return
  for (const tier of SUBAGENT_COST_TIERS) {
    const route = tierRoutes[tier]
    if (route === undefined) continue
    if (route.provider !== undefined && route.provider.length === 0) {
      throw new Error(`tool-subagent: tierRoutes.${tier}.provider must be non-empty`)
    }
    if (route.model !== undefined && route.model.length === 0) {
      throw new Error(`tool-subagent: tierRoutes.${tier}.model must be non-empty`)
    }
    if (route.reasoningEffort !== undefined && route.reasoningEffort.length === 0) {
      throw new Error(`tool-subagent: tierRoutes.${tier}.reasoningEffort must be non-empty`)
    }
    if (route.maxTokens !== undefined && (!Number.isSafeInteger(route.maxTokens) || route.maxTokens < 1)) {
      throw new Error(`tool-subagent: tierRoutes.${tier}.maxTokens must be a positive safe integer`)
    }
  }
}

/**
 * Build the baseline `AgentOptions` before applying a cost tier, merging static
 * provider route defaults (when present) or parent options with configured tool defaults.
 * @param parentOptions - inherited parent `AgentOptions`.
 * @param providerRouteDefaults - optional static route defaults owned by the provider.
 * @param configured - optional tool-instance default `AgentOptions`.
 * @returns detached baseline `AgentOptions` for {@link resolveTierAgentOptions}.
 */
export function tierBaselineAgentOptions(
  parentOptions: Readonly<AgentOptions>,
  providerRouteDefaults: Readonly<{ provider: string; model: string }> | undefined,
  configured: Readonly<AgentOptions> | undefined,
): AgentOptions {
  if (providerRouteDefaults !== undefined) {
    return {
      provider: configured?.provider ?? providerRouteDefaults.provider,
      model: configured?.model ?? providerRouteDefaults.model,
      ...configured?.reasoningEffort !== undefined ? { reasoningEffort: configured.reasoningEffort } : {},
      ...configured?.maxTokens !== undefined ? { maxTokens: configured.maxTokens } : {},
    }
  }
  const provider = configured?.provider ?? parentOptions.provider
  const model = configured?.model ?? parentOptions.model
  const routeChanged = provider !== parentOptions.provider || model !== parentOptions.model
  const reasoningEffort = configured?.reasoningEffort !== undefined
    ? configured.reasoningEffort
    : (routeChanged ? undefined : parentOptions.reasoningEffort)
  const maxTokens = configured?.maxTokens ?? parentOptions.maxTokens
  return {
    ...provider !== undefined ? { provider } : {},
    ...model !== undefined ? { model } : {},
    ...reasoningEffort !== undefined ? { reasoningEffort } : {},
    ...maxTokens !== undefined ? { maxTokens } : {},
  }
}

/**
 * Enforce a settings-owned route list at the operation that creates the child.
 * Pure inheritance remains outside this policy because no model-facing choice
 * occurred; any explicit route, effort, or tier selection must resolve to an allowed route.
 * @param policy - Selection authority captured for this Session.
 * @param parentOptions - Current parent values that supply missing child values.
 * @param requested - Effective child options after request/config/tier merging.
 * @param request - Model-facing selection fields from the tool call.
 * @param tierSelected - Whether the model selected a cost tier on this call.
 */
export function assertAllowedModelSelection(
  policy: ModelSelectionPolicy | undefined,
  parentOptions: AgentOptions,
  requested: AgentOptions | undefined,
  request: DelegationModelRequest,
  tierSelected = false,
): void {
  if (policy === undefined || (!hasDelegationModelRequest(request) && !tierSelected)) return
  const provider = requested?.provider ?? parentOptions.provider
  const model = requested?.model ?? parentOptions.model
  if (provider === undefined || model === undefined) {
    throw new Error('cannot select child LLM values without an effective provider and model')
  }
  if (policy.routes.some(route => route.provider === provider && route.model === model)) return
  throw new Error(`child LLM route "${provider}/${model}" is not allowed for this Session`)
}

/**
 * Whether configured Agent options require route validation before delegation.
 * @param options - Tool-instance child defaults.
 * @returns Whether configured provider, model, or effort values must be resolved.
 */
export function hasConfiguredLlmSelection(options: AgentOptions | undefined): boolean {
  return options?.provider !== undefined
    || options?.model !== undefined
    || options?.reasoningEffort !== undefined
}

/**
 * Resolve an effective child route through its live adapter before the child is
 * created. The LLM runtime owns provider lookup, exact-model metadata, effort
 * validation, and adapter defaults.
 * @param llm - Live LLM runtime.
 * @param parentOptions - Current parent values whose compatible fields the child inherits.
 * @param requested - Per-child options after request/config merging.
 * @param signal - Tool-call cancellation signal.
 * @param inheritParentReasoningEffort - Whether an omitted effort may inherit from the parent route.
 */
export async function preflightChildLlmRoute(
  llm: LlmRuntime,
  parentOptions: AgentOptions,
  requested: AgentOptions | undefined,
  signal: AbortSignal,
  inheritParentReasoningEffort = true,
): Promise<void> {
  const provider = requested?.provider ?? parentOptions.provider
  const model = requested?.model ?? parentOptions.model
  if (provider === undefined || model === undefined) {
    throw new Error('cannot select child LLM values without an effective provider and model')
  }
  const routeChanged = provider !== parentOptions.provider || model !== parentOptions.model
  const reasoningEffort = requested?.reasoningEffort
    ?? (inheritParentReasoningEffort && !routeChanged ? parentOptions.reasoningEffort : undefined)
  await llm.resolveCallConfig({
    provider,
    model,
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
  }, signal)
}
