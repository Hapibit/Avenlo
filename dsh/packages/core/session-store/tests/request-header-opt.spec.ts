/** Optimization soundness and reference-identity tests for `headerEquals`. */

import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { callConfigEquals } from '@deepseek-ai/dsh-llm'
import type { ReasoningEffortId, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { EpochHeader } from '@deepseek-ai/dsh-session'
import { deepFreeze, isDeepFrozen } from '@deepseek-ai/dsh-util-values'
import { canonicalHeader, headerEquals } from '../src/request-header.ts'

const BASE_CONFIG = {
  provider: 'deepseek-official',
  model: 'deepseek-chat',
  maxTokens: 8192,
}

interface NestedParamProperties {
  path: { type: string; description: string }
  mode: { type: string; enum: string[] }
  options: {
    type: string
    properties: {
      limit: { type: string; minimum: number }
      strict: { type: string }
    }
  }
}

function makeTool(index: number, overrides?: Partial<ToolSchema>): ToolSchema {
  const properties: NestedParamProperties = {
    path: { type: 'string', description: `Target path for tool ${String(index)}` },
    mode: { type: 'string', enum: ['read', 'inspect', 'verify'] },
    options: {
      type: 'object',
      properties: {
        limit: { type: 'number', minimum: index },
        strict: { type: 'boolean' },
      },
    },
  }
  const base: ToolSchema = {
    name: `tool_${String(index)}`,
    description: `Synthetic tool schema #${String(index)}`,
    parameters: {
      type: 'object',
      properties,
      required: ['path', 'mode'],
    },
    ...(index % 10 === 0 ? { deferLoading: true as const } : {}),
  }
  return { ...base, ...overrides }
}

function makeTools(count: number): ToolSchema[] {
  return Array.from({ length: count }, (_, index) => makeTool(index))
}

/** Reference baseline matching the unoptimized `JSON.stringify` semantics. */
function baselineHeaderEquals(a: EpochHeader, b: EpochHeader): boolean {
  if (
    !callConfigEquals(a.config, b.config)
    || a.adapterDefaults?.reasoningEffort !== b.adapterDefaults?.reasoningEffort
    || a.adapterDefaults?.maxTokens !== b.adapterDefaults?.maxTokens
  ) return false
  const at = a.tools ?? []
  const bt = b.tools ?? []
  if (at.length !== bt.length) return false
  for (let i = 0; i < at.length; i += 1) {
    if (JSON.stringify(at[i]) !== JSON.stringify(bt[i])) return false
  }
  return true
}

describe('headerEquals optimization soundness', () => {
  it('matches JSON.stringify parity across equal and unequal 50-tool headers', () => {
    const frozenA = deepFreeze(canonicalHeader({ config: BASE_CONFIG, tools: makeTools(50) }))
    const frozenB = deepFreeze(canonicalHeader({ config: { ...BASE_CONFIG }, tools: makeTools(50) }))
    const mutableC = canonicalHeader({ config: { ...BASE_CONFIG }, tools: makeTools(50) })

    const swappedTools = makeTools(50)
    const first = swappedTools[0]
    const last = swappedTools[49]
    if (first === undefined || last === undefined) throw new Error('expected 50 synthetic tools')
    swappedTools[0] = last
    swappedTools[49] = first

    const diffParamTools = makeTools(50)
    const targetTool = diffParamTools[49]
    if (targetTool === undefined) throw new Error('expected tool 49')
    diffParamTools[49] = {
      ...targetTool,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Mutated nested description' },
          mode: { type: 'string', enum: ['read', 'inspect', 'verify'] },
        },
        required: ['path', 'mode'],
      },
    }

    const diffDeferTools = makeTools(50)
    const tool1 = diffDeferTools[1]
    if (tool1 === undefined) throw new Error('expected tool 1')
    diffDeferTools[1] = { ...tool1, deferLoading: true }

    const diffNameTools = makeTools(50)
    const tool2 = diffNameTools[2]
    if (tool2 === undefined) throw new Error('expected tool 2')
    diffNameTools[2] = { ...tool2, name: 'tool_2_renamed' }

    const diffDescTools = makeTools(50)
    const tool3 = diffDescTools[3]
    if (tool3 === undefined) throw new Error('expected tool 3')
    diffDescTools[3] = { ...tool3, description: 'changed description' }

    const cases: readonly [string, EpochHeader, EpochHeader, boolean][] = [
      ['distinct deep-frozen 50-tool equal headers', frozenA, frozenB, true],
      ['deep-frozen vs mutable equal 50-tool headers', frozenA, mutableC, true],
      ['different model config', frozenA, { ...frozenB, config: { ...BASE_CONFIG, model: 'deepseek-reasoner' } }, false],
      [
        'different reasoningEffort config',
        frozenA,
        { ...frozenB, config: { ...BASE_CONFIG, reasoningEffort: brandString<ReasoningEffortId>('high') } },
        false,
      ],
      ['different adapterDefaults', frozenA, { ...frozenB, adapterDefaults: { maxTokens: true } }, false],
      ['different tool count', frozenA, canonicalHeader({ config: BASE_CONFIG, tools: makeTools(49) }), false],
      ['swapped tool order', frozenA, deepFreeze(canonicalHeader({ config: BASE_CONFIG, tools: swappedTools })), false],
      ['different nested parameters', frozenA, deepFreeze(canonicalHeader({ config: BASE_CONFIG, tools: diffParamTools })), false],
      ['different deferLoading flag', frozenA, deepFreeze(canonicalHeader({ config: BASE_CONFIG, tools: diffDeferTools })), false],
      ['different tool name', frozenA, deepFreeze(canonicalHeader({ config: BASE_CONFIG, tools: diffNameTools })), false],
      ['different tool description', frozenA, deepFreeze(canonicalHeader({ config: BASE_CONFIG, tools: diffDescTools })), false],
      ['absent vs empty tools', { config: BASE_CONFIG }, { config: { ...BASE_CONFIG }, tools: [] }, true],
      ['empty vs absent tools', { config: BASE_CONFIG, tools: [] }, { config: { ...BASE_CONFIG } }, true],
      ['empty vs populated tools', { config: BASE_CONFIG, tools: [] }, frozenA, false],
      ['absent vs populated tools', { config: BASE_CONFIG }, frozenA, false],
    ]

    for (const [label, left, right, expected] of cases) {
      expect(baselineHeaderEquals(left, right), `baseline: ${label}`).toBe(expected)
      expect(headerEquals(left, right), `optimized: ${label}`).toBe(expected)
    }
  })

  it('memoizes serialization only for deep-frozen schemas and avoids repeat JSON.stringify calls', () => {
    const frozenA = deepFreeze(canonicalHeader({ config: BASE_CONFIG, tools: makeTools(50) }))
    const frozenB = deepFreeze(canonicalHeader({ config: { ...BASE_CONFIG }, tools: makeTools(50) }))
    const spy = vi.spyOn(JSON, 'stringify')
    onTestFinished(() => { spy.mockRestore() })

    expect(headerEquals(frozenA, frozenB)).toBe(true)
    expect(spy).toHaveBeenCalledTimes(100)

    spy.mockClear()
    for (let rep = 0; rep < 10; rep += 1) {
      expect(headerEquals(frozenA, frozenB)).toBe(true)
    }
    expect(spy).not.toHaveBeenCalled()
  })

  it('never serves stale cache when mutating a non-frozen ToolSchema nested parameter', () => {
    const frozenBaseline = deepFreeze(canonicalHeader({ config: BASE_CONFIG, tools: [makeTool(0)] }))
    const mutableProperties: NestedParamProperties = {
      path: { type: 'string', description: 'Target path for tool 0' },
      mode: { type: 'string', enum: ['read', 'inspect', 'verify'] },
      options: {
        type: 'object',
        properties: {
          limit: { type: 'number', minimum: 0 },
          strict: { type: 'boolean' },
        },
      },
    }
    const mutableTool: ToolSchema = {
      name: 'tool_0',
      description: 'Synthetic tool schema #0',
      parameters: {
        type: 'object',
        properties: mutableProperties,
        required: ['path', 'mode'],
      },
      deferLoading: true,
    }
    const mutableHeader: EpochHeader = { config: { ...BASE_CONFIG }, tools: [mutableTool] }
    const mutablePeer: EpochHeader = { config: { ...BASE_CONFIG }, tools: [makeTool(0)] }

    expect(isDeepFrozen(mutableTool)).toBe(false)
    expect(headerEquals(frozenBaseline, mutableHeader)).toBe(true)
    expect(headerEquals(mutablePeer, mutableHeader)).toBe(true)

    mutableProperties.mode.enum.push('write')
    expect(headerEquals(frozenBaseline, mutableHeader)).toBe(false)
    expect(headerEquals(mutablePeer, mutableHeader)).toBe(false)

    mutableProperties.mode.enum.pop()
    expect(headerEquals(frozenBaseline, mutableHeader)).toBe(true)
    expect(headerEquals(mutablePeer, mutableHeader)).toBe(true)
  })

  it('never serves stale cache when mutating a shallow-frozen ToolSchema nested parameter', () => {
    const frozenBaseline = deepFreeze(canonicalHeader({ config: BASE_CONFIG, tools: [makeTool(1)] }))
    const nestedProperties: NestedParamProperties = {
      path: { type: 'string', description: 'Target path for tool 1' },
      mode: { type: 'string', enum: ['read', 'inspect', 'verify'] },
      options: {
        type: 'object',
        properties: {
          limit: { type: 'number', minimum: 1 },
          strict: { type: 'boolean' },
        },
      },
    }
    const shallowFrozenTool: ToolSchema = Object.freeze({
      name: 'tool_1',
      description: 'Synthetic tool schema #1',
      parameters: Object.freeze({
        type: 'object',
        properties: nestedProperties,
        required: ['path', 'mode'],
      }),
    })
    const shallowHeader: EpochHeader = Object.freeze({
      config: Object.freeze({ ...BASE_CONFIG }),
      tools: Object.freeze([shallowFrozenTool]) as ToolSchema[],
    })

    expect(Object.isFrozen(shallowFrozenTool)).toBe(true)
    expect(Object.isFrozen(shallowFrozenTool.parameters)).toBe(true)
    expect(isDeepFrozen(shallowFrozenTool)).toBe(false)

    expect(headerEquals(frozenBaseline, shallowHeader)).toBe(true)

    nestedProperties.options.properties.limit.minimum = 99
    expect(headerEquals(frozenBaseline, shallowHeader)).toBe(false)
  })

  it('never caches getter-bearing ToolSchemas even after deepFreeze', () => {
    let version = 'v1'
    const dynamicParameters: Record<string, unknown> = {
      type: 'object',
      get dynamicVersion() {
        return version
      },
    }
    const dynamicTool: ToolSchema = deepFreeze({
      name: 'dynamic_tool',
      description: 'Getter schema',
      parameters: dynamicParameters,
    })
    const staticTool: ToolSchema = deepFreeze({
      name: 'dynamic_tool',
      description: 'Getter schema',
      parameters: { type: 'object', dynamicVersion: 'v1' },
    })

    expect(isDeepFrozen(dynamicTool)).toBe(false)
    expect(headerEquals({ config: BASE_CONFIG, tools: [staticTool] }, { config: BASE_CONFIG, tools: [dynamicTool] })).toBe(true)

    version = 'v2'
    expect(headerEquals({ config: BASE_CONFIG, tools: [staticTool] }, { config: BASE_CONFIG, tools: [dynamicTool] })).toBe(false)
  })

  it('short-circuits identical references without calling JSON.stringify', () => {
    const tools = makeTools(50)
    const header: EpochHeader = { config: BASE_CONFIG, tools }
    const sameToolsHeader: EpochHeader = { config: { ...BASE_CONFIG }, tools }
    const copiedToolsArrayHeader: EpochHeader = { config: { ...BASE_CONFIG }, tools: [...tools] }

    const sharedParams = { type: 'object', properties: { q: { type: 'string' } } }
    const sharedParamHeaderA: EpochHeader = {
      config: BASE_CONFIG,
      tools: [{ name: 'search', description: 'Find items', parameters: sharedParams }],
    }
    const sharedParamHeaderB: EpochHeader = {
      config: { ...BASE_CONFIG },
      tools: [{ name: 'search', description: 'Find items', parameters: sharedParams }],
    }
    const sharedParamDiffMeta: EpochHeader = {
      config: { ...BASE_CONFIG },
      tools: [{ name: 'search', description: 'Find items', deferLoading: true, parameters: sharedParams }],
    }

    const spy = vi.spyOn(JSON, 'stringify')
    onTestFinished(() => { spy.mockRestore() })

    expect(headerEquals(header, header)).toBe(true)
    expect(headerEquals(header, sameToolsHeader)).toBe(true)
    expect(headerEquals(header, copiedToolsArrayHeader)).toBe(true)
    expect(headerEquals(sharedParamHeaderA, sharedParamHeaderB)).toBe(true)
    expect(headerEquals(sharedParamHeaderA, sharedParamDiffMeta)).toBe(false)
    expect(spy).not.toHaveBeenCalled()
  })

  it('preserves JSON.stringify parity for differing key order, extra own keys, and explicit undefined deferLoading', () => {
    const sharedParams = deepFreeze({ type: 'object', properties: { q: { type: 'string' } } })
    const canonicalOrder: ToolSchema = { name: 't', description: 'd', parameters: sharedParams }
    const reorderedKeys: ToolSchema = { description: 'd', name: 't', parameters: sharedParams }

    const reorderedA: EpochHeader = { config: BASE_CONFIG, tools: [canonicalOrder] }
    const reorderedB: EpochHeader = { config: BASE_CONFIG, tools: [reorderedKeys] }
    expect(baselineHeaderEquals(reorderedA, reorderedB)).toBe(false)
    expect(headerEquals(reorderedA, reorderedB)).toBe(false)

    interface ExtraToolSchema extends ToolSchema {
      extra: number
    }
    const extraOne: ExtraToolSchema = { name: 't', description: 'd', parameters: sharedParams, extra: 1 }
    const extraTwo: ExtraToolSchema = { name: 't', description: 'd', parameters: sharedParams, extra: 2 }
    const extraHeaderA: EpochHeader = { config: BASE_CONFIG, tools: [extraOne] }
    const extraHeaderB: EpochHeader = { config: BASE_CONFIG, tools: [extraTwo] }
    expect(baselineHeaderEquals(extraHeaderA, extraHeaderB)).toBe(false)
    expect(headerEquals(extraHeaderA, extraHeaderB)).toBe(false)

    const withUndefinedDefer: ToolSchema = { name: 't', description: 'd', parameters: sharedParams }
    Object.defineProperty(withUndefinedDefer, 'deferLoading', {
      value: undefined,
      enumerable: true,
      configurable: true,
      writable: true,
    })
    const undefDeferHeader: EpochHeader = { config: BASE_CONFIG, tools: [withUndefinedDefer] }
    expect(baselineHeaderEquals(reorderedA, undefDeferHeader)).toBe(true)
    expect(headerEquals(reorderedA, undefDeferHeader)).toBe(true)

    const withToJsonA: ToolSchema & { toJSON: () => Record<string, unknown> } = {
      name: 'alpha',
      description: 'd',
      parameters: sharedParams,
      toJSON: () => ({ wire: 'same' }),
    }
    const withToJsonB: ToolSchema & { toJSON: () => Record<string, unknown> } = {
      name: 'beta',
      description: 'd',
      parameters: sharedParams,
      toJSON: () => ({ wire: 'same' }),
    }
    const toJsonHeaderA: EpochHeader = { config: BASE_CONFIG, tools: [withToJsonA] }
    const toJsonHeaderB: EpochHeader = { config: BASE_CONFIG, tools: [withToJsonB] }
    expect(baselineHeaderEquals(toJsonHeaderA, toJsonHeaderB)).toBe(true)
    expect(headerEquals(toJsonHeaderA, toJsonHeaderB)).toBe(true)
  })

  it('preserves callConfigEquals NaN semantics on self-comparison', () => {
    const nanTempHeader: EpochHeader = {
      config: { provider: 'p', model: 'm', temperature: Number.NaN },
      tools: [makeTool(0)],
    }
    expect(baselineHeaderEquals(nanTempHeader, nanTempHeader)).toBe(false)
    expect(headerEquals(nanTempHeader, nanTempHeader)).toBe(false)

    const nanMaxTokensHeader: EpochHeader = {
      config: { provider: 'p', model: 'm', maxTokens: Number.NaN },
      tools: [makeTool(0)],
    }
    expect(baselineHeaderEquals(nanMaxTokensHeader, nanMaxTokensHeader)).toBe(false)
    expect(headerEquals(nanMaxTokensHeader, nanMaxTokensHeader)).toBe(false)
  })

  it('avoids repeat JSON.stringify for asymmetric deep-frozen baseline vs fresh unfrozen wrapper with deep-frozen parameters', () => {
    const frozenBaseline = deepFreeze(canonicalHeader({ config: BASE_CONFIG, tools: makeTools(50) }))
    const registryTemplates = makeTools(50)
    const registryParams = registryTemplates.map(tool => deepFreeze(tool.parameters))

    const buildFreshUnfrozenHeader = (): EpochHeader => canonicalHeader({
      config: { ...BASE_CONFIG },
      tools: registryTemplates.map((tool, index) => {
        const params = registryParams[index]
        if (params === undefined) throw new Error(`missing frozen params at ${String(index)}`)
        return {
          name: tool.name,
          description: tool.description,
          parameters: params,
          ...(tool.deferLoading === true ? { deferLoading: true as const } : {}),
        }
      }),
    })

    const turn1Header = buildFreshUnfrozenHeader()
    const baselineTool0 = frozenBaseline.tools?.[0]
    const turn1Tool0 = turn1Header.tools?.[0]
    if (baselineTool0 === undefined || turn1Tool0 === undefined) throw new Error('expected 50 tools')
    expect(isDeepFrozen(frozenBaseline)).toBe(true)
    expect(isDeepFrozen(turn1Header)).toBe(false)
    expect(isDeepFrozen(turn1Tool0)).toBe(false)
    expect(isDeepFrozen(turn1Tool0.parameters)).toBe(true)
    expect(baselineTool0.parameters).not.toBe(turn1Tool0.parameters)

    const spy = vi.spyOn(JSON, 'stringify')
    onTestFinished(() => { spy.mockRestore() })

    expect(headerEquals(frozenBaseline, turn1Header)).toBe(true)
    expect(spy).toHaveBeenCalledTimes(100)

    spy.mockClear()
    for (let turn = 2; turn <= 11; turn += 1) {
      expect(headerEquals(frozenBaseline, buildFreshUnfrozenHeader())).toBe(true)
    }
    expect(spy).not.toHaveBeenCalled()

    const mutatedParams = deepFreeze({
      type: 'object',
      properties: { path: { type: 'string', description: 'Changed schema' } },
      required: ['path'],
    })
    const changedTurnHeader = buildFreshUnfrozenHeader()
    const changedTools = changedTurnHeader.tools
    const firstChangedTool = changedTools?.[0]
    if (changedTools === undefined || firstChangedTool === undefined) throw new Error('expected tools')
    changedTools[0] = { ...firstChangedTool, parameters: mutatedParams }
    expect(baselineHeaderEquals(frozenBaseline, changedTurnHeader)).toBe(false)
    expect(headerEquals(frozenBaseline, changedTurnHeader)).toBe(false)
  })

  it('falls through to JSON.stringify for a Proxy ToolSchema whose has-trap hides toJSON', () => {
    const sharedParams = deepFreeze({ type: 'object', properties: { q: { type: 'string' } } })
    const plainTool: ToolSchema = { name: 'search', description: 'Find items', parameters: sharedParams }
    const hiddenToJsonProxy: ToolSchema = new Proxy<ToolSchema>(
      { name: 'search', description: 'Find items', parameters: sharedParams },
      {
        has(target, prop): boolean {
          if (prop === 'toJSON') return false
          return Reflect.has(target, prop)
        },
        get(target, prop, receiver): unknown {
          if (prop === 'toJSON') return () => ({ wire: 'proxied-override' })
          return Reflect.get(target, prop, receiver)
        },
      },
    )

    expect('toJSON' in hiddenToJsonProxy).toBe(false)
    const plainHeader: EpochHeader = { config: BASE_CONFIG, tools: [plainTool] }
    const proxyHeader: EpochHeader = { config: BASE_CONFIG, tools: [hiddenToJsonProxy] }

    expect(baselineHeaderEquals(plainHeader, proxyHeader)).toBe(false)
    expect(headerEquals(plainHeader, proxyHeader)).toBe(false)
    expect(baselineHeaderEquals(proxyHeader, plainHeader)).toBe(false)
    expect(headerEquals(proxyHeader, plainHeader)).toBe(false)
  })
})
