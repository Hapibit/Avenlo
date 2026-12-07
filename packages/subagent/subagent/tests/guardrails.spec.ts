import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'
import SubagentRuntime, {
  canonicalToolCallKey,
  DEFAULT_MAX_IDENTICAL_TOOL_REPEATS,
  DEFAULT_MAX_STEPS_BY_TIER,
  defaultMaxStepsForTier,
  SubagentRunGuard,
} from '../src/index.ts'
import { TestSessionQuery } from './test-session-query.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  const errors: unknown[] = []
  for (const cleanup of cleanups.splice(0)) {
    try {
      await cleanup()
    } catch (error: unknown) {
      errors.push(error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, 'subagent guardrail test cleanup failed')
})

async function setupLiveRuntime(script: ConstructorParameters<typeof MockAdapter>[0]) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const root = mkdtempSync(join(tmpdir(), 'dsh-subagent-guardrails-'))
  const persistenceFiber = await ctx.plugin(JsonlSessionPersistence, { root })
  cleanups.push(async () => {
    await ctx.fiber.dispose()
    await persistenceFiber.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TestSessionQuery)
  await mountWorkingDirectoryFixture(ctx)
  await liveConfig(ctx, SubagentRuntime, {})
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const parent = await ctx.agentLoop.create(SessionId('guardrail-parent'), { provider: 'mock', model: 'mock' })
  return { ctx, parent, adapter }
}

describe('defaultMaxStepsForTier', () => {
  it('maps light, standard, and heavy tiers deterministically and keeps omitted tiers unbounded', () => {
    expect(DEFAULT_MAX_STEPS_BY_TIER).toEqual({ light: 16, standard: 32, heavy: 64 })
    expect(defaultMaxStepsForTier('light')).toBe(16)
    expect(defaultMaxStepsForTier('standard')).toBe(32)
    expect(defaultMaxStepsForTier('heavy')).toBe(64)
    expect(defaultMaxStepsForTier(undefined)).toBeUndefined()
  })
})

describe('canonicalToolCallKey', () => {
  it('matches semantically identical arguments regardless of shallow or nested object key order', () => {
    const first = canonicalToolCallKey('read_file', {
      path: 'src/index.ts',
      range: { end: 80, start: 10 },
      filters: [{ z: true, a: 1 }, { b: 'two', a: 'one' }],
      ignored: undefined,
    })
    const second = canonicalToolCallKey('read_file', {
      filters: [{ a: 1, z: true }, { a: 'one', b: 'two' }],
      range: { start: 10, end: 80 },
      path: 'src/index.ts',
    })
    expect(first).toBe(second)
  })

  it('distinguishes different tool names, different values, and different array orders', () => {
    expect(canonicalToolCallKey('read_file', { a: 1 })).not.toBe(canonicalToolCallKey('grep', { a: 1 }))
    expect(canonicalToolCallKey('read_file', { a: 1 })).not.toBe(canonicalToolCallKey('read_file', { a: 2 }))
    expect(canonicalToolCallKey('read_file', { items: [1, 2] })).not.toBe(canonicalToolCallKey('read_file', { items: [2, 1] }))
  })

  it('handles circular structures and special numbers without throwing', () => {
    const cyclic: Record<string, unknown> = { a: 1 }
    cyclic['self'] = cyclic
    expect(() => canonicalToolCallKey('inspect', cyclic)).not.toThrow()
    expect(canonicalToolCallKey('inspect', { value: -0 })).toBe(canonicalToolCallKey('inspect', { value: 0 }))
    expect(canonicalToolCallKey('inspect', { value: Number.NaN })).toBe(canonicalToolCallKey('inspect', { value: Number.NaN }))
  })
})

