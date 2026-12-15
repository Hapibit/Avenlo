import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, HarnessError, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as RepeatToolGuard from '@deepseek-ai/dsh-repeat-tool-reminder'
import type { Config } from '@deepseek-ai/dsh-repeat-tool-reminder'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'test': { kind: 'test' } & ContextFormed
  }
}

const testToolSignal = new AbortController().signal

/**
 * Behavior suite for the repeat-tool-call guard: chain semantics (identical /
 * different-tracked / untracked-transparent / per-agent / resets), threshold
 * escalation incl. the `thresholds[0]` gentle-text rule, canonicalization,
 * fold-onto-downstream-decision, and fail-loud config validation — all driven
 * through a real agent loop against a scripted mock adapter (no network).
 */

/** Boot the core spine + the guard; the caller registers adapters and extra listeners. */
async function harness(config: Config = {}): Promise<Context> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(RepeatToolGuard, config)
  ctx.tools.register(defineContentToolFixture({ name: 'probe', description: 'p', parameters: {}, async execute() { return [{ type: 'text', text: 'ok' }] } }))
  ctx.tools.register(defineContentToolFixture({ name: 'other', description: 'o', parameters: {}, async execute() { return [{ type: 'text', text: 'ok' }] } }))
  return ctx
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => { const d = ctx.on('agent/status', ({ agent: s, status: st }) => { if (s === agent && st === 'idle') { d(); resolve() } }) })
}

/** Every injected-context user message in the agent's log, flattened to joined text + source for terse assertions. */
function reminders(agent: Agent): { text: string; source: unknown }[] {
  return agent.session.snapshotEvents()
    .filter((e): e is SessionEvent<'user/message'> => e.type === 'user/message' && e.data.source.kind !== 'user')
    .map(e => ({
      text: e.data.content.map(block => block.type === 'text' ? block.text : '').join('|'),
      source: e.data.source,
    }))
}

// The reminder is a `notice`-form context; its summary names the repeated
// call so a reader sees it without expanding the row.
const guardSource = (tool: string, count: number) => ({
  kind: 'repeat-tool-reminder',
  form: 'notice',
  summary: `${tool} × ${count}`,
})

