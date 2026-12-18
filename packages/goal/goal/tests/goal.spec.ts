import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { agentEvents } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, freezeMessage, HarnessError } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId, type SessionSeq, type UserMessage } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import GoalService, {
  GoalError,
  GoalId,
  decodeGoalChange,
  foldGoal,
} from '@deepseek-ai/dsh-goal'
import type { GoalChangeMeta, GoalHostPromptChannel, GoalRef, GoalSnapshotChangeMeta } from '@deepseek-ai/dsh-goal'
import { createInboxStub } from '@deepseek-ai/dsh-agent-loop-testkit'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'test': { kind: 'test' } & ContextFormed
    'ordinary-user-message': { kind: 'ordinary-user-message' } & ContextFormed
    'user-voice': { kind: 'user'; form: 'voice-final'; skydive?: true; callToken: string; transcriptId: string }
    'avenlo-voice': { kind: 'avenlo-voice'; skydive?: true }
    'spoof-rpc': { kind: 'user'; rpcId: string }
    'spoof-principal': { kind: 'user'; principal: Principal }
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'goal-test-guest': { readonly kind: 'goal-test-guest' }
  }
}

interface StubAgent {
  agent: Agent
  session: Session
}

const isolatedInboxCtx = new Context()
await isolatedInboxCtx.plugin(SessionStore)
await isolatedInboxCtx.plugin(SessionProjectionRegistry)
await isolatedInboxCtx.plugin(AgentRegistry)
const sessionStubs = new WeakMap<Session, StubAgent>()

/** Number the next balanced test-fixture turn. */
function nextTurn(session: Session): number {
  return session.snapshotEvents().reduce((max, event) => event.type === 'turn/start' ? Math.max(max, event.data.turn) : max, 0) + 1
}

/** Mirror the public Agent.inject contract for domain tests. */
function appendInjection(session: Session, input: UserMessage): void {
  stubAgentForSession(session).agent.inbox.append('next-step', input)
}

/** Build a registry-compatible agent around one concrete session. */
function stubAgentForSession(session: Session, suppliedCtx?: Context): StubAgent {
  const existing = sessionStubs.get(session)
  if (existing !== undefined) return existing
  const id = session.id
  const agentCtx = suppliedCtx ?? isolatedInboxCtx
  if (suppliedCtx === undefined) {
    agentCtx.sessions.enter(session)
  }
  const inbox = createInboxStub()
  const agent: Agent = {
    id,
    options: {},
    session,
    inbox,
    ctx: agentCtx,
    status: 'idle',
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject(input) { this.inbox.append('next-step', input) },
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle() { return Promise.resolve() },
    tryGenerateEphemeral: async () => ({ kind: 'unavailable' as const }),
  }
  const stub = {
    agent,
    session,
  }
  sessionStubs.set(session, stub)
  return stub
}

/** Build a registry-compatible agent around a fresh session. */
function stubAgent(
  rawId: string,
  seed?: readonly import('@deepseek-ai/dsh-session').SessionEvent[],
  ctx?: Context,
): StubAgent {
  const session = ctx === undefined
    ? Session.create(SessionId(rawId), seed)
    : ctx.sessions.create(SessionId(rawId), { ...(seed === undefined ? {} : { seed }) })
  return stubAgentForSession(session, ctx)
}

async function harness(config: { defaultMaxGoalRounds?: number } = {}) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(GoalService, config)
  const stub = stubAgent(`goal-test-${Math.random()}`, undefined, ctx)
  await ctx.agents.register(stub.agent)
  return { ctx, ...stub }
}

const browserFixtureInvocations = new WeakMap<Context, RemoteInvocation>()

const gatewayFixtureInvocations = new WeakMap<Context, WeakSet<RemoteInvocation>>()

