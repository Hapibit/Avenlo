/**
 * Per-step ephemeral reasoning-effort channel invariants:
 * - Dual-branch `assertAdapterDefaults` persistence and restart replay
 * - Zero `request/header` rewrite storm across alternating ephemeral steps
 * - DeepSeek-like adapter effort clamping (`xhigh` -> `max`) without `UNSUPPORTED_REASONING_EFFORT`
 * - Zero `INVALID_PREPARED_CALL` errors when live calls use `preparedCall.config`
 * - Hard rejections for route mutation, `off <-> on` thinking flips, and explicit effort locks
 */

import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, {
  createUserMessage,
  type GenerateOptions,
  type LlmModelReasoningInfo,
  type ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import { checkSessionLog, SessionLogOffset, type SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry, { type Agent, type AgentRequestConfig } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { MockAdapter, textResponse } from './mock-adapter.ts'

const effort = (id: string): ReasoningEffortId => brandString<ReasoningEffortId>(id)

const DEEPSEEK_LIKE_REASONING: LlmModelReasoningInfo = {
  efforts: [
    { id: effort('off'), name: 'Off' },
    { id: effort('low'), name: 'Low' },
    { id: effort('high'), name: 'High' },
    { id: effort('max'), name: 'Max' },
  ],
  defaultEffort: effort('high'),
}

async function createHarness(adapter?: MockAdapter) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: 'stable base' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, {})
  if (adapter !== undefined) ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function send(agent: Agent, text: string): void {
  agent.followup(createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }))
}

async function runTurn(agent: Agent, text: string): Promise<void> {
  send(agent, text)
  await agent.whenIdle()
}

