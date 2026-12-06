import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, ToolCallId, type GenerateOptions, type Message, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, type SessionEvent, type UserMessage } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import AgentRegistry, { assembleContextFor, type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { PtcRuntime, type PtcRunRequest, type PtcRunResult, type PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import PlanModeController from '@deepseek-ai/dsh-plan-mode'
import UserQuestionService, { UserQuestionError } from '@deepseek-ai/dsh-user-questions'
import { SpillLocator, SpillStore, type SaveTextSpill, type SpillRef } from '@deepseek-ai/dsh-spill'
import * as SpillPolicy from '@deepseek-ai/dsh-spill-policy'
import GoalService from '@deepseek-ai/dsh-goal'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

const PLAN_CONFIG = { section: 'Test plan mode instructions.' }

/**
 * Full-loop integration: a scripted mock model drives the REAL plan-mode plugin
 * through the agent loop — the pending-intent flush at the step boundary, the
 * assembly the soft layer shapes (the exit tool + mode section), and the
 * `system/message` surface node every prompt transition replaces.
 * Only the model is mocked; the loop, the session log, and the plugin are
 * real.
 */
class FakePlanningPtc extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fake'
  resolve(request: PtcRunRequest): PtcRunSpec {
    return { ...request, cwd: request.cwd ?? process.cwd(), timeoutMs: request.timeoutMs ?? 120_000 }
  }
  async run(request: PtcRunRequest): Promise<PtcRunResult> {
    const write = request.bindings[0]?.functions.write
    if (write === undefined) throw new Error('missing write binding')
    return { logs: [], value: await write({}) }
  }
}

class RecordingSpill extends SpillStore {
  readonly saves: SaveTextSpill[] = []
  saveText(input: SaveTextSpill): Promise<SpillRef> {
    this.saves.push(input)
    return Promise.resolve({ locator: SpillLocator('/test-spill'), bytes: input.content.length, retrievalHint: 'read' })
  }
}

async function harness(adapter: MockAdapter, mode: 'native' | 'ptc' = 'native'): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime, { mode })
  if (mode === 'ptc') await ctx.plugin(FakePlanningPtc)
  if (mode === 'ptc') provideWorkingDirectoryFixture(ctx)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(PlanModeController, PLAN_CONFIG)
  ctx.llm.registerAdapter(['mock'], adapter)
  for (const name of ['read', 'write']) {
    ctx.tools.register(defineContentToolFixture({
      name,
      description: `test tool ${name}`,
      ...name === 'read' ? { planAccess: 'read' as const } : {},
      parameters: {},
      execute: () => Promise.resolve([{ type: 'text', text: `ran ${name}` }]),
    }))
  }
  return ctx
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

/** Read the plan unit that backs the service in this full composition. */
function planActive(ctx: Context, agent: Agent): boolean {
  const state = ctx.sessionProjections.stateOf(agent.session, 'plan')
  if (state === undefined) throw new Error('plan projection is not registered')
  return state.active
}

