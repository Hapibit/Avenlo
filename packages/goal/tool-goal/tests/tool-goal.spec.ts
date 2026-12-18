import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry, { agentEvents } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentStatus, Inbox } from '@deepseek-ai/dsh-agent'
import AgentLoop, { turnBoundaryProjectionDefinition } from '@deepseek-ai/dsh-agent-loop'
import GoalService, { GoalId } from '@deepseek-ai/dsh-goal'
import type { GoalHostPromptChannel, GoalRef } from '@deepseek-ai/dsh-goal'
import type { JobOutcome } from '@deepseek-ai/dsh-jobs'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, MessageSource, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import SessionStore, {
  SESSION_FORMAT_VERSION,
  Session,
  SessionId,
  SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import * as toolGoal from '@deepseek-ai/dsh-tool-goal'
import * as goalDriver from '@deepseek-ai/dsh-goal-round-driver'
import * as toolJobs from '@deepseek-ai/dsh-tool-jobs'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { createInboxStub, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'test': { kind: 'test' } & ContextFormed
    'user-voice': { kind: 'user'; form: 'voice-final'; skydive?: true; callToken: string; transcriptId: string }
    'avenlo-voice': { kind: 'avenlo-voice'; skydive?: true }
  }
}

declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap {
    test: 'test'
  }
}

const testToolSignal = new AbortController().signal

const fixtureInvocations = new WeakMap<Context, RemoteInvocation>()

/** Isolate post-Gateway tool behavior; Gateway identity is tested separately. */
function permitFixtureInvocation(ctx: Context, invocation: RemoteInvocation): void {
  if (!fixtureInvocations.has(ctx)) {
    ctx.provide('typertGateway', {
      isActiveBrowserInvocation: candidate => fixtureInvocations.get(ctx) === candidate,
    } as Context['typertGateway'])
  }
  fixtureInvocations.set(ctx, invocation)
}

/** Stage a controlled admission on a real Agent; this fixture does not authenticate HTTP. */
function enqueueAdmittedFixture(ctx: Context, agent: Agent, requestId: string): ReturnType<typeof createUserMessage> {
  const invocation: RemoteInvocation = {
    request: { namespace: 'session', method: 'prompt', args: { request: { sessionId: agent.id, requestId } } },
    service: 'sessionController',
    peer: { id: 'goal-fixture' as PeerId, ctx, principal: { kind: 'owner' }, interactions: 'answer', signal: testToolSignal, dispose: async () => {} },
    signal: testToolSignal,
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
  permitFixtureInvocation(ctx, invocation)
  const admission = ctx.extend({ invocation }).get('goals')?.openWebPromptAdmission(agent.id, requestId)
  if (admission === undefined) throw new Error('missing controlled prompt admission')
  const message = createUserMessage({ content: [{ type: 'text', text: 'update the goal' }], source: { kind: 'user', rpcId: requestId } })
  const ticket = admission.stage(agent, message)
  agent.followup(message)
  ticket.commit()
  return message
}

/** Narrow the live Loop's inbox to the claim operation owned by its driver. */
function isClaimingInbox(inbox: Inbox): inbox is Inbox & { claim(target: 'next-step', turn: number): ReturnType<typeof createUserMessage>[] } {
  return 'claim' in inbox && typeof inbox.claim === 'function'
}

interface StubAgent {
  readonly agent: Agent
  readonly session: Session
  readonly inbox: Inbox
  setStatus(status: AgentStatus): void
}

const isolatedInboxCtx = new Context()
await isolatedInboxCtx.plugin(SessionStore)
await isolatedInboxCtx.plugin(SessionProjectionRegistry)
await isolatedInboxCtx.plugin(AgentRegistry)

/** Build one registry-compatible live agent whose injections enter its test Inbox. */
function stubAgent(rawId: string, supplied?: Session, suppliedCtx?: Context): StubAgent {
  const agentCtx = suppliedCtx ?? isolatedInboxCtx
  const session = supplied ?? (suppliedCtx === undefined
    ? agentCtx.sessions.create(SessionId(rawId))
    : suppliedCtx.sessions.create(SessionId(rawId)))
  if (suppliedCtx === undefined) {
    if (agentCtx.sessions.get(session.id) !== session) agentCtx.sessions.enter(session)
  }
  const inbox = createInboxStub()
  let status: AgentStatus = 'running'
  const agent: Agent = {
    id: session.id,
    options: {},
    session,
    inbox,
    get status() { return status },
    ctx: agentCtx,
    send: () => {},
    followup: () => {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    inject(input) {
      this.inbox.append('next-step', input)
    },
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle() { return Promise.resolve() },
    tryGenerateEphemeral: async () => ({ kind: 'unavailable' as const }),
  }
  return { agent, session, inbox, setStatus(value) { status = value } }
}

/** Open one message-triggered turn with its accepted model-visible input. */
function openTurn(stub: StubAgent, source: MessageSource, text = 'prompt'): number {
  const turn = stub.session.snapshotEvents()
    .filter(event => event.type === 'turn/start')
    .reduce((max, event) => Math.max(max, event.data.turn), 0) + 1
  const message = createUserMessage({
    content: [{ type: 'text', text }],
    source,
  })
  stub.agent.inbox.append('next-turn', message)
  const claimed = stub.inbox.splice('next-turn', 0, 1, [])
  if (claimed.length === 0) throw new Error('expected queued turn input')
  stub.session.append('turn/start', { turn })
  for (const admitted of claimed) {
    stub.session.append('user/message', admitted, { surfaceOp: 'append' })
  }
  return turn
}

/** Admit a specifically declared Web input; ordinary openTurn remains untrusted. */
function openWebTurn(ctx: Context, stub: StubAgent, text = 'human request', existingTurn?: number): number {
  const requestId = `fixture-web-${Math.random()}`
  const invocation: RemoteInvocation = {
    request: { namespace: 'session', method: 'prompt', args: { request: { sessionId: stub.agent.id, requestId } } },
    service: 'sessionController',
    peer: { id: 'fixture-web' as PeerId, ctx, principal: { kind: 'owner' }, interactions: 'answer', signal: testToolSignal, dispose: async () => {} },
    signal: testToolSignal,
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
  permitFixtureInvocation(ctx, invocation)
  const admission = ctx.extend({ invocation }).get('goals')?.openWebPromptAdmission(stub.agent.id, requestId)
  if (admission === undefined) throw new Error('missing declared Web fixture admission')
  const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: requestId } })
  const ticket = admission.stage(stub.agent, message)
  stub.inbox.append('next-turn', message)
  agentEvents(ctx, stub.agent).emit('agent/inbox/inserted', { message })
  ticket.commit()
  const turn = existingTurn ?? stub.session.snapshotEvents().filter(event => event.type === 'turn/start').length + 1
  if (existingTurn === undefined) stub.session.append('turn/start', { turn })
  stub.inbox.splice('next-turn', 0, 1, [])
  agentEvents(ctx, stub.agent).emit('agent/inbox/claimed', { message, turn })
  stub.session.append('user/message', message, { surfaceOp: 'append' })
  return turn
}

/** Stub only the driver response for tool output-format tests; driver authentication has real-Loop coverage below. */
function permitFixtureDriver(ctx: Context): void {
  ctx.on('goal/model-resume', ({ agent, ref, turnStartSeq }) => ({
    kind: 'resumed', goal: ctx.goals.withDirectPromptMutation(agent, turnStartSeq, ref, () => ctx.goals.resume(agent, ref)),
  }))
  ctx.on('goal/round-authority', ({ agent, ref, action, blockedReason }) => ({
    accepted: true,
    goal: action === 'complete' ? ctx.goals.complete(agent, ref)
      : ctx.goals.block(agent, ref, { code: 'model-reported', message: blockedReason! }),
  }))
}

/** Close the currently open test turn. */
function closeTurn(stub: StubAgent, turn: number): void {
  stub.session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

async function harness(config: toolGoal.Config = {}) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(ToolRuntime)
  ctx.sessionProjections.register(turnBoundaryProjectionDefinition)
  await ctx.plugin(GoalService)
  const fiber = await ctx.plugin(toolGoal, config)
  const root = stubAgent(`goal-tool-root-${Math.random()}`, undefined, ctx)
  await ctx.agents.register(root.agent)
  return { ctx, fiber, root }
}

/** Execute one registered tool under an optional driver initiator. */
async function execute(
  ctx: Context,
  name: string,
  args: unknown,
  agent?: Agent,
  initiator: Agent | undefined = agent,
): Promise<ToolExecutionResult> {
  const run = () => ctx.tools.execute({
    signal: testToolSignal,
    callId: ToolCallId(`call-${Math.random()}`),
    name,
    arguments: args,
    ...agent === undefined ? {} : { agent },
  })
  return initiator === undefined ? run() : ctx.agents.withInitiator(initiator, run)
}

/** Parse the compact JSON returned by a successful goal tool. */
function resultJson(result: ToolExecutionResult): Record<string, unknown> {
  expect(result.isError).toBe(false)
  if (result.isError) throw new Error('expected goal tool success')
  const block = result.content[0]
  if (block?.type !== 'text') throw new Error('expected text tool result')
  const parsed = JSON.parse(block.text) as Record<string, unknown>
  expect(result.value).toEqual(parsed)
  return parsed
}

/** Read the returned goal sub-object. */
function resultGoal(result: ToolExecutionResult): Record<string, unknown> {
  const goal = resultJson(result)['goal']
  if (typeof goal !== 'object' || goal === null) throw new Error('expected returned goal')
  return goal as Record<string, unknown>
}

