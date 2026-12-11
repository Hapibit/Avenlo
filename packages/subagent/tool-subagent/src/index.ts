/**
 * Model-facing delegation through one configured `ctx.subagents` provider.
 * Provider lifecycle controls tool registration and context-sensitive schema
 * wording. Every delegation starts a managed activation and returns its child
 * id; the subagent runtime owns result delivery and resource cleanup.
 * @module @deepseek-ai/dsh-tool-subagent
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { scopeChainOf, scopeOf } from '@deepseek-ai/dsh-scope'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import { defineTool, registerPlanningDelegation } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import { LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  assertSubagentMaxDepth,
  assertSubagentMaxIdenticalToolRepeats,
  assertSubagentMaxSteps,
  defaultMaxStepsForTier,
  delegationDepthOf,
  parentAgentOptionsForDelegation,
  resolveTierAgentOptions,
  SUBAGENT_COST_TIERS,
} from '@deepseek-ai/dsh-subagent'
import type { SubagentProvider, SubagentTierRoute, SubagentTierRoutes } from '@deepseek-ai/dsh-subagent'
import {
  assertAllowedModelSelection,
  assertValidTierRoutes,
  hasConfiguredLlmSelection,
  hasDelegationModelRequest,
  preflightChildLlmRoute,
  requestedAgentOptions,
  resolveDelegationTier,
  tierBaselineAgentOptions,
} from './model-selection.ts'
import type { DelegationModelRequest, DelegationTierRequest, ModelSelectionPolicy } from './model-selection.ts'
import { registerListSubagentModels } from './list-models.ts'
import { SubagentPresetSelection, type PresetSelectionConfig, type PresetSelectionRequest } from './preset-selection.ts'
import type { SubagentModelSelectionConfig } from './model-selection-settings.ts'
import {
  recordSubagentModelSelection,
  subagentModelSelectionProjectionDefinition,
  subagentModelSelectionPolicy,
} from './model-selection-state.ts'

export const name = 'tool-subagent'
export const inject = ['tools', 'subagents', 'systemPrompt', 'sessionProjections']

// Definition identity keeps shared guidance scoped to the actual visible tools,
// including scoped overrides and independently loaded tool registries.
const delegationTools = new Set<ToolDefinition>()

/** Config: which registered provider this tool delegates to, plus child defaults. */
export interface Config extends PresetSelectionConfig {
  /** The `ctx.subagents` provider name to start runs on (e.g. `spawn`, `acp`). */
  provider: string
  /**
   * Model-facing tool name (default `subagent`). Each loaded instance must use
   * a distinct name.
   */
  toolName?: string
  /**
   * Sample the Host `subagent-model-selection` setting for each new top-level
   * Session and inherit that decision in its child Sessions.
   */
  modelSelectionSettings?: boolean
  /**
   * Agent options applied to every child; omitted fields use child-loop defaults.
   */
  agentOptions?: AgentOptions
  /**
   * Expose the optional `tier` (`light`, `standard`, `heavy`) parameter so the
   * orchestrator can route read-only, standard, and complex subtasks to
   * proportionate reasoning budgets or configured {@link tierRoutes}.
   * Automatically enabled when {@link tierRoutes} is supplied; requires provider
   * `agentOptions` support.
   */
  costTierRouting?: boolean
  /**
   * Optional per-tier (`light`, `standard`, `heavy`) child route and token-budget
   * overrides. Supplying this enables the model-facing `tier` parameter and
   * requires provider `agentOptions` support.
   */
  tierRoutes?: SubagentTierRoutes | undefined
  /**
   * Maximum child depth: a non-negative safe integer (`0` forbids delegation),
   * or `'provider-managed'` to send no cap. A numeric cap
   * requires the provider's `depthLimit` capability (mount fails loud
   * otherwise). The provider checks the calling agent's current depth at every
   * start; the tool remains model-visible so runtime policy owns rejection.
   * `'provider-managed'` is for an out-of-process provider whose recursion
   * budget belongs to the child runtime or its own deployment. Omission reads
   * the current Host subagent depth setting (default `1`) at each delegation.
   */
  maxDepth?: number | 'provider-managed'
  /**
   * Optional maximum number of agent steps permitted for each delegated child
   * activation before the local guardrail halts the turn. When omitted, a
   * tier-routed delegation uses {@link defaultMaxStepsForTier}; untiered
   * delegations remain unbounded.
   */
  maxSteps?: number
  /**
   * Optional maximum consecutive identical `(toolName, canonicalArgs)` tool
   * invocations permitted before the local loop circuit breaker halts the turn
   * (defaults to `6` in `@deepseek-ai/dsh-subagent`).
   */
  maxIdenticalToolRepeats?: number
}

