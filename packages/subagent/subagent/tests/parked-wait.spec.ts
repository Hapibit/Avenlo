import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'
/** Host completion races around idle local children with preserved input. */
import { setImmediate } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SubagentRuntime, { NO_START_CAPABILITIES, type SubagentActivation, type SubagentResult } from '../src/index.ts'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { managerState, subagentManager } from './manager-internals.ts'

function message(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

async function setup() {
  const ctx = new Context()
  const releases: Array<() => void> = []
  const starts: Promise<SubagentActivation>[] = []
  const pending: Promise<unknown>[] = []
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime)
  ctx.llm.registerAdapter(['mock'], new MockAdapter(Array.from({ length: 12 }, () => textResponse('answer'))))
  ctx.subagents.registerProvider({
    name: 'local',
    capabilities: NO_START_CAPABILITIES,
    inheritsParentContext: false,
    prepareContinuable: () => Promise.resolve({}),
  })
  const { agent: parent } = await ctx.agents.create({
    sessionId: SessionId('parked-wait-root'),
    agentOptions: { provider: 'mock', model: 'mock' },
  })

  function gate() {
    const deferred = Promise.withResolvers<undefined>()
    releases.push(() => { deferred.resolve(undefined) })
    return deferred
  }

  function track<T>(promise: Promise<T>): Promise<T> {
    pending.push(promise)
    return promise
  }

  function start(owner = parent, provider = 'local') {
    const started = ctx.subagents.startActivation({
      provider,
      label: 'child task',
      delivery: 'caller',
      signal: new AbortController().signal,
      request: { parent: owner, prompt: [{ type: 'text', text: 'child task' }] },
    })
    starts.push(started)
    return started
  }

  async function park() {
    const entered = Promise.withResolvers<Agent>()
    const release = gate()
    const off = ctx.on('agent/pre-step', async ({ agent }, next) => {
      entered.resolve(agent)
      await release.promise
      return next()
    })
    try {
      const activation = await start()
      const child = await entered.promise
      child.steer(message('parked correction'))
      ctx.subagents.interrupt(child.id, { kind: 'ancestor', agent: parent })
      release.resolve(undefined)
      await child.whenIdle()
      expect(child.inbox.nextStep).toHaveLength(1)
      return { activation, child }
    } finally {
      release.resolve(undefined)
      off()
    }
  }

  async function dispose() {
    for (const release of releases) release()
    const settled = await Promise.allSettled(starts)
    await Promise.all(settled.flatMap(result => result.status === 'fulfilled' ? [result.value.dispose()] : []))
    await Promise.allSettled(pending)
    await ctx.fiber.dispose()
  }

  return { ctx, parent, gate, track, start, park, dispose }
}