describe('threshold escalation', () => {
  it('reminds gently at the first default threshold (3) and in detail at the second (5)', async () => {
    const ctx = await harness()
    const adapter = new MockAdapter([
      ...Array.from({ length: 5 }, (_, i) => toolCallResponse(`c${i}`, 'probe', { q: 'same' })),
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(2)
    expect(found[0]!.text).toContain('repeating the exact same tool call')
    expect(found[0]!.source).toEqual(guardSource('probe', 3))
    expect(found[1]!.text).toContain('consecutive_calls: 5')
    expect(found[1]!.text).toContain('- tool: probe')
    expect(found[1]!.text).toContain('{"q":"same"}')
    expect(found[1]!.source).toEqual(guardSource('probe', 5))
  })

  it('keys the gentle text to thresholds[0], not the literal 3', async () => {
    const ctx = await harness({ thresholds: [4, 2] }) // unsorted on purpose: normalized ascending
    const adapter = new MockAdapter([
      ...Array.from({ length: 4 }, (_, i) => toolCallResponse(`c${i}`, 'probe', {})),
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(2)
    expect(found[0]!.text).toContain('repeating the exact same tool call') // gentle at 2
    expect(found[1]!.text).toContain('consecutive_calls: 4') // detailed at 4
  })
})

describe('chain semantics', () => {
  it('caps the detailed reminder arguments at argumentsPreviewChars (detection still keys on the full string)', async () => {
    const ctx = await harness({ thresholds: [2, 3], argumentsPreviewChars: 24 })
    const bigPayload = 'x'.repeat(400)
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'probe', { body: bigPayload }),
      toolCallResponse('c2', 'probe', { body: bigPayload }),
      toolCallResponse('c3', 'probe', { body: bigPayload }),
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(2) // gentle at 2, detailed at 3 — full-key matching survived the cap
    const detailed = found[1]!.text
    expect(detailed).toContain('- arguments: {"body":"xxxxxxxxxxxxxx') // 24-char head
    expect(detailed).toContain('… (+387 more chars)')
    expect(detailed).not.toContain(bigPayload)
  })

  it('a different tracked call resets the chain', async () => {
    const ctx = await harness()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'probe', { q: 1 }),
      toolCallResponse('c2', 'probe', { q: 1 }),
      toolCallResponse('c3', 'other', {}), // tracked, different → reset
      toolCallResponse('c4', 'probe', { q: 1 }),
      toolCallResponse('c5', 'probe', { q: 1 }),
      toolCallResponse('c6', 'probe', { q: 1 }), // 3rd consecutive AFTER the reset
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(reminders(agent)).toHaveLength(1)
  })

  it('excluded calls are transparent: they neither count nor reset', async () => {
    const ctx = await harness({ exclude: ['other'] })
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'probe', { q: 1 }),
      toolCallResponse('c2', 'other', {}), // excluded → invisible to the chain
      toolCallResponse('c3', 'probe', { q: 1 }),
      toolCallResponse('c4', 'other', {}),
      toolCallResponse('c5', 'probe', { q: 1 }), // 3rd consecutive probe
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(1)
    expect(found[0]!.text).toContain('repeating the exact same tool call')
  })

  it('include patterns track only matching tools (wildcard star)', async () => {
    const ctx = await harness({ include: ['pro*'] })
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'other', {}),
      toolCallResponse('c2', 'other', {}),
      toolCallResponse('c3', 'other', {}), // 3 identical, but untracked
      toolCallResponse('c4', 'probe', {}),
      toolCallResponse('c5', 'probe', {}),
      toolCallResponse('c6', 'probe', {}), // 3 identical, tracked
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(1)
    expect(found[0]!.text).toContain('repeating the exact same tool call')
  })

  it('escapes regex metacharacters in patterns (a dot matches only a literal dot)', async () => {
    const ctx = await harness({ exclude: ['pr.be'] }) // would match 'probe' as a regex; must not as a wildcard
    const adapter = new MockAdapter([
      ...Array.from({ length: 3 }, (_, i) => toolCallResponse(`c${i}`, 'probe', {})),
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(reminders(agent)).toHaveLength(1) // probe was NOT excluded
  })

  it('canonicalization ignores property order, deeply', async () => {
    const ctx = await harness()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'probe', { a: 1, nested: { x: [1, 2], y: null } }),
      toolCallResponse('c2', 'probe', { nested: { y: null, x: [1, 2] }, a: 1 }),
      toolCallResponse('c3', 'probe', { a: 1, nested: { x: [1, 2], y: null } }),
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(reminders(agent)).toHaveLength(1) // all three canonicalize identically
  })

  it('keys chains per agent: one agent repeating never trips another', async () => {
    const ctx = await harness()
    ctx.llm.registerAdapter(['mock-a'], new MockAdapter([
      toolCallResponse('a1', 'probe', { q: 1 }),
      toolCallResponse('a2', 'probe', { q: 1 }),
      textResponse('done'),
    ]))
    ctx.llm.registerAdapter(['mock-b'], new MockAdapter([
      toolCallResponse('b1', 'probe', { q: 1 }),
      toolCallResponse('b2', 'probe', { q: 1 }),
      toolCallResponse('b3', 'probe', { q: 1 }),
      textResponse('done'),
    ]))
    const agentA = await ctx.agentLoop.create(SessionId('a'), { provider: 'mock-a', model: 'model-a' })
    const agentB = await ctx.agentLoop.create(SessionId('b'), { provider: 'mock-b', model: 'model-b' })
    agentA.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    agentB.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await Promise.all([waitForIdle(ctx, agentA), waitForIdle(ctx, agentB)])

    expect(reminders(agentA)).toHaveLength(0) // 2 repeats < 3, despite B's 3 in the same registry
    expect(reminders(agentB)).toHaveLength(1)
  })

  it('a new user prompt resets the chain', async () => {
    const ctx = await harness()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'probe', { q: 1 }),
      toolCallResponse('c2', 'probe', { q: 1 }),
      textResponse('turn one done'),
      toolCallResponse('c3', 'probe', { q: 1 }), // without the reset this would be the 3rd
      textResponse('turn two done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'again' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(reminders(agent)).toHaveLength(0)
  })

  it('drops an agent chain on disposal', async () => {
    const ctx = await harness({ thresholds: [2] })
    ctx.llm.registerAdapter(['mock'], new MockAdapter([
      toolCallResponse('c1', 'probe', { q: 1 }),
      textResponse('done'),
      toolCallResponse('c2', 'probe', { q: 1 }), // same id, fresh agent: count 1, not 2
      textResponse('done'),
    ]))
    // Loop agents are torn down by disposing the scope that created them
    // (the loop.spec pattern): a child plugin fiber owns `first`.
    let first!: Agent
    const fiber = await ctx.plugin(Object.assign(async (inner: Context) => {
      first = await inner.agentLoop.create(SessionId('reused'), { provider: 'mock', model: 'mock' })
    }, { inject: ['agentLoop'] }))
    first.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, first)
    await fiber.dispose()
    await first.whenIdle()

    const second = await ctx.agentLoop.create(SessionId('reused'), { provider: 'mock', model: 'mock' })
    second.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, second)

    expect(reminders(second)).toHaveLength(0)
  })

  it('counts denied calls: hammering a denied tool still draws the reminder', async () => {
    const ctx = await harness({ thresholds: [2] })
    ctx.on('tools/pre-execute', async () => ({ kind: 'deny' as const, reason: 'sealed' }))
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'probe', { q: 1 }),
      toolCallResponse('c2', 'probe', { q: 1 }),
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(reminders(agent)).toHaveLength(1)
  })

  it('ignores direct executes with no agent (they neither crash nor advance any chain)', async () => {
    const ctx = await harness({ thresholds: [2] })
    const direct = await ctx.tools.execute({ signal: testToolSignal, callId: ToolCallId('d1'), name: 'probe', arguments: { q: 1 } })
    expect(direct.isError).toBe(false)

    ctx.llm.registerAdapter(['mock'], new MockAdapter([
      toolCallResponse('c1', 'probe', { q: 1 }), // if the direct call had counted, this would be #2
      textResponse('done'),
    ]))
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(reminders(agent)).toHaveLength(0)
  })
})