function webInvocation(ctx: Context, sessionId: string, requestId: string, principal: Principal, fixture = true): RemoteInvocation {
  const invocation: RemoteInvocation = {
    request: { namespace: 'session', method: 'prompt', args: { request: { sessionId, requestId, mode: 'queue' } } },
    service: 'sessionController',
    peer: {
      id: 'goal-web-peer' as PeerId,
      ctx,
      principal,
      interactions: 'answer',
      signal: new AbortController().signal,
      dispose: async () => {},
    },
    signal: new AbortController().signal,
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
  if (fixture) {
    let admitted = gatewayFixtureInvocations.get(ctx)
    if (admitted === undefined) {
      admitted = new WeakSet()
      gatewayFixtureInvocations.set(ctx, admitted)
      const active = admitted
      ctx.provide('typertGateway', {
        isActiveBrowserInvocation: (candidate: RemoteInvocation) => active.has(candidate) && browserFixtureInvocations.get(ctx) === candidate && candidate.peer.principal.kind === 'owner',
      } as Context['typertGateway'])
    }
    admitted.add(invocation)
    browserFixtureInvocations.set(ctx, invocation)
  }
  return invocation
}

describe('GoalService Web prompt admission', () => {
  it('does not issue a ticket for a same-shaped invocation outside Gateway', async () => {
    const { ctx, agent } = await harness()
    const invocation = webInvocation(ctx, agent.id, 'forged-gateway', { kind: 'owner' }, false)
    const forged = ctx.extend({ invocation })
    expect(forged.get('goals')?.openWebPromptAdmission(agent.id, 'forged-gateway')).toBeUndefined()
  })

  it('does not issue a Web ticket for an active non-browser owner Peer', async () => {
    const { ctx, agent } = await harness()
    const api = webInvocation(ctx, agent.id, 'api-owner', { kind: 'owner' })
    webInvocation(ctx, agent.id, 'browser-owner', { kind: 'owner' })
    expect(ctx.extend({ invocation: api }).get('goals')?.openWebPromptAdmission(agent.id, 'api-owner')).toBeUndefined()
  })

  it('issues a one-shot admission only for the owner session/prompt invocation', async () => {
    const { ctx, agent } = await harness()
    expect(typeof ctx.goals.openWebPromptAdmission).toBe('function')
    expect(ctx.goals.openWebPromptAdmission(agent.id, 'request-1')).toBeUndefined()
    const guest = ctx.extend({ invocation: webInvocation(ctx, agent.id, 'request-1', { kind: 'goal-test-guest' }) })
    expect(guest.get('goals')?.openWebPromptAdmission(agent.id, 'request-1')).toBeUndefined()
    const owner = ctx.extend({ invocation: webInvocation(ctx, agent.id, 'request-1', { kind: 'owner' }) })
    expect(owner.get('goals')?.openWebPromptAdmission(agent.id, 'other-request')).toBeUndefined()
    expect(owner.get('goals')?.openWebPromptAdmission(agent.id, 'request-1')).toBeDefined()
  })

  it('requires a committed, admitted, unchanged message in its exact live turn', async () => {
    const { ctx, agent, session } = await harness()
    expect(typeof ctx.goals.openWebPromptAdmission).toBe('function')
    Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
    const goal = ctx.goals.create(agent, { objective: 'continue the goal' })
    const owner = ctx.extend({ invocation: webInvocation(ctx, agent.id, 'request-2', { kind: 'owner' }) })
    const admission = owner.get('goals')?.openWebPromptAdmission(agent.id, 'request-2')
    if (admission === undefined) throw new Error('expected owner admission')
    const message = createUserMessage({ content: [{ type: 'text', text: 'continue the goal' }], source: { kind: 'user', rpcId: 'request-2' } })
    const ticket = admission.stage(agent, message)
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    const turn = session.append('turn/start', { turn: 1 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })
    session.append('user/message', message, { surfaceOp: 'append' })
    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, goal)).toBe(false)
    ticket.commit()
    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, goal)).toBe(true)
    const edited = freezeMessage<UserMessage>({ ...message, content: [{ type: 'text', text: 'edited request' }] })
    agentEvents(ctx, agent).emit('agent/inbox/discarded', { message })
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message: edited })
    ticket.commit()
    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, goal)).toBe(false)
  })

  it('does not revive a ticket revoked before enqueue completed', async () => {
    const { ctx, agent, session } = await harness()
    expect(typeof ctx.goals.openWebPromptAdmission).toBe('function')
    Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
    const goal = ctx.goals.create(agent, { objective: 'continue the goal' })
    const owner = ctx.extend({ invocation: webInvocation(ctx, agent.id, 'request-3', { kind: 'owner' }) })
    const admission = owner.get('goals')?.openWebPromptAdmission(agent.id, 'request-3')
    if (admission === undefined) throw new Error('expected owner admission')
    const message = createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user', rpcId: 'request-3' } })
    const ticket = admission.stage(agent, message)
    const turn = session.append('turn/start', { turn: 1 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })
    session.append('user/message', message, { surfaceOp: 'append' })
    ticket.revoke()
    ticket.commit()
    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, goal)).toBe(false)
  })

  it('does not apply an admitted prompt to a later goal revision', async () => {
    const { ctx, agent, session } = await harness()
    Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
    const goal = ctx.goals.create(agent, { objective: 'original goal' })
    const owner = ctx.extend({ invocation: webInvocation(ctx, agent.id, 'request-4', { kind: 'owner' }) })
    const admission = owner.get('goals')?.openWebPromptAdmission(agent.id, 'request-4')
    if (admission === undefined) throw new Error('expected owner admission')
    const message = createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user', rpcId: 'request-4' } })
    const ticket = admission.stage(agent, message)
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    const turn = session.append('turn/start', { turn: 1 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })
    session.append('user/message', message, { surfaceOp: 'append' })
    ticket.commit()
    const edited = ctx.goals.edit(agent, goal, { objective: 'changed goal' })

    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, edited)).toBe(false)
  })

  it('does not authorize a message mutated in place after staging', async () => {
    const { ctx, agent, session } = await harness()
    Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
    const goal = ctx.goals.create(agent, { objective: 'original goal' })
    const owner = ctx.extend({ invocation: webInvocation(ctx, agent.id, 'request-5', { kind: 'owner' }) })
    const admission = owner.get('goals')?.openWebPromptAdmission(agent.id, 'request-5')
    if (admission === undefined) throw new Error('expected owner admission')
    const message = structuredClone(createUserMessage({
      content: [{ type: 'text', text: 'original request' }], source: { kind: 'user', rpcId: 'request-5' },
    }))
    const ticket = admission.stage(agent, message)
    const block = message.content[0]
    if (block?.type !== 'text') throw new Error('expected text input')
    Object.assign(block, { text: 'changed request' })
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    const turn = session.append('turn/start', { turn: 1 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })
    session.append('user/message', message, { surfaceOp: 'append' })
    ticket.commit()

    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, goal)).toBe(false)
  })

  it('revokes current Web authority when a newer input is queued but not claimed', async () => {
    const { ctx, agent, session } = await harness()
    Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
    const invocation = webInvocation(ctx, agent.id, 'pending-race', { kind: 'owner' })
    const admission = ctx.extend({ invocation }).get('goals')?.openWebPromptAdmission(agent.id, 'pending-race')
    if (admission === undefined) throw new Error('expected Web admission')
    const message = createUserMessage({ content: [{ type: 'text', text: 'create my goal' }], source: { kind: 'user', rpcId: 'pending-race' } })
    const ticket = admission.stage(agent, message)
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    ticket.commit()
    const turn = session.append('turn/start', { turn: 1 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })
    session.append('user/message', message, { surfaceOp: 'append' })
    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, null)).toBe(true)
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message: createUserMessage({
      content: [{ type: 'text', text: 'a newer request' }], source: { kind: 'user' },
    }) })
    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, null)).toBe(false)
  })

  it.each(['none', 'host-edit', 'new-input'] as const)('advances a verified same-request edit unless interrupted by %s', async (interrupt) => {
    const { ctx, agent, session } = await harness()
    Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
    const goal = ctx.goals.create(agent, { objective: 'original goal' })
    const invocation = webInvocation(ctx, agent.id, 'same-request', { kind: 'owner' })
    const admission = ctx.extend({ invocation }).get('goals')?.openWebPromptAdmission(agent.id, 'same-request')
    if (admission === undefined) throw new Error('expected Web admission')
    const message = createUserMessage({ content: [{ type: 'text', text: 'edit then continue' }], source: { kind: 'user', rpcId: 'same-request' } })
    const ticket = admission.stage(agent, message)
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    ticket.commit()
    const turn = session.append('turn/start', { turn: 1 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })
    session.append('user/message', message, { surfaceOp: 'append' })
    const executeMutation = () => ctx.goals.withWebPromptMutation(agent, turn.seq, goal, () => {
      const changed = ctx.goals.edit(agent, goal, { objective: 'requested edit' })
      if (interrupt === 'host-edit') ctx.goals.edit(agent, changed, { objective: 'unrelated host edit' })
      if (interrupt === 'new-input') agentEvents(ctx, agent).emit('agent/inbox/inserted', {
        message: createUserMessage({ content: [{ type: 'text', text: 'new request' }], source: { kind: 'user' } }),
      })
      return changed
    })
    if (interrupt === 'host-edit') {
      expect(executeMutation).toThrow('Goal changed during the requested mutation')
      expect(ctx.goals.get(agent)).toMatchObject({ objective: 'unrelated host edit' })
      expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, ctx.goals.get(agent)!)).toBe(false)
      return
    }
    const edited = executeMutation()
    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, edited)).toBe(interrupt === 'none')
    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, goal)).toBe(false)
  })

  it('admits a Web prompt while no Goal exists and invalidates it after create and clear', async () => {
    const { ctx, agent, session } = await harness()
    Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
    const owner = ctx.extend({ invocation: webInvocation(ctx, agent.id, 'request-no-goal', { kind: 'owner' }) })
    const admission = owner.get('goals')?.openWebPromptAdmission(agent.id, 'request-no-goal')
    if (admission === undefined) throw new Error('expected owner admission')
    const message = createUserMessage({ content: [{ type: 'text', text: 'start a goal' }], source: { kind: 'user', rpcId: 'request-no-goal' } })
    const ticket = admission.stage(agent, message)
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    ticket.commit()
    const turn = session.append('turn/start', { turn: 1 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })
    session.append('user/message', message, { surfaceOp: 'append' })

    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, null)).toBe(true)
    const created = ctx.goals.create(agent, { objective: 'new goal' })
    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, created)).toBe(false)
    ctx.goals.clear(agent, created)
    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, null)).toBe(false)
  })

  it('admits a Web prompt against the completed Goal that may be replaced', async () => {
    const { ctx, agent, session } = await harness()
    Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
    const created = ctx.goals.create(agent, { objective: 'completed goal' })
    const completed = ctx.goals.complete(agent, created)
    const owner = ctx.extend({ invocation: webInvocation(ctx, agent.id, 'request-complete', { kind: 'owner' }) })
    const admission = owner.get('goals')?.openWebPromptAdmission(agent.id, 'request-complete')
    if (admission === undefined) throw new Error('expected owner admission')
    const message = createUserMessage({ content: [{ type: 'text', text: 'start another goal' }], source: { kind: 'user', rpcId: 'request-complete' } })
    const ticket = admission.stage(agent, message)
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    ticket.commit()
    const turn = session.append('turn/start', { turn: 1 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })
    session.append('user/message', message, { surfaceOp: 'append' })

    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, completed)).toBe(true)
    const replacement = ctx.goals.create(agent, { objective: 'replacement goal' })
    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, replacement)).toBe(false)
  })

  it.each(['before', 'after'] as const)(
    'uses input insertion order when a competing claim arrived %s the Web prompt', async (position) => {
      const { ctx, agent, session } = await harness()
      Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
      const owner = ctx.extend({ invocation: webInvocation(ctx, agent.id, `request-order-${position}`, { kind: 'owner' }) })
      const admission = owner.get('goals')?.openWebPromptAdmission(agent.id, `request-order-${position}`)
      if (admission === undefined) throw new Error('expected owner admission')
      const web = createUserMessage({ content: [{ type: 'text', text: 'user request' }], source: { kind: 'user', rpcId: `request-order-${position}` } })
      const other = createUserMessage({ content: [{ type: 'text', text: 'plugin input' }], source: { kind: 'test' } })
      const ticket = admission.stage(agent, web)
      if (position === 'before') agentEvents(ctx, agent).emit('agent/inbox/inserted', { message: other })
      agentEvents(ctx, agent).emit('agent/inbox/inserted', { message: web })
      ticket.commit()
      if (position === 'after') agentEvents(ctx, agent).emit('agent/inbox/inserted', { message: other })
      const turn = session.append('turn/start', { turn: 1 })
      // A next-step message is claimed before next-turn regardless of insertion order.
      agentEvents(ctx, agent).emit('agent/inbox/claimed', { message: other, turn: 1 })
      agentEvents(ctx, agent).emit('agent/inbox/claimed', { message: web, turn: 1 })
      session.append('user/message', other, { surfaceOp: 'append' })
      session.append('user/message', web, { surfaceOp: 'append' })

      expect(ctx.goals.hasWebPromptAdmission(agent, web.id, turn.seq, null)).toBe(position === 'before')
    },
  )

  it('retains an unchanged Web message through repeated rejected-step restores', async () => {
    const { ctx, agent, session } = await harness()
    Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
    const goal = ctx.goals.create(agent, { objective: 'continue the goal' })
    const owner = ctx.extend({ invocation: webInvocation(ctx, agent.id, 'request-6', { kind: 'owner' }) })
    const admission = owner.get('goals')?.openWebPromptAdmission(agent.id, 'request-6')
    if (admission === undefined) throw new Error('expected owner admission')
    const message = createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user', rpcId: 'request-6' } })
    const ticket = admission.stage(agent, message)
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    ticket.commit()
    let previousTurn: SessionSeq | undefined
    for (const turn of [1, 2]) {
      const start = session.append('turn/start', { turn })
      agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn })
      if (previousTurn !== undefined) {
        expect(ctx.goals.hasWebPromptAdmission(agent, message.id, previousTurn, goal)).toBe(false)
      }
      ctx.goals.withWebPromptRestore(agent, message, () => {
        agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
      })
      session.append('turn/end', { turn, reason: { kind: 'blocked' } })
      previousTurn = start.seq
    }
    const turn = session.append('turn/start', { turn: 3 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 3 })
    session.append('user/message', message, { surfaceOp: 'append' })

    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, goal)).toBe(true)
  })

  it('does not retain a Web proof when an already-admitted message is reinserted', async () => {
    const { ctx, agent, session } = await harness()
    Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
    const goal = ctx.goals.create(agent, { objective: 'continue the goal' })
    const owner = ctx.extend({ invocation: webInvocation(ctx, agent.id, 'request-7', { kind: 'owner' }) })
    const admission = owner.get('goals')?.openWebPromptAdmission(agent.id, 'request-7')
    if (admission === undefined) throw new Error('expected owner admission')
    const message = createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user', rpcId: 'request-7' } })
    const ticket = admission.stage(agent, message)
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    ticket.commit()
    const turn = session.append('turn/start', { turn: 1 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })
    session.append('user/message', message, { surfaceOp: 'append' })
    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, goal)).toBe(true)

    ctx.goals.withWebPromptRestore(agent, message, () => {
      agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    })

    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, goal)).toBe(false)
  })

  it.each(['edit', 'withdraw'] as const)('revokes an internally restored message on a later queue %s', async (action) => {
    const { ctx, agent, session } = await harness()
    Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
    const goal = ctx.goals.create(agent, { objective: 'continue the goal' })
    const requestId = `request-restored-${action}`
    const owner = ctx.extend({ invocation: webInvocation(ctx, agent.id, requestId, { kind: 'owner' }) })
    const admission = owner.get('goals')?.openWebPromptAdmission(agent.id, requestId)
    if (admission === undefined) throw new Error('expected owner admission')
    const message = createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user', rpcId: requestId } })
    const ticket = admission.stage(agent, message)
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    ticket.commit()
    session.append('turn/start', { turn: 1 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })
    ctx.goals.withWebPromptRestore(agent, message, () => {
      agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    })
    agentEvents(ctx, agent).emit('agent/inbox/discarded', { message })
    session.append('turn/end', { turn: 1, reason: { kind: 'blocked' } })
    const replacement = action === 'edit'
      ? freezeMessage<UserMessage>({ ...message, content: [{ type: 'text', text: 'edited request' }] })
      : message
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message: replacement })
    const turn = session.append('turn/start', { turn: 2 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message: replacement, turn: 2 })
    session.append('user/message', replacement, { surfaceOp: 'append' })

    expect(ctx.goals.hasWebPromptAdmission(agent, replacement.id, turn.seq, goal)).toBe(false)
  })

  it('rejects an unmarked reinsertion even when a claimed message is unchanged', async () => {
    const { ctx, agent, session } = await harness()
    Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
    const goal = ctx.goals.create(agent, { objective: 'continue the goal' })
    const owner = ctx.extend({ invocation: webInvocation(ctx, agent.id, 'request-unmarked', { kind: 'owner' }) })
    const admission = owner.get('goals')?.openWebPromptAdmission(agent.id, 'request-unmarked')
    if (admission === undefined) throw new Error('expected owner admission')
    const message = createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user', rpcId: 'request-unmarked' } })
    const ticket = admission.stage(agent, message)
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    ticket.commit()
    session.append('turn/start', { turn: 1 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    session.append('turn/end', { turn: 1, reason: { kind: 'blocked' } })
    const turn = session.append('turn/start', { turn: 2 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 2 })
    session.append('user/message', message, { surfaceOp: 'append' })

    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, goal)).toBe(false)
  })

  it('revokes a restore ticket if the reinsertion callback throws', async () => {
    const { ctx, agent, session } = await harness()
    Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
    const goal = ctx.goals.create(agent, { objective: 'continue the goal' })
    const owner = ctx.extend({ invocation: webInvocation(ctx, agent.id, 'request-restore-error', { kind: 'owner' }) })
    const admission = owner.get('goals')?.openWebPromptAdmission(agent.id, 'request-restore-error')
    if (admission === undefined) throw new Error('expected owner admission')
    const message = createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user', rpcId: 'request-restore-error' } })
    const ticket = admission.stage(agent, message)
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    ticket.commit()
    session.append('turn/start', { turn: 1 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })
    expect(() =>{  ctx.goals.withWebPromptRestore(agent, message, () => {
      agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
      throw new Error('restore failed')
    }) }).toThrow('restore failed')
    session.append('turn/end', { turn: 1, reason: { kind: 'blocked' } })
    const turn = session.append('turn/start', { turn: 2 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 2 })
    session.append('user/message', message, { surfaceOp: 'append' })

    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, goal)).toBe(false)
  })
})

