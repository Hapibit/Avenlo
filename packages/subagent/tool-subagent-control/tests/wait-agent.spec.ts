import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { emitAgentEvent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import { createUserMessage, HarnessError, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import { projectToolSchema } from '@deepseek-ai/dsh-tools'
import { textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { mountWorkingDirectoryFixture } from '../../subagent/tests/working-directory-fixture.ts'
import * as control from '../src/index.ts'
import { parkParent } from './park-parent.ts'
import { TestSessionQuery } from './test-session-query.ts'

interface GatedEntry {
  readonly chunks: StreamChunk[]
  readonly gate?: Promise<undefined>
}

class GatedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly script: GatedEntry[]) {
    super()
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.script.shift()
    if (!entry) throw new Error('GatedAdapter: script exhausted')
    if (entry.gate) await entry.gate
    for (const chunk of entry.chunks) {
      if (options.signal?.aborted) throw new Error('aborted')
      yield chunk
    }
  }
}

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

async function setupSubagentLoop(adapter: GatedAdapter) {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  const root = mkdtempSync(join(tmpdir(), 'dsh-wait-agent-all-'))
  roots.push(root)
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(AgentLoop, {})
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(control)
  ctx.llm.registerAdapter(['mock'], adapter)
  const parent = await ctx.agentLoop.create(brandString<SessionId>('parent'), { provider: 'mock', model: 'mock' })
  parkParent(ctx, parent)
  return { ctx, parent, adapter }
}

async function setup() {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, systemPrompt: { includeRuntimeContext: false } })
  const harness = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(SubagentRuntime)
  const fiber = await ctx.plugin(control)
  const handle = await ctx.agents.create({ sessionId: brandString<SessionId>('waiting') })
  const other = await harness.create(brandString<SessionId>('other'))
  return { ctx, harness, fiber, handle, agent: handle.agent, other }
}