const tierRouteSchema = (z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: z.string().min(1) as z<ReturnType<typeof ReasoningEffortId>>,
  maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
}) as z<SubagentTierRoute | undefined>).default(undefined)

export const Config: z<Config> = z.object({
  provider: z.string().required(),
  toolName: z.string().default('subagent'),
  modelSelectionSettings: z.boolean().default(false),
  // Prevent Schemastery from materializing omitted agentOptions as `{}`.
  agentOptions: z.object({
    provider: z.string(),
    model: z.string(),
    reasoningEffort: z.string().min(1) as z<ReturnType<typeof ReasoningEffortId>>,
    maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
  }).default(undefined as unknown as {
    provider: string
    model: string
    reasoningEffort: ReturnType<typeof ReasoningEffortId>
    maxTokens: number
  }),
  costTierRouting: z.boolean().default(false),
  tierRoutes: (z.object({
    light: tierRouteSchema,
    standard: tierRouteSchema,
    heavy: tierRouteSchema,
  }) as z<SubagentTierRoutes | undefined>).default(undefined),
  agentPreset: z.string().min(1),
  allowedAgentPresets: (z.array(z.string().min(1)).min(1) as z<string[] | undefined>).default(undefined),
  maxDepth: z.union([z.natural().max(Number.MAX_SAFE_INTEGER), z.const('provider-managed' as const)]),
  maxSteps: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
  maxIdenticalToolRepeats: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
})

/**
 * Model-facing wording from the provider's conversation-history descriptor
 * ({@link SubagentProvider.inheritsParentContext}).
 * A fresh child needs a standalone prompt; a forked child already sees the
 * conversation's completed turns — telling the model to restate everything
 * (or, worse, that the child "does not see this conversation") would be false
 * for a fork.
 * @param inheritsConversation - whether the child's conversation is seeded
 *   with the parent's completed turns; this says nothing about tool, service,
 *   scope, or authority inheritance.
 * @returns the tool `description` and the `prompt` parameter description.
 */
function providerWording(inheritsConversation: boolean): { description: string; promptDescription: string } {
  if (inheritsConversation) {
    return {
      description:
        'Delegate a task to a subagent that inherits this conversation: seeded with all '
        + 'completed turns so far (it does not see the current in-flight turn). Use for follow-up analysis, '
        + 'review, or continuation building on prior turns without consuming this conversation\'s context. '
        + 'It returns only its final result, not intermediate steps.',
      promptDescription:
        'The task for the subagent. It already sees this conversation\'s completed turns, but not the current in-flight turn. '
        + 'Explicitly include this turn\'s requirements and corrections, task boundaries, and expected results and evidence; '
        + 'refer to completed turns for facts already available there.',
    }
  }
  return {
    description:
      'Delegate a self-contained task to a subagent (works in its own context) '
      + 'to offload focused research, scoped implementation, or analysis without consuming this conversation\'s context. '
      + 'It returns only its final result, not intermediate steps.',
    promptDescription:
      'The complete, self-contained task for the subagent. It does not share this conversation\'s context, '
      + 'so include the task objective, necessary facts, current constraints and corrections, task boundaries, '
      + 'and expected results and evidence.',
  }
}

/**
 * Install one delegation-tool composition.
 * Standing preset choices are validated for each Agent before its tool is installed.
 * @param ctx - Context that owns the registrations.
 * @param config - delegation-tool configuration.
 * @param session - unpublished Session supplied by a direct Agent setup; omit for a standing composition.
 */