describe('GoalService owned-work feedback', () => {
  it.each(['subagent-settled', 'agent-message', 'tool-jobs'] as const)(
    'binds one %s message to its actual owner and preserves only an internal restore', async (kind) => {
      const { ctx, agent, session } = await harness()
      Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
      const childId = SessionId('feedback-child')
      const source = kind === 'tool-jobs'
        ? { kind, form: 'notice', summary: 'job settled' }
        : { kind, senderSessionId: childId, form: kind === 'agent-message' ? 'relay' : 'notice', summary: 'child progress' }
      const message = createUserMessage({ content: [{ type: 'text', text: 'owned work result' }], source: source as never })
      let delivering = true
      const producer = {
        isDeliveringWorkFeedback: (owner: Agent, candidate: UserMessage) => delivering && owner === agent && candidate === message,
      }
      if (kind === 'tool-jobs') ctx.provide('jobs', producer as Context['jobs'])
      else ctx.provide('subagents', producer as Context['subagents'])
      agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
      delivering = false

      expect(ctx.goals.isWorkFeedback(agent, message)).toBe(true)
      session.append('turn/start', { turn: 1 })
      agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })
      ctx.goals.withWorkFeedbackRestore(agent, message, () => {
        agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
      })
      session.append('turn/end', { turn: 1, reason: { kind: 'blocked' } })
      expect(ctx.goals.isWorkFeedback(agent, message)).toBe(true)
      const turn = session.append('turn/start', { turn: 2 })
      agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 2 })
      session.append('user/message', message, { surfaceOp: 'append' })
      expect(ctx.goals.isWorkFeedback(agent, message)).toBe(false)
      expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, null)).toBe(false)
    },
  )

  it('does not authenticate an unknown producer or an ordinary replay', async () => {
    const { ctx, agent, session } = await harness()
    Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
    const message = createUserMessage({
      content: [{ type: 'text', text: 'job result' }], source: { kind: 'tool-jobs', form: 'notice', summary: 'settled' } as never,
    })
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    expect(ctx.goals.isWorkFeedback(agent, message)).toBe(false)
    let delivering = true
    ctx.provide('jobs', { isDeliveringWorkFeedback: (owner: Agent, candidate: UserMessage) => delivering && owner === agent && candidate === message } as Context['jobs'])
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    delivering = false
    expect(ctx.goals.isWorkFeedback(agent, message)).toBe(true)
    session.append('turn/start', { turn: 1 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    expect(ctx.goals.isWorkFeedback(agent, message)).toBe(false)
  })
})

/** Append one admitted goal round as a balanced user-message turn. */
function appendRound(session: Session, ref: GoalRef, round: number): void {
  const source = { kind: 'goal', goalId: ref.id, revision: ref.revision, round } as const
  const turn = nextTurn(session)
  session.append('turn/start', { turn })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `round ${round}` }], source,
  }), { surfaceOp: 'append' })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

