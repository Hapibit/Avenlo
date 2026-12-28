/**
 * Avenlo interactive explanation widget Host plugin (`@deepseek-ai/dsh-avenlo-explain`).
 * Registers `avenlo_explain_widget` (and strict read-only `avenlo_readonly_ptc` when supported)
 * synchronously on `chat`-preset root Agents, installs same-turn self-repair, and mounts pure
 * stateless 1-hop parameter diagnostics on `tools/post-execute`.
 * @module @deepseek-ai/dsh-avenlo-explain
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import {
  BATCH_READ_TOOL_NAME,
  BATCH_SEARCH_TOOL_NAME,
  CODE_OUTLINE_TOOL_NAME,
  HARNESS_BATCH_TOOL_NAMES,
  isHarnessBatchEligibleAgent,
  registerHarnessBatchTools,
} from './harness-batch-tools.ts'
import { peekPtcRuntime, READONLY_PTC_TOOL_NAME, registerReadonlyPtcTool, supportsFullReadonlySandbox } from './readonly-ptc.ts'
import { installExplainSelfRepair } from './self-repair.ts'
import { installToolCallDiagnostics } from './tool-call-diagnostics.ts'
import { registerExplainTools } from './tools.ts'
import { DEFAULT_MAX_WIDGET_BYTES } from './types.ts'
import type { ExplainLimits } from './types.ts'
import { ExplainWidgetPatchStore } from './widget-patch-store.ts'

export {
  BATCH_READ_TOOL_NAME,
  BATCH_SEARCH_TOOL_NAME,
  CODE_OUTLINE_TOOL_NAME,
  HARNESS_BATCH_TOOL_NAMES,
  isHarnessBatchEligibleAgent,
  registerHarnessBatchTools,
}
export type { HarnessBatchToolOutput } from './harness-batch-tools.ts'
export type {
  CollectedReadonlyTool,
  ReadonlyPtcBindingFunction,
  ReadonlyPtcBindingNamespace,
  ReadonlyPtcJsonValue,
  ReadonlyPtcOptions,
  ReadonlyPtcRunFailure,
  ReadonlyPtcRunRequest,
  ReadonlyPtcRunResult,
  ReadonlyPtcRunSandbox,
  ReadonlyPtcRunSpec,
  ReadonlyPtcRuntimeLike,
  ReadonlyPtcSandboxPolicy,
  ReadonlyPtcToolOutput,
  Utf8TruncationResult,
} from './readonly-ptc.ts'
export type {
  ExplainRepairKind,
  ExplainRepairPlan,
  ExplainTurnFacts,
} from './self-repair.ts'
export type {
  ExplainFailureCategory,
  ExplainFailureRecord,
  StoredExplainWidget,
} from './widget-patch-store.ts'
export type {
  ToolCallErrorKind,
  ToolCallFailureDiagnosis,
  ToolCallReliabilitySnapshot,
} from './tool-call-diagnostics.ts'
export type {
  DeferredToolCategory,
} from './tool-deferral-catalog.ts'
export type {
  DeferredToolSearchHit,
  IndexedDeferredTool,
  ToolDeferralSavingsReport,
} from './tool-deferral-search.ts'
export type {
  ExplainLimits,
  ExplainWidgetAction,
  ExplainWidgetInput,
  ExplainWidgetMeta,
} from './types.ts'

/** Validated deployment configuration for `@deepseek-ai/dsh-avenlo-explain`. */
export interface Config extends ExplainLimits {}

/** Schemastery schema validating `@deepseek-ai/dsh-avenlo-explain` configuration fields. */
export const Config: z<Config> = z.object({
  maxWidgetBytes: z.number().step(1).min(4_096).max(512 * 1024).default(DEFAULT_MAX_WIDGET_BYTES),
})

/** Cordis plugin name. */
export const name = 'avenlo-explain'

/** Static creation-time `agentPreset` gate: only non-subagent `chat` or `super-agent` preset root Agents receive explain tools. */
function isExplainChatRootAgent(agent: Agent): boolean {
  if (agent.session.header.origin === 'subagent') return false
  const agentPreset = agent.session.header.agentPreset ?? 'standard'
  return agentPreset === 'chat' || agentPreset === 'super-agent'
}

function mountOnMatchingAgents(
  scope: Pick<Context, 'agents' | 'on' | 'effect'>,
  predicate: (agent: Agent) => boolean,
  register: (agent: Agent) => () => void,
  onDisposed?: (agent: Agent) => void,
): void {
  const installed = new Map<Agent, () => void>()
  const install = (agent: Agent): void => {
    if (installed.has(agent)) return
    if (!predicate(agent)) return
    installed.set(agent, register(agent))
  }
  for (const agent of scope.agents.list()) install(agent)
  scope.on('agent/created', ({ agent }) => { install(agent) })
  scope.on('agent/disposed', ({ agent }) => {
    try {
      installed.get(agent)?.()
    } finally {
      installed.delete(agent)
      onDisposed?.(agent)
    }
  })
  scope.effect(() => () => {
    for (const dispose of installed.values()) dispose()
    installed.clear()
  })
}

