/** Host-owned opt-in setting for model-selectable subagent delegation. */
import type { Volatile } from '@deepseek-ai/cordis'

import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { scopeChainOf, scopeOf } from '@deepseek-ai/dsh-scope'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import {
  AllowedModelRouteSchema,
  assertAllowedModelSelection,
  assertAllowedModelRoutes,
  preflightChildLlmRoute,
  requestedAgentOptions,
  type AllowedModelRoute,
  type DelegationModelRequest,
  type ModelSelectionPolicy,
} from './model-selection.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** User preference sampled when a new Session receives delegation tools. */
    subagentModelSelection: SubagentModelSelectionConfig
  }
}

/** Stored user preference; the shipped composition defaults it off. */
export interface SubagentModelSelectionSettings {
  /** Whether newly composed top-level Sessions receive model selection. */
  enabled: boolean
  /** Exact child LLM routes offered to newly composed top-level Sessions. */
  allowedModels: AllowedModelRoute[]
}

/** Optional deployment base for the preference. */
export interface Config {
  /** Initial enabled state inherited when the user document does not override it. */
  enabled: Volatile<boolean>
  /** Initial route list inherited when the user document does not override it. */
  allowedModels: Volatile<AllowedModelRoute[]>
}

interface ScopedModelSelection {
  readonly compositionScope: ScopeKey
  readonly definition: ToolDefinition
  readonly policy: ModelSelectionPolicy
}

/** A Session's explicit child-model authority captured for one workflow. */
export interface CapturedSubagentModelSelection {
  /**
   * Resolve and preflight one explicit model choice against the captured policy.
   * @param request - Model-facing provider and model fields.
   * @param parentOptions - Parent route at the child-start boundary.
   * @param defaults - Backend-owned route, or undefined when it inherits the parent.
   * @param llm - Live LLM runtime that validates the effective route.
   * @param signal - Cancellation for route preflight.
   * @returns The complete authorized child route.
   */
  select(
    request: DelegationModelRequest,
    parentOptions: AgentOptions,
    defaults: Readonly<{ provider: string; model: string }> | undefined,
    llm: LlmRuntime,
    signal: AbortSignal,
  ): Promise<AgentOptions>
}

/** Singleton settings owner read when delegation tools are composed for a Session. */
export class SubagentModelSelectionConfig extends Service {
  private readonly scopedSelections = new WeakMap<Session, Set<ScopedModelSelection>>()

  static Config = z.object({
    enabled: z.boolean().default(false).volatile(),
    allowedModels: z.array(AllowedModelRouteSchema).default([]).volatile(),
  })

  constructor(ctx: Context, private config: Config) {
    super(ctx, 'subagentModelSelection')
  }

  /**
   * Read a detached selection preference for the next eligible Session composition.
   * @returns the enabled state and exact allowed routes.
   */
  current(): SubagentModelSelectionSettings {
    const enabled = this.config.enabled.get()
    const allowedModels = this.config.allowedModels.get()
    assertAllowedModelRoutes(allowedModels)
    if (enabled && allowedModels.length === 0) {
      throw new Error('enabled subagent model selection requires at least one allowed model')
    }
    return { enabled, allowedModels: allowedModels.map(route => ({ ...route })) }
  }

  /**
   * Bind the policy of one installed delegation tool to its Session and composition.
   * @param ctx - Context that owns the registration lifetime.
   * @param session - Exact Session whose tool received this policy.
   * @param compositionScope - Scope that installed the tool.
   * @param definition - Installed tool identity, checked against the caller's view.
   * @param policy - Policy sampled when the Session's tool was installed.
   * @returns The disposer that removes the scoped authority.
   */
  registerScopedSelection(
    ctx: Context,
    session: Session,
    compositionScope: ScopeKey,
    definition: ToolDefinition,
    policy: ModelSelectionPolicy,
  ): () => void {
    const binding: ScopedModelSelection = {
      compositionScope,
      definition,
      policy: { routes: policy.routes.map(route => ({ ...route })) },
    }
    const dispose = ctx.effect(() => {
      let selections = this.scopedSelections.get(session)
      if (selections === undefined) {
        selections = new Set()
        this.scopedSelections.set(session, selections)
      }
      selections.add(binding)
      const owned = selections
      return () => {
        owned.delete(binding)
        if (owned.size === 0) this.scopedSelections.delete(session)
      }
    }, 'subagent-model-selection: scoped authority')
    // oxlint-disable-next-line typescript/no-misused-promises -- This effect has synchronous cleanup.
    return dispose
  }

  /**
   * Capture the current Agent's installed policy without sampling new settings.
   * @param agent - Exact Agent and Session starting the workflow.
   * @returns A detached authority, or undefined when no matching tool is visible.
   */
  captureFor(agent: Agent): CapturedSubagentModelSelection | undefined {
    const tools = agent.ctx.get('tools')
    if (tools === undefined) return undefined
    const chain = scopeChainOf(scopeOf(agent.ctx))
    const bindings = [...this.scopedSelections.get(agent.session) ?? []].filter(binding =>
      chain.includes(binding.compositionScope)
      && tools.get(binding.definition.name, agent) === binding.definition)
    const first = bindings[0]
    if (first === undefined) return undefined
    const routes = first.policy.routes.map(route => ({ ...route }))
    if (bindings.some(binding => binding.policy.routes.length !== routes.length
      || binding.policy.routes.some((route, index) => {
        const proposed = routes[index]
        return proposed === undefined || route.provider !== proposed.provider || route.model !== proposed.model
      }))) {
      return undefined
    }
    const policy: ModelSelectionPolicy = { routes }
    return {
      async select(request, parentOptions, defaults, llm, signal) {
        const provider = request.provider ?? defaults?.provider ?? parentOptions.provider
        const model = request.model ?? defaults?.model ?? parentOptions.model
        if (provider === undefined || model === undefined) {
          throw new Error('cannot select child LLM values without an effective provider and model')
        }
        const normalized = { ...request, provider, model }
        const requested = requestedAgentOptions(parentOptions, defaults, normalized, true)
        if (requested === undefined) throw new Error('child model selection did not resolve Agent options')
        assertAllowedModelSelection(policy, parentOptions, requested, normalized)
        await preflightChildLlmRoute(llm, parentOptions, requested, signal, defaults === undefined)
        return requested
      },
    }
  }
}

export const name = 'subagent-model-selection-settings'
export default SubagentModelSelectionConfig