describe('ephemeral reasoning effort channel', () => {
  describe('assertAdapterDefaults dual-branch roundtrip and restart replay', () => {
    it.each([
      { label: 'with adapter defaultMaxTokens', defaultMaxTokens: 256_000 },
      { label: 'without adapter defaultMaxTokens', defaultMaxTokens: undefined },
    ])('preserves baseline selection and passes assertAdapterDefaults for both (baseline=undefined, ephemeral="low") and (baseline=undefined, ephemeral=undefined) ($label)', async ({ defaultMaxTokens }) => {
      // Branch A: (baseline=undefined, ephemeral='low')
      const adapterA = new MockAdapter([textResponse('ephemeral-turn')], DEEPSEEK_LIKE_REASONING, defaultMaxTokens)
      const ctxA = await createHarness(adapterA)
      const sessionIdA = brandString<SessionId>('dual-branch-ephemeral')
      const agentA = await ctxA.agentLoop.create(sessionIdA, { provider: 'mock', model: 'mock' })
      agentA.model.select({ provider: 'mock', model: 'mock' })

      const finishedConfigsA: Array<ReasoningEffortId | undefined> = []
      ctxA.on('agent/request', async (_payload, next): Promise<AgentRequestConfig> => ({
        ...await next(),
        ephemeralReasoningEffort: effort('low'),
        ephemeralReasoningReason: 'light-step',
      }))
      ctxA.on('agent/request-finish', async ({ config }, next) => {
        finishedConfigsA.push(config.reasoningEffort)
        return next()
      })

      await runTurn(agentA, 'quick check')

      expect(adapterA.requests).toHaveLength(1)
      expect(adapterA.requests[0]?.reasoningEffort).toBe(effort('low'))
      expect(finishedConfigsA).toEqual([effort('low')])

      const eventsA = agentA.session.snapshotEvents()
      const headersA = eventsA.filter(event => event.type === 'request/header')
      expect(headersA).toHaveLength(1)
      expect(headersA[0]?.data.header.config.reasoningEffort).toBeUndefined()
      expect(headersA[0]?.data.header.adapterDefaults?.reasoningEffort).toBeUndefined()
      if (defaultMaxTokens !== undefined) {
        expect(headersA[0]?.data.header.adapterDefaults).toEqual({ maxTokens: true })
      } else {
        expect(headersA[0]?.data.header.adapterDefaults).toBeUndefined()
      }

      const overridesA = eventsA.filter(event => event.type === 'request/effort-override')
      expect(overridesA).toHaveLength(1)
      expect(overridesA[0]?.data).toEqual({
        turn: 1,
        step: 1,
        effort: effort('low'),
        reason: 'light-step',
      })
      expect(agentA.model.current()).toEqual({ provider: 'mock', model: 'mock' })
      expect(ctxA.sessionProjections.getProjections(agentA.session).values.modelSelection).toEqual({
        lastUsed: { provider: 'mock', model: 'mock' },
        next: { provider: 'mock', model: 'mock' },
      })

      // Direct checkSessionLog + assertAdapterDefaults + restart replay
      const checkedA = checkSessionLog(
        sessionIdA,
        structuredClone(agentA.session.header),
        structuredClone(eventsA),
        SessionLogOffset(0),
        'snapshot',
      )
      expect(checkedA.events).toHaveLength(eventsA.length)

      const resumedAdapterA = new MockAdapter([textResponse('after-restart')], DEEPSEEK_LIKE_REASONING, defaultMaxTokens)
      const resumedCtxA = await createHarness(resumedAdapterA)
      const resumedDataA = await resumedCtxA.sessionData.create(
        brandString<SessionId>('dual-branch-ephemeral-resumed'),
        undefined,
        { seed: structuredClone(eventsA) },
      )
      const resumedHandleA = await resumedCtxA.agents.createFromData(resumedDataA, {
        agentOptions: { provider: 'mock', model: 'mock' },
      })
      expect(resumedHandleA.agent.model.current()).toEqual({ provider: 'mock', model: 'mock' })
      expect(resumedCtxA.sessionProjections.getProjections(resumedHandleA.agent.session).values.modelSelection).toEqual({
        lastUsed: { provider: 'mock', model: 'mock' },
        next: { provider: 'mock', model: 'mock' },
      })

      // A resumed turn without an ephemeral override must resolve the adapter default ('high'), not stale 'low'.
      await runTurn(resumedHandleA.agent, 'follow up after restart')
      expect(resumedAdapterA.requests[0]?.reasoningEffort).toBe(effort('high'))
      expect(resumedHandleA.agent.model.current()).toEqual({ provider: 'mock', model: 'mock' })

      // Branch B: (baseline=undefined, ephemeral=undefined)
      const adapterB = new MockAdapter([textResponse('baseline-turn')], DEEPSEEK_LIKE_REASONING, defaultMaxTokens)
      const ctxB = await createHarness(adapterB)
      const sessionIdB = brandString<SessionId>('dual-branch-baseline')
      const agentB = await ctxB.agentLoop.create(sessionIdB, { provider: 'mock', model: 'mock' })
      agentB.model.select({ provider: 'mock', model: 'mock' })

      await runTurn(agentB, 'normal check')

      expect(adapterB.requests).toHaveLength(1)
      expect(adapterB.requests[0]?.reasoningEffort).toBe(effort('high'))

      const eventsB = agentB.session.snapshotEvents()
      const headersB = eventsB.filter(event => event.type === 'request/header')
      expect(headersB).toHaveLength(1)
      expect(headersB[0]?.data.header.config.reasoningEffort).toBe(effort('high'))
      if (defaultMaxTokens !== undefined) {
        expect(headersB[0]?.data.header.adapterDefaults).toEqual({ reasoningEffort: true, maxTokens: true })
      } else {
        expect(headersB[0]?.data.header.adapterDefaults).toEqual({ reasoningEffort: true })
      }
      expect(eventsB.filter(event => event.type === 'request/effort-override')).toHaveLength(0)
      expect(agentB.model.current()).toEqual({ provider: 'mock', model: 'mock' })
      expect(ctxB.sessionProjections.getProjections(agentB.session).values.modelSelection).toEqual({
        lastUsed: { provider: 'mock', model: 'mock' },
        next: { provider: 'mock', model: 'mock' },
      })

      const checkedB = checkSessionLog(
        sessionIdB,
        structuredClone(agentB.session.header),
        structuredClone(eventsB),
        SessionLogOffset(0),
        'snapshot',
      )
      expect(checkedB.events).toHaveLength(eventsB.length)

      const resumedAdapterB = new MockAdapter([textResponse('baseline-resumed')], DEEPSEEK_LIKE_REASONING, defaultMaxTokens)
      const resumedCtxB = await createHarness(resumedAdapterB)
      const resumedDataB = await resumedCtxB.sessionData.create(
        brandString<SessionId>('dual-branch-baseline-resumed'),
        undefined,
        { seed: structuredClone(eventsB) },
      )
      const resumedHandleB = await resumedCtxB.agents.createFromData(resumedDataB, {
        agentOptions: { provider: 'mock', model: 'mock' },
      })
      expect(resumedHandleB.agent.model.current()).toEqual({ provider: 'mock', model: 'mock' })
      expect(resumedCtxB.sessionProjections.getProjections(resumedHandleB.agent.session).values.modelSelection).toEqual({
        lastUsed: { provider: 'mock', model: 'mock' },
        next: { provider: 'mock', model: 'mock' },
      })
    })

    it('keeps a pending explicit model selection isolated from an in-flight ephemeral override', async () => {
      const adapter = new MockAdapter(
        [textResponse('turn-1'), textResponse('turn-2')],
        DEEPSEEK_LIKE_REASONING,
      )
      const ctx = await createHarness(adapter)
      const agent = await ctx.agentLoop.create(brandString<SessionId>('pending-lock-isolation'), {
        provider: 'mock',
        model: 'mock',
      })
      const pendingLock = { provider: 'mock', model: 'mock', reasoningEffort: effort('max') }

      ctx.on('agent/request', async ({ turn }, next): Promise<AgentRequestConfig> => {
        const config = await next()
        if (turn === 1) {
          // Simulate a user locking explicit 'max' after step 1 preparation began.
          agent.model.select(pendingLock)
          return {
            ...config,
            ephemeralReasoningEffort: effort('low'),
            ephemeralReasoningReason: 'turn-1-light',
          }
        }
        return {
          ...config,
          ephemeralReasoningEffort: effort('low'),
          ephemeralReasoningReason: 'turn-2-blocked-by-explicit-lock',
        }
      })

      await runTurn(agent, 'first')
      expect(adapter.requests[0]?.reasoningEffort).toBe(effort('low'))
      // Pending lock must remain active after turn 1's ephemeral header commit.
      expect(agent.model.current()).toEqual(pendingLock)
      expect(ctx.sessionProjections.getProjections(agent.session).values.modelSelection).toEqual({
        lastUsed: { provider: 'mock', model: 'mock' },
        next: pendingLock,
      })

      await runTurn(agent, 'second')
      expect(adapter.requests[1]?.reasoningEffort).toBe(effort('max'))
      expect(agent.model.current()).toEqual(pendingLock)
    })
  })

  describe('10-turn per-step effort switching, clamping, and invariant rejections', () => {
    it('alternates ephemeral effort across 10 turns with request/header <= 1, zero INVALID_PREPARED_CALL, and clamps xhigh -> max on DeepSeek-like adapters', async () => {
      const plan: ReadonlyArray<{ readonly target: ReasoningEffortId; readonly expected: ReasoningEffortId; readonly reason: string }> = [
        { target: effort('low'), expected: effort('low'), reason: 't1-light' },
        { target: effort('high'), expected: effort('high'), reason: 't2-medium' },
        { target: effort('xhigh'), expected: effort('max'), reason: 't3-heavy-clamp' },
        { target: effort('low'), expected: effort('low'), reason: 't4-light' },
        { target: effort('max'), expected: effort('max'), reason: 't5-max' },
        { target: effort('minimal'), expected: effort('low'), reason: 't6-minimal-clamp' },
        { target: effort('medium'), expected: effort('high'), reason: 't7-medium-clamp' },
        { target: effort('xhigh'), expected: effort('max'), reason: 't8-xhigh-clamp' },
        { target: effort('low'), expected: effort('low'), reason: 't9-light' },
        { target: effort('ultra'), expected: effort('max'), reason: 't10-above-max-clamp' },
      ]

      const adapter = new MockAdapter(
        plan.map((_, index) => textResponse(`reply-${index + 1}`)),
        DEEPSEEK_LIKE_REASONING,
      )
      const ctx = await createHarness(adapter)
      const agent = await ctx.agentLoop.create(brandString<SessionId>('ten-turn-switch'), {
        provider: 'mock',
        model: 'mock',
      })

      const observedErrors: unknown[] = []
      ctx.on('agent/error', ({ error }) => {
        observedErrors.push(error)
      })
      ctx.on('agent/request', async ({ turn }, next): Promise<AgentRequestConfig> => {
        const entry = plan[turn - 1]
        const config = await next()
        if (entry === undefined) return config
        return {
          ...config,
          ephemeralReasoningEffort: entry.target,
          ephemeralReasoningReason: entry.reason,
        }
      })

      for (let i = 0; i < plan.length; i += 1) {
        await runTurn(agent, `turn ${i + 1}`)
      }

      expect(observedErrors).toEqual([])
      expect(adapter.requests).toHaveLength(10)
      expect(adapter.requests.map(request => request.reasoningEffort)).toEqual(plan.map(entry => entry.expected))

      const events = agent.session.snapshotEvents()
      const turnEnds = events.filter(event => event.type === 'turn/end')
      expect(turnEnds).toHaveLength(10)
      expect(turnEnds.every(event => event.data.reason.kind === 'completed')).toBe(true)

      const headers = events.filter(event => event.type === 'request/header')
      expect(headers.length).toBeLessThanOrEqual(1)
      expect(headers).toHaveLength(1)

      const overrides = events.filter(event => event.type === 'request/effort-override')
      expect(overrides).toHaveLength(10)
      expect(overrides.map(event => event.data)).toEqual(
        plan.map((entry, index) => ({
          turn: index + 1,
          step: 1,
          effort: entry.expected,
          reason: entry.reason,
        })),
      )

      expect(agent.model.current()).toEqual({ provider: 'mock', model: 'mock' })
      // Replay check over the full 10-turn log
      expect(() => checkSessionLog(
        agent.session.id,
        structuredClone(agent.session.header),
        structuredClone(events),
        SessionLogOffset(0),
        'snapshot',
      )).not.toThrow()
    })

    it('keeps request/header <= 1 across 10 turns alternating baseline default and ephemeral overrides', async () => {
      const plan: ReadonlyArray<{ readonly target?: ReasoningEffortId; readonly expected: ReasoningEffortId }> = [
        { expected: effort('high') },
        { target: effort('low'), expected: effort('low') },
        { expected: effort('high') },
        { target: effort('xhigh'), expected: effort('max') },
        { expected: effort('high') },
        { target: effort('low'), expected: effort('low') },
        { target: effort('max'), expected: effort('max') },
        { expected: effort('high') },
        { target: effort('low'), expected: effort('low') },
        { expected: effort('high') },
      ]

      const adapter = new MockAdapter(
        plan.map((_, index) => textResponse(`alt-${index + 1}`)),
        DEEPSEEK_LIKE_REASONING,
      )
      const ctx = await createHarness(adapter)
      const agent = await ctx.agentLoop.create(brandString<SessionId>('ten-turn-mixed'), {
        provider: 'mock',
        model: 'mock',
      })

      ctx.on('agent/request', async ({ turn }, next): Promise<AgentRequestConfig> => {
        const entry = plan[turn - 1]
        const config = await next()
        if (entry?.target === undefined) return config
        return {
          ...config,
          ephemeralReasoningEffort: entry.target,
          ephemeralReasoningReason: `turn-${turn}`,
        }
      })

      for (let i = 0; i < plan.length; i += 1) {
        await runTurn(agent, `mixed ${i + 1}`)
      }

      expect(adapter.requests.map(request => request.reasoningEffort)).toEqual(plan.map(entry => entry.expected))
      const events = agent.session.snapshotEvents()
      expect(events.filter(event => event.type === 'request/header')).toHaveLength(1)
      expect(events.filter(event => event.type === 'request/effort-override')).toHaveLength(5)
      expect(agent.model.current()).toEqual({ provider: 'mock', model: 'mock' })
    })

    it.each(['provider', 'model'] as const)('rejects route mutation (%s) even when ephemeralReasoningEffort is supplied', async (field) => {
      const adapter = new MockAdapter([textResponse('never')], DEEPSEEK_LIKE_REASONING)
      const ctx = await createHarness(adapter)
      const agent = await ctx.agentLoop.create(brandString<SessionId>(`route-lock-${field}`), {
        provider: 'mock',
        model: 'mock',
      })

      ctx.on('agent/request', async (_payload, next): Promise<AgentRequestConfig> => ({
        ...await next(),
        [field]: 'hijacked',
        ephemeralReasoningEffort: effort('low'),
      }))

      await runTurn(agent, 'attempt hijack')
      expect(adapter.requests).toHaveLength(0)
      const events = agent.session.snapshotEvents()
      expect(events.filter(event => event.type === 'request/effort-override')).toHaveLength(0)
      expect(events.at(-1)).toMatchObject({
        type: 'turn/end',
        data: { reason: { kind: 'error' } },
      })
    })

    it('forbids off <-> on thinking flips in both directions and on non-reasoning adapters', async () => {
      // 1) Baseline thinking is 'off' -> ephemeral 'low' must NOT flip thinking ON
      const offBaselineAdapter = new MockAdapter([textResponse('stays-off')], {
        efforts: DEEPSEEK_LIKE_REASONING.efforts,
        defaultEffort: effort('off'),
      })
      const ctxOff = await createHarness(offBaselineAdapter)
      const agentOff = await ctxOff.agentLoop.create(brandString<SessionId>('off-to-on'), {
        provider: 'mock',
        model: 'mock',
      })
      ctxOff.on('agent/request', async (_payload, next): Promise<AgentRequestConfig> => ({
        ...await next(),
        ephemeralReasoningEffort: effort('low'),
        preserveExplicitEffort: false,
      }))
      await runTurn(agentOff, 'keep thinking off')
      expect(offBaselineAdapter.requests[0]?.reasoningEffort).toBe(effort('off'))
      expect(agentOff.session.snapshotEvents().filter(event => event.type === 'request/effort-override')).toHaveLength(0)

      // 2) Adapter has no reasoning support -> ephemeral 'low' must be ignored
      const plainAdapter = new MockAdapter([textResponse('no-reasoning')])
      const ctxPlain = await createHarness(plainAdapter)
      const agentPlain = await ctxPlain.agentLoop.create(brandString<SessionId>('no-reasoning'), {
        provider: 'mock',
        model: 'mock',
      })
      ctxPlain.on('agent/request', async (_payload, next): Promise<AgentRequestConfig> => ({
        ...await next(),
        ephemeralReasoningEffort: effort('low'),
      }))
      await runTurn(agentPlain, 'plain model')
      expect(plainAdapter.requests[0]?.reasoningEffort).toBeUndefined()
      expect(agentPlain.session.snapshotEvents().filter(event => event.type === 'request/effort-override')).toHaveLength(0)

      // 3) Baseline thinking is ON ('high') -> ephemeral 'off' or 'none' must NOT flip thinking OFF
      const onBaselineAdapter = new MockAdapter(
        [textResponse('stays-on-1'), textResponse('stays-on-2')],
        DEEPSEEK_LIKE_REASONING,
      )
      const ctxOn = await createHarness(onBaselineAdapter)
      const agentOn = await ctxOn.agentLoop.create(brandString<SessionId>('on-to-off'), {
        provider: 'mock',
        model: 'mock',
      })
      ctxOn.on('agent/request', async ({ turn }, next): Promise<AgentRequestConfig> => ({
        ...await next(),
        ephemeralReasoningEffort: turn === 1 ? effort('off') : effort('none'),
      }))
      await runTurn(agentOn, 'keep thinking on (off)')
      await runTurn(agentOn, 'keep thinking on (none)')
      expect(onBaselineAdapter.requests.map(request => request.reasoningEffort)).toEqual([
        effort('high'),
        effort('high'),
      ])
      expect(agentOn.session.snapshotEvents().filter(event => event.type === 'request/effort-override')).toHaveLength(0)
    })

    it('respects explicit user effort lock by default and only overrides non-off locks when preserveExplicitEffort is false', async () => {
      const adapter = new MockAdapter(
        [textResponse('locked'), textResponse('explicit-override'), textResponse('off-still-locked')],
        DEEPSEEK_LIKE_REASONING,
      )
      const ctx = await createHarness(adapter)
      const agent = await ctx.agentLoop.create(brandString<SessionId>('explicit-lock'), {
        provider: 'mock',
        model: 'mock',
      })
      agent.model.select({ provider: 'mock', model: 'mock', reasoningEffort: effort('high') })

      let preserveExplicitEffort: boolean | undefined = undefined
      ctx.on('agent/request', async (_payload, next): Promise<AgentRequestConfig> => ({
        ...await next(),
        ephemeralReasoningEffort: effort('low'),
        ephemeralReasoningReason: 'adaptive-low',
        ...preserveExplicitEffort === undefined ? {} : { preserveExplicitEffort },
      }))

      // Default preserveExplicitEffort === true -> explicit 'high' lock is preserved
      await runTurn(agent, 'turn 1 locked')
      expect(adapter.requests[0]?.reasoningEffort).toBe(effort('high'))
      expect(agent.session.snapshotEvents().filter(event => event.type === 'request/effort-override')).toHaveLength(0)
      expect(agent.model.current()).toEqual({ provider: 'mock', model: 'mock', reasoningEffort: effort('high') })

      // Explicit preserveExplicitEffort === false -> applies 'low' without mutating durable header or selection
      preserveExplicitEffort = false
      await runTurn(agent, 'turn 2 opt-in override')
      expect(adapter.requests[1]?.reasoningEffort).toBe(effort('low'))
      expect(agent.session.snapshotEvents().filter(event => event.type === 'request/header')).toHaveLength(1)
      expect(agent.session.snapshotEvents().filter(event => event.type === 'request/effort-override')).toHaveLength(1)
      expect(agent.model.current()).toEqual({ provider: 'mock', model: 'mock', reasoningEffort: effort('high') })

      // Explicit 'off' lock STILL cannot be flipped ON even with preserveExplicitEffort === false
      agent.model.select({ provider: 'mock', model: 'mock', reasoningEffort: effort('off') })
      await runTurn(agent, 'turn 3 off cannot flip on')
      expect(adapter.requests[2]?.reasoningEffort).toBe(effort('off'))
      expect(agent.session.snapshotEvents().filter(event => event.type === 'request/effort-override')).toHaveLength(1)
    })

    it('strips ephemeral fields cleanly on NO_ADAPTER listener-owned routes', async () => {
      const ctx = await createHarness()
      let observed: GenerateOptions | undefined
      ctx.on('llm/stream', (options) => {
        observed = options
        return (async function* () {
          yield* textResponse('virtual-ok')
        })()
      })
      ctx.on('agent/request', async (_payload, next): Promise<AgentRequestConfig> => ({
        ...await next(),
        ephemeralReasoningEffort: effort('low'),
        ephemeralReasoningReason: 'ignored-no-adapter',
      }))

      const agent = await ctx.agentLoop.create(brandString<SessionId>('no-adapter-ephemeral'), {
        provider: 'virtual',
        model: 'virtual-model',
      })
      await runTurn(agent, 'virtual route')

      expect(observed).toMatchObject({ provider: 'virtual', model: 'virtual-model' })
      expect(observed?.reasoningEffort).toBeUndefined()
      expect(Object.hasOwn(observed ?? {}, 'ephemeralReasoningEffort')).toBe(false)
      expect(Object.hasOwn(observed ?? {}, 'ephemeralReasoningReason')).toBe(false)
      expect(agent.session.snapshotEvents().filter(event => event.type === 'request/effort-override')).toHaveLength(0)
    })
  })
})