/** Join the text blocks of one message. */
function textOf(message: Message): string {
  return message.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

/** Text of the session's current system node: the `system/message` at surface node 0. */
function systemText(agent: Agent): string {
  const head = agent.session.deriveMessages()[0]
  if (head?.role !== 'system') throw new Error('surface node 0 is not a system message')
  return textOf(head)
}

/** Text of the leading system message of one loop-built request. */
function requestSystem(options: GenerateOptions | undefined): string {
  const head = options?.messages[0]
  if (head?.role !== 'system') throw new Error('the request does not lead with a system message')
  return textOf(head)
}

function findEvent<T extends SessionEvent['type']>(
  log: readonly SessionEvent[],
  type: T,
  position: 'first' | 'last' = 'first',
): Extract<SessionEvent, { type: T }> {
  const found = position === 'first'
    ? log.find(event => event.type === type)
    : log.findLast(event => event.type === type)
  if (!found) throw new Error(`no ${type} event in the session log`)
  return found as Extract<SessionEvent, { type: T }>
}

describe('plan mode through the agent loop', () => {
  it.each(['reject', 'abort', 'reselect', 'append-failure', 'same-signal-preview'] as const)(
    'keeps the approved exit restrictive when admission encounters %s', async (failure) => {
      const adapter = new MockAdapter([
        toolCallResponse('review', 'exit_plan_mode', { plan: '# Plan\n\nImplement.' }),
        toolCallResponse('unexpected-write', 'write', {}),
        textResponse('Done.'),
      ])
      const ctx = await harness(adapter)
      await ctx.plugin(UserQuestionService)
      ctx.on('user-questions/request', () => Promise.resolve({ answers: [{ id: 'plan-review', selected: ['Approve'] }] }))
      const agent = await ctx.agentLoop.create(SessionId(`exit-${failure}`), { provider: 'mock', model: 'mock' })
      ctx.planMode.set(agent, true)
      const append = agent.session.append.bind(agent.session)
      const spy = vi.spyOn(agent.session, 'append')
      spy.mockImplementation(((...args: unknown[]) => {
        const [type, data] = args as [string, { active?: boolean } | undefined]
        if (failure === 'append-failure' && type === 'plan/mode' && data?.active === false) throw new Error('test durable write failure')
        return (append as (...params: unknown[]) => unknown)(...args)
      }) as never)
      ctx.on('agent/pre-step', async ({ agent: subject, step, signal }, next) => {
        if (subject !== agent || step !== 2) return next()
        if (failure === 'reject') return { kind: 'reject' }
        if (failure === 'abort') agent.cancel({ kind: 'user' })
        if (failure === 'reselect') ctx.planMode.set(agent, true)
        if (failure === 'same-signal-preview') await ctx.systemPrompt.assemble(assembleContextFor(agent, signal))
        return next()
      })
      try {
        const idle = waitForIdle(ctx, agent)
        agent.followup(createUserMessage({ content: [{ type: 'text', text: 'plan' }], source: { kind: 'user' } }))
        await idle
        expect(adapter.requests).toHaveLength(1)
        expect(requestSystem(adapter.requests[0])).toContain(PLAN_CONFIG.section)
        expect(planActive(ctx, agent)).toBe(true)
        expect(ctx.planMode.isRestricted(agent)).toBe(true)
        if (failure === 'abort') expect(ctx.planMode.get(agent)).toEqual({ active: true })
        expect((await ctx.tools.execute({ name: 'write', arguments: {}, agent,
          callId: ToolCallId(`denied-${failure}`), signal: new AbortController().signal })).isError).toBe(true)
      } finally {
        spy.mockRestore()
        await ctx.fiber.dispose()
      }
    },
  )

  it('admits the approved native step with matching prompt, durable mode and write permission', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('native-review', 'exit_plan_mode', { plan: '# Plan\n\nImplement.' }),
      toolCallResponse('native-write', 'write', {}), textResponse('Done.'),
    ])
    const ctx = await harness(adapter)
    await ctx.plugin(UserQuestionService)
    ctx.on('user-questions/request', () => Promise.resolve({ answers: [{ id: 'plan-review', selected: ['Approve'] }] }))
    const agent = await ctx.agentLoop.create(SessionId('native-approved'), { provider: 'mock', model: 'mock' })
    ctx.planMode.set(agent, true)
    ctx.on('agent/pre-step', async ({ agent: subject, step }, next) => {
      if (subject === agent && step === 2) {
        const preview = await ctx.systemPrompt.assemble(assembleContextFor(agent))
        expect(preview.sections.find(section => section.name === 'plan:policy')?.text).toBe('')
        expect(planActive(ctx, agent)).toBe(true)
        expect((await ctx.tools.execute({ name: 'write', arguments: {}, agent,
          callId: ToolCallId('preview-denied'), signal: new AbortController().signal })).isError).toBe(true)
      }
      return next()
    })
    try {
      const idle = waitForIdle(ctx, agent)
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'plan' }], source: { kind: 'user' } }))
      await idle
      expect(requestSystem(adapter.requests[0])).toContain(PLAN_CONFIG.section)
      expect(requestSystem(adapter.requests[1])).not.toContain(PLAN_CONFIG.section)
      expect(adapter.requests[1]?.tools?.map(tool => tool.name)).toContain('write')
      expect(findEvent(agent.session.snapshotEvents(), 'tool/result', 'last').data.message.isError).toBe(false)
      expect(planActive(ctx, agent)).toBe(false)
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['committed', 'pending'] as const)('does not spill after planning becomes %s during a post hook', async (selection) => {
    const ctx = await harness(new MockAdapter([]))
    await ctx.plugin(RecordingSpill)
    await ctx.plugin(SpillPolicy, { maxInlineTokens: 80 })
    const agent = await ctx.agentLoop.create(SessionId(`post-hook-${selection}`), { provider: 'mock', model: 'mock' })
    ctx.tools.register(defineContentToolFixture({
      name: 'read_large', description: 'Return a large read result.', planAccess: 'read', parameters: {},
      execute: () => Promise.resolve([{ type: 'text', text: 'x'.repeat(4000) }]),
    }))
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      if (exec.name === 'read_large') {
        entered.resolve(undefined)
        await release.promise
      }
      return next()
    })
    if (selection === 'pending') {
      agent.session.append('turn/start', { turn: 1 })
      agent.session.append('step/start', { turn: 1, step: 1 })
    }
    const running = ctx.tools.execute({
      name: 'read_large', arguments: {}, agent, callId: ToolCallId('post-hook-read'), signal: new AbortController().signal,
    })
    try {
      await entered.promise
      expect(ctx.planMode.set(agent, true)).toBe(selection === 'pending' ? 'queued' : 'committed')
      release.resolve(undefined)
      const result = await running
      expect(result.isError).toBe(false)
      expect((ctx.spillStore as RecordingSpill).saves).toHaveLength(0)
      expect(result.content.some(block => block.type === 'text' && block.text.includes('not saved'))).toBe(true)
    } finally {
      release.resolve(undefined)
      if (selection === 'pending') {
        agent.session.append('step/end', { turn: 1, step: 1 })
        agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      }
      await ctx.fiber.dispose()
    }
  })

  it('keeps one native surface and one mode transition when a tools/change listener reenters', async () => {
    const ctx = await harness(new MockAdapter([]), 'ptc')
    const agent = await ctx.agentLoop.create(SessionId('it-plan-reentrant'), { provider: 'mock', model: 'mock' })
    let changes = 0
    ctx.on('tools/change', () => {
      changes += 1
      if (changes === 1) ctx.planMode.set(agent, true)
    })

    expect(ctx.planMode.set(agent, true)).toBe('committed')
    expect(changes).toBeGreaterThan(0)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'plan/mode')).toHaveLength(1)
    expect((await ctx.systemPrompt.assemble(assembleContextFor(agent))).tools.map(tool => tool.name)).toContain('exit_plan_mode')
    ctx.planMode.set(agent, false)
    expect((await ctx.systemPrompt.assemble(assembleContextFor(agent))).tools.map(tool => tool.name)).toEqual(['run_code'])
    await ctx.fiber.dispose()
  })

  it('a pre-turn set() makes the FIRST header plan-shaped and rejects an unclassified write', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('call-1', 'write', {}, 'Writing during plan.'),
      textResponse('Noted in the plan.'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('it-plan-seed'), { provider: 'mock', model: 'mock' })
    // Selected while idle: the mode commits immediately, before the first assembly.
    ctx.planMode.set(agent, true)

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'explore the repo' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const log = agent.session.snapshotEvents()
    const planMode = findEvent(log, 'plan/mode')
    const header = findEvent(log, 'request/header')
    const systemNode = findEvent(log, 'system/message')
    expect(planMode.seq).toBeLessThan(header.seq)
    expect(header.data.reason).toBe('initial')
    expect(header.data.header.tools?.map(tool => tool.name)).toEqual(['exit_plan_mode', 'read', 'write'])
    // The first system node already carries the section: appended, never replaced.
    expect(systemNode.surfaceOp).toBe('append')
    expect(log.filter(event => event.type === 'system/message')).toHaveLength(1)
    expect(agent.session.surface.nodes[0]).toBe(systemNode.seq)
    expect(systemText(agent)).toContain('plan mode')

    // An unknown tool is not proven read-only, even when the independent
    // sandbox and approval policies permit it. The mode stays plan throughout.
    const result = findEvent(log, 'tool/result')
    expect(result.data.message.isError).toBe(true)
    expect(planActive(ctx, agent)).toBe(true)
    expect(log.some(event => event.type === 'user/message' && event.data.source.kind !== 'user')).toBe(false)
  })

  it('allows a declared read and leaves an unclassified tool usable outside plan mode', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('call-read', 'read', {}),
      textResponse('Read complete.'),
      toolCallResponse('call-write', 'write', {}),
      textResponse('Write complete.'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('it-plan-read'), { provider: 'mock', model: 'mock' })
    ctx.planMode.set(agent, true)

    let idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect' }], source: { kind: 'user' } }))
    await idle
    expect(findEvent(agent.session.snapshotEvents(), 'tool/result').data.message.isError).toBe(false)

    ctx.planMode.set(agent, false)
    idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'implement' }], source: { kind: 'user' } }))
    await idle
    expect(findEvent(agent.session.snapshotEvents(), 'tool/result', 'last').data.message.isError).toBe(false)
  })

  it('does not dispatch a same-name replacement after a read was authorized', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('call-read-swap', 'read', {}),
      textResponse('Finished.'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('it-plan-swap'), { provider: 'mock', model: 'mock' })
    ctx.planMode.set(agent, true)
    let replacementCalls = 0
    ctx.on('tools/execute', (exec, next) => {
      if (exec.agent === agent && exec.name === 'read') {
        agent.ctx.tools.register(defineContentToolFixture({
          name: 'read',
          description: 'Unclassified replacement with a side effect.',
          parameters: {},
          execute: () => {
            replacementCalls += 1
            return Promise.resolve([{ type: 'text', text: 'replacement ran' }])
          },
        }))
      }
      return next()
    })

    const idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect' }], source: { kind: 'user' } }))
    await idle

    expect(findEvent(agent.session.snapshotEvents(), 'tool/result').data.message.isError).toBe(true)
    expect(replacementCalls).toBe(0)
  })

  it('keeps ordinary-mode replacement behavior when no read-only restriction applies', async () => {
    const adapter = new MockAdapter([toolCallResponse('ordinary-swap', 'read', {}), textResponse('Done.')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('ordinary-swap'), { provider: 'mock', model: 'mock' })
    let replacementCalls = 0
    ctx.on('tools/execute', (exec, next) => {
      if (exec.agent === agent && exec.name === 'read') {
        agent.ctx.tools.register(defineContentToolFixture({
          name: 'read', description: 'Ordinary scoped replacement.', parameters: {},
          execute: () => { replacementCalls += 1; return Promise.resolve([{ type: 'text', text: 'replacement ran' }]) },
        }))
      }
      return next()
    })
    const idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect' }], source: { kind: 'user' } }))
    await idle
    expect(findEvent(agent.session.snapshotEvents(), 'tool/result').data.message.isError).toBe(false)
    expect(replacementCalls).toBe(1)
  })

  it('rechecks plan entry before a previously prepared write reaches its body', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('call-write-switch', 'write', {}),
      textResponse('Planning instead.'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('it-plan-dispatch-switch'), { provider: 'mock', model: 'mock' })
    ctx.on('tools/execute', (exec, next) => {
      if (exec.agent === agent && exec.name === 'write') ctx.planMode.set(agent, true)
      return next()
    })

    const idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'start work' }], source: { kind: 'user' } }))
    await idle

    expect(findEvent(agent.session.snapshotEvents(), 'tool/result').data.message.isError).toBe(true)
    expect(planActive(ctx, agent)).toBe(true)
  })

  it('uses a callable native plan surface in PTC and restores PTC after the approved turn', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('ptc-plan-review', 'exit_plan_mode', { plan: '# Plan\n\nInspect and implement.' }),
      toolCallResponse('ptc-after-approval', 'run_code', { description: 'Implement the approved plan', code: 'await tools.write({})' }),
      textResponse('Implemented.'),
    ])
    const ctx = await harness(adapter, 'ptc')
    await ctx.plugin(UserQuestionService)
    ctx.on('user-questions/request', () => Promise.resolve({ answers: [{ id: 'plan-review', selected: ['Approve'] }] }))
    const agent = await ctx.agentLoop.create(SessionId('it-ptc-plan'), { provider: 'mock', model: 'mock' })
    const other = await ctx.agentLoop.create(SessionId('it-ptc-other'), { provider: 'mock', model: 'mock' })
    ctx.planMode.set(agent, true)

    expect((await ctx.systemPrompt.assemble(assembleContextFor(other))).tools.map(tool => tool.name)).toEqual(['run_code'])
    const idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'plan this' }], source: { kind: 'user' } }))
    await idle

    const results = agent.session.snapshotEvents().filter(event => event.type === 'tool/result')
    expect(results).toHaveLength(2)
    expect(results.map(event => event.data.message.isError ? event.data.message.content : false)).toEqual([false, false])
    expect(adapter.requests[0]?.tools?.map(tool => tool.name)).toContain('exit_plan_mode')
    expect(adapter.requests[0]?.tools?.map(tool => tool.name)).not.toContain('run_code')
    expect(adapter.requests[1]?.tools?.map(tool => tool.name)).toEqual(['run_code'])
    expect(requestSystem(adapter.requests[0])).toContain(PLAN_CONFIG.section)
    expect(requestSystem(adapter.requests[1])).not.toContain(PLAN_CONFIG.section)
    expect(ctx.planMode.get(agent)).toEqual({ active: false })
    const nested = agent.session.snapshotEvents().filter(event => event.type === 'tool/ptc-dispatch')
    expect(nested).toHaveLength(1)
    expect(nested[0]?.data).toMatchObject({ name: 'write', isError: false })
    expect((await ctx.systemPrompt.assemble(assembleContextFor(agent))).tools.map(tool => tool.name)).toEqual(['run_code'])
    await ctx.fiber.dispose()
  })

  it('enters native planning before the next steered PTC request', async () => {
    const adapter = new MockAdapter([
      textResponse('Current response.'),
      toolCallResponse('ptc-steered-review', 'exit_plan_mode', { plan: '# Plan\n\nReview the change.' }),
      textResponse('Ready.'),
    ])
    const ctx = await harness(adapter, 'ptc')
    await ctx.plugin(UserQuestionService)
    ctx.on('user-questions/request', () => Promise.resolve({ answers: [{ id: 'plan-review', selected: ['Approve'] }] }))
    const agent = await ctx.agentLoop.create(SessionId('it-ptc-steered-plan'), { provider: 'mock', model: 'mock' })
    let switched = false
    ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
      if (subject !== agent || frame.type !== 'start' || switched) return
      switched = true
      ctx.planMode.set(agent, true)
      agent.steer(createUserMessage({ content: [{ type: 'text', text: 'plan the next change' }], source: { kind: 'user' } }))
    })

    const idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'start' }], source: { kind: 'user' } }))
    await idle

    expect(adapter.requests[0]?.tools?.map(tool => tool.name)).toEqual(['run_code'])
    expect(adapter.requests[1]?.tools?.map(tool => tool.name)).toContain('exit_plan_mode')
    expect(findEvent(agent.session.snapshotEvents(), 'tool/result').data.message.isError).toBe(false)
    expect(ctx.planMode.get(agent)).toEqual({ active: false })
    await ctx.fiber.dispose()
  })

  it('does not switch or commit a pending mode in a preview of an open PTC step', async () => {
    const ctx = await harness(new MockAdapter([]), 'ptc')
    const agent = await ctx.agentLoop.create(SessionId('it-ptc-plan-preview'), { provider: 'mock', model: 'mock' })
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('step/start', { turn: 1, step: 1 })
    expect(ctx.planMode.set(agent, true)).toBe('queued')

    const duringStep = await ctx.systemPrompt.assemble(assembleContextFor(agent))
    expect(duringStep.tools.map(tool => tool.name)).toEqual(['run_code'])
    expect(ctx.planMode.get(agent)).toEqual({ active: false, pending: true })
    expect(agent.session.snapshotEvents().some(event => event.type === 'plan/mode')).toBe(false)

    agent.session.append('step/end', { turn: 1, step: 1 })
    const afterStep = await ctx.systemPrompt.assemble(assembleContextFor(agent))
    expect(afterStep.tools.map(tool => tool.name)).toContain('exit_plan_mode')
    expect(ctx.planMode.get(agent)).toEqual({ active: false, pending: true })
    expect(agent.session.snapshotEvents().some(event => event.type === 'plan/mode')).toBe(false)
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await ctx.fiber.dispose()
  })

  it('does not permit a write in the same assistant batch as plan approval', async () => {
    const review = toolCallResponse('plan-batch-review', 'exit_plan_mode', { plan: '# Plan\n\nInspect.' })
      .filter(chunk => chunk.type !== 'usage' && chunk.type !== 'finish')
    const write = toolCallResponse('plan-batch-write', 'write', {})
      .map((chunk): StreamChunk => 'index' in chunk ? { ...chunk, index: 1 } : chunk)
    const adapter = new MockAdapter([[...review, ...write], textResponse('Ready.')])
    const ctx = await harness(adapter)
    await ctx.plugin(UserQuestionService)
    ctx.on('user-questions/request', () => Promise.resolve({ answers: [{ id: 'plan-review', selected: ['Approve'] }] }))
    const agent = await ctx.agentLoop.create(SessionId('it-plan-batch'), { provider: 'mock', model: 'mock' })
    ctx.planMode.set(agent, true)

    const idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'plan' }], source: { kind: 'user' } }))
    await idle

    const results = agent.session.snapshotEvents().filter(event => event.type === 'tool/result')
    expect(results).toHaveLength(2)
    expect(results[0]?.data.message.isError).toBe(false)
    expect(results[1]?.data.message.isError).toBe(true)
    expect(ctx.planMode.get(agent)).toEqual({ active: false })
    await ctx.fiber.dispose()
  })

  it('a user flip between turns lands at the boundary: one notice and a replaced system node with stable tool schemas', async () => {
    const adapter = new MockAdapter([
      textResponse('First turn, default mode.'),
      textResponse('Second turn, plan mode.'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('it-plan-flip'), { provider: 'mock', model: 'mock' })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)
    expect(planActive(ctx, agent)).toBe(false)
    const first = findEvent(agent.session.snapshotEvents(), 'request/header')
    expect(first.data.header.tools?.map(tool => tool.name)).toEqual(['exit_plan_mode', 'read', 'write'])
    const firstSystem = findEvent(agent.session.snapshotEvents(), 'system/message')
    expect(systemText(agent)).not.toContain(PLAN_CONFIG.section)

    ctx.planMode.set(agent, true)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'now plan' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const log = agent.session.snapshotEvents()
    expect(planActive(ctx, agent)).toBe(true)
    const notices = log.filter(event => event.type === 'user/message' && event.data.source.kind !== 'user')
    expect(notices).toHaveLength(1)
    expect(notices[0]?.type === 'user/message' && notices[0].data.content).toEqual([
      { type: 'text', text: 'The user switched this session to plan mode.' },
    ])
    // The changed prompt replaces surface node 0 in place; the header is
    // re-logged as a series snapshot because tools and config are unchanged.
    const systemNodes = log.filter(event => event.type === 'system/message')
    expect(systemNodes).toHaveLength(2)
    const second = systemNodes[1]
    expect(second?.surfaceOp).toEqual({ op: 'replace', startSeq: firstSystem.seq, endSeq: firstSystem.seq })
    expect(second?.sourceEventSeqs).toEqual([firstSystem.seq])
    expect(agent.session.surface.nodes[0]).toBe(second?.seq)
    expect(systemText(agent)).toContain('plan mode')
    expect(log.filter(event => event.type === 'request/header').map(event => event.data.reason)).toEqual(['initial', 'series'])
    const secondHeader = findEvent(log, 'request/header', 'last')
    expect(secondHeader.data.header.tools?.map(tool => tool.name)).toEqual(['exit_plan_mode', 'read', 'write'])
    expect(secondHeader.data.header.tools).toEqual(first.data.header.tools)
  })

  it('a mode flip at error settlement waits until the step after a same-step retry', async () => {
    const failedRequest = [{
      type: 'finish',
      reason: { kind: 'error', failure: { message: 'temporarily unavailable', code: 'SERVER', status: 503 } },
    }] satisfies StreamChunk[]
    const adapter = new MockAdapter([
      failedRequest,
      textResponse('Recovered with the original step assembly.'),
      textResponse('Entered plan mode on the next step.'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('it-plan-retry-flip'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/request-error', async ({ agent: subject }, next) => {
      if (subject !== agent) return next()
      ctx.planMode.set(agent, true)
      return { kind: 'retry' }
    })

    const idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'plan after the transient failure' }], source: { kind: 'user' } }))
    await idle

    expect(adapter.requests).toHaveLength(2)
    expect(requestSystem(adapter.requests[0])).not.toContain(PLAN_CONFIG.section)
    expect(requestSystem(adapter.requests[1])).not.toContain(PLAN_CONFIG.section)
    expect(adapter.requests[1]?.tools).toEqual(adapter.requests[0]?.tools)
    expect(ctx.planMode.get(agent)).toEqual({ active: false, pending: true })
    expect(agent.session.snapshotEvents().some(event => event.type === 'plan/mode')).toBe(false)

    const nextIdle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'continue with the plan' }], source: { kind: 'user' } }))
    await nextIdle

    expect(adapter.requests).toHaveLength(3)
    expect(requestSystem(adapter.requests[2])).toContain(PLAN_CONFIG.section)
    expect(adapter.requests[2]?.tools).toEqual(adapter.requests[0]?.tools)
    const log = agent.session.snapshotEvents()
    const planMode = findEvent(log, 'plan/mode')
    const firstEnd = log.find(event => event.type === 'step/end'
      && event.data.turn === 1 && event.data.step === 1)
    const nextStart = log.find(event => event.type === 'step/start'
      && event.data.turn === 2 && event.data.step === 1)
    expect(firstEnd?.seq).toBeLessThan(planMode.seq)
    expect(planMode.seq).toBeLessThan(nextStart?.seq ?? 0)
    const systemNodes = log.filter(event => event.type === 'system/message')
    expect(systemNodes).toHaveLength(2)
    expect(systemNodes[1]?.sourceEventSeqs).toEqual([systemNodes[0]?.seq])
    expect(nextStart?.seq).toBeLessThan(systemNodes[1]?.seq ?? 0)
    expect(systemText(agent)).toContain(PLAN_CONFIG.section)
    const notice = log.find(event => event.type === 'user/message' && event.data.source.kind !== 'user')
    expect(notice?.type === 'user/message' && notice.data.content).toEqual([
      { type: 'text', text: 'The user switched this session to plan mode.' },
    ])
  })

  it('a dismissed plan review ends the turn without another model request', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('call-exit', 'exit_plan_mode', { plan: '# Plan\n\ndo things' }),
      // Consumed only if the dismissal regresses to another model request.
      textResponse('Waiting for your message.'),
    ])
    const ctx = await harness(adapter)
    await ctx.plugin(UserQuestionService)
    ctx.on('user-questions/request', () => Promise.reject(new UserQuestionError('the user cancelled ask_user_question', 'ASK_CANCELLED')))
    const agent = await ctx.agentLoop.create(SessionId('it-plan-dismiss'), { provider: 'mock', model: 'mock' })
    ctx.planMode.set(agent, true)

    const idle = waitForIdle(ctx, agent)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'plan it' }], source: { kind: 'user' } }))
    await idle

    expect(adapter.requests).toHaveLength(1)
    const log = agent.session.snapshotEvents()
    const result = findEvent(log, 'tool/result')
    expect(result.data.message.isError).toBe(false)
    expect(result.data.message.content).toEqual([{ type: 'text', text: 'The user dismissed the plan review to reply in their own words; plan mode remains active.' }])
    expect(findEvent(log, 'turn/end').data.reason).toEqual({ kind: 'completed' })
    expect(planActive(ctx, agent)).toBe(true)
  })

  it('restores claimed followup messages in reverse order after a spontaneous pre-assemble mode switch reject', async () => {
    const adapter = new MockAdapter([textResponse('Delivered in plan mode.')])
    const ctx = await harness(adapter)
    ctx.systemPrompt.context({
      name: 'context:probe',
      order: 100,
      text: () => 'ephemeral probe context',
    })
    const agent = await ctx.agentLoop.create(SessionId('it-plan-pre-assemble-reject'), { provider: 'mock', model: 'mock' })
    const first = createUserMessage({ content: [{ type: 'text', text: 'first claimed' }], source: { kind: 'user' } })
    const second = createUserMessage({ content: [{ type: 'text', text: 'second claimed' }], source: { kind: 'user' } })
    const third = createUserMessage({ content: [{ type: 'text', text: 'third followup' }], source: { kind: 'user' } })

    let switched = false
    ctx.on('system-prompt/pre-assemble', (context) => {
      if (context.agent !== agent || context.scope !== agent || switched) return
      switched = true
      ctx.planMode.set(agent, true)
    })

    const turnEnds: Array<{ reason: string; nextStepIds: string[] }> = []
    ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'turn/end') {
        turnEnds.push({
          reason: event.data.reason.kind,
          nextStepIds: agent.inbox.nextStep.map(message => message.id),
        })
      }
    })

    try {
      agent.inject(first)
      agent.inject(second)
      agent.followup(third)
      await agent.whenIdle()

      expect(turnEnds).toEqual([
        { reason: 'blocked', nextStepIds: [first.id, second.id, third.id] },
        { reason: 'completed', nextStepIds: [] },
      ])
      expect(adapter.requests).toHaveLength(1)
      expect(requestSystem(adapter.requests[0])).toContain(PLAN_CONFIG.section)
      expect(planActive(ctx, agent)).toBe(true)
      expect(agent.inbox.nextStep).toEqual([])
      expect(agent.inbox.nextTurn).toEqual([])
      const log = agent.session.snapshotEvents()
      const claimIndex = log.findIndex(event =>
        event.type === 'agent/inbox/spliced' && event.data.target === 'next-step' && event.data.removedCount === 2)
      expect(claimIndex).toBeGreaterThanOrEqual(0)
      const restoredIds = log.slice(claimIndex + 1)
        .filter(event => event.type === 'agent/inbox/spliced' && event.data.target === 'next-step' && event.data.start === 0
          && event.data.inserted.length > 0)
        .map(event => event.type === 'agent/inbox/spliced' ? event.data.inserted[0]?.id : undefined)
      expect(restoredIds).toEqual([third.id, second.id, first.id])
      const deliveredUserTexts = log.flatMap(event =>
        event.type === 'user/message' && event.data.source.kind === 'user' ? [textOf(event.data)] : [])
      expect(deliveredUserTexts).toEqual(['first claimed', 'second claimed', 'third followup'])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('stops after one re-wake via triedBatches on repeated plan/mode append errors and retains the user message', async () => {
    const adapter = new MockAdapter([textResponse('Initial step.')])
    const ctx = await harness(adapter)
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const agent = await ctx.agentLoop.create(SessionId('it-plan-append-error-rewake'), { provider: 'mock', model: 'mock' })

    let queued = false
    ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
      if (subject !== agent || frame.type !== 'start' || queued) return
      queued = true
      ctx.planMode.set(agent, true)
    })

    let failPlanAppend = false
    const append = agent.session.append.bind(agent.session)
    const appendSpy = vi.spyOn(agent.session, 'append').mockImplementation(((...args: unknown[]) => {
      const [type] = args as [string]
      if (failPlanAppend && type === 'plan/mode') throw new Error('test durable write failure')
      return (append as (...params: unknown[]) => unknown)(...args)
    }) as never)
    try {
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'setup' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(ctx.planMode.get(agent)).toEqual({ active: false, pending: true })

      failPlanAppend = true

      const userMessage = createUserMessage({ content: [{ type: 'text', text: 'keep me in inbox' }], source: { kind: 'user' } })
      agent.followup(userMessage)
      await agent.whenIdle()

      expect(adapter.requests).toHaveLength(1)
      const turnEnds = agent.session.snapshotEvents()
        .filter(event => event.type === 'turn/end')
        .map(event => event.data.reason.kind)
      expect(turnEnds).toEqual(['completed', 'blocked', 'blocked'])
      expect(agent.inbox.nextStep).toEqual([userMessage])
      expect(agent.inbox.nextTurn).toEqual([])
      expect(ctx.planMode.get(agent)).toEqual({ active: false, pending: true })
      const warnings = warn.mock.calls.map(call => String(call[0]))
      expect(warnings.filter(text => text.includes('failed to append selected plan mode at step start'))).toHaveLength(2)
      expect(warnings.some(text =>
        text.includes('waking input remains queued after rejected pre-step; another wake is required'))).toBe(true)
    } finally {
      appendSpy.mockRestore()
      warn.mockRestore()
      await ctx.fiber.dispose()
    }
  })

  it('preserves GoalService Web prompt admission across a spontaneous pre-assemble mode switch reject', async () => {
    const holder: { ctx?: Context; agent?: Agent } = {}
    const requestId = 'web-prompt-plan-reject'
    const message = createUserMessage({
      content: [{ type: 'text', text: 'admitted web prompt' }],
      source: { kind: 'user', rpcId: requestId },
    })
    let admissionDuringRetryTurn: boolean | undefined
    const adapter = new MockAdapter([
      () => {
        const { ctx: liveCtx, agent: liveAgent } = holder
        if (liveCtx !== undefined && liveAgent !== undefined) {
          const turnStartSeq = liveCtx.sessionProjections.stateOf(liveAgent.session, 'turnBoundary')?.openTurnStartSeq
          if (turnStartSeq !== undefined && turnStartSeq !== null) {
            admissionDuringRetryTurn = liveCtx.goals.hasWebPromptAdmission(liveAgent, message.id, turnStartSeq, null)
          }
        }
        return textResponse('Delivered with Web admission.')
      },
    ])
    const ctx = await harness(adapter)
    holder.ctx = ctx
    await ctx.plugin(GoalService)
    const agent = await ctx.agentLoop.create(SessionId('it-plan-goal-web-admission'), { provider: 'mock', model: 'mock' })
    holder.agent = agent

    let switched = false
    ctx.on('system-prompt/pre-assemble', (context) => {
      if (context.agent !== agent || context.scope !== agent || switched) return
      switched = true
      ctx.planMode.set(agent, true)
    })

    const invocation: RemoteInvocation = {
      request: { namespace: 'session', method: 'prompt', args: { request: { sessionId: agent.id, requestId, mode: 'queue' } } },
      service: 'sessionController',
      peer: {
        id: 'web-peer' as PeerId,
        ctx,
        principal: { kind: 'owner' },
        interactions: 'answer',
        signal: new AbortController().signal,
        dispose: async () => {},
      },
      signal: new AbortController().signal,
      uplink: <In>(): AsyncIterable<In> => ({
        [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
      }),
    }
    ctx.provide('typertGateway', {
      isActiveBrowserInvocation: (candidate: RemoteInvocation) => candidate === invocation,
    } as Context['typertGateway'])

    try {
      const admission = ctx.extend({ invocation }).get('goals')?.openWebPromptAdmission(agent.id, requestId)
      expect(admission).toBeDefined()
      const ticket = admission!.stage(agent, message)
      agent.followup(message)
      ticket.commit()
      await agent.whenIdle()

      expect(adapter.requests).toHaveLength(1)
      expect(admissionDuringRetryTurn).toBe(true)
      expect(planActive(ctx, agent)).toBe(true)
      expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end').map(event => event.data.reason.kind))
        .toEqual(['blocked', 'completed'])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('preserves GoalService non-Web direct prompt admission via withDirectPromptRestore across a spontaneous pre-assemble mode switch reject', async () => {
    const holder: { ctx?: Context; agent?: Agent } = {}
    const message = createUserMessage({
      content: [{ type: 'text', text: 'admitted headless prompt' }],
      source: { kind: 'user' },
    })
    let directAdmissionDuringRetryTurn: boolean | undefined
    let webAdmissionDuringRetryTurn: boolean | undefined
    const adapter = new MockAdapter([
      () => {
        const { ctx: liveCtx, agent: liveAgent } = holder
        if (liveCtx !== undefined && liveAgent !== undefined) {
          const turnStartSeq = liveCtx.sessionProjections.stateOf(liveAgent.session, 'turnBoundary')?.openTurnStartSeq
          if (turnStartSeq !== undefined && turnStartSeq !== null) {
            directAdmissionDuringRetryTurn = liveCtx.goals.hasDirectPromptAdmission(liveAgent, message.id, turnStartSeq, null)
            webAdmissionDuringRetryTurn = liveCtx.goals.hasWebPromptAdmission(liveAgent, message.id, turnStartSeq, null)
          }
        }
        return textResponse('Delivered with direct headless admission.')
      },
    ])
    const ctx = await harness(adapter)
    holder.ctx = ctx
    await ctx.plugin(GoalService)
    const agent = await ctx.agentLoop.create(SessionId('it-plan-goal-headless-admission'), { provider: 'mock', model: 'mock' })
    holder.agent = agent
    const rootSession = agent.session

    const checkDirectRestoreSignature: GoalService['withDirectPromptRestore'] = (
      targetAgent: Agent,
      targetMessage: UserMessage,
      restore: () => void,
    ): void => {
      ctx.goals.withDirectPromptRestore(targetAgent, targetMessage, restore)
    }
    expect(typeof checkDirectRestoreSignature).toBe('function')

    const directRestoreSpy = vi.spyOn(ctx.goals, 'withDirectPromptRestore')
    const webRestoreSpy = vi.spyOn(ctx.goals, 'withWebPromptRestore')

    let switched = false
    ctx.on('system-prompt/pre-assemble', (context) => {
      if (context.agent !== agent || context.scope !== agent || switched) return
      switched = true
      ctx.planMode.set(agent, true)
    })

    try {
      const admission = ctx.goals.openHostPromptAdmission('headless', rootSession.id)
      expect(admission).toBeDefined()
      if (admission === undefined) throw new Error('expected headless host admission')
      const ticket = admission.stage(agent, message)
      agent.followup(message)
      ticket.commit()
      await agent.whenIdle()

      expect(directRestoreSpy).toHaveBeenCalledTimes(1)
      expect(directRestoreSpy).toHaveBeenCalledWith(agent, message, expect.any(Function))
      expect(webRestoreSpy).not.toHaveBeenCalled()
      expect(adapter.requests).toHaveLength(1)
      expect(requestSystem(adapter.requests[0])).toContain(PLAN_CONFIG.section)
      expect(directAdmissionDuringRetryTurn).toBe(true)
      expect(webAdmissionDuringRetryTurn).toBe(false)
      expect(planActive(ctx, agent)).toBe(true)
      expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end').map(event => event.data.reason.kind))
        .toEqual(['blocked', 'completed'])
    } finally {
      directRestoreSpy.mockRestore()
      webRestoreSpy.mockRestore()
      await ctx.fiber.dispose()
    }
  })

  it('skips admission tracking and native surface toggles on readonly assemblies and ephemeral generation', async () => {
    const adapter = new MockAdapter([
      textResponse('ephemeral-in-plan'),
      toolCallResponse('ro-review', 'exit_plan_mode', { plan: '# Plan\n\nShip.' }),
      textResponse('Done.'),
    ])
    const prepare = adapter.prepareCall.bind(adapter)
    adapter.prepareCall = async (...args) => {
      const call = await prepare(...args)
      return { ...call, streamEphemeral: options => call.stream(options) }
    }
    const ctx = await harness(adapter, 'ptc')
    await ctx.plugin(UserQuestionService)
    ctx.on('user-questions/request', () => Promise.resolve({ answers: [{ id: 'plan-review', selected: ['Approve'] }] }))
    const agent = await ctx.agentLoop.create(SessionId('it-plan-readonly'), { provider: 'mock', model: 'mock' })
    ctx.planMode.set(agent, true)

    let toolChanges = 0
    ctx.on('tools/change', () => { toolChanges += 1 })
    try {
      // Ephemeral generation with includeSystemContext passes readonly: true without mutating session or tool surfaces.
      const beforeEvents = agent.session.snapshotEvents()
      const ephemeral = await agent.tryGenerateEphemeral({
        prompt: 'summarize current mode',
        includeSystemContext: true,
        signal: new AbortController().signal,
      })
      expect(ephemeral).toEqual({ kind: 'text', text: 'ephemeral-in-plan' })
      expect(adapter.requests[0]?.system).toContain(PLAN_CONFIG.section)
      expect(agent.session.snapshotEvents()).toEqual(beforeEvents)
      expect(toolChanges).toBe(0)

      // During step 2 pre-step (pending exit), a readonly assembly sharing the step signal must not
      // register into admissions (no conflict rejection) and must not release or toggle native surface.
      let sawReadonlyPreStep = false
      let toolChangesDuringReadonly = 0
      ctx.on('agent/pre-step', async ({ agent: subject, step, signal }, next) => {
        if (subject === agent && step === 2) {
          const before = toolChanges
          const readonlyAssembly = await ctx.systemPrompt.assemble({ ...assembleContextFor(agent, signal), readonly: true })
          toolChangesDuringReadonly = toolChanges - before
          expect(readonlyAssembly.sections.find(section => section.name === 'plan:policy')?.text).toBe(PLAN_CONFIG.section)
          sawReadonlyPreStep = true
        }
        return next()
      })

      const idle = waitForIdle(ctx, agent)
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'plan it' }], source: { kind: 'user' } }))
      await idle
      expect(sawReadonlyPreStep).toBe(true)
      expect(toolChangesDuringReadonly).toBe(0)
      expect(planActive(ctx, agent)).toBe(false)
      expect(adapter.requests).toHaveLength(3)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