describe('GoalService creation and replay', () => {
  it('does not activate without the required projection registry', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(GoalService)
    expect(ctx.get('goals')).toBeUndefined()
  })

  it('applies the configured default and writes one durable goal change', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)
    const { ctx, agent, session } = await harness({ defaultMaxGoalRounds: 17 })
    const seen: string[] = []
    ctx.on('goal/changed', ({ change }) => { seen.push(change.operation) })

    const goal = ctx.goals.create(agent, { objective: '  finish the feature  ' })

    expect(goal).toMatchObject({
      objective: 'finish the feature',
      phase: 'active',
      revision: 1,
      maxGoalRounds: 17,
      roundsStarted: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      activation: 'armed',
    })
    expect(goal.id).toMatch(/^goal-/)
    expect(seen).toEqual(['create'])
    expect(session.snapshotEvents().map(event => event.type)).toEqual(['goal/change'])
    const context = session.snapshotEvents()[0]
    expect(context?.type).toBe('goal/change')
    if (context?.type !== 'goal/change') throw new Error('expected durable goal change')
    const change = decodeGoalChange(context.data)
    if (change === undefined) throw new Error('expected decoded goal change')
    expect(change).toMatchObject({ operation: 'create', goal: { id: goal.id } })
    expect(agent.inbox.nextStep).toEqual([])
    expect(session.deriveMessages()).toEqual([])
    expect(foldGoal(session.snapshotEvents())).toMatchObject({ goal: { id: goal.id }, roundsStarted: 0 })
    vi.useRealTimers()
  })

  it('uses 256 rounds by default and validates create input inside create', async () => {
    const { ctx, agent } = await harness()
    expect(() => ctx.goals.create(agent, { objective: '   ' })).toThrow(expect.objectContaining({
      code: 'GOAL_INVALID_OBJECTIVE',
    }))
    expect(() => ctx.goals.create(agent, { objective: 'x', maxGoalRounds: 0 })).toThrow(expect.objectContaining({
      code: 'GOAL_INVALID_MAX_ROUNDS',
    }))
    expect(() => ctx.goals.create(agent, { objective: 'x', maxGoalRounds: 1.5 })).toThrow(GoalError)
    expect(() => ctx.goals.create(agent, { objective: 'x', maxGoalRounds: 1.5 })).toThrow(HarnessError)
    expect(() => ctx.goals.create(agent, {
      objective: 'x', maxGoalRounds: Number.MAX_SAFE_INTEGER + 1,
    })).toThrow(GoalError)
    expect(ctx.goals.create(agent, { objective: 'x' }).maxGoalRounds).toBe(256)
  })

  it('also resolves the default when constructed directly without Cordis config normalization', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SessionProjectionRegistry)
    const stub = stubAgent('goal-direct-construction')
    await ctx.agents.register(stub.agent)
    const goals = new GoalService(ctx)
    await new Promise(resolve => setImmediate(resolve))
    expect(goals.create(stub.agent, { objective: 'direct' })).toMatchObject({
      objective: 'direct', maxGoalRounds: 256,
    })
  })

  it('declares no resource readers on goals/get, leaving its Session resource to the Agent lookup', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SessionProjectionRegistry)
    const goals = new GoalService(ctx)
    const marker = remoteMethods(goals).find(method => method.method === 'get')
    expect(marker).toMatchObject({ method: 'get' })
    expect(marker?.resources).toBeUndefined()
  })

  it('rejects invalid direct configuration', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SessionProjectionRegistry)
    await expect(ctx.plugin(GoalService, { defaultMaxGoalRounds: -1 })).rejects.toThrow(expect.objectContaining({
      code: 'GOAL_INVALID_MAX_ROUNDS',
    }))
  })

  it('restores a seeded goal and rounds with activation disarmed', async () => {
    const first = await harness()
    const created = first.ctx.goals.create(first.agent, { objective: 'seed me', maxGoalRounds: 9 })
    appendRound(first.session, created, 1)
    appendRound(first.session, created, 2)

    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(GoalService)
    const resumed = stubAgent('seeded-goal', first.session.snapshotEvents())
    await ctx.agents.register(resumed.agent)
    expect(ctx.goals.get(resumed.agent)).toMatchObject({
      id: created.id,
      roundsStarted: 2,
      activation: 'disarmed',
    })
  })

  it('inherits the completed-turn goal prefix through SessionStore.fork with child activation disarmed', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(GoalService)
    const parent = stubAgentForSession(ctx.sessions.create(SessionId('goal-fork-parent')), ctx)
    await ctx.agents.register(parent.agent)
    const goal = ctx.goals.create(parent.agent, { objective: 'inherit through fork', maxGoalRounds: 5 })
    appendRound(parent.session, goal, 1)

    const child = stubAgentForSession(ctx.sessions.fork(parent.session), ctx)
    await ctx.agents.register(child.agent)
    expect(ctx.goals.get(child.agent)).toMatchObject({
      id: goal.id,
      objective: goal.objective,
      roundsStarted: 1,
      activation: 'disarmed',
    })
    expect(child.session.header.parentSession).toBe(parent.session.id)
    expect(child.session.header.isSeeded).toBe(true)
    expect(child.session.inheritedEventCount).toBe(parent.session.seq)
  })

  it('disarms live activation on every session-start edge', async () => {
    const { ctx, agent, session } = await harness()
    const activations: Array<{ activation: string | undefined; id: string | undefined; revision: number | undefined }> = []
    ctx.on('goal/activation-changed', ({ goal }) => {
      activations.push({ activation: goal?.activation, id: goal?.id, revision: goal?.revision })
    })
    let goal = ctx.goals.create(agent, { objective: 'stay stopped after resume' })
    expect(goal.activation).toBe('armed')
    await agentEvents(ctx, agent).serial('agent/created', { source: 'resume' })
    expect(ctx.goals.get(agent)?.activation).toBe('disarmed')
    goal = ctx.goals.resume(agent, goal)
    expect(goal).toMatchObject({ phase: 'active', activation: 'armed', revision: 2 })
    expect(activations.map(entry => entry.activation)).toEqual(['armed', 'disarmed', 'armed'])
    expect(activations.map(entry => entry.id)).toEqual([goal.id, goal.id, goal.id])
    expect(activations.map(entry => entry.revision)).toEqual([1, 1, 2])
    expect(() => foldGoal(session.snapshotEvents())).not.toThrow()
  })

  it('lets a lifecycle owner disarm without writing a durable revision', async () => {
    const { ctx, agent, session } = await harness()
    const goal = ctx.goals.create(agent, { objective: 'survive driver reload' })
    const before = session.snapshotEvents().length
    expect(ctx.goals.disarm(agent)).toMatchObject({
      id: goal.id,
      revision: goal.revision,
      phase: 'active',
      activation: 'disarmed',
    })
    expect(session.snapshotEvents()).toHaveLength(before)
    expect(ctx.goals.resume(agent, goal)).toMatchObject({ revision: 2, activation: 'armed' })
  })

  it('removes the service and projection with the providing fiber', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SessionProjectionRegistry)
    const fiber = await ctx.plugin(GoalService)
    const first = ctx.goals
    const stub = stubAgent('goal-hmr')
    await ctx.agents.register(stub.agent)
    const goal = ctx.goals.create(stub.agent, { objective: 'survive service reload' })

    await fiber.dispose()
    expect(ctx.get('goals')).toBeUndefined()
    expect(ctx.sessionProjections.stateOf(stub.session, 'goal')).toBeUndefined()
    expect(() => first.get(stub.agent)).toThrow('goal projection is not registered')

    await ctx.plugin(GoalService)
    expect(ctx.goals).not.toBe(first)
    expect(ctx.goals.get(stub.agent)).toMatchObject({ id: goal.id, activation: 'disarmed' })
  })

  it('requires the exact live registry instance for reads and mutations', async () => {
    const { ctx, agent } = await harness()
    // A same-id agent backed by a different session object — the live-instance
    // check must reject it even though the ids match.
    const impostor = { ...agent, session: Session.create(agent.id) } as Agent
    expect(() => ctx.goals.get(impostor)).toThrow(expect.objectContaining({ code: 'GOAL_AGENT_NOT_LIVE' }))
    expect(() => ctx.goals.create(impostor, { objective: 'no' })).toThrow(expect.objectContaining({
      code: 'GOAL_AGENT_NOT_LIVE',
    }))
  })

})