describe('fold onto the downstream decision', () => {
  it('folds the reminder onto a downstream block and keeps its feedback', async () => {
    const ctx = await harness({ thresholds: [2] })
    ctx.on('tools/post-execute', async () => ({
      kind: 'block' as const,
      feedback: [{ type: 'text' as const, text: 'nope' }],
      additionalContexts: [createUserMessage({
        content: [{ type: 'text' as const, text: 'downstream-ctx' }], source: { kind: 'test' as const },
      })],
    }))
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'probe', { q: 1 }),
      toolCallResponse('c2', 'probe', { q: 1 }),
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(3)
    // Only the repeated call adds guard context; downstream source fields survive.
    expect(found[0]!.text).toBe('downstream-ctx')
    expect(found[0]!.source).toEqual({ kind: 'test' })
    expect(found[1]!.text).toContain('repeating the exact same tool call')
    expect(found[1]!.source).toEqual(guardSource('probe', 2))
    expect(found[2]).toEqual({ text: 'downstream-ctx', source: { kind: 'test' } })
    // The block's feedback reached the tool result unchanged.
    const results = agent.session.snapshotEvents().filter((e): e is SessionEvent<'tool/result'> => e.type === 'tool/result')
    expect(results.every(r => r.data.message.isError)).toBe(true)
    expect(results[1]!.data.message.content).toEqual([{ type: 'text', text: 'nope' }])
  })

  it('preserves a downstream canonical value replacement while folding', async () => {
    const ctx = await harness({ thresholds: [2] })
    ctx.on('tools/post-execute', async () => ({
      kind: 'accept' as const,
      value: [{ type: 'text' as const, text: 'replaced' }],
    }))
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'probe', { q: 1 }),
      toolCallResponse('c2', 'probe', { q: 1 }),
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(1)
    expect(found[0]!.text).toContain('repeating the exact same tool call')
    const results = agent.session.snapshotEvents().filter((e): e is SessionEvent<'tool/result'> => e.type === 'tool/result')
    expect(results[1]!.data.message.content).toEqual([{ type: 'text', text: 'replaced' }])
  })
})

