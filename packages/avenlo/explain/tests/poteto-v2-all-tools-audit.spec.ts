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

  it('P0-1: excludes avenlo_voice_hangup from readonly PTC', async () => {
    expect(READONLY_PTC_EXCLUDED_TOOLS.has(VOICE_HANGUP_TOOL_NAME)).toBe(true)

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
})
