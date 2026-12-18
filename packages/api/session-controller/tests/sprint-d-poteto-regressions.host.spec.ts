/**
 * Sprint D (Poteto Rule 2: RED-before-GREEN) host regression suite verifying:
 * - P1-H1: `selectModel({ provider, model })` without explicit `reasoningEffort` does NOT write default effort into `model/selection`
 * - P1-H2: `installPendingReasoningRestore` writes only `baseline.explicitEffort`, never locking adaptive routing with `effectiveEffort`
 * - P1-H3: `enrichLiveProjectionSnapshot` & `SessionControlController` resolve Preset-isolated `agentPresets.serviceFor(agent, 'planMode')`
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import LlmRuntime, { LlmAdapter, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { installPendingReasoningRestore } from '../../../avenlo/voice/src/controller-reasoning.ts'
import { enrichLiveProjectionSnapshot, SessionControlController } from '../src/control.ts'
import { createSessionTestRemote } from './test-remote.ts'

class ReasoningDefaultAdapter extends LlmAdapter {
  override async *stream(): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  override providerInfo(): LlmProviderInfo {
    return { id: 'deepseek-official', name: 'DeepSeek' }
  }
  override listModels(): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([{
      provider: 'deepseek-official',
      id: 'deepseek-v4-flash',
      name: 'DeepSeek-V4-Flash',
      reasoning: {
        defaultEffort: ReasoningEffortId('medium'),
        efforts: [
          { id: ReasoningEffortId('low'), name: 'Low' },
          { id: ReasoningEffortId('medium'), name: 'Medium' },
          { id: ReasoningEffortId('high'), name: 'High' },
        ],
      },
    }])
  }
  override resolveModel(_provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider: 'deepseek-official',
      id: model,
      name: 'DeepSeek-V4-Flash',
      reasoning: {
        defaultEffort: ReasoningEffortId('medium'),
        efforts: [
          { id: ReasoningEffortId('low'), name: 'Low' },
          { id: ReasoningEffortId('medium'), name: 'Medium' },
          { id: ReasoningEffortId('high'), name: 'High' },
        ],
      },
    })
  }
}

describe('Sprint D Host Poteto Regressions (P1-H1, P1-H2, P1-H3)', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('P1-H1: selectModel without explicit reasoningEffort omits adapter defaultEffort from model/selection so adaptive routing stays unlocked', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SystemPrompt)
    ctx.llm.registerAdapter(['deepseek-official'], new ReasoningDefaultAdapter())

    const session = ctx.sessions.create(SessionId('p1-h1-select-sess'))
    ctx.agents.enter({
      id: session.id,
      ctx,
      session,
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
    } as unknown as Agent, undefined)

    const appendedSelections: Array<Record<string, unknown>> = []
    ctx.on('session/event', (s, ev) => {
      if (s === session && (ev.type as string) === 'model/selection') {
        appendedSelections.push((ev as { data: Record<string, unknown> }).data)
      }
    }, { global: true })

    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }),
      cwd: '/tmp',
    })
    const res = await remote.selectModel({
      sessionId: session.id,
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
    })
    expect(res, JSON.stringify(res)).toMatchObject({ ok: true })
    if (!res.ok) return

    // Adapter default effort is tagged `effortSource: 'default'` in `model/selection` so adaptive routing stays unlocked
    expect(appendedSelections[appendedSelections.length - 1]).toMatchObject({
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
      effortSource: 'default',
    })
  })

  it('P1-H2: installPendingReasoningRestore restores only explicitEffort and does NOT write default effectiveEffort into model/selection', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    const appended: Array<{ type: string; payload: Record<string, unknown> }> = []
    const fakeAgent = {
      id: 'voice-restore-agent',
      ctx,
      session: {
        id: SessionId('p1-h2-voice-restore'),
        append: (type: string, payload: Record<string, unknown>) => {
          appended.push({ type, payload })
        },
      },
    } as unknown as Agent

    installPendingReasoningRestore(fakeAgent, {
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
      explicitEffort: undefined,
      effectiveEffort: ReasoningEffortId('medium'),
      loweredEffort: ReasoningEffortId('low'),
      headerRewritten: true,
    })

    const selectionEvent = appended.find(e => e.type === 'model/selection')
    expect(selectionEvent).toBeDefined()
    expect(selectionEvent?.payload.reasoningEffort).toBeUndefined()
  })

  it('P1-H3: enrichLiveProjectionSnapshot and SessionControlController resolve preset-isolated agentPresets.serviceFor(agent, "planMode")', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)

    const session = ctx.sessions.create(SessionId('p1-h3-preset-plan'))
    const fakeAgent = {
      id: session.id,
      ctx,
      session,
      status: 'idle',
    } as unknown as Agent
    ctx.agents.enter(fakeAgent, undefined)

    // Root ctx has NO `planMode`; planMode is isolated inside a preset and exposed only via `agentPresets.serviceFor(agent, 'planMode')`.
    let subscribedCb: (() => void) | undefined
    const isolatedPlanMode = {
      effectiveProjection: vi.fn((_agent: Agent, raw: { active: boolean; pending: boolean }) => ({
        ...raw,
        effectiveActive: true,
        inheritedActive: true,
      })),
      subscribe: vi.fn((cb: () => void) => {
        subscribedCb = cb
        return () => { subscribedCb = undefined }
      }),
    }
    ctx.provide('agentPresets', {
      serviceFor: (agent: Agent, name: string) => (agent === fakeAgent && name === 'planMode' ? isolatedPlanMode : undefined),
    } as never)

    const enriched = enrichLiveProjectionSnapshot(ctx, session, {
      asOfSeq: SessionSeq(1),
      values: { plan: { active: false, pending: false } },
    })

    expect(isolatedPlanMode.effectiveProjection).toHaveBeenCalledTimes(1)
    expect((enriched.values as unknown as { plan?: Record<string, unknown> }).plan).toEqual({
      active: false,
      pending: false,
      effectiveActive: true,
      inheritedActive: true,
    })

    // Also verify SessionControlController subscribes to preset-isolated planMode instances!
    ctx.provide('sessionProjections', {
      onChanged: () => () => {},
      cachedSnapshot: () => ({ asOfSeq: SessionSeq(1), values: { plan: { active: false, pending: false } } }),
      snapshot: () => ({ asOfSeq: SessionSeq(1), values: { plan: { active: false, pending: false } } }),
    } as never)
    const control = new SessionControlController(ctx)
    const ac = new AbortController()
    const stream = control.control(ac.signal)
    const first = await stream[Symbol.asyncIterator]().next()
    expect(first.done).toBe(false)
    expect(isolatedPlanMode.subscribe).toHaveBeenCalledTimes(1)
    expect(subscribedCb).toBeDefined()
    ac.abort()
  })

  it('does not fall back to host-realm global planMode when agentPresets.serviceFor returns undefined', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)

    const session = ctx.sessions.create(SessionId('p2-preset-plan-no-fallback'))
    const fakeAgent = {
      id: session.id,
      ctx,
      session,
      status: 'idle',
    } as unknown as Agent
    ctx.agents.enter(fakeAgent, undefined)

    const hostPlanMode = {
      effectiveProjection: vi.fn((_agent: Agent, raw: { active: boolean; pending: boolean }) => ({
        ...raw,
        effectiveActive: true,
        inheritedActive: true,
      })),
    }
    ctx.provide('agentPresets', {
      serviceFor: () => undefined,
    } as never)
    ctx.provide('planMode', hostPlanMode as never)

    const enriched = enrichLiveProjectionSnapshot(ctx, session, {
      asOfSeq: SessionSeq(1),
      values: { plan: { active: false, pending: false } },
    })

    expect(hostPlanMode.effectiveProjection).not.toHaveBeenCalled()
    expect((enriched.values as unknown as { plan?: Record<string, unknown> }).plan).toEqual({
      active: false,
      pending: false,
    })
  })
})