describe('GoalService mutations', () => {
  it('adapts Remote creation and reuses business methods for later mutations', async () => {
    const { ctx, agent } = await harness()
    const created = ctx.goals.remoteExportCreate(agent, { objective: 'remote lifecycle' })
    const edited = ctx.goals.edit(agent, created.ref, { objective: 'edited remotely' })
    const paused = ctx.goals.pause(agent, edited)
    const resumed = ctx.goals.resume(agent, paused)
    const completed = ctx.goals.complete(agent, resumed)
    const cleared = ctx.goals.clear(agent, completed)

    expect(edited).toMatchObject({ objective: 'edited remotely', revision: 2 })
    expect(paused).toMatchObject({ phase: 'paused', revision: 3 })
    expect(resumed).toMatchObject({ phase: 'active', revision: 4 })
    expect(completed).toMatchObject({ phase: 'complete', revision: 5 })
    expect(cleared).toEqual({ id: created.ref.id, revision: 6 })
  })

  it('edits with compare-and-set revisions and rejects empty edits', async () => {
    const { ctx, agent } = await harness()
    const created = ctx.goals.create(agent, { objective: 'old', maxGoalRounds: 4 })
    expect(() => ctx.goals.edit(agent, created, {})).toThrow(expect.objectContaining({ code: 'GOAL_INVALID_EDIT' }))
    const objective = ctx.goals.edit(agent, created, { objective: ' new ' })
    expect(objective).toMatchObject({ objective: 'new', maxGoalRounds: 4, revision: 2, activation: 'armed' })
    expect(() => ctx.goals.edit(agent, created, { maxGoalRounds: 8 })).toThrow(expect.objectContaining({
      code: 'GOAL_STALE_REVISION',
    }))
    const cap = ctx.goals.edit(agent, objective, { maxGoalRounds: 8 })
    expect(cap).toMatchObject({ objective: 'new', maxGoalRounds: 8, revision: 3 })
    expect(() => ctx.goals.edit(agent, cap, { objective: ' ' })).toThrow(expect.objectContaining({
      code: 'GOAL_INVALID_OBJECTIVE',
    }))
  })

  it('supports pause, resume, block, and completion transitions', async () => {
    const { ctx, agent } = await harness()
    let goal = ctx.goals.create(agent, { objective: 'lifecycle' })
    goal = ctx.goals.pause(agent, goal)
    expect(goal).toMatchObject({ phase: 'paused', activation: 'disarmed', revision: 2 })
    goal = ctx.goals.resume(agent, goal)
    expect(goal).toMatchObject({ phase: 'active', activation: 'armed', revision: 3 })
    goal = ctx.goals.block(agent, goal, { code: 'needs-input', message: 'A choice is required.' })
    expect(goal).toMatchObject({
      phase: 'blocked',
      blockedReason: { code: 'needs-input', message: 'A choice is required.' },
      activation: 'disarmed',
    })
    goal = ctx.goals.resume(agent, goal)
    goal = ctx.goals.pause(agent, goal)
    goal = ctx.goals.complete(agent, goal)
    expect(goal).toMatchObject({ phase: 'complete', activation: 'disarmed' })
    expect(() => ctx.goals.resume(agent, goal)).toThrow(expect.objectContaining({ code: 'GOAL_INVALID_TRANSITION' }))
  })

  it('allows completion from every stopped phase and replacement only after completion', async () => {
    const phases = ['paused', 'blocked'] as const
    for (const phase of phases) {
      const { ctx, agent } = await harness()
      let goal = ctx.goals.create(agent, { objective: phase })
      goal = phase === 'paused'
        ? ctx.goals.pause(agent, goal)
        : ctx.goals.block(agent, goal, { code: 'test-blocker', message: 'Blocked for the test.' })
      const complete = ctx.goals.complete(agent, goal)
      const replacement = ctx.goals.create(agent, { objective: `after ${phase}` })
      expect(complete.phase).toBe('complete')
      expect(replacement.id).not.toBe(complete.id)
      expect(replacement.revision).toBe(1)
    }
  })

  it('rejects replacement and invalid phase transitions while a resumable goal exists', async () => {
    const { ctx, agent } = await harness()
    const goal = ctx.goals.create(agent, { objective: 'still active' })
    expect(() => ctx.goals.create(agent, { objective: 'replacement' })).toThrow(expect.objectContaining({
      code: 'GOAL_ALREADY_EXISTS',
    }))
    expect(() => ctx.goals.resume(agent, goal)).toThrow(expect.objectContaining({ code: 'GOAL_INVALID_TRANSITION' }))
    const paused = ctx.goals.pause(agent, goal)
    expect(() => ctx.goals.pause(agent, paused)).toThrow(expect.objectContaining({ code: 'GOAL_INVALID_TRANSITION' }))
    expect(() => ctx.goals.block(agent, paused, {
      code: 'test-blocker', message: 'Blocked for the test.',
    })).toThrow(expect.objectContaining({
      code: 'GOAL_INVALID_TRANSITION',
    }))
  })

  it('records canonical blocker reasons and enforces the round cap on resume', async () => {
    const { ctx, agent, session } = await harness()
    let goal = ctx.goals.create(agent, { objective: 'bounded', maxGoalRounds: 2 })
    for (const reason of [null, [], { code: 1, message: 'invalid code' }, { code: 'round-limit', message: 1 }]) {
      expect(() => ctx.goals.block(agent, goal, reason as never)).toThrow(expect.objectContaining({
        code: 'GOAL_INVALID_BLOCK_REASON',
      }))
    }
    expect(() => ctx.goals.block(agent, goal, {
      code: 'Not Canonical', message: 'invalid code',
    })).toThrow(expect.objectContaining({ code: 'GOAL_INVALID_BLOCK_REASON' }))
    expect(() => ctx.goals.block(agent, goal, {
      code: 'round-limit', message: '   ',
    })).toThrow(expect.objectContaining({ code: 'GOAL_INVALID_BLOCK_REASON' }))
    appendRound(session, goal, 1)
    expect(ctx.goals.get(agent)?.roundsStarted).toBe(1)
    appendRound(session, goal, 2)
    goal = ctx.goals.block(agent, goal, { code: 'round-limit', message: '  Goal round limit reached.  ' })
    expect(goal).toMatchObject({
      phase: 'blocked',
      blockedReason: { code: 'round-limit', message: 'Goal round limit reached.' },
      roundsStarted: 2,
      activation: 'disarmed',
    })
    expect(() => ctx.goals.resume(agent, goal)).toThrow(expect.objectContaining({ code: 'GOAL_INVALID_TRANSITION' }))
    goal = ctx.goals.edit(agent, goal, { maxGoalRounds: 3 })
    expect(goal.blockedReason).toEqual({ code: 'round-limit', message: 'Goal round limit reached.' })
    goal = ctx.goals.resume(agent, goal)
    expect(goal).toMatchObject({ phase: 'active', maxGoalRounds: 3, activation: 'armed' })
    expect(goal.blockedReason).toBeUndefined()
    appendRound(session, goal, 3)
    goal = ctx.goals.block(agent, goal, { code: 'round-limit', message: 'Goal round limit reached.' })
    expect(ctx.goals.complete(agent, goal).phase).toBe('complete')
  })

  it('clears through a revisioned tombstone and permits a fresh goal', async () => {
    const { ctx, agent, session } = await harness()
    const goal = ctx.goals.create(agent, { objective: 'temporary' })
    const tombstone = ctx.goals.clear(agent, goal)
    expect(tombstone).toEqual({ id: goal.id, revision: 2 })
    expect(ctx.goals.get(agent)).toBeUndefined()
    expect(foldGoal(session.snapshotEvents())).toEqual({ roundsStarted: 0, lastRef: tombstone })
    expect(() => ctx.goals.clear(agent, goal)).toThrow(expect.objectContaining({ code: 'GOAL_NOT_FOUND' }))
    const next = ctx.goals.create(agent, { objective: 'fresh' })
    expect(next.id).not.toBe(goal.id)
  })

  it('keeps per-goal mutation timestamps monotonic when the wall clock moves backward', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100)
    const { ctx, agent, session } = await harness()
    let goal = ctx.goals.create(agent, { objective: 'monotonic time' })
    vi.setSystemTime(90)
    goal = ctx.goals.pause(agent, goal)
    expect(goal.updatedAt).toBe(100)
    vi.setSystemTime(80)
    ctx.goals.clear(agent, goal)
    const clear = session.snapshotEvents()
      .filter(event => event.type === 'goal/change')
      .map(event => event.type === 'goal/change' ? decodeGoalChange(event.data) : undefined)
      .at(-1)
    expect(clear).toMatchObject({ operation: 'clear', clearedAt: 100 })
    expect(() => foldGoal(session.snapshotEvents())).not.toThrow()
    vi.useRealTimers()
  })

  it('contains goal notification failures and preserves later listeners', async () => {
    const { ctx, agent } = await harness()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const seen: string[] = []
    ctx.on('goal/changed', () => { throw new Error('broken observer') })
    ctx.on('goal/changed', ({ change }) => { seen.push(change.operation) })
    expect(ctx.goals.create(agent, { objective: 'notify' }).phase).toBe('active')
    expect(seen).toEqual(['create'])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('broken observer'))
  })

  it('commits consecutive revisions through durable goal events', async () => {
    const { ctx, agent, session } = await harness()
    let goal = ctx.goals.create(agent, { objective: 'deferred', maxGoalRounds: 5 })
    goal = ctx.goals.edit(agent, goal, { objective: 'deferred edit' })
    goal = ctx.goals.pause(agent, goal)
    expect(goal).toMatchObject({ revision: 3, phase: 'paused', activation: 'disarmed' })
    expect(session.snapshotEvents().map(event => event.type)).toEqual([
      'goal/change', 'goal/change', 'goal/change',
    ])
    expect(ctx.goals.get(agent)).toMatchObject({ revision: 3, phase: 'paused' })
    expect(foldGoal(session.snapshotEvents())).toMatchObject({ goal: { revision: 3, phase: 'paused' } })
  })

  it('publishes a mutation consistently to a reentrant session observer', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(GoalService)
    const stub = stubAgentForSession(ctx.sessions.create(SessionId('goal-reentrant-observer')), ctx)
    await ctx.agents.register(stub.agent)
    let observed: ReturnType<GoalService['get']>
    ctx.on('session/event', (session, event) => {
      if (session === stub.session && event.type === 'goal/change') observed = ctx.goals.get(stub.agent)
    })

    const created = ctx.goals.create(stub.agent, { objective: 'publish once' })

    expect(observed).toEqual(created)
    expect(ctx.goals.get(stub.agent)).toEqual(created)
    expect(foldGoal(stub.session.snapshotEvents())).toMatchObject({ goal: { id: created.id, revision: 1 } })
  })

  it('does not delegate goal persistence to agent injection', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(GoalService)
    const stub = stubAgent('goal-independent-injection')
    stub.agent.inject = () => { throw new Error('injection must not be called') }
    await ctx.agents.register(stub.agent)

    expect(ctx.goals.create(stub.agent, { objective: 'persist directly' })).toMatchObject({
      objective: 'persist directly',
      revision: 1,
    })
    expect(stub.agent.inbox.nextStep).toEqual([])
    expect(stub.session.snapshotEvents().map(event => event.type)).toEqual(['goal/change'])
  })

  it('observes an external goal change and disarms local activation', async () => {
    const { ctx, agent, session } = await harness()
    const created = ctx.goals.create(agent, { objective: 'before external edit', maxGoalRounds: 4 })
    expect(created.activation).toBe('armed')
    const change: GoalSnapshotChangeMeta = {
      kind: 'goal/change',
      version: 1,
      operation: 'edit',
      goal: {
        id: created.id,
        revision: created.revision + 1,
        objective: 'observe external append',
        phase: 'active',
        maxGoalRounds: 4,
      },
      roundsStarted: created.roundsStarted,
      createdAt: created.createdAt,
      updatedAt: created.updatedAt,
    }
    session.append('goal/change', change)

    expect(ctx.goals.get(agent)).toMatchObject({
      id: change.goal.id,
      objective: change.goal.objective,
      activation: 'disarmed',
    })
  })

})

