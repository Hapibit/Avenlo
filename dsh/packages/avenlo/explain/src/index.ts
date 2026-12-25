/**
 * Avenlo interactive explanation widget Host plugin (`@deepseek-ai/dsh-avenlo-explain`).
 * Registers `avenlo_explain_widget` on root Agents and stores offline HTML cards in `tool/result` metadata.
 * @module @deepseek-ai/dsh-avenlo-explain
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { peekPtcRuntime, READONLY_PTC_TOOL_NAME, registerReadonlyPtcTool, supportsFullReadonlySandbox } from './readonly-ptc.ts'
import { installExplainSelfRepair } from './self-repair.ts'
import { registerExplainTools } from './tools.ts'
import { DEFAULT_MAX_WIDGET_BYTES } from './types.ts'
import type { ExplainLimits } from './types.ts'
import { ExplainWidgetPatchStore } from './widget-patch-store.ts'

export {
  MAX_READONLY_PTC_CODE_BYTES,
  MAX_READONLY_PTC_OUTPUT_BYTES,
  MAX_READONLY_PTC_TOOL_CALLS,
  READONLY_PTC_EXCLUDED_TOOLS,
  READONLY_PTC_TIMEOUT_MS,
  READONLY_PTC_TOOL_NAME,
  collectReadonlyTools,
  peekPtcRuntime,
  registerReadonlyPtcTool,
  supportsFullReadonlySandbox,
  truncateUtf8Bytes,
} from './readonly-ptc.ts'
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
export { prepareExplainWidgetMeta } from './sanitize.ts'
export {
  EXPLAIN_SELF_REPAIR_SOURCE_KIND,
  MAX_STEERS_PER_TURN,
  MIN_PASTED_MARKUP_CHARS,
  createExplainSelfRepairMessage,
  emptyExplainTurnFacts,
  findPastedInteractiveHtmlFence,
  findPromisedExplainCard,
  installExplainSelfRepair,
  planExplainRepairs,
} from './self-repair.ts'
export type {
  ExplainRepairKind,
  ExplainRepairPlan,
  ExplainTurnFacts,
} from './self-repair.ts'
export { registerExplainTools } from './tools.ts'
export {
  ExplainWidgetPatchStore,
  MAX_TRACKED_SESSIONS,
  MAX_WIDGETS_PER_SESSION,
  STOP_AFTER,
  applyExplainHtmlPatch,
  classifyExplainFailure,
  extractExplainWidgetsFromSessionEvents,
  formatCircuitBreakerNotice,
} from './widget-patch-store.ts'
export type {
  ExplainFailureCategory,
  ExplainFailureRecord,
  StoredExplainWidget,
} from './widget-patch-store.ts'
export {
  ToolCallReliabilityTracker,
  buildCompactSchemaSkeleton,
  classifyToolErrorKind,
  compactKey,
  diagnoseMalformedJsonArgs,
  diagnoseToolArgumentsAgainstSchema,
  enrichInvalidToolArgsContent,
  findClosestEnumValue,
  findClosestParameterName,
} from './tool-call-diagnostics.ts'
export type {
  ToolCallErrorKind,
  ToolCallFailureDiagnosis,
  ToolCallReliabilitySnapshot,
} from './tool-call-diagnostics.ts'
export {
  AVENLO_TOOLS_SEARCH_NAME,
  AvenloToolDeferralConfigSchema,
  DEFAULT_EAGER_AVENLO_TOOLS,
  DEFAULT_EAGER_INHERITED_TOOLS,
  DEFAULT_PREWARM_TTL_TURNS,
  DEFERRED_TOOL_CATEGORIES,
  default as AvenloToolDeferralService,
  clearToolSearchIndexCache,
  detectPlainLanguageToolPrewarm,
  getToolSearchIndexCacheStats,
  measureToolDeferralSavings,
  searchDeferredTools,
  tokenizeToolSearchText,
} from './tool-deferral.ts'
export type {
  AvenloToolDeferralConfig,
  AvenloToolDeferralContract,
  DeferredReadonlyToolDescriptor,
  DeferredToolRegisterOptions,
  DeferredToolSearchHit,
  IndexedDeferredTool,
  ToolDeferralSavingsReport,
  ToolUpdateMode,
} from './tool-deferral.ts'
export {
  DEFAULT_MAX_WIDGET_BYTES,
  EXPLAIN_META_KIND,
  EXPLAIN_TOOL_NAME,
  EXPLAIN_WIDGET_ACTIONS,
  MAX_PREFERRED_HEIGHT,
  MIN_PREFERRED_HEIGHT,
} from './types.ts'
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

function mountOnRootAgents(
  scope: Pick<Context, 'agents' | 'on' | 'effect'>,
  register: (agent: Agent) => () => void,
  onDisposed?: (agent: Agent) => void,
): void {
  const installed = new Map<Agent, () => void>()
  const install = (agent: Agent): void => {
    if (installed.has(agent)) return
    if (!scope.agents.roots().includes(agent) || agent.session.header.origin === 'subagent') return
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
 * Mount `avenlo_explain_widget` on all live and newly created root Agents.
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
  installExplainSelfRepair(ctx, lifetime.signal)

  await ctx.inject(['agents', 'tools'], (scope) => {
    mountOnRootAgents(
      scope,
      agent => registerExplainTools(agent, maxWidgetBytes, lifetime.signal, patchStore),
      (agent) => { patchStore.clearSession(String(agent.session.id)) },
    )
  })

  let loggedReadonlyPtcSkip = false
  const mountReadonlyPtc = ctx.inject(['agents', 'tools', 'ptcRuntime' as keyof Context], async (scope) => {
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
    mountOnRootAgents(scope, agent => registerReadonlyPtcTool(agent, scope, lifetime.signal))
  })
  if (peekPtcRuntime(ctx)?.supportsStrictReadOnlyProcess === true) {
    await mountReadonlyPtc
  }
}

/** Cordis plugin definition for `@deepseek-ai/dsh-avenlo-explain`. */
export default { name, Config, apply }
