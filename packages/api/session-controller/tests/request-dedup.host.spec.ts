import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { MessageSource } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import type SessionController from '../src/index.ts'
import type { SessionRequestId } from '../src/types.ts'
import { createSessionTestController } from './test-remote.ts'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

const SESSION = SessionId('request-dedup')
const REQUEST = 'request-dedup-id' as SessionRequestId
const OTHER = 'request-dedup-other' as SessionRequestId

async function harness(goals?: unknown): Promise<{
  readonly ctx: Context
  readonly agent: Agent
  readonly controller: SessionController
  readonly adapter: MockAdapter
}> {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await mountAgentLoopTestDependencies(ctx)
  const adapter = new MockAdapter(Array.from({ length: 8 }, () => textResponse('done')))
  ctx.llm.registerAdapter(['mock'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SESSION, { provider: 'mock', model: 'mock' })
  if (goals !== undefined) ctx.provide('goals', goals as never)
  const controller = createSessionTestController(ctx, {
    defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
    cwd: '/tmp',
  })
  return { ctx, agent, controller, adapter }
}

function commandPrompt(controller: SessionCommandController, requestId: SessionRequestId) {
  const source: MessageSource = { kind: 'user', rpcId: requestId }
  return controller.prompt({
    requestId,
    sessionId: SESSION,
    mode: 'queue',
    content: [{ type: 'text', text: `prompt ${requestId}` }],
  }, source)
}

function prompt(controller: SessionController, requestId: SessionRequestId, sessionId: SessionId = SESSION) {
  return controller.prompt({
    requestId,
    sessionId,
    mode: 'queue',
    content: [{ type: 'text', text: `prompt ${requestId}` }],
  }, new AbortController().signal)
}

function userMessages(agent: Agent): SessionEvent[] {
  return agent.session.snapshotEvents().filter(event => event.type === 'user/message'
    && event.data.source.kind === 'user')
}

it.each(['queue', 'steer'] as const)('rejects Skydive %s RPC requests before admission for both chat and control roots', async (mode) => {
  const { ctx, controller, agent, adapter } = await harness()
  const admit = vi.spyOn(ctx.attachments, 'admitPromptContent')
  onTestFinished(() => { admit.mockRestore() })
  const controlId = SessionId('avenlo-skydive-47f68baa-8cf5-4ed5-9ca1-68c581f8a83d')
  const command = {
    requestId: REQUEST, mode, content: [{ type: 'text', text: 'desktop command' }],
  } as const
  const signal = new AbortController().signal
  for (const destination of [
    { sessionId: SESSION, skydive: true },
    { sessionId: controlId, skydive: true },
    { sessionId: controlId },
  ] as const) {
    await expect(controller.prompt({ ...command, ...destination }, signal)).rejects.toMatchObject({ code: 'gateway/bad-request' })
  }
  expect(admit).not.toHaveBeenCalled()
  expect(agent.inbox.nextTurn).toHaveLength(0)
  expect(agent.inbox.nextStep).toHaveLength(0)
  expect(userMessages(agent)).toHaveLength(0)
  expect(adapter.requests).toHaveLength(0)

  // Normal chat and dictation still use the ordinary Session prompt route.
  await expect(prompt(controller, OTHER)).resolves.toEqual({ accepted: true })
  await agent.whenIdle()
  expect(adapter.requests).toHaveLength(1)
  expect(userMessages(agent)[0]?.data).toMatchObject({ source: { kind: 'user', rpcId: OTHER } })
})

it('does not execute a second prompt with the same request id while the first is claimed', async () => {
  const { ctx, agent, controller, adapter } = await harness()
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  ctx.on('agent/pre-step', async ({ agent: subject }, next) => {
    if (subject !== agent) return next()
    entered.resolve(undefined)
    await release.promise
    return next()
  }, { prepend: true })

  const first = prompt(controller, REQUEST)
  await entered.promise
  expect(await prompt(controller, REQUEST)).toEqual({ accepted: true })
  release.resolve(undefined)
  await first
  await agent.whenIdle()

  expect(userMessages(agent)).toHaveLength(1)
  expect(adapter.requests).toHaveLength(1)
})

it('executes two different request ids submitted in the claimed window', async () => {
  const { ctx, agent, controller, adapter } = await harness()
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  ctx.on('agent/pre-step', async ({ agent: subject }, next) => {
    if (subject !== agent) return next()
    entered.resolve(undefined)
    await release.promise
    return next()
  }, { prepend: true })

  const first = prompt(controller, REQUEST)
  await entered.promise
  expect(await prompt(controller, OTHER)).toEqual({ accepted: true })
  release.resolve(undefined)
  await first
  await agent.whenIdle()

  expect(userMessages(agent)).toHaveLength(2)
  expect(adapter.requests).toHaveLength(2)
})

it('accepts a retry after the claimed turn is rejected', async () => {
  const { ctx, agent, controller, adapter } = await harness()
  let proposals = 0
  ctx.on('agent/pre-step', async ({ agent: subject }, next) => {
    if (subject !== agent) return next()
    proposals += 1
    return proposals === 1 ? { kind: 'reject' } : next()
  }, { prepend: true })

  await prompt(controller, REQUEST)
  await agent.whenIdle()
  expect(userMessages(agent)).toHaveLength(0)

  await prompt(controller, REQUEST)
  await agent.whenIdle()
  expect(userMessages(agent)).toHaveLength(1)
  expect(adapter.requests).toHaveLength(1)
})

it('accepts a retry after cancellation during the claimed window', async () => {
  const { ctx, agent, controller, adapter } = await harness()
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  ctx.on('agent/pre-step', async ({ agent: subject, signal }, next) => {
    if (subject !== agent) return next()
    entered.resolve(undefined)
    await Promise.race([
      release.promise,
      new Promise<void>((resolve) => { signal.addEventListener('abort', () =>{  resolve() }, { once: true }) }),
    ])
    return next()
  }, { prepend: true })

  const first = prompt(controller, REQUEST)
  await entered.promise
  await controller.cancel({ sessionId: SESSION })
  release.resolve(undefined)
  await first
  await agent.whenIdle()
  expect(userMessages(agent)).toHaveLength(0)

  await prompt(controller, REQUEST)
  await agent.whenIdle()
  expect(userMessages(agent)).toHaveLength(1)
  expect(adapter.requests).toHaveLength(1)
})

it('keeps a completed request id deduplicated', async () => {
  const { agent, controller, adapter } = await harness()
  await prompt(controller, REQUEST)
  await agent.whenIdle()
  expect(await prompt(controller, REQUEST)).toEqual({ accepted: true })
  await agent.whenIdle()

  expect(userMessages(agent)).toHaveLength(1)
  expect(adapter.requests).toHaveLength(1)
})

it('does not treat a parent committed request id as committed in a fork child', async () => {
  const { ctx, agent, controller, adapter } = await harness()
  ctx.provide('workspaceRegistry', {
    get: () => undefined, list: () => [], archivedSessionIds: [],
  } as never)
  await prompt(controller, REQUEST)
  await agent.whenIdle()
  expect(userMessages(agent)).toHaveLength(1)

  const forked = await controller.fork({ sessionId: SESSION })
  const child = ctx.agents.get(forked.sessionId)
  if (child === undefined) throw new Error('fork child is not live')
  const parentRequests = adapter.requests.length
  expect(await prompt(controller, REQUEST, forked.sessionId)).toEqual({ accepted: true })
  await child.whenIdle()

  const childMessages = child.session.snapshotEvents().filter(
    (event): event is Extract<SessionEvent, { type: 'user/message' }> => event.type === 'user/message'
      && event.data.source.kind === 'user'
      && child.session.isOwnSeq(event.seq),
  )
  expect(childMessages).toHaveLength(1)
  expect(childMessages[0]?.data.source).toMatchObject({ rpcId: REQUEST })
  expect(adapter.requests).toHaveLength(parentRequests + 1)

  // The same id remains deduplicated once the child itself owns the commit.
  expect(await prompt(controller, REQUEST, forked.sessionId)).toEqual({ accepted: true })
  await child.whenIdle()
  expect(child.session.snapshotEvents().filter(event => event.type === 'user/message'
    && event.data.source.kind === 'user'
    && child.session.isOwnSeq(event.seq))).toHaveLength(1)
  expect(adapter.requests).toHaveLength(parentRequests + 1)
})

it('does not enqueue a concurrent twin that passed the early check', async () => {
  const { agent, controller, adapter } = await harness()
  const first = prompt(controller, REQUEST)
  const second = prompt(controller, REQUEST)
  expect(await first).toEqual({ accepted: true })
  expect(await second).toEqual({ accepted: true })
  await agent.whenIdle()

  expect(userMessages(agent)).toHaveLength(1)
  expect(adapter.requests).toHaveLength(1)
})

it('shares the claimed window across controller instances on one Host', async () => {
  const { ctx, agent, controller, adapter } = await harness()
  const second = new SessionCommandController(ctx, new ApiSessionAgentController(ctx), '/tmp')
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  ctx.on('agent/pre-step', async ({ agent: subject }, next) => {
    if (subject !== agent) return next()
    entered.resolve(undefined)
    await release.promise
    return next()
  }, { prepend: true })

  const first = prompt(controller, REQUEST)
  await entered.promise
  expect(await commandPrompt(second, REQUEST)).toEqual({ accepted: true })
  release.resolve(undefined)
  await first
  await agent.whenIdle()

  expect(userMessages(agent)).toHaveLength(1)
  expect(adapter.requests).toHaveLength(1)
})

it('keeps a claim recorded before a second controller is constructed', async () => {
  const { ctx, agent, controller, adapter } = await harness()
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  ctx.on('agent/pre-step', async ({ agent: subject }, next) => {
    if (subject !== agent) return next()
    entered.resolve(undefined)
    await release.promise
    return next()
  }, { prepend: true })

  const first = prompt(controller, REQUEST)
  await entered.promise
  const late = new SessionCommandController(ctx, new ApiSessionAgentController(ctx), '/tmp')
  expect(await commandPrompt(late, REQUEST)).toEqual({ accepted: true })
  release.resolve(undefined)
  await first
  await agent.whenIdle()

  expect(userMessages(agent)).toHaveLength(1)
  expect(adapter.requests).toHaveLength(1)
})

it('stages no second goal web ticket when a retry is deduplicated', async () => {
  let stages = 0
  const goals = {
    openWebPromptAdmission: () => ({
      stage: () => {
        stages += 1
        return { commit: () => {}, revoke: () => {} }
      },
    }),
  }
  const { agent, controller } = await harness(goals)
  await prompt(controller, REQUEST)
  await agent.whenIdle()
  expect(await prompt(controller, REQUEST)).toEqual({ accepted: true })
  await agent.whenIdle()
  expect(stages).toBe(1)
})

it('stages one goal web ticket for a concurrent twin', async () => {
  let stages = 0
  const goals = {
    openWebPromptAdmission: () => ({
      stage: () => {
        stages += 1
        return { commit: () => {}, revoke: () => {} }
      },
    }),
  }
  const { agent, controller } = await harness(goals)
  const first = prompt(controller, REQUEST)
  const second = prompt(controller, REQUEST)
  await first
  await second
  await agent.whenIdle()
  expect(stages).toBe(1)
})