describe('goal tool registration and presentation', () => {
  it('registers three exclusive tools plus configured guidance and disposes all contributions', async () => {
    const { ctx, fiber } = await harness({ blockedAfterConsecutiveRounds: 5 })
    expect(['create_goal', 'get_goal', 'update_goal'].map(name => ctx.tools.get(name)?.name))
      .toEqual(['create_goal', 'get_goal', 'update_goal'])
    expect(ctx.tools.get('get_goal')?.planAccess).toBe('read')
    expect(ctx.tools.get('create_goal')?.planAccess).toBeUndefined()
    expect(ctx.tools.get('update_goal')?.planAccess).toBeUndefined()
    for (const name of ['create_goal', 'get_goal', 'update_goal']) {
      expect(ctx.tools.executionMode({ signal: testToolSignal, callId: ToolCallId(name), name, arguments: {} }))
        .toEqual({ kind: 'exclusive' })
    }
    const section = (await ctx.systemPrompt.assemble()).sections.find(item => item.name === 'tool:goal')
    expect(section?.text).toContain('infer goal intent')
    expect(section?.text).toContain('at least 5 consecutive goal rounds')

    await fiber.dispose()
    expect(ctx.tools.get('get_goal')).toBeUndefined()
    expect((await ctx.systemPrompt.assemble()).sections.some(item => item.name === 'tool:goal')).toBe(false)
  })

  it('uses args-only generic render intent and soft-fails malformed replay args', async () => {
    const { ctx } = await harness()
    expect(ctx.tools.get('get_goal')?.presentCall?.({})).toEqual({
      card: 'generic', title: 'Read current goal', kind: 'read',
    })
    expect(ctx.tools.get('create_goal')?.presentCall?.({ objective: 'ship' })).toEqual({
      card: 'generic', title: 'Create goal', kind: 'other', rawInput: 'ship',
    })
    expect(ctx.tools.get('update_goal')?.presentCall?.({
      goal_id: 'goal-1', revision: 2, action: 'blocked', blocked_reason: 'Waiting for a human choice.',
    })).toEqual({ card: 'generic', title: 'Mark goal', kind: 'other', rawInput: 'Waiting for a human choice.' })
    expect(ctx.tools.get('update_goal')?.presentCall?.({
      goal_id: 'goal-1', revision: 2, action: 'edit',
      objective: 'ship', max_goal_rounds: 0, blocked_reason: '',
    })).toEqual({ card: 'generic', title: 'Edit goal', kind: 'other', rawInput: 'ship' })
    expect(ctx.tools.get('update_goal')?.presentCall?.({
      goal_id: 'goal-1', revision: 2, action: 'edit',
      objective: '', max_goal_rounds: 8, blocked_reason: '',
    })).toEqual({ card: 'generic', title: 'Edit goal', kind: 'other', rawInput: 8 })
    expect(ctx.tools.get('update_goal')?.presentCall?.({
      goal_id: 'goal-1', revision: 2, action: 'resume',
      objective: '', max_goal_rounds: 0, blocked_reason: '',
    })).toEqual({ card: 'generic', title: 'Resume goal', kind: 'other', rawInput: 'goal-1' })
    expect(ctx.tools.get('update_goal')?.presentCall?.({ wrong: true })).toBeUndefined()
  })

  it('has the Loader-safe namespace export shape', () => {
    expect('default' in toolGoal).toBe(false)
    expect(toolGoal.name).toBe('tool-goal')
    expect(toolGoal.inject).toEqual(['agents', 'goals', 'tools', 'systemPrompt', 'sessionProjections'])
    const loader = Object.create(Loader.prototype) as Loader
    expect(loader.unwrapExports(toolGoal)).toBe(toolGoal)
  })

  it('fails invalid direct config before registering anything', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(GoalService)
    expect(() => {
      toolGoal.apply(ctx, { blockedAfterConsecutiveRounds: 1.5 })
    }).toThrow(
      'blockedAfterConsecutiveRounds must be a positive safe integer',
    )
    expect(ctx.tools.get('get_goal')).toBeUndefined()
  })

  it('resolves the direct-apply default before registration', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(GoalService)
    toolGoal.apply(ctx, {})
    const section = (await ctx.systemPrompt.assemble()).sections.find(item => item.name === 'tool:goal')
    expect(section?.text).toContain('at least 3 consecutive goal rounds')
  })
})

describe('goal tool execution authority', () => {
  it('lets a root model infer create intent from its accepted human turn', async () => {
    const { ctx, root } = await harness()
    openWebTurn(ctx, root, '请持续工作直到这个功能完成')
    const result = await execute(ctx, 'create_goal', {
      objective: 'Finish the feature', max_goal_rounds: 9,
    }, root.agent)
    expect(resultGoal(result)).toMatchObject({
      objective: 'Finish the feature', revision: 1, phase: 'active', maxGoalRounds: 9,
    })
    expect(resultJson(result)['activation']).toBe('armed')
    expect(ctx.goals.get(root.agent)?.objective).toBe('Finish the feature')
  })

  it('rejects agentless, driverless, non-human, and live-child creation', async () => {
    const { ctx, root } = await harness()
    const agentless = await execute(ctx, 'get_goal', {})
    expect(agentless.error?.info?.code).toBe('GOAL_TOOL_AGENT_REQUIRED')

    openTurn(root, { kind: 'user' })
    const driverless = await ctx.tools.execute({
      signal: testToolSignal,
      callId: ToolCallId('call-driverless'),
      name: 'get_goal',
      arguments: {},
      agent: root.agent,
    })
    expect(driverless.error?.info?.code).toBe('GOAL_TOOL_DRIVER_REQUIRED')
    closeTurn(root, 1)

    openTurn(root, { kind: 'test' })
    const nonHuman = await execute(ctx, 'create_goal', { objective: 'forged' }, root.agent)
    expect(nonHuman.error?.info?.code).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    closeTurn(root, 2)

    const child = stubAgent('goal-tool-child')
    ctx.agents.enter(child.agent, root.agent)
    await ctx.agents.announce(child.agent, 'startup')
    openTurn(child, { kind: 'user' })
    const childResult = await execute(ctx, 'create_goal', { objective: 'child goal' }, child.agent)
    expect(childResult.error?.info?.code).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
  })

  it('rejects stale agent objects and agents outside running status through the executor', async () => {
    const { ctx, root } = await harness()
    openTurn(root, { kind: 'user' })
    // A distinct agent object over root's exact session: same id, not the live
    // registered instance, so the executor must reject it.
    const stale = stubAgent('goal-tool-stale', root.agent.session, ctx).agent
    const staleResult = await execute(ctx, 'get_goal', {}, stale, stale)
    expect(staleResult.error?.info?.code).toBe('GOAL_TOOL_DRIVER_REQUIRED')

    root.setStatus('idle')
    const idleResult = await execute(ctx, 'get_goal', {}, root.agent)
    expect(idleResult.error?.info?.code).toBe('GOAL_TOOL_DRIVER_REQUIRED')
  })

  it('treats a fork resumed as a runtime root as direct-human authority', async () => {
    const { ctx, root } = await harness()
    permitFixtureDriver(ctx)
    const originalTurn = openTurn(root, { kind: 'user' })
    const created = ctx.goals.create(root.agent, { objective: 'resume the fork' })
    closeTurn(root, originalTurn)
    const forkId = SessionId('goal-tool-resumed-fork')
    const forkSession = Session.create(forkId, root.session.snapshotEvents(), {
      version: SESSION_FORMAT_VERSION,
      id: forkId,
      createdAt: Date.now(),
      parentSession: root.session.id,
      isSeeded: true,
    }, SessionLogOffset(root.session.seq))
    const fork = stubAgent(forkId, forkSession)
    await ctx.agents.register(fork.agent)
    expect(ctx.goals.get(fork.agent)).toMatchObject({ id: created.id, activation: 'disarmed' })

    openWebTurn(ctx, fork, '继续这个目标')
    const resumed = await execute(ctx, 'update_goal', {
      goal_id: created.id, revision: created.revision, action: 'resume',
    }, fork.agent)
    expect(resultGoal(resumed)).toMatchObject({ id: created.id, revision: 2, phase: 'active' })
  })

  it('rejects calls before a turn and after its end boundary', async () => {
    const { ctx, root } = await harness()
    const before = await execute(ctx, 'get_goal', {}, root.agent)
    expect(before.error?.info?.code).toBe('GOAL_TOOL_DRIVER_REQUIRED')

    const turn = openTurn(root, { kind: 'user' })
    closeTurn(root, turn)
    const after = await execute(ctx, 'get_goal', {}, root.agent)
    expect(after.error?.info?.code).toBe('GOAL_TOOL_DRIVER_REQUIRED')
  })

  it('rejects terminal reporting without human input or a current goal round', async () => {
    const { ctx, root } = await harness()
    openTurn(root, { kind: 'test' })
    const result = await execute(ctx, 'update_goal', {
      goal_id: 'goal-missing', revision: 1, action: 'complete',
    }, root.agent)
    expect(result.error?.info?.code).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    const malformed = await execute(ctx, 'update_goal', {
      goal_id: 'goal-missing', revision: 1, action: 'pause', objective: 'probe',
    }, root.agent)
    expect(malformed.error?.info?.code).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
  })

  it('accepts direct human steering in a goal-sourced root turn', async () => {
    const { ctx, root } = await harness()
    const humanTurn = openTurn(root, { kind: 'user' })
    const created = ctx.goals.create(root.agent, { objective: 'steer me' })
    closeTurn(root, humanTurn)
    openTurn(root, {
      kind: 'goal', goalId: created.id, revision: created.revision, round: 1,
    })
    openWebTurn(ctx, root, 'pause now', 2)
    const paused = await execute(ctx, 'update_goal', {
      goal_id: created.id, revision: created.revision, action: 'pause',
    }, root.agent)
    expect(resultGoal(paused)).toMatchObject({ phase: 'paused', revision: 2 })
  })

  it('rejects an initiator different from exec.agent', async () => {
    const { ctx, root } = await harness()
    const other = stubAgent('goal-tool-other')
    await ctx.agents.register(other.agent)
    openTurn(other, { kind: 'user' })
    const result = await execute(ctx, 'get_goal', {}, other.agent, root.agent)
    expect(result.error?.info?.code).toBe('GOAL_TOOL_DRIVER_REQUIRED')
  })
})