export async function apply(ctx: Context, config: Config, session?: Session): Promise<void> {
  for (const field of ['persona', 'toolFilter']) {
    if (Object.hasOwn(config, field)) {
      throw new Error(`tool-subagent: ${field} is no longer supported; configure persona and tool plugins in an Agent Preset and select it with agentPreset (spawn only)`)
    }
  }
  const presets = new SubagentPresetSelection(config)
  if (presets.configured && ctx.get('agentPresets') === undefined) {
    throw new Error('tool-subagent: agent preset selection requires the agent-presets service')
  }
  // Direct apply() bypasses Schemastery's numeric constraints. A direct-apply
  // omission stays capless (the schema default only runs through the loader).
  if (config.maxDepth !== 'provider-managed') assertSubagentMaxDepth(config.maxDepth)
  assertSubagentMaxSteps(config.maxSteps)
  assertSubagentMaxIdenticalToolRepeats(config.maxIdenticalToolRepeats)
  assertValidTierRoutes(config.tierRoutes)
  const toolName = config.toolName ?? 'subagent'

  const modelSelectionCapable = config.modelSelectionSettings === true
  const tierRoutingEnabled = config.costTierRouting === true || config.tierRoutes !== undefined
  ctx.sessionProjections.register(subagentModelSelectionProjectionDefinition)

  const assertSubagentProviderConfiguration = (subagentProvider: SubagentProvider): void => {
    presets.assertProvider(subagentProvider)
    if (ctx.subagents.resolveMaxDepth(config.maxDepth) !== undefined && !subagentProvider.capabilities.depthLimit) {
      throw new Error(
        `tool-subagent: provider "${subagentProvider.name}" cannot enforce maxDepth (no depthLimit capability) — `
        + 'set maxDepth: \'provider-managed\' to leave the recursion budget to the provider',
      )
    }
    if (config.agentOptions !== undefined && !subagentProvider.capabilities.agentOptions) {
      throw new Error(
        `tool-subagent: provider "${subagentProvider.name}" does not support child agentOptions`,
      )
    }
    if (modelSelectionCapable && !subagentProvider.capabilities.agentOptions) {
      throw new Error(
        `tool-subagent: provider "${subagentProvider.name}" does not support child model selection`,
      )
    }
    if (tierRoutingEnabled && !subagentProvider.capabilities.agentOptions) {
      throw new Error(
        `tool-subagent: provider "${subagentProvider.name}" does not support child cost-tier routing`,
      )
    }

  }

  // Validate provider-owned config outside the optional LLM binding so an
  // invalid provider always rejects its registration or this plugin's load.
  ctx.on('subagent/provider-added', (subagentProvider) => {
    if (subagentProvider.name === config.provider) assertSubagentProviderConfiguration(subagentProvider)
  })
  const initialProvider = ctx.subagents.getProvider(config.provider)
  if (initialProvider !== undefined) assertSubagentProviderConfiguration(initialProvider)

  const install = (
    runtimeCtx: Context,
    modelSelectionPolicy: ModelSelectionPolicy | undefined,
    scopeBinding?: { session: Session; scope: ScopeKey; settings: SubagentModelSelectionConfig },
  ): void => {
    const modelSelectionEnabled = modelSelectionPolicy !== undefined
    if (modelSelectionPolicy !== undefined) registerListSubagentModels(runtimeCtx, modelSelectionPolicy)
    // Load order and HMR replacement can change provider availability while
    // this fiber remains active.
    let mounted: { subagentProvider: SubagentProvider; definition: ToolDefinition; disposeTool: () => void } | undefined
    const mount = (subagentProvider: SubagentProvider): void => {
      assertSubagentProviderConfiguration(subagentProvider)
      const wording = providerWording(subagentProvider.inheritsParentContext)
      const providerRouteDefaults = subagentProvider.agentRouteDefaults
      const selectionDescription = providerRouteDefaults !== undefined
        ? ' Child LLM selection is optional: omit `provider`, `model`, and `reasoning_effort` to use child defaults and this provider\'s route defaults, or call `list_subagent_models` first and pass `provider` + `model` together (unspecified effort uses the model default).'
        : ' Child LLM selection is optional: omit `provider`, `model`, and `reasoning_effort` to use child defaults or inherit parent values, or call `list_subagent_models` first and pass `provider` + `model` together (unspecified effort uses the model default).'
      const choiceDescription = !modelSelectionEnabled
        ? ''
        : selectionDescription
          + (subagentProvider.inheritsParentContext
            ? ' Changing the route can prevent provider-side reuse of the inherited conversation prefix.'
            : '')
      const definition = defineTool({
        name: toolName,
        planAccess: 'delegation',
        description: wording.description
          + ' Starts a managed subagent and immediately returns its id; the runtime notifies you on completion.'
          + (subagentProvider.prepareContinuable !== undefined
            ? ' Use `send_message` to receive results, steer it while running, or continue it after completion.'
            : ' Completion includes its final answer; follow-up messages are not supported.')
          + choiceDescription,
        parameters: {
          cwd: {
            type: 'string',
            description: 'Initial working directory (relative paths resolve from yours; omitted inherits it). Independent thereafter.',
          },
          description: {
            type: 'string',
            required: true,
            description: 'Short (3-5 word) display label for the delegated task.',
          },
          prompt: {
            type: 'string',
            required: true,
            description: wording.promptDescription,
          },
          ...presets.choices === undefined ? {} : {
            agent_preset: {
              type: 'string' as const,
              enum: [...presets.choices],
              description: presets.description,
            },
          },
          ...tierRoutingEnabled ? {
            tier: {
              type: 'string' as const,
              enum: [...SUBAGENT_COST_TIERS],
              description:
                'Optional cost tier: "light" for read-only search/extraction, "standard" for scoped implementation, '
                + '"heavy" for complex debugging/blind review. Omit for default route.',
            },
          } : {},
          ...modelSelectionEnabled ? {
            provider: {
              type: 'string' as const,
              description: providerRouteDefaults !== undefined
                ? 'LLM provider route for the child. Supply together with model; omit both to use configured child defaults or this provider\'s route defaults.'
                : 'LLM provider route for the child. Supply together with model; omit both to use configured child defaults or inherit the parent route.',
            },
            model: {
              type: 'string' as const,
              description: providerRouteDefaults !== undefined
                ? 'Model id interpreted by provider. Supply together with provider; omit both to use configured child defaults or this provider\'s route defaults.'
                : 'Model id interpreted by provider. Supply together with provider; omit both to use configured child defaults or inherit the parent route.',
            },
            reasoning_effort: {
              type: 'string' as const,
              description: providerRouteDefaults !== undefined
                ? 'Adapter-owned reasoning effort for the effective child route. Omit to use a compatible configured effort or the selected model\'s default.'
                : 'Adapter-owned reasoning effort for the effective child route. Omit to inherit a compatible configured/parent effort or use a newly selected model\'s default.',
            },
          } : {},

        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', required: true, const: 'activation' },
              subagentId: { type: 'string', required: true },
            },
          },
          render: (_args, value) => [{ type: 'text', text: `started subagent ${value.subagentId}` }],
        },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          const parent = exec.agent
          if (!parent) {
            // Non-agent callers provide no parent for delegation ownership.
            throw new Error('subagent tool requires a calling agent (exec.agent was undefined)')
          }

          const agentPreset = presets.resolve(args as PresetSelectionRequest)
          const tier = resolveDelegationTier(args as DelegationTierRequest, tierRoutingEnabled)
          const modelRequest = args as DelegationModelRequest
          const parentOptions = parentAgentOptionsForDelegation(parent)
          let requestedChildAgentOptions: AgentOptions | undefined
          let tierBaseline: AgentOptions | undefined
          let tierCanClampEffort = false
          if (tier === undefined) {
            const hasExplicitOrConfiguredRoute = hasDelegationModelRequest(modelRequest)
              || hasConfiguredLlmSelection(config.agentOptions)
            const configuredChildAgentOptions = hasExplicitOrConfiguredRoute && providerRouteDefaults !== undefined
              ? { ...providerRouteDefaults, ...config.agentOptions }
              : config.agentOptions
            requestedChildAgentOptions = requestedAgentOptions(
              parentOptions,
              configuredChildAgentOptions,
              modelRequest,
              modelSelectionEnabled,
            )
          } else {
            const baseline = tierBaselineAgentOptions(parentOptions, providerRouteDefaults, config.agentOptions)
            tierBaseline = baseline
            const tierResolved = resolveTierAgentOptions(baseline, tier, config.tierRoutes)
            requestedChildAgentOptions = requestedAgentOptions(
              parentOptions,
              tierResolved,
              modelRequest,
              modelSelectionEnabled,
            )
            const explicitCallerRouteChangeWithoutEffort = modelRequest.provider !== undefined
              && modelRequest.reasoning_effort === undefined
            tierCanClampEffort = (tier === 'light' || tier === 'standard')
              && modelRequest.reasoning_effort === undefined
              && !explicitCallerRouteChangeWithoutEffort
              && config.tierRoutes?.[tier]?.reasoningEffort === undefined
              && (config.agentOptions?.reasoningEffort === undefined
                || tierResolved.reasoningEffort !== config.agentOptions.reasoningEffort)
          }
          assertAllowedModelSelection(
            modelSelectionPolicy,
            parentOptions,
            requestedChildAgentOptions,
            modelRequest,
            tier !== undefined,
          )
          const requiresRoutePreflight = hasDelegationModelRequest(modelRequest)
            || hasConfiguredLlmSelection(requestedChildAgentOptions)
            || (tier === undefined && hasConfiguredLlmSelection(config.agentOptions))
          if (requiresRoutePreflight) {
            const llm = runtimeCtx.get('llm')
            if (llm === undefined) {
              throw new Error('cannot resolve the selected child LLM route because the `llm` service is unavailable')
            }
            const effectiveProvider = requestedChildAgentOptions?.provider ?? parentOptions.provider
            const effectiveModel = requestedChildAgentOptions?.model ?? parentOptions.model
            let resolvedSupportedEfforts: readonly { readonly id: ReasoningEffortId }[] | undefined
            if (
              tier !== undefined
              && tierBaseline !== undefined
              && tierCanClampEffort
              && effectiveProvider !== undefined
              && effectiveModel !== undefined
            ) {
              const modelInfo = await llm.resolveModelInfo(effectiveProvider, effectiveModel, exec.signal)
              resolvedSupportedEfforts = modelInfo.reasoning?.efforts ?? []
              const clampedTierResolved = resolveTierAgentOptions(
                tierBaseline,
                tier,
                config.tierRoutes,
                resolvedSupportedEfforts,
              )
              requestedChildAgentOptions = requestedAgentOptions(
                parentOptions,
                clampedTierResolved,
                modelRequest,
                modelSelectionEnabled,
              )
            }
            const inheritParentEffort = providerRouteDefaults === undefined
              && !(tierCanClampEffort && requestedChildAgentOptions?.reasoningEffort === undefined)
            try {
              await preflightChildLlmRoute(
                llm,
                parentOptions,
                requestedChildAgentOptions,
                exec.signal,
                inheritParentEffort,
              )
            } catch (error: unknown) {
              if (
                tier !== undefined
                && tierBaseline !== undefined
                && tierCanClampEffort
                && effectiveProvider !== undefined
                && effectiveModel !== undefined
                && error instanceof LlmError
                && error.code === 'UNSUPPORTED_REASONING_EFFORT'
              ) {
                const rejectedEffort = requestedChildAgentOptions?.reasoningEffort
                const baseEfforts = resolvedSupportedEfforts
                  ?? (await llm.resolveModelInfo(effectiveProvider, effectiveModel, exec.signal)).reasoning?.efforts
                  ?? []
                const filteredEfforts = rejectedEffort === undefined
                  ? baseEfforts
                  : baseEfforts.filter(effort => effort.id !== rejectedEffort)
                const clampedTierResolved = resolveTierAgentOptions(
                  tierBaseline,
                  tier,
                  config.tierRoutes,
                  filteredEfforts,
                )
                requestedChildAgentOptions = requestedAgentOptions(
                  parentOptions,
                  clampedTierResolved,
                  modelRequest,
                  modelSelectionEnabled,
                )
                const retryInheritParentEffort = providerRouteDefaults === undefined
                  && requestedChildAgentOptions?.reasoningEffort !== undefined
                await preflightChildLlmRoute(
                  llm,
                  parentOptions,
                  requestedChildAgentOptions,
                  exec.signal,
                  retryInheritParentEffort,
                )
              } else {
                throw error
              }
            }
            if (runtimeCtx.subagents.getProvider(config.provider) !== subagentProvider) {
              throw new Error(`subagent provider "${config.provider}" changed while resolving the child LLM route; retry the delegation`)
            }
          }
          exec.signal.throwIfAborted()
          const maxDepth = runtimeCtx.subagents.resolveMaxDepth(config.maxDepth)
          const tierSteps = defaultMaxStepsForTier(tier)
          const maxSteps = config.maxSteps !== undefined && tierSteps !== undefined
            ? Math.min(config.maxSteps, tierSteps)
            : (config.maxSteps ?? tierSteps)
          const maxIdenticalToolRepeats = config.maxIdenticalToolRepeats
          const request = {
            ...args.cwd === undefined ? {} : { cwd: args.cwd },
            prompt: [{ type: 'text', text: args.prompt }] as ContentBlock[],
            parent,
            ...agentPreset === undefined ? {} : { agentPreset },
            ...requestedChildAgentOptions !== undefined ? { agentOptions: requestedChildAgentOptions } : {},
            ...maxDepth !== undefined ? { maxDepth } : {},
            ...maxSteps !== undefined ? { maxSteps } : {},
            ...maxIdenticalToolRepeats !== undefined ? { maxIdenticalToolRepeats } : {},
          }

          const started = await runtimeCtx.subagents.startActivation({
            provider: config.provider,
            label: args.description,
            request,
            signal: exec.signal,
            delivery: 'parent',
          })
          return { kind: 'activation' as const, subagentId: started.childId }
        },
      })
      const disposeTool = runtimeCtx.effect(() => {
        const unregister = runtimeCtx.tools.register(definition)
        let unregisterSelection: (() => void) | undefined
        let unregisterPlanning: (() => void) | undefined
        try {
          unregisterPlanning = registerPlanningDelegation(definition, () =>
            runtimeCtx.subagents.supportsReadOnlyPlanning(subagentProvider))
          if (scopeBinding !== undefined && modelSelectionPolicy !== undefined) {
            unregisterSelection = scopeBinding.settings.registerScopedSelection(
              runtimeCtx, scopeBinding.session, scopeBinding.scope, definition, modelSelectionPolicy,
            )
          }
          delegationTools.add(definition)
        } catch (error: unknown) {
          unregisterPlanning?.()
          unregister()
          throw error
        }
        return () => {
          delegationTools.delete(definition)
          unregisterPlanning()
          unregisterSelection?.()
          unregister()
        }
      })
      // oxlint-disable-next-line typescript/no-misused-promises -- Tool and guidance disposal are synchronous.
      mounted = { subagentProvider, definition, disposeTool }
    }

    // Register listeners before checking presence so no synchronous change is missed.
    runtimeCtx.on('subagent/provider-added', (subagentProvider) => {
      if (subagentProvider.name === config.provider && mounted === undefined) mount(subagentProvider)
    })
    runtimeCtx.on('subagent/provider-removed', (name) => {
      if (name !== config.provider || mounted === undefined) return
      mounted.disposeTool()
      mounted = undefined
    })
    const present = runtimeCtx.subagents.getProvider(config.provider)
    if (present !== undefined) {
      mount(present)
    } else {
      // A backend fiber may activate later; a misspelled provider remains visible in this log.
      runtimeCtx.logger.info(`subagent provider "${config.provider}" not registered yet; the "${config.toolName ?? 'subagent'}" tool will register when it appears`)
    }
    runtimeCtx.systemPrompt.section({
      name: `tool:${toolName}`,
      order: runtimeCtx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
      text: (context) => {
        if (mounted === undefined) return ''
        const visible = [...delegationTools]
          .filter(tool => runtimeCtx.tools.get(tool.name, context.scope) === tool)
          .map(tool => tool.name)
          .sort()
        if (visible[0] !== toolName) return ''
        const names = visible.map(name => `\`${name}\``).join(' or ')
        return `Start independent delegations with ${names} only when the current task and applicable policies permit delegation and the work is suitable.`
          + ' Send independent tasks together in one assistant message, continue independent authorized work while they run, '
          + 'and verify returned evidence before using the results.'
      },
    })
    runtimeCtx.systemPrompt.context({
      name: `tool:${toolName}:depth`,
      order: runtimeCtx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
      text: (context) => {
        if (context.agent === undefined || mounted === undefined
          || runtimeCtx.tools.get(toolName, context.scope) !== mounted.definition) return ''
        const maxDepth = runtimeCtx.subagents.resolveMaxDepth(config.maxDepth)
        if (maxDepth === undefined) return ''
        const depth = delegationDepthOf(context.agent)
        if (depth < maxDepth) return ''
        return `Delegation depth for \`${toolName}\`: current ${depth}, maximum ${maxDepth}, remaining levels 0.`
          + ` Do not call \`${toolName}\` at this depth; carry out the work directly.`
      },
    })
  }

  const compositionScope = scopeOf(ctx)
  if (presets.configured && (session !== undefined || compositionScope === undefined)) await presets.validate(ctx)

  if (!modelSelectionCapable && (!presets.configured || session !== undefined || compositionScope === undefined)) {
    install(ctx, undefined)
    return
  }

  const settings = ctx.get('subagentModelSelection')
  if (modelSelectionCapable && settings === undefined) {
    throw new Error(
      'tool-subagent: `modelSelectionSettings` requires '
      + '@deepseek-ai/dsh-tool-subagent/model-selection-settings in the Host scope',
    )
  }
  const selectForSession = (target: Session): ModelSelectionPolicy | undefined => {
    if (!modelSelectionCapable || settings === undefined) return undefined
    const freshSession = target.firstLiveSeq === 0
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      && target.eventAt(SessionSeq(0))?.type !== 'session/end-seed'
    let allowedModels = subagentModelSelectionPolicy(ctx.sessionProjections, target)
    if (allowedModels === undefined) {
      const parentId = target.header.origin === 'subagent'
        ? target.header.parentSession
        : undefined
      if (parentId !== undefined) {
        const sessions = ctx.get('sessions')
        if (sessions === undefined) {
          throw new Error('tool-subagent: child model-selection inheritance requires the Session registry')
        }
        const parent = sessions.get(parentId)
        allowedModels = parent === undefined
          ? undefined
          : subagentModelSelectionPolicy(ctx.sessionProjections, parent)
      } else if (freshSession) {
        const current = settings.current()
        allowedModels = current.enabled ? current.allowedModels : undefined
      }
    }
    if (allowedModels !== undefined) {
      recordSubagentModelSelection(ctx.sessionProjections, target, allowedModels)
    }
    return allowedModels === undefined ? undefined : { routes: allowedModels }
  }

  if (session !== undefined) {
    install(ctx, selectForSession(session), settings === undefined || compositionScope === undefined
      ? undefined
      : { session, scope: compositionScope, settings })
    return
  }

  if (compositionScope === undefined) {
    throw new Error('tool-subagent: standing `modelSelectionSettings` requires a scoped preset Context')
  }
  const agents = ctx.get('agents')
  /* v8 ignore next -- shipped preset compositions always include the Agent registry. */
  if (agents === undefined) throw new Error('tool-subagent: standing `modelSelectionSettings` requires the Agent registry')
  const ownerScope = compositionScope
  const scopedInstalls = new WeakMap<Agent, ReturnType<Context['inject']>>()
  const installing = new WeakSet<Agent>()
  const belongsToComposition = (candidate: Agent): boolean =>
    scopeChainOf(scopeOf(candidate.ctx)).includes(compositionScope)
  const installScoped = (candidate: Agent): ReturnType<Context['inject']> | undefined => {
    const existing = scopedInstalls.get(candidate)
    if (existing !== undefined) return existing
    if (installing.has(candidate)) return
    // Reserve before the injected fiber runs: tool registration emits
    // `tools/change` synchronously, which re-enters the reconciliation below.
    installing.add(candidate)
    let fiber: ReturnType<Context['inject']>
    try {
      const policy = selectForSession(candidate.session)
      fiber = candidate.ctx.inject(['tools', 'subagents', 'systemPrompt'], async (runtimeCtx) => {
        if (presets.configured) await presets.validate(ctx)
        install(runtimeCtx, policy, settings === undefined
          ? undefined
          : { session: candidate.session, scope: ownerScope, settings })
      })
    } finally {
      installing.delete(candidate)
    }
    scopedInstalls.set(candidate, fiber)
    return fiber
  }
  const removeScoped = (candidate: Agent): void => {
    const fiber = scopedInstalls.get(candidate)
    if (fiber === undefined) return
    scopedInstalls.delete(candidate)
    /* v8 ignore next 3 -- Cordis Fiber disposal contains registration cleanup failures; this is the final diagnostic sink. */
    void fiber.dispose().catch((error: unknown) => {
      ctx.logger.warn(`tool-subagent: failed to remove recomposed Agent "${candidate.id}" definitions: ${String(error)}`)
    })
  }
  const reconcileComposedAgents = (): void => {
    for (const candidate of agents.list()) {
      if (belongsToComposition(candidate)) installScoped(candidate)
      else removeScoped(candidate)
    }
  }
  // The preset-scoped listener admits descendant Agents and installs the
  // sampled tool definition in each Agent's own scope, so a later settings
  // change cannot mutate a live session.
  ctx.on('agent/created', async ({ agent: created }) => {
    await installScoped(created)
  })
  ctx.on('agent/disposed', ({ agent: disposed }) => { removeScoped(disposed) })
  // Reparenting an Agent between standing presets changes its inherited tool
  // set and emits `tools/change`; reconcile the Agent-owned override with the
  // new ancestry. Other registry changes are idempotent no-ops here.
  ctx.on('tools/change', reconcileComposedAgents)
  reconcileComposedAgents()
}
