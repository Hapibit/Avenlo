import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as RepeatToolGuard from '@deepseek-ai/dsh-repeat-tool-reminder'
import type { Config } from '@deepseek-ai/dsh-repeat-tool-reminder'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

async function harness(config: Config = {}, failTools: ReadonlySet<string> = new Set()): Promise<Context> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(RepeatToolGuard, config)
  for (const name of ['edit_file', 'read_file', 'bash', 'probe_a', 'probe_b']) {
    ctx.tools.register(defineContentToolFixture({
      name,
      description: name,
      parameters: {},
      async execute() {
        if (failTools.has(name)) throw new Error(`${name} failed`)
        return [{ type: 'text', text: `${name}:ok` }]
      },
    }))
  }
  return ctx
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const off = ctx.on('agent/status', ({ agent: target, status }) => {
      if (target === agent && status === 'idle') {
        off()
        resolve()
      }
    })
  })
}

function reminders(agent: Agent): { text: string }[] {
  return agent.session.snapshotEvents()
    .filter((e): e is SessionEvent<'user/message'> => e.type === 'user/message' && e.data.source.kind === 'repeat-tool-reminder')
    .map(e => ({
      text: e.data.content.map(block => block.type === 'text' ? block.text : '').join('|'),
    }))
}

describe('Next-gen Harness guardrails: edit-thrash, cross-tool errors, pre-completion verify, context meter', () => {
  it('detects same-file edit thrashing across interleaved shell failures with 0 false positives across distinct files', async () => {
    const ctx = await harness({ fileEditThresholds: [4, 7] }, new Set(['bash']))
    const adapter = new MockAdapter([
      toolCallResponse('e1', 'edit_file', { path: 'src/app.ts', patch: 'v1' }),
      toolCallResponse('b1', 'bash', { cmd: 'test1' }),
      toolCallResponse('e2', 'edit_file', { path: 'src/app.ts', patch: 'v2' }),
      toolCallResponse('b2', 'bash', { cmd: 'test2' }),
      toolCallResponse('e3', 'edit_file', { path: 'src/app.ts', patch: 'v3' }),
      toolCallResponse('b3', 'bash', { cmd: 'test3' }),
      toolCallResponse('e4', 'edit_file', { path: 'src/app.ts', patch: 'v4' }),
      textResponse('stopped thrashing'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('thrash-1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'fix app.ts' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(1)
    expect(found[0]!.text).toContain('Edit thrashing detected on "src/app.ts" (4 edits in this turn)')

    // Multi-file normal work (4 edits to 4 different files) -> 0 false positives
    const adapterMulti = new MockAdapter([
      toolCallResponse('m1', 'edit_file', { path: 'src/a.ts' }),
      toolCallResponse('m2', 'edit_file', { path: 'src/b.ts' }),
      toolCallResponse('m3', 'edit_file', { path: 'src/c.ts' }),
      toolCallResponse('m4', 'edit_file', { path: 'src/d.ts' }),
      textResponse('done multi'),
    ])
    ctx.llm.registerAdapter(['mock2'], adapterMulti)
    const agent2 = await ctx.agentLoop.create(SessionId('thrash-2'), { provider: 'mock2', model: 'mock' })
    agent2.followup(createUserMessage({ content: [{ type: 'text', text: 'refactor 4 files' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent2)
    expect(reminders(agent2)).toHaveLength(0)
  })

  it('detects cross-tool consecutive error streaks when opted in via crossToolErrorThresholds', async () => {
    const ctx = await harness({ crossToolErrorThresholds: [3] }, new Set(['edit_file', 'bash', 'probe_a']))
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'edit_file', { path: 'x.ts' }),
      toolCallResponse('c2', 'bash', { cmd: 'build' }),
      toolCallResponse('c3', 'probe_a', { q: '1' }),
      textResponse('pivoting'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('cross-err-1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'debug' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(1)
    expect(found[0]!.text).toContain('Consecutive cross-tool errors detected (3 failing calls in a row: edit_file -> bash -> probe_a)')
  })

  it('enforces Freehand-compliant Pre-Completion Verification Gate: steers once on unverified/failing edits, zero tax on verified edits or read-only Q&A', async () => {
    // Case 1: unverified mutation -> steered ONCE before stopping
    const ctx1 = await harness({ preCompletionVerify: true })
    const adapter1 = new MockAdapter([
      toolCallResponse('u1', 'edit_file', { path: 'packages/foo.ts' }),
      textResponse('I think I am done'),
      toolCallResponse('u2', 'bash', { cmd: 'vitest' }),
      textResponse('Verified and done'),
    ])
    ctx1.llm.registerAdapter(['mock'], adapter1)
    const agent1 = await ctx1.agentLoop.create(SessionId('precomp-unverified'), { provider: 'mock', model: 'mock' })
    agent1.followup(createUserMessage({ content: [{ type: 'text', text: 'edit foo' }], source: { kind: 'user' } }))
    await waitForIdle(ctx1, agent1)

    const found1 = reminders(agent1)
    expect(found1).toHaveLength(1)
    expect(found1[0]!.text).toContain('Pre-completion verification')
    expect(found1[0]!.text).toContain('packages/foo.ts')

    // Case 2: edit followed by PASSING verification -> 0 steers!
    const adapter2 = new MockAdapter([
      toolCallResponse('v1', 'edit_file', { path: 'packages/bar.ts' }),
      toolCallResponse('v2', 'bash', { cmd: 'vitest' }),
      textResponse('All tests green'),
    ])
    ctx1.llm.registerAdapter(['mock2'], adapter2)
    const agent2 = await ctx1.agentLoop.create(SessionId('precomp-verified'), { provider: 'mock2', model: 'mock' })
    agent2.followup(createUserMessage({ content: [{ type: 'text', text: 'edit bar' }], source: { kind: 'user' } }))
    await waitForIdle(ctx1, agent2)
    expect(reminders(agent2)).toHaveLength(0)

    // Case 3: pure Q&A / read-only -> 0 steers!
    const adapter3 = new MockAdapter([
      toolCallResponse('r1', 'read_file', { path: 'README.md' }),
      textResponse('Here is the explanation'),
    ])
    ctx1.llm.registerAdapter(['mock3'], adapter3)
    const agent3 = await ctx1.agentLoop.create(SessionId('precomp-readonly'), { provider: 'mock3', model: 'mock' })
    agent3.followup(createUserMessage({ content: [{ type: 'text', text: 'explain readme' }], source: { kind: 'user' } }))
    await waitForIdle(ctx1, agent3)
    expect(reminders(agent3)).toHaveLength(0)

    // Case 4: edit followed by FAILING verification -> steered ONCE mentioning failed check!
    const ctxFail = await harness({ preCompletionVerify: true }, new Set(['bash']))
    const adapter4 = new MockAdapter([
      toolCallResponse('f1', 'edit_file', { path: 'packages/baz.ts' }),
      toolCallResponse('f2', 'bash', { cmd: 'vitest' }),
      textResponse('Done anyway'),
      textResponse('Actually bash failed; reporting failure explicitly.'),
    ])
    ctxFail.llm.registerAdapter(['mock'], adapter4)
    const agent4 = await ctxFail.agentLoop.create(SessionId('precomp-failed-check'), { provider: 'mock', model: 'mock' })
    agent4.followup(createUserMessage({ content: [{ type: 'text', text: 'edit baz' }], source: { kind: 'user' } }))
    await waitForIdle(ctxFail, agent4)
    const found4 = reminders(agent4)
    expect(found4).toHaveLength(1)
    expect(found4[0]!.text).toContain('latest check (bash) failed')
  })

  it('emits coarse Context Pressure Meter notices once per tier (>=72%, >=88%) and stays silent under normal load', async () => {
    let fakeTokens = 40_000
    const ctx = await harness({ contextPressureMeter: true })
    ctx.provide('tokenMeter')
    ctx.set('tokenMeter' as never, {
      measure: () => ({ totalTokens: fakeTokens }),
    } as never)
    const adapter = new MockAdapter([
      toolCallResponse('m1', 'probe_a', { step: 1 }),
      toolCallResponse('m2', 'probe_b', { step: 2 }),
      toolCallResponse('m3', 'probe_a', { step: 3 }),
      textResponse('finished cleanly'),
    ])
    adapter.resolveModel = async (provider: string, model: string) => ({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 100_000 },
    })
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('meter-1'), { provider: 'mock', model: 'mock' })

    // Advance fake token pressure across steps: 40% -> 76% -> 78% (no duplicate) -> 90%
    let stepCalls = 0
    ctx.on('tools/post-execute', async (_exec, _res, next) => {
      stepCalls += 1
      if (stepCalls === 1) fakeTokens = 76_000
      else if (stepCalls === 2) fakeTokens = 78_000
      else if (stepCalls === 3) fakeTokens = 90_000
      return next()
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'work' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const meterNotices = reminders(agent).filter(r => r.text.startsWith('[Context Meter]'))
    expect(meterNotices).toHaveLength(2)
    expect(meterNotices[0]!.text).toContain('76%')
    expect(meterNotices[1]!.text).toContain('90%')
  })

  it('aligns Context Pressure Meter with preset-isolated compaction threshold budget (e.g. Web 20% compaction on 1M window)', async () => {
    let fakeTokens = 100_000
    const ctx = await harness({ contextPressureMeter: true })
    ctx.provide('tokenMeter')
    ctx.set('tokenMeter' as never, {
      measure: () => ({ totalTokens: fakeTokens }),
    } as never)
    // Simulate Web preset-isolated compaction (host ctx has no compaction; preset resolves 200k budget on 1M window)
    ctx.provide('agentPresets')
    ctx.set('agentPresets' as never, {
      serviceFor: (_agent: Agent, name: string) => name === 'compaction'
        ? { resolveActivePressureBudgetTokens: () => 200_000 }
        : undefined,
    } as never)

    const adapter = new MockAdapter([
      toolCallResponse('p1', 'probe_a', { step: 1 }),
      toolCallResponse('p2', 'probe_b', { step: 2 }),
      textResponse('wrapped up before 200k compaction'),
    ])
    adapter.resolveModel = async (provider: string, model: string) => ({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 1_000_000 },
    })
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('meter-preset-budget'), { provider: 'mock', model: 'mock' })

    let calls = 0
    ctx.on('tools/post-execute', async (_exec, _res, next) => {
      calls += 1
      if (calls === 1) fakeTokens = 150_000 // 75% of 200k compaction budget (only 15% of 1M raw window!)
      else if (calls === 2) fakeTokens = 180_000 // 90% of 200k compaction budget
      return next()
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'long task' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const meterNotices = reminders(agent).filter(r => r.text.startsWith('[Context Meter]'))
    expect(meterNotices).toHaveLength(2)
    expect(meterNotices[0]!.text).toContain('75% of compaction budget used (~150k/200k tokens; window 1000k)')
    expect(meterNotices[1]!.text).toContain('90% of compaction budget used (~180k/200k tokens; window 1000k)')
  })
})