describe('config validation fails loud', () => {
  async function spine(): Promise<Context> {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    return ctx
  }

  it('rejects an empty thresholds list', async () => {
    const ctx = await spine()
    await expect(ctx.plugin(RepeatToolGuard, { thresholds: [] })).rejects.toThrow(/must not be empty/)
  })

  it('rejects a threshold below 2', async () => {
    const ctx = await spine()
    await expect(ctx.plugin(RepeatToolGuard, { thresholds: [1, 3] })).rejects.toThrow(/integer >= 2/)
  })

  it('rejects a non-integer threshold', async () => {
    const ctx = await spine()
    await expect(ctx.plugin(RepeatToolGuard, { thresholds: [2.5] })).rejects.toThrow(/integer >= 2/)
  })

  it('rejects duplicate thresholds', async () => {
    const ctx = await spine()
    await expect(ctx.plugin(RepeatToolGuard, { thresholds: [3, 3] })).rejects.toThrow(/duplicates/)
  })

  it('rejects a non-positive or fractional argumentsPreviewChars', async () => {
    const ctx = await spine()
    await expect(ctx.plugin(RepeatToolGuard, { argumentsPreviewChars: 0 })).rejects.toThrow(/argumentsPreviewChars/)
    const ctx2 = await spine()
    await expect(ctx2.plugin(RepeatToolGuard, { argumentsPreviewChars: 12.5 })).rejects.toThrow(/argumentsPreviewChars/)
  })
})

describe('2-step oscillation detection (A -> B -> A -> B)', () => {
  it('reminds at the 4th and 6th alternating calls (complete cycles 2 and 3), not the 5th', async () => {
    const ctx = await harness()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'probe', { q: 'a' }),
      toolCallResponse('c2', 'other', { q: 'b' }),
      toolCallResponse('c3', 'probe', { q: 'a' }),
      toolCallResponse('c4', 'other', { q: 'b' }), // 4th call = 2 complete cycles -> remind
      toolCallResponse('c5', 'probe', { q: 'a' }), // 5th call = odd -> no reminder
      toolCallResponse('c6', 'other', { q: 'b' }), // 6th call = 3 complete cycles -> remind
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(2)
    expect(found[0]!.text).toContain('oscillating back and forth')
    expect(found[0]!.text).toContain('probe and other')
    expect(found[0]!.source).toEqual({
      kind: 'repeat-tool-reminder',
      form: 'notice',
      summary: 'probe ↔ other × 2',
    })
    expect(found[1]!.text).toContain('oscillating back and forth')
    expect(found[1]!.source).toEqual({
      kind: 'repeat-tool-reminder',
      form: 'notice',
      summary: 'probe ↔ other × 3',
    })
  })

  it('detects 2-step oscillation across distinct arguments of the same tool', async () => {
    const ctx = await harness()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'probe', { step: 1 }),
      toolCallResponse('c2', 'probe', { step: 2 }),
      toolCallResponse('c3', 'probe', { step: 1 }),
      toolCallResponse('c4', 'probe', { step: 2 }), // 2 complete cycles
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(1)
    expect(found[0]!.text).toContain('oscillating back and forth')
    expect(found[0]!.source).toEqual({
      kind: 'repeat-tool-reminder',
      form: 'notice',
      summary: 'probe ↔ probe × 2',
    })
  })

  it('resets the oscillation window on a new user prompt', async () => {
    const ctx = await harness()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'probe', { q: 'a' }),
      toolCallResponse('c2', 'other', { q: 'b' }),
      toolCallResponse('c3', 'probe', { q: 'a' }),
      textResponse('turn one done'),
      toolCallResponse('c4', 'other', { q: 'b' }), // would be 4th without reset
      textResponse('turn two done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(reminders(agent)).toHaveLength(0)
  })
})