describe('goal replay validation', () => {
  function snapshotChange(overrides: Partial<GoalSnapshotChangeMeta> = {}): GoalSnapshotChangeMeta {
    return {
      kind: 'goal/change',
      version: 1,
      operation: 'create',
      goal: {
        id: GoalId('goal-validation'),
        revision: 1,
        objective: 'validate',
        phase: 'active',
        maxGoalRounds: 2,
      },
      roundsStarted: 0,
      createdAt: 10,
      updatedAt: 10,
      ...overrides,
    }
  }

  function appendChange(session: Session, change: GoalChangeMeta): void {
    session.append('goal/change', change)
  }

  function oneChange(change: GoalChangeMeta) {
    const session = Session.create(SessionId(`validation-${Math.random()}`))
    appendChange(session, change)
    return session.snapshotEvents()
  }

  function mutation(
    current: GoalSnapshotChangeMeta,
    operation: Exclude<GoalSnapshotChangeMeta['operation'], 'create'>,
    phase: GoalSnapshotChangeMeta['goal']['phase'],
    overrides: Partial<GoalSnapshotChangeMeta> = {},
  ): GoalSnapshotChangeMeta {
    return {
      ...current,
      operation,
      goal: {
        id: current.goal.id,
        revision: current.goal.revision + 1,
        objective: current.goal.objective,
        phase,
        ...phase === 'blocked'
          ? { blockedReason: { code: 'test-blocker', message: 'Blocked for replay validation.' } }
          : {},
        maxGoalRounds: current.goal.maxGoalRounds,
      },
      updatedAt: current.updatedAt + 1,
      ...overrides,
    }
  }

  it('keeps durable goal state independent from inbox changes', () => {
    const change = snapshotChange()
    const session = Session.create(SessionId('inbox-independent-change'))
    appendChange(session, change)
    expect(foldGoal(session.snapshotEvents())).toMatchObject({ goal: { id: change.goal.id, revision: 1 } })
    const message = createUserMessage({
      content: [{ type: 'text', text: 'unrelated pending context' }],
      source: { kind: 'test' },
    })
    const inbox = stubAgentForSession(session).agent.inbox
    inbox.append('next-step', message)
    expect(inbox.remove(message.id)).toBe(true)
    expect(foldGoal(session.snapshotEvents())).toMatchObject({ goal: { id: change.goal.id, revision: 1 } })
  })

  function foldPair(first: GoalSnapshotChangeMeta, second: GoalChangeMeta): ReturnType<typeof foldGoal> {
    const session = Session.create(SessionId(`validation-pair-${Math.random()}`))
    appendChange(session, first)
    appendChange(session, second)
    return foldGoal(session.snapshotEvents())
  }

  it('ignores unrelated metadata and non-goal round sources', () => {
    expect(decodeGoalChange(undefined)).toBeUndefined()
    expect(decodeGoalChange({ kind: 'other' })).toBeUndefined()
    const session = Session.create(SessionId('unrelated'))
    appendInjection(session, createUserMessage({
      content: [{ type: 'text', text: 'other' }],
      source: { kind: 'test' },
    }))
    expect(foldGoal(session.snapshotEvents())).toEqual({ roundsStarted: 0 })
    const source = { kind: 'ordinary-user-message' } as const
    const turn = nextTurn(session)
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'ordinary' }], source,
    }), { surfaceOp: 'append' })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
    expect(foldGoal(session.snapshotEvents())).toEqual({ roundsStarted: 0 })
  })

  it('rejects rounds attributed to another goal', () => {
    const change = snapshotChange()
    const session = Session.create(SessionId('other-goal-round'), oneChange(change))
    appendRound(session, { id: GoalId('goal-other'), revision: 1 }, 1)
    expect(() => foldGoal(session.snapshotEvents())).toThrow('not the next admitted round')
  })

  it('rejects unsupported versions, operations, and extra top-level fields', () => {
    expect(() => decodeGoalChange({ ...snapshotChange(), version: 2 })).toThrow('unsupported goal change version')
    expect(() => decodeGoalChange({ ...snapshotChange(), operation: 'explode' })).toThrow('operation is invalid')
    expect(() => decodeGoalChange({ ...snapshotChange(), extra: true })).toThrow('snapshot change must have exactly')
    expect(() => decodeGoalChange({
      kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: 'x', revision: 2 }, clearedAt: 1, extra: true,
    })).toThrow('clear change must have exactly')
  })

  it('rejects invalid create and missing-current mutation sequences', () => {
    const base = snapshotChange()
    const invalidCreates: GoalSnapshotChangeMeta[] = [
      { ...base, goal: { ...base.goal, revision: 2 } },
      { ...base, goal: { ...base.goal, phase: 'paused' } },
      { ...base, roundsStarted: 1 },
    ]
    for (const change of invalidCreates) expect(() => foldGoal(oneChange(change))).toThrow('goal create requires')

    const edit = mutation(base, 'edit', 'active')
    expect(() => foldGoal(oneChange(edit))).toThrow('requires a current goal')
    const clear: GoalChangeMeta = {
      kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: base.goal.id, revision: 2 }, clearedAt: 12,
    }
    expect(() => foldGoal(oneChange(clear))).toThrow('clear requires a current goal')

    const secondCreate = snapshotChange({
      goal: { ...base.goal, id: GoalId('goal-second') },
      createdAt: 20,
      updatedAt: 20,
    })
    expect(() => foldPair(base, secondCreate)).toThrow('goal create requires')
  })

  it('rejects stale identity, counters, timestamps, and definition changes', () => {
    const base = snapshotChange()
    const invalid: GoalSnapshotChangeMeta[] = [
      mutation(base, 'edit', 'active', { goal: { ...base.goal, id: GoalId('goal-wrong'), revision: 2 } }),
      mutation(base, 'edit', 'active', { goal: { ...base.goal, revision: 3 } }),
      mutation(base, 'edit', 'active', { createdAt: 11 }),
      mutation(base, 'edit', 'active', { updatedAt: 9 }),
      mutation(base, 'edit', 'active', { roundsStarted: 1 }),
      mutation(base, 'pause', 'paused', {
        goal: { ...base.goal, revision: 2, phase: 'paused', objective: 'changed illegally' },
      }),
      mutation(base, 'pause', 'paused', {
        goal: { ...base.goal, revision: 2, phase: 'paused', maxGoalRounds: 3 },
      }),
    ]
    for (const change of invalid) expect(() => foldPair(base, change)).toThrow()
  })

  it('rejects invalid replayed lifecycle phase transitions', () => {
    const base = snapshotChange()
    const invalid: GoalSnapshotChangeMeta[] = [
      mutation(base, 'edit', 'paused'),
      mutation(base, 'pause', 'active'),
      mutation(base, 'resume', 'paused'),
      mutation(base, 'complete', 'active'),
      mutation(base, 'block', 'active'),
    ]
    for (const change of invalid) expect(() => foldPair(base, change)).toThrow()

    const paused = mutation(base, 'pause', 'paused')
    const exhausted = mutation(paused, 'resume', 'active', {
      roundsStarted: 2,
      goal: { ...paused.goal, revision: 3, phase: 'active', maxGoalRounds: 2 },
    })
    const session = Session.create(SessionId('exhausted-resume'))
    appendChange(session, base)
    appendRound(session, base.goal, 1)
    appendRound(session, base.goal, 2)
    appendChange(session, { ...paused, roundsStarted: 2 })
    appendChange(session, exhausted)
    expect(() => foldGoal(session.snapshotEvents())).toThrow('exhausted round budget')
  })

  it('rejects invalid clear continuity and goal id reuse', () => {
    const base = snapshotChange()
    const staleClear: GoalChangeMeta = {
      kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: base.goal.id, revision: 3 }, clearedAt: 11,
    }
    expect(() => foldPair(base, staleClear)).toThrow('advance the current goal')
    const earlyClear: GoalChangeMeta = {
      kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: base.goal.id, revision: 2 }, clearedAt: 9,
    }
    expect(() => foldPair(base, earlyClear)).toThrow('timestamp cannot precede')

    const complete = mutation(base, 'complete', 'complete')
    const sameCurrentId = snapshotChange({
      goal: { ...base.goal, revision: 1 },
      createdAt: 20,
      updatedAt: 20,
    })
    const completedSession = Session.create(SessionId('reuse-complete'))
    appendChange(completedSession, base)
    appendChange(completedSession, complete)
    appendChange(completedSession, sameCurrentId)
    expect(() => foldGoal(completedSession.snapshotEvents())).toThrow('fresh active revision-one')

    const second = snapshotChange({
      goal: { ...base.goal, id: GoalId('goal-second') },
      createdAt: 20,
      updatedAt: 20,
    })
    const secondComplete = mutation(second, 'complete', 'complete')
    const nonAdjacentReuse = Session.create(SessionId('reuse-non-adjacent'))
    appendChange(nonAdjacentReuse, base)
    appendChange(nonAdjacentReuse, complete)
    appendChange(nonAdjacentReuse, second)
    appendChange(nonAdjacentReuse, secondComplete)
    appendChange(nonAdjacentReuse, { ...sameCurrentId, createdAt: 30, updatedAt: 30 })
    expect(() => foldGoal(nonAdjacentReuse.snapshotEvents())).toThrow('fresh active revision-one')

    const clear: GoalChangeMeta = {
      kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: base.goal.id, revision: 2 }, clearedAt: 11,
    }
    const clearedSession = Session.create(SessionId('reuse-clear'))
    appendChange(clearedSession, base)
    appendChange(clearedSession, clear)
    appendChange(clearedSession, sameCurrentId)
    expect(() => foldGoal(clearedSession.snapshotEvents())).toThrow('fresh active revision-one')
  })

  it('rejects non-positive goal round sources', () => {
    const session = Session.create(SessionId('goal-source-without-meta'))
    const source = { kind: 'goal', goalId: GoalId('goal-missing-meta'), revision: 1, round: 0 } as const
    const turn = nextTurn(session)
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'missing' }], source,
    }), { surfaceOp: 'append' })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
    expect(() => foldGoal(session.snapshotEvents())).toThrow('goal message source is invalid')
  })

  it('rejects malformed snapshots, refs, counters, and timestamps', () => {
    const base = snapshotChange()
    const badSnapshots: unknown[] = [
      null,
      { ...base.goal, extra: true },
      { ...base.goal, id: '' },
      { ...base.goal, objective: ' ' },
      { ...base.goal, objective: ' padded ' },
      { ...base.goal, phase: 'unknown' },
      { ...base.goal, blockedReason: { code: 'unexpected', message: 'Only blocked goals have reasons.' } },
      { ...base.goal, phase: 'blocked' },
      { ...base.goal, phase: 'blocked', blockedReason: null },
      { ...base.goal, phase: 'blocked', blockedReason: { code: 'test-blocker', message: 'Valid.', extra: true } },
      { ...base.goal, phase: 'blocked', blockedReason: { code: 'NOT_CANONICAL', message: 'Bad code.' } },
      { ...base.goal, phase: 'blocked', blockedReason: { code: 'test-blocker', message: ' padded ' } },
      { ...base.goal, revision: 0 },
      { ...base.goal, maxGoalRounds: -1 },
    ]
    for (const goal of badSnapshots) expect(() => decodeGoalChange({ ...base, goal })).toThrow()
    expect(() => decodeGoalChange({ ...base, roundsStarted: -1 })).toThrow('roundsStarted')
    expect(() => decodeGoalChange({ ...base, createdAt: -1 })).toThrow('createdAt')
    expect(() => decodeGoalChange({ ...base, updatedAt: 9 })).toThrow('cannot precede')
    expect(() => decodeGoalChange({
      kind: 'goal/change', version: 1, operation: 'clear', cleared: null, clearedAt: 1,
    })).toThrow('tombstone')
    expect(() => decodeGoalChange({
      kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: '', revision: 1 }, clearedAt: 1,
    })).toThrow('non-empty')
    expect(() => decodeGoalChange({
      kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: 'x', revision: 0 }, clearedAt: 1,
    })).toThrow('positive safe integer')
  })

  it('folds a clear tombstone after a snapshot', () => {
    const change = snapshotChange()
    const session = Session.create(SessionId('fold-clear'), oneChange(change))
    const clear: GoalChangeMeta = {
      kind: 'goal/change',
      version: 1,
      operation: 'clear',
      cleared: { id: change.goal.id, revision: 2 },
      clearedAt: 20,
    }
    appendChange(session, clear)
    expect(foldGoal(session.snapshotEvents())).toEqual({
      roundsStarted: 0,
      lastRef: { id: change.goal.id, revision: 2 },
    })
  })
})

