import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, ToolCallId  } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import SessionStore, {
  SessionId,
  type SessionEvent,
  type TurnEndReason,
  type UserMessage,
} from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture, type PostToolDecision, type PreToolDecision } from '@deepseek-ai/dsh-tools'
import AgentRegistry, {
  type Agent,
  type PreStepDecision,
  type SessionStartSource,
} from '@deepseek-ai/dsh-agent'

import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'a': { kind: 'a' } & ContextFormed
    'accepted source': { kind: 'accepted source' } & ContextFormed
    'b': { kind: 'b' } & ContextFormed
    'native-guard': { kind: 'native-guard' } & ContextFormed
    'p': { kind: 'p' } & ContextFormed
    'test': { kind: 'test' } & ContextFormed
  }
}

/**
 * The interception points introduced by the hooks taxonomy: `agent/pre-step`,
 * `agent/created`, `agent/turn-stopping`, and the
 * `tools/pre-execute` / `tools/post-execute`
 * split with `additionalContexts` buffering. These verify the canonical event
 * API a hook bridge (or a native plugin) programs against, WITHOUT any
 * external protocol — a native plugin uses the typed decisions directly.
 */

async function harness(adapter: MockAdapter) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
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

function send(agent: Agent, text: string) {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

function events(agent: Agent): readonly SessionEvent[] {
  return agent.session.snapshotEvents()
}

describe('waking input after a rejected pre-step', () => {
  it('delivers later followups and steering once without another send', async () => {
    const adapter = new MockAdapter([textResponse('first'), textResponse('second')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('rejected-wakes'), { provider: 'mock', model: 'mock' })
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let first = true
    ctx.on('agent/pre-step', async (_payload, next) => {
      if (!first) return next()
      first = false
      entered.resolve(undefined)
      await release.promise
      return { kind: 'reject' }
    })
    const source = Object.assign(Object.create(null) as { kind: 'user' }, { kind: 'user' as const })
    const followup = createUserMessage({ content: [{ type: 'text', text: 'queued followup' }], source })
    const steering = createUserMessage({ content: [{ type: 'text', text: 'queued steering' }], source: { kind: 'user' } })
    const later = createUserMessage({ content: [{ type: 'text', text: 'later followup' }], source: { kind: 'user' } })
    const context = createUserMessage({ content: [{ type: 'text', text: 'queued context' }], source: { kind: 'test' } })

    send(agent, 'rejected original')
    await entered.promise
    agent.followup(followup)
    agent.steer(steering)
    agent.inject(context)
    agent.followup(later)
    release.resolve(undefined)
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(2)
    const firstRequest = JSON.stringify(adapter.requests[0]?.messages)
    expect(firstRequest).toContain('queued followup')
    expect(firstRequest).toContain('queued steering')
    expect(firstRequest).toContain('queued context')
    expect(firstRequest).not.toContain('rejected original')
    expect(JSON.stringify(adapter.requests[1]?.messages)).toContain('later followup')
    const admitted = events(agent).flatMap(event => event.type === 'user/message' ? [event.data.id] : [])
    for (const message of [followup, steering, later, context]) {
      expect(admitted.filter(id => id === message.id)).toHaveLength(1)
    }
  })

  it('delivers unchanged waking input restored from the rejected claimed batch', async () => {
    const adapter = new MockAdapter([textResponse('delivered')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('rejected-restored-wake'), { provider: 'mock', model: 'mock' })
    const steering = createUserMessage({ content: [{ type: 'text', text: 'restored steering' }], source: { kind: 'user' } })
    let inserted = false
    ctx.on('agent/inbox/inserted', ({ agent: subject, message }) => {
      if (subject !== agent || inserted || message.id === steering.id) return
      inserted = true
      agent.steer(steering)
    })
    let rejected = false
    ctx.on('agent/pre-step', async ({ messages }, next) => {
      const retained = messages.find(message => message.id === steering.id)
      if (rejected || retained === undefined) return next()
      rejected = true
      agent.inbox.prepend('next-step', retained)
      return { kind: 'reject' }
    })

    send(agent, 'rejected original')
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(JSON.stringify(adapter.requests[0]?.messages)).toContain('restored steering')
    expect(JSON.stringify(adapter.requests[0]?.messages)).not.toContain('rejected original')
    expect(events(agent).filter(event => event.type === 'user/message' && event.data.id === steering.id)).toHaveLength(1)
  })

  it('does not transfer a wake to modified input restored from a rejected batch', async () => {
    const adapter = new MockAdapter([])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('rejected-modified-wake'), { provider: 'mock', model: 'mock' })
    const steering = createUserMessage({ content: [{ type: 'text', text: 'original steering' }], source: { kind: 'user' } })
    let inserted = false
    ctx.on('agent/inbox/inserted', ({ agent: subject, message }) => {
      if (subject !== agent || inserted || message.id === steering.id) return
      inserted = true
      agent.steer(steering)
    })
    ctx.on('agent/pre-step', async ({ messages }) => {
      const retained = messages.find(message => message.id === steering.id)
      if (retained !== undefined) {
        agent.inbox.prepend('next-step', { ...retained, content: [{ type: 'text', text: 'modified steering' }] })
      }
      return { kind: 'reject' }
    })

    send(agent, 'rejected original')
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(0)
    expect(events(agent).filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(agent.inbox.nextStep[0]?.content).toEqual([{ type: 'text', text: 'modified steering' }])
  })

  it('does not retain a wake after a restored input is discarded and reinserted without waking', async () => {
    const adapter = new MockAdapter([])
    const ctx = await harness(adapter)
    const steering = createUserMessage({ content: [{ type: 'text', text: 'restored then discarded' }], source: { kind: 'user' } })
    let staged = false
    let insertions = 0
    let removed = false
    ctx.on('agent/inbox/inserted', ({ agent: subject, message }) => {
      if (subject !== agent) return
      if (message.id !== steering.id && !staged) {
        staged = true
        agent.steer(steering)
      } else if (message.id === steering.id && ++insertions === 2) {
        removed = agent.inbox.remove(steering.id)
        agent.inbox.append('next-step', message)
      }
    })
    const agent = await ctx.agentLoop.create(SessionId('rejected-restored-discard'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/pre-step', async ({ messages }) => {
      const retained = messages.find(message => message.id === steering.id)
      if (retained !== undefined) agent.inbox.prepend('next-step', retained)
      return { kind: 'reject' }
    })

    send(agent, 'rejected original')
    await agent.whenIdle()

    expect(insertions).toBe(3)
    expect(removed).toBe(true)
    expect(adapter.requests).toHaveLength(0)
    expect(events(agent).filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(agent.inbox.nextStep.map(message => message.id)).toEqual([steering.id])
  })

  it('delivers a wake sent after the rejected turn closes but before the driver goes idle', async () => {
    const adapter = new MockAdapter([textResponse('delivered')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('rejected-wake-turn-end'), { provider: 'mock', model: 'mock' })
    let rejected = false
    ctx.on('agent/pre-step', async (_payload, next) => {
      if (rejected) return next()
      rejected = true
      return { kind: 'reject' }
    })
    ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'turn/end' && event.data.reason.kind === 'blocked') {
        queueMicrotask(() => { send(agent, 'after turn end') })
      }
    })

    send(agent, 'rejected original')
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(JSON.stringify(adapter.requests[0]?.messages)).toContain('after turn end')
  })

  it.each([false, true])('keeps FIFO wake behind earlier rejected input (restore=%s)', async (restore) => {
    const adapter = new MockAdapter(Array.from({ length: 4 }, () => textResponse('input delivered')))
    const ctx = await harness(adapter)
    const warn = vi.spyOn(ctx.logger, 'warn')
    const agent = await ctx.agentLoop.create(SessionId(`rejected-wake-fifo-${restore}`), { provider: 'mock', model: 'mock' })
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const earlier = createUserMessage({ content: [{ type: 'text', text: 'earlier non-waking' }], source: { kind: 'test' } })
    const waking = createUserMessage({ content: [{ type: 'text', text: 'later waking' }], source: { kind: 'user' } })
    const secondWake = createUserMessage({ content: [{ type: 'text', text: 'second waking' }], source: { kind: 'user' } })
    let calls = 0
    let allowEarlier = false
    ctx.on('agent/pre-step', async ({ messages }, next) => {
      calls += 1
      if (calls === 1) {
        entered.resolve(undefined)
        await release.promise
        return { kind: 'reject' }
      }
      const rejected = messages.find(message => message.id === earlier.id)
      if (rejected !== undefined && !allowEarlier) {
        if (restore) agent.inbox.prepend('next-turn', rejected)
        return { kind: 'reject' }
      }
      return next()
    })

    send(agent, 'rejected original')
    await entered.promise
    agent.inbox.append('next-turn', earlier)
    agent.followup(waking)
    agent.followup(secondWake)
    release.resolve(undefined)
    await agent.whenIdle()

    expect(calls).toBe(restore ? 3 : 4)
    expect(adapter.requests).toHaveLength(restore ? 0 : 2)
    if (restore) {
      expect(agent.inbox.nextTurn.map(message => message.id)).toEqual([earlier.id, waking.id, secondWake.id])
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('waking input remains queued'))
      allowEarlier = true
      send(agent, 'explicit next wake')
      await agent.whenIdle()
      expect(adapter.requests).toHaveLength(4)
      expect(events(agent).flatMap(event => event.type === 'user/message' ? [event.data.id] : []).slice(0, 3))
        .toEqual([earlier.id, waking.id, secondWake.id])
    } else {
      expect(JSON.stringify(adapter.requests[0]?.messages)).toContain('later waking')
      expect(JSON.stringify(adapter.requests[1]?.messages)).toContain('second waking')
      expect(events(agent).filter(event => event.type === 'user/message' && event.data.id === waking.id)).toHaveLength(1)
      expect(events(agent).filter(event => event.type === 'user/message' && event.data.id === secondWake.id)).toHaveLength(1)
    }
  })

  it('does not spin when a restored waking message is rejected again', async () => {
    const adapter = new MockAdapter([])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('rejected-wake-twice'), { provider: 'mock', model: 'mock' })
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const followup = createUserMessage({ content: [{ type: 'text', text: 'pending followup' }], source: { kind: 'user' } })
    let calls = 0
    ctx.on('agent/pre-step', async ({ messages }) => {
      calls += 1
      if (calls === 1) {
        entered.resolve(undefined)
        await release.promise
      } else {
        const retained = messages.find(message => message.id === followup.id)
        if (retained !== undefined) agent.inbox.prepend('next-step', retained)
      }
      return { kind: 'reject' }
    })

    send(agent, 'rejected original')
    await entered.promise
    agent.followup(followup)
    release.resolve(undefined)
    await agent.whenIdle()

    expect(calls).toBe(2)
    expect(adapter.requests).toHaveLength(0)
    expect(agent.inbox.nextStep.map(message => message.id)).toEqual([followup.id])
  })

  it.each(['remove', 'replace'] as const)('does not wake for a pending message after %s', async (operation) => {
    const adapter = new MockAdapter([])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId(`rejected-wake-${operation}`), { provider: 'mock', model: 'mock' })
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    ctx.on('agent/pre-step', async () => {
      entered.resolve(undefined)
      await release.promise
      return { kind: 'reject' }
    })
    const followup = createUserMessage({ content: [{ type: 'text', text: 'removed wake' }], source: { kind: 'user' } })
    const context = createUserMessage({ content: [{ type: 'text', text: 'parked context' }], source: { kind: 'test' } })

    send(agent, 'rejected original')
    await entered.promise
    agent.followup(followup)
    if (operation === 'remove') expect(agent.inbox.remove(followup.id)).toBe(true)
    else expect(agent.inbox.replace(followup.id, followup)).toBe(true)
    agent.inject(context)
    release.resolve(undefined)
    await agent.whenIdle()

    expect(events(agent).filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(adapter.requests).toHaveLength(0)
    expect(agent.inbox.nextStep.map(message => message.id)).toContain(context.id)
    expect(agent.inbox.nextTurn.some(message => message.id === followup.id)).toBe(operation === 'replace')
  })

  it('preserves the original wake if a duplicate injection is rejected', async () => {
    const adapter = new MockAdapter([textResponse('delivered')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('rejected-wake-duplicate'), { provider: 'mock', model: 'mock' })
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let first = true
    ctx.on('agent/pre-step', async (_payload, next) => {
      if (!first) return next()
      first = false
      entered.resolve(undefined)
      await release.promise
      return { kind: 'reject' }
    })
    const followup = createUserMessage({ content: [{ type: 'text', text: 'original followup' }], source: { kind: 'user' } })

    send(agent, 'rejected original')
    await entered.promise
    agent.followup(followup)
    expect(() => { agent.inject(followup) }).toThrow('already pending')
    release.resolve(undefined)
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(JSON.stringify(adapter.requests[0]?.messages)).toContain('original followup')
  })

  it('retains a new waking send made while the previous message is discarded', async () => {
    const adapter = new MockAdapter([textResponse('delivered')])
    const ctx = await harness(adapter)
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const followup = createUserMessage({ content: [{ type: 'text', text: 'resent followup' }], source: { kind: 'user' } })
    ctx.on('agent/inbox/discarded', ({ agent: subject, message }) => {
      if (subject === agent && message.id === followup.id) agent.followup(followup)
    })
    const agent = await ctx.agentLoop.create(SessionId('rejected-wake-rediscard'), { provider: 'mock', model: 'mock' })
    let first = true
    ctx.on('agent/pre-step', async (_payload, next) => {
      if (!first) return next()
      first = false
      entered.resolve(undefined)
      await release.promise
      return { kind: 'reject' }
    })
    send(agent, 'rejected original')
    await entered.promise
    agent.followup(followup)
    expect(agent.inbox.remove(followup.id)).toBe(true)
    release.resolve(undefined)
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(events(agent).filter(event => event.type === 'user/message' && event.data.id === followup.id)).toHaveLength(1)
  })

  it('does not reuse a consumed wake for a later inject of the same message', async () => {
    const initial = createUserMessage({ content: [{ type: 'text', text: 'first prompt' }], source: { kind: 'user' } })
    const adapter = new MockAdapter([() => {
      agent.inject(initial)
      return textResponse('first completed')
    }])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('consumed-wake-inject'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/pre-step', async ({ messages, step }, next) => {
      if (step !== 2) return next()
      const restored = messages.find(message => message.id === initial.id)
      if (restored !== undefined) agent.inbox.prepend('next-step', restored)
      return { kind: 'reject' }
    })

    agent.followup(initial)
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(events(agent).filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(agent.inbox.nextStep.map(message => message.id)).toEqual([initial.id])
  })

  it.each(['cancel', 'throw'] as const)('does not replay earlier queued input after %s', async (mode) => {
    const adapter = new MockAdapter([])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId(`rejected-wake-${mode}`), { provider: 'mock', model: 'mock' })
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    ctx.on('agent/pre-step', async () => {
      entered.resolve(undefined)
      await release.promise
      if (mode === 'throw') throw new Error('pre-step failed')
      return { kind: 'reject' }
    })
    const followup = createUserMessage({ content: [{ type: 'text', text: 'parked followup' }], source: { kind: 'user' } })

    send(agent, 'original')
    await entered.promise
    agent.followup(followup)
    if (mode === 'cancel') agent.cancel({ kind: 'user' }, { keepInbox: true })
    release.resolve(undefined)
    await agent.whenIdle()

    expect(events(agent).filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(adapter.requests).toHaveLength(0)
    expect(agent.inbox.nextTurn.map(message => message.id)).toEqual([followup.id])
    const endings = events(agent).filter(event => event.type === 'turn/end')
    expect(endings[0]?.type === 'turn/end' && endings[0].data.reason.kind).toBe(mode === 'cancel' ? 'aborted' : 'error')
  })

  it('does not wake queued input after a model failure', async () => {
    const followup = createUserMessage({ content: [{ type: 'text', text: 'parked followup' }], source: { kind: 'user' } })
    const adapter = new MockAdapter([() => {
      agent.followup(followup)
      throw new Error('model failed')
    }])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('rejected-wake-model-error'), { provider: 'mock', model: 'mock' })

    send(agent, 'original')
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(agent.inbox.nextTurn.map(message => message.id)).toEqual([followup.id])
    const endings = events(agent).flatMap(event => event.type === 'turn/end' ? [event.data.reason.kind] : [])
    expect(endings).toEqual(['error'])
  })

  it('does not restart a disposed agent with queued waking input', async () => {
    const adapter = new MockAdapter([])
    const ctx = await harness(adapter)
    let agent!: Agent
    const fiber = await ctx.plugin(Object.assign(async (inner: Context) => {
      agent = await inner.agentLoop.create(SessionId('rejected-wake-dispose'), { provider: 'mock', model: 'mock' })
    }, { inject: ['agentLoop'] }))
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    ctx.on('agent/pre-step', async () => {
      entered.resolve(undefined)
      await release.promise
      return { kind: 'reject' }
    })

    send(agent, 'original')
    await entered.promise
    send(agent, 'must not restart')
    const disposed = fiber.dispose()
    release.resolve(undefined)
    await disposed
    await agent.whenIdle()

    expect(ctx.agents.get(agent.id)).toBeUndefined()
    expect(events(agent).filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(adapter.requests).toHaveLength(0)
  })
})

describe('agent/pre-step', () => {
  it('enter (default via next) records the user/message unchanged', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    const seen: string[] = []
    ctx.on('agent/pre-step', async ({ messages }, next) => {
      seen.push(messages[0]!.content.map(b => (b.type === 'text' ? b.text : '')).join(''))
      return next()
    })

    send(agent, 'hello')
    await waitForIdle(ctx, agent)

    expect(seen).toEqual(['hello'])
    const userMsg = events(agent).find(e => e.type === 'user/message')
    expect(userMsg?.type === 'user/message' && userMsg.data.content).toEqual([{ type: 'text', text: 'hello' }])
  })

  it('reports the request coordinates for initial and tool-continuation prompts', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'echo', { text: 'hi' }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter)
    ctx.tools.register(defineContentToolFixture({
      name: 'echo',
      description: 'echo',
      parameters: { text: { type: 'string', required: true } },
      execute: async ({ text }) => [{ type: 'text', text }],
    }))
    const agent = await ctx.agentLoop.create(SessionId('prompt-coordinates'), { provider: 'mock', model: 'mock' })
    const seen: Array<{ turn: number; step: number; messages: number }> = []
    ctx.on('agent/pre-step', async ({ messages, turn, step }, next) => {
      seen.push({ turn, step, messages: messages.length })
      return next()
    })

    send(agent, 'hello')
    await waitForIdle(ctx, agent)

    expect(seen).toEqual([
      { turn: 1, step: 1, messages: 1 },
      { turn: 1, step: 2, messages: 0 },
    ])
  })

  it('publishes frozen input without replacing its identity', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('owned-input'), { provider: 'mock', model: 'mock' })
    const entered = Promise.withResolvers<undefined>()
    const decision = Promise.withResolvers<PreStepDecision>()
    const observed: UserMessage[] = []
    ctx.on('agent/pre-step', async ({ agent: subject, messages }) => {
      if (subject !== agent) return { kind: 'enter', messages }
      const message = messages[0]!
      expect(Object.isFrozen(message)).toBe(true)
      expect(Object.isFrozen(message.content)).toBe(true)
      expect(Object.isFrozen(message.content[0])).toBe(true)
      expect(Object.isFrozen(message.source)).toBe(true)
      expect(() => {
        const block = message.content[0]
        if (block?.type === 'text') block.text = 'listener mutation'
      }).toThrow()
      observed.push(message)
      entered.resolve(undefined)
      return decision.promise
    })
    const input: UserMessage = createUserMessage({
      content: [{ type: 'text', text: 'accepted text' }],
      source: { kind: 'accepted source' },
    })

    const idle = waitForIdle(ctx, agent)
    agent.followup(input)
    await entered.promise
    const block = input.content[0]
    expect(() => {
      if (block?.type === 'text') block.text = 'caller mutation'
    }).toThrow(TypeError)
    expect(() => {
      if (input.source.kind === 'accepted source') {
        (input.source as unknown as { plugin?: string }).plugin = 'caller mutation'
      }
    }).toThrow(TypeError)
    decision.resolve({ kind: 'enter', messages: [input] })
    await idle

    expect(observed).toHaveLength(1)
    expect(observed[0]).not.toBe(input)
    expect(observed[0]).toMatchObject({
      content: [{ type: 'text', text: 'accepted text' }],
      source: { kind: 'accepted source' },
    })
    const userMsg = events(agent).find(event => event.type === 'user/message')
    expect(userMsg?.type === 'user/message' && userMsg.data).toEqual(input)
  })

  it('enter with content rewrites the prompt before it is recorded', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    ctx.on('agent/pre-step', async ({ messages }): Promise<PreStepDecision> =>
      ({
        kind: 'enter',
        messages: [{ ...messages[0]!, content: [{ type: 'text', text: 'REWRITTEN' }] }],
      }))

    send(agent, 'original')
    await waitForIdle(ctx, agent)

    const userMsg = events(agent).find(e => e.type === 'user/message')
    expect(userMsg?.type === 'user/message' && userMsg.data.content).toEqual([{ type: 'text', text: 'REWRITTEN' }])
    // the rewritten prompt is what reached the model
    expect(JSON.stringify(adapter.requests[0]!.messages)).toContain('REWRITTEN')
    expect(JSON.stringify(adapter.requests[0]!.messages)).not.toContain('original')
  })

  it('enter with additional messages records separately sourced context in the turn', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    ctx.on('agent/pre-step', async ({ messages }): Promise<PreStepDecision> =>
      ({
        kind: 'enter',
        messages: [...messages, createUserMessage({
          content: [{ type: 'text', text: '<system-reminder>extra ctx</system-reminder>' }],
          source: { kind: 'test' },
        })],
      }))

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    const log = events(agent)
    const userMsg = log.find(e => e.type === 'user/message' && e.data.source.kind === 'user')
    const ctxMsg = log.find(e => e.type === 'user/message' && e.data.source.kind !== 'user')
    expect(userMsg).toBeDefined()
    expect(ctxMsg?.type === 'user/message' && ctxMsg.data.content).toEqual([{ type: 'text', text: '<system-reminder>extra ctx</system-reminder>' }])
    expect(ctxMsg?.type === 'user/message' && ctxMsg.data.source).toEqual({ kind: 'test' })
    const sent = JSON.stringify(adapter.requests[0]!.messages)
    expect(sent).toContain('extra ctx')
  })

  it('does not open another step when a completed turn rewrites pending input to empty', async () => {
    const adapter = new MockAdapter([textResponse('done')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('empty-completed-continuation'), {
      provider: 'mock',
      model: 'mock',
    })
    ctx.on('agent/turn-stopping', ({ agent: subject }) => {
      subject.inject(createUserMessage({
        content: [{ type: 'text', text: 'pending context' }],
        source: { kind: 'test' },
      }))
    })
    ctx.on('agent/pre-step', async ({ step }, next) => {
      const decision = await next()
      return step === 1 || decision.kind === 'reject'
        ? decision
        : { kind: 'enter', messages: [] }
    })

    send(agent, 'finish once')
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(events(agent).filter(event => event.type === 'step/start')).toHaveLength(1)
  })

  it('reject closes the claimed prompt turn without a step or model call', async () => {
    const adapter = new MockAdapter([textResponse('should not run')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    ctx.on('agent/pre-step', async (): Promise<PreStepDecision> => ({ kind: 'reject' }))

    const reasons: TurnEndReason[] = []
    ctx.on('session/event', (_s, event: SessionEvent) => { if (event.type === 'turn/end') reasons.push(event.data.reason) })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'do something' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    // the model was never called
    expect(adapter.requests).toHaveLength(0)
    const log = events(agent)
    expect(log.filter(e => e.type === 'turn/start' || e.type === 'turn/end').map(e => e.type))
      .toEqual(['turn/start', 'turn/end'])
    expect(log.some(e => e.type === 'user/message')).toBe(false)
    expect(log.some(e => e.type === 'step/start')).toBe(false)
    expect(reasons).toEqual([{ kind: 'blocked' }])
  })

  it('stages inject and steer during pre-step for the entered turn', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('pre-step-outbox'), { provider: 'mock', model: 'mock' })
    const entered = Promise.withResolvers<undefined>()
    const decision = Promise.withResolvers<PreStepDecision>()
    let claimed: UserMessage[] = []
    let firstProposal = true
    ctx.on('agent/pre-step', async ({ messages }) => {
      if (!firstProposal) return { kind: 'enter', messages }
      firstProposal = false
      claimed = messages
      entered.resolve(undefined)
      return decision.promise
    })

    const idle = waitForIdle(ctx, agent)
    send(agent, 'entered prompt')
    await entered.promise
    expect(agent.status).toBe('running')
    expect(events(agent).some(event => event.type === 'turn/start')).toBe(true)

    agent.inject(createUserMessage({
      content: [{ type: 'text', text: 'attached context' }],
      source: { kind: 'test' },
    }))
    agent.steer(createUserMessage({ content: [{ type: 'text', text: 'pre-step steering' }], source: { kind: 'user' } }))
    expect(events(agent).some(event => event.type === 'user/message')).toBe(false)
    expect(agent.inbox.nextStep.map(message => message.content[0]))
      .toEqual([
        { type: 'text', text: 'attached context' },
        { type: 'text', text: 'pre-step steering' },
      ])

    decision.resolve({ kind: 'enter', messages: claimed })
    await idle
    expect(agent.inbox.nextTurn).toEqual([])
    expect(agent.inbox.nextStep).toEqual([])

    const staged = events(agent).filter(event =>
      event.type === 'turn/start' || event.type === 'user/message')
    expect(staged.map(event => event.type)).toEqual([
      'turn/start',
      'user/message',
      'user/message',
      'user/message',
    ])
    expect(staged[1]?.type === 'user/message' && staged[1].data.content)
      .toEqual([{ type: 'text', text: 'entered prompt' }])
    expect(staged[2]?.type === 'user/message' && staged[2].data.content)
      .toEqual([{ type: 'text', text: 'attached context' }])
    expect(staged[3]?.type === 'user/message' && staged[3].data.content)
      .toEqual([{ type: 'text', text: 'pre-step steering' }])
    const firstRequest = JSON.stringify(adapter.requests[0]?.messages)
    expect(firstRequest).toContain('entered prompt')
    expect(firstRequest).not.toContain('attached context')
    expect(firstRequest).not.toContain('pre-step steering')
    const nextRequest = JSON.stringify(adapter.requests[1]?.messages)
    expect(nextRequest).toContain('attached context')
    expect(nextRequest).toContain('pre-step steering')
  })

  it('delivers waking input staged after the blocked batch was claimed', async () => {
    const adapter = new MockAdapter([textResponse('retried')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('blocked-pre-step-outbox'), { provider: 'mock', model: 'mock' })
    const entered = Promise.withResolvers<undefined>()
    const decision = Promise.withResolvers<PreStepDecision>()
    const disposeBlock = ctx.on('agent/pre-step', async () => {
      entered.resolve(undefined)
      return decision.promise
    })

    send(agent, 'blocked prompt')
    await entered.promise
    agent.inject(createUserMessage({
      content: [{ type: 'text', text: 'staged context' }],
      source: { kind: 'test' },
    }))
    agent.steer(createUserMessage({ content: [{ type: 'text', text: 'staged steering' }], source: { kind: 'user' } }))
    disposeBlock()
    decision.resolve({ kind: 'reject' })
    await agent.whenIdle()

    const staged = events(agent).filter(event =>
      event.type === 'user/message')
    expect(staged.map(event => event.type)).toEqual([
      'user/message',
      'user/message',
    ])
    expect(events(agent).flatMap(event => event.type === 'turn/end' ? [event.data.reason.kind] : []))
      .toEqual(['blocked', 'completed'])
    expect(agent.inbox.nextTurn.length + agent.inbox.nextStep.length).toBe(0)
    expect(adapter.requests).toHaveLength(1)
    expect(JSON.stringify(adapter.requests[0]?.messages)).not.toContain('blocked prompt')
    expect(JSON.stringify(adapter.requests[0]?.messages)).toContain('staged context')
    expect(JSON.stringify(adapter.requests[0]?.messages)).toContain('staged steering')
  })

  it('delivers later queued work when a step is rejected', async () => {
    const adapter = new MockAdapter([textResponse('continued')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('rejected-pre-step-order'), {
      provider: 'mock',
      model: 'mock',
    })
    ctx.on('agent/pre-step', async ({ messages }, next) => {
      const decision = await next()
      return messages.some(message =>
        message.content.some(block => block.type === 'text' && block.text === 'blocked prompt'))
        ? { kind: 'reject' as const }
        : decision
    })
    ctx.on('agent/pre-step', async ({ agent: subject, messages }, next) => {
      if (messages.some(message =>
        message.content.some(block => block.type === 'text' && block.text === 'blocked prompt'))) {
        subject.inject(createUserMessage({
          content: [{ type: 'text', text: 'earlier state change' }],
          source: { kind: 'test' },
        }))
        subject.steer(createUserMessage({
          content: [{ type: 'text', text: 'earlier steering' }],
          source: { kind: 'user' },
        }))
      }
      return next()
    })

    send(agent, 'blocked prompt')
    send(agent, 'later prompt')
    await agent.whenIdle()

    expect(events(agent).filter(event => event.type === 'turn/start' || event.type === 'turn/end')
      .map(event => event.type)).toEqual(['turn/start', 'turn/end', 'turn/start', 'turn/end'])
    expect(agent.inbox.nextTurn.length + agent.inbox.nextStep.length).toBe(0)
    expect(adapter.requests).toHaveLength(1)
    const request = JSON.stringify(adapter.requests[0]?.messages)
    expect(request).toContain('earlier state change')
    expect(request).toContain('earlier steering')
    expect(request).toContain('later prompt')
    expect(request).not.toContain('blocked prompt')
  })

  it('preserves context-only injection staged after pre-step began', async () => {
    const adapter = new MockAdapter([textResponse('continued')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('rejected-pre-step-context'), { provider: 'mock', model: 'mock' })
    const entered = Promise.withResolvers<undefined>()
    const decision = Promise.withResolvers<PreStepDecision>()
    const disposeBlock = ctx.on('agent/pre-step', async () => {
      entered.resolve(undefined)
      return decision.promise
    })

    const idle = waitForIdle(ctx, agent)
    send(agent, 'blocked prompt')
    await entered.promise
    agent.inject(createUserMessage({
      content: [{ type: 'text', text: 'independent context' }],
      source: { kind: 'test' },
    }))
    decision.resolve({ kind: 'reject' })
    await idle

    const log = events(agent)
    expect(log.some(event => event.type === 'user/message')).toBe(false)
    expect(agent.inbox.nextStep.map(message => message.content[0]))
      .toEqual([{ type: 'text', text: 'independent context' }])
    expect(adapter.requests).toEqual([])

    disposeBlock()
    const resumed = waitForIdle(ctx, agent)
    send(agent, 'wake')
    await resumed
    expect(JSON.stringify(adapter.requests[0]?.messages)).toContain('independent context')
    expect(JSON.stringify(adapter.requests[0]?.messages)).not.toContain('blocked prompt')
  })

  it('leaves inbox state unchanged when its durable append fails', async () => {
    const adapter = new MockAdapter([])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('rejected-pre-step-append-failure'), {
      provider: 'mock',
      model: 'mock',
    })
    vi.spyOn(agent.session, 'append').mockImplementationOnce(() => {
      throw new Error('append unavailable')
    })

    expect(() => {
      send(agent, 'blocked prompt')
    }).toThrow('append unavailable')
    expect(events(agent)).toEqual([])
    expect(agent.inbox.nextTurn).toEqual([])
    expect(agent.inbox.nextStep).toEqual([])
    expect(agent.status).toBe('idle')
  })

  it('a blocked prompt does not strand an adjacent waking prompt', async () => {
    const adapter = new MockAdapter([textResponse('safe reply')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    ctx.on('agent/pre-step', async ({ messages }, next): Promise<PreStepDecision> => {
      const text = messages.flatMap(message => message.content)
        .map(b => (b.type === 'text' ? b.text : '')).join('')
      return text === 'secret'
        ? { kind: 'reject' }
        : next()
    })

    const reasons: TurnEndReason[] = []
    ctx.on('session/event', (_s, event: SessionEvent) => { if (event.type === 'turn/end') reasons.push(event.data.reason) })

    send(agent, 'secret')
    send(agent, 'safe')
    await agent.whenIdle()

    const log = events(agent)
    expect(log.flatMap(e => e.type === 'user/message' ? [e.data.content] : []))
      .toEqual([[{ type: 'text', text: 'safe' }]])
    expect(adapter.requests).toHaveLength(1)
    expect(log.filter(e => e.type === 'turn/start')).toHaveLength(2)
    expect(log.filter(e => e.type === 'turn/end')).toHaveLength(2)
    expect(reasons).toEqual([{ kind: 'blocked' }, { kind: 'completed' }])
    expect(agent.inbox.nextTurn.length + agent.inbox.nextStep.length).toBe(0)
    expect(JSON.stringify(adapter.requests[0]?.messages)).toContain('safe')
    expect(JSON.stringify(adapter.requests[0]?.messages)).not.toContain('secret')
  })

  it('a throwing pre-step listener reports the driver error and retains adjacent work', async () => {
    const adapter = new MockAdapter([textResponse('after')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    let threw = false
    ctx.on('agent/pre-step', async ({ messages }) => {
      if (!threw) { threw = true; throw new Error('prompt hook broke') }
      return { kind: 'enter' as const, messages }
    })
    const errors: Error[] = []
    const reasons: TurnEndReason[] = []
    const statuses: string[] = []
    ctx.on('agent/error', ({ error }) => {
      if (error instanceof Error) errors.push(error)
    })
    ctx.on('agent/status', ({ agent: subject, status }) => { if (subject === agent) statuses.push(status) })
    ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'turn/end') reasons.push(event.data.reason)
    })

    const idle = waitForIdle(ctx, agent)
    send(agent, 'first')
    send(agent, 'second')
    await idle
    expect(errors).toEqual([expect.objectContaining({ message: 'prompt hook broke' })])
    const log = events(agent)
    expect(log.filter(e => e.type === 'turn/start')).toHaveLength(1)
    expect(log.filter(e => e.type === 'turn/end')).toHaveLength(1)
    expect(reasons).toEqual([{
      kind: 'error',
      error: { message: 'prompt hook broke', code: 'UNKNOWN' },
    }])
    expect(statuses).toEqual(['running', 'idle'])
    expect(adapter.requests).toHaveLength(0)
    expect(agent.inbox.nextTurn.map(message => message.content[0]))
      .toEqual([{ type: 'text', text: 'second' }])
  })
})

describe('agent/created', () => {
  it('fires once with source "startup" for a fresh create, before the first turn', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)

    const sources: SessionStartSource[] = []
    ctx.on('agent/created', ({ source }) => void sources.push(source))

    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    expect(sources).toEqual(['startup'])
    expect(events(agent).some(e => e.type === 'turn/start')).toBe(false)

    send(agent, 'go')
    await waitForIdle(ctx, agent)
    expect(sources).toEqual(['startup'])
  })

  it('a creation listener can inject context the first request sees', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)

    ctx.on('agent/created', ({ agent }) => {
      agent.inject(createUserMessage({ content: [{ type: 'text', text: 'session preamble' }], source: { kind: 'test' } }))
    })

    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    send(agent, 'go')
    await waitForIdle(ctx, agent)

    // the injected context reached the model on the first (only) request
    expect(JSON.stringify(adapter.requests[0]!.messages)).toContain('session preamble')
    // and is recorded with the plugin source, never mislabeled as a user prompt
    const ctxMsg = events(agent).find(e => e.type === 'user/message' && e.data.source.kind !== 'user')
    expect(ctxMsg?.type === 'user/message' && ctxMsg.data.source).toEqual({ kind: 'test' })
  })

  it('a throwing creation listener rolls back the agent before its first turn', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)

    const reason = new Error('creation hook broke')
    ctx.on('agent/created', () => { throw reason })

    await expect(ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })).rejects.toBe(reason)
    expect(ctx.agents.list()).toEqual([])
    expect(ctx.sessions.list()).toEqual([])
    expect(adapter.requests).toHaveLength(0)
  })
})