describe('same-tool consecutive error detection (result.isError === true)', () => {
  async function harnessWithFlakyTool(config: Config = {}): Promise<Context> {
    const ctx = await harness(config)
    ctx.tools.register(defineContentToolFixture({
      name: 'flaky',
      description: 'fails unless ok=true',
      parameters: {},
      async execute(args: unknown) {
        const record = args as { ok?: boolean }
        if (record?.ok === true) return [{ type: 'text', text: 'recovered' }]
        throw new Error('simulated failure')
      },
    }))
    ctx.tools.register(defineContentToolFixture({
      name: 'flaky_b',
      description: 'always fails',
      parameters: {},
      async execute() {
        throw new Error('simulated failure b')
      },
    }))
    return ctx
  }

  it('reminds at configured thresholds when the same tool errors consecutively with tweaked arguments', async () => {
    const ctx = await harnessWithFlakyTool()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'flaky', { attempt: 1 }),
      toolCallResponse('c2', 'flaky', { attempt: 2 }),
      toolCallResponse('c3', 'flaky', { attempt: 3 }), // 3rd consecutive error -> remind
      toolCallResponse('c4', 'flaky', { attempt: 4 }),
      toolCallResponse('c5', 'flaky', { attempt: 5 }), // 5th consecutive error -> remind
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(2)
    expect(found[0]!.text).toContain('Consecutive tool errors detected')
    expect(found[0]!.text).toContain('"flaky" has failed 3 times in a row')
    expect(found[0]!.source).toEqual({
      kind: 'repeat-tool-reminder',
      form: 'notice',
      summary: 'flaky errors × 3',
    })
    expect(found[1]!.text).toContain('"flaky" has failed 5 times in a row')
    expect(found[1]!.source).toEqual({
      kind: 'repeat-tool-reminder',
      form: 'notice',
      summary: 'flaky errors × 5',
    })
  })

  it('resets the consecutive error counter after a successful call or switching tools', async () => {
    const ctx = await harnessWithFlakyTool()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'flaky', { attempt: 1 }),
      toolCallResponse('c2', 'flaky', { attempt: 2 }),
      toolCallResponse('c3', 'flaky', { ok: true }), // success -> reset
      toolCallResponse('c4', 'flaky', { attempt: 3 }),
      toolCallResponse('c5', 'flaky', { attempt: 4 }),
      toolCallResponse('c6', 'flaky_b', { attempt: 1 }), // different tool -> reset
      toolCallResponse('c7', 'flaky', { attempt: 5 }),
      toolCallResponse('c8', 'flaky', { attempt: 6 }),
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(reminders(agent)).toHaveLength(0)
  })

  it('resets the consecutive error counter on a new user prompt', async () => {
    const ctx = await harnessWithFlakyTool()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'flaky', { attempt: 1 }),
      toolCallResponse('c2', 'flaky', { attempt: 2 }),
      textResponse('turn one done'),
      toolCallResponse('c3', 'flaky', { attempt: 3 }), // would be 3rd without reset
      textResponse('turn two done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'retry' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(reminders(agent)).toHaveLength(0)
  })

  it('does not stack with the exact consecutive-repeat reminder when identical failing calls hit a threshold', async () => {
    const ctx = await harnessWithFlakyTool()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'flaky', { same: true }),
      toolCallResponse('c2', 'flaky', { same: true }),
      toolCallResponse('c3', 'flaky', { same: true }), // hits both exact-repeat(3) and error(3) -> exact-repeat only
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(1)
    expect(found[0]!.text).toContain('repeating the exact same tool call')
    expect(found[0]!.source).toEqual(guardSource('flaky', 3))
  })
})

