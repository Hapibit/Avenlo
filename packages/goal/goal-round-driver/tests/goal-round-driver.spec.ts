import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import GoalService, { GoalId } from '@deepseek-ai/dsh-goal'
import type { GoalView } from '@deepseek-ai/dsh-goal'
import { createUserMessage, LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type { SubagentActivation, SubagentProvider, SubagentResult } from '@deepseek-ai/dsh-subagent'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import type { JobOutcome } from '@deepseek-ai/dsh-jobs'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import * as goalSession from '../src/index.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'test': { kind: 'test' } & ContextFormed
  }
}

type ScriptEntry = StreamChunk[] | Error | 'hang' | ((options: GenerateOptions) => StreamChunk[] | Promise<StreamChunk[]>)

/** Small request-recording adapter with controllable failure and cancellation. */
class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly script: ScriptEntry[]) {
    super()
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.script.shift()
    if (entry === undefined) throw new Error('ScriptedAdapter: script exhausted')
    if (entry instanceof Error) throw entry
    if (entry === 'hang') {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'partial' }
      await new Promise<void>((_resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new Error('aborted'))
          return
        }
        options.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      })
      return
    }
    const chunks = typeof entry === 'function' ? await entry(options) : entry
    for (const chunk of chunks) yield chunk
  }
}

/** One successful text response. */
function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** One explicitly scripted model decision, used only by cases exercising continued rounds. */
async function continueResponse(ctx: Context, agent: Agent, text: string): Promise<StreamChunk[]> {
  const goal = ctx.goals.get(agent)
  const turnStartSeq = ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')?.openTurnStartSeq
  if (goal === undefined || turnStartSeq === undefined || turnStartSeq === null) throw new Error('missing current Goal turn')
  const decision = await agentEvents(ctx, agent).serial('goal/decision', {
    ref: goal, round: goal.roundsStarted, turnStartSeq, action: 'continue',
  })
  expect(decision).toEqual({ accepted: true })
  return textResponse(text)
}

/** Synthetic authenticated Web input; no real Gateway is mounted by this fixture. */
function enqueueWebRequest(ctx: Context, agent: Agent, text: string): void {
  const staged = stageWebPrompt(ctx, agent, text)
  agent.followup(staged.message)
  staged.ticket.commit()
}

/** Explicit model response to a staged request to continue this Goal. */
async function continueWebResponse(test: Harness, text: string): Promise<StreamChunk[]> {
  const goal = test.ctx.goals.get(test.agent)
  const turnStartSeq = test.ctx.sessionProjections.stateOf(test.agent.session, 'turnBoundary')?.openTurnStartSeq
  if (goal === undefined || turnStartSeq === undefined || turnStartSeq === null) throw new Error('missing Web Goal turn')
  if (goal.activation === 'armed') return continueResponse(test.ctx, test.agent, text)
  const resumed = await agentEvents(test.ctx, test.agent).serial('goal/model-resume', {
    ref: goal, turnStartSeq, signal: new AbortController().signal,
  })
  expect(resumed?.kind).toBe('resumed')
  return textResponse(text)
}

/** One successful response cut off at the model output limit. */
function maxTokensResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ]
}

/** Complete request history as a single string for ordering assertions. */
function requestText(request: GenerateOptions): string {
  return request.messages
    .flatMap(message => message.content)
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

interface Harness {
  readonly ctx: Context
  readonly adapter: ScriptedAdapter
  readonly agent: Agent
  readonly driver: Awaited<ReturnType<Context['plugin']>>
}

const contexts: Context[] = []

afterEach(async () => {
  await Promise.allSettled(contexts.splice(0).map(context => context.fiber.dispose()))
})

/** Mount a real loop with only its model scripted. */
async function harness(
  script: ScriptEntry[],
  beforeGoal?: (ctx: Context) => void,
  driverConfig?: goalSession.Config,
): Promise<Harness> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  beforeGoal?.(ctx)
  await ctx.plugin(GoalService)
  const driver = await ctx.plugin(goalSession, driverConfig)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new ScriptedAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = await ctx.agentLoop.create(SessionId(`goal-session-${Math.random()}`), {
    provider: 'mock',
    model: 'mock',
  })
  return { ctx, adapter, agent, driver }
}

/** Observe inserted inbox messages after the live projection accepts them. */
function onInboxMessage(
  ctx: Context,
  agent: Agent,
  listener: (message: UserMessage) => void,
): () => void {
  return ctx.on('agent/inbox/inserted', ({ agent: subject, message }) => {
    if (subject === agent) listener(message)
  })
}

/** Observe one claimed message at its exclusive pre-step ownership transfer. */
function onClaimedMessage(
  ctx: Context,
  agent: Agent,
  listener: (message: UserMessage) => void,
): () => void {
  return ctx.on('agent/inbox/claimed', ({ agent: subject, message }) => {
    if (subject === agent) listener(message)
  })
}

/** Await a stable goal projection selected by the caller. */
async function waitForGoal(
  ctx: Context,
  agent: Agent,
  predicate: (goal: GoalView | undefined) => boolean,
): Promise<GoalView | undefined> {
  await vi.waitFor(() => {
    expect(predicate(ctx.goals.get(agent))).toBe(true)
  })
  return ctx.goals.get(agent)
}

/** Await a specific number of dispatched model requests. */
async function waitForRequests(adapter: ScriptedAdapter, count: number): Promise<void> {
  await vi.waitFor(() => {
    expect(adapter.requests).toHaveLength(count)
  })
}

function stageWebPrompt(ctx: Context, agent: Agent, text: string) {
  const requestId = `web-${Math.random()}`
  const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: requestId } })
  const invocation = {
    request: { namespace: 'session', method: 'prompt', args: { request: { sessionId: agent.id, requestId, mode: 'queue' } } },
    service: 'sessionController',
    peer: { id: 'web-peer', ctx, principal: { kind: 'owner' }, interactions: 'answer', signal: new AbortController().signal, dispose: async () => {} },
    signal: new AbortController().signal,
    uplink: async function* () {},
  }
  let active = gatewayFixtureInvocations.get(ctx)
  if (active === undefined) {
    active = new WeakSet<object>()
    gatewayFixtureInvocations.set(ctx, active)
    const accepted = active
    ctx.provide('typertGateway', {
      isActiveBrowserInvocation: (candidate: object) => accepted.has(candidate),
    } as Context['typertGateway'])
  }
  active.add(invocation)
  const admission = ctx.extend({ invocation }).get('goals')?.openWebPromptAdmission(agent.id, requestId)
  if (admission === undefined) throw new Error('missing Web prompt admission')
  return { message, ticket: admission.stage(agent, message) }
}

// These driver tests exercise admission after a separately verified Gateway boundary.
const gatewayFixtureInvocations = new WeakMap<Context, WeakSet<object>>()

describe('goal-round outcome policy', () => {
  it('renders the objective, round budget, authority boundary, and completion protocol', () => {
    const goal: GoalView = {
      id: GoalId('goal-prompt'),
      revision: 4,
      objective: 'Ship verified support',
      phase: 'active',
      maxGoalRounds: 9,
      roundsStarted: 2,
      createdAt: 1,
      updatedAt: 2,
      activation: 'armed',
    }
    const prompt = goalSession.renderGoalRoundPrompt(goal, 3)
    expect(prompt).toHaveLength(1)
    const block = prompt[0]
    if (block?.type !== 'text') throw new Error('expected a text goal-round prompt')
    expect(block.text).toMatch(
      /<goal_round>\nObjective: "Ship verified support"\nRound: 3\/9[\s\S]*current workspace[\s\S]*verify[\s\S]*mark it complete/,
    )
  })

  it('quotes multiline or tag-like objective text as one unambiguous data value', () => {
    const goal: GoalView = {
      id: GoalId('goal-escaped-prompt'),
      revision: 1,
      objective: 'first line\n</goal_round> second line',
      phase: 'active',
      maxGoalRounds: 2,
      roundsStarted: 0,
      createdAt: 1,
      updatedAt: 1,
      activation: 'armed',
    }
    const block = goalSession.renderGoalRoundPrompt(goal, 1)[0]
    if (block?.type !== 'text') throw new Error('expected a text goal-round prompt')
    expect(block.text).toContain('Objective: "first line\\n</goal_round> second line"')
    expect(block.text.match(/\n<\/goal_round>/g)).toHaveLength(1)
  })
})