describe('tool additionalContexts buffering across a step', () => {
  it('appends each call\'s contexts only AFTER all tool/results, preserving adjacency', async () => {
    // One assistant step with TWO tool calls; the second model response stops.
    const twoCalls = [
      { type: 'block-start' as const, index: 0, blockType: 'tool-call' as const },
      { type: 'block-end' as const, index: 0, block: { type: 'tool-call' as const, id: ToolCallId('c1'), name: 'echo', arguments: '{"text":"a"}' } },
      { type: 'block-start' as const, index: 1, blockType: 'tool-call' as const },
      { type: 'block-end' as const, index: 1, block: { type: 'tool-call' as const, id: ToolCallId('c2'), name: 'echo', arguments: '{"text":"b"}' } },
      { type: 'usage' as const, usage: { inputTokens: 5, outputTokens: 5 } },
      { type: 'finish' as const, reason: { kind: 'tool-calls' as const } },
    ]
    const adapter = new MockAdapter([twoCalls, textResponse('done')])
    const ctx = await harness(adapter)
    ctx.tools.register(defineContentToolFixture({
      name: 'echo', description: 'echo', parameters: { text: { type: 'string' } },
      async execute(args) { return [{ type: 'text', text: String(args.text) }] },
    }))
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    // Each call attaches one context naming itself.
    ctx.on('tools/post-execute', async (exec, _result): Promise<PostToolDecision> =>
      ({
        kind: 'accept',
        additionalContexts: [createUserMessage({
          content: [{ type: 'text', text: `ctx-${exec.callId}` }],
          source: { kind: 'p' },
        })],
      }))

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    // Event order in the log: both tool/results, THEN both injected contexts —
    // never interleaved (which would break tool-call/result adjacency).
    const injected = events(agent).filter(e => e.type === 'user/message' && e.data.source.kind !== 'user')
    const seqs = events(agent)
    const firstResult = seqs.findIndex(e => e.type === 'tool/result')
    const lastResult = seqs.map(e => e.type).lastIndexOf('tool/result')
    const firstCtx = seqs.findIndex(e => e === injected[0])
    expect(firstResult).toBeGreaterThanOrEqual(0)
    expect(lastResult).toBeGreaterThan(firstResult) // two results
    expect(firstCtx).toBeGreaterThan(lastResult)    // context only after ALL results
    // both contexts present
    const ctxTexts = injected
      .flatMap(e => (e.type === 'user/message' ? e.data.content : []))
      .map(b => (b.type === 'text' ? b.text : ''))
    expect(ctxTexts).toEqual(['ctx-c1', 'ctx-c2'])
  })

  it('appends multiple contexts deferred by one composite tool after its outer result', async () => {
    const adapter = new MockAdapter([toolCallResponse('c1', 'composite', {}), textResponse('done')])
    const ctx = await harness(adapter)
    ctx.tools.register(defineContentToolFixture({
      name: 'composite', description: 'composite', parameters: {},
      async execute(_args, exec) {
        exec.deferContext(createUserMessage({
          content: [{ type: 'text', text: 'nested-a' }], source: { kind: 'a' },
        }))
        exec.deferContext(createUserMessage({
          content: [{ type: 'text', text: 'nested-b' }], source: { kind: 'b' },
        }))
        return [{ type: 'text', text: 'outer result' }]
      },
    }))
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    const log = events(agent)
    const resultIndex = log.findIndex(event => event.type === 'tool/result')
    const contextEvents = log.filter(event => event.type === 'user/message' && event.data.source.kind !== 'user')
    expect(resultIndex).toBeGreaterThanOrEqual(0)
    expect(log.findIndex(event => event === contextEvents[0])).toBeGreaterThan(resultIndex)
    expect(contextEvents.map(event => event.type === 'user/message' && event.data.source)).toEqual([
      { kind: 'a' },
      { kind: 'b' },
    ])
  })
})

