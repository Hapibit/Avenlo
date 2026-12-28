import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture, executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRegistry } from '@deepseek-ai/dsh-tools'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as RepeatToolGuard from '@deepseek-ai/dsh-repeat-tool-reminder'
import type { Config } from '@deepseek-ai/dsh-repeat-tool-reminder'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

async function harness(config: Config = {}, failTools: ReadonlySet<string> = new Set()): Promise<Context> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(RepeatToolGuard, config)
  for (const name of ['edit_file', 'read_file', 'bash', 'pwsh', 'probe_a', 'probe_b']) {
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

function reminders(agent: Agent): { text: string; source: unknown }[] {
  return agent.session.snapshotEvents()
    .filter((e): e is SessionEvent<'user/message'> => e.type === 'user/message' && e.data.source.kind === 'repeat-tool-reminder')
    .map(e => ({
      text: e.data.content.map(block => block.type === 'text' ? block.text : '').join('|'),
      source: e.data.source,
    }))
}

describe('Next-gen Harness guardrails: edit-thrash, cross-tool errors, pre-completion verify, context meter', () => {
  it('detects same-file edit thrashing across interleaved shell failures with 0 false positives across distinct files', async () => {
    const ctx = await harness({ fileEditThresholds: [4, 7] }, new Set(['bash']))
    onTestFinished(async () => { await ctx.fiber.dispose() })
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
    const agent = await ctx.agentLoop.create(brandString<SessionId>('thrash-1'), { provider: 'mock', model: 'mock' })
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
    const agent2 = await ctx.agentLoop.create(brandString<SessionId>('thrash-2'), { provider: 'mock2', model: 'mock' })
    agent2.followup(createUserMessage({ content: [{ type: 'text', text: 'refactor 4 files' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent2)
    expect(reminders(agent2)).toHaveLength(0)
  })

  it('detects cross-tool consecutive error streaks when opted in via crossToolErrorThresholds', async () => {
    const ctx = await harness({ crossToolErrorThresholds: [3] }, new Set(['edit_file', 'bash', 'probe_a']))
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'edit_file', { path: 'x.ts' }),
      toolCallResponse('c2', 'bash', { cmd: 'build' }),
      toolCallResponse('c3', 'probe_a', { q: '1' }),
      textResponse('pivoting'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('cross-err-1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'debug' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(1)
    expect(found[0]!.text).toContain('Consecutive cross-tool errors detected (3 failing calls in a row: edit_file -> bash -> probe_a)')
  })

  it('enforces Pre-Completion Verification Gate: steers once on unverified/failing edits, zero tax on verified edits or read-only Q&A', async () => {
    // Case 1: unverified mutation -> steered ONCE before stopping
    const ctx1 = await harness({ preCompletionVerify: true })
    onTestFinished(async () => { await ctx1.fiber.dispose() })
    const adapter1 = new MockAdapter([
      toolCallResponse('u1', 'edit_file', { path: 'packages/foo.ts' }),
      textResponse('I think I am done'),
      toolCallResponse('u2', 'bash', { cmd: 'vitest' }),
      textResponse('Verified and done'),
    ])
    ctx1.llm.registerAdapter(['mock'], adapter1)
    const agent1 = await ctx1.agentLoop.create(brandString<SessionId>('precomp-unverified'), { provider: 'mock', model: 'mock' })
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
    const agent2 = await ctx1.agentLoop.create(brandString<SessionId>('precomp-verified'), { provider: 'mock2', model: 'mock' })
    agent2.followup(createUserMessage({ content: [{ type: 'text', text: 'edit bar' }], source: { kind: 'user' } }))
    await waitForIdle(ctx1, agent2)
    expect(reminders(agent2)).toHaveLength(0)

    // Case 3: pure Q&A / read-only -> 0 steers!
    const adapter3 = new MockAdapter([
      toolCallResponse('r1', 'read_file', { path: 'README.md' }),
      textResponse('Here is the explanation'),
    ])
    ctx1.llm.registerAdapter(['mock3'], adapter3)
    const agent3 = await ctx1.agentLoop.create(brandString<SessionId>('precomp-readonly'), { provider: 'mock3', model: 'mock' })
    agent3.followup(createUserMessage({ content: [{ type: 'text', text: 'explain readme' }], source: { kind: 'user' } }))
    await waitForIdle(ctx1, agent3)
    expect(reminders(agent3)).toHaveLength(0)

    // Case 4: edit followed by FAILING verification -> steered ONCE mentioning failed check!
    const ctxFail = await harness({ preCompletionVerify: true }, new Set(['bash']))
    onTestFinished(async () => { await ctxFail.fiber.dispose() })
    const adapter4 = new MockAdapter([
      toolCallResponse('f1', 'edit_file', { path: 'packages/baz.ts' }),
      toolCallResponse('f2', 'bash', { cmd: 'vitest' }),
      textResponse('Done anyway'),
      textResponse('Actually bash failed; reporting failure explicitly.'),
    ])
    ctxFail.llm.registerAdapter(['mock'], adapter4)
    const agent4 = await ctxFail.agentLoop.create(brandString<SessionId>('precomp-failed-check'), { provider: 'mock', model: 'mock' })
    agent4.followup(createUserMessage({ content: [{ type: 'text', text: 'edit baz' }], source: { kind: 'user' } }))
    await waitForIdle(ctxFail, agent4)
    const found4 = reminders(agent4)
    expect(found4).toHaveLength(1)
    expect(found4[0]!.text).toContain('latest check (bash) failed')
  })

  it('tracks apply_patch mutations and never clears mutatedPathsSinceCheck on read-only/git/list shell commands', async () => {
    const ctx = await harness({ preCompletionVerify: true })
    onTestFinished(async () => { await ctx.fiber.dispose() })
    ctx.tools.register(defineContentToolFixture({
      name: 'apply_patch',
      description: 'apply_patch',
      parameters: {},
      async execute() { return [{ type: 'text', text: 'apply_patch:ok' }] },
    }))

    // Case 1: apply_patch with *** Update File header followed ONLY by read-only/git/list shell commands -> MUST still steer!
    const adapterReadOnlyAfterPatch = new MockAdapter([
      toolCallResponse('ap1', 'apply_patch', {
        input: '*** Begin Patch\n*** Update File: packages/guard/sample.ts\n@@\n-old\n+new\n*** End Patch',
      }),
      toolCallResponse('s1', 'bash', { command: 'git status' }),
      toolCallResponse('s2', 'pwsh', { command: 'Get-ChildItem' }),
      toolCallResponse('s3', 'bash', { command: 'ls -la' }),
      toolCallResponse('s4', 'bash', { command: 'git diff' }),
      textResponse('Looks clean, done'),
      toolCallResponse('v1', 'bash', { command: 'pnpm test' }),
      textResponse('Now verified with pnpm test'),
    ])
    ctx.llm.registerAdapter(['mock-ro-patch'], adapterReadOnlyAfterPatch)
    const agent1 = await ctx.agentLoop.create(brandString<SessionId>('precomp-apply-patch-ro'), { provider: 'mock-ro-patch', model: 'mock' })
    agent1.followup(createUserMessage({ content: [{ type: 'text', text: 'patch sample.ts' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent1)

    const found1 = reminders(agent1)
    expect(found1).toHaveLength(1)
    expect(found1[0]!.text).toContain('Pre-completion verification')
    expect(found1[0]!.text).toContain('packages/guard/sample.ts')

    // Case 2: apply_patch with opaque patch string (no *** File header) falls back to synthetic 'apply_patch' marker -> MUST steer!
    const adapterOpaquePatch = new MockAdapter([
      toolCallResponse('ap2', 'apply_patch', { patch: '@@ -1 +1 @@\n-a\n+b' }),
      toolCallResponse('s5', 'bash', { command: 'cd dsh && git log -n 3 && pwd' }),
      textResponse('Done without verifying'),
      textResponse('Reported unverified apply_patch'),
    ])
    ctx.llm.registerAdapter(['mock-opaque-patch'], adapterOpaquePatch)
    const agent2 = await ctx.agentLoop.create(brandString<SessionId>('precomp-apply-patch-opaque'), { provider: 'mock-opaque-patch', model: 'mock' })
    agent2.followup(createUserMessage({ content: [{ type: 'text', text: 'apply opaque patch' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent2)

    const found2 = reminders(agent2)
    expect(found2).toHaveLength(1)
    expect(found2[0]!.text).toContain('Pre-completion verification')
    expect(found2[0]!.text).toContain('apply_patch')

    // Case 3: apply_patch followed by real bash verification (`pnpm test`) -> clears mutatedPathsSinceCheck (0 steers!)
    const adapterBashVerify = new MockAdapter([
      toolCallResponse('ap3', 'apply_patch', {
        input: '*** Begin Patch\n*** Add File: packages/guard/added.ts\n+export const x = 1\n*** End Patch',
      }),
      toolCallResponse('v2', 'bash', { command: 'pnpm test' }),
      textResponse('All tests passed'),
    ])
    ctx.llm.registerAdapter(['mock-bash-verify'], adapterBashVerify)
    const agent3 = await ctx.agentLoop.create(brandString<SessionId>('precomp-bash-verify'), { provider: 'mock-bash-verify', model: 'mock' })
    agent3.followup(createUserMessage({ content: [{ type: 'text', text: 'add file and test' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent3)
    expect(reminders(agent3)).toHaveLength(0)

    // Case 4: edit followed by real pwsh verification (`pnpm run typecheck`) -> clears mutatedPathsSinceCheck (0 steers!)
    const adapterPwshVerify = new MockAdapter([
      toolCallResponse('e4', 'edit_file', { path: 'packages/guard/typed.ts' }),
      toolCallResponse('v3', 'pwsh', { command: 'Set-Location dsh; pnpm run typecheck' }),
      textResponse('Typecheck green'),
    ])
    ctx.llm.registerAdapter(['mock-pwsh-verify'], adapterPwshVerify)
    const agent4 = await ctx.agentLoop.create(brandString<SessionId>('precomp-pwsh-verify'), { provider: 'mock-pwsh-verify', model: 'mock' })
    agent4.followup(createUserMessage({ content: [{ type: 'text', text: 'edit and typecheck' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent4)
    expect(reminders(agent4)).toHaveLength(0)
  })

  it('emits coarse Context Pressure Meter notices once per tier (>=72%, >=88%) and stays silent under normal load', async () => {
    let fakeTokens = 40_000
    const ctx = await harness({ contextPressureMeter: true })
    onTestFinished(async () => { await ctx.fiber.dispose() })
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
    const agent = await ctx.agentLoop.create(brandString<SessionId>('meter-1'), { provider: 'mock', model: 'mock' })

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
    onTestFinished(async () => { await ctx.fiber.dispose() })
    ctx.provide('tokenMeter')
    ctx.set('tokenMeter' as never, {
      measure: () => ({ totalTokens: fakeTokens }),
    } as never)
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
    const agent = await ctx.agentLoop.create(brandString<SessionId>('meter-preset-budget'), { provider: 'mock', model: 'mock' })

    let calls = 0
    ctx.on('tools/post-execute', async (_exec, _res, next) => {
      calls += 1
      if (calls === 1) fakeTokens = 150_000
      else if (calls === 2) fakeTokens = 180_000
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

describe('shell-vs-dedicated-read nudge & read-only selfCritiqueOnRecovery', () => {
  it('nudges at most once per turn on plain shell read/search commands only when dedicated `read` is visible, and skips build/test/git/redirect commands', async () => {
    const ctx = await harness()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    ctx.tools.register(defineContentToolFixture({
      name: 'read',
      description: 'dedicated read',
      parameters: {},
      async execute() {
        return [{ type: 'text', text: 'read:ok' }]
      },
    }))

    const adapter = new MockAdapter([
      toolCallResponse('s1', 'bash', { command: 'git status' }),
      toolCallResponse('s2', 'bash', { command: 'pnpm exec vitest run | grep PASS' }),
      toolCallResponse('s3', 'pwsh', { command: 'tsc --noEmit' }),
      toolCallResponse('s4', 'bash', { command: 'cat a.txt > b.txt' }),
      toolCallResponse('r1', 'bash', { command: 'cat src/app.ts' }),
      toolCallResponse('r2', 'bash', { command: 'grep -rn "foo" src/' }),
      textResponse('turn 1 done'),
      toolCallResponse('r3', 'pwsh', { command: 'Get-Content src/app.ts -TotalCount 20' }),
      toolCallResponse('r4', 'pwsh', { command: 'Select-String -Pattern bar -Path src/*.ts' }),
      textResponse('turn 2 done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('shell-read-visible'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect more' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const found = reminders(agent)
    expect(found).toHaveLength(2)
    expect(found[0]!.source).toEqual({
      kind: 'repeat-tool-reminder',
      form: 'notice',
      summary: 'prefer-dedicated-read-tool',
    })
    expect(found[1]!.source).toEqual({
      kind: 'repeat-tool-reminder',
      form: 'notice',
      summary: 'prefer-dedicated-read-tool',
    })
  })

  it('never emits shell-vs-read nudge when `read` is absent or restricted (minimal preset / scoped deny)', async () => {
    const ctxNoRead = await harness()
    onTestFinished(async () => { await ctxNoRead.fiber.dispose() })
    const adapter1 = new MockAdapter([
      toolCallResponse('m1', 'bash', { command: 'cat src/app.ts' }),
      toolCallResponse('m2', 'pwsh', { command: 'Get-Content src/app.ts' }),
      textResponse('done without read'),
    ])
    ctxNoRead.llm.registerAdapter(['mock'], adapter1)
    const agent1 = await ctxNoRead.agentLoop.create(brandString<SessionId>('shell-read-absent'), { provider: 'mock', model: 'mock' })
    agent1.followup(createUserMessage({ content: [{ type: 'text', text: 'read file' }], source: { kind: 'user' } }))
    await waitForIdle(ctxNoRead, agent1)
    expect(reminders(agent1)).toHaveLength(0)

    const ctxRestricted = await harness()
    onTestFinished(async () => { await ctxRestricted.fiber.dispose() })
    ctxRestricted.tools.register(defineContentToolFixture({
      name: 'read',
      description: 'dedicated read',
      parameters: {},
      async execute() {
        return [{ type: 'text', text: 'read:ok' }]
      },
    }))
    const adapter2 = new MockAdapter([
      toolCallResponse('d1', 'bash', { command: 'ls -la src/' }),
      toolCallResponse('d2', 'pwsh', { command: 'Select-String -Pattern x -Path src/*' }),
      textResponse('done restricted'),
    ])
    ctxRestricted.llm.registerAdapter(['mock'], adapter2)
    const agent2 = await ctxRestricted.agentLoop.create(brandString<SessionId>('shell-read-restricted'), { provider: 'mock', model: 'mock' })
    agent2.ctx.tools.restrict({ deny: ['read'] })
    agent2.followup(createUserMessage({ content: [{ type: 'text', text: 'list' }], source: { kind: 'user' } }))
    await waitForIdle(ctxRestricted, agent2)
    expect(reminders(agent2)).toHaveLength(0)
  })

  it('respects downstream block ordering in tools/post-execute before setting shellReadNudgedThisTurn or turnRecoveredAfterError', async () => {
    const ctx = await harness({ selfCritiqueOnRecovery: true }, new Set(['probe_a']))
    onTestFinished(async () => { await ctx.fiber.dispose() })
    ctx.tools.register(defineContentToolFixture({
      name: 'read',
      description: 'dedicated read',
      parameters: {},
      async execute() {
        return [{ type: 'text', text: 'read:ok' }]
      },
    }))
    let blockNextBashCall = true
    ctx.on('tools/post-execute', async (exec, _res, next) => {
      if (exec.name === 'bash' && blockNextBashCall) {
        blockNextBashCall = false
        return {
          kind: 'block' as const,
          feedback: [{ type: 'text' as const, text: 'blocked downstream' }],
        }
      }
      return next()
    })

    const adapter1 = new MockAdapter([
      toolCallResponse('f1', 'probe_a', { step: 1 }),
      toolCallResponse('f2', 'probe_a', { step: 2 }),
      toolCallResponse('b1', 'bash', { command: 'cat blocked.ts' }),
      textResponse('stopped blocked'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter1)
    const agent1 = await ctx.agentLoop.create(brandString<SessionId>('downstream-block-order-1'), { provider: 'mock', model: 'mock' })
    agent1.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent1)
    expect(reminders(agent1)).toHaveLength(0)

    blockNextBashCall = true
    const adapter2 = new MockAdapter([
      toolCallResponse('b2', 'bash', { command: 'cat first.ts' }),
      toolCallResponse('b3', 'bash', { command: 'cat second.ts' }),
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock2'], adapter2)
    const agent2 = await ctx.agentLoop.create(brandString<SessionId>('downstream-block-order-2'), { provider: 'mock2', model: 'mock' })
    agent2.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent2)
    const found2 = reminders(agent2)
    expect(found2).toHaveLength(1)
    expect(found2[0]!.source).toEqual({
      kind: 'repeat-tool-reminder',
      form: 'notice',
      summary: 'prefer-dedicated-read-tool',
    })
  })

  it('enforces read-only selfCritiqueOnRecovery without forcing or pushing memory tools across all visibility modes', async () => {
    // 1. Default config (selfCritiqueOnRecovery: false) -> 0 steers even after >=2 errors + recovery
    const ctxDefault = await harness({}, new Set(['probe_a']))
    onTestFinished(async () => { await ctxDefault.fiber.dispose() })
    ctxDefault.llm.registerAdapter(['mock'], new MockAdapter([
      toolCallResponse('d1', 'probe_a', { n: 1 }),
      toolCallResponse('d2', 'probe_a', { n: 2 }),
      toolCallResponse('d3', 'probe_b', { ok: true }),
      textResponse('done'),
    ]))
    const agentDefault = await ctxDefault.agentLoop.create(brandString<SessionId>('sc-default-off'), { provider: 'mock', model: 'mock' })
    agentDefault.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctxDefault, agentDefault)
    expect(reminders(agentDefault)).toHaveLength(0)

    // 2. Enabled: casual chat, 1-shot clean turn, and single-error recovery -> 0 steers
    const ctxEnabled = await harness({ selfCritiqueOnRecovery: true, preCompletionVerify: true }, new Set(['probe_a']))
    onTestFinished(async () => { await ctxEnabled.fiber.dispose() })
    ctxEnabled.llm.registerAdapter(['casual'], new MockAdapter([
      textResponse('hello there!'),
    ]))
    const agentCasual = await ctxEnabled.agentLoop.create(brandString<SessionId>('sc-casual'), { provider: 'casual', model: 'mock' })
    agentCasual.followup(createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }))
    await waitForIdle(ctxEnabled, agentCasual)
    expect(reminders(agentCasual)).toHaveLength(0)

    ctxEnabled.llm.registerAdapter(['oneshot'], new MockAdapter([
      toolCallResponse('o1', 'probe_b', { ok: true }),
      textResponse('clean 1-shot done'),
    ]))
    const agentOneShot = await ctxEnabled.agentLoop.create(brandString<SessionId>('sc-oneshot'), { provider: 'oneshot', model: 'mock' })
    agentOneShot.followup(createUserMessage({ content: [{ type: 'text', text: 'read' }], source: { kind: 'user' } }))
    await waitForIdle(ctxEnabled, agentOneShot)
    expect(reminders(agentOneShot)).toHaveLength(0)

    ctxEnabled.llm.registerAdapter(['single-err'], new MockAdapter([
      toolCallResponse('s1', 'probe_a', { n: 1 }),
      toolCallResponse('s2', 'probe_b', { ok: true }),
      textResponse('recovered from 1 error'),
    ]))
    const agentSingleErr = await ctxEnabled.agentLoop.create(brandString<SessionId>('sc-single-err'), { provider: 'single-err', model: 'mock' })
    agentSingleErr.followup(createUserMessage({ content: [{ type: 'text', text: 'fix' }], source: { kind: 'user' } }))
    await waitForIdle(ctxEnabled, agentSingleErr)
    expect(reminders(agentSingleErr)).toHaveLength(0)

    // 3a. Without dedicated `read` -> strictly read-only inspection verification, no memory-tool push
    ctxEnabled.llm.registerAdapter(['recover-minimal'], new MockAdapter([
      toolCallResponse('r1', 'probe_a', { n: 1 }),
      toolCallResponse('r2', 'probe_a', { n: 2 }),
      toolCallResponse('r3', 'probe_b', { ok: true }),
      textResponse('initially done'),
      toolCallResponse('r4', 'read_file', { path: 'verified.ts' }),
      textResponse('self-critique complete'),
    ]))
    const agentMinimal = await ctxEnabled.agentLoop.create(brandString<SessionId>('sc-recover-minimal'), { provider: 'recover-minimal', model: 'mock' })
    agentMinimal.followup(createUserMessage({ content: [{ type: 'text', text: 'investigate' }], source: { kind: 'user' } }))
    await waitForIdle(ctxEnabled, agentMinimal)
    const foundMinimal = reminders(agentMinimal)
    expect(foundMinimal).toHaveLength(1)
    expect(foundMinimal[0]!.text).toContain('Self-critique gate (post-error recovery)')
    expect(foundMinimal[0]!.text).toContain('read-only verification (inspection, test, or lint output)')
    expect(foundMinimal[0]!.text).not.toMatch(/avenlo_memory|avenlo_tools_search|remember/iu)
    expect(foundMinimal[0]!.source).toEqual({
      kind: 'repeat-tool-reminder',
      form: 'notice',
      summary: 'recovery-self-critique',
    })

    // 3b. Even when `read`, `avenlo_memory_remember`, `avenlo_tools_search`, AND PTC `run_code` are visible,
    // recovery guidance MUST stay strictly read-only and MUST NOT force or push memory tools!
    const ctxFull = await harness({ selfCritiqueOnRecovery: true, preCompletionVerify: true }, new Set(['probe_a']))
    onTestFinished(async () => { await ctxFull.fiber.dispose() })
    for (const toolName of ['read', 'avenlo_memory_remember', 'avenlo_tools_search']) {
      ctxFull.tools.register(defineContentToolFixture({
        name: toolName,
        description: toolName,
        parameters: {},
        async execute() { return [{ type: 'text', text: 'ok' }] },
      }))
    }
    const runCodeEntry = defineContentToolFixture({
      name: 'run_code',
      description: 'run ptc code',
      parameters: {},
      async execute() { return [{ type: 'text', text: 'ok' }] },
    })
    ctxFull.llm.registerAdapter(['recover-full'], new MockAdapter([
      toolCallResponse('rf1', 'probe_a', { n: 1 }),
      toolCallResponse('rf2', 'probe_a', { n: 2 }),
      toolCallResponse('rf3', 'probe_b', { ok: true }),
      textResponse('initially done'),
      textResponse('self-critique complete'),
    ]))
    const agentFull = await ctxFull.agentLoop.create(brandString<SessionId>('sc-recover-full'), { provider: 'recover-full', model: 'mock' })
    let includedFull: Pick<ToolRegistry, 'get' | 'getAll'> | undefined
    agentFull.ctx.tools.setRoot({
      register() { return () => {} },
      include(source) {
        includedFull = source
        return () => { includedFull = undefined }
      },
      get(name, scope) {
        if (name === 'run_code') return runCodeEntry
        return includedFull?.get(name, scope)
      },
      getAll(scope) {
        return [runCodeEntry, ...(includedFull?.getAll(scope) ?? [])]
      },
    })
    agentFull.followup(createUserMessage({ content: [{ type: 'text', text: 'investigate' }], source: { kind: 'user' } }))
    await waitForIdle(ctxFull, agentFull)
    const foundFull = reminders(agentFull)
    expect(foundFull).toHaveLength(1)
    expect(foundFull[0]!.text).toContain('Self-critique gate (post-error recovery)')
    expect(foundFull[0]!.text).toContain('read-only verification (`read`, test, or lint output)')
    expect(foundFull[0]!.text).not.toContain('avenlo_memory_remember')
    expect(foundFull[0]!.text).not.toContain('avenlo_tools_search')
    expect(foundFull[0]!.text).not.toContain('run_code')
    expect(foundFull[0]!.text).not.toMatch(/memory/iu)

    // 4. When preCompletionVerify already steered on the turn, selfCritiqueOnRecovery stays suppressed
    ctxEnabled.llm.registerAdapter(['precomp-wins'], new MockAdapter([
      toolCallResponse('p1', 'probe_a', { n: 1 }),
      toolCallResponse('p2', 'probe_a', { n: 2 }),
      toolCallResponse('p3', 'edit_file', { path: 'src/fixed.ts' }),
      textResponse('done without verify'),
      toolCallResponse('p4', 'bash', { command: 'vitest run' }),
      textResponse('verified and done'),
    ]))
    const agentPreComp = await ctxEnabled.agentLoop.create(brandString<SessionId>('sc-suppressed-by-precomp'), { provider: 'precomp-wins', model: 'mock' })
    agentPreComp.followup(createUserMessage({ content: [{ type: 'text', text: 'patch' }], source: { kind: 'user' } }))
    await waitForIdle(ctxEnabled, agentPreComp)
    const foundPreComp = reminders(agentPreComp)
    expect(foundPreComp).toHaveLength(1)
    expect(foundPreComp[0]!.source).toEqual({
      kind: 'repeat-tool-reminder',
      form: 'notice',
      summary: 'pre-completion verification',
    })
  })

  it('ignores nested subagent/child tool failures (exec.parent !== undefined) so they never pollute parent error/recovery counters', async () => {
    const ctx = await harness({ selfCritiqueOnRecovery: true, crossToolErrorThresholds: [2] }, new Set(['probe_a']))
    onTestFinished(async () => { await ctx.fiber.dispose() })
    ctx.tools.register(defineContentToolFixture({
      name: 'wrapper',
      description: 'runs nested failing calls then succeeds',
      parameters: {},
      async execute(_args, exec) {
        if (exec.parent === undefined) {
          for (let i = 0; i < 3; i += 1) {
            await executeToolFixture(ctx, {
              callId: brandString<ToolCallId>(`${exec.callId}:child:${String(i)}`),
              name: 'probe_a',
              arguments: { i },
              ...exec.agent === undefined ? {} : { agent: exec.agent },
              parent: { token: exec.token, host: exec.host },
              signal: exec.signal,
            })
          }
        }
        return [{ type: 'text', text: 'wrapper:ok' }]
      },
    }))
    ctx.llm.registerAdapter(['mock'], new MockAdapter([
      toolCallResponse('w1', 'wrapper', {}),
      textResponse('done'),
    ]))
    const agent = await ctx.agentLoop.create(brandString<SessionId>('nested-no-recovery-pollute'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)
    expect(reminders(agent)).toHaveLength(0)
  })

  it('preserves mutatedPathsSinceCheck, lastVerifyFailed, and fileEditCounts on mid-run steer (step > 1) while resetting repeat/error streaks', async () => {
    const ctx = await harness({
      thresholds: [3],
      fileEditThresholds: [3],
      preCompletionVerify: true,
    }, new Set(['bash']))
    onTestFinished(async () => { await ctx.fiber.dispose() })

    let steeredA = false
    ctx.llm.registerAdapter(['mock-a'], new MockAdapter([
      toolCallResponse('e1', 'edit_file', { path: 'src/target.ts', v: 1 }),
      toolCallResponse('b1', 'bash', { cmd: 'vitest' }),
      toolCallResponse('r1', 'probe_a', { q: 'same' }),
      toolCallResponse('r2', 'probe_a', { q: 'same' }),
      toolCallResponse('r3', 'probe_a', { q: 'same' }),
      textResponse('stopping without re-verifying'),
      textResponse('reported bash failure'),
    ]))
    const agentA = await ctx.agentLoop.create(brandString<SessionId>('steer-preserves-verify-a'), { provider: 'mock-a', model: 'mock' })
    ctx.on('tools/post-execute', async (exec, _res, next) => {
      if (exec.agent === agentA && !steeredA && exec.name === 'probe_a' && exec.callId === 'r2') {
        steeredA = true
        agentA.steer(createUserMessage({ content: [{ type: 'text', text: 'also check edge case' }], source: { kind: 'user' } }))
      }
      return next()
    })
    agentA.followup(createUserMessage({ content: [{ type: 'text', text: 'fix target' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agentA)

    const foundA = reminders(agentA)
    expect(foundA.some(r => r.text.includes('repeating the exact same tool call'))).toBe(false)
    expect(foundA.some(r => (
      r.text.includes('Pre-completion verification: the latest check (bash) failed after modifying src/target.ts')
    ))).toBe(true)

    let steeredB = false
    ctx.llm.registerAdapter(['mock-b'], new MockAdapter([
      toolCallResponse('e1b', 'edit_file', { path: 'src/target.ts', v: 1 }),
      toolCallResponse('r1b', 'probe_a', { q: 'other' }),
      toolCallResponse('e2b', 'edit_file', { path: 'src/target.ts', v: 2 }),
      toolCallResponse('e3b', 'edit_file', { path: 'src/target.ts', v: 3 }),
      textResponse('stopping without verify'),
      textResponse('verified'),
    ]))
    const agentB = await ctx.agentLoop.create(brandString<SessionId>('steer-preserves-verify-b'), { provider: 'mock-b', model: 'mock' })
    ctx.on('tools/post-execute', async (exec, _res, next) => {
      if (exec.agent === agentB && !steeredB && exec.name === 'probe_a' && exec.callId === 'r1b') {
        steeredB = true
        agentB.steer(createUserMessage({ content: [{ type: 'text', text: 'keep patching' }], source: { kind: 'user' } }))
      }
      return next()
    })
    agentB.followup(createUserMessage({ content: [{ type: 'text', text: 'patch target' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agentB)

    const foundB = reminders(agentB)
    expect(foundB.some(r => r.text.includes('Edit thrashing detected on "src/target.ts" (3 edits in this turn)'))).toBe(true)
    expect(foundB.some(r => (
      r.text.includes('Pre-completion verification: you modified src/target.ts in this turn without running a verification check')
    ))).toBe(true)
  })

  it('suppresses pre-completion verification and post-error self-critique gates during active Skydive turns', async () => {
    const ctx = await harness({ preCompletionVerify: true, selfCritiqueOnRecovery: true }, new Set(['probe_a']))
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const sid = brandString<SessionId>('skydive-no-critique')
    ;(ctx.provide as (name: string, value: unknown) => void)('avenloSkydiveTurns', new Set([sid]))
    ctx.llm.registerAdapter(['sky-err'], new MockAdapter([
      toolCallResponse('s1', 'probe_a', { n: 1 }),
      toolCallResponse('s2', 'probe_a', { n: 2 }),
      toolCallResponse('s3', 'probe_b', { ok: true }),
      textResponse('already done'),
    ]))
    const agent = await ctx.agentLoop.create(sid, { provider: 'sky-err', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'open app' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)
    expect(reminders(agent)).toHaveLength(0)
  })

  it('skips repeat/oscillation observation during active Skydive turns (5 identical avenlo_observe_act calls)', async () => {
    const ctx = await harness({ preCompletionVerify: true, selfCritiqueOnRecovery: true })
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const sid = brandString<SessionId>('skydive-no-repeat-obs')
    ;(ctx.provide as (name: string, value: unknown) => void)('avenloSkydiveTurns', new Set([sid]))
    const actArgs = { action: 'press_key', key: 'ArrowUp', target: 'screen' }
    ctx.llm.registerAdapter(['sky-rep'], new MockAdapter([
      toolCallResponse('a1', 'avenlo_observe_act', actArgs),
      toolCallResponse('a2', 'avenlo_observe_act', actArgs),
      toolCallResponse('a3', 'avenlo_observe_act', actArgs),
      toolCallResponse('a4', 'avenlo_observe_act', actArgs),
      toolCallResponse('a5', 'avenlo_observe_act', actArgs),
      textResponse('done'),
    ]))
    const agent = await ctx.agentLoop.create(sid, { provider: 'sky-rep', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'move up' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)
    expect(reminders(agent)).toHaveLength(0)
  })
})