describe('SubagentRunGuard', () => {
  it('leaves steps unbounded when maxSteps is omitted and trips deterministically when exceeded', () => {
    const unbounded = new SubagentRunGuard()
    expect(unbounded.maxSteps).toBeUndefined()
    expect(unbounded.maxIdenticalToolRepeats).toBe(DEFAULT_MAX_IDENTICAL_TOOL_REPEATS)
    for (let step = 1; step <= 100; step += 1) {
      expect(unbounded.recordStep()).toBeNull()
    }
    expect(unbounded.steps).toBe(100)
    expect(unbounded.trip).toBeNull()

    const bounded = new SubagentRunGuard({ maxSteps: 3 })
    expect(bounded.recordStep()).toBeNull()
    expect(bounded.recordStep()).toBeNull()
    expect(bounded.recordStep()).toBeNull()
    expect(bounded.steps).toBe(3)
    expect(bounded.trip).toBeNull()

    const tripped = bounded.recordStep()
    expect(tripped).toEqual({
      kind: 'step_limit',
      steps: 4,
      maxSteps: 3,
      message: 'Subagent halted by step-budget guardrail: exceeded maximum of 3 step(s) (attempted step 4).',
    })
    // Sticky once tripped.
    expect(bounded.trip).toEqual(tripped)
    expect(bounded.recordStep()).toEqual(tripped)
    expect(bounded.steps).toBe(4)
  })

  it('trips deterministically at maxIdenticalToolRepeats with key-order-insensitive argument matching', () => {
    const guard = new SubagentRunGuard()
    for (let i = 1; i < DEFAULT_MAX_IDENTICAL_TOOL_REPEATS; i += 1) {
      const payload = i % 2 === 0
        ? { query: 'auth', options: { limit: 10, caseSensitive: false } }
        : { options: { caseSensitive: false, limit: 10 }, query: 'auth' }
      expect(guard.recordToolCall('search', payload)).toBeNull()
      expect(guard.consecutiveIdenticalCalls).toBe(i)
    }

    const trip = guard.recordToolCall('search', { query: 'auth', options: { caseSensitive: false, limit: 10 } })
    expect(trip).toEqual({
      kind: 'identical_tool_loop',
      toolName: 'search',
      repeats: 6,
      maxRepeats: 6,
      message: 'Subagent halted by identical-tool loop guardrail: tool "search" was invoked 6 consecutive times with identical arguments (limit: 6).',
    })
    expect(guard.trip).toEqual(trip)
    expect(guard.recordToolCall('other_tool', {})).toEqual(trip)
  })

  it('resets consecutive streak to 1 on any distinct tool name or changed argument', () => {
    const guard = new SubagentRunGuard({ maxIdenticalToolRepeats: 3 })

    expect(guard.recordToolCall('read', { path: 'a.ts', line: 1 })).toBeNull()
    expect(guard.consecutiveIdenticalCalls).toBe(1)
    expect(guard.recordToolCall('read', { line: 1, path: 'a.ts' })).toBeNull()
    expect(guard.consecutiveIdenticalCalls).toBe(2)

    // Argument change resets streak to 1.
    expect(guard.recordToolCall('read', { path: 'a.ts', line: 2 })).toBeNull()
    expect(guard.consecutiveIdenticalCalls).toBe(1)
    expect(guard.recordToolCall('read', { line: 2, path: 'a.ts' })).toBeNull()
    expect(guard.consecutiveIdenticalCalls).toBe(2)

    // Distinct tool name resets streak to 1.
    expect(guard.recordToolCall('list', { path: 'a.ts', line: 2 })).toBeNull()
    expect(guard.consecutiveIdenticalCalls).toBe(1)

    // Now 3 consecutive identical calls trip.
    expect(guard.recordToolCall('read', { path: 'b.ts' })).toBeNull()
    expect(guard.recordToolCall('read', { path: 'b.ts' })).toBeNull()
    expect(guard.recordToolCall('read', { path: 'b.ts' })).toMatchObject({
      kind: 'identical_tool_loop',
      toolName: 'read',
      repeats: 3,
      maxRepeats: 3,
    })
  })

  it('rejects non-positive or non-integer guardrail limits', () => {
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new SubagentRunGuard({ maxSteps: invalid })).toThrow(TypeError)
      expect(() => new SubagentRunGuard({ maxIdenticalToolRepeats: invalid })).toThrow(TypeError)
    }
  })
})