function mountOnChatRootAgents(
  scope: Pick<Context, 'agents' | 'on' | 'effect'>,
  register: (agent: Agent) => () => void,
  onDisposed?: (agent: Agent) => void,
): void {
  mountOnMatchingAgents(scope, isExplainChatRootAgent, register, onDisposed)
}

interface SandboxStatusHandle {
  status(): {
    readonly backend?: unknown
    readonly runner?: unknown
    readonly provider?: unknown
    readonly enforcement?: unknown
  } | null | undefined
}

function isSandboxStatusHandle(value: unknown): value is SandboxStatusHandle {
  return typeof value === 'object' && value !== null && 'status' in value && typeof value.status === 'function'
}

interface OptionalServiceReader {
  get(name: string): unknown
}

function isOptionalServiceReader(value: unknown): value is OptionalServiceReader {
  return typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function'
}

function hasSandboxService(scope: Context): boolean {
  const raw: unknown = isOptionalServiceReader(scope) ? scope.get('sandbox') : undefined
  return typeof raw === 'object' && raw !== null
}

function describeReadonlySandboxSkipReason(scope: Context): string {
  const raw: unknown = isOptionalServiceReader(scope) ? scope.get('sandbox') : undefined
  if (isSandboxStatusHandle(raw)) {
    const status = raw.status()
    if (status !== null && status !== undefined) {
      const backend = status.backend ?? status.runner ?? status.provider
      const enforcement = status.enforcement
      const parts = [
        typeof backend === 'string' && backend.length > 0 ? `backend=${backend}` : undefined,
        typeof enforcement === 'string' && enforcement.length > 0 ? `enforcement=${enforcement}` : undefined,
      ].filter((part): part is string => part !== undefined)
      if (parts.length > 0) return `${parts.join(', ')}, platform=${process.platform}`
    }
  }
  return process.platform === 'win32'
    ? 'platform=win32 (partial windows-acl or non-full sandbox)'
    : `platform=${process.platform} (non-full sandbox)`
}

/**
 * Mount `avenlo_explain_widget` and strict read-only `avenlo_readonly_ptc` synchronously on
 * `chat`-preset root Agents, plus stateless `tools/post-execute` parameter diagnostics.
 * @param ctx - Host plugin fiber context.
 * @param config - Validated widget byte limit configuration.
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const lifetime = new AbortController()
  const patchStore = new ExplainWidgetPatchStore()
  ctx.effect(() => () => {
    lifetime.abort(new Error('avenlo-explain disposed'))
    patchStore.clearAll()
  })

  const maxWidgetBytes = config.maxWidgetBytes ?? DEFAULT_MAX_WIDGET_BYTES
  installToolCallDiagnostics(ctx, lifetime.signal)
  installExplainSelfRepair(ctx, lifetime.signal)

  await ctx.inject(['agents', 'tools'], (scope) => {
    mountOnChatRootAgents(
      scope,
      agent => registerExplainTools(agent, maxWidgetBytes, lifetime.signal, patchStore),
      (agent) => { patchStore.clearSession(String(agent.session.id)) },
    )
    mountOnMatchingAgents(
      scope,
      agent => isHarnessBatchEligibleAgent(agent, scope.agents),
      agent => registerHarnessBatchTools(agent, scope, lifetime.signal),
    )
  })

  let loggedReadonlyPtcSkip = false
  const mountReadonlyPtc = ctx.inject(['agents', 'tools', 'ptcRuntime' as keyof Context, 'sandbox' as keyof Context], async (scope) => {
    if (peekPtcRuntime(scope)?.supportsStrictReadOnlyProcess !== true) return
    if (!await supportsFullReadonlySandbox(scope, lifetime.signal)) {
      if (!loggedReadonlyPtcSkip && !lifetime.signal.aborted) {
        loggedReadonlyPtcSkip = true
        ctx.logger.info(
          'avenlo-explain: skipping %s (%s); requires a full read-only process sandbox (e.g., macOS Seatbelt or Linux bwrap); partial sandboxes such as Windows ACL (windows-acl) are intentionally unsupported',
          READONLY_PTC_TOOL_NAME,
          describeReadonlySandboxSkipReason(scope),
        )
      }
      return
    }
    if (lifetime.signal.aborted) return
    mountOnChatRootAgents(scope, agent => registerReadonlyPtcTool(agent, scope, lifetime.signal))
  })
  if (peekPtcRuntime(ctx)?.supportsStrictReadOnlyProcess === true && hasSandboxService(ctx)) {
    await mountReadonlyPtc
  }
}