describe('goal tool state transitions', () => {
  it('fails closed when the goal driver is unavailable for a continuation decision', async () => {
    const { ctx, root } = await harness()
    openTurn(root, { kind: 'user' })
    const goal = ctx.goals.create(root.agent, { objective: 'wait for the user' })

    const result = await execute(ctx, 'update_goal', {
      goal_id: goal.id, revision: goal.revision, action: 'wait', decision_round: 0,
    }, root.agent)

    expect(result.error?.info?.code).toBe('GOAL_DECISION_UNAVAILABLE')
    expect(ctx.goals.get(root.agent)).toMatchObject({ activation: 'armed', phase: 'active' })
  })

  it('forwards a wait decision with the exact goal and current turn to the driver', async () => {
    const { ctx, root } = await harness()
    openTurn(root, { kind: 'user' })
    const goal = ctx.goals.create(root.agent, { objective: 'wait for the user' })
    let observed: { ref: GoalRef; round: number; action: string } | undefined
    ctx.on('goal/decision', ({ agent, ref, round, action }) => {
      observed = { ref, round, action }
      ctx.goals.disarm(agent)
      return { accepted: true }
    })

    const result = await execute(ctx, 'update_goal', {
      goal_id: goal.id, revision: goal.revision, action: 'wait', decision_round: 0,
    }, root.agent)

    expect(observed).toEqual({ ref: { id: goal.id, revision: goal.revision }, round: 0, action: 'wait' })
    expect(resultJson(result)['activation']).toBe('disarmed')
  })

  it('does not let an unverified user-shaped message bypass a pending decision via resume', async () => {
    const { ctx, root } = await harness()
    openTurn(root, { kind: 'user' }, 'a producer-generated request')
    const goal = ctx.goals.create(root.agent, { objective: 'held goal' })
    ctx.goals.disarm(root.agent)
    ctx.on('goal/model-resume', () => ({ kind: 'rejected', reason: 'unverified input' }))

    const result = await execute(ctx, 'update_goal', {
      goal_id: goal.id, revision: goal.revision, action: 'resume',
    }, root.agent)

    expect(result.error?.info?.code).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    expect(ctx.goals.get(root.agent)).toMatchObject({ activation: 'disarmed', revision: goal.revision })
  })

  it('reads null, then edits and pauses by exact revision in one human turn', async () => {
    const { ctx, root } = await harness()
    openWebTurn(ctx, root)
    expect(resultJson(await execute(ctx, 'get_goal', {}, root.agent))).toEqual({ goal: null })
    let goal = resultGoal(await execute(ctx, 'create_goal', { objective: 'old' }, root.agent))
    goal = resultGoal(await execute(ctx, 'update_goal', {
      goal_id: goal['id'], revision: goal['revision'], action: 'edit',
      objective: 'new', max_goal_rounds: 8,
    }, root.agent))
    expect(goal).toMatchObject({ objective: 'new', revision: 2, maxGoalRounds: 8 })
    goal = resultGoal(await execute(ctx, 'update_goal', {
      goal_id: goal['id'], revision: goal['revision'], action: 'pause',
    }, root.agent))
    expect(goal).toMatchObject({ phase: 'paused', revision: 3 })
    const rejected = await execute(ctx, 'update_goal', {
      goal_id: goal['id'], revision: goal['revision'], action: 'resume',
    }, root.agent)
    expect(rejected.error?.info?.code).toBe('GOAL_TOOL_RESUME_PAUSED')
    const resumed = ctx.goals.resume(root.agent, {
      id: GoalId(goal['id'] as string), revision: goal['revision'] as number,
    })
    expect(resumed).toMatchObject({ phase: 'active', revision: 4 })
  })

  it('rejects update_goal resume of a durable paused goal in a later human turn', async () => {
    const { ctx, root } = await harness()
    const firstTurn = openWebTurn(ctx, root)
    let goal = resultGoal(await execute(ctx, 'create_goal', { objective: 'pause me' }, root.agent))
    goal = resultGoal(await execute(ctx, 'update_goal', {
      goal_id: goal['id'], revision: goal['revision'], action: 'pause',
    }, root.agent))
    closeTurn(root, firstTurn)

    openWebTurn(ctx, root, 'later unrelated request')
    const rejected = await execute(ctx, 'update_goal', {
      goal_id: goal['id'], revision: goal['revision'], action: 'resume',
    }, root.agent)
    expect(rejected.error?.info?.code).toBe('GOAL_TOOL_RESUME_PAUSED')
    expect(ctx.goals.get(root.agent)).toMatchObject({ phase: 'paused', activation: 'disarmed' })
  })

  it('injects one wrap-up instruction for an autonomous completion but leaves a human pause interactive', async () => {
    const { ctx, root } = await harness()
    permitFixtureDriver(ctx)
    const created = ctx.goals.create(root.agent, { objective: 'pause cleanly' })
    const humanTurn = openWebTurn(ctx, root)
    const paused = await execute(ctx, 'update_goal', {
      goal_id: created.id, revision: created.revision, action: 'pause',
    }, root.agent)
    expect(resultGoal(paused)).toMatchObject({ phase: 'paused' })
    expect(paused.concludesTurn).toBeUndefined()
    expect(paused.additionalContexts).toBeUndefined()
    const resumed = ctx.goals.resume(root.agent, { id: created.id, revision: 2 })
    closeTurn(root, humanTurn)

    openTurn(root, {
      kind: 'goal', goalId: created.id, revision: resumed['revision'], round: 1,
    })
    const complete = await execute(ctx, 'update_goal', {
      goal_id: created.id, revision: resumed['revision'], action: 'complete',
    }, root.agent)
    expect(resultGoal(complete)).toMatchObject({ phase: 'complete' })
    expect(complete.concludesTurn).toBeUndefined()
    const contexts = complete.additionalContexts ?? []
    expect(contexts).toHaveLength(1)
    expect(contexts[0]?.source).toEqual({
      kind: 'tool-goal',
      form: 'notice',
      summary: 'complete: pause cleanly',
    })
    const block = contexts[0]?.content[0]
    if (block?.type !== 'text') throw new Error('expected one text wrap-up block')
    expect(block.text).toContain('<goal_complete>')
    expect(block.text).toContain('"pause cleanly"')
    expect(block.text).toContain("Do not call any more tools in this run; further work waits for the user's next instruction.")
  })

  it('completes without a wrap-up instruction under direct human authority', async () => {
    const { ctx, root } = await harness()
    const created = ctx.goals.create(root.agent, { objective: 'finish now' })
    openWebTurn(ctx, root)
    const complete = await execute(ctx, 'update_goal', {
      goal_id: created.id, revision: created.revision, action: 'complete',
    }, root.agent)
    expect(resultGoal(complete)).toMatchObject({ phase: 'complete' })
    expect(complete.concludesTurn).toBeUndefined()
    expect(complete.additionalContexts).toBeUndefined()
  })

  it('rearms a restored active goal only after a new direct human prompt', async () => {
    const { ctx, root } = await harness()
    permitFixtureDriver(ctx)
    let turn = openTurn(root, { kind: 'user' })
    const created = ctx.goals.create(root.agent, { objective: 'continue later' })
    closeTurn(root, turn)
    await agentEvents(ctx, root.agent).serial('agent/created', { source: 'resume' })
    expect(ctx.goals.get(root.agent)?.activation).toBe('disarmed')
    turn = openWebTurn(ctx, root, '继续')
    const resumed = await execute(ctx, 'update_goal', {
      goal_id: created.id, revision: created.revision, action: 'resume',
    }, root.agent)
    expect(resultGoal(resumed)).toMatchObject({ phase: 'active', revision: 2 })
    expect(resultJson(resumed)['activation']).toBe('armed')
    closeTurn(root, turn)
  })

  it('returns structured domain and conditional-argument failures', async () => {
    const { ctx, root } = await harness()
    openWebTurn(ctx, root)
    const invalidCreate = await execute(ctx, 'create_goal', { objective: ' ' }, root.agent)
    expect(invalidCreate.error?.info?.code).toBe('GOAL_INVALID_OBJECTIVE')
    const created = ctx.goals.create(root.agent, { objective: 'valid' })
    closeTurn(root, 1)
    openWebTurn(ctx, root)
    const replacement = await execute(ctx, 'update_goal', {
      goal_id: created.id,
      revision: created.revision,
      action: 'pause',
      objective: 'not valid for pause',
    }, root.agent)
    expect(replacement.error?.info?.code).toBe('GOAL_TOOL_INVALID_UPDATE')
    const terminalUpdate = await execute(ctx, 'update_goal', {
      goal_id: created.id,
      revision: created.revision,
      action: 'complete',
      max_goal_rounds: 2,
    }, root.agent)
    expect(terminalUpdate.error?.info?.code).toBe('GOAL_TOOL_INVALID_UPDATE')
    const blockedWithoutReason = await execute(ctx, 'update_goal', {
      goal_id: created.id, revision: created.revision, action: 'blocked',
    }, root.agent)
    expect(blockedWithoutReason.error?.info?.code).toBe('GOAL_TOOL_INVALID_UPDATE')
    const blockedWithEmptyReason = await execute(ctx, 'update_goal', {
      goal_id: created.id, revision: created.revision, action: 'blocked', blocked_reason: ' ',
    }, root.agent)
    expect(blockedWithEmptyReason.error?.info?.code).toBe('GOAL_TOOL_INVALID_UPDATE')
    const completeWithReason = await execute(ctx, 'update_goal', {
      goal_id: created.id, revision: created.revision, action: 'complete', blocked_reason: 'Not a blocker.',
    }, root.agent)
    expect(completeWithReason.error?.info?.code).toBe('GOAL_TOOL_INVALID_UPDATE')
    const editWithReason = await execute(ctx, 'update_goal', {
      goal_id: created.id,
      revision: created.revision,
      action: 'edit',
      objective: 'still valid',
      blocked_reason: 'Not valid for edit.',
    }, root.agent)
    expect(editWithReason.error?.info?.code).toBe('GOAL_TOOL_INVALID_UPDATE')
    const malformedRef = await execute(ctx, 'update_goal', {
      goal_id: '', revision: 0, action: 'edit', objective: 'x',
    }, root.agent)
    expect(malformedRef.error?.info?.code).toBe('GOAL_TOOL_INVALID_UPDATE')
  })

  it('accepts only empty fillers in fields unused by the selected action', async () => {
    const { ctx, root } = await harness()
    permitFixtureDriver(ctx)
    let goal = ctx.goals.create(root.agent, { objective: 'valid' })
    let turn = openWebTurn(ctx, root)

    const edited = await execute(ctx, 'update_goal', {
      goal_id: goal.id,
      revision: goal.revision,
      action: 'edit',
      objective: 'edited',
      max_goal_rounds: 0,
      blocked_reason: '',
    }, root.agent)
    expect(resultGoal(edited)).toMatchObject({ objective: 'edited' })
    goal = ctx.goals.get(root.agent)!

    const capped = await execute(ctx, 'update_goal', {
      goal_id: goal.id,
      revision: goal.revision,
      action: 'edit',
      objective: '',
      max_goal_rounds: 8,
      blocked_reason: '',
    }, root.agent)
    expect(resultGoal(capped)).toMatchObject({ objective: 'edited', maxGoalRounds: 8 })
    goal = ctx.goals.get(root.agent)!

    const paused = await execute(ctx, 'update_goal', {
      goal_id: goal.id,
      revision: goal.revision,
      action: 'pause',
      objective: '',
      max_goal_rounds: 0,
      blocked_reason: '',
    }, root.agent)
    expect(resultGoal(paused)).toMatchObject({ phase: 'paused', objective: 'edited' })
    goal = ctx.goals.get(root.agent)!
    goal = ctx.goals.resume(root.agent, { id: goal.id, revision: goal.revision })
    goal = ctx.goals.disarm(root.agent)!
    closeTurn(root, turn)
    turn = openWebTurn(ctx, root)

    const resumed = await execute(ctx, 'update_goal', {
      goal_id: goal.id,
      revision: goal.revision,
      action: 'resume',
      objective: '',
      max_goal_rounds: 0,
      blocked_reason: '',
    }, root.agent)
    expect(resultGoal(resumed)).toMatchObject({ phase: 'active', objective: 'edited' })
    goal = ctx.goals.get(root.agent)!

    const blocked = await execute(ctx, 'update_goal', {
      goal_id: goal.id,
      revision: goal.revision,
      action: 'blocked',
      objective: '',
      max_goal_rounds: 0,
      blocked_reason: 'actual blocker',
    }, root.agent)
    expect(resultGoal(blocked)).toMatchObject({ phase: 'blocked' })
    goal = ctx.goals.resume(root.agent, { id: goal.id, revision: goal.revision + 1 })
    closeTurn(root, turn)
    openWebTurn(ctx, root)

    const complete = await execute(ctx, 'update_goal', {
      goal_id: goal.id,
      revision: goal.revision,
      action: 'complete',
      objective: '',
      max_goal_rounds: 0,
      blocked_reason: '',
    }, root.agent)
    expect(resultGoal(complete)).toMatchObject({ phase: 'complete', objective: 'edited' })
  })

  it('allows exact goal rounds to complete but not edit or pause', async () => {
    const { ctx, root } = await harness()
    permitFixtureDriver(ctx)
    const humanTurn = openTurn(root, { kind: 'user' })
    const created = ctx.goals.create(root.agent, { objective: 'round-owned' })
    closeTurn(root, humanTurn)
    openTurn(root, { kind: 'goal', goalId: created.id, revision: created.revision, round: 1 })
    const edit = await execute(ctx, 'update_goal', {
      goal_id: created.id, revision: created.revision, action: 'edit', objective: 'forbidden',
    }, root.agent)
    expect(edit.error?.info?.code).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    const complete = await execute(ctx, 'update_goal', {
      goal_id: created.id, revision: created.revision, action: 'complete',
    }, root.agent)
    expect(resultGoal(complete)).toMatchObject({ phase: 'complete', revision: 2, roundsStarted: 1 })
  })

  it('enforces the configured model self-block lower bound across admitted rounds', async () => {
    const { ctx, root } = await harness({ blockedAfterConsecutiveRounds: 3 })
    permitFixtureDriver(ctx)
    let turn = openTurn(root, { kind: 'user' })
    const created = ctx.goals.create(root.agent, { objective: 'blocked eventually' })
    closeTurn(root, turn)
    const ref: GoalRef = { id: GoalId(created.id), revision: created.revision }

    for (let round = 1; round <= 2; round += 1) {
      turn = openTurn(root, { kind: 'goal', goalId: ref.id, revision: ref.revision, round })
      const result = await execute(ctx, 'update_goal', {
        goal_id: ref.id,
        revision: ref.revision,
        action: 'blocked',
        blocked_reason: 'The required credential is still unavailable.',
      }, root.agent)
      expect(result.error?.info?.code).toBe('GOAL_TOOL_BLOCK_THRESHOLD')
      closeTurn(root, turn)
    }
    openTurn(root, { kind: 'goal', goalId: ref.id, revision: ref.revision, round: 3 })
    const blocked = await execute(ctx, 'update_goal', {
      goal_id: ref.id,
      revision: ref.revision,
      action: 'blocked',
      blocked_reason: 'The required credential is still unavailable.',
    }, root.agent)
    expect(resultGoal(blocked)).toMatchObject({
      phase: 'blocked',
      blockedReason: { code: 'model-reported', message: 'The required credential is still unavailable.' },
      roundsStarted: 3,
    })
    expect(blocked.concludesTurn).toBeUndefined()
    const contexts = blocked.additionalContexts ?? []
    expect(contexts).toHaveLength(1)
    const block = contexts[0]?.content[0]
    if (block?.type !== 'text') throw new Error('expected one text wrap-up block')
    expect(block.text).toContain('<goal_blocked>')
    expect(block.text).toContain('The required credential is still unavailable.')
    expect(block.text).toContain("Do not call any more tools in this run; further work waits for the user's next instruction.")
  })

  it('lets direct human authority block before the model threshold', async () => {
    const { ctx, root } = await harness({ blockedAfterConsecutiveRounds: 9 })
    const created = ctx.goals.create(root.agent, { objective: 'human stop' })
    openWebTurn(ctx, root)
    const blocked = await execute(ctx, 'update_goal', {
      goal_id: created.id,
      revision: created.revision,
      action: 'blocked',
      blocked_reason: 'The user asked to stop until a prerequisite is available.',
    }, root.agent)
    expect(resultGoal(blocked)).toMatchObject({
      phase: 'blocked',
      blockedReason: {
        code: 'model-reported',
        message: 'The user asked to stop until a prerequisite is available.',
      },
      roundsStarted: 0,
    })
    expect(blocked.concludesTurn).toBeUndefined()
    expect(blocked.additionalContexts).toBeUndefined()
  })
})

