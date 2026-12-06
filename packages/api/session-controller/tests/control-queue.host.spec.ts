import { Context } from '@deepseek-ai/cordis'
import type { Agent, Inbox, InboxState } from '@deepseek-ai/dsh-agent'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionControlController } from '../src/control.ts'
import type { SessionControlFrame } from '../src/types.ts'
import {
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import SubagentRuntime, { NO_START_CAPABILITIES } from '@deepseek-ai/dsh-subagent'
import { ApiSessionList } from '../src/list.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'fixture': { kind: 'fixture' } & ContextFormed
  }
}

const ownedContexts = new Set<Context>()
afterEach(async () => {
  await Promise.all([...ownedContexts].map(ctx => ctx.fiber.dispose()))
  ownedContexts.clear()
})

async function harness(): Promise<{
  ctx: Context
  control: SessionControlController
  agent: Agent
  inbox: Inbox
}> {
  const ctx = new Context()
  ownedContexts.add(ctx)
  await mountAgentLoopTestDependencies(ctx)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('queue-session'))
  return { ctx, control: new SessionControlController(ctx), agent, inbox: agent.inbox }
}

function message(text: string, source: 'user' | 'plugin' = 'user') {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: source === 'user' ? { kind: 'user' } : { kind: 'fixture' },
  })
}

