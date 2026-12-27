/**
 * Poteto v2 Explain Catalog, Diagnostics & Read-only PTC regression suite covering:
 * - P0-1: `avenlo_voice_hangup` excluded from `avenlo_readonly_ptc` & bilingual catalog search
 * - P1-3: `formatActivatedParameterSummary` preserves all 37 `avenlo_observe_act` params & all 20 `avenlo_memory_remember` params
 * - P2-11: `avenlo_readonly_ptc` enriches `TOOL_ARGS_INVALID` and `JSON_SCHEMA_INVALID` nested errors
 * - BRK-11: circular schemas, BigInt, throwing getters, shared DAG byte parity, and flat params
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { HarnessError, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import * as explainPlugin from '../src/index.ts'
import {
  collectReadonlyTools,
  READONLY_PTC_EXCLUDED_TOOLS,
  READONLY_PTC_TOOL_NAME,
} from '../src/readonly-ptc.ts'
import type { ReadonlyPtcRunRequest, ReadonlyPtcRunResult, ReadonlyPtcRunSpec } from '../src/readonly-ptc.ts'
import {
  DEFAULT_EAGER_AVENLO_TOOLS,
  SKYDIVE_MODE_REQUIRED_TOOLS,
  mergeSearchKeywords,
} from '../src/tool-deferral-catalog.ts'
import {
  formatActivatedParameterSummary,
  measureToolDeferralSavings,
  searchDeferredTools,
  summarizeToolParameters,
} from '../src/tool-deferral-search.ts'
import { createPresetRootAgent, executeToolCall, markReadonlyTool } from './_helpers.ts'

const VOICE_HANGUP_TOOL_NAME = 'avenlo_voice_hangup'

class MockAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class FakePtcRuntime extends Service {
  readonly language = 'typescript'
  readonly sandboxMode = 'read-only'
  readonly supportsStrictReadOnlyProcess: boolean | undefined
  readonly timeout = { defaultMs: 30_000, maxMs: 120_000 }

  constructor(
    ctx: Context,
    private readonly handler: (spec: ReadonlyPtcRunSpec) => Promise<ReadonlyPtcRunResult>,
    supportsStrictReadOnlyProcess: boolean | undefined,
  ) {
    super(ctx, 'ptcRuntime')
    this.supportsStrictReadOnlyProcess = supportsStrictReadOnlyProcess
  }

  resolve(request: ReadonlyPtcRunRequest): ReadonlyPtcRunSpec {
    return {
      ...request,
      cwd: request.cwd ?? process.cwd(),
      timeoutMs: request.timeoutMs ?? 30_000,
    }
  }

  async run(spec: ReadonlyPtcRunSpec): Promise<ReadonlyPtcRunResult> {
    return await this.handler(spec)
  }
}

const okOutput = {
  schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
  render: (_args: object, value: { ok: boolean }) => [{ type: 'text' as const, text: String(value.ok) }],
} as const

describe('Poteto v2 explain schema, catalog & PTC audit regressions', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
  })

  it('P0-1: excludes avenlo_voice_hangup from readonly PTC and indexes bilingual synonyms', async () => {
    expect(READONLY_PTC_EXCLUDED_TOOLS.has(VOICE_HANGUP_TOOL_NAME)).toBe(true)
    expect(DEFAULT_EAGER_AVENLO_TOOLS.has(VOICE_HANGUP_TOOL_NAME)).toBe(true)
    expect(SKYDIVE_MODE_REQUIRED_TOOLS).toContain(VOICE_HANGUP_TOOL_NAME)

    const mergedKeywords = mergeSearchKeywords(VOICE_HANGUP_TOOL_NAME)
    expect(mergedKeywords).toEqual(expect.arrayContaining(['hangup', '挂断', '挂电话', '结束通话']))
    const catalogHits = searchDeferredTools([{
      name: VOICE_HANGUP_TOOL_NAME,
      category: 'general',
      description: '挂断并结束当前正在进行的语音通话。',
      keywords: mergedKeywords,
      parametersSummary: '(reason?: string, immediate?: boolean)',
      activated: false,
    }], '挂电话')
    expect(catalogHits[0]?.name).toBe(VOICE_HANGUP_TOOL_NAME)
    const enHits = searchDeferredTools([{
      name: VOICE_HANGUP_TOOL_NAME,
      category: 'general',
      description: '挂断并结束当前正在进行的语音通话。',
      keywords: mergedKeywords,
      parametersSummary: '(reason?: string, immediate?: boolean)',
      activated: false,
    }], 'end call')
    expect(enHits[0]?.name).toBe(VOICE_HANGUP_TOOL_NAME)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    await mountAgentLoopTestHarness(ctx)

    const handle = await createPresetRootAgent(ctx, 'p0-1-voice-hangup', { agentPreset: 'chat' })
    cleanups.push(() => handle.dispose())
    const agent = handle.agent

    const disposeHangup = agent.ctx.tools.register(markReadonlyTool(defineTool({
      name: VOICE_HANGUP_TOOL_NAME,
      description: 'Hang up active call',
      parameters: {},
      output: okOutput,
      execute: () => Promise.resolve({ ok: true }),
    })))
    cleanups.push(disposeHangup)

    expect(ctx.tools.getAll(agent).map(s => s.name)).toContain(VOICE_HANGUP_TOOL_NAME)
    expect(collectReadonlyTools(agent.ctx.tools, agent).map(t => t.name)).not.toContain(VOICE_HANGUP_TOOL_NAME)
  })

  it('P1-3: preserves all 37 avenlo_observe_act parameters and all 20 avenlo_memory_remember parameters in formatActivatedParameterSummary', () => {
    const observeActParams = [
      'action', 'dryRun', 'mouseSpeed', 'return_screenshot', 'inter_key_ms', 'stop_on_no_change',
      'target', 'element_id', 'element_token', 'snapshot_id', 'from_zoom', 'zoom_id', 'delivery_mode',
      'x', 'y', 'to_x', 'annotation_shape', 'annotation_accent', 'annotation_step', 'annotation_note',
      'from_x', 'from_y', 'to_y', 'coordinate_space', 'button', 'delta_x', 'delta_y', 'text',
      'key', 'keys', 'url', 'duration_ms', 'automation_id', 'name', 'control_type', 'pattern', 'steps',
    ] as const
    expect(observeActParams).toHaveLength(37)

    const observeActSchema = {
      type: 'object',
      required: ['action'],
      properties: Object.fromEntries(observeActParams.map(key => [
        key,
        key === 'action'
          ? { type: 'string', enum: ['click', 'double_click', 'type_text', 'press_key', 'hotkey', 'batch'], description: '桌面控制动作类型（invoke_element / set_value 通过 UIA 直达控件，batch 顺序执行 1–6 步原子动作）。' }
          : key === 'pattern'
            ? { type: 'string', enum: ['invoke', 'toggle', 'select', 'expand'], description: 'invoke_element 动作显式指定的 UIA 交互 Pattern。' }
            : key === 'keys' || key === 'steps'
              ? { type: 'array', description: `参数 ${key} 的详细说明，用于桌面批量控制或组合键输入场景。` }
              : { type: 'string', description: `参数 ${key} 的详细说明，用于桌面控制动作定位、坐标变换或键盘输入。` },
      ])),
    }

    const activatedObserve = formatActivatedParameterSummary(observeActSchema)
    for (const key of observeActParams) {
      expect(activatedObserve, `missing activated param "${key}"`).toContain(key)
    }
    const compactObserve = summarizeToolParameters(observeActSchema)
    expect(compactObserve).toContain('...')

    const memoryRememberParams = [
      'category', 'text', 'detail', 'nature', 'scope', 'expires_at', 'replaces', 'merge',
      'derived_from', 'source_seq', 'domain', 'kind', 'topic', 'mastery',
      'tags', 'globs', 'artifact_ref', 'quote', 'evidence', 'evolution_intent',
    ] as const
    expect(memoryRememberParams).toHaveLength(20)

    const memoryRememberSchema = {
      type: 'object',
      required: ['category', 'text', 'detail', 'nature'],
      properties: Object.fromEntries(memoryRememberParams.map(key => [
        key,
        key === 'evolution_intent'
          ? { type: 'string', enum: ['change', 'correct'], description: '可选演化意图：change（事实状态变迁，默认）或 correct（纠正错误记忆）。' }
          : { type: 'string', description: `长期记忆字段 ${key} 的规范约束与来源说明，避免写入未确认推测或冗余正文。` },
      ])),
    }

    const activatedMemory = formatActivatedParameterSummary(memoryRememberSchema)
    for (const key of memoryRememberParams) {
      expect(activatedMemory, `missing memory param "${key}"`).toContain(key)
    }
    expect(activatedMemory).toContain('"change"|"correct"')
    expect(activatedMemory).toContain('可选演化意图')
  })

  it('P2-11: enriches TOOL_ARGS_INVALID and JSON_SCHEMA_INVALID nested errors inside avenlo_readonly_ptc', async () => {
    for (const errCode of ['TOOL_ARGS_INVALID', 'JSON_SCHEMA_INVALID'] as const) {
      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      ctx.llm.registerAdapter(['mock'], new MockAdapter())
      const mutableCtx: { provide(name: string, value: unknown): void } = ctx
      mutableCtx.provide('sandbox', { enforcement: 'full' })
      await ctx.plugin({
        name: `fake-ptc-${errCode}`,
        apply(pluginCtx: Context) {
          new FakePtcRuntime(pluginCtx, async (spec) => {
            const probe = spec.bindings.find(b => b.global === 'tools')?.functions['ro_custom_invalid']
            if (probe === undefined) throw new Error('missing ro_custom_invalid')
            await probe({ mode: 'FULL' })
            return { logs: [], value: { ok: true } }
          }, true)
        },
      })
      await ctx.plugin(explainPlugin)
      await mountAgentLoopTestHarness(ctx)
      const handle = await createPresetRootAgent(ctx, `p2-11-${errCode}`, { agentPreset: 'chat' })
      cleanups.push(() => handle.dispose())
      const agent = handle.agent

      ctx.tools.register(markReadonlyTool({
        name: 'ro_custom_invalid',
        description: 'Custom read-only tool throwing legacy invalid-args code.',
        parameters: {
          type: 'object',
          required: ['mode'],
          properties: {
            mode: { type: 'string', enum: ['summary', 'full'] },
          },
        },
        output: {
          schema: { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'boolean' } } },
          render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
        },
        execute: async () => {
          throw new HarnessError('invalid mode value', errCode)
        },
      }))

      const res = await executeToolCall(ctx, {
        name: READONLY_PTC_TOOL_NAME,
        callId: `p2-11-call-${errCode}`,
        arguments: { code: 'return await tools.ro_custom_invalid({ mode: "FULL" })' },
        agent,
      })
      expect(res.isError, errCode).toBe(true)
      const text = res.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(text, errCode).toContain('Argument repair hints:')
      expect(text, errCode).toContain('did you mean "full"')
    }
  })

  it('BRK-11: handles circular schemas in measureToolDeferralSavings, keeps flat type/required params, and prioritizes required params beyond index 64', () => {
    const circ: Record<string, unknown> = { type: 'object', properties: {} }
    ;(circ['properties'] as Record<string, unknown>)['self'] = circ
    expect(() => measureToolDeferralSavings([{ name: 'circ_tool', description: 'circular', parameters: circ }])).not.toThrow()

    const flatParams = {
      type: { type: 'string', required: true, description: 'item kind' },
      required: { type: 'boolean', required: true, description: 'is mandatory' },
      name: { type: 'string', required: true, description: 'item name' },
    }
    expect(summarizeToolParameters(flatParams)).toContain('type: string')
    expect(summarizeToolParameters(flatParams)).toContain('required: boolean')
    expect(formatActivatedParameterSummary(flatParams)).toContain('type (string, required)')
    expect(formatActivatedParameterSummary(flatParams)).toContain('required (boolean, required)')

    const manyParams: Record<string, { type: string; required: boolean; description: string }> = {}
    for (let i = 0; i < 66; i += 1) {
      manyParams[`p${String(i)}`] = { type: 'string', required: i === 65, description: `field ${String(i)}` }
    }
    expect(formatActivatedParameterSummary(manyParams)).toContain('p65')
  })

  it('handles BigInt, throwing getters, shared DAG byte parity, flat "properties" param, and non-object required params', () => {
    const bigintParams = { type: 'object', properties: { x: { type: 'integer', default: 123n, enum: [1n, 2n] } } }
    expect(measureToolDeferralSavings([{ name: 't_bigint', description: 'd', parameters: bigintParams }]).fullSchemaBytes).toBeGreaterThan(0)
    expect(summarizeToolParameters(bigintParams)).toBe('(x?: "1"|"2")')

    const circ: Record<string, unknown> = { a: 1 }
    circ['self'] = circ
    expect(summarizeToolParameters({ properties: { x: { type: 'object', enum: [circ] } } })).toContain('"[Circular]"')

    const badParams: Record<string, unknown> = {}
    Object.defineProperty(badParams, 'properties', { enumerable: true, get() { throw new Error('getter boom') } })
    expect(measureToolDeferralSavings([{ name: 't_getter', description: 'd', parameters: badParams }]).fullSchemaBytes).toBeGreaterThan(0)
    const badProp: Record<string, unknown> = { type: 'string' }
    Object.defineProperty(badProp, 'description', { enumerable: true, get() { throw new Error('desc boom') } })
    expect(formatActivatedParameterSummary({ properties: { x: badProp } })).toBe('x (string, optional)')

    const shared = { type: 'string', description: 'A'.repeat(200) }
    const dagTool = { name: 't_dag', description: 'd', parameters: { type: 'object', properties: { a: shared, b: shared } } }
    expect(measureToolDeferralSavings([dagTool]).fullSchemaBytes).toBe(Buffer.byteLength(JSON.stringify(dagTool), 'utf8'))

    const flatWithProps = {
      query: { type: 'string', required: true, description: 'search query' },
      target: { type: 'string', required: true, description: 'target id' },
      properties: { type: 'string', description: 'CSS property list' },
    }
    expect(summarizeToolParameters(flatWithProps)).toBe('(query: string, target: string, properties?: string)')
    expect(formatActivatedParameterSummary(flatWithProps)).toContain('query (string, required): search query')
    expect(formatActivatedParameterSummary(flatWithProps)).toContain('properties (string, optional): CSS property list')

    const nonObjProps: Record<string, unknown> = {}
    for (let i = 0; i < 64; i += 1) nonObjProps[`opt${String(i)}`] = { type: 'string' }
    nonObjProps['CRITICAL_NON_OBJ_REQ'] = 'string'
    expect(summarizeToolParameters({ properties: nonObjProps, required: ['CRITICAL_NON_OBJ_REQ'] })).toContain('CRITICAL_NON_OBJ_REQ')
    expect(formatActivatedParameterSummary({ properties: nonObjProps, required: ['CRITICAL_NON_OBJ_REQ'] })).toContain('CRITICAL_NON_OBJ_REQ')
  })
})