function input(text = 'new input') {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** Observe body admission through the real execution waterfall before triggering competing events. */
async function startWait(ctx: Context, agent: Agent, args: unknown = {}, signal = new AbortController().signal, callId = 'wait', rootCallId = callId) {
  const entered = Promise.withResolvers<undefined>()
  const off = ctx.on('tools/execute', (exec, next) => {
    const result = next()
    if (exec.name === 'wait_agent' && exec.agent === agent) entered.resolve(undefined)
    return result
  })
  const result = executeToolFixture(ctx, {
    name: 'wait_agent', callId: brandString<ToolCallId>(callId), rootCallId: brandString<ToolCallId>(rootCallId), arguments: args, agent, signal,
  })
  await entered.promise
  off()
  return { result }
}

describe('wait_agent', () => {
  it('registers with shared root identity and no Team policy', async () => {
    const { ctx, agent } = await setup()
    const assembled = await ctx.systemPrompt.assemble({ agent, scope: agent })
    expect(assembled.sections.some(section => section.name === 'subagent:policy')).toBe(false)
    expect(assembled.contexts.some(context => context.name === 'team:identity')).toBe(false)
    expect(renderContextSnapshot(assembled)).toContain('You are the root agent. Your name is "lead".')
    expect(renderContextSnapshot(assembled)).not.toContain('You are a subagent delegated by agent')
    expect(ctx.tools.get('wait_agent', agent)?.host).toBe('independent')
    expect(JSON.stringify(ctx.tools.getAll(agent).map(tool => projectToolSchema(tool, true)))).not.toMatch(/\b(?:Team|teammate|Lead)\b/)
  })

  it('is available without Team mode and leaves pending input for normal admission', async () => {
    const { ctx, agent, harness } = await setup()
    const message = input()
    agent.inject(message)
    const { result } = await startWait(ctx, agent)
    expect(await result).toMatchObject({ isError: false, value: { timedOut: false } })
    expect(agent.inbox.nextStep.map(item => item.id)).toEqual([message.id])
    expect(harness.claim(agent, 'next-step', 1).map(item => item.id)).toEqual([message.id])

    vi.useFakeTimers()
    const later = await startWait(ctx, agent, { timeout_ms: 10_000 })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await later.result).toMatchObject({ isError: false, value: { timedOut: true } })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('returns for reported pending input to a different model tool call', async () => {
    const { ctx, agent } = await setup()
    agent.inject(input('reported'))
    expect(await (await startWait(ctx, agent)).result).toMatchObject({ isError: false, value: { timedOut: false } })
    const next = await startWait(ctx, agent, {}, undefined, 'next-call')
    expect(await next.result).toMatchObject({ isError: false, value: { timedOut: false } })
  })

  it('does not return again in one model tool call for pending input an earlier wait already reported', async () => {
    const { ctx, agent } = await setup()
    agent.inject(input('reported'))
    expect(await (await startWait(ctx, agent, {}, undefined, 'code:ptc:1', 'code')).result).toMatchObject({ isError: false, value: { timedOut: false } })

    vi.useFakeTimers()
    const repeated = await startWait(ctx, agent, { timeout_ms: 10_000 }, undefined, 'code:ptc:2', 'code')
    let returned = false
    void repeated.result.then(() => { returned = true })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(returned).toBe(false)
    agent.inject(input('new'))
    expect(await repeated.result).toMatchObject({ isError: false, value: { timedOut: false } })
    expect(agent.inbox.nextStep).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('returns to concurrent model calls when input is already pending', async () => {
    const { ctx, agent } = await setup()
    vi.useFakeTimers()
    agent.inject(input('pending'))
    const waits = await Promise.all([
      startWait(ctx, agent, {}, undefined, 'first'),
      startWait(ctx, agent, {}, undefined, 'second'),
    ])
    const results: unknown[] = []
    for (const wait of waits) void wait.result.then((result) => { results.push(result) })
    await vi.advanceTimersByTimeAsync(0)
    expect(results).toEqual([
      expect.objectContaining({ isError: false, value: { timedOut: false } }),
      expect.objectContaining({ isError: false, value: { timedOut: false } }),
    ])
    expect(vi.getTimerCount()).toBe(0)
    expect(agent.inbox.nextStep).toHaveLength(1)
  })

  it('wakes only for the caller next-step input, including while all other agents are idle', async () => {
    const { ctx, agent, other } = await setup()
    vi.useFakeTimers()
    const { result } = await startWait(ctx, agent, { timeout_ms: 10_000 })
    let returned = false
    void result.then(() => { returned = true })
    agent.inbox.splice('next-turn', 0, 0, [input('queued')])
    other.inject(input('someone else'))
    emitAgentEvent(ctx, other, 'agent/status', { status: 'running' })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(returned).toBe(false)
    agent.inject(input('steering'))
    expect(await result).toMatchObject({ isError: false, value: { timedOut: false } })
    expect(agent.inbox.nextTurn).toHaveLength(1)
    expect(agent.inbox.nextStep).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ends concurrent waits on input without consuming it', async () => {
    const { ctx, agent } = await setup()
    vi.useFakeTimers()
    const first = await startWait(ctx, agent, { timeout_ms: 10_000 })
    const second = await startWait(ctx, agent, { timeout_ms: 10_000 })
    let returned = false
    void first.result.then(() => { returned = true })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(returned).toBe(false)
    agent.inject(input())
    for (const result of await Promise.all([first.result, second.result])) {
      expect(result).toMatchObject({ isError: false, value: { timedOut: false } })
    }
    expect(agent.inbox.nextStep).toHaveLength(1)
    agent.inbox.clear()
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    const later = await startWait(ctx, agent, { timeout_ms: 10_000 })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await later.result).toMatchObject({ isError: false, value: { timedOut: true } })
  })

  it.each(['input', 'timeout', 'cancel', 'dispose', 'unload'] as const)(
    'removes its subscriptions after %s',
    async (settlement) => {
      const { ctx, agent, handle, fiber } = await setup()
      vi.useFakeTimers()
      const listeners = () => ['agent/inbox/inserted', 'agent/disposed'].map(name =>
        ctx.events.dispatch('emit', [scopeTarget(agent, agent), name, { agent }]).length)
      const baseline = listeners()
      const controller = new AbortController()
      const { result } = await startWait(ctx, agent, { timeout_ms: 10_000 }, controller.signal)
      expect(listeners()).toEqual(baseline.map(count => count + 1))
      switch (settlement) {
        case 'input': agent.inject(input()); break
        case 'timeout': await vi.advanceTimersByTimeAsync(10_000); break
        case 'cancel': controller.abort(new Error('stop waiting')); break
        case 'dispose': await handle.dispose(); break
        case 'unload': await fiber.dispose(); break
      }
      await result
      expect(listeners()).toEqual(baseline)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it('subscribes before checking pending input', async () => {
    const { ctx, agent } = await setup()
    const message = input('arrived during the pending check')
    vi.spyOn(agent.inbox, 'nextStep', 'get').mockImplementationOnce(() => {
      agent.inject(message)
      return []
    })
    const { result } = await startWait(ctx, agent)
    expect(await result).toMatchObject({ isError: false, value: { timedOut: false } })
    expect(agent.inbox.nextStep.map(item => item.id)).toEqual([message.id])
  })

  it('leaves no timer when plugin disposal rejects listener registration', async () => {
    const { ctx, agent, fiber } = await setup()
    vi.useFakeTimers()
    const definition = ctx.tools.get('wait_agent')!
    const execute = definition.execute.bind(definition)
    let disposal = Promise.resolve()
    vi.spyOn(definition, 'execute').mockImplementation((args, exec) => {
      // Disposal invalidates the context before its deferred cleanup aborts waits.
      disposal = Promise.resolve(fiber.dispose())
      return execute(args, exec)
    })
    const { result } = await startWait(ctx, agent)
    expect(await result).toMatchObject({ isError: true, error: { message: 'cannot create effect on inactive context' } })
    await disposal
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    [{}, 30_000],
    [{ timeout_ms: 10_000 }, 10_000],
    [{ timeout_ms: 3_600_000 }, 3_600_000],
  ])('expires at the resolved timeout %j', async (args, timeoutMs) => {
    const { ctx, agent } = await setup()
    vi.useFakeTimers()
    const { result } = await startWait(ctx, agent, args)
    let returned = false
    void result.then(() => { returned = true })
    await vi.advanceTimersByTimeAsync(timeoutMs - 1)
    expect(returned).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toMatchObject({ isError: false, value: { timedOut: true } })
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([9_999, 3_600_001])('rejects out-of-range timeout %s before checking pending input', async (timeoutMs) => {
    const { ctx, agent } = await setup()
    agent.inject(input())
    const { result } = await startWait(ctx, agent, { timeout_ms: timeoutMs })
    expect(await result).toMatchObject({ isError: true, error: { info: { code: 'WAIT_INVALID_TIMEOUT' } } })
  })

  it('preserves caller cancellation and removes the timer', async () => {
    const { ctx, agent } = await setup()
    vi.useFakeTimers()
    const controller = new AbortController()
    const { result } = await startWait(ctx, agent, {}, controller.signal)
    controller.abort(new HarnessError('caller stopped waiting', 'CALLER_STOPPED'))
    expect(await result).toMatchObject({ isError: true, error: { info: { code: 'CALLER_STOPPED' }, message: 'caller stopped waiting' } })
    expect(vi.getTimerCount()).toBe(0)
    agent.inject(input('after cancellation'))
  })

  it('reports a stopped Agent turn as an aborted tool call', async () => {
    const { ctx, agent } = await setup()
    const controller = new AbortController()
    const { result } = await startWait(ctx, agent, {}, controller.signal)
    controller.abort({ kind: 'user' })
    expect(await result).toMatchObject({
      content: [{ type: 'text', text: 'Error: tool call aborted' }],
      isError: true,
      error: { message: 'tool call aborted', info: { name: 'AbortError', code: 'ABORTED' } },
    })
  })

  it('preserves cancellation at body entry before inbox subscriptions exist', async () => {
    const { ctx, agent } = await setup()
    vi.useFakeTimers()
    const controller = new AbortController()
    const definition = ctx.tools.get('wait_agent')!
    const execute = definition.execute.bind(definition)
    vi.spyOn(definition, 'execute').mockImplementation((args, exec) => {
      controller.abort(new HarnessError('cancelled at entry', 'CALLER_STOPPED'))
      return execute(args, exec)
    })
    const { result } = await startWait(ctx, agent, {}, controller.signal)
    expect(await result).toMatchObject({
      isError: true, error: { info: { code: 'CALLER_STOPPED' }, message: 'cancelled at entry' },
    })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports agent disposal without claiming an inbox update', async () => {
    const { ctx, agent, handle } = await setup()
    const unrelated = await ctx.agents.create({ sessionId: brandString<SessionId>('unrelated') })
    vi.useFakeTimers()
    const { result } = await startWait(ctx, agent)
    await unrelated.dispose()
    expect(vi.getTimerCount()).toBe(1)
    await handle.dispose()
    expect(await result).toMatchObject({ isError: true, error: { info: { code: 'WAIT_UNAVAILABLE' } } })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports plugin unload and permits a clean reload', async () => {
    const { ctx, agent, fiber } = await setup()
    vi.useFakeTimers()
    const { result } = await startWait(ctx, agent)
    await fiber.dispose()
    expect(await result).toMatchObject({ isError: true, error: { info: { code: 'WAIT_UNAVAILABLE' } } })
    expect(vi.getTimerCount()).toBe(0)
    expect(ctx.tools.get('wait_agent')).toBeUndefined()
    await ctx.plugin(control)
    agent.inject(input())
    expect(await (await startWait(ctx, agent)).result).toMatchObject({ isError: false, value: { timedOut: false } })
  })

  it('rejects calls without a live calling agent', async () => {
    const { ctx, agent, handle } = await setup()
    const missing = await executeToolFixture(ctx, {
      name: 'wait_agent', callId: brandString<ToolCallId>('missing'), arguments: {}, signal: new AbortController().signal,
    })
    expect(missing).toMatchObject({ isError: true, error: { info: { code: 'WAIT_UNAVAILABLE' } } })
    await handle.dispose()
    const { result } = await startWait(ctx, agent)
    expect(await result).toMatchObject({ isError: true, error: { info: { code: 'WAIT_UNAVAILABLE' } } })
  })

  it('waits until all parallel children settle under wait_for="all" instead of waking after child #1', async () => {
    const gate1 = Promise.withResolvers<undefined>()
    const gate2 = Promise.withResolvers<undefined>()
    const adapter = new GatedAdapter([
      { chunks: textResponse('child 1 done'), gate: gate1.promise },
      { chunks: textResponse('child 2 done'), gate: gate2.promise },
    ])
    const { ctx, parent } = await setupSubagentLoop(adapter)
    const signal = new AbortController().signal

    const child1 = await ctx.subagents.startActivation({
      delivery: 'parent',
      provider: 'spawn',
      label: 'task 1',
      prompt: [{ type: 'text', text: 'do task 1' }],
      parent,
      signal,
    })
    const child2 = await ctx.subagents.startActivation({
      delivery: 'parent',
      provider: 'spawn',
      label: 'task 2',
      prompt: [{ type: 'text', text: 'do task 2' }],
      parent,
      signal,
    })
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })

    const wait = await startWait(ctx, parent, { wait_for: 'all', timeout_ms: 30_000 })
    const settledNotices: SessionId[] = []
    let resolved = false
    let noticesWhenResolved = 0
    ctx.on('agent/inbox/inserted', ({ agent: recipient, message }) => {
      if (recipient === parent && message.source.kind === 'subagent-settled') {
        settledNotices.push(message.source.senderSessionId)
      }
    })
    void wait.result.then(() => {
      resolved = true
      noticesWhenResolved = settledNotices.length
    })

    // Child #1 finishes first — barrier must stay held while child #2 is still running.
    gate1.resolve(undefined)
    await child1.result
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(settledNotices).toEqual([child1.childId])
    expect(resolved).toBe(false)

    // Child #2 finishes — barrier wakes immediately with both completion notices already delivered.
    gate2.resolve(undefined)
    const outcome = await wait.result
    await child2.result
    expect(outcome).toMatchObject({
      isError: false,
      value: { timedOut: false, pendingChildren: 0 },
    })
    expect(noticesWhenResolved).toBe(2)
    expect(settledNotices).toEqual([child1.childId, child2.childId])
  })

  it('waits only for explicit agent_ids (names or session ids) and ignores already-settled ids under wait_for="all"', async () => {
    const gate1 = Promise.withResolvers<undefined>()
    const gate2 = Promise.withResolvers<undefined>()
    const gate3 = Promise.withResolvers<undefined>()
    const adapter = new GatedAdapter([
      { chunks: textResponse('alpha done'), gate: gate1.promise },
      { chunks: textResponse('beta done'), gate: gate2.promise },
      { chunks: textResponse('gamma done'), gate: gate3.promise },
    ])
    const { ctx, parent } = await setupSubagentLoop(adapter)
    const signal = new AbortController().signal

    const alpha = await ctx.subagents.startActivation({
      delivery: 'parent', provider: 'spawn', name: 'alpha', label: 'alpha',
      prompt: [{ type: 'text', text: 'a' }], parent, signal,
    })
    const beta = await ctx.subagents.startActivation({
      delivery: 'parent', provider: 'spawn', name: 'beta', label: 'beta',
      prompt: [{ type: 'text', text: 'b' }], parent, signal,
    })
    const gamma = await ctx.subagents.startActivation({
      delivery: 'parent', provider: 'spawn', name: 'gamma', label: 'gamma',
      prompt: [{ type: 'text', text: 'c' }], parent, signal,
    })
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(3) })

    // Wait only for alpha (by name), beta (by session id), and an already-finished id — NOT gamma.
    const wait = await startWait(ctx, parent, {
      wait_for: 'all',
      agent_ids: ['alpha', beta.childId, 'already-settled-child'],
      timeout_ms: 30_000,
    })
    let resolved = false
    void wait.result.then(() => { resolved = true })

    gate1.resolve(undefined)
    await alpha.result
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(resolved).toBe(false)

    gate2.resolve(undefined)
    const outcome = await wait.result
    await beta.result
    expect(outcome).toMatchObject({
      isError: false,
      value: { timedOut: false, pendingChildren: 0 },
    })

    // Gamma is still running and can now finish cleanly.
    gate3.resolve(undefined)
    await gamma.result
  })

  it('interrupts wait_for="all" immediately when human user steering arrives', async () => {
    const gate1 = Promise.withResolvers<undefined>()
    const gate2 = Promise.withResolvers<undefined>()
    const adapter = new GatedAdapter([
      { chunks: textResponse('child 1'), gate: gate1.promise },
      { chunks: textResponse('child 2'), gate: gate2.promise },
    ])
    const { ctx, parent } = await setupSubagentLoop(adapter)
    const signal = new AbortController().signal

    const child1 = await ctx.subagents.startActivation({
      delivery: 'parent', provider: 'spawn', label: 'c1',
      prompt: [{ type: 'text', text: '1' }], parent, signal,
    })
    const child2 = await ctx.subagents.startActivation({
      delivery: 'parent', provider: 'spawn', label: 'c2',
      prompt: [{ type: 'text', text: '2' }], parent, signal,
    })
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })

    const wait = await startWait(ctx, parent, { wait_for: 'all', timeout_ms: 30_000 })
    const steering = input('human urgent steering')
    parent.inject(steering)

    expect(await wait.result).toMatchObject({
      isError: false,
      value: { timedOut: false, pendingChildren: 2 },
    })
    expect(parent.inbox.nextStep.some(message => message.id === steering.id)).toBe(true)

    gate1.resolve(undefined)
    gate2.resolve(undefined)
    await Promise.all([child1.result, child2.result])
  })

  it('returns immediately without hanging when 0 active target children exist under wait_for="all"', async () => {
    const { ctx, agent } = await setup()
    vi.useFakeTimers()

    const noChildren = await startWait(ctx, agent, { wait_for: 'all', timeout_ms: 30_000 })
    expect(await noChildren.result).toMatchObject({
      isError: false,
      value: { timedOut: false, pendingChildren: 0 },
    })
    expect(vi.getTimerCount()).toBe(0)

    const absentIds = await startWait(ctx, agent, {
      wait_for: 'all',
      agent_ids: ['already-done-1', 'already-done-2'],
      timeout_ms: 30_000,
    })
    expect(await absentIds.result).toMatchObject({
      isError: false,
      value: { timedOut: false, pendingChildren: 0 },
    })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('preserves wait_for="any" behavior and reports remaining children on wait_for="all" timeout with clean listener teardown', async () => {
    const { ctx, agent } = await setup()
    const child1 = await ctx.agents.create({
      sessionId: brandString<SessionId>('child-1'),
      meta: { origin: 'subagent', parentSession: agent.id },
    })
    const child2 = await ctx.agents.create({
      sessionId: brandString<SessionId>('child-2'),
      meta: { origin: 'subagent', parentSession: agent.id },
    })
    vi.useFakeTimers()

    // Explicit wait_for="any" wakes immediately on the first incoming notice and omits pendingChildren.
    const anyWait = await startWait(ctx, agent, { wait_for: 'any', timeout_ms: 10_000 })
    agent.inject(createUserMessage({
      content: [{ type: 'text', text: 'child 1 settled' }],
      source: { kind: 'subagent-settled', form: 'notice', summary: 'done', senderSessionId: child1.agent.id },
    }))
    expect(await anyWait.result).toMatchObject({ isError: false, value: { timedOut: false } })
    expect((await anyWait.result).isError ? undefined : (await anyWait.result).value).toEqual({ timedOut: false })

    // wait_for="all" times out with pendingChildren count and removes all subscriptions cleanly.
    const listeners = () => ['agent/inbox/inserted', 'agent/disposed'].map(name =>
      ctx.events.dispatch('emit', [scopeTarget(agent, agent), name, { agent }]).length)
    const baseline = listeners()

    const allWait = await startWait(ctx, agent, { wait_for: 'all', timeout_ms: 10_000 })
    await child1.dispose()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await allWait.result).toMatchObject({
      isError: false,
      value: { timedOut: true, pendingChildren: 1 },
    })
    expect(listeners()).toEqual(baseline)
    expect(vi.getTimerCount()).toBe(0)

    await child2.dispose()
  })
})