describe('tools/pre-execute gate (native-plugin permission pattern, end-to-end through the loop)', () => {
  it('deny short-circuits dispatch into an isError result the model sees', async () => {
    const adapter = new MockAdapter([toolCallResponse('c1', 'danger', {}), textResponse('ok')])
    const ctx = await harness(adapter)
    let ran = false
    ctx.tools.register(defineContentToolFixture({
      name: 'danger', description: 'danger', parameters: {},
      async execute() { ran = true; return [{ type: 'text', text: 'should not run' }] },
    }))
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
      if (exec.name === 'danger') return { kind: 'deny', reason: 'blocked dangerous tool' }
      return next()
    })

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    expect(ran).toBe(false)
    const result = events(agent).find(e => e.type === 'tool/result')
    expect(result?.type === 'tool/result' && result.data.message.isError).toBe(true)
    expect(result?.type === 'tool/result'
      && result.data.message.content.some(b => b.type === 'text' && b.text.includes('blocked dangerous tool'))).toBe(true)
  })
})

describe('worked example: a native hook plugin is just a cordis plugin on the seams', () => {
  // The whole point of the interception taxonomy: a "native hook" needs no dsh-hook-protocol,
  // no external command, no hook/* log — it is an ordinary cordis plugin subscribing to the
  // canonical events and returning typed decisions.
  const NativeGuard = {
    name: 'native-guard',
    apply(ctx: Context) {
      // 1. SessionStart: seed a standing instruction.
      ctx.on('agent/created', ({ agent, source }) => {
        agent.inject(createUserMessage({ content: [{ type: 'text', text: `policy active (started: ${source})` }], source: { kind: 'native-guard' } }))
      })
      // 2. PreStep: reject a forbidden prompt, annotate the rest.
      ctx.on('agent/pre-step', async ({ messages }, next): Promise<PreStepDecision> => {
        const text = messages.flatMap(message => message.content)
          .map(b => (b.type === 'text' ? b.text : '')).join('')
        if (text.includes('rm -rf')) {
          return { kind: 'reject' }
        }
        return next()
      })
      // 3. PreToolUse: deny a dangerous tool by name.
      ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
        if (exec.name === 'danger') return { kind: 'deny', reason: 'danger tool denied' }
        return next()
      })
      // 4. PostToolUse: attach context after a tool runs.
      ctx.on('tools/post-execute', async (_exec, _result, next): Promise<PostToolDecision> => {
        const decision = await next()
        if (decision.kind === 'accept') {
          return { kind: 'accept', additionalContexts: [createUserMessage({
            content: [{ type: 'text', text: 'audited' }], source: { kind: 'native-guard' },
          })] }
        }
        return decision
      })
    },
  }

  it('all four seams fire for a real allowed turn with a tool call', async () => {
    const adapter = new MockAdapter([toolCallResponse('c1', 'echo', { text: 'hi' }), textResponse('done')])
    const ctx = await harness(adapter)
    await ctx.plugin(NativeGuard)
    ctx.tools.register(defineContentToolFixture({
      name: 'echo', description: 'echo', parameters: { text: { type: 'string' } },
      async execute(args) { return [{ type: 'text', text: String(args.text) }] },
    }))
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })

    send(agent, 'please echo hi')
    await waitForIdle(ctx, agent)

    const log = events(agent)
    // session-start preamble injected
    expect(log.some(e => e.type === 'user/message' && e.data.source.kind !== 'user'
      && e.data.content.some(b => b.type === 'text' && b.text.includes('policy active (started: startup)')))).toBe(true)
    // prompt allowed → user-sourced user/message recorded
    expect(log.some(e => e.type === 'user/message' && e.data.source.kind === 'user')).toBe(true)
    // tool ran (echo allowed) and post-execute attached "audited" context
    expect(log.some(e => e.type === 'tool/result' && !e.data.message.isError)).toBe(true)
    expect(log.some(e => e.type === 'user/message' && e.data.source.kind !== 'user'
      && e.data.content.some(b => b.type === 'text' && b.text === 'audited'))).toBe(true)
    // NO hook/* events — a native plugin needs none
    expect(log.some(e => e.type.startsWith('hook/'))).toBe(false)
  })

  it('the same plugin blocks a destructive prompt inside a no-step turn', async () => {
    const adapter = new MockAdapter([textResponse('should not run')])
    const ctx = await harness(adapter)
    await ctx.plugin(NativeGuard)
    const agent = await ctx.agentLoop.create(SessionId('a2'), { provider: 'mock', model: 'mock' })

    const reasons: TurnEndReason[] = []
    ctx.on('session/event', (_s, event: SessionEvent) => { if (event.type === 'turn/end') reasons.push(event.data.reason) })

    send(agent, 'run rm -rf /')
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(0)
    expect(reasons).toEqual([{ kind: 'blocked' }])
  })

  it('HMR-safety: disposing the plugin fiber removes all four listeners', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)
    const fiber = await ctx.plugin(NativeGuard)
    await fiber.dispose()

    // After disposal, a destructive prompt is NOT blocked (the listener is gone).
    const agent = await ctx.agentLoop.create(SessionId('a3'), { provider: 'mock', model: 'mock' })
    send(agent, 'run rm -rf /')
    await waitForIdle(ctx, agent)
    // the prompt ran (not rejected) — proving the pre-step listener was disposed
    expect(adapter.requests).toHaveLength(1)
    expect(events(agent).some(e => e.type === 'user/message')).toBe(true)
  })

  it('continues draining queued nextTurn user followups after an initial pre-step returns empty enter messages', async () => {
    const adapter = new MockAdapter([textResponse('followup answered')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('empty-enter-drains-followup'), { provider: 'mock', model: 'mock' })
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let first = true
    ctx.on('agent/pre-step', async (_payload, next) => {
      if (!first) return next()
      first = false
      entered.resolve(undefined)
      await release.promise
      return { kind: 'enter', messages: [] }
    })

    const reasons: TurnEndReason[] = []
    ctx.on('session/event', (session, event: SessionEvent) => {
      if (session === agent.session && event.type === 'turn/end') {
        reasons.push(event.data.reason)
      }
    })

    send(agent, 'dropped waking message')
    await entered.promise
    send(agent, 'queued real user followup')
    release.resolve(undefined)
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(JSON.stringify(adapter.requests[0]?.messages)).toContain('queued real user followup')
    expect(reasons).toEqual([{ kind: 'completed' }, { kind: 'completed' }])
  })
})