describe('invalid-call streak recovery (=== 2)', () => {
  it('emits standard avenlo_tools_search guidance after 2 consecutive UNKNOWN_TOOL calls when avenlo_tools_search is visible', async () => {
    const ctx = await harness()
    ctx.tools.register(defineContentToolFixture({
      name: 'avenlo_tools_search',
      description: 'search deferred tools',
      parameters: {},
      async execute() { return [{ type: 'text', text: 'ok' }] },
    }))
    const adapter = new MockAdapter([
      toolCallResponse('u1', 'ghost_tool', { q: 1 }),
      toolCallResponse('u2', 'phantom_tool', { q: 2 }),
      textResponse('checking visible tools'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('invalid-unknown-std'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(1)
    expect(found[0]!.text).toContain('UNKNOWN_TOOL')
    expect(found[0]!.text).toContain('avenlo_tools_search')
    expect(found[0]!.text).not.toContain('run_code')
    expect(found[0]!.source).toEqual({
      kind: 'repeat-tool-reminder',
      form: 'notice',
      summary: 'phantom_tool invalid × 2',
    })
  })

  it('omits avenlo_tools_search when unmounted or denied (minimal / restricted)', async () => {
    // Case 1: unmounted (like minimal without deferral)
    const ctxUnmounted = await harness()
    ctxUnmounted.llm.registerAdapter(['mock'], new MockAdapter([
      toolCallResponse('m1', 'ghost_tool', { q: 1 }),
      toolCallResponse('m2', 'phantom_tool', { q: 2 }),
      textResponse('checking visible tools'),
    ]))
    const agentUnmounted = await ctxUnmounted.agentLoop.create(SessionId('invalid-unknown-minimal'), { provider: 'mock', model: 'mock' })
    agentUnmounted.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctxUnmounted, agentUnmounted)

    const foundUnmounted = reminders(agentUnmounted)
    expect(foundUnmounted).toHaveLength(1)
    expect(foundUnmounted[0]!.text).toContain('UNKNOWN_TOOL')
    expect(foundUnmounted[0]!.text).not.toContain('avenlo_tools_search')

    // Case 2: globally registered but denied on this agent
    const ctxDenied = await harness()
    ctxDenied.tools.register(defineContentToolFixture({
      name: 'avenlo_tools_search',
      description: 'search deferred tools',
      parameters: {},
      async execute() { return [{ type: 'text', text: 'ok' }] },
    }))
    ctxDenied.llm.registerAdapter(['mock'], new MockAdapter([
      toolCallResponse('d1', 'ghost_tool', { q: 1 }),
      toolCallResponse('d2', 'phantom_tool', { q: 2 }),
      textResponse('checking visible tools'),
    ]))
    const agentDenied = await ctxDenied.agentLoop.create(SessionId('invalid-unknown-denied'), { provider: 'mock', model: 'mock' })
    agentDenied.ctx.tools.restrict({ deny: ['avenlo_tools_search'] })
    agentDenied.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctxDenied, agentDenied)

    const foundDenied = reminders(agentDenied)
    expect(foundDenied).toHaveLength(1)
    expect(foundDenied[0]!.text).toContain('UNKNOWN_TOOL')
    expect(foundDenied[0]!.text).not.toContain('avenlo_tools_search')
  })

  it('emits await tools.avenlo_tools_search(...) inside run_code when run_code is active (ptc mode)', async () => {
    const ctx = await harness()
    ctx.provide('ptcRuntime')
    ctx.set('ptcRuntime' as never, {
      language: 'typescript',
      isolation: 'test',
      resolve: (req: Record<string, unknown>) => req,
      run: async () => ({ logs: [] }),
    } as never)
    ctx.tools.register(defineContentToolFixture({
      name: 'avenlo_tools_search',
      description: 'search deferred tools',
      parameters: {},
      async execute() { return [{ type: 'text', text: 'ok' }] },
    }))
    ctx.llm.registerAdapter(['mock'], new MockAdapter([
      toolCallResponse('p1', 'ghost_tool', { q: 1 }),
      toolCallResponse('p2', 'phantom_tool', { q: 2 }),
      textResponse('calling inside run_code'),
    ]))
    const agent = await ctx.agentLoop.create(SessionId('invalid-unknown-ptc'), { provider: 'mock', model: 'mock' })
    agent.ctx.tools.presentAs('ptc')
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(1)
    expect(found[0]!.text).toContain('UNKNOWN_TOOL')
    expect(found[0]!.text).toContain('await tools.avenlo_tools_search(...)')
    expect(found[0]!.text).toContain('run_code')

    // When avenlo_tools_search is absent in PTC mode, omit avenlo_tools_search and point to run_code SDK
    ctx.llm.registerAdapter(['mock-no-search'], new MockAdapter([
      toolCallResponse('p3', 'ghost_tool', { q: 1 }),
      toolCallResponse('p4', 'phantom_tool', { q: 2 }),
      textResponse('calling inside run_code'),
    ]))
    const agentPtcNoSearch = await ctx.agentLoop.create(SessionId('invalid-unknown-ptc-no-search'), { provider: 'mock-no-search', model: 'mock' })
    agentPtcNoSearch.ctx.tools.presentAs('ptc')
    agentPtcNoSearch.ctx.tools.restrict({ deny: ['avenlo_tools_search'] })
    agentPtcNoSearch.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agentPtcNoSearch)

    const foundPtcNoSearch = reminders(agentPtcNoSearch)
    expect(foundPtcNoSearch).toHaveLength(1)
    expect(foundPtcNoSearch[0]!.text).toContain('run_code')
    expect(foundPtcNoSearch[0]!.text).not.toContain('avenlo_tools_search')
  })

  it('emits schema guidance after 2 consecutive INVALID_ARGS errors and resets on success', async () => {
    const ctx = await harness()
    ctx.tools.register(defineContentToolFixture({
      name: 'typed_tool',
      description: 'requires a string path',
      parameters: {
        path: { type: 'string', required: true, description: 'file path' },
      },
      async execute({ path }) {
        return [{ type: 'text', text: `ok:${path}` }]
      },
    }))
    const adapter = new MockAdapter([
      toolCallResponse('a1', 'typed_tool', { wrong: 1 }), // INVALID_ARGS #1
      toolCallResponse('a2', 'typed_tool', { path: 'src/a.ts' }), // success -> reset streak
      toolCallResponse('a3', 'typed_tool', { wrong: 2 }), // INVALID_ARGS #1
      toolCallResponse('a4', 'typed_tool', { path: 123 }), // INVALID_ARGS #2 -> remind!
      textResponse('fixed'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('invalid-args'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(1)
    expect(found[0]!.text).toContain('INVALID_ARGS')
    expect(found[0]!.text).toContain('required schema field names')
    expect(found[0]!.source).toEqual({
      kind: 'repeat-tool-reminder',
      form: 'notice',
      summary: 'typed_tool invalid × 2',
    })
  })

  it('covers TOOL_ARGS_INVALID and JSON_SCHEMA_INVALID and breaks streak on non-schema runtime errors', async () => {
    const ctx = await harness()
    ctx.tools.register(defineContentToolFixture({
      name: 'custom_err',
      description: 'throws configurable errors',
      parameters: {},
      async execute(args: unknown) {
        const mode = (args as { mode?: string })?.mode
        if (mode === 'tool_args') throw new HarnessError('bad args', 'TOOL_ARGS_INVALID')
        if (mode === 'json_schema') throw new HarnessError('bad schema', 'JSON_SCHEMA_INVALID')
        throw new Error('plain runtime failure')
      },
    }))
    ctx.tools.register(defineContentToolFixture({
      name: 'runtime_err',
      description: 'throws plain runtime error',
      parameters: {},
      async execute() {
        throw new Error('plain runtime failure')
      },
    }))
    const adapter = new MockAdapter([
      toolCallResponse('e1', 'custom_err', { mode: 'tool_args' }),
      toolCallResponse('e2', 'runtime_err', {}), // breaks invalid-call streak and resets same-tool error count
      toolCallResponse('e3', 'custom_err', { mode: 'tool_args' }), // streak = 1
      toolCallResponse('e4', 'custom_err', { mode: 'json_schema' }), // streak = 2 -> remind!
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('invalid-custom-codes'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(1)
    expect(found[0]!.text).toContain('JSON_SCHEMA_INVALID')
    expect(found[0]!.source).toEqual({
      kind: 'repeat-tool-reminder',
      form: 'notice',
      summary: 'custom_err invalid × 2',
    })
  })
})