describe('completion around parked child inboxes', () => {
  it('rechecks a revived sibling after another parked child finishes maintenance', async () => {
    const harness = await setup()
    const { ctx, parent, gate, track } = harness
    try {
      const { child: first } = await harness.park()
      const { child: second } = await harness.park()
      const finishMaintenance = gate()
      const maintenance = track(second.runMaintenance(async () => { await finishMaintenance.promise }))
      let settled = false
      const waiting = track(ctx.subagents.waitForChildren(parent).then((value) => { settled = true; return value }))
      // Drain the already queued idle observations while maintenance stays gated.
      await setImmediate()

      const entered = gate()
      const releaseTurn = gate()
      ctx.on('agent/pre-step', async ({ agent }, next) => {
        if (agent === first) {
          entered.resolve(undefined)
          await releaseTurn.promise
        }
        return next()
      })
      first.followup(message('wake sibling'))
      await entered.promise
      first.steer(message('unclaimed while running'))
      finishMaintenance.resolve(undefined)
      await maintenance
      await setImmediate()
      expect(first.status).toBe('running')
      expect(first.inbox.nextStep).toHaveLength(1)
      expect(settled).toBe(false)

      releaseTurn.resolve(undefined)
      await expect(waiting).resolves.toBe(true)
      expect(first.status).toBe('idle')
      expect(second.inbox.nextStep).toHaveLength(1)
    } finally {
      await harness.dispose()
    }
  })

  it.each(['publish', 'rollback'] as const)('waits for a parked owner\'s unpublished grandchild to %s', async (outcome) => {
    const harness = await setup()
    const { ctx, parent, gate, track } = harness
    try {
      const { child: owner } = await harness.park()
      const preparing = gate()
      const releasePrepare = gate()
      ctx.subagents.registerProvider({
        name: 'preparing',
        capabilities: NO_START_CAPABILITIES,
        inheritsParentContext: false,
        prepareContinuable: async () => {
          preparing.resolve(undefined)
          await releasePrepare.promise
          if (outcome === 'rollback') throw new Error('preparation rejected')
          return {}
        },
      })
      const entered = gate()
      const releaseTurn = gate()
      ctx.on('agent/pre-step', async ({ agent }, next) => {
        if (agent !== owner) {
          entered.resolve(undefined)
          await releaseTurn.promise
        }
        return next()
      })
      const started = harness.start(owner, 'preparing')
      const rejected = outcome === 'rollback' ? expect(started).rejects.toThrow('preparation rejected') : undefined
      await preparing.promise
      let settled = false
      const waiting = track(ctx.subagents.waitForChildren(parent).then((value) => { settled = true; return value }))
      await setImmediate()
      expect(settled).toBe(false)
      expect(managerState(ctx).resident.size).toBe(1)
      releasePrepare.resolve(undefined)
      if (outcome === 'publish') {
        const grandchild = await started
        await entered.promise
        await setImmediate()
        expect(settled).toBe(false)
        releaseTurn.resolve(undefined)
        await expect(grandchild.result).resolves.toMatchObject({ stopReason: 'completed' })
      } else {
        await rejected
      }
      await expect(waiting).resolves.toBe(true)
      expect(owner.inbox.nextStep).toHaveLength(1)
      expect(ctx.agents.get(owner.id)).toBe(owner)
    } finally {
      await harness.dispose()
    }
  })

  it('releases a final-result wait when direct injection parks the idle child during flush', async () => {
    const harness = await setup()
    const { ctx, parent, gate, track } = harness
    try {
      const flushing = gate()
      const releaseFlush = gate()
      ctx.on('session/flush', async (session) => {
        if (session.header.parentSession !== parent.id) return
        flushing.resolve(undefined)
        await releaseFlush.promise
      })
      const started = await harness.start()
      await flushing.promise
      const child = ctx.agents.get(started.childId)!
      const activation = managerState(ctx).resident.get(started.childId)!
      const joinedResult = gate()
      const originalCatch = activation.result.promise.catch.bind(activation.result.promise)
      const catchSpy = vi.spyOn(activation.result.promise, 'catch').mockImplementation((handler) => {
        joinedResult.resolve(undefined)
        return originalCatch(handler)
      })
      let resultSettled = false
      void started.result.then(() => { resultSettled = true })
      const waiting = track(ctx.subagents.waitForChildren(parent))
      await joinedResult.promise
      child.inject(message('context for a future turn'))
      await expect(waiting).resolves.toBe(true)
      expect(resultSettled).toBe(false)
      expect(child.inbox.nextStep).toHaveLength(1)
      expect(ctx.agents.get(child.id)).toBe(child)
      catchSpy.mockRestore()
      releaseFlush.resolve(undefined)
    } finally {
      await harness.dispose()
    }
  })

  it.each(['published', 'materializing'] as const)('discovers a %s child created during an earlier idle observation', async (phase) => {
    const harness = await setup()
    const { ctx, parent, gate, track } = harness
    try {
      const { child: parked } = await harness.park()
      const finishMaintenance = gate()
      const maintenance = track(parked.runMaintenance(async () => { await finishMaintenance.promise }))
      let settled = false
      const waiting = track(ctx.subagents.waitForChildren(parent).then((value) => { settled = true; return value }))
      await setImmediate()

      const creating = gate()
      const releaseCreate = gate()
      const agents = managerState(ctx).ownerCtx.agents
      const create = agents.create.bind(agents)
      const createSpy = vi.spyOn(agents, 'create').mockImplementation(async (options) => {
        creating.resolve(undefined)
        if (phase === 'materializing') await releaseCreate.promise
        return create(options)
      })
      const entered = gate()
      const releaseTurn = gate()
      ctx.on('agent/pre-step', async ({ agent }, next) => {
        if (agent !== parked) {
          entered.resolve(undefined)
          await releaseTurn.promise
        }
        return next()
      })
      const started = harness.start()
      await creating.promise
      if (phase === 'published') await entered.promise
      finishMaintenance.resolve(undefined)
      await maintenance
      await setImmediate()
      expect(settled).toBe(false)

      releaseCreate.resolve(undefined)
      const child = await started
      await entered.promise
      expect(settled).toBe(false)
      releaseTurn.resolve(undefined)
      await expect(waiting).resolves.toBe(true)
      await expect(child.result).resolves.toMatchObject({ stopReason: 'completed' })
      expect(parked.inbox.nextStep).toHaveLength(1)
      createSpy.mockRestore()
    } finally {
      await harness.dispose()
    }
  })

  it('tracks activeDescendantCount across background running, parked idle, and settlement', async () => {
    const harness = await setup()
    const { ctx, parent, gate } = harness
    try {
      expect(ctx.subagents.activeDescendantCount(parent)).toBe(0)

      // 1. Parked idle child does NOT count as actively progressing background work.
      const { activation: parkedActivation, child: parkedChild } = await harness.park()
      expect(parkedChild.status).toBe('idle')
      expect(ctx.subagents.activeDescendantCount(parent)).toBe(0)

      // 2. Active background child while parent turn itself is idle reports count = 1.
      const entered = Promise.withResolvers<Agent>()
      const releaseTurn = gate()
      const off = ctx.on('agent/pre-step', async ({ agent }, next) => {
        if (agent !== parkedChild) {
          entered.resolve(agent)
          await releaseTurn.promise
        }
        return next()
      })
      const activeRun = harness.start()
      const runningChild = await entered.promise
      expect(parent.status).toBe('idle')
      expect(runningChild.status).toBe('running')
      expect(ctx.subagents.activeDescendantCount(parent)).toBe(1)

      releaseTurn.resolve(undefined)
      off()
      const settled = await activeRun
      await expect(settled.result).resolves.toMatchObject({ stopReason: 'completed' })
      expect(ctx.subagents.activeDescendantCount(parent)).toBe(0)

      await parkedActivation.dispose()
      expect(ctx.subagents.activeDescendantCount(parent)).toBe(0)
    } finally {
      await harness.dispose()
    }
  })

  it('waits cleanly in initial stopDescendants when a background child is mid-handle-disposal', async () => {
    const harness = await setup()
    const { ctx, parent, gate } = harness
    try {
      const entered = Promise.withResolvers<Agent>()
      const releaseTurn = gate()
      const off = ctx.on('agent/pre-step', async ({ agent }, next) => {
        entered.resolve(agent)
        await releaseTurn.promise
        return next()
      })
      const started = await harness.start()
      const child = await entered.promise
      off()

      // Intercept handle.dispose so child unregisters from ctx.agents first, then pauses before finishDisposal removes resident.
      const localActivation = managerState(ctx).resident.get(child.id)
      if (localActivation?.kind !== 'local') throw new Error('expected local activation')
      const originalDispose = localActivation.handle.dispose.bind(localActivation.handle)
      const unregistered = Promise.withResolvers<undefined>()
      const releaseHandleDispose = gate()
      localActivation.handle.dispose = async () => {
        await originalDispose()
        unregistered.resolve(undefined)
        await releaseHandleDispose.promise
      }

      releaseTurn.resolve(undefined)
      await unregistered.promise
      expect(ctx.agents.get(child.id)).toBeUndefined()
      expect(managerState(ctx).resident.has(child.id)).toBe(true)

      const seenLive: Agent[] = []
      const stopPromise = ctx.subagents.stopDescendants(parent, (agent) => {
        if (ctx.agents.get(agent.id) !== agent) {
          throw new Error(`session "${agent.id}" changed while stopping`)
        }
        seenLive.push(agent)
      })

      releaseHandleDispose.resolve(undefined)
      await expect(stopPromise).resolves.toBeUndefined()
      await expect(started.result).resolves.toMatchObject({ stopReason: 'completed' })
      expect(seenLive).toEqual([])
    } finally {
      await harness.dispose()
    }
  })

  it.each(['working-directory', 'provider-prepare'] as const)(
    'counts and waits for a local child during %s preparation without double-counting once materialized',
    async (stage) => {
      const harness = await setup()
      const { ctx, parent, gate, track } = harness
      try {
        const enteredStage = gate()
        const releaseStage = gate()
        let restoreEnsure: (() => void) | undefined
        if (stage === 'working-directory') {
          const originalEnsure = ctx.workingDirectory.ensure.bind(ctx.workingDirectory)
          const ensureSpy = vi.spyOn(ctx.workingDirectory, 'ensure').mockImplementation(async (agent, signal) => {
            enteredStage.resolve(undefined)
            await releaseStage.promise
            return originalEnsure(agent, signal)
          })
          restoreEnsure = () => { ensureSpy.mockRestore() }
        } else {
          ctx.subagents.registerProvider({
            name: 'slow-local',
            capabilities: NO_START_CAPABILITIES,
            inheritsParentContext: false,
            prepareContinuable: async () => {
              enteredStage.resolve(undefined)
              await releaseStage.promise
              return {}
            },
          })
        }

        const enteredTurn = gate()
        const releaseTurn = gate()
        ctx.on('agent/pre-step', async (_payload, next) => {
          enteredTurn.resolve(undefined)
          await releaseTurn.promise
          return next()
        })

        let countAtStartEvent: number | undefined
        ctx.on('subagent/start', () => {
          countAtStartEvent = ctx.subagents.activeDescendantCount(parent)
        })

        const started = harness.start(parent, stage === 'provider-prepare' ? 'slow-local' : 'local')
        await enteredStage.promise
        expect(ctx.subagents.activeDescendantCount(parent)).toBe(1)

        let settled = false
        const waiting = track(ctx.subagents.waitForChildren(parent).then((value) => { settled = true; return value }))
        await setImmediate()
        expect(settled).toBe(false)

        releaseStage.resolve(undefined)
        const activation = await started
        await enteredTurn.promise
        expect(countAtStartEvent).toBe(1)
        expect(ctx.subagents.activeDescendantCount(parent)).toBe(1)
        expect(settled).toBe(false)

        releaseTurn.resolve(undefined)
        await expect(activation.result).resolves.toMatchObject({ stopReason: 'completed' })
        await expect(waiting).resolves.toBe(true)
        expect(ctx.subagents.activeDescendantCount(parent)).toBe(0)
        restoreEnsure?.()
      } finally {
        await harness.dispose()
      }
    },
  )

  it('tracks external preparation, avoids double-counting when run.id becomes resident, and deduplicates resident deliveries', async () => {
    const harness = await setup()
    const { ctx, parent, gate, track } = harness
    try {
      const enteredEnsure = gate()
      const releaseEnsure = gate()
      const originalEnsure = ctx.workingDirectory.ensure.bind(ctx.workingDirectory)
      const ensureSpy = vi.spyOn(ctx.workingDirectory, 'ensure').mockImplementation(async (agent, signal) => {
        if (agent === parent) {
          enteredEnsure.resolve(undefined)
          await releaseEnsure.promise
        }
        return originalEnsure(agent, signal)
      })
      const runResult = Promise.withResolvers<SubagentResult>()
      ctx.subagents.registerProvider({
        name: 'external-dedup',
        capabilities: NO_START_CAPABILITIES,
        inheritsParentContext: false,
        start: async () => ({
          id: SessionId('external-real-id'),
          result: runResult.promise,
          async dispose() {},
        }),
      })

      let countAtExternalStart: number | undefined
      ctx.on('subagent/start', () => {
        countAtExternalStart = ctx.subagents.activeDescendantCount(parent)
      })

      const started = harness.start(parent, 'external-dedup')
      await enteredEnsure.promise
      expect(ctx.subagents.activeDescendantCount(parent)).toBe(1)

      let settled = false
      const waiting = track(ctx.subagents.waitForChildren(parent).then((value) => { settled = true; return value }))
      await setImmediate()
      expect(settled).toBe(false)

      releaseEnsure.resolve(undefined)
      const activation = await started
      expect(activation.childId).toBe(SessionId('external-real-id'))
      expect(countAtExternalStart).toBe(1)
      expect(ctx.subagents.activeDescendantCount(parent)).toBe(1)
      expect(settled).toBe(false)

      runResult.resolve({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' })
      await expect(activation.result).resolves.toMatchObject({ stopReason: 'completed' })
      await expect(waiting).resolves.toBe(true)
      expect(ctx.subagents.activeDescendantCount(parent)).toBe(0)
      ensureSpy.mockRestore()

      // Resident delivery waiting on the child lock must not double-count the resident child.
      const enteredTurn = gate()
      const releaseTurn = gate()
      ctx.on('agent/pre-step', async (_payload, next) => {
        enteredTurn.resolve(undefined)
        await releaseTurn.promise
        return next()
      })
      const localActivation = await harness.start(parent, 'local')
      await enteredTurn.promise
      expect(ctx.subagents.activeDescendantCount(parent)).toBe(1)

      const lockHeld = gate()
      const releaseLock = gate()
      const lockTask = track(managerState(ctx).locks.run(localActivation.childId, async () => {
        lockHeld.resolve(undefined)
        await releaseLock.promise
      }))
      await lockHeld.promise

      const delivery = track(ctx.subagents.sendMessage(
        parent,
        localActivation.childId,
        [{ type: 'text', text: 'follow-up while resident' }],
        { signal: new AbortController().signal },
      ))
      await setImmediate()
      expect(ctx.subagents.activeDescendantCount(parent)).toBe(1)

      releaseLock.resolve(undefined)
      await lockTask
      await delivery
      releaseTurn.resolve(undefined)
      await expect(localActivation.result).resolves.toMatchObject({ stopReason: 'completed' })
      expect(ctx.subagents.activeDescendantCount(parent)).toBe(0)
    } finally {
      await harness.dispose()
    }
  })

  it.each(['cancel', 'fail'] as const)(
    'releases waitForChildren and resets activeDescendantCount when preparation ends via %s',
    async (outcome) => {
      const harness = await setup()
      const { ctx, parent, gate, track } = harness
      try {
        const enteredEnsure = gate()
        const releaseEnsure = gate()
        const ensureSpy = vi.spyOn(ctx.workingDirectory, 'ensure').mockImplementation(async (_agent, signal) => {
          enteredEnsure.resolve(undefined)
          if (outcome === 'cancel') {
            await new Promise<void>((_resolve, reject) => {
              signal?.addEventListener('abort', () => {
                reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
              }, { once: true })
            })
          }
          await releaseEnsure.promise
          throw new Error('working directory failed')
        })

        const controller = new AbortController()
        const starting = ctx.subagents.startActivation({
          provider: 'local',
          label: 'failing prep',
          delivery: 'caller',
          signal: controller.signal,
          request: { parent, prompt: [{ type: 'text', text: 'prep task' }] },
        })
        const rejected = outcome === 'cancel'
          ? expect(starting).rejects.toThrow('cancelled during preparation')
          : expect(starting).rejects.toThrow('working directory failed')
        await enteredEnsure.promise
        expect(ctx.subagents.activeDescendantCount(parent)).toBe(1)

        let settled = false
        const waiting = track(ctx.subagents.waitForChildren(parent).then((value) => { settled = true; return value }))
        await setImmediate()
        expect(settled).toBe(false)

        if (outcome === 'cancel') controller.abort(new Error('cancelled during preparation'))
        else releaseEnsure.resolve(undefined)

        await rejected
        await expect(waiting).resolves.toBe(true)
        expect(ctx.subagents.activeDescendantCount(parent)).toBe(0)
        ensureSpy.mockRestore()
      } finally {
        await harness.dispose()
      }
    },
  )

  it.each(['drain', 'drainDescendants'] as const)(
    '%s aborts and awaits in-flight preparation operations before resolving',
    async (mode) => {
      const harness = await setup()
      const { ctx, parent, gate, track } = harness
      try {
        const enteredEnsure = gate()
        const abortedEnsure = gate()
        const finishEnsure = gate()
        const ensureSpy = vi.spyOn(ctx.workingDirectory, 'ensure').mockImplementation(async (_agent, signal) => {
          enteredEnsure.resolve(undefined)
          signal?.addEventListener('abort', () => { abortedEnsure.resolve(undefined) }, { once: true })
          await finishEnsure.promise
          signal?.throwIfAborted()
          return process.cwd()
        })

        const starting = ctx.subagents.startActivation({
          provider: 'local',
          label: 'drained prep',
          delivery: 'caller',
          signal: new AbortController().signal,
          request: { parent, prompt: [{ type: 'text', text: 'prep task' }] },
        })
        const rejected = expect(starting).rejects.toThrow()
        await enteredEnsure.promise

        let drained = false
        const draining = track((mode === 'drain'
          ? subagentManager(ctx).drain()
          : ctx.subagents.drainDescendants([parent])).then(() => { drained = true }))

        await abortedEnsure.promise
        await setImmediate()
        expect(drained).toBe(false)

        finishEnsure.resolve(undefined)
        await draining
        await rejected
        expect(ctx.subagents.activeDescendantCount(parent)).toBe(0)
        ensureSpy.mockRestore()
      } finally {
        await harness.dispose()
      }
    },
  )

  it('aborts and awaits a child\'s in-flight grandchild preparation when disposing that child activation', async () => {
    const harness = await setup()
    const { ctx, parent, gate, track } = harness
    try {
      const { activation: childActivation, child } = await harness.park()
      const enteredEnsure = gate()
      const abortedEnsure = gate()
      const finishEnsure = gate()
      const originalEnsure = ctx.workingDirectory.ensure.bind(ctx.workingDirectory)
      const ensureSpy = vi.spyOn(ctx.workingDirectory, 'ensure').mockImplementation(async (agent, signal) => {
        if (agent === child) {
          enteredEnsure.resolve(undefined)
          signal?.addEventListener('abort', () => { abortedEnsure.resolve(undefined) }, { once: true })
          await finishEnsure.promise
          signal?.throwIfAborted()
        }
        return originalEnsure(agent, signal)
      })

      const grandchildStart = ctx.subagents.startActivation({
        provider: 'local',
        label: 'grandchild prep',
        delivery: 'caller',
        signal: new AbortController().signal,
        request: { parent: child, prompt: [{ type: 'text', text: 'grandchild work' }] },
      })
      const rejected = expect(grandchildStart).rejects.toThrow()
      await enteredEnsure.promise

      let disposed = false
      const disposing = track(childActivation.dispose().then(() => { disposed = true }))
      await abortedEnsure.promise
      await setImmediate()
      expect(disposed).toBe(false)

      finishEnsure.resolve(undefined)
      await disposing
      await rejected
      expect(ctx.subagents.activeDescendantCount(parent)).toBe(0)
      ensureSpy.mockRestore()
    } finally {
      await harness.dispose()
    }
  })
})