describe('GoalService host prompt admission', () => {
  const hostChannels: readonly GoalHostPromptChannel[] = ['headless', 'acp', 'sdk', 'voice']

  function createHostPromptMessage(channel: GoalHostPromptChannel, text = 'continue the goal'): UserMessage {
    if (channel === 'voice') {
      return createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user', form: 'voice-final', callToken: 'call-token-1', transcriptId: 'transcript-1' },
      })
    }
    return createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })
  }

  it.each(hostChannels)(
    'admits channel %s for direct prompt operations while keeping hasWebPromptAdmission false',
    async (channel) => {
      const { ctx, agent, session } = await harness()
      Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
      const goal = ctx.goals.create(agent, { objective: 'initial objective' })

      const admission = ctx.goals.openHostPromptAdmission(channel, agent.id)
      if (admission === undefined) throw new Error(`expected ${channel} host admission`)

      const message = createHostPromptMessage(channel)
      const ticket = admission.stage(agent, message)
      agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
      const turn = session.append('turn/start', { turn: 1 })
      agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })
      session.append('user/message', message, { surfaceOp: 'append' })

      expect(ctx.goals.hasDirectPromptAdmission(agent, message.id, turn.seq, goal)).toBe(false)
      ticket.commit()
      expect(ctx.goals.hasDirectPromptAdmission(agent, message.id, turn.seq, goal)).toBe(true)
      expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, goal)).toBe(false)

      const edited = ctx.goals.withDirectPromptMutation(agent, turn.seq, goal, () =>
        ctx.goals.edit(agent, goal, { objective: 'revised via host channel' }),
      )
      expect(edited.revision).toBe(goal.revision + 1)
      expect(ctx.goals.hasDirectPromptAdmission(agent, message.id, turn.seq, edited)).toBe(true)
      expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn.seq, edited)).toBe(false)
    },
  )

  it('preserves direct prompt proof across unadmitted restore only through withDirectPromptRestore', async () => {
    const { ctx, agent, session } = await harness()
    Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
    const goal = ctx.goals.create(agent, { objective: 'restore host prompt' })

    const admission = ctx.goals.openHostPromptAdmission('headless', agent.id)
    if (admission === undefined) throw new Error('expected headless host admission')
    const message = createHostPromptMessage('headless')
    const ticket = admission.stage(agent, message)
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    ticket.commit()

    const turn1 = session.append('turn/start', { turn: 1 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })

    ctx.goals.withDirectPromptRestore(agent, message, () => {
      agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    })
    session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })

    const turn2 = session.append('turn/start', { turn: 2 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 2 })
    session.append('user/message', message, { surfaceOp: 'append' })
    expect(ctx.goals.hasDirectPromptAdmission(agent, message.id, turn2.seq, goal)).toBe(true)
    expect(ctx.goals.hasWebPromptAdmission(agent, message.id, turn2.seq, goal)).toBe(false)
    expect(turn1.seq).toBeLessThan(turn2.seq)
  })

  it('rejects opening host admission under gateway invocation, agent initiator, or disposed service', async () => {
    const { ctx, agent, session } = await harness()

    const viaInvocation = ctx.extend({ invocation: webInvocation(ctx, agent.id, 'web-1', { kind: 'owner' }) })
    expect(viaInvocation.get('goals')?.openHostPromptAdmission('headless', agent.id)).toBeUndefined()

    const insideInitiator = ctx.agents.withInitiator(agent, () =>
      ctx.goals.openHostPromptAdmission('sdk', agent.id),
    )
    expect(insideInitiator).toBeUndefined()

    const extraCtx = new Context()
    await extraCtx.plugin(SessionStore)
    await extraCtx.plugin(SessionProjectionRegistry)
    await extraCtx.plugin(AgentRegistry)
    const goalFiber = await extraCtx.plugin(GoalService)
    const extraStub = stubAgent(`goal-extra-${Math.random()}`, undefined, extraCtx)
    await extraCtx.agents.register(extraStub.agent)
    const disposedGoals = extraCtx.goals
    const preDisposeAdmission = disposedGoals.openHostPromptAdmission('acp', extraStub.agent.id)
    await goalFiber.dispose()
    expect(disposedGoals.openHostPromptAdmission('acp', extraStub.agent.id)).toBeUndefined()
    if (preDisposeAdmission !== undefined) {
      const msg = createHostPromptMessage('acp')
      const postTicket = preDisposeAdmission.stage(extraStub.agent, msg)
      agentEvents(extraCtx, extraStub.agent).emit('agent/inbox/inserted', { message: msg })
      const turn = extraStub.session.append('turn/start', { turn: 1 })
      agentEvents(extraCtx, extraStub.agent).emit('agent/inbox/claimed', { message: msg, turn: 1 })
      extraStub.session.append('user/message', msg, { surfaceOp: 'append' })
      postTicket.commit()
      expect(disposedGoals.hasDirectPromptAdmission(extraStub.agent, msg.id, turn.seq, null)).toBe(false)
    }
    const turnSeq = session.append('turn/start', { turn: 1 }).seq
    expect(ctx.goals.hasDirectPromptAdmission(agent, createHostPromptMessage('acp').id, turnSeq, null)).toBe(false)
    await extraCtx.fiber.dispose()
  })

  it('rejects forged voice and rpc/principal sources, subagents, uncommitted tickets, and post-stage mutation', async () => {
    const { ctx, agent, session } = await harness()
    Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
    const goal = ctx.goals.create(agent, { objective: 'guard host admissions' })

    const sub = stubAgent(`goal-sub-${Math.random()}`, undefined, ctx)
    const detachSub = ctx.agents.enter(sub.agent, agent)
    Object.defineProperty(sub.agent, 'status', { value: 'running', configurable: true })

    // Subagent cannot be admitted even for its own sessionId.
    const subAdmission = ctx.goals.openHostPromptAdmission('headless', sub.agent.id)
    if (subAdmission !== undefined) {
      const subMsg = createHostPromptMessage('headless')
      const subTicket = subAdmission.stage(sub.agent, subMsg)
      agentEvents(ctx, sub.agent).emit('agent/inbox/inserted', { message: subMsg })
      const subTurn = sub.session.append('turn/start', { turn: 1 })
      agentEvents(ctx, sub.agent).emit('agent/inbox/claimed', { message: subMsg, turn: 1 })
      sub.session.append('user/message', subMsg, { surfaceOp: 'append' })
      subTicket.commit()
      expect(ctx.goals.hasDirectPromptAdmission(sub.agent, subMsg.id, subTurn.seq, null)).toBe(false)
    }
    detachSub()

    // Wrong channel / forged sources.
    const invalidCases: Array<{ channel: GoalHostPromptChannel; message: UserMessage }> = [
      { channel: 'voice', message: createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: 'avenlo-voice' } }) },
      { channel: 'voice', message: createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: 'user' } }) },
      {
        channel: 'voice',
        message: createUserMessage({
          content: [{ type: 'text', text: 'x' }],
          source: { kind: 'user', form: 'voice-final', callToken: '   ', transcriptId: 'tx-1' },
        }),
      },
      {
        channel: 'voice',
        message: createUserMessage({
          content: [{ type: 'text', text: 'x' }],
          source: { kind: 'user', form: 'voice-final', callToken: 'call-1', transcriptId: '' },
        }),
      },
      { channel: 'headless', message: createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: 'user', rpcId: 'spoof' } }) },
      { channel: 'acp', message: createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: 'user', principal: { kind: 'owner' } } }) },
      { channel: 'sdk', message: createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: 'test' } }) },
    ]
    const turn = session.append('turn/start', { turn: 1 })
    for (const { channel, message } of invalidCases) {
      const admission = ctx.goals.openHostPromptAdmission(channel, agent.id)
      if (admission === undefined) throw new Error(`expected admission object for ${channel}`)
      const ticket = admission.stage(agent, message)
      agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
      agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })
      session.append('user/message', message, { surfaceOp: 'append' })
      ticket.commit()
      expect(ctx.goals.hasDirectPromptAdmission(agent, message.id, turn.seq, goal)).toBe(false)
    }

    // One-shot stage + microtask cleanup without commit + post-stage mutation guard.
    const oneShot = ctx.goals.openHostPromptAdmission('sdk', agent.id)
    if (oneShot === undefined) throw new Error('expected sdk admission')
    const uncommitted = createHostPromptMessage('sdk', 'never committed')
    oneShot.stage(agent, uncommitted)
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message: uncommitted })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message: uncommitted, turn: 1 })
    session.append('user/message', uncommitted, { surfaceOp: 'append' })

    // Second stage call on same capability must return a no-op ticket.
    const secondMessage = createHostPromptMessage('sdk', 'reused capability')
    const secondTicket = oneShot.stage(agent, secondMessage)
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message: secondMessage })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message: secondMessage, turn: 1 })
    session.append('user/message', secondMessage, { surfaceOp: 'append' })
    secondTicket.commit()
    expect(ctx.goals.hasDirectPromptAdmission(agent, secondMessage.id, turn.seq, goal)).toBe(false)

    await Promise.resolve()
    expect(ctx.goals.hasDirectPromptAdmission(agent, uncommitted.id, turn.seq, goal)).toBe(false)

    // Mutating message after stage must invalidate proof.
    const mutAdmission = ctx.goals.openHostPromptAdmission('acp', agent.id)
    if (mutAdmission === undefined) throw new Error('expected acp admission')
    const mutable = structuredClone(createHostPromptMessage('acp', 'before tamper'))
    const mutTicket = mutAdmission.stage(agent, mutable)
    const block = mutable.content[0]
    if (block?.type !== 'text') throw new Error('expected text block')
    block.text = 'after tamper'
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message: mutable })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message: mutable, turn: 1 })
    session.append('user/message', mutable, { surfaceOp: 'append' })
    mutTicket.commit()
    expect(ctx.goals.hasDirectPromptAdmission(agent, mutable.id, turn.seq, goal)).toBe(false)
  })

  it('verifies prompt admission, restore, and mutation incrementally without calling session.snapshotEvents()', async () => {
    const { ctx, agent, session } = await harness()
    Object.defineProperty(agent, 'status', { value: 'running', configurable: true })
    const created = ctx.goals.create(agent, { objective: 'incremental admission checks' })
    const snapshotSpy = vi.spyOn(session, 'snapshotEvents')

    const admission = ctx.goals.openHostPromptAdmission('headless', agent.id)
    if (admission === undefined) throw new Error('expected headless admission')
    const message = createHostPromptMessage('headless', 'edit and check incrementally')
    const ticket = admission.stage(agent, message)
    agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    ticket.commit()

    session.append('turn/start', { turn: 1 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 1 })
    ctx.goals.withDirectPromptRestore(agent, message, () => {
      agentEvents(ctx, agent).emit('agent/inbox/inserted', { message })
    })
    session.append('turn/end', { turn: 1, reason: { kind: 'blocked' } })

    const turn2 = session.append('turn/start', { turn: 2 })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message, turn: 2 })
    session.append('user/message', message, { surfaceOp: 'append' })

    expect(ctx.goals.hasDirectPromptAdmission(agent, message.id, turn2.seq, created)).toBe(true)
    expect(ctx.goals.findDirectPromptAdmission(agent, turn2.seq, created)).toBe(message.id)

    const edited = ctx.goals.withDirectPromptMutation(agent, turn2.seq, created, () =>
      ctx.goals.edit(agent, created, { objective: 'edited without snapshotEvents' }),
    )
    expect(ctx.goals.hasDirectPromptAdmission(agent, message.id, turn2.seq, edited)).toBe(true)
    expect(ctx.goals.findDirectPromptAdmission(agent, turn2.seq, edited)).toBe(message.id)
    expect(snapshotSpy).not.toHaveBeenCalled()
  })
})
