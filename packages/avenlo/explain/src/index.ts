/**
 * Avenlo interactive explanation widget Host plugin (`@deepseek-ai/dsh-avenlo-explain`).
 * Registers `avenlo_explain_widget` on root Agents and stores offline HTML cards in `tool/result` metadata.
 * @module @deepseek-ai/dsh-avenlo-explain
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-system-prompt'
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
  default as AvenloToolDeferralService,
  measureToolDeferralSavings,
  searchDeferredTools,
  tokenizeToolSearchText,
} from './tool-deferral.ts'
import type {
  AvenloToolDeferralConfig,
  AvenloToolDeferralContract,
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
  collectReadonlyTools,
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

const INLINE_EXPLANATIONS_GUIDE = [
  '当讲解涉及多变量交互、状态流转、算法推演或公式直觉（且非极简直答场景）时，调用 avenlo_explain_widget 构建自包含（无外链/CDN）自由交互探索实验台（带默认参数、滑块/步进器）；禁止强行插入测验，仅在已获准记忆内构造类比并严禁臆测背景。',
  '容器自适应且禁写 height: 100vh; overflow-y: auto 内部滚动陷阱，配色遵循 --avenlo-explain-{fg,bg,surface,muted,border,primary,primary-fg} 与 [data-ds-dark-theme]，禁止在微件底部重复手写通用反馈或追问按钮；回传走 window.avenloExplain.{setState,fillPrompt,sendPrompt,reportReaction}（explored/aha/confused）与 window.avenloMath。',
].join('\n')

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

  ctx.inject(['systemPrompt'], (scope) => {
    scope.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const assembly = await next()
      if (!assembly.tools.some(tool => tool.name === EXPLAIN_TOOL_NAME)) return assembly
      if (assembly.sections.some(section => section.name === 'avenlo:inline-explanations')) return assembly
      const section = {
        name: 'avenlo:inline-explanations',
        interpolate: false,
        text: INLINE_EXPLANATIONS_GUIDE,
      }
      const nextSections = [...assembly.sections]
      const insertAt = nextSections.findIndex(
        item => item.name === 'avenlo:editable-graphs' || item.name === 'avenlo:voice-spoken',
      )
      if (insertAt === -1) nextSections.push(section)
      else nextSections.splice(insertAt, 0, section)
      return {
        ...assembly,
        sections: nextSections,
      }
    })
  })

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