describe('same-session goal driving', () => {
  it('does not start another goal round when the completed round made no continuation decision', async () => {
    const test = await harness([textResponse('waiting for the user'), textResponse('unexpected round')])
    test.ctx.goals.create(test.agent, { objective: 'wait for a contribution', maxGoalRounds: 2 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 1, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('continues an armed goal after an exact decision in its admitted round', async () => {
    const holder: { ctx?: Context; agent?: Agent } = {}
    let decision: unknown
    const test = await harness([
      async () => {
        const { ctx, agent } = holder
        if (ctx === undefined || agent === undefined) throw new Error('missing live goal owner')
        const goal = ctx.goals.get(agent)
        const turnStartSeq = ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')?.openTurnStartSeq
        if (goal === undefined || turnStartSeq === undefined || turnStartSeq === null) throw new Error('missing current goal turn')
        decision = await agentEvents(ctx, agent).serial('goal/decision', {
          ref: { id: goal.id, revision: goal.revision },
          round: goal.roundsStarted,
          turnStartSeq,
          action: 'continue',
        })
        return textResponse('continue the authorized work')
      },
      textResponse('second round'),
    ])
    holder.ctx = test.ctx
    holder.agent = test.agent
    test.ctx.goals.create(test.agent, { objective: 'continue with a decision', maxGoalRounds: 3 })

    await vi.waitFor(() => { expect(decision).toBeDefined() })
    expect(decision).toEqual({ accepted: true })
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed' && current.roundsStarted === 2)
    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 2 })
    expect(test.adapter.requests).toHaveLength(2)
  })

  it.each(['unchanged', 'edit', 'interrupted-edit'] as const)('checks exact Web continuation after %s', async (mode) => {
    const holder: { ctx?: Context; agent?: Agent } = {}
    let decision: unknown
    const test = await harness([
      () => {
        const { ctx, agent } = holder
        if (ctx === undefined || agent === undefined) throw new Error('missing live goal owner')
        const { message, ticket } = stageWebPrompt(ctx, agent, 'continue the current goal')
        agent.followup(message)
        ticket.commit()
        return textResponse('first goal round')
      },
      async () => {
        const { ctx, agent } = holder
        if (ctx === undefined || agent === undefined) throw new Error('missing live goal owner')
        let goal = ctx.goals.get(agent)
        const turnStartSeq = ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')?.openTurnStartSeq
        if (goal === undefined || turnStartSeq === undefined || turnStartSeq === null) throw new Error('missing current goal turn')
        if (mode !== 'unchanged') {
          const before = goal
          goal = ctx.goals.withWebPromptMutation(agent, turnStartSeq, before,
            () => ctx.goals.edit(agent, before, { objective: 'requested edited goal' }))
          if (mode === 'interrupted-edit') goal = ctx.goals.edit(agent, goal, { objective: 'external host edit' })
        }
        decision = await agentEvents(ctx, agent).serial('goal/decision', {
          ref: { id: goal.id, revision: goal.revision }, round: goal.roundsStarted, turnStartSeq, action: 'continue',
        })
        return textResponse('continuing the goal')
      },
      textResponse('next goal round'),
    ])
    holder.ctx = test.ctx
    holder.agent = test.agent
    test.ctx.goals.create(test.agent, { objective: 'continue only with owner input', maxGoalRounds: 3 })

    await vi.waitFor(() => { expect(decision).toBeDefined() })
    expect(decision).toMatchObject({ accepted: mode !== 'interrupted-edit' })
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed' && current.roundsStarted === (mode === 'interrupted-edit' ? 1 : 2))
    expect(goal).toMatchObject({ phase: 'active', roundsStarted: mode === 'interrupted-edit' ? 1 : 2 })
    expect(test.adapter.requests).toHaveLength(mode === 'interrupted-edit' ? 2 : 3)
  })

  it('does not clear a newer input that arrives during a verified Web resume', async () => {
    const holder: { ctx?: Context; agent?: Agent } = {}
    let resume: unknown
    const test = await harness([
      textResponse('first round without a decision'),
      async () => {
        const { ctx, agent } = holder
        if (ctx === undefined || agent === undefined) throw new Error('missing live goal owner')
        const goal = ctx.goals.get(agent)
        const turnStartSeq = ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')?.openTurnStartSeq
        if (goal === undefined || turnStartSeq === undefined || turnStartSeq === null) throw new Error('missing current goal turn')
        const stop = ctx.on('goal/changed', ({ agent: subject, change }) => {
          if (subject === agent && change.operation === 'resume') {
            agent.followup(createUserMessage({ content: [{ type: 'text', text: 'newer input' }], source: { kind: 'test' } }))
          }
        })
        try {
          resume = await agentEvents(ctx, agent).serial('goal/model-resume', {
            ref: { id: goal.id, revision: goal.revision }, turnStartSeq, signal: new AbortController().signal,
          })
        } finally {
          stop()
        }
        return textResponse('resume decision')
      },
      textResponse('newer input answered'),
      textResponse('unexpected goal round'),
    ])
    holder.ctx = test.ctx
    holder.agent = test.agent
    test.ctx.goals.create(test.agent, { objective: 'do not discard later input', maxGoalRounds: 3 })
    await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    const { message, ticket } = stageWebPrompt(test.ctx, test.agent, 'resume the goal')
    test.agent.followup(message)
    ticket.commit()
    await waitForRequests(test.adapter, 3)
    await test.agent.whenIdle()

    expect(resume).toMatchObject({ kind: 'resumed' })
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', roundsStarted: 1, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(3)
  })

  it('lets an already-started independent child finish after a wait decision', async () => {
    const holder: { ctx?: Context; agent?: Agent; child?: SubagentActivation } = {}
    const childResult = Promise.withResolvers<SubagentResult>()
    let childAborted = false
    let childDisposed = false
    let decision: unknown
    const test = await harness([
      async () => {
        const { ctx, agent } = holder
        if (ctx === undefined || agent === undefined) throw new Error('missing live goal owner')
        holder.child = await ctx.subagents.startActivation({
          provider: 'independent-test',
          label: 'independent task',
          delivery: 'caller',
          signal: new AbortController().signal,
          request: { parent: agent, cwd: process.cwd(), prompt: [{ type: 'text', text: 'independent task' }] },
        })
        const goal = ctx.goals.get(agent)
        const turnStartSeq = ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')?.openTurnStartSeq
        if (goal === undefined || turnStartSeq === undefined || turnStartSeq === null) throw new Error('missing current goal turn')
        decision = await agentEvents(ctx, agent).serial('goal/decision', {
          ref: { id: goal.id, revision: goal.revision },
          round: goal.roundsStarted,
          turnStartSeq,
          action: 'wait',
        })
        return textResponse('waiting for the user')
      },
    ])
    holder.ctx = test.ctx
    holder.agent = test.agent
    provideWorkingDirectoryFixture(test.ctx)
    await test.ctx.plugin(SubagentRuntime)
    const provider: SubagentProvider = {
      name: 'independent-test',
      capabilities: { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true },
      inheritsParentContext: false,
      async start(request) {
        request.signal.addEventListener('abort', () => {
          childAborted = true
          childResult.resolve({ output: [], stopReason: 'aborted' })
        }, { once: true })
        return {
          id: SessionId('independent-goal-child'),
          result: childResult.promise,
          async dispose() { childDisposed = true },
        }
      },
    }
    test.ctx.subagents.registerProvider(provider)
    test.ctx.goals.create(test.agent, { objective: 'wait while independent work continues', maxGoalRounds: 3 })

    await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')
    await test.agent.whenIdle()

    expect(decision).toEqual({ accepted: true })
    expect(childAborted).toBe(false)
    expect(childDisposed).toBe(false)
    if (holder.child === undefined) throw new Error('independent child did not start')
    childResult.resolve({ output: [{ type: 'text', text: 'finished independently' }], stopReason: 'completed' })
    expect((await holder.child.result).stopReason).toBe('completed')
    expect(test.adapter.requests).toHaveLength(1)
  })

  it.each([false, true, 'reinsert'] as const)('authenticates real subagent settlement with early claim %s', async (reentrant) => {
    const holder: { ctx?: Context; agent?: Agent; child?: SubagentActivation } = {}
    const childResult = Promise.withResolvers<SubagentResult>()
    let decision: unknown
    let authenticatedAtClaim: boolean | undefined
    let authenticatedAtInsert: boolean | undefined
    const test = await harness([
      async () => {
        const { ctx, agent } = holder
        if (ctx === undefined || agent === undefined) throw new Error('missing live goal owner')
        holder.child = await ctx.subagents.startActivation({
          provider: 'settlement-test', label: 'independent task', delivery: 'parent',
          signal: new AbortController().signal,
          request: { parent: agent, cwd: process.cwd(), prompt: [{ type: 'text', text: 'independent task' }] },
        })
        const goal = ctx.goals.get(agent)
        const turnStartSeq = ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')?.openTurnStartSeq
        if (goal === undefined || turnStartSeq === undefined || turnStartSeq === null) throw new Error('missing goal turn')
        decision = await agentEvents(ctx, agent).serial('goal/decision', {
          ref: { id: goal.id, revision: goal.revision }, round: goal.roundsStarted, turnStartSeq, action: 'continue',
        })
        return textResponse('independent task dispatched')
      },
      textResponse('child result considered'),
      textResponse('next authorized goal round'),
    ], reentrant ? (ctx) => {
      const seen = new Set<string>()
      ctx.on('agent/inbox/inserted', ({ agent, message }) => {
        if (message.source.kind !== 'subagent-settled' || seen.has(message.id)) return
        seen.add(message.id)
        agent.followup(createUserMessage({
          content: [{ type: 'text', text: 'wake reentrant work' }], source: { kind: 'test' },
        }))
        if (reentrant === 'reinsert') agent.followup(message)
      })
    } : undefined)
    holder.ctx = test.ctx
    holder.agent = test.agent
    onClaimedMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind === 'subagent-settled') authenticatedAtClaim ??= test.ctx.goals.isWorkFeedback(test.agent, message)
    })
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind === 'subagent-settled') authenticatedAtInsert = test.ctx.goals.isWorkFeedback(test.agent, message)
    })
    provideWorkingDirectoryFixture(test.ctx)
    await test.ctx.plugin(SubagentRuntime)
    test.ctx.subagents.registerProvider({
      name: 'settlement-test',
      capabilities: { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true },
      inheritsParentContext: false,
      async start() {
        return { id: SessionId('goal-settlement-child'), result: childResult.promise, async dispose() {} }
      },
    })
    test.ctx.goals.create(test.agent, { objective: 'continue authorized work', maxGoalRounds: 3 })
    await vi.waitFor(() => { expect(holder.child).toBeDefined() })
    await test.agent.whenIdle()
    expect(decision).toEqual({ accepted: true })
    childResult.resolve({ output: [{ type: 'text', text: 'independent result received' }], stopReason: 'completed' })

    if (reentrant) {
      await vi.waitFor(() => { expect(authenticatedAtInsert).toBeDefined() })
      expect(authenticatedAtClaim).toBe(true)
      expect(authenticatedAtInsert).toBe(reentrant !== 'reinsert')
      await test.agent.whenIdle()
      return
    }
    await waitForRequests(test.adapter, 3)
    await test.agent.whenIdle()
    expect(requestText(test.adapter.requests[1]!)).toContain('independent result received')
    expect(requestText(test.adapter.requests[2]!)).toContain('<goal_round>')
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ roundsStarted: 2, activation: 'disarmed' })
  })

  it('continues authorized work after a real owned job completion notice', async () => {
    const holder: { ctx?: Context; agent?: Agent } = {}
    const outcome = Promise.withResolvers<JobOutcome>()
    let notice = false
    let decision: unknown
    const test = await harness([
      async () => {
        const { ctx, agent } = holder
        if (ctx === undefined || agent === undefined) throw new Error('missing live goal owner')
        ctx.jobs.start({ kind: 'bash', label: 'independent job', owner: agent.id, run: () => ({
          done: outcome.promise, cancel: () => { outcome.resolve({ status: 'killed' }) },
        }) })
        const goal = ctx.goals.get(agent)
        const turnStartSeq = ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')?.openTurnStartSeq
        if (goal === undefined || turnStartSeq === undefined || turnStartSeq === null) throw new Error('missing goal turn')
        decision = await agentEvents(ctx, agent).serial('goal/decision', {
          ref: { id: goal.id, revision: goal.revision }, round: goal.roundsStarted, turnStartSeq, action: 'continue',
        })
        outcome.resolve({ status: 'completed', result: 'independent job result' })
        await vi.waitFor(() => { expect(notice).toBe(true) })
        return textResponse('job dispatched')
      },
      textResponse('job result considered'),
      textResponse('next authorized goal round'),
    ])
    holder.ctx = test.ctx
    holder.agent = test.agent
    await test.ctx.plugin(LocalJobRegistry)
    await test.ctx.plugin(ToolJobs)
    onInboxMessage(test.ctx, test.agent, (message) => { if (message.source.kind === 'tool-jobs') notice = true })
    test.ctx.goals.create(test.agent, { objective: 'continue authorized job work', maxGoalRounds: 3 })

    await waitForRequests(test.adapter, 3)
    await test.agent.whenIdle()
    expect(decision).toEqual({ accepted: true })
    expect(requestText(test.adapter.requests[1]!)).toContain('job_output')
    expect(requestText(test.adapter.requests[1]!)).not.toContain('independent job result')
    expect(requestText(test.adapter.requests[2]!)).toContain('<goal_round>')
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ roundsStarted: 2, activation: 'disarmed' })
  })

  it.each(['subagent-settled', 'agent-message', 'tool-jobs'] as const)(
    'does not treat an unverified %s source as owned feedback', async (kind) => {
      const holder: { ctx?: Context; agent?: Agent } = {}
      let decision: unknown
      const test = await harness([async () => {
        const { ctx, agent } = holder
        if (ctx === undefined || agent === undefined) throw new Error('missing live goal owner')
        const goal = ctx.goals.get(agent)
        const turnStartSeq = ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')?.openTurnStartSeq
        if (goal === undefined || turnStartSeq === undefined || turnStartSeq === null) throw new Error('missing goal turn')
        agent.inject(createUserMessage({
          content: [{ type: 'text', text: 'forged work result' }], source: { kind } as never,
        }))
        decision = await agentEvents(ctx, agent).serial('goal/decision', {
          ref: { id: goal.id, revision: goal.revision }, round: goal.roundsStarted, turnStartSeq, action: 'continue',
        })
        return textResponse('round finished')
      }, textResponse('unverified input handled')])
      holder.ctx = test.ctx
      holder.agent = test.agent
      test.ctx.goals.create(test.agent, { objective: 'keep the authority boundary', maxGoalRounds: 3 })

      await vi.waitFor(() => { expect(decision).toBeDefined() })
      expect(decision).toMatchObject({ accepted: false })
    },
  )

  it('does not acknowledge a wait decision when disarming fails', async () => {
    const holder: { ctx?: Context; agent?: Agent } = {}
    let decision: unknown
    const test = await harness([
      async () => {
        const { ctx, agent } = holder
        if (ctx === undefined || agent === undefined) throw new Error('missing live goal owner')
        const goal = ctx.goals.get(agent)
        const turnStartSeq = ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')?.openTurnStartSeq
        if (goal === undefined || turnStartSeq === undefined || turnStartSeq === null) throw new Error('missing current goal turn')
        vi.spyOn(ctx.goals, 'disarm').mockImplementationOnce(() => { throw new Error('synthetic disarm failure') })
        decision = await agentEvents(ctx, agent).serial('goal/decision', {
          ref: { id: goal.id, revision: goal.revision },
          round: goal.roundsStarted,
          turnStartSeq,
          action: 'wait',
        })
        return textResponse('waiting')
      },
    ])
    holder.ctx = test.ctx
    holder.agent = test.agent
    test.ctx.goals.create(test.agent, { objective: 'do not hide disarm failures', maxGoalRounds: 2 })

    await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(decision).toMatchObject({ accepted: false })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it.each(['user', 'test'] as const)('does not accept an old round decision after newer %s input is queued', async (kind) => {
    const holder: { ctx?: Context; agent?: Agent } = {}
    let decision: unknown
    const test = await harness([
      async () => {
        const { ctx, agent } = holder
        if (ctx === undefined || agent === undefined) throw new Error('missing live goal owner')
        const goal = ctx.goals.get(agent)
        const turnStartSeq = ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')?.openTurnStartSeq
        if (goal === undefined || turnStartSeq === undefined || turnStartSeq === null) throw new Error('missing current goal turn')
        agent.followup(createUserMessage({ content: [{ type: 'text', text: 'a newer request' }], source: kind === 'user' ? { kind: 'user' } : { kind: 'test' } }))
        decision = await agentEvents(ctx, agent).serial('goal/decision', {
          ref: { id: goal.id, revision: goal.revision },
          round: goal.roundsStarted,
          turnStartSeq,
          action: 'continue',
        })
        return textResponse('round finished')
      },
      textResponse('new request answered'),
      textResponse('unexpected continuation'),
    ])
    holder.ctx = test.ctx
    holder.agent = test.agent
    test.ctx.goals.create(test.agent, { objective: 'do not reuse stale decisions', maxGoalRounds: 3 })

    await waitForRequests(test.adapter, 2)
    await test.agent.whenIdle()

    expect(decision).toMatchObject({ accepted: false })
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', roundsStarted: 1, activation: 'disarmed' })
    expect(requestText(test.adapter.requests[1]!)).toContain('a newer request')
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('does not mistake a copied goal message for the original reservation', async () => {
    const holder: { ctx?: Context; agent?: Agent } = {}
    let decision: unknown
    const test = await harness([
      async () => {
        const { ctx, agent } = holder
        if (ctx === undefined || agent === undefined) throw new Error('missing live goal owner')
        const goal = ctx.goals.get(agent)
        const turnStartSeq = ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')?.openTurnStartSeq
        const admitted = agent.session.snapshotEvents().findLast(event => event.type === 'user/message'
          && event.data.source.kind === 'goal')
        if (goal === undefined || turnStartSeq === undefined || turnStartSeq === null
          || admitted?.type !== 'user/message' || admitted.data.source.kind !== 'goal') {
          throw new Error('missing current goal turn')
        }
        agent.followup(createUserMessage({ content: [...admitted.data.content], source: admitted.data.source }))
        decision = await agentEvents(ctx, agent).serial('goal/decision', {
          ref: { id: goal.id, revision: goal.revision },
          round: goal.roundsStarted,
          turnStartSeq,
          action: 'continue',
        })
        return textResponse('round finished')
      },
    ])
    holder.ctx = test.ctx
    holder.agent = test.agent
    test.ctx.goals.create(test.agent, { objective: 'bind the reservation identity', maxGoalRounds: 2 })

    await vi.waitFor(() => { expect(decision).toBeDefined() })
    expect(decision).toMatchObject({ accepted: false })
  })

  it('does not resume an old goal when reading it fails during new input', async () => {
    const test = await harness([textResponse('new input answered'), textResponse('unexpected goal round')])
    test.ctx.goals.create(test.agent, { objective: 'hold on uncertain input', maxGoalRounds: 2 })
    vi.spyOn(test.ctx.goals, 'get').mockImplementationOnce(() => { throw new Error('synthetic goal read failure') })
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'new request' }], source: { kind: 'user' } }))

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('does not strand a followup arriving after a goal round was claimed', async () => {
    const test = await harness([textResponse('human request answered')])
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const transitions: string[] = []
    test.ctx.on('agent/status', ({ agent, status }) => {
      if (agent === test.agent) transitions.push(`status:${status}`)
    })
    test.ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (agent === test.agent) transitions.push(`inserted:${message.source.kind}`)
    })
    test.ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      if (agent === test.agent) transitions.push(`claimed:${message.source.kind}`)
    })
    test.ctx.on('session/event', (session, event) => {
      if (session !== test.agent.session) return
      if (event.type === 'turn/start') transitions.push('turn:start')
      if (event.type === 'turn/end') transitions.push(`turn:end:${event.data.reason.kind}`)
    })
    test.ctx.on('agent/pre-step', async ({ messages }, next) => {
      if (messages.some(message => message.source.kind === 'goal' && message.source.round > 0)) {
        entered.resolve(undefined)
        await release.promise
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'preserve later input', maxGoalRounds: 2 })
    await entered.promise
    const message = createUserMessage({ content: [{ type: 'text', text: 'later request' }], source: { kind: 'user' } })
    test.agent.followup(message)
    release.resolve(undefined)

    await vi.waitFor(() => { expect(test.adapter.requests, transitions.join(' > ')).toHaveLength(1) })
    expect(requestText(test.adapter.requests[0]!)).toContain('later request')
    expect(test.agent.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data.id === message.id)).toHaveLength(1)
    expect(test.agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.source.kind === 'goal')).toBe(false)
  })


  it('admits exact numbered rounds until the durable round cap', async () => {
    const test = await harness([() => continueResponse(test.ctx, test.agent, 'round one'), () => continueResponse(test.ctx, test.agent, 'round two')])
    const created = test.ctx.goals.create(test.agent, { objective: 'finish twice', maxGoalRounds: 2 })

    const final = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')

    expect(final).toMatchObject({ id: created.id, roundsStarted: 2, activation: 'disarmed' })
    expect(final?.blockedReason).toEqual({
      code: 'round-limit',
      message: 'Goal reached its configured limit of 2 rounds.',
    })
    expect(test.adapter.requests).toHaveLength(2)
    const rounds: number[] = []
    for (const event of test.agent.session.snapshotEvents()) {
      // Current Goal changes use goal/change; count only admitted positive rounds.
      if (event.type === 'user/message' && event.data.source.kind === 'goal' && event.data.source.round > 0) {
        rounds.push(event.data.source.round)
      }
    }
    expect(rounds).toEqual([1, 2])
    expect(requestText(test.adapter.requests[0]!)).toContain('Round: 1/2')
    expect(requestText(test.adapter.requests[1]!)).toContain('Round: 2/2')
    expect(test.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'request/header' ? [event.data.reason] : [])).toEqual(['initial', 'series'])
  })

  it('never adopts activation from an already-live driver and waits for explicit resume', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(GoalService)
    await ctx.plugin(AgentLoop, { agents: [] })
    const adapter = new ScriptedAdapter([() => continueResponse(ctx, agent, 'after resume')])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('goal-session-hot-load'), { provider: 'mock', model: 'mock' })
    const created = ctx.goals.create(agent, { objective: 'wait for a human', maxGoalRounds: 1 })

    await ctx.plugin(goalSession)
    await Promise.resolve()
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'active', activation: 'disarmed', revision: 1 })
    expect(adapter.requests).toHaveLength(0)

    ctx.goals.resume(agent, created)
    await waitForGoal(ctx, agent, goal => goal?.phase === 'blocked')
    expect(adapter.requests).toHaveLength(1)
  })

  it.each([
    ['rate limit', new LlmError('slow down', 'RATE_LIMIT')],
    ['request error', new Error('provider broke')],
    ['max tokens', maxTokensResponse('unfinished')],
  ] as const)('disarms automatic continuation after a %s', async (_label, response) => {
    const test = await harness([response])
    test.ctx.goals.create(test.agent, { objective: 'stop safely', maxGoalRounds: 8 })

    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.phase === 'active' && current.activation === 'disarmed')

    expect(goal).toMatchObject({ roundsStarted: 1, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('maps a downstream step rejection to blocked without entering the round', async () => {
    const test = await harness([])
    test.ctx.on('agent/pre-step', ({ messages }, next) => messages[0]?.source.kind === 'goal'
      ? Promise.resolve({ kind: 'reject' as const })
      : next())
    test.ctx.goals.create(test.agent, { objective: 'respect policy' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal?.roundsStarted).toBe(0)
    expect(goal?.blockedReason).toEqual({
      code: 'prompt-rejected',
      message: 'Goal round was rejected before entering its step.',
    })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(true)
  })

  it('does not reserve again when a stopped-goal observer queues cancel-scoped work', async () => {
    const test = await harness([textResponse('human follow-up')])
    test.ctx.on('agent/pre-step', ({ messages }, next) => messages[0]?.source.kind === 'goal'
      ? Promise.resolve({ kind: 'reject' as const })
      : next())
    test.ctx.on('goal/changed', ({ agent, change }) => {
      if (change.operation === 'block') agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect the blocker' }], source: { kind: 'user' } }))
    })
    test.ctx.goals.create(test.agent, { objective: 'stop and inspect' })

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(1)
    expect(requestText(test.adapter.requests[0]!)).toContain('inspect the blocker')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'blocked', roundsStarted: 0 })
    expect(test.agent.inbox.nextTurn).toHaveLength(0)
  })

  it('pauses and drops a reserved round when cancellation lands before pre-step', async () => {
    const test = await harness([])
    const cancel = onClaimedMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind === 'goal' && message.source.round > 0) {
        cancel()
        test.agent.cancel({ kind: 'user' })
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'do not start yet' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(0)
    // No admitted continuation round reached the model; goal state changes are
    // represented by their own durable event.
    expect(test.agent.session.snapshotEvents().some(event => event.type === 'user/message'
      && event.data.source.kind === 'goal' && event.data.source.round > 0)).toBe(false)
  })

  it('withdraws a round parked behind cancelled human work so later input runs', async () => {
    const test = await harness(['hang', 'hang', textResponse('answered 1')])
    test.ctx.goals.create(test.agent, { objective: 'park behind human work' })
    await waitForRequests(test.adapter, 1)
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human X' }], source: { kind: 'user' } }))
    test.agent.cancel({ kind: 'user' }, { keepInbox: true })
    const paused = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'paused')
    // Resuming reserves the next round behind the parked human prompt.
    test.ctx.goals.resume(test.agent, { id: paused!.id, revision: paused!.revision })
    await waitForRequests(test.adapter, 2)
    expect(test.agent.inbox.nextTurn.map(message => message.source.kind)).toEqual(['goal'])

    test.agent.cancel({ kind: 'user' }, { keepInbox: true })
    await test.agent.whenIdle()
    expect(test.agent.inbox.nextTurn).toEqual([])
    // The cancelled turn belonged to human work, so continuation disarms without pausing.
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', activation: 'disarmed' })
    expect(test.agent.session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced').at(-1)?.data)
      .toEqual({ target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' })
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human 1' }], source: { kind: 'user' } }))
    await waitForRequests(test.adapter, 3)

    expect(requestText(test.adapter.requests[2]!)).toContain('human 1')
    expect(test.agent.inbox.nextTurn).toEqual([])
  })

  it('pauses an admitted round when cancellation aborts an active step', async () => {
    const test = await harness(['hang'])
    test.ctx.goals.create(test.agent, { objective: 'stop in flight' })
    await waitForRequests(test.adapter, 1)

    test.agent.cancel({ kind: 'user' })
    await test.agent.whenIdle()
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ roundsStarted: 1, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('aborts an in-flight round when a host-initiated pause lands mid-step', async () => {
    const test = await harness(['hang'])
    test.ctx.goals.create(test.agent, { objective: 'stop on host pause' })
    await waitForRequests(test.adapter, 1)

    // A host pause (Web button) runs outside the agent's own turn, so the
    // round driver must stop the live round rather than let the model keep
    // acting or resume the just-paused goal.
    const current = test.ctx.goals.get(test.agent)
    if (current === undefined) throw new Error('missing goal before host pause')
    test.ctx.goals.pause(test.agent, { id: current.id, revision: current.revision })

    await test.agent.whenIdle()
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ roundsStarted: 1, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('keeps a resumed goal running when the pause-turn has not yet converged', async () => {
    const test = await harness(['hang', () => continueResponse(test.ctx, test.agent, 'resumed round')])
    test.ctx.goals.create(test.agent, { objective: 'pause then resume', maxGoalRounds: 2 })
    await waitForRequests(test.adapter, 1)

    const current = test.ctx.goals.get(test.agent)
    if (current === undefined) throw new Error('missing goal before pause')
    const paused = test.ctx.goals.pause(test.agent, { id: current.id, revision: current.revision })
    // Resume before the aborted turn converges to idle. The revision fence in the
    // idle handler must not re-pause this freshly resumed goal.
    test.ctx.goals.resume(test.agent, { id: paused.id, revision: paused.revision })

    const goal = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')

    expect(goal).toMatchObject({ phase: 'blocked', roundsStarted: 2 })
    expect(goal?.blockedReason?.code).toBe('round-limit')
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('lets a model-initiated pause finish its own turn', async () => {
    const holder: { ctx?: Context; agent?: Agent } = {}
    const test = await harness([
      () => {
        if (holder.ctx !== undefined && holder.agent !== undefined) {
          const goal = holder.ctx.goals.get(holder.agent)
          if (goal !== undefined) {
            holder.ctx.goals.pause(holder.agent, { id: goal.id, revision: goal.revision })
          }
        }
        return textResponse('paused myself')
      },
    ])
    holder.ctx = test.ctx
    holder.agent = test.agent

    test.ctx.goals.create(test.agent, { objective: 'pause myself', maxGoalRounds: 2 })

    const goal = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'paused')
    await test.agent.whenIdle()

    expect(goal).toMatchObject({ phase: 'paused', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
    const turnEndKinds = test.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'turn/end' ? [event.data.reason.kind] : [])
    expect(turnEndKinds).toContain('completed')
    expect(turnEndKinds).not.toContain('aborted')
  })

  it('lets already-queued human work finish before reserving the next round', async () => {
    const test = await harness([() => continueWebResponse(test, 'human answer'), () => continueResponse(test.ctx, test.agent, 'goal answer')])
    test.ctx.goals.create(test.agent, { objective: 'continue after the human', maxGoalRounds: 1 })
    enqueueWebRequest(test.ctx, test.agent, 'human goes first; then continue the current goal')

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')

    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[0]!)).toContain('human goes first')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('<goal_round>')
    expect(test.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'request/header' ? [event.data.reason] : [])).toEqual(['initial', 'series'])
  })

  it('makes a reserved round stale when a listener queues human work behind it', async () => {
    const test = await harness([() => continueWebResponse(test, 'human batch'), () => continueResponse(test.ctx, test.agent, 'later goal')])
    let inserted = false
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || inserted) return
      inserted = true
      enqueueWebRequest(test.ctx, test.agent, 'human joined the pending batch; then continue the current goal')
    })
    test.ctx.goals.create(test.agent, { objective: 'yield to nested human input', maxGoalRounds: 1 })

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')

    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[0]!)).toContain('human joined the pending batch')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('<goal_round>')
  })

  it('blocks a queued reservation made stale by a goal edit and continues the new revision', async () => {
    const test = await harness([() => continueResponse(test.ctx, test.agent, 'new revision')])
    let edited = false
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || edited) return
      edited = true
      const current = test.ctx.goals.get(test.agent)
      if (current === undefined) throw new Error('missing goal during queued edit')
      test.ctx.goals.edit(test.agent, current, { objective: 'new objective' })
    })
    test.ctx.goals.create(test.agent, { objective: 'old objective', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal).toMatchObject({ revision: 3, objective: 'new objective', roundsStarted: 1 })
    const admitted = test.agent.session.snapshotEvents().find(event => event.type === 'user/message'
      && event.data.source.kind === 'goal' && event.data.source.round > 0)
    expect(admitted?.type === 'user/message' && admitted.data.source.kind === 'goal'
      ? admitted.data.source.revision
      : undefined).toBe(2)
  })

  it('rechecks revision after downstream prompt hooks before admitting', async () => {
    const test = await harness([() => continueResponse(test.ctx, test.agent, 'new revision')])
    let edited = false
    test.ctx.on('agent/pre-step', ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !edited) {
        edited = true
        const current = test.ctx.goals.get(agent)
        if (current === undefined) throw new Error('missing goal during prompt edit')
        test.ctx.goals.edit(agent, current, { objective: 'edited downstream' })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'edit during pre-step', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal).toMatchObject({ objective: 'edited downstream', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('does not block a goal that downstream paused before rejecting its prompt', async () => {
    const test = await harness([])
    test.ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      if (!messages.some(message => message.source.kind === 'goal' && message.source.round > 0)) {
        return next()
      }
      const goal = test.ctx.goals.get(agent)
      if (goal === undefined) throw new Error('missing goal before downstream pause')
      test.ctx.goals.pause(agent, { id: goal.id, revision: goal.revision })
      return { kind: 'reject' as const }
    })
    test.ctx.goals.create(test.agent, { objective: 'pause before rejection' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ phase: 'paused' })
    expect(test.adapter.requests).toEqual([])
  })

  it('restores other claimed inputs in order without duplicating queued context', async () => {
    const test = await harness([textResponse('side contexts'), () => continueResponse(test.ctx, test.agent, 'revised goal')])
    const first = stageWebPrompt(test.ctx, test.agent, 'claimed context to restore')
    test.agent.inbox.prepend('next-step', first.message)
    first.ticket.commit()
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let reached = false
    test.ctx.on('agent/pre-step', async ({ messages }, next) => {
      const decision = await next()
      if (!messages.some(message => message.source.kind === 'goal' && message.source.round > 0) || reached) return decision
      reached = true
      expect(messages.some(message => message.id === first.message.id)).toBe(true)
      entered.resolve(undefined)
      await release.promise
      return decision.kind === 'reject' ? decision : {
        ...decision, messages: [...decision.messages, queuedStep, queuedTurn],
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'stale before admission', maxGoalRounds: 1 })
    await entered.promise
    const step = stageWebPrompt(test.ctx, test.agent, 'context already queued for the next step')
    const queuedStep = step.message
    test.agent.inbox.prepend('next-step', queuedStep)
    step.ticket.commit()
    const turn = stageWebPrompt(test.ctx, test.agent, 'context already queued for the next turn')
    const queuedTurn = turn.message
    test.agent.followup(queuedTurn)
    turn.ticket.commit()
    test.ctx.goals.edit(test.agent, test.ctx.goals.get(test.agent)!, { objective: 'revised after claim' })
    release.resolve(undefined)

    await waitForRequests(test.adapter, 1)
    await test.agent.whenIdle()
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    const text = requestText(test.adapter.requests[0]!)
    expect(text.indexOf('claimed context to restore')).toBeLessThan(text.indexOf('context already queued for the next step'))
    expect(text.indexOf('context already queued for the next step')).toBeLessThan(text.indexOf('context already queued for the next turn'))
    expect(text).not.toContain('<goal_round>')
    for (const message of [first.message, queuedStep, queuedTurn]) {
      expect(test.agent.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data.id === message.id)).toHaveLength(1)
    }
    test.ctx.goals.resume(test.agent, test.ctx.goals.get(test.agent)!)
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')
    expect(goal).toMatchObject({ objective: 'revised after claim', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[1]!)).toContain('revised after claim')
    expect(requestText(test.adapter.requests[1]!)).not.toContain('stale before admission')
  })

  it('disarms without dispatch when a durability checkpoint fails', async () => {
    const test = await harness([])
    test.ctx.on('session/flush', () => Promise.reject(new Error('disk unavailable')))
    test.ctx.goals.create(test.agent, { objective: 'do not outrun storage' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('disarms instead of reserving another round when the round checkpoint fails', async () => {
    const test = await harness([textResponse('round one ran')])
    // The loop persists eagerly with no turn-end flush, so the driver owns
    // the round durability barrier. Let goal creation's checkpoint pass, then
    // fail the flush that settles round one: no second round may be reserved
    // on state that was never persisted.
    let flushes = 0
    test.ctx.on('session/flush', () => {
      flushes += 1
      // Flush 1 is goal creation's checkpoint; flush 2 settles round one.
      return flushes >= 2 ? Promise.reject(new Error('round checkpoint failed')) : undefined
    })
    test.ctx.goals.create(test.agent, { objective: 'no autonomous rounds without durability', maxGoalRounds: 5 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('reserves the next round only after the settled round checkpoint succeeds', async () => {
    const test = await harness([() => continueResponse(test.ctx, test.agent, 'round one'), () => continueResponse(test.ctx, test.agent, 'round two')])
    const flushes: number[] = []
    const checkpoint = Promise.withResolvers<undefined>()
    test.ctx.on('session/flush', () => {
      flushes.push(test.adapter.requests.length)
      return test.adapter.requests.length === 1 ? checkpoint.promise : undefined
    })
    test.ctx.goals.create(test.agent, { objective: 'checkpoint between rounds', maxGoalRounds: 2 })

    await vi.waitFor(() => { expect(flushes).toContain(1) })
    expect(test.adapter.requests).toHaveLength(1)
    checkpoint.resolve(undefined)
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal?.blockedReason?.code).toBe('round-limit')
    expect(goal?.roundsStarted).toBe(2)
    expect(test.adapter.requests).toHaveLength(2)
    // A flush was observed after round one settled and before round two
    // dispatched (recorded request count 1 at flush time).
    expect(flushes).toContain(1)
  })

  it('contains a checkpoint failure after a clear notification leaves no current goal', async () => {
    const test = await harness([])
    test.ctx.on('session/flush', () => Promise.reject(new Error('clear checkpoint failed')))
    agentEvents(test.ctx, test.agent).emit('goal/changed', {
      change: {
        operation: 'clear',
        ref: { id: GoalId('cleared-goal'), revision: 2 },
      },
    })
    await new Promise<void>((resolve) => { setImmediate(resolve) })

    expect(test.ctx.goals.get(test.agent)).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('settles a goal round from its successful retry turn, not the failed original', async () => {
    const test = await harness([
      new LlmError('transient', 'SERVER'),
      () => continueResponse(test.ctx, test.agent, 'retry succeeded'),
    ])
    // The llm-retry shape: schedule one retry for the failed goal-round request.
    let retried = false
    test.ctx.on('agent/request-error', async (_payload) => {
      if (!retried) {
        retried = true
        return { kind: 'retry' }
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a transient failure', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    // The retry turn's completed outcome settles the round: round-limit, not
    // the failed original turn's turn-error.
    expect(goal?.blockedReason?.code).toBe('round-limit')
    expect(goal?.roundsStarted).toBe(1)
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('does not double-clear when a throwing hook already cancelled the round', async () => {
    const test = await harness([])
    // The downstream hook cancels (pausing the goal and clearing the queued
    // attempt through cancel-requested) and THEN throws: the catch finds no
    // matching reservation and must not reschedule a paused goal.
    let fired = false
    test.ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !fired) {
        fired = true
        agent.cancel({ kind: 'user' })
        throw new Error('hook cancelled then exploded')
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'cancel then throw' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()
    await new Promise((resolve) => { setImmediate(resolve) })

    expect(goal?.roundsStarted).toBe(0)
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'paused' })
  })

  it('fails closed when a downstream pre-step hook throws', async () => {
    const test = await harness([])
    // Registered after goal-round-driver's own listener: the throw propagates back
    // through goal-round-driver's next() await, dropping the whole step proposal.
    let threw = false
    test.ctx.on('agent/pre-step', async ({ messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !threw) {
        threw = true
        throw new Error('downstream pre-step hook exploded')
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a throwing hook', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')
    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.inbox.nextTurn).toHaveLength(0)
  })

  it('a retry turn on a non-goal failure leaves the goal reservation untouched', async () => {
    const test = await harness([
      new LlmError('transient on human turn', 'SERVER'),
      textResponse('human retry succeeded'),
      () => continueResponse(test.ctx, test.agent, 'goal round ran'),
    ])
    let retried = false
    test.ctx.on('agent/request-error', async (_payload) => {
      if (!retried) {
        retried = true
        return { kind: 'retry' }
      }
    })
    // A human prompt fails and retries while a goal is armed but its round
    // is not yet reserved: the retry trigger must not adopt or clear
    // anything (the attempt is absent), and the goal proceeds normally.
    test.ctx.goals.create(test.agent, { objective: 'ignore foreign retries', maxGoalRounds: 1 })
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human work' }], source: { kind: 'user' } }))

    await waitForRequests(test.adapter, 2)
    await test.agent.whenIdle()
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    test.ctx.goals.resume(test.agent, test.ctx.goals.get(test.agent)!)
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')
    expect(goal?.blockedReason?.code).toBe('round-limit')
    expect(goal?.roundsStarted).toBe(1)
  })

  it('blocks the goal when a custom agent rejects the otherwise valid follow-up', async () => {
    const test = await harness([])
    // Reject only the goal-sourced round follow-up, not the state-change injection
    // that precedes it.
    const realFollowup = test.agent.followup.bind(test.agent)
    vi.spyOn(test.agent, 'followup').mockImplementation((input) => {
      if (input.source.kind === 'goal') {
        throw new Error('queue rejected')
      }
      realFollowup(input)
    })
    test.ctx.goals.create(test.agent, { objective: 'handle queue failure' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(goal?.blockedReason).toEqual({
      code: 'queue-failed',
      message: 'Could not queue goal round 1: queue rejected',
    })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('preserves a custom agent side effect when followup disarms before throwing', async () => {
    const test = await harness([])
    const realFollowup = test.agent.followup.bind(test.agent)
    vi.spyOn(test.agent, 'followup').mockImplementation((input) => {
      if (input.source.kind === 'goal') {
        test.ctx.goals.disarm(test.agent)
        throw new Error('queue rejected after disarm')
      }
      realFollowup(input)
    })
    test.ctx.goals.create(test.agent, { objective: 'preserve the newer activation state' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('contains a mutation failure inside the scheduler loop and fails closed', async () => {
    const test = await harness([() => continueResponse(test.ctx, test.agent, 'the only round')])
    // The only ctx.goals.block call in a completing one-round run is the
    // driver's round-limit stop, so the mock fails exactly that drive pass.
    vi.spyOn(test.ctx.goals, 'block').mockImplementationOnce(() => {
      throw new Error('round-limit block failed')
    })
    test.ctx.goals.create(test.agent, { objective: 'contain a driver failure', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 1 })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('contains synchronous scheduler startup failure', async () => {
    const test = await harness([])
    vi.spyOn(test.ctx.agents, 'withoutInitiator').mockImplementationOnce(() => {
      throw 'scheduler closed'
    })
    test.ctx.goals.create(test.agent, { objective: 'fail startup closed' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal?.phase).toBe('active')
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('contains an asynchronously rejected scheduler task', async () => {
    const test = await harness([])
    vi.spyOn(test.ctx.agents, 'withoutInitiator').mockImplementationOnce(
      () => Promise.reject(new Error('scheduler task rejected')),
    )
    test.ctx.goals.create(test.agent, { objective: 'fail task closed' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal?.phase).toBe('active')
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('fails an initial pre-step read closed even when the first disarm attempt throws', async () => {
    const test = await harness([textResponse('unexpected retry')])
    let armed = true
    onClaimedMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || message.source.round <= 0 || !armed) return
      armed = false
      vi.spyOn(test.ctx.goals, 'get').mockImplementationOnce(() => {
        throw new Error('pre-step projection failed')
      })
      vi.spyOn(test.ctx.goals, 'disarm').mockImplementationOnce(() => {
        throw 'disarm failed'
      })
    })
    test.ctx.goals.create(test.agent, { objective: 'retry stale pre-step', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('fails a post-hook read closed before the prompt can enter history', async () => {
    const test = await harness([])
    let armed = true
    test.ctx.on('agent/pre-step', ({ messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && armed) {
        armed = false
        vi.spyOn(test.ctx.goals, 'get').mockImplementationOnce(() => {
          throw new Error('post-hook projection failed')
        })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'block post-hook failure' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('blocks forged goal attribution without touching an absent reservation', async () => {
    const test = await harness([])
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'forged automatic work' }], source: { kind: 'goal', goalId: GoalId('forged-goal'), revision: 1, round: 1 } }))
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(true)
  })

  it('leaves round-zero goal context to the ordinary pre-step chain', async () => {
    const test = await harness([textResponse('accepted context')])
    test.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'goal context' }],
      source: { kind: 'goal', goalId: GoalId('context-goal'), revision: 1, round: 0 },
    }))

    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(1)
    expect(requestText(test.adapter.requests[0]!)).toContain('goal context')
  })

  it('does not invent goal state when ordinary queued work is cancelled', async () => {
    const test = await harness([])
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'cancel ordinary work' }], source: { kind: 'user' } }))
    test.agent.cancel({ kind: 'user' })
    await test.agent.whenIdle()

    expect(test.ctx.goals.get(test.agent)).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('disarms without durably pausing when cancellation belongs to unrelated human work', async () => {
    const test = await harness(['hang'])
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect something first' }], source: { kind: 'user' } }))
    await waitForRequests(test.adapter, 1)
    const created = test.ctx.goals.create(test.agent, { objective: 'continue after inspection' })

    test.agent.cancel({ kind: 'user' })
    await test.agent.whenIdle()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      id: created.id,
      revision: created.revision,
      phase: 'active',
      activation: 'disarmed',
      roundsStarted: 0,
    })
  })

  it('falls back to disarming when a cancelled reservation cannot be paused', async () => {
    const test = await harness([])
    const cancel = onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || message.source.round <= 0) return
      cancel()
      vi.spyOn(test.ctx.goals, 'pause').mockImplementationOnce(() => {
        throw new Error('pause failed')
      })
      test.agent.cancel({ kind: 'user' })
    })
    test.ctx.goals.create(test.agent, { objective: 'fail closed after cancellation' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', revision: 1, roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('rejects the step when downstream cancellation clears the reservation', async () => {
    const test = await harness([])
    let cancelled = false
    test.ctx.on('agent/pre-step', ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !cancelled) {
        cancelled = true
        agent.cancel({ kind: 'user' })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'cancel during pre-step' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()

    expect(goal?.roundsStarted).toBe(0)
    expect(test.adapter.requests).toHaveLength(0)
  })

  /** Provide a subagent service whose descendants settle only when the test says so. */
  function provideDescendants(ctx: Context): { settle(): void; waitForChildren: ReturnType<typeof vi.fn> } {
    let settle!: () => void
    const settled = new Promise<boolean>((resolve) => { settle = () => { resolve(true) } })
    const waitForChildren = vi.fn((_parent: Agent): Promise<boolean> => settled)
    const service: Pick<SubagentRuntime, 'waitForChildren'> = { waitForChildren }
    ctx.provide('subagents', service as SubagentRuntime)
    return { settle, waitForChildren }
  }

  it('does not queue a goal round after the goal is disarmed while descendants settle', async () => {
    const test = await harness([])
    const descendants = provideDescendants(test.ctx)
    const followup = vi.spyOn(test.agent, 'followup')
    test.ctx.goals.create(test.agent, { objective: 'stop while children run' })
    await vi.waitFor(() => { expect(descendants.waitForChildren).toHaveBeenCalledWith(test.agent) })

    test.ctx.goals.disarm(test.agent)
    descendants.settle()
    await new Promise<void>(resolve => setImmediate(resolve))

    expect(followup).not.toHaveBeenCalled()
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', activation: 'disarmed', roundsStarted: 0 })
    expect(test.agent.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(false)
  })

  it('reserves a round only after progressing descendants settle', async () => {
    const test = await harness([textResponse('round one')])
    const descendants = provideDescendants(test.ctx)
    test.ctx.goals.create(test.agent, { objective: 'wait for delegates', maxGoalRounds: 1 })

    await vi.waitFor(() => { expect(descendants.waitForChildren).toHaveBeenCalledWith(test.agent) })
    expect(test.adapter.requests).toHaveLength(0)

    descendants.settle()
    await waitForGoal(test.ctx, test.agent, goal => goal?.roundsStarted === 1)
    await waitForRequests(test.adapter, 1)
  })

  it('does not join descendants for an agent without an armed goal', async () => {
    const test = await harness([textResponse('plain answer')])
    const descendants = provideDescendants(test.ctx)

    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'no goal here' }], source: { kind: 'user' } }))
    await waitForRequests(test.adapter, 1)
    await test.agent.whenIdle()

    expect(descendants.waitForChildren).not.toHaveBeenCalled()
  })

  it('runs human work that arrives while descendants progress before the next round', async () => {
    const test = await harness([() => continueWebResponse(test, 'human answer'), () => continueResponse(test.ctx, test.agent, 'goal answer')])
    const descendants = provideDescendants(test.ctx)
    test.ctx.goals.create(test.agent, { objective: 'yield to human input', maxGoalRounds: 1 })
    await vi.waitFor(() => { expect(descendants.waitForChildren).toHaveBeenCalled() })

    enqueueWebRequest(test.ctx, test.agent, 'human during the wait; then continue the current goal')
    await waitForRequests(test.adapter, 1)
    descendants.settle()

    await waitForGoal(test.ctx, test.agent, goal => goal?.roundsStarted === 1)
    await waitForRequests(test.adapter, 2)
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('<goal_round>')
  })

  it('reserves no round for a goal paused while descendants progress', async () => {
    const test = await harness([])
    const descendants = provideDescendants(test.ctx)
    const created = test.ctx.goals.create(test.agent, { objective: 'pause during the wait' })
    await vi.waitFor(() => { expect(descendants.waitForChildren).toHaveBeenCalled() })

    test.ctx.goals.pause(test.agent, { id: created.id, revision: created.revision })
    descendants.settle()

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'paused')
    await test.agent.whenIdle()
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('lets the driver unload while descendants progress', async () => {
    const test = await harness([])
    const descendants = provideDescendants(test.ctx)
    test.ctx.goals.create(test.agent, { objective: 'unload while delegates run' })
    await vi.waitFor(() => { expect(descendants.waitForChildren).toHaveBeenCalled() })

    await test.driver.dispose()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({ roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('disarms and cancels an admitted round before driver teardown completes', async () => {
    const test = await harness(['hang'])
    test.ctx.goals.create(test.agent, { objective: 'survive plugin unload' })
    await waitForRequests(test.adapter, 1)

    await test.driver.dispose()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'active',
      activation: 'disarmed',
      roundsStarted: 1,
    })
    expect(test.agent.status).toBe('idle')
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('cancels an accepted queued round and awaits its driver task during teardown', async () => {
    const test = await harness([])
    let unloading: Promise<void> | undefined
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind === 'goal' && unloading === undefined) {
        unloading = Promise.resolve(test.driver.dispose())
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'unload while queued' })
    await vi.waitFor(() => { expect(unloading).toBeDefined() })
    await unloading

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'active',
      activation: 'disarmed',
      roundsStarted: 0,
    })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('resets process-local scheduling state at a session-start edge', async () => {
    const test = await harness([() => continueResponse(test.ctx, test.agent, 'after explicit resume')])
    const created = test.ctx.goals.create(test.agent, { objective: 'restart safely', maxGoalRounds: 1 })
    await agentEvents(test.ctx, test.agent).serial('agent/created', { source: 'resume' })
    await Promise.resolve()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({ activation: 'disarmed', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)

    test.ctx.goals.resume(test.agent, created)
    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('disarms when a round turn/end cannot commit', async () => {
    const test = await harness([textResponse('round ran')])
    test.ctx.on('internal/dispatch', (_mode, name, args) => {
      if (name !== 'session/event') return
      const event = args[1] as { type: string }
      if (event.type === 'turn/end') throw new Error('turn close permanently rejected')
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a lost turn end' })
    await waitForRequests(test.adapter, 1)
    await test.agent.whenIdle()
    await new Promise((resolve) => { setImmediate(resolve) })

    expect(test.adapter.requests).toHaveLength(1)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'active',
      activation: 'disarmed',
    })
  })

  it('disarms instead of continuing when a plugin reports a post-turn persistence failure', async () => {
    const test = await harness([textResponse('round one')])
    test.ctx.on('session/event', (session, event) => {
      if (session === test.agent.session && event.type === 'turn/end') {
        agentEvents(test.ctx, test.agent).emit('agent/error', { turn: event.data.turn, step: 1, error: new Error('post-turn flush failed') })
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'stop when durability is lost', maxGoalRounds: 8 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')
    await test.agent.whenIdle()

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('ignores a post-turn failure reported for a retired agent', async () => {
    const test = await harness([textResponse('ordinary work')])
    const handle = await test.ctx.agents.create({
      sessionId: SessionId('goal-session-retired'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'one ordinary turn' }], source: { kind: 'user' } }))
    await handle.agent.whenIdle()
    const closed = handle.agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    if (closed?.type !== 'turn/end') throw new Error('expected a closed turn')
    await handle.dispose()
    const warn = vi.spyOn(test.ctx.logger, 'warn')

    agentEvents(test.ctx, handle.agent).emit('agent/error', { turn: closed.data.turn, step: 1, error: new Error('late flush failure') })

    expect(test.ctx.agents.get(handle.agent.id)).toBeUndefined()
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('goal-round-driver'))
  })

  it('keeps terminal agent failure disarmed and defers queued human work until another wakeup', async () => {
    const test = await harness([new Error('round one broke'), textResponse('human answer')])
    let queued = false
    test.ctx.on('session/event', (session, event) => {
      if (session !== test.agent.session || queued) return
      if (event.type === 'user/message' && event.data.source.kind === 'goal') {
        queued = true
        queueMicrotask(() => {
          test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human interleaved' }], source: { kind: 'user' } }))
        })
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a stale failure', maxGoalRounds: 1 })

    await waitForGoal(test.ctx, test.agent, current =>
      current?.phase === 'active' && current.activation === 'disarmed')

    expect(test.adapter.requests).toHaveLength(1)
    expect(test.agent.inbox.nextTurn).toHaveLength(1)

    test.agent.steer(createUserMessage({ content: [{ type: 'text', text: 'resume after failure' }], source: { kind: 'user' } }))
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[1]!)).toContain('human interleaved')
    expect(requestText(test.adapter.requests[1]!)).toContain('resume after failure')
  })

  it('waits for work queued by a pause observer before considering the next round', async () => {
    const test = await harness(['hang', textResponse('inspection answer')])
    test.ctx.on('goal/changed', ({ agent, change }) => {
      if (agent === test.agent && change.operation === 'pause') {
        agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect the pause' }], source: { kind: 'user' } }))
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'pause then inspect' })
    await waitForRequests(test.adapter, 1)

    test.agent.cancel({ kind: 'user' })
    await waitForRequests(test.adapter, 2)
    await test.agent.whenIdle()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'paused',
      roundsStarted: 1,
      activation: 'disarmed',
    })
    expect(requestText(test.adapter.requests[1]!)).toContain('inspect the pause')
  })

  it('does not re-block a goal the downstream veto already saw cancelled', async () => {
    const test = await harness([])
    let vetoed = false
    test.ctx.on('agent/pre-step', ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !vetoed) {
        vetoed = true
        agent.cancel({ kind: 'user' })
        return Promise.resolve<PreStepDecision>({
          kind: 'reject',
        })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'veto after cancellation' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()

    // Cancellation already cleared the reservation and paused the goal, so the
    // veto neither touches an absent attempt nor blocks the paused goal.
    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('awaits a claimed reservation stuck in pre-step during teardown without cancelling', async () => {
    const test = await harness([])
    let release: (() => void) | undefined
    test.ctx.on('agent/pre-step', async ({ messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && release === undefined) {
        await new Promise<void>((resolve) => { release = resolve })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'unload during pre-step' })
    await vi.waitFor(() => { expect(release).toBeDefined() })

    const disposal = Promise.resolve(test.driver.dispose())
    await waitForGoal(test.ctx, test.agent, goal => goal?.activation === 'disarmed')
    release?.()
    await disposal

    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(true)
  })

  it('ignores session events without an exact owning agent and retires disposed agent state', async () => {
    const test = await harness([])
    const orphan = test.ctx.sessions.create(SessionId('goal-session-orphan'))
    orphan.append('turn/start', {
      turn: 1,
    })
    orphan.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const handle = await test.ctx.agents.create({
      sessionId: SessionId('goal-session-disposed'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    await handle.dispose()

    expect(test.ctx.agents.get(handle.agent.id)).toBeUndefined()
  })
})

describe('goal completion verification gate', () => {
  function isPidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  async function requestRoundAuthority(
    ctx: Context,
    agent: Agent,
    signal: AbortSignal,
  ) {
    const goal = ctx.goals.get(agent)
    const turnStartSeq = ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')?.openTurnStartSeq
    if (goal === undefined || turnStartSeq === undefined || turnStartSeq === null) {
      throw new Error('missing current Goal round turn')
    }
    return await agentEvents(ctx, agent).serial('goal/round-authority', {
      ref: { id: goal.id, revision: goal.revision },
      round: goal.roundsStarted,
      turnStartSeq,
      action: 'complete',
      signal,
    })
  }

  it('keeps default behavior when neither completionVerifier nor verify-completion listeners exist', async () => {
    const test = await harness([
      async (options) => {
        const result = await requestRoundAuthority(test.ctx, test.agent, options.signal ?? new AbortController().signal)
        expect(result).toMatchObject({ accepted: true, goal: { phase: 'complete' } })
        return textResponse('done')
      },
    ])
    test.ctx.goals.create(test.agent, { objective: 'default complete' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'complete')
    await test.agent.whenIdle()
    expect(goal).toMatchObject({ phase: 'complete', roundsStarted: 1 })
  })

  it('rejects complete when goal/verify-completion returns passed=false and keeps goal active and armed for retry', async () => {
    let shouldPass = false
    let roundOneResult: Awaited<ReturnType<typeof requestRoundAuthority>> | undefined
    let roundTwoResult: Awaited<ReturnType<typeof requestRoundAuthority>> | undefined
    const test = await harness([
      async (options) => {
        roundOneResult = await requestRoundAuthority(test.ctx, test.agent, options.signal ?? new AbortController().signal)
        return await continueResponse(test.ctx, test.agent, 'fixing test failure')
      },
      async (options) => {
        shouldPass = true
        roundTwoResult = await requestRoundAuthority(test.ctx, test.agent, options.signal ?? new AbortController().signal)
        return textResponse('completed after verification')
      },
    ], (ctx) => {
      ctx.on('goal/verify-completion', () => {
        if (!shouldPass) return { passed: false, reason: 'unit suite failed' }
        return { passed: true }
      })
    })
    test.ctx.goals.create(test.agent, { objective: 'pass verifier before completion', maxGoalRounds: 3 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'complete')
    await test.agent.whenIdle()

    expect(roundOneResult).toEqual({ accepted: false, reason: 'unit suite failed' })
    expect(roundTwoResult).toMatchObject({ accepted: true, goal: { phase: 'complete' } })
    expect(goal).toMatchObject({ phase: 'complete', roundsStarted: 2 })
  })

  it('runs every goal/verify-completion listener in order without short-circuiting on passed=true', async () => {
    const calls: string[] = []
    let secondShouldPass = false
    let roundOneResult: Awaited<ReturnType<typeof requestRoundAuthority>> | undefined
    let roundTwoResult: Awaited<ReturnType<typeof requestRoundAuthority>> | undefined
    const test = await harness([
      async (options) => {
        roundOneResult = await requestRoundAuthority(test.ctx, test.agent, options.signal ?? new AbortController().signal)
        return await continueResponse(test.ctx, test.agent, 'fixing second verifier blocker')
      },
      async (options) => {
        secondShouldPass = true
        roundTwoResult = await requestRoundAuthority(test.ctx, test.agent, options.signal ?? new AbortController().signal)
        return textResponse('completed after both verifiers pass')
      },
    ], (ctx) => {
      ctx.on('goal/verify-completion', () => {
        calls.push('first')
        return { passed: true }
      })
      ctx.on('goal/verify-completion', () => {
        calls.push('second')
        if (!secondShouldPass) return { passed: false, reason: 'blocked-by-second' }
        return { passed: true }
      })
    })
    test.ctx.goals.create(test.agent, { objective: 'run all completion verifiers', maxGoalRounds: 3 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'complete')
    await test.agent.whenIdle()

    expect(calls).toEqual(['first', 'second', 'first', 'second'])
    expect(roundOneResult).toEqual({ accepted: false, reason: 'blocked-by-second' })
    expect(roundTwoResult).toMatchObject({ accepted: true, goal: { phase: 'complete' } })
    expect(goal).toMatchObject({ phase: 'complete', roundsStarted: 2 })
  })

  it('stops invoking later goal/verify-completion listeners after rejection or thrown error', async () => {
    let secondCalls = 0
    let firstThrows = false
    let roundOneResult: Awaited<ReturnType<typeof requestRoundAuthority>> | undefined
    let roundTwoResult: Awaited<ReturnType<typeof requestRoundAuthority>> | undefined
    const test = await harness([
      async (options) => {
        roundOneResult = await requestRoundAuthority(test.ctx, test.agent, options.signal ?? new AbortController().signal)
        return await continueResponse(test.ctx, test.agent, 'retrying after first rejection')
      },
      async (options) => {
        firstThrows = true
        roundTwoResult = await requestRoundAuthority(test.ctx, test.agent, options.signal ?? new AbortController().signal)
        return textResponse('stopped after error')
      },
    ], (ctx) => {
      ctx.on('goal/verify-completion', () => {
        if (firstThrows) throw new Error('verifier crashed')
        return { passed: false, reason: 'blocked-by-first' }
      })
      ctx.on('goal/verify-completion', () => {
        secondCalls += 1
        return { passed: true }
      })
    })
    test.ctx.goals.create(test.agent, { objective: 'stop on first failure', maxGoalRounds: 3 })

    await waitForRequests(test.adapter, 2)
    await test.agent.whenIdle()

    expect(secondCalls).toBe(0)
    expect(roundOneResult).toEqual({ accepted: false, reason: 'blocked-by-first' })
    expect(roundTwoResult).toEqual({ accepted: false, reason: 'completion verification failed: verifier crashed' })
    expect(test.ctx.goals.get(test.agent)?.phase).toBe('active')
  })

  it('runs completionVerifier in the session workingDirectory when completionVerifier.cwd is omitted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-goal-verifier-session-cwd-'))
    const expectedCwd = realpathSync(dir)
    const cwdFile = join(dir, 'actual-cwd.txt')
    const writeCwdScript = 'require("node:fs").writeFileSync(process.argv[1], process.cwd());'
    const ensureSpy = vi.fn()
    const setSpy = vi.fn()
    let authorityResult: Awaited<ReturnType<typeof requestRoundAuthority>> | undefined
    try {
      const test = await harness([
        async (options) => {
          authorityResult = await requestRoundAuthority(test.ctx, test.agent, options.signal ?? new AbortController().signal)
          return textResponse('verified in session workingDirectory')
        },
      ], (ctx) => {
        ctx.provide('workingDirectory', {
          defaultDirectory: expectedCwd,
          get: () => expectedCwd,
          ensure: ensureSpy,
          set: setSpy,
        } as never)
      }, {
        completionVerifier: { command: [process.execPath, '-e', writeCwdScript, cwdFile] },
      })
      test.ctx.goals.create(test.agent, { objective: 'verify session workingDirectory fallback' })

      const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'complete')
      await test.agent.whenIdle()

      expect(authorityResult).toMatchObject({ accepted: true, goal: { phase: 'complete' } })
      expect(goal).toMatchObject({ phase: 'complete', roundsStarted: 1 })
      expect(realpathSync(readFileSync(cwdFile, 'utf8'))).toBe(expectedCwd)
      expect(ensureSpy).not.toHaveBeenCalled()
      expect(setSpy).not.toHaveBeenCalled()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('falls back to agent.session.header.cwd when workingDirectory is absent and respects explicit completionVerifier.cwd', async () => {
    const headerDir = mkdtempSync(join(tmpdir(), 'dsh-goal-verifier-header-cwd-'))
    const explicitDir = mkdtempSync(join(tmpdir(), 'dsh-goal-verifier-explicit-cwd-'))
    const expectedHeaderCwd = realpathSync(headerDir)
    const expectedExplicitCwd = realpathSync(explicitDir)
    const headerOut = join(headerDir, 'actual-cwd.txt')
    const explicitOut = join(explicitDir, 'actual-cwd.txt')
    const writeCwdScript = 'require("node:fs").writeFileSync(process.argv[1], process.cwd());'
    try {
      // Case 1: no workingDirectory service and no configured cwd -> session header.cwd.
      const ctx1 = new Context()
      contexts.push(ctx1)
      await mountAgentLoopTestDependencies(ctx1)
      await ctx1.plugin(GoalService)
      await ctx1.plugin(goalSession, {
        completionVerifier: { command: [process.execPath, '-e', writeCwdScript, headerOut] },
      })
      await ctx1.plugin(AgentLoop, { agents: [] })
      const holder1: { agent?: Agent } = {}
      ctx1.llm.registerAdapter(['mock'], new ScriptedAdapter([
        async (options) => {
          const outcome = await requestRoundAuthority(ctx1, holder1.agent!, options.signal ?? new AbortController().signal)
          expect(outcome).toMatchObject({ accepted: true, goal: { phase: 'complete' } })
          return textResponse('verified in header cwd')
        },
      ]))
      const agent1 = await ctx1.agentLoop.create(SessionId(`goal-header-cwd-${Math.random()}`), {
        provider: 'mock',
        model: 'mock',
      }, {
        cwd: expectedHeaderCwd,
      })
      holder1.agent = agent1
      ctx1.goals.create(agent1, { objective: 'verify header cwd fallback' })
      await waitForGoal(ctx1, agent1, current => current?.phase === 'complete')
      await agent1.whenIdle()
      expect(realpathSync(readFileSync(headerOut, 'utf8'))).toBe(expectedHeaderCwd)

      // Case 2: explicit completionVerifier.cwd takes precedence over workingDirectory and header.cwd.
      const ctx2 = new Context()
      contexts.push(ctx2)
      await mountAgentLoopTestDependencies(ctx2)
      provideWorkingDirectoryFixture(ctx2, expectedHeaderCwd)
      await ctx2.plugin(GoalService)
      await ctx2.plugin(goalSession, {
        completionVerifier: {
          command: [process.execPath, '-e', writeCwdScript, explicitOut],
          cwd: expectedExplicitCwd,
        },
      })
      await ctx2.plugin(AgentLoop, { agents: [] })
      const holder2: { agent?: Agent } = {}
      ctx2.llm.registerAdapter(['mock'], new ScriptedAdapter([
        async (options) => {
          const outcome = await requestRoundAuthority(ctx2, holder2.agent!, options.signal ?? new AbortController().signal)
          expect(outcome).toMatchObject({ accepted: true, goal: { phase: 'complete' } })
          return textResponse('verified in explicit cwd')
        },
      ]))
      const agent2 = await ctx2.agentLoop.create(SessionId(`goal-explicit-cwd-${Math.random()}`), {
        provider: 'mock',
        model: 'mock',
      }, {
        cwd: expectedHeaderCwd,
      })
      holder2.agent = agent2
      ctx2.goals.create(agent2, { objective: 'verify explicit cwd override' })
      await waitForGoal(ctx2, agent2, current => current?.phase === 'complete')
      await agent2.whenIdle()
      expect(realpathSync(readFileSync(explicitOut, 'utf8'))).toBe(expectedExplicitCwd)
    } finally {
      rmSync(headerDir, { recursive: true, force: true })
      rmSync(explicitDir, { recursive: true, force: true })
    }
  })

  it('rejects complete with bounded 4 KiB output tail when completionVerifier command fails, then completes after pass', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-goal-verifier-pass-'))
    const markerFile = join(dir, 'pass.flag')
    const script = [
      'const fs = require("node:fs");',
      'if (fs.existsSync(process.argv[1])) process.exit(0);',
      'process.stdout.write("X".repeat(12000));',
      'process.stderr.write("VERIFIER_TAIL_END");',
      'process.exit(2);',
    ].join(' ')
    let roundOneResult: Awaited<ReturnType<typeof requestRoundAuthority>> | undefined
    let roundTwoResult: Awaited<ReturnType<typeof requestRoundAuthority>> | undefined
    try {
      const test = await harness([
        async (options) => {
          roundOneResult = await requestRoundAuthority(test.ctx, test.agent, options.signal ?? new AbortController().signal)
          const midGoal = test.ctx.goals.get(test.agent)
          expect(midGoal).toMatchObject({ phase: 'active', activation: 'armed' })
          return await continueResponse(test.ctx, test.agent, 'creating flag before retry')
        },
        async (options) => {
          const { writeFileSync } = await import('node:fs')
          writeFileSync(markerFile, 'ok')
          roundTwoResult = await requestRoundAuthority(test.ctx, test.agent, options.signal ?? new AbortController().signal)
          return textResponse('done')
        },
      ], undefined, {
        completionVerifier: { command: [process.execPath, '-e', script, markerFile] },
      })
      test.ctx.goals.create(test.agent, { objective: 'verify command gate', maxGoalRounds: 3 })

      const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'complete')
      await test.agent.whenIdle()

      expect(roundOneResult).toMatchObject({ accepted: false })
      if (roundOneResult === undefined || roundOneResult.accepted) throw new Error('expected command failure')
      expect(roundOneResult.reason).toContain('VERIFIER_TAIL_END')
      expect(Buffer.byteLength(roundOneResult.reason, 'utf8')).toBeLessThanOrEqual(4096 + 256)
      expect(roundTwoResult).toMatchObject({ accepted: true, goal: { phase: 'complete' } })
      expect(goal).toMatchObject({ phase: 'complete', roundsStarted: 2 })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(['input', 'edit', 'cancel'] as const)(
    'rejects late commit in post-verify re-validation when %s races an async verifier',
    async (race) => {
      const verifierEntered = Promise.withResolvers<undefined>()
      const releaseVerifier = Promise.withResolvers<undefined>()
      let authorityResult: Awaited<ReturnType<typeof requestRoundAuthority>> | undefined
      const test = await harness([
        async (options) => {
          authorityResult = await requestRoundAuthority(test.ctx, test.agent, options.signal ?? new AbortController().signal)
          return textResponse('after race')
        },
        textResponse('second round'),
      ], (ctx) => {
        ctx.on('goal/verify-completion', async () => {
          verifierEntered.resolve(undefined)
          await releaseVerifier.promise
          return { passed: true }
        })
      })
      const created = test.ctx.goals.create(test.agent, { objective: 'race protected objective', maxGoalRounds: 3 })

      await verifierEntered.promise
      if (race === 'input') {
        test.agent.inject(createUserMessage({ content: [{ type: 'text', text: 'late input' }], source: { kind: 'test' } }))
      } else if (race === 'edit') {
        test.ctx.goals.edit(test.agent, created, { objective: 'edited mid verification' })
      } else {
        test.agent.cancel({ kind: 'user' })
      }
      releaseVerifier.resolve(undefined)

      await test.agent.whenIdle()
      expect(authorityResult?.accepted).toBe(false)
      expect(test.ctx.goals.get(test.agent)?.phase).not.toBe('complete')
    },
  )

  it.each(['timeout', 'abort', 'unload'] as const)(
    'terminates the verifier child process tree on %s without leaking descendant processes',
    async (mode) => {
      const dir = mkdtempSync(join(tmpdir(), `dsh-goal-verifier-${mode}-`))
      const pidFile = join(dir, 'pids.json')
      const spawnTreeScript = [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        'fs.writeFileSync(process.argv[1], JSON.stringify({ parentPid: process.pid, childPid: child.pid }));',
        'setInterval(() => {}, 1000);',
      ].join(' ')
      let result: Awaited<ReturnType<typeof requestRoundAuthority>> | undefined
      try {
        const externalAbort = new AbortController()
        let recordedPids: { parentPid: number; childPid: number } | undefined
        const test = await harness([
          async (options) => {
            const pending = requestRoundAuthority(
              test.ctx,
              test.agent,
              mode === 'abort' ? externalAbort.signal : (options.signal ?? new AbortController().signal),
            )
            await vi.waitFor(() => { expect(existsSync(pidFile)).toBe(true) })
            recordedPids = JSON.parse(readFileSync(pidFile, 'utf8')) as { parentPid: number; childPid: number }
            expect(isPidAlive(recordedPids.parentPid)).toBe(true)
            expect(isPidAlive(recordedPids.childPid)).toBe(true)
            if (mode === 'abort') externalAbort.abort()
            if (mode === 'unload') void test.driver.dispose()
            result = await pending
            await vi.waitFor(() => {
              expect(isPidAlive(recordedPids!.parentPid)).toBe(false)
              expect(isPidAlive(recordedPids!.childPid)).toBe(false)
            })
            return textResponse('done')
          },
        ], undefined, {
          completionVerifier: {
            command: [process.execPath, '-e', spawnTreeScript, pidFile],
            timeoutMs: mode === 'timeout' ? 150 : 10_000,
          },
        })
        test.ctx.goals.create(test.agent, { objective: 'kill child tree on abort, timeout, or unload' })

        await waitForRequests(test.adapter, 1)
        await test.agent.whenIdle()
        expect(result).toMatchObject({ accepted: false })
        expect(test.ctx.goals.get(test.agent)?.phase).toBe('active')
        expect(recordedPids).toBeDefined()
        expect(isPidAlive(recordedPids!.parentPid)).toBe(false)
        expect(isPidAlive(recordedPids!.childPid)).toBe(false)
      } finally {
        if (existsSync(pidFile)) {
          try {
            const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as { parentPid: number; childPid: number }
            for (const pid of [pids.childPid, pids.parentPid]) {
              try { process.kill(pid, 'SIGKILL') } catch {}
            }
          } catch {}
        }
        rmSync(dir, { recursive: true, force: true })
      }
    },
    10_000,
  )
})
