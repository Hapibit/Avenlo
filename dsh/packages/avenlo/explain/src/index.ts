/**
 * Avenlo interactive explanation widget Host plugin (`@deepseek-ai/dsh-avenlo-explain`).
 * Registers `avenlo_explain_widget` on root Agents and stores offline HTML cards in `tool/result` metadata.
 * @module @deepseek-ai/dsh-avenlo-explain
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import {
  MAX_READONLY_PTC_CODE_BYTES,
  MAX_READONLY_PTC_OUTPUT_BYTES,
  MAX_READONLY_PTC_TOOL_CALLS,
  READONLY_PTC_EXCLUDED_TOOLS,
  READONLY_PTC_TIMEOUT_MS,
  READONLY_PTC_TOOL_NAME,
  collectReadonlyTools,
  peekPtcRuntime,
  registerReadonlyPtcTool,
  truncateUtf8Bytes,
} from './readonly-ptc.ts'
import type {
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
import { prepareExplainWidgetMeta } from './sanitize.ts'
import { registerExplainTools } from './tools.ts'
import {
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
import type {
  AvenloToolDeferralConfig,
  AvenloToolDeferralContract,
  DeferredReadonlyToolDescriptor,
  DeferredToolRegisterOptions,
  DeferredToolSearchHit,
  IndexedDeferredTool,
  ToolDeferralSavingsReport,
} from './tool-deferral.ts'
import {
  DEFAULT_MAX_WIDGET_BYTES,
  EXPLAIN_META_KIND,
  EXPLAIN_TOOL_NAME,
  MAX_PREFERRED_HEIGHT,
  MIN_PREFERRED_HEIGHT,
} from './types.ts'
import type { ExplainLimits, ExplainWidgetInput, ExplainWidgetMeta } from './types.ts'

export {
  AVENLO_TOOLS_SEARCH_NAME,
  AvenloToolDeferralConfigSchema,
  AvenloToolDeferralService,
  DEFAULT_EAGER_AVENLO_TOOLS,
  DEFAULT_EAGER_INHERITED_TOOLS,
  DEFAULT_PREWARM_TTL_TURNS,
  DEFERRED_TOOL_CATEGORIES,
  DEFAULT_MAX_WIDGET_BYTES,
  EXPLAIN_META_KIND,
  EXPLAIN_TOOL_NAME,
  MAX_PREFERRED_HEIGHT,
  MAX_READONLY_PTC_CODE_BYTES,
  MAX_READONLY_PTC_OUTPUT_BYTES,
  MAX_READONLY_PTC_TOOL_CALLS,
  MIN_PREFERRED_HEIGHT,
  READONLY_PTC_EXCLUDED_TOOLS,
  READONLY_PTC_TIMEOUT_MS,
  READONLY_PTC_TOOL_NAME,
  clearToolSearchIndexCache,
  collectReadonlyTools,
  detectPlainLanguageToolPrewarm,
  getToolSearchIndexCacheStats,
  measureToolDeferralSavings,
  peekPtcRuntime,
  prepareExplainWidgetMeta,
  registerExplainTools,
  registerReadonlyPtcTool,
  searchDeferredTools,
  tokenizeToolSearchText,
  truncateUtf8Bytes,
}
export type {
  AvenloToolDeferralConfig,
  AvenloToolDeferralContract,
  CollectedReadonlyTool,
  DeferredReadonlyToolDescriptor,
  DeferredToolRegisterOptions,
  DeferredToolSearchHit,
  ExplainLimits,
  ExplainWidgetInput,
  ExplainWidgetMeta,
  IndexedDeferredTool,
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
  ToolDeferralSavingsReport,
  Utf8TruncationResult,
}

/** Validated deployment configuration for `@deepseek-ai/dsh-avenlo-explain`. */
export interface Config extends ExplainLimits {}

/** Schemastery schema validating `@deepseek-ai/dsh-avenlo-explain` configuration fields. */
export const Config: z<Config> = z.object({
  maxWidgetBytes: z.number().step(1).min(4_096).max(512 * 1024).default(DEFAULT_MAX_WIDGET_BYTES),
})

/** Cordis plugin name. */
export const name = 'avenlo-explain'

/**
 * Mount `avenlo_explain_widget` on all live and newly created root Agents.
 * @param ctx - Host plugin fiber context.
 * @param config - Validated widget byte limit configuration.
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const lifetime = new AbortController()
  ctx.effect(() => () => {
    lifetime.abort(new Error('avenlo-explain disposed'))
  })

  const maxWidgetBytes = config.maxWidgetBytes ?? DEFAULT_MAX_WIDGET_BYTES

  await ctx.inject(['agents', 'tools'], (scope) => {
    const installed = new Map<Agent, () => void>()
    const install = (agent: Agent): void => {
      if (installed.has(agent)) return
      if (!scope.agents.roots().includes(agent) || agent.session.header.origin === 'subagent') return
      installed.set(agent, registerExplainTools(agent, maxWidgetBytes, lifetime.signal))
    }

    for (const agent of scope.agents.list()) install(agent)
    scope.on('agent/created', ({ agent }) => { install(agent) })
    scope.on('agent/disposed', ({ agent }) => {
      try {
        installed.get(agent)?.()
      } finally {
        installed.delete(agent)
      }
    })
    scope.effect(() => () => {
      for (const dispose of installed.values()) dispose()
      installed.clear()
    })
  })

  const mountReadonlyPtc = ctx.inject(['agents', 'tools', 'ptcRuntime' as keyof Context], (scope) => {
    if (peekPtcRuntime(scope) === undefined) return
    const installed = new Map<Agent, () => void>()
    const install = (agent: Agent): void => {
      if (installed.has(agent)) return
      if (!scope.agents.roots().includes(agent) || agent.session.header.origin === 'subagent') return
      installed.set(agent, registerReadonlyPtcTool(agent, scope, lifetime.signal))
    }

    for (const agent of scope.agents.list()) install(agent)
    scope.on('agent/created', ({ agent }) => { install(agent) })
    scope.on('agent/disposed', ({ agent }) => {
      try {
        installed.get(agent)?.()
      } finally {
        installed.delete(agent)
      }
    })
    scope.effect(() => () => {
      for (const dispose of installed.values()) dispose()
      installed.clear()
    })
  })
  if (peekPtcRuntime(ctx) !== undefined) {
    await mountReadonlyPtc
  }
}

/** Cordis plugin definition for `@deepseek-ai/dsh-avenlo-explain`. */
export default { name, Config, apply }