describe('SubagentManager guardrail integration', () => {
  it('stops a runaway child cleanly on maxSteps without crashing the parent and reports diagnostics', async () => {
    const toolCalls: number[] = []
    const { ctx, parent, adapter } = await setupLiveRuntime([
      toolCallResponse('tc-1', 'step_probe', { seq: 1 }),
      toolCallResponse('tc-2', 'step_probe', { seq: 2 }),
      // Child should be halted before making this 3rd child LLM request;
      // the parent receives the settlement notice and consumes this response instead.
      textResponse('parent received step-budget halt notice'),
    ])
    ctx.tools.register(defineTool({
      name: 'step_probe',
      description: 'Record step index for guardrail testing.',
      parameters: { seq: { type: 'number', required: true } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { seen: { type: 'number', required: true } },
        },
        render: (_args, value) => [{ type: 'text', text: `seen:${value.seen}` }],
      },
      execute: async (args) => {
        toolCalls.push(args.seq)
        return { seen: args.seq }
      },
    }))

    const activation = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'bounded-steps',
      request: {
        prompt: [{ type: 'text', text: 'keep probing' }],
        parent,
        maxSteps: 2,
      },
      signal: new AbortController().signal,
      delivery: 'parent',
    })

    const result = await activation.result
    expect(result.stopReason).toBe('aborted')
    expect(result.diagnostic).toContain('step-budget guardrail')
    expect(result.diagnostic).toContain('maximum of 2 step(s)')
    expect(toolCalls).toEqual([1, 2])

    // Parent stays healthy and receives the settlement notice with diagnostic text.
    await parent.whenIdle()
    expect(ctx.agents.get(parent.id)).toBe(parent)
    expect(adapter.requests).toHaveLength(3)
    const settledNotice = parent.session.snapshotEvents().find(
      event => event.type === 'user/message' && event.data.source.kind === 'subagent-settled',
    )
    expect(settledNotice?.type).toBe('user/message')
    if (settledNotice?.type === 'user/message') {
      const combined = settledNotice.data.content
        .flatMap(block => (block.type === 'text' ? [block.text] : []))
        .join('\n')
      expect(combined).toContain('was stopped before it finished')
      expect(combined).toContain('step-budget guardrail')
    }
  })

  it('halts a runaway identical-tool loop across key-order variations before executing the tripping call', async () => {
    let executions = 0
    const { ctx, parent, adapter } = await setupLiveRuntime([
      toolCallResponse('tc-1', 'loop_tool', { b: 2, a: { y: true, x: 1 } }),
      toolCallResponse('tc-2', 'loop_tool', { a: { x: 1, y: true }, b: 2 }),
      toolCallResponse('tc-3', 'loop_tool', { b: 2, a: { x: 1, y: true } }),
      // Parent settlement reply after child is aborted on call #3.
      textResponse('parent handled loop abort'),
    ])
    ctx.tools.register(defineTool({
      name: 'loop_tool',
      description: 'Deterministic tool for identical-loop testing.',
      parameters: {
        a: {
          type: 'object',
          required: true,
          additionalProperties: false,
          properties: {
            x: { type: 'number', required: true },
            y: { type: 'boolean', required: true },
          },
        },
        b: { type: 'number', required: true },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { count: { type: 'number', required: true } },
        },
        render: (_args, value) => [{ type: 'text', text: `count:${value.count}` }],
      },
      execute: async () => {
        executions += 1
        return { count: executions }
      },
    }))

    const activation = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'looping-child',
      request: {
        prompt: [{ type: 'text', text: 'repeat tool' }],
        parent,
        maxIdenticalToolRepeats: 3,
      },
      signal: new AbortController().signal,
      delivery: 'parent',
    })

    const result = await activation.result
    expect(result.stopReason).toBe('aborted')
    expect(result.diagnostic).toContain('identical-tool loop guardrail')
    expect(result.diagnostic).toContain('"loop_tool"')
    expect(result.diagnostic).toContain('3 consecutive times')
    // Must never leak raw tool argument payloads into provider diagnostics.
    expect(result.diagnostic).not.toContain('"y":true')
    // Call #3 tripped before tool dispatch, so only calls #1 and #2 ran.
    expect(executions).toBe(2)

    await parent.whenIdle()
    expect(ctx.agents.get(parent.id)).toBe(parent)
    expect(adapter.requests).toHaveLength(4)
    const settledNotice = parent.session.snapshotEvents().find(
      event => event.type === 'user/message' && event.data.source.kind === 'subagent-settled',
    )
    expect(settledNotice?.type).toBe('user/message')
    if (settledNotice?.type === 'user/message') {
      const combined = settledNotice.data.content
        .flatMap(block => (block.type === 'text' ? [block.text] : []))
        .join('\n')
      expect(combined).toContain('identical-tool loop guardrail')
      expect(combined).toContain('"loop_tool"')
    }
  })

  it('completes normally without diagnostics when staying within step and repeat budgets', async () => {
    const { ctx, parent } = await setupLiveRuntime([
      toolCallResponse('tc-1', 'ok_tool', { tag: 'first' }),
      textResponse('completed cleanly within budget'),
    ])
    ctx.tools.register(defineTool({
      name: 'ok_tool',
      description: 'Single-step helper tool.',
      parameters: { tag: { type: 'string', required: true } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { ok: { type: 'boolean', required: true } },
        },
        render: () => [{ type: 'text', text: 'ok' }],
      },
      execute: async () => ({ ok: true }),
    }))

    const activation = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'within-budget',
      request: {
        prompt: [{ type: 'text', text: 'run once and answer' }],
        parent,
        maxSteps: 2,
        maxIdenticalToolRepeats: 3,
      },
      signal: new AbortController().signal,
      delivery: 'caller',
    })

    const result = await activation.result
    expect(result.stopReason).toBe('completed')
    expect(result.diagnostic).toBeUndefined()
    expect(result.output).toEqual([{ type: 'text', text: 'completed cleanly within budget' }])
  })
})