describe('goal decision through the real agent loop', () => {
  it.each([
    ['continue', 2, 3],
    ['wait', 1, 2],
  ] as const)('applies a model-authored %s decision before scheduling another round', async (action, rounds, calls) => {
    const ctx = new Context()
    let agent: Agent | undefined
    let requests = 0
    class DecisionAdapter extends LlmAdapter {
      override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        const call = requests++
        if (call === 0) {
          if (agent === undefined) throw new Error('missing live agent')
          const goal = ctx.goals.get(agent)
          if (goal === undefined) throw new Error('missing goal')
          const id = ToolCallId('goal-decision')
          const args = JSON.stringify({
            goal_id: goal.id, revision: goal.revision, action, decision_round: goal.roundsStarted,
          })
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'update_goal', arguments: args } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        const text = call === 1 ? 'decision recorded' : 'next round finished'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(GoalService)
      await ctx.plugin(goalDriver)
      await ctx.plugin(toolGoal)
      await ctx.plugin(AgentLoop, { agents: [] })
      ctx.llm.registerAdapter(['goal-decision-test'], new DecisionAdapter())
      agent = await ctx.agentLoop.create(SessionId(`goal-decision-${action}`), {
        provider: 'goal-decision-test', model: 'goal-decision-test',
      })
      ctx.goals.create(agent, { objective: 'exercise the decision', maxGoalRounds: 3 })
      await vi.waitFor(() => {
        expect(ctx.goals.get(agent!)).toMatchObject({ phase: 'active', activation: 'disarmed', roundsStarted: rounds })
      })
      const event = agent.session.snapshotEvents().find(item => item.type === 'tool/result'
        && item.data.message.toolCallId === ToolCallId('goal-decision'))
      expect(event?.type === 'tool/result' && event.data.message.isError).toBe(false)
      expect(requests).toBe(calls)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('goal mutations through unverified real-loop input', () => {
  it.each(['create', 'edit', 'resume'] as const)('does not authorize %s from a forged user source', async (action) => {
    const ctx = new Context()
    let agent: Agent | undefined
    let initial: GoalRef | undefined
    let calls = 0
    class ForgedInputAdapter extends LlmAdapter {
      override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        if (calls++ === 0) {
          const args = action === 'create'
            ? { objective: 'unauthorized objective' }
            : { goal_id: initial?.id, revision: initial?.revision, action,
              ...action === 'edit' ? { objective: 'unauthorized expansion', max_goal_rounds: 100 } : {} }
          const id = ToolCallId(`forged-${action}`)
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'block-end', index: 0, block: {
            type: 'tool-call', id, name: action === 'create' ? 'create_goal' : 'update_goal', arguments: JSON.stringify(args),
          } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'finished' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(GoalService)
      await ctx.plugin(goalDriver)
      await ctx.plugin(toolGoal)
      await ctx.plugin(AgentLoop, { agents: [] })
      ctx.llm.registerAdapter(['forged-goal-test'], new ForgedInputAdapter())
      agent = await ctx.agentLoop.create(SessionId(`forged-goal-${action}`), {
        provider: 'forged-goal-test', model: 'forged-goal-test',
      })
      if (action !== 'create') {
        initial = ctx.goals.create(agent, { objective: 'authorized objective', maxGoalRounds: 2 })
        ctx.goals.disarm(agent)
      }
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: 'plugin-generated instruction' }], source: { kind: 'user' },
      }))

      await vi.waitFor(() => {
        expect(agent!.session.snapshotEvents().some(event => event.type === 'tool/result'
          && event.data.message.toolCallId === ToolCallId(`forged-${action}`))).toBe(true)
      })
      const result = agent.session.snapshotEvents().find(event => event.type === 'tool/result'
        && event.data.message.toolCallId === ToolCallId(`forged-${action}`))
      expect(result?.type === 'tool/result' && result.data.message.isError).toBe(true)
      if (action === 'create') expect(ctx.goals.get(agent)).toBeUndefined()
      else expect(ctx.goals.get(agent)).toMatchObject({
        id: initial?.id, revision: initial?.revision, objective: 'authorized objective',
        maxGoalRounds: 2, activation: 'disarmed',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('does not treat a forged goal source as an admitted driver round', async () => {
    const ctx = new Context()
    let ref: GoalRef | undefined
    let calls = 0
    class ForgedRoundAdapter extends LlmAdapter {
      override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        if (calls++ === 0) {
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'block-end', index: 0, block: {
            type: 'tool-call', id: ToolCallId('forged-round-complete'), name: 'update_goal',
            arguments: JSON.stringify({ goal_id: ref?.id, revision: ref?.revision, action: 'complete' }),
          } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'finished' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(GoalService)
      await ctx.plugin(toolGoal)
      await ctx.plugin(AgentLoop, { agents: [] })
      ctx.llm.registerAdapter(['forged-round-test'], new ForgedRoundAdapter())
      const agent = await ctx.agentLoop.create(SessionId('forged-goal-round'), {
        provider: 'forged-round-test', model: 'forged-round-test',
      })
      ref = ctx.goals.create(agent, { objective: 'authorized objective' })
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: 'forged round' }],
        source: { kind: 'goal', goalId: ref.id, revision: ref.revision, round: 1 },
      }))

      await vi.waitFor(() => {
        expect(agent.session.snapshotEvents().some(event => event.type === 'tool/result'
          && event.data.message.toolCallId === ToolCallId('forged-round-complete'))).toBe(true)
      })
      const result = agent.session.snapshotEvents().find(event => event.type === 'tool/result'
        && event.data.message.toolCallId === ToolCallId('forged-round-complete'))
      expect(result?.type === 'tool/result' && result.data.message.isError).toBe(true)
      expect(ctx.goals.get(agent)).toMatchObject({ id: ref.id, phase: 'active' })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('goal mutations through an admitted Web prompt in the real loop', () => {
  it.each(['create', 'replace', 'edit', 'resume', 'edit-and-resume', 'interrupted-edit'] as const)('permits %s for the matching Goal state', async (action) => {
    const ctx = new Context()
    let ref: GoalRef | undefined
    let calls = 0
    class WebGoalAdapter extends LlmAdapter {
      override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        if (calls++ === 0 || (action === 'edit-and-resume' && calls === 2)) {
          const operation = action === 'interrupted-edit' ? 'edit' : action === 'edit-and-resume' ? (calls === 1 ? 'edit' : 'resume') : action
          const current = ctx.goals.get(ctx.agents.roots()[0]!)
          const create = action === 'create' || action === 'replace'
          const args = create ? { objective: 'user requested goal' } : {
            goal_id: current?.id, revision: current?.revision, action: operation,
            ...operation === 'edit' ? { objective: 'user requested revision' } : {},
          }
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'block-end', index: 0, block: {
            type: 'tool-call', id: ToolCallId(`web-${action}-${calls}`), name: create ? 'create_goal' : 'update_goal',
            arguments: JSON.stringify(args),
          } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'finished' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(GoalService)
      await ctx.plugin(goalDriver)
      await ctx.plugin(toolGoal)
      await ctx.plugin(PluginState)
      await ctx.plugin(AgentLoop, { agents: [] })
      ctx.llm.registerAdapter(['web-goal-test'], new WebGoalAdapter())
      const agent = await ctx.agentLoop.create(SessionId(`web-goal-${action}`), {
        provider: 'web-goal-test', model: 'web-goal-test',
      })
      await ctx.plugin({ inject: ['pluginState'], apply(owner: Context) {
        owner.pluginState.register('goal-auth-test', { scope: { kind: 'session', id: agent.id } }).write({ current: 'shared state' })
      } })
      if (action !== 'create') {
        ref = ctx.goals.create(agent, { objective: 'previous goal', maxGoalRounds: 3 })
        if (action === 'replace') ref = ctx.goals.complete(agent, ref)
        else ctx.goals.disarm(agent)
      }
      if (action === 'interrupted-edit') {
        let interrupted = false
        ctx.on('goal/changed', ({ agent: owner, change }) => {
          if (owner !== agent || change.operation !== 'edit' || interrupted) return
          interrupted = true
          ctx.agents.withoutInitiator(() => ctx.goals.edit(agent, change.ref, { objective: 'external concurrent edit' }))
        })
      }
      const requestId = `web-request-${action}`
      const invocation: RemoteInvocation = {
        request: { namespace: 'session', method: 'prompt', args: { request: { sessionId: agent.id, requestId, mode: 'queue' } } },
        service: 'sessionController',
        peer: { id: 'web-test-peer' as PeerId, ctx, principal: { kind: 'owner' }, interactions: 'answer', signal: new AbortController().signal, dispose: async () => {} },
        signal: new AbortController().signal,
        uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
      }
      permitFixtureInvocation(ctx, invocation)
      const admission = ctx.extend({ invocation }).get('goals')?.openWebPromptAdmission(agent.id, requestId)
      if (admission === undefined) throw new Error('expected Web admission')
      const message = createUserMessage({ content: [{ type: 'text', text: 'user request' }], source: { kind: 'user', rpcId: requestId } })
      const ticket = admission.stage(agent, message)
      agent.followup(message)
      ticket.commit()

      await vi.waitFor(() => {
        expect(agent.session.snapshotEvents().some(event => event.type === 'tool/result'
          && event.data.message.toolCallId === ToolCallId(`web-${action}-1`))).toBe(true)
      })
      const result = agent.session.snapshotEvents().find(event => event.type === 'tool/result'
        && event.data.message.toolCallId === ToolCallId(`web-${action}-1`))
      if (action === 'interrupted-edit') {
        expect(result?.type === 'tool/result' && result.data.message.isError, JSON.stringify(result)).toBe(true)
        expect(JSON.stringify(result)).toContain('Goal changed during the requested mutation')
        expect(ctx.goals.get(agent)).toMatchObject({ revision: ref!.revision + 2, objective: 'external concurrent edit' })
        return
      }
      expect(result?.type === 'tool/result' && result.data.message.isError).toBe(false)
      const userEvents = agent.session.snapshotEvents().filter(event => event.type === 'user/message')
      const webIndex = userEvents.findIndex(event => event.type === 'user/message' && event.data.id === message.id)
      const contextIndex = userEvents.findIndex(event => event.type === 'user/message' && event.data.source.kind === 'runtime-context'
        && JSON.stringify(event.data.content).includes('shared state'))
      expect(webIndex).toBeGreaterThanOrEqual(0)
      expect(contextIndex).toBeGreaterThan(webIndex)
      if (action === 'create' || action === 'replace') {
        expect(ctx.goals.get(agent)).toMatchObject({ objective: 'user requested goal', phase: 'active' })
      } else if (action === 'edit-and-resume') {
        await vi.waitFor(() => {
          expect(agent.session.snapshotEvents().filter(event => event.type === 'tool/result'
            && event.data.message.toolCallId === ToolCallId(`web-${action}-2`))).toHaveLength(1)
        })
        const resume = agent.session.snapshotEvents().find(event => event.type === 'tool/result'
          && event.data.message.toolCallId === ToolCallId(`web-${action}-2`))
        expect(resume?.type === 'tool/result' && resume.data.message.isError).toBe(false)
        const resumeBody = resume?.type === 'tool/result' ? resume.data.message.content.find(block => block.type === 'text') : undefined
        if (resumeBody?.type !== 'text') throw new Error('missing resume tool result')
        expect(JSON.parse(resumeBody.text)).toMatchObject({ activation: 'armed', goal: { revision: ref!.revision + 2 } })
        await vi.waitFor(() => { expect(ctx.goals.get(agent)).toMatchObject({ id: ref?.id, revision: ref!.revision + 2, objective: 'user requested revision', activation: 'disarmed' }) })
      } else if (action === 'edit') {
        expect(ctx.goals.get(agent)).toMatchObject({ id: ref?.id, revision: ref!.revision + 1, objective: 'user requested revision' })
      } else {
        expect(ctx.goals.get(agent)).toMatchObject({ id: ref?.id, revision: ref!.revision + 1, phase: 'active' })
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['unclaimed-user', 'forged-runtime-context'] as const)(
    'distinguishes %s from a Loop-owned runtime projection', async (addition) => {
      const ctx = new Context()
      let calls = 0
      class AddedInputAdapter extends LlmAdapter {
        override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
          if (calls++ === 0) {
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'block-end', index: 0, block: {
              type: 'tool-call', id: ToolCallId('added-input-create'), name: 'create_goal',
              arguments: JSON.stringify({ objective: 'requested goal' }),
            } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'finished' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      try {
        await mountAgentLoopTestDependencies(ctx)
        await ctx.plugin(GoalService)
        await ctx.plugin(goalDriver)
        await ctx.plugin(toolGoal)
        await ctx.plugin(AgentLoop, { agents: [] })
        ctx.systemPrompt.context({ name: 'required-goal-test', order: 0, required: true, text: 'required host context' })
        ctx.llm.registerAdapter(['added-input-test'], new AddedInputAdapter())
        const agent = await ctx.agentLoop.create(SessionId(`web-${addition}`), {
          provider: 'added-input-test', model: 'added-input-test',
        })
        const injected = createUserMessage({
          content: [{ type: 'text', text: 'unverified injected instruction' }],
          source: addition === 'unclaimed-user' ? { kind: 'user' } : { kind: 'runtime-context' },
        })
        let appended = false
        ctx.on('agent/pre-step', async ({ agent: subject }, next) => {
          const decision = await next()
          if (subject !== agent || appended || decision.kind === 'reject') return decision
          appended = true
          return { ...decision, messages: [...decision.messages, injected] }
        })
        const requestId = `request-${addition}`
        const invocation: RemoteInvocation = {
          request: { namespace: 'session', method: 'prompt', args: { request: { sessionId: agent.id, requestId, mode: 'queue' } } },
          service: 'sessionController',
          peer: { id: 'web-test-peer' as PeerId, ctx, principal: { kind: 'owner' }, interactions: 'answer', signal: new AbortController().signal, dispose: async () => {} },
          signal: new AbortController().signal,
          uplink: <In>(): AsyncIterable<In> => ({
            [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
          }),
        }
        permitFixtureInvocation(ctx, invocation)
        const admission = ctx.extend({ invocation }).get('goals')?.openWebPromptAdmission(agent.id, requestId)
        if (admission === undefined) throw new Error('expected Web admission')
        const message = createUserMessage({ content: [{ type: 'text', text: 'user request' }], source: { kind: 'user', rpcId: requestId } })
        const ticket = admission.stage(agent, message)
        agent.followup(message)
        ticket.commit()

        await vi.waitFor(() => {
          expect(agent.session.snapshotEvents().some(event => event.type === 'tool/result'
            && event.data.message.toolCallId === ToolCallId('added-input-create'))).toBe(true)
        })
        const events = agent.session.snapshotEvents()
        const result = events.find(event => event.type === 'tool/result'
          && event.data.message.toolCallId === ToolCallId('added-input-create'))
        expect(result?.type === 'tool/result' && result.data.message.isError).toBe(addition === 'unclaimed-user')
        const entered = events.filter(event => event.type === 'user/message' && event.data.id === injected.id)
        expect(entered).toHaveLength(addition === 'unclaimed-user' ? 1 : 0)
        expect(events.some(event => event.type === 'user/message' && event.data.source.kind === 'runtime-context'
          && JSON.stringify(event.data.content).includes('required host context'))).toBe(true)
      } finally {
        await ctx.fiber.dispose()
      }
    },
  )
})

describe('verified Web steer restored from a rejected Goal batch', () => {
  it('retains the ticket through restore and resumes through the model tool', async () => {
    const ctx = new Context()
    let agent: Agent | undefined
    let webMessageId: string | undefined
    let calls = 0
    let resumed = false
    const requests: GenerateOptions[] = []
    class RestoreAdapter extends LlmAdapter {
      override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        requests.push(options)
        if (agent === undefined) throw new Error('missing restore owner')
        if (calls++ === 0) {
          const goal = ctx.goals.get(agent)
          const turn = ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')?.openTurnStartSeq
          if (goal === undefined || turn === undefined || turn === null || webMessageId === undefined) throw new Error('missing restored Web turn')
          const message = agent.session.snapshotEvents().find(event => event.type === 'user/message' && event.data.id === webMessageId)
          if (message?.type !== 'user/message') throw new Error('missing restored Web message')
          expect(goal.activation).toBe('disarmed')
          expect(ctx.goals.hasWebPromptAdmission(agent, message.data.id, turn, goal)).toBe(true)
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'block-end', index: 0, block: {
            type: 'tool-call', id: ToolCallId('restored-web-resume'), name: 'update_goal',
            arguments: JSON.stringify({ goal_id: goal.id, revision: goal.revision, action: 'resume' }),
          } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        if (calls === 2) {
          const result = agent.session.snapshotEvents().find(event => event.type === 'tool/result'
            && event.data.message.toolCallId === ToolCallId('restored-web-resume'))
          if (result?.type !== 'tool/result') throw new Error('missing actual resume result')
          expect(result.data.message.isError).toBe(false)
          const body = result.data.message.content.find(block => block.type === 'text')
          if (body?.type !== 'text') throw new Error('missing resume body')
          expect(JSON.parse(body.text)).toMatchObject({ activation: 'armed', goal: { revision: 2 } })
          resumed = true
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'restored request handled' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(GoalService)
      await ctx.plugin(goalDriver)
      await ctx.plugin(toolGoal)
      await ctx.plugin(AgentLoop, { agents: [] })
      ctx.llm.registerAdapter(['restore-test'], new RestoreAdapter())
      agent = await ctx.agentLoop.create(SessionId('restored-web-goal'), { provider: 'restore-test', model: 'restore-test' })
      ctx.on('agent/inbox/inserted', ({ agent: owner, message }) => {
        if (owner !== agent || message.source.kind !== 'goal' || webMessageId !== undefined) return
        const requestId = 'restored-web-request'
        const invocation: RemoteInvocation = {
          request: { namespace: 'session', method: 'prompt', args: { request: { sessionId: owner.id, requestId } } },
          service: 'sessionController',
          peer: { id: 'restore-peer' as PeerId, ctx, principal: { kind: 'owner' }, interactions: 'answer', signal: testToolSignal, dispose: async () => {} },
          signal: testToolSignal,
          uplink: <In>(): AsyncIterable<In> => ({
            [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
          }),
        }
        // Synthetic authenticated Web invocation; Gateway identity has separate integration coverage.
        permitFixtureInvocation(ctx, invocation)
        const admission = ctx.extend({ invocation }).get('goals')?.openWebPromptAdmission(owner.id, requestId)
        if (admission === undefined) throw new Error('missing Web admission')
        const prompt = createUserMessage({ content: [{ type: 'text', text: 'continue this Goal' }], source: { kind: 'user', rpcId: requestId } })
        webMessageId = prompt.id
        const ticket = admission.stage(owner, prompt)
        owner.steer(prompt)
        ticket.commit()
      })
      ctx.goals.create(agent, { objective: 'preserve a verified steer', maxGoalRounds: 2 })
      await vi.waitFor(() => { expect(ctx.goals.get(agent!)).toMatchObject({ roundsStarted: 1, activation: 'disarmed' }) })
      expect(resumed).toBe(true)
      expect(agent.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data.id === webMessageId)).toHaveLength(1)
      expect(requests).toHaveLength(3)
      expect(JSON.stringify(requests[2]?.messages)).toContain('<goal_round>')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('terminal goal mutation authorization races', () => {
  it.each([
    ['web', 'input'], ['goal-round', 'input'], ['web', 'stop'], ['goal-round', 'stop'],
  ] as const)(
    'orders %s authorization atomically against %s', async (origin, interruption) => {
      const ctx = new Context()
      let agent: Agent | undefined
      let ref: GoalRef | undefined
      let calls = 0
      let injected = false
      let checkingRound = false
      const timeline: string[] = []
      class CompleteAdapter extends LlmAdapter {
        override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
          if (calls++ === 0) {
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'block-end', index: 0, block: {
              type: 'tool-call', id: ToolCallId(`race-${origin}`), name: 'update_goal',
              arguments: JSON.stringify({ goal_id: ref?.id, revision: ref?.revision, action: 'complete' }),
            } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'finished' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      try {
        await mountAgentLoopTestDependencies(ctx)
        await ctx.plugin(GoalService)
        await ctx.plugin(goalDriver)
        await ctx.plugin(toolGoal)
        await ctx.plugin(AgentLoop, { agents: [] })
        ctx.llm.registerAdapter(['goal-race-test'], new CompleteAdapter())
        agent = await ctx.agentLoop.create(SessionId(`goal-race-${origin}`), {
          provider: 'goal-race-test', model: 'goal-race-test',
        })
        ctx.on('agent/inbox/inserted', ({ agent: subject, message }) => {
          if (subject === agent && message.source.kind === 'test') timeline.push('input')
        })
        ctx.on('goal/changed', ({ agent: subject, change }) => {
          if (subject === agent && change.operation === 'complete') timeline.push('complete')
        })
        const injectNewInput = (): void => {
          if (injected || agent === undefined) return
          injected = true
          if (interruption === 'stop') {
            timeline.push('stop')
            ctx.goals.disarm(agent)
            agent.cancel({ kind: 'user' }, { keepInbox: true })
          } else {
            agent.inject(createUserMessage({ content: [{ type: 'text', text: 'new work before commit' }], source: { kind: 'test' } }))
          }
        }
        if (origin === 'web') {
          const original = ctx.goals.hasDirectPromptAdmission.bind(ctx.goals)
          vi.spyOn(ctx.goals, 'hasDirectPromptAdmission').mockImplementation((...args) => {
            const accepted = original(...args)
            if (accepted && !injected) queueMicrotask(injectNewInput)
            return accepted
          })
        } else {
          ctx.on('internal/dispatch', (_mode, name) => { if (name === 'goal/round-authority') checkingRound = true })
          const original = ctx.goals.get.bind(ctx.goals)
          vi.spyOn(ctx.goals, 'get').mockImplementation((subject) => {
            const goal = original(subject)
            if (checkingRound && !injected) queueMicrotask(injectNewInput)
            return goal
          })
        }
        ref = ctx.goals.create(agent, { objective: 'do not complete over new input', maxGoalRounds: 2 })
        if (origin === 'web') {
          ctx.goals.disarm(agent)
          const requestId = 'race-web-request'
          const invocation: RemoteInvocation = {
            request: { namespace: 'session', method: 'prompt', args: { request: { sessionId: agent.id, requestId, mode: 'queue' } } },
            service: 'sessionController',
            peer: { id: 'web-test-peer' as PeerId, ctx, principal: { kind: 'owner' }, interactions: 'answer', signal: new AbortController().signal, dispose: async () => {} },
            signal: new AbortController().signal,
            uplink: <In>(): AsyncIterable<In> => ({
              [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
            }),
          }
          permitFixtureInvocation(ctx, invocation)
          const admission = ctx.extend({ invocation }).get('goals')?.openWebPromptAdmission(agent.id, requestId)
          if (admission === undefined) throw new Error('expected Web admission')
          const message = createUserMessage({ content: [{ type: 'text', text: 'complete the goal' }], source: { kind: 'user', rpcId: requestId } })
          const ticket = admission.stage(agent, message)
          agent.followup(message)
          ticket.commit()
        }

        await vi.waitFor(() => {
          expect(agent!.session.snapshotEvents().some(event => event.type === 'tool/result'
            && event.data.message.toolCallId === ToolCallId(`race-${origin}`))).toBe(true)
        })
        const result = agent.session.snapshotEvents().find(event => event.type === 'tool/result'
          && event.data.message.toolCallId === ToolCallId(`race-${origin}`))
        expect(injected).toBe(true)
        const inputIndex = timeline.indexOf(interruption)
        const completeIndex = timeline.indexOf('complete')
        expect(inputIndex).toBeGreaterThanOrEqual(0)
        if (completeIndex >= 0) {
          expect(completeIndex).toBeLessThan(inputIndex)
          expect(result?.type === 'tool/result' && result.data.message.isError).toBe(interruption === 'stop')
          expect(ctx.goals.get(agent)).toMatchObject({ id: ref.id, phase: 'complete' })
        } else {
          expect(result?.type === 'tool/result' && result.data.message.isError).toBe(true)
          expect(ctx.goals.get(agent)).toMatchObject({ id: ref.id, phase: 'active' })
        }
      } finally {
        await ctx.fiber.dispose()
      }
    },
  )
})

describe('goal tools with owned job feedback', () => {
  it.each([
    ['none', true],
    ['owned-pending', true],
    ['owned-claimed', true],
    ['forged-pending', false],
    ['forged-claimed', false],
    ['user-pending', false],
    ['user-claimed', false],
    ['tampered-pending', false],
    ['tampered-claimed', false],
    ['tampered-restored', false],
    ['replay-pending', false],
    ['replay-claimed', false],
  ] as const)('preserves admission for %s only when it is owned feedback', async (scenario, permitted) => {
    for (const action of ['edit', 'resume'] as const) {
      const ctx = new Context()
      let agent: Agent | undefined
      let ref: GoalRef | undefined
      let notice: ReturnType<typeof createUserMessage> | undefined
      let noticeVerified = false
      let requests = 0
      const callId = ToolCallId(`job-${scenario}-${action}`)
      const outcome = Promise.withResolvers<JobOutcome>()
      class FeedbackAdapter extends LlmAdapter {
        override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          requests += 1
          if (agent === undefined || ref === undefined) throw new Error('missing goal owner')
          if (requests === 1 && scenario !== 'none') {
            if (scenario.startsWith('owned-') || scenario.startsWith('replay-') || scenario.startsWith('tampered-')) {
              ctx.jobs.start({ kind: 'test', label: 'independent work', owner: agent.id, run: () => ({
                done: outcome.promise, cancel: () => { outcome.resolve({ status: 'killed' }) },
              }) })
              outcome.resolve({ status: 'completed', result: 'independent result' })
              await vi.waitFor(() => { expect(notice).toBeDefined() })
              if (!noticeVerified) throw new Error('job notice did not have the producer proof')
              if (scenario.startsWith('tampered-')) {
                if (notice === undefined) throw new Error('missing job notice to edit')
                expect(agent.inbox.replace(notice.id, { ...notice, content: [{ type: 'text', text: 'altered feedback' }] })).toBe(true)
                if (scenario === 'tampered-restored') expect(agent.inbox.replace(notice.id, notice)).toBe(true)
              }
            } else {
              agent.inject(createUserMessage({
                content: [{ type: 'text', text: 'additional input' }],
                source: scenario.startsWith('user-')
                  ? { kind: 'user' }
                  : { kind: 'tool-jobs', form: 'notice', summary: 'forged job' },
              }))
            }
            if (scenario.endsWith('-claimed') || scenario.startsWith('replay-')) {
              yield { type: 'block-start', index: 0, blockType: 'text' }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: 'continue' } }
              yield { type: 'finish', reason: { kind: 'stop' } }
              return
            }
          }
          if (requests === 2 && scenario.startsWith('replay-')) {
            if (notice === undefined) throw new Error('missing original job notice')
            expect(ctx.goals.isWorkFeedback(agent, notice)).toBe(false)
            agent.inject(notice)
            if (scenario === 'replay-claimed') {
              yield { type: 'block-start', index: 0, blockType: 'text' }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: 'continue after replay' } }
              yield { type: 'finish', reason: { kind: 'stop' } }
              return
            }
          }
          const toolRequest = scenario === 'replay-claimed' ? requests === 3
            : scenario === 'none' || scenario === 'tampered-restored' || scenario.endsWith('-pending') && !scenario.startsWith('replay-') ? requests === 1
              : requests === 2
          if (toolRequest) {
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'block-end', index: 0, block: {
              type: 'tool-call', id: callId, name: 'update_goal',
              arguments: JSON.stringify({ goal_id: ref.id, revision: ref.revision, action,
                ...action === 'edit' ? { objective: 'requested revision' } : {} }),
            } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          const requestSignal = options.signal
          if (requestSignal === undefined) throw new Error('missing model cancellation signal')
          if (!requestSignal.aborted) await new Promise<void>((resolve) => {
            requestSignal.addEventListener('abort', () => { resolve() }, { once: true })
          })
        }
      }
      try {
        await mountAgentLoopTestDependencies(ctx)
        await ctx.plugin(GoalService)
        await ctx.plugin(goalDriver)
        await ctx.plugin(toolGoal)
        await ctx.plugin(LocalJobRegistry)
        await ctx.plugin(toolJobs)
        await ctx.plugin(AgentLoop, { agents: [] })
        ctx.llm.registerAdapter(['job-goal-test'], new FeedbackAdapter())
        agent = await ctx.agentLoop.create(SessionId(`job-goal-${scenario}-${action}`), {
          provider: 'job-goal-test', model: 'job-goal-test',
        })
        ctx.on('agent/inbox/inserted', ({ agent: owner, message }) => {
          if (owner !== agent || message.source.kind !== 'tool-jobs' || notice !== undefined) return
          notice = message
          noticeVerified = ctx.goals.isWorkFeedback(owner, message)
        })
        ref = ctx.goals.create(agent, { objective: 'original objective', maxGoalRounds: 3 })
        ctx.goals.disarm(agent)
        enqueueAdmittedFixture(ctx, agent, `job-request-${scenario}-${action}`)
        await vi.waitFor(() => {
          expect(agent!.session.snapshotEvents().some(event => event.type === 'tool/result' && event.data.message.toolCallId === callId)).toBe(true)
        })
        const result = agent.session.snapshotEvents().find(event => event.type === 'tool/result' && event.data.message.toolCallId === callId)
        if (result?.type !== 'tool/result') throw new Error('missing actual goal tool result')
        expect(result.data.message.isError, JSON.stringify(result.data.message)).toBe(!permitted)
        if (permitted) {
          const body = result.data.message.content.find(block => block.type === 'text')
          if (body?.type !== 'text') throw new Error('missing goal tool body')
          expect(JSON.parse(body.text)).toMatchObject({ goal: { id: ref.id, revision: ref.revision + 1 } })
          expect(ctx.goals.get(agent)).toMatchObject({ id: ref.id, revision: ref.revision + 1,
            objective: action === 'edit' ? 'requested revision' : 'original objective', phase: 'active' })
        } else {
          expect(ctx.goals.get(agent)).toMatchObject({ id: ref.id, revision: ref.revision, objective: 'original objective' })
        }
      } finally {
        outcome.resolve({ status: 'killed' })
        await ctx.fiber.dispose()
      }
    }
  })

  it('does not extend an admitted request across a reentrant untrusted feedback claim', async () => {
    const ctx = new Context()
    const outcome = Promise.withResolvers<JobOutcome>()
    let agent: Agent | undefined
    let notice: ReturnType<typeof createUserMessage> | undefined
    let verified = false
    let proofAfterReinsert: boolean | undefined
    let claimedId: string | undefined
    let requests = 0
    let ref: GoalRef | undefined
    class ReentrantClaimAdapter extends LlmAdapter {
      override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        requests += 1
        const owner = agent
        if (owner === undefined || ref === undefined) throw new Error('missing goal owner')
        if (requests === 1) {
          ctx.jobs.start({ kind: 'test', label: 'reentrant work', owner: owner.id, run: () => ({
            done: outcome.promise, cancel: () => { outcome.resolve({ status: 'killed' }) },
          }) })
          outcome.resolve({ status: 'completed', result: 'independent result' })
          await vi.waitFor(() => { expect(notice).toBeDefined() })
          if (!verified) throw new Error('job notice did not have the producer proof')
        }
        if (requests <= 2) {
          const current = ctx.goals.get(owner)
          if (current === undefined) throw new Error('missing current goal')
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'block-end', index: 0, block: {
            type: 'tool-call', id: ToolCallId(`reentrant-feedback-${requests}`), name: 'update_goal',
            arguments: JSON.stringify({ goal_id: current.id, revision: current.revision, action: 'edit',
              objective: requests === 1 ? 'first authorized edit' : 'must not be authorized' }),
          } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        const requestSignal = options.signal
        if (requestSignal === undefined) throw new Error('missing model cancellation signal')
        if (!requestSignal.aborted) await new Promise<void>((resolve) => {
          requestSignal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      }
    }
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(GoalService)
      await ctx.plugin(goalDriver)
      await ctx.plugin(toolGoal)
      await ctx.plugin(LocalJobRegistry)
      await ctx.plugin(toolJobs)
      await ctx.plugin(AgentLoop, { agents: [] })
      ctx.llm.registerAdapter(['reentrant-feedback-test'], new ReentrantClaimAdapter())
      agent = await ctx.agentLoop.create(SessionId('reentrant-feedback-claim'), {
        provider: 'reentrant-feedback-test', model: 'reentrant-feedback-test',
      })
      ctx.on('agent/inbox/inserted', ({ agent: owner, message }) => {
        if (owner !== agent || message.source.kind !== 'tool-jobs' || notice !== undefined) return
        notice = message
        verified = ctx.goals.isWorkFeedback(owner, message)
      })
      ctx.on('goal/changed', ({ agent: owner, change }) => {
        if (owner !== agent || change.operation !== 'edit' || notice === undefined || claimedId !== undefined) return
        if (!owner.inbox.remove(notice.id)) throw new Error('expected pending job notice')
        owner.inject(notice)
        proofAfterReinsert = ctx.goals.isWorkFeedback(owner, notice)
        if (!isClaimingInbox(owner.inbox)) throw new Error('expected real Loop inbox')
        const turn = owner.session.snapshotEvents().findLast(event => event.type === 'turn/start')
        if (turn?.type !== 'turn/start') throw new Error('missing current turn')
        // Force the real inbox claim synchronously; this test owns the claimed batch.
        const claimed = owner.inbox.claim('next-step', turn.data.turn)
        claimedId = claimed.find(message => message.id === notice!.id)?.id
      })
      ref = ctx.goals.create(agent, { objective: 'original objective', maxGoalRounds: 3 })
      ctx.goals.disarm(agent)
      enqueueAdmittedFixture(ctx, agent, 'reentrant-feedback-request')
      await vi.waitFor(() => {
        expect(agent!.session.snapshotEvents().some(event => event.type === 'tool/result'
          && event.data.message.toolCallId === ToolCallId('reentrant-feedback-2'))).toBe(true)
      })
      expect(claimedId).toBe(notice?.id)
      expect(proofAfterReinsert).toBe(false)
      const results = agent.session.snapshotEvents().filter(event => event.type === 'tool/result')
      const first = results.find(event => event.type === 'tool/result' && event.data.message.toolCallId === ToolCallId('reentrant-feedback-1'))
      const second = results.find(event => event.type === 'tool/result' && event.data.message.toolCallId === ToolCallId('reentrant-feedback-2'))
      expect(first?.type === 'tool/result' && first.data.message.isError).toBe(false)
      expect(second?.type === 'tool/result' && second.data.message.isError).toBe(true)
      expect(ctx.goals.get(agent)).toMatchObject({ id: ref.id, revision: ref.revision + 1, objective: 'first authorized edit' })
    } finally {
      outcome.resolve({ status: 'killed' })
      await ctx.fiber.dispose()
    }
  })

  it('does not reuse a consumed job notice in a later admitted turn', async () => {
    const ctx = new Context()
    const outcome = Promise.withResolvers<JobOutcome>()
    const callId = ToolCallId('later-turn-job-replay')
    let agent: Agent | undefined
    let ref: GoalRef | undefined
    let notice: ReturnType<typeof createUserMessage> | undefined
    let verified = false
    let requests = 0
    class LaterTurnAdapter extends LlmAdapter {
      override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        requests += 1
        const owner = agent
        if (owner === undefined || ref === undefined) throw new Error('missing goal owner')
        if (requests === 1) {
          ctx.jobs.start({ kind: 'test', label: 'prior turn work', owner: owner.id, run: () => ({
            done: outcome.promise, cancel: () => { outcome.resolve({ status: 'killed' }) },
          }) })
          outcome.resolve({ status: 'completed', result: 'completed earlier' })
          await vi.waitFor(() => { expect(notice).toBeDefined() })
          if (!verified) throw new Error('job notice did not have the producer proof')
        }
        if (requests <= 2) {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'first turn handled' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (requests === 3) {
          if (notice === undefined) throw new Error('missing prior job notice')
          expect(ctx.goals.isWorkFeedback(owner, notice)).toBe(false)
          owner.inject(notice)
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'block-end', index: 0, block: {
            type: 'tool-call', id: callId, name: 'update_goal',
            arguments: JSON.stringify({ goal_id: ref.id, revision: ref.revision, action: 'edit', objective: 'must not be applied' }),
          } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        const requestSignal = options.signal
        if (requestSignal === undefined) throw new Error('missing model cancellation signal')
        if (!requestSignal.aborted) await new Promise<void>((resolve) => {
          requestSignal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      }
    }
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(GoalService)
      await ctx.plugin(goalDriver)
      await ctx.plugin(toolGoal)
      await ctx.plugin(LocalJobRegistry)
      await ctx.plugin(toolJobs)
      await ctx.plugin(AgentLoop, { agents: [] })
      ctx.llm.registerAdapter(['later-job-test'], new LaterTurnAdapter())
      agent = await ctx.agentLoop.create(SessionId('later-job-replay'), { provider: 'later-job-test', model: 'later-job-test' })
      ctx.on('agent/inbox/inserted', ({ agent: owner, message }) => {
        if (owner !== agent || message.source.kind !== 'tool-jobs' || notice !== undefined) return
        notice = message
        verified = ctx.goals.isWorkFeedback(owner, message)
      })
      ref = ctx.goals.create(agent, { objective: 'original objective', maxGoalRounds: 3 })
      ctx.goals.disarm(agent)
      enqueueAdmittedFixture(ctx, agent, 'first-job-turn')
      await vi.waitFor(() => { expect(requests).toBe(2) })
      await agent.whenIdle()
      if (notice === undefined) throw new Error('missing consumed job notice')
      expect(agent.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data.id === notice!.id)).toHaveLength(1)
      enqueueAdmittedFixture(ctx, agent, 'second-job-turn')
      await vi.waitFor(() => {
        expect(agent!.session.snapshotEvents().some(event => event.type === 'tool/result' && event.data.message.toolCallId === callId)).toBe(true)
      })
      const result = agent.session.snapshotEvents().find(event => event.type === 'tool/result' && event.data.message.toolCallId === callId)
      expect(result?.type === 'tool/result' && result.data.message.isError).toBe(true)
      expect(ctx.goals.get(agent)).toMatchObject({ id: ref.id, revision: ref.revision, objective: 'original objective' })
    } finally {
      outcome.resolve({ status: 'killed' })
      await ctx.fiber.dispose()
    }
  })
})

describe('terminal goal-round result under synchronous reentry', () => {
  it.each([
    ['complete', false], ['complete', true], ['blocked', false], ['blocked', true],
  ] as const)('reports %s with reentry=%s against the current Goal', async (action, reenter) => {
    const ctx = new Context()
    let agent: Agent | undefined
    let ref: GoalRef | undefined
    let requests = 0
    let changed = false
    const callId = ToolCallId(`round-reentry-${action}-${reenter}`)
    class TerminalAdapter extends LlmAdapter {
      override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        if (requests++ === 0) {
          if (agent === undefined || ref === undefined) throw new Error('missing goal-round owner')
          const current = ctx.goals.get(agent)
          if (current === undefined) throw new Error('missing current goal')
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'block-end', index: 0, block: {
            type: 'tool-call', id: callId, name: 'update_goal',
            arguments: JSON.stringify({ goal_id: current.id, revision: current.revision, action,
              ...action === 'blocked' ? { blocked_reason: 'waiting for a required external result' } : {} }),
          } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        const requestSignal = options.signal
        if (requestSignal === undefined) throw new Error('missing model cancellation signal')
        if (!requestSignal.aborted) await new Promise<void>((resolve) => {
          requestSignal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      }
    }
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(GoalService)
      await ctx.plugin(goalDriver)
      await ctx.plugin(toolGoal, { blockedAfterConsecutiveRounds: 1 })
      await ctx.plugin(AgentLoop, { agents: [] })
      ctx.llm.registerAdapter(['round-reentry-test'], new TerminalAdapter())
      agent = await ctx.agentLoop.create(SessionId(`round-reentry-${action}-${reenter}`), {
        provider: 'round-reentry-test', model: 'round-reentry-test',
      })
      ctx.on('goal/changed', ({ agent: owner, change }) => {
        if (!reenter || changed || owner !== agent || change.operation !== (action === 'blocked' ? 'block' : 'complete')) return
        changed = true
        ctx.agents.withoutInitiator(() => ctx.goals.edit(owner, change.ref, { objective: 'externally revised objective' }))
      })
      ref = ctx.goals.create(agent, { objective: 'original objective', maxGoalRounds: 3 })
      await vi.waitFor(() => {
        expect(agent!.session.snapshotEvents().some(event => event.type === 'tool/result' && event.data.message.toolCallId === callId)).toBe(true)
      })
      const result = agent.session.snapshotEvents().find(event => event.type === 'tool/result' && event.data.message.toolCallId === callId)
      if (result?.type !== 'tool/result') throw new Error('missing actual terminal tool result')
      const current = ctx.goals.get(agent)
      expect(changed).toBe(reenter)
      expect(result.data.message.isError, JSON.stringify({ result: result.data.message, current })).toBe(reenter)
      expect(current).toMatchObject({ id: ref.id, revision: ref.revision + (reenter ? 2 : 1),
        objective: reenter ? 'externally revised objective' : 'original objective',
        phase: action === 'blocked' ? 'blocked' : 'complete' })
      const body = result.data.message.content.find(block => block.type === 'text')
      if (body?.type !== 'text') throw new Error('missing terminal tool body')
      if (reenter) expect(body.text).toContain('Goal changed during the requested mutation')
      else expect(JSON.parse(body.text)).toMatchObject({ goal: { id: current!.id, revision: current!.revision, phase: current!.phase } })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('host prompt admissions through tool-goal in the real loop', () => {
  const hostChannels: readonly GoalHostPromptChannel[] = ['headless', 'acp', 'sdk', 'voice']

  it.each(hostChannels)(
    'allows create_goal and update_goal on an admitted %s turn while keeping hasWebPromptAdmission false',
    async (channel) => {
      const ctx = new Context()
      let agent: Agent | undefined
      let turnIndex = 0
      const createCallId = ToolCallId(`host-create-${channel}`)
      const editCallId = ToolCallId(`host-edit-${channel}`)
      const completeCallId = ToolCallId(`host-complete-${channel}`)
      let seenWebAdmission = true
      class HostGoalAdapter extends LlmAdapter {
        override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          const step = turnIndex++
          if (step === 0) {
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield {
              type: 'block-end',
              index: 0,
              block: {
                type: 'tool-call',
                id: createCallId,
                name: 'create_goal',
                arguments: JSON.stringify({ objective: `goal from ${channel}` }),
              },
            }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          if (step === 1) {
            const current = ctx.goals.get(agent!)
            if (current === undefined) throw new Error('expected created goal before edit')
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield {
              type: 'block-end',
              index: 0,
              block: {
                type: 'tool-call',
                id: editCallId,
                name: 'update_goal',
                arguments: JSON.stringify({
                  goal_id: current.id,
                  revision: current.revision,
                  action: 'edit',
                  objective: `updated goal from ${channel}`,
                }),
              },
            }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          if (step === 2) {
            const current = ctx.goals.get(agent!)
            if (current === undefined) throw new Error('expected edited goal before complete')
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield {
              type: 'block-end',
              index: 0,
              block: {
                type: 'tool-call',
                id: completeCallId,
                name: 'update_goal',
                arguments: JSON.stringify({
                  goal_id: current.id,
                  revision: current.revision,
                  action: 'complete',
                }),
              },
            }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: `done for ${channel}` }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: `done for ${channel}` } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          if (options.signal?.aborted) return
        }
      }
      try {
        await mountAgentLoopTestDependencies(ctx)
        await ctx.plugin(GoalService)
        await ctx.plugin(goalDriver)
        await ctx.plugin(toolGoal)
        await ctx.plugin(AgentLoop, { agents: [] })
        ctx.llm.registerAdapter(['host-goal-test'], new HostGoalAdapter())
        agent = await ctx.agentLoop.create(SessionId(`host-goal-${channel}`), {
          provider: 'host-goal-test',
          model: 'host-goal-test',
        })
        const admission = ctx.goals.openHostPromptAdmission(channel, agent.id)
        if (admission === undefined) throw new Error(`missing host admission for ${channel}`)
        const message = channel === 'voice'
          ? createUserMessage({
            content: [{ type: 'text', text: 'create and finish goal' }],
            source: { kind: 'user', form: 'voice-final', callToken: 'call-1', transcriptId: 'tx-1' },
          })
          : createUserMessage({
            content: [{ type: 'text', text: 'create and finish goal' }],
            source: { kind: 'user' },
          })
        const ticket = admission.stage(agent, message)
        agent.followup(message)
        ticket.commit()

        await vi.waitFor(() => {
          const current = ctx.goals.get(agent!)
          expect(current?.phase).toBe('complete')
          expect(current?.objective).toBe(`updated goal from ${channel}`)
        })
        await agent.whenIdle()
        const events = agent.session.snapshotEvents()
        const turnStart = events.find(event => event.type === 'turn/start')
        expect(turnStart).toBeDefined()
        seenWebAdmission = ctx.goals.hasWebPromptAdmission(agent, message.id, turnStart!.seq, null)
        expect(seenWebAdmission).toBe(false)
        for (const id of [createCallId, editCallId, completeCallId]) {
          const result = events.find(event => event.type === 'tool/result' && event.data.message.toolCallId === id)
          expect(result?.type === 'tool/result' && result.data.message.isError).toBe(false)
        }
      } finally {
        await ctx.fiber.dispose()
      }
    },
  )

  it('rejects bare user and avenlo-voice prompts without valid host admission', async () => {
    const ctx = new Context()
    let agent: Agent | undefined
    let step = 0
    const bareCallId = ToolCallId('unadmitted-user-create')
    const voiceHandoffCallId = ToolCallId('avenlo-voice-create')
    class RejectHostAdapter extends LlmAdapter {
      override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        const current = step++
        if (current === 0 || current === 2) {
          const id = current === 0 ? bareCallId : voiceHandoffCallId
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 0,
            block: { type: 'tool-call', id, name: 'create_goal', arguments: JSON.stringify({ objective: 'untrusted' }) },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'acknowledged rejection' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'acknowledged rejection' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(GoalService)
      await ctx.plugin(goalDriver)
      await ctx.plugin(toolGoal)
      await ctx.plugin(AgentLoop, { agents: [] })
      ctx.llm.registerAdapter(['host-reject-test'], new RejectHostAdapter())
      agent = await ctx.agentLoop.create(SessionId('host-goal-reject'), {
        provider: 'host-reject-test',
        model: 'host-reject-test',
      })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'bare user prompt' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      const bareResult = agent.session.snapshotEvents().find(
        event => event.type === 'tool/result' && event.data.message.toolCallId === bareCallId,
      )
      expect(bareResult?.type === 'tool/result' && bareResult.data.message.isError).toBe(true)

      const handoffAdmission = ctx.goals.openHostPromptAdmission('voice', agent.id)
      const handoff = createUserMessage({ content: [{ type: 'text', text: 'voice handoff' }], source: { kind: 'avenlo-voice' } })
      const handoffTicket = handoffAdmission?.stage(agent, handoff)
      agent.followup(handoff)
      handoffTicket?.commit()
      await agent.whenIdle()
      const handoffResult = agent.session.snapshotEvents().find(
        event => event.type === 'tool/result' && event.data.message.toolCallId === voiceHandoffCallId,
      )
      expect(handoffResult?.type === 'tool/result' && handoffResult.data.message.isError).toBe(true)
      expect(ctx.goals.get(agent)).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('goal completion verification integration with tool-goal', () => {
  it('retains active/armed and withholds <goal_complete> wrap-up on failed verifier, then completes when verifier passes', async () => {
    const ctx = new Context()
    let agent: Agent | undefined
    let shouldPass = false
    let step = 0
    const failedCompleteCallId = ToolCallId('verify-complete-fail')
    const continueCallId = ToolCallId('verify-continue-round')
    const passCompleteCallId = ToolCallId('verify-complete-pass')
    class VerifyLoopAdapter extends LlmAdapter {
      override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        const current = ctx.goals.get(agent!)
        if (current === undefined) throw new Error('expected active goal')
        const idx = step++
        if (idx === 0) {
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: failedCompleteCallId,
              name: 'update_goal',
              arguments: JSON.stringify({ goal_id: current.id, revision: current.revision, action: 'complete' }),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        if (idx === 1) {
          expect(current).toMatchObject({ phase: 'active', activation: 'armed' })
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: continueCallId,
              name: 'update_goal',
              arguments: JSON.stringify({
                goal_id: current.id,
                revision: current.revision,
                action: 'continue',
                decision_round: current.roundsStarted,
              }),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        if (idx === 2) {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: 'fixing verification check' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'fixing verification check' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (idx === 3) {
          shouldPass = true
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: passCompleteCallId,
              name: 'update_goal',
              arguments: JSON.stringify({ goal_id: current.id, revision: current.revision, action: 'complete' }),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'verified complete' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'verified complete' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(GoalService)
      await ctx.plugin(goalDriver)
      await ctx.plugin(toolGoal)
      await ctx.plugin(AgentLoop, { agents: [] })
      ctx.on('goal/verify-completion', () => {
        if (!shouldPass) return { passed: false, reason: 'build check failed' }
        return { passed: true }
      })
      ctx.llm.registerAdapter(['verify-loop-test'], new VerifyLoopAdapter())
      agent = await ctx.agentLoop.create(SessionId('verify-loop-session'), {
        provider: 'verify-loop-test',
        model: 'verify-loop-test',
      })
      ctx.goals.create(agent, { objective: 'pass check before complete', maxGoalRounds: 3 })

      await vi.waitFor(() => {
        expect(ctx.goals.get(agent!)?.phase).toBe('complete')
      })
      await agent.whenIdle()
      const events = agent.session.snapshotEvents()
      const firstFail = events.find(event => event.type === 'tool/result' && event.data.message.toolCallId === failedCompleteCallId)
      const passResult = events.find(event => event.type === 'tool/result' && event.data.message.toolCallId === passCompleteCallId)
      expect(firstFail?.type === 'tool/result' && firstFail.data.message.isError).toBe(true)
      expect(passResult?.type === 'tool/result' && passResult.data.message.isError).toBe(false)
      const wrapUps = events.filter(
        event => event.type === 'user/message'
          && event.data.source.kind === 'tool-goal'
          && event.data.content.some(block => block.type === 'text' && block.text.includes('<goal_complete>')),
      )
      expect(wrapUps).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('bypasses autonomous completion verifiers on a direct-human complete request', async () => {
    const ctx = new Context()
    let agent: Agent | undefined
    let verifierCalled = 0
    let step = 0
    const completeCallId = ToolCallId('direct-human-complete')
    class DirectCompleteAdapter extends LlmAdapter {
      override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        if (step++ === 0) {
          const current = ctx.goals.get(agent!)
          if (current === undefined) throw new Error('expected active goal')
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: completeCallId,
              name: 'update_goal',
              arguments: JSON.stringify({ goal_id: current.id, revision: current.revision, action: 'complete' }),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'closed directly' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'closed directly' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(GoalService)
      await ctx.plugin(goalDriver, {
        completionVerifier: { command: [process.execPath, '-e', 'process.exit(1)'] },
      })
      await ctx.plugin(toolGoal)
      await ctx.plugin(AgentLoop, { agents: [] })
      ctx.on('goal/verify-completion', () => {
        verifierCalled += 1
        return { passed: false, reason: 'must not run on direct human complete' }
      })
      ctx.llm.registerAdapter(['direct-human-complete-test'], new DirectCompleteAdapter())
      agent = await ctx.agentLoop.create(SessionId('direct-human-complete-session'), {
        provider: 'direct-human-complete-test',
        model: 'direct-human-complete-test',
      })
      ctx.goals.create(agent, { objective: 'human stops goal early', maxGoalRounds: 3 })
      const admission = ctx.goals.openHostPromptAdmission('headless', agent.id)
      if (admission === undefined) throw new Error('missing headless admission')
      const message = createUserMessage({ content: [{ type: 'text', text: 'complete this now' }], source: { kind: 'user' } })
      const ticket = admission.stage(agent, message)
      agent.followup(message)
      ticket.commit()

      await vi.waitFor(() => {
        expect(ctx.goals.get(agent!)?.phase).toBe('complete')
      })
      await agent.whenIdle()
      expect(verifierCalled).toBe(0)
      const result = agent.session.snapshotEvents().find(
        event => event.type === 'tool/result' && event.data.message.toolCallId === completeCallId,
      )
      expect(result?.type === 'tool/result' && result.data.message.isError).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