describe('Session control Inbox projection', () => {
  /** Consume frames until the next durable Inbox value. */
  async function nextInboxFrame(
    iterator: AsyncIterator<SessionControlFrame>,
  ): Promise<Extract<SessionControlFrame, { type: 'projection' }>> {
    for (;;) {
      const next = await iterator.next()
      if (next.done) throw new Error('stream ended before an Inbox value')
      if (next.value.type === 'projection' && next.value.key === 'inbox') return next.value
    }
  }

  it('projects both pending lists in baselines and live replacement frames', async () => {
    const { control, inbox } = await harness()
    const queued = message('queued')
    const steering = message('steering')
    const context = message('context', 'plugin')
    inbox.append('next-turn', queued)
    inbox.append('next-step', steering)
    inbox.append('next-step', context)

    const abort = new AbortController()
    const iterator = control.control(abort.signal)[Symbol.asyncIterator]()
    const opened = await iterator.next()
    expect(opened.value).toMatchObject({
      type: 'baseline',
      value: {
        projections: {
          'queue-session': { values: { inbox: {
            'next-turn': [queued], 'next-step': [steering, context],
          } } },
        },
      },
    })

    const replacement = message('replacement')
    inbox.append('next-turn', replacement)
    const replaced = await nextInboxFrame(iterator)
    expect(replaced.value).toMatchObject({ 'next-turn': [queued, replacement] })
    inbox.remove(steering.id)
    const removed = await nextInboxFrame(iterator)
    expect(removed.value).toMatchObject({ 'next-step': [context] })

    abort.abort()
    await iterator.next()
  })

  it('derives queue replacements from the completed projection regardless of registration order', async () => {
    const ctx = new Context()
    ownedContexts.add(ctx)
    await mountAgentLoopTestDependencies(ctx)
    const loop = await mountAgentLoopTestHarness(ctx)
    const control = new SessionControlController(ctx)
    const agent = await loop.create(SessionId('late-projection-queue'))
    const { inbox } = agent
    const abort = new AbortController()
    const iterator = control.control(abort.signal)[Symbol.asyncIterator]()
    await iterator.next()
    const pending = message('late projection')

    inbox.append('next-turn', pending)

    await expect(iterator.next()).resolves.toMatchObject({
      value: {
        type: 'projection',
        key: 'inbox',
        value: { 'next-turn': [{ id: pending.id }], 'next-step': [] },
      },
    })

    abort.abort()
    await iterator.next()
  })

  it('projects inbox state for live and cold sessions', async () => {
    const { ctx, control, inbox } = await harness()
    inbox.append('next-turn', message('queued'))
    const cold = ctx.sessions.create(SessionId('cold-session'))

    const abort = new AbortController()
    const iterator = control.control(abort.signal)[Symbol.asyncIterator]()
    const opened = await iterator.next()
    if (opened.done || opened.value.type !== 'baseline') throw new Error('missing baseline')
    expect(opened.value.value.projections[cold.id]?.values.inbox).toEqual({ 'next-turn': [], 'next-step': [] })
    expect(opened.value.value.projections['queue-session' as SessionId]?.values.inbox).toMatchObject({
      'next-turn': [expect.objectContaining({ content: [{ type: 'text', text: 'queued' }] })],
    })
    abort.abort()
    await iterator.next()
  })

  it('projects the prompt rpcId from a user-rpc source and omits it elsewhere', async () => {
    const { control, inbox } = await harness()
    const identified = createUserMessage({
      content: [{ type: 'text', text: 'browser prompt' }],
      source: { kind: 'user', rpcId: 'req-42' as never },
    })
    inbox.append('next-turn', identified)
    inbox.append('next-step', message('plain steering'))

    const abort = new AbortController()
    const iterator = control.control(abort.signal)[Symbol.asyncIterator]()
    const opened = await iterator.next()
    if (opened.done || opened.value.type !== 'baseline') throw new Error('missing baseline')
    const inboxValue = opened.value.value.projections['queue-session' as SessionId]?.values.inbox as unknown as InboxState
    expect(inboxValue['next-turn'][0]?.source).toMatchObject({ kind: 'user', rpcId: 'req-42' })
    expect(inboxValue['next-step'][0]?.source).toEqual({ kind: 'user' })

    abort.abort()
    await iterator.next()
  })

  it('publishes Inbox values for sessions without a live Agent', async () => {
    const { ctx, control } = await harness()
    const abort = new AbortController()
    const iterator = control.control(abort.signal)[Symbol.asyncIterator]()
    await iterator.next()
    const session = ctx.sessions.create(SessionId('unattached-inbox'))
    const pending = message('unattached')
    session.append('agent/inbox/spliced', {
      target: 'next-turn', start: 0, inserted: [pending],
    })
    expect(ctx.agents.get(session.id)).toBeUndefined()
    await expect(nextInboxFrame(iterator)).resolves.toMatchObject({
      sessionId: session.id, value: { 'next-turn': [pending], 'next-step': [] },
    })
    abort.abort()
    await iterator.next()
  })

  it('drops broadcasts after cancellation has ended its queue', async () => {
    const { control, inbox } = await harness()
    const abort = new AbortController()
    const iterator = control.control(abort.signal)[Symbol.asyncIterator]()
    await iterator.next()
    const waiting = iterator.next()
    await Promise.resolve()

    abort.abort()
    inbox.append('next-turn', message('late'))

    await expect(waiting).resolves.toMatchObject({ done: true })
  })

  it('ends active streams on context disposal after flushing buffered frames', async () => {
    const { ctx, control, inbox } = await harness()
    const iterator = control.control(new AbortController().signal)[Symbol.asyncIterator]()
    await iterator.next()
    const first = message('first')
    const second = message('second')
    inbox.append('next-turn', first)
    inbox.append('next-turn', second)

    const values: InboxState[] = []
    ownedContexts.delete(ctx)
    await ctx.fiber.dispose()
    for (;;) {
      const next = await iterator.next()
      if (next.done) break
      if (next.value.type === 'projection' && next.value.key === 'inbox') values.push(next.value.value as unknown as InboxState)
    }
    expect(values.map(value => value['next-turn'].map(item => item.id))).toEqual([[first.id], [first.id, second.id]])
  })

  it('pushes derived child plan updates with intra-seq revision without fabricating child seqs', async () => {
    const { ctx, control, agent: root } = await harness()
    const child = await ctx.agents.create({
      sessionId: SessionId('child-derived-plan'),
      parentAgent: root,
      meta: { parentSession: root.id, origin: 'subagent', delegationDepth: 1 },
      agentOptions: { provider: 'mock', model: 'mock' },
    })

    // Register a minimal plan projection + runtime seam matching PlanModeController.
    let parentPlanActive = false
    const planListeners = new Set<() => void>()
    ctx.sessionProjections.register({
      key: 'plan',
      stateVersion: 1,
      stateSchema: { parse: (v: unknown) => v } as never,
      init: () => ({ active: false, wanted: null, running: null, activeAtLastHeader: null }),
      apply: state => state,
      wire: {
        viewSchema: { parse: (v: unknown) => v } as never,
        view: state => ({ active: state.active, pending: false }),
      },
    })
    ;(ctx as { provide(name: string, value: object): void }).provide('planMode', {
      subscribe(listener: () => void) {
        planListeners.add(listener)
        return () => { planListeners.delete(listener) }
      },
      effectiveProjection(target: Agent, base?: { active: boolean; pending: boolean }) {
        const ownActive = target === root ? parentPlanActive : (base?.active ?? false)
        const inheritedActive = ctx.agents.isOwnedBy(target.id, root) && parentPlanActive
        return {
          active: ownActive,
          pending: false,
          effectiveActive: ownActive || inheritedActive,
          inheritedActive,
        }
      },
    })

    const abort = new AbortController()
    const iterator = control.control(abort.signal)[Symbol.asyncIterator]()
    const baseline = await iterator.next()
    expect(baseline.value).toMatchObject({
      type: 'baseline',
      value: {
        projections: {
          'child-derived-plan': {
            asOfSeq: -1,
            values: {
              plan: { active: false, pending: false, effectiveActive: false, inheritedActive: false },
            },
          },
        },
      },
    })

    // Parent enters plan mode -> child log seq remains 0 (asOfSeq -1), revision increments to 1!
    parentPlanActive = true
    for (const listener of planListeners) listener()

    const pushedOnFrames: SessionControlFrame[] = []
    while (pushedOnFrames.length < 2) {
      const next = await iterator.next()
      if (next.done) break
      if (next.value.type === 'projection' && next.value.key === 'plan') pushedOnFrames.push(next.value)
    }
    const childOnFrame = pushedOnFrames.find(
      frame => frame.type === 'projection' && frame.sessionId === child.agent.id,
    )
    expect(childOnFrame).toEqual({
      type: 'projection',
      sessionId: child.agent.id,
      key: 'plan',
      seq: -1,
      revision: 1,
      value: { active: false, pending: false, effectiveActive: true, inheritedActive: true },
    })
    expect(child.agent.session.seq).toBe(0)

    // Parent exits plan mode -> child receives revision 2 clearing effectiveActive/inheritedActive!
    parentPlanActive = false
    for (const listener of planListeners) listener()

    const pushedOffFrames: SessionControlFrame[] = []
    while (pushedOffFrames.length < 2) {
      const next = await iterator.next()
      if (next.done) break
      if (next.value.type === 'projection' && next.value.key === 'plan') pushedOffFrames.push(next.value)
    }
    const childOffFrame = pushedOffFrames.find(
      frame => frame.type === 'projection' && frame.sessionId === child.agent.id,
    )
    expect(childOffFrame).toEqual({
      type: 'projection',
      sessionId: child.agent.id,
      key: 'plan',
      seq: -1,
      revision: 2,
      value: { active: false, pending: false, effectiveActive: false, inheritedActive: false },
    })

    abort.abort()
    await child.dispose()
  })

  it('streams activeSubagentCount frames and summary counts while root turn is idle', async () => {
    const ctx = new Context()
    ownedContexts.add(ctx)
    const cwd = process.cwd()
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(SubagentRuntime)
    const releaseStep = Promise.withResolvers<undefined>()
    const enteredChild = Promise.withResolvers<Agent>()
    class PauseAdapter extends LlmAdapter {
      override resolveModel(provider: string, id: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id, name: id })
      }

      override async *stream(): AsyncIterable<StreamChunk> {
        await releaseStep.promise
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['mock'], new PauseAdapter())
    ctx.subagents.registerProvider({
      name: 'bg-local',
      capabilities: NO_START_CAPABILITIES,
      inheritsParentContext: false,
      prepareContinuable: () => Promise.resolve({}),
    })
    const loop = await mountAgentLoopTestHarness(ctx)
    const root = await loop.create(SessionId('idle-root'), { provider: 'mock', model: 'mock' }, { cwd })
    ctx.on('agent/pre-step', ({ agent }, next) => {
      if (agent !== root) enteredChild.resolve(agent)
      return next()
    })
    const list = new ApiSessionList(ctx, 16)
    const control = new SessionControlController(ctx)

    const abort = new AbortController()
    const iterator = control.control(abort.signal)[Symbol.asyncIterator]()
    const initial = await iterator.next()
    if (initial.done) throw new Error('Expected an initial control frame')
    expect(initial.value).toMatchObject({ type: 'baseline' })
    if (initial.value.type === 'baseline') {
      expect(initial.value.value.activeSubagentCounts).toBeUndefined()
    }
    expect(list.summaryFor(root.session).activeSubagentCount).toBeUndefined()

    const activation = await ctx.subagents.startActivation({
      provider: 'bg-local',
      label: 'bg-worker',
      delivery: 'caller',
      signal: new AbortController().signal,
      request: { parent: root, prompt: [{ type: 'text', text: 'run in background' }] },
    })
    await enteredChild.promise
    expect(root.status).toBe('idle')
    expect(list.summaryFor(root.session)).toMatchObject({
      sessionId: root.id,
      running: false,
      activeSubagentCount: 1,
    })

    let startActivityFrame: SessionControlFrame | undefined
    while (startActivityFrame === undefined) {
      const next = await iterator.next()
      if (next.done) break
      if (next.value.type === 'subagent-activity' && next.value.sessionId === root.id && next.value.activeSubagentCount === 1) {
        startActivityFrame = next.value
      }
    }
    expect(startActivityFrame).toEqual({
      type: 'subagent-activity',
      sessionId: root.id,
      activeSubagentCount: 1,
    })

    // Reconnect baseline while background child is still active includes activeSubagentCounts.
    const secondAbort = new AbortController()
    const secondIter = control.control(secondAbort.signal)[Symbol.asyncIterator]()
    const secondBaseline = await secondIter.next()
    expect(secondBaseline.value).toMatchObject({
      type: 'baseline',
      value: { activeSubagentCounts: { [root.id]: 1 } },
    })
    secondAbort.abort()

    releaseStep.resolve(undefined)
    await activation.result

    let endActivityFrame: SessionControlFrame | undefined
    while (endActivityFrame === undefined) {
      const next = await iterator.next()
      if (next.done) break
      if (next.value.type === 'subagent-activity' && next.value.sessionId === root.id && next.value.activeSubagentCount === 0) {
        endActivityFrame = next.value
      }
    }
    expect(endActivityFrame).toEqual({
      type: 'subagent-activity',
      sessionId: root.id,
      activeSubagentCount: 0,
    })
    expect(list.summaryFor(root.session).activeSubagentCount).toBeUndefined()

    abort.abort()
  })
})
