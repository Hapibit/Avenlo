import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  installModelSelection,
  type ModelSelection,
  type PreStepDecision,
  type PreStepEffortDecision,
  type StepEffortOverride,
} from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createAssistantMessage,
  createUserMessage,
  LlmAdapter,
  ReasoningEffortId,
  type GenerateOptions,
  type LlmCallControls,
  type LlmModelReasoningInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { LiveCallRegistry } from '../src/controller.ts'
import { resolveCallReasoningDowngrade } from '../src/controller-reasoning.ts'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.ts'
import { createTestAgent, installMockVoiceEphemeralLlm } from './test-doubles.ts'

class ReasoningTestAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  constructor(private readonly reasoning?: LlmModelReasoningInfo) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 8192 },
      ...(this.reasoning === undefined ? {} : { reasoning: this.reasoning }),
    })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '收到。' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function createProvider(sessionOwned: boolean): {
  readonly provider: VoiceProvider
  readonly getEvents: () => VoiceProviderEvents | undefined
} {
  let latestEvents: VoiceProviderEvents | undefined
  return {
    getEvents: () => latestEvents,
    provider: {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, events) => {
        latestEvents = events
        return {
          kind: 'aliyun',
          callId: 'voice-low-reasoning-call',
          transport: 'aliyun-websocket',
          sessionOwned,
          speak: async () => {},
          cancelSpeech: async () => {},
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          close: async () => {},
        }
      },
    },
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}

type MockAuxRoute = { readonly provider: string; readonly model: string }
type MockAuxPrimary = MockAuxRoute | (() => MockAuxRoute | undefined | Promise<MockAuxRoute | undefined>) | undefined

function installMockVoiceAuxiliaryModel(ctx: Context, fallbackRoute: MockAuxRoute = { provider: 'mock', model: 'mock' }): void {
  if (ctx.get('auxiliaryModel') !== undefined) return
  const tasks = new Map<string, object[]>()
  ctx.reflect.provide('auxiliaryModel', {
    tasks,
    preferences: new Map<string, () => object>(),
    checkDeclaration: () => {},
    register: (descriptor: { readonly id: string }) => {
      const list = tasks.get(descriptor.id) ?? []
      list.push(descriptor)
      tasks.set(descriptor.id, list)
      return () => {
        const current = tasks.get(descriptor.id)
        if (current !== undefined) tasks.set(descriptor.id, current.filter(item => item !== descriptor))
      }
    },
    select: async (_descriptor: unknown, _warn: unknown, primary: MockAuxPrimary) => {
      const raw = typeof primary === 'function' ? await primary() : primary
      const route = raw !== undefined ? { provider: raw.provider, model: raw.model } : fallbackRoute
      return { route, configure: (controls: LlmCallControls) => controls }
    },
  })
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
})

describe('asr-tts voice low-reasoning alignment', () => {
  it('selects low reasoning effort via prepareCall during oral excerpt selection', async () => {
    const built = createTestAgent('oral-selection-session')
    const { provider, getEvents } = createProvider(true)
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'oral-selection-session' })
    cleanups.push(async () => {
      await call.close()
      await built.ctx.fiber.dispose()
    })

    installMockVoiceAuxiliaryModel(built.ctx)
    const { spy, calls } = installMockVoiceEphemeralLlm(built, () => '周末值班去海棠厅。')
    getEvents()?.onFinalTranscript?.('utt-1', '周末值班去哪？')
    const msg = built.followup.mock.calls[0]?.[0]
    expect(msg).toBeDefined()
    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: msg!, turn: 1 })
    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(1),
      time: 1,
      data: {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          source: { provider: 'mock', model: 'mock' },
          content: [{ type: 'text', text: '我查了一下值班手册。\n\n周末值班去海棠厅。\n\n来源：手册第 3 行。' }],
        }),
        stream: [],
      },
      surfaceOp: 'append',
    } satisfies SessionEvent)
    built.ctx.emit('session/event', built.session, {
      type: 'turn/end',
      seq: SessionSeq(2),
      time: 2,
      data: { turn: 1, reason: { kind: 'completed' } },
    })
    await settle()

    expect(spy).toHaveBeenCalledOnce()
    expect(calls[0]?.configured.reasoningEffort).toBe('low')
  })

  it('lowers reasoningEffort on active asr-tts calls, preserves already-low/model-without-efforts, and restores after hangup', async () => {
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    let activeReasoning: LlmModelReasoningInfo | undefined = {
      efforts: [
        { id: ReasoningEffortId('none'), name: 'None' },
        { id: ReasoningEffortId('off'), name: 'Off' },
        { id: ReasoningEffortId('minimal'), name: 'Minimal' },
        { id: ReasoningEffortId('low'), name: 'Low' },
        { id: ReasoningEffortId('high'), name: 'High' },
      ],
      defaultEffort: ReasoningEffortId('high'),
    }
    let resolveThrows = false
    ctx.llm.registerAdapter(['mock'], new (class extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        if (resolveThrows) return Promise.reject(new Error('model metadata unavailable'))
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          context: { contextWindow: 8192 },
          ...(activeReasoning === undefined ? {} : { reasoning: activeReasoning }),
        })
      }
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })())

    const loop = await mountAgentLoopTestHarness(ctx)
    const targetAgent = await loop.create(SessionId('voice-target'), { provider: 'mock', model: 'm1' })
    const peerAgent = await loop.create(SessionId('voice-peer'), { provider: 'mock', model: 'm1' })

    const dispatchPreStep = async (
      subject: typeof targetAgent,
      modelSelection: Readonly<ModelSelection> = { provider: 'mock', model: 'm1', reasoningEffort: ReasoningEffortId('high') },
      upstream: PreStepDecision | PreStepEffortDecision = { kind: 'enter', messages: [] },
    ): Promise<PreStepDecision | PreStepEffortDecision> => {
      const dispatch = Reflect.get(subject, 'dispatch') as {
        waterfall(
          event: 'agent/pre-step',
          payload: {
            messages: ReturnType<typeof createUserMessage>[]
            turn: number
            step: number
            signal: AbortSignal
            modelSelection: Readonly<ModelSelection>
          },
          fallback: () => Promise<PreStepDecision>,
        ): Promise<PreStepDecision>
      }
      return dispatch.waterfall(
        'agent/pre-step',
        { messages: [], turn: 1, step: 1, signal: new AbortController().signal, modelSelection },
        () => Promise.resolve(upstream),
      )
    }

    const readOverride = (decision: PreStepDecision | PreStepEffortDecision): StepEffortOverride | undefined => {
      if (decision.kind !== 'enter' || !('ephemeralEffort' in decision)) return undefined
      return typeof decision.ephemeralEffort === 'function' ? undefined : decision.ephemeralEffort
    }

    const { provider } = createProvider(true)
    const registry = new LiveCallRegistry(id => (id === 'voice-target' ? targetAgent : undefined), {
      aliyun: provider,
      ctx,
    })

    // Before call: normal pre-step decision with no ephemeral override
    expect(readOverride(await dispatchPreStep(targetAgent))).toBeUndefined()

    const call = await registry.start({ sessionId: 'voice-target' })

    // 1. Prefers 'low' over 'minimal' / 'off' / 'none' via non-deprecated agent/pre-step ephemeralEffort
    expect(readOverride(await dispatchPreStep(targetAgent))).toEqual({
      effort: ReasoningEffortId('low'),
      reason: 'voice-call-low-latency',
      preserveExplicitEffort: false,
    })
    expect(readOverride(await dispatchPreStep(targetAgent, { provider: 'mock', model: 'm1' }))?.effort).toBe(ReasoningEffortId('low'))

    // 2. Falls back along ['low', 'minimal', 'off', 'none']
    activeReasoning = {
      efforts: [
        { id: ReasoningEffortId('none'), name: 'None' },
        { id: ReasoningEffortId('minimal'), name: 'Minimal' },
        { id: ReasoningEffortId('high'), name: 'High' },
      ],
    }
    expect(readOverride(await dispatchPreStep(targetAgent))?.effort).toBe(ReasoningEffortId('minimal'))

    activeReasoning = {
      efforts: [
        { id: ReasoningEffortId('none'), name: 'None' },
        { id: ReasoningEffortId('off'), name: 'Off' },
        { id: ReasoningEffortId('high'), name: 'High' },
      ],
    }
    expect(readOverride(await dispatchPreStep(targetAgent))?.effort).toBe(ReasoningEffortId('off'))

    // 3. Preserves already-low/minimal/off/none effort (never raises 'off' to 'low')
    activeReasoning = {
      efforts: [
        { id: ReasoningEffortId('off'), name: 'Off' },
        { id: ReasoningEffortId('low'), name: 'Low' },
        { id: ReasoningEffortId('high'), name: 'High' },
      ],
      defaultEffort: ReasoningEffortId('off'),
    }
    expect(readOverride(await dispatchPreStep(targetAgent, { provider: 'mock', model: 'm1' }))).toBeUndefined()
    expect(readOverride(await dispatchPreStep(targetAgent, { provider: 'mock', model: 'm1', reasoningEffort: ReasoningEffortId('off') })))
      .toBeUndefined()

    // 4. Models without efforts and resolveModelInfo errors leave decision untouched
    activeReasoning = undefined
    expect(readOverride(await dispatchPreStep(targetAgent))).toBeUndefined()

    activeReasoning = { efforts: [{ id: ReasoningEffortId('low'), name: 'Low' }, { id: ReasoningEffortId('high'), name: 'High' }] }
    resolveThrows = true
    expect(readOverride(await dispatchPreStep(targetAgent))).toBeUndefined()
    resolveThrows = false

    // 5. Scoped strictly to active call's agent/sessionId
    expect(readOverride(await dispatchPreStep(peerAgent))).toBeUndefined()

    // 6. Hangup unregisters cleanly and restores normal behavior
    await call.close()
    expect(readOverride(await dispatchPreStep(targetAgent))).toBeUndefined()
  })

  it('leaves reasoningEffort untouched for non-sessionOwned (Omni) calls and restores normal effort across turns with installModelSelection', async () => {
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    const adapter = new ReasoningTestAdapter({
      efforts: [
        { id: ReasoningEffortId('low'), name: 'Low' },
        { id: ReasoningEffortId('high'), name: 'High' },
      ],
      defaultEffort: ReasoningEffortId('high'),
    })
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('voice-loop-session'), { provider: 'mock', model: 'm1' })
    agent.model.select({ provider: 'mock', model: 'm1', reasoningEffort: ReasoningEffortId('high') })
    const disposeSelection = installModelSelection(agent.ctx)
    cleanups.push(async () => { disposeSelection() })

    // Omni call (sessionOwned: false) does not lower reasoningEffort
    const omni = createProvider(false)
    const omniRegistry = new LiveCallRegistry(() => agent, { aliyun: omni.provider, ctx })
    const omniCall = await omniRegistry.start({ sessionId: 'voice-loop-session' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'omni turn' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    await omniCall.close()
    expect(adapter.requests[0]?.reasoningEffort).toBe(ReasoningEffortId('high'))

    // Active asr-tts call (sessionOwned: true) lowers reasoningEffort to 'low'
    const asrTts = createProvider(true)
    const asrRegistry = new LiveCallRegistry(() => agent, { aliyun: asrTts.provider, ctx })
    const asrCall = await asrRegistry.start({ sessionId: 'voice-loop-session' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'voice turn' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(adapter.requests[1]?.reasoningEffort).toBe(ReasoningEffortId('low'))

    // After hangup, next turn restores 'high'
    await asrCall.close()
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'post hangup turn' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(adapter.requests[2]?.reasoningEffort).toBe(ReasoningEffortId('high'))
  })

  it('restores original high reasoningEffort after hangup with a real consuming AgentModel (qwen-plus/qwen-flash & DeepSeek)', async () => {
    const installConsumingSelection = (
      _ctx: Context,
      agent: Awaited<ReturnType<Awaited<ReturnType<typeof mountAgentLoopTestHarness>>['create']>>,
      initial: { provider: string; model: string; reasoningEffort?: ReasoningEffortId },
    ) => {
      agent.model.select(initial)
      const offSelection = installModelSelection(agent.ctx)
      return {
        select(next: { provider: string; model: string; reasoningEffort?: ReasoningEffortId }) {
          agent.model.select(next)
        },
        dispose() {
          offSelection()
        },
      }
    }

    // 1. Explicit 'high' on bailian/qwen-plus: consumed on turn 1, lowered during call, restored after hangup & back-to-back call
    {
      const ctx = new Context()
      cleanups.push(async () => { await ctx.fiber.dispose() })
      await mountAgentLoopTestDependencies(ctx, {
        systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
      })
      const adapter = new ReasoningTestAdapter({
        efforts: [
          { id: ReasoningEffortId('low'), name: 'Low' },
          { id: ReasoningEffortId('medium'), name: 'Medium' },
          { id: ReasoningEffortId('high'), name: 'High' },
        ],
        defaultEffort: ReasoningEffortId('high'),
      })
      ctx.llm.registerAdapter(['bailian'], adapter)
      const loop = await mountAgentLoopTestHarness(ctx)
      const agent = await loop.create(SessionId('voice-restore-qwen'), { provider: 'bailian', model: 'qwen-plus' })
      const controller = installConsumingSelection(ctx, agent, {
        provider: 'bailian',
        model: 'qwen-plus',
        reasoningEffort: ReasoningEffortId('high'),
      })
      cleanups.push(async () => { controller.dispose() })

      // Turn 1 consumes initial pending selection -> selection.current now reads session.requestHeader()
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'pre-call turn' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(adapter.requests[0]?.reasoningEffort).toBe(ReasoningEffortId('high'))

      // Active asr-tts call lowers runtime request effort to 'low' while preserving durable header baseline at 'high'
      const { provider } = createProvider(true)
      const registry = new LiveCallRegistry(() => agent, { aliyun: provider, ctx })
      const call1 = await registry.start({ sessionId: 'voice-restore-qwen' })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'voice turn' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(adapter.requests[1]?.reasoningEffort).toBe(ReasoningEffortId('low'))
      expect(agent.session.requestHeader()?.config.reasoningEffort).toBe(ReasoningEffortId('high'))

      await call1.close()
      // Back-to-back empty call preserves the pending restore baseline
      const call2 = await registry.start({ sessionId: 'voice-restore-qwen' })
      await call2.close()

      // Post-hangup turns must restore and keep 'high' (not stay locked at 'low')
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'post-hangup 1' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(adapter.requests[2]?.reasoningEffort).toBe(ReasoningEffortId('high'))
      expect(agent.session.requestHeader()?.config.reasoningEffort).toBe(ReasoningEffortId('high'))

      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'post-hangup 2' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(adapter.requests[3]?.reasoningEffort).toBe(ReasoningEffortId('high'))

      // User explicit mid-call switch to 'medium' must NOT be overwritten on hangup
      const call3 = await registry.start({ sessionId: 'voice-restore-qwen' })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'voice turn 3' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(adapter.requests[4]?.reasoningEffort).toBe(ReasoningEffortId('low'))
      controller.select({ provider: 'bailian', model: 'qwen-plus', reasoningEffort: ReasoningEffortId('medium') })
      await call3.close()
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'post-switch turn' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(adapter.requests[5]?.reasoningEffort).toBe(ReasoningEffortId('medium'))
    }

    // 2. Adapter-defaulted 'high' on deepseek/deepseek-reasoner (reasoningEffort omitted before call)
    {
      const ctx = new Context()
      cleanups.push(async () => { await ctx.fiber.dispose() })
      await mountAgentLoopTestDependencies(ctx, {
        systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
      })
      const adapter = new ReasoningTestAdapter({
        efforts: [
          { id: ReasoningEffortId('low'), name: 'Low' },
          { id: ReasoningEffortId('high'), name: 'High' },
        ],
        defaultEffort: ReasoningEffortId('high'),
      })
      ctx.llm.registerAdapter(['deepseek'], adapter)
      const loop = await mountAgentLoopTestHarness(ctx)
      const agent = await loop.create(SessionId('voice-restore-deepseek'), { provider: 'deepseek', model: 'deepseek-reasoner' })
      const controller = installConsumingSelection(ctx, agent, {
        provider: 'deepseek',
        model: 'deepseek-reasoner',
      })
      cleanups.push(async () => { controller.dispose() })

      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'deepseek pre-call' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(adapter.requests[0]?.reasoningEffort).toBe(ReasoningEffortId('high'))

      const { provider } = createProvider(true)
      const registry = new LiveCallRegistry(() => agent, { aliyun: provider, ctx })
      const call = await registry.start({ sessionId: 'voice-restore-deepseek' })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'deepseek voice' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(adapter.requests[1]?.reasoningEffort).toBe(ReasoningEffortId('low'))

      await call.close()
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'deepseek post-call' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(adapter.requests[2]?.reasoningEffort).toBe(ReasoningEffortId('high'))
    }

    // 3. Single-step downgrade to 'off' via CoreFix-1 pre-step ephemeralEffort without rewriting durable header
    {
      const ctx = new Context()
      cleanups.push(async () => { await ctx.fiber.dispose() })
      await mountAgentLoopTestDependencies(ctx, {
        systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
      })
      const adapter = new ReasoningTestAdapter({
        efforts: [
          { id: ReasoningEffortId('off'), name: 'Off' },
          { id: ReasoningEffortId('high'), name: 'High' },
        ],
        defaultEffort: ReasoningEffortId('high'),
      })
      ctx.llm.registerAdapter(['deepseek'], adapter)
      const loop = await mountAgentLoopTestHarness(ctx)
      const agent = await loop.create(SessionId('voice-off-downgrade'), { provider: 'deepseek', model: 'deepseek-reasoner' })
      const controller = installConsumingSelection(ctx, agent, {
        provider: 'deepseek',
        model: 'deepseek-reasoner',
        reasoningEffort: ReasoningEffortId('high'),
      })
      cleanups.push(async () => { controller.dispose() })

      const { provider } = createProvider(true)
      const registry = new LiveCallRegistry(() => agent, { aliyun: provider, ctx })
      const call = await registry.start({ sessionId: 'voice-off-downgrade' })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'voice off step' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(adapter.requests[0]?.reasoningEffort).toBe(ReasoningEffortId('off'))
      expect(agent.session.requestHeader()?.config.reasoningEffort).toBe(ReasoningEffortId('high'))

      await call.close()
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'post off step' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(adapter.requests[1]?.reasoningEffort).toBe(ReasoningEffortId('high'))
    }
  })

  it('downgrades upstream pre-step ephemeralEffort="xhigh" (object or resolver) during live voice and Skydive calls even on low-baseline models', async () => {
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    const adapter = new ReasoningTestAdapter({
      efforts: [
        { id: ReasoningEffortId('off'), name: 'Off' },
        { id: ReasoningEffortId('minimal'), name: 'Minimal' },
        { id: ReasoningEffortId('low'), name: 'Low' },
        { id: ReasoningEffortId('high'), name: 'High' },
        { id: ReasoningEffortId('xhigh'), name: 'Extra High' },
      ],
      defaultEffort: ReasoningEffortId('low'),
    })
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('voice-low-baseline-xhigh'), { provider: 'mock', model: 'm-low-default' })

    const baseArgs = {
      hostCtx: ctx,
      agent,
      sessionId: agent.session.id,
      isClosed: () => false,
      turn: 1,
      step: 1,
      modelSelection: { provider: 'mock', model: 'm-low-default' },
      signal: new AbortController().signal,
      decision: {
        kind: 'enter' as const,
        messages: [],
        ephemeralEffort: {
          effort: ReasoningEffortId('xhigh'),
          reason: 'adaptive-heavy',
          preserveExplicitEffort: true,
        },
      },
    }

    const voiceDowngraded = await resolveCallReasoningDowngrade({ ...baseArgs, skydive: false })
    expect(voiceDowngraded.kind === 'enter' ? voiceDowngraded.ephemeralEffort : undefined).toEqual({
      effort: ReasoningEffortId('low'),
      reason: 'voice-call-low-latency',
      preserveExplicitEffort: false,
    })

    const skydiveDowngraded = await resolveCallReasoningDowngrade({ ...baseArgs, skydive: true })
    expect(skydiveDowngraded.kind === 'enter' ? skydiveDowngraded.ephemeralEffort : undefined).toEqual({
      effort: ReasoningEffortId('minimal'),
      reason: 'skydive-low-latency',
      preserveExplicitEffort: false,
    })

    // Lazy upstream StepEffortResolver is evaluated once and clamped to voice low-latency target.
    let resolverCalls = 0
    const resolverDowngraded = await resolveCallReasoningDowngrade({
      ...baseArgs,
      skydive: false,
      decision: {
        kind: 'enter',
        messages: [],
        ephemeralEffort: () => {
          resolverCalls += 1
          return { effort: ReasoningEffortId('xhigh'), reason: 'lazy-adaptive', preserveExplicitEffort: true }
        },
      },
    })
    expect(resolverCalls).toBe(1)
    expect(resolverDowngraded.kind === 'enter' ? resolverDowngraded.ephemeralEffort : undefined).toEqual({
      effort: ReasoningEffortId('low'),
      reason: 'voice-call-low-latency',
      preserveExplicitEffort: false,
    })

    // Rejected pre-step decisions pass through untouched.
    const rejected: PreStepDecision = { kind: 'reject' }
    expect(await resolveCallReasoningDowngrade({ ...baseArgs, skydive: false, decision: rejected })).toBe(rejected)

    // Without an elevated ephemeral override, a low-baseline model stays untouched on voice calls.
    const alreadyLow = await resolveCallReasoningDowngrade({
      ...baseArgs,
      skydive: false,
      decision: { kind: 'enter', messages: [] },
    })
    expect(alreadyLow.kind === 'enter' ? alreadyLow.ephemeralEffort : undefined).toBeUndefined()
  })

  it('keeps Skydive reasoning untouched when effective effort is already off or none', async () => {
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    let defaultEffort: ReasoningEffortId | undefined = ReasoningEffortId('off')
    const adapter = new (class extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          context: { contextWindow: 8192 },
          reasoning: {
            efforts: [
              { id: ReasoningEffortId('none'), name: 'None' },
              { id: ReasoningEffortId('off'), name: 'Off' },
              { id: ReasoningEffortId('minimal'), name: 'Minimal' },
              { id: ReasoningEffortId('low'), name: 'Low' },
              { id: ReasoningEffortId('high'), name: 'High' },
            ],
            ...(defaultEffort === undefined ? {} : { defaultEffort }),
          },
        })
      }
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('skydive-off-preserved'), { provider: 'mock', model: 'm-off' })

    const runSkydive = (
      modelSelection: Readonly<ModelSelection>,
      decision: PreStepDecision | PreStepEffortDecision = { kind: 'enter', messages: [] },
    ) => resolveCallReasoningDowngrade({
      hostCtx: ctx,
      agent,
      sessionId: agent.session.id,
      skydive: true,
      isClosed: () => false,
      turn: 1,
      step: 1,
      modelSelection,
      signal: new AbortController().signal,
      decision,
    })

    // Default effort 'off' must never be elevated to 'minimal' on Skydive.
    const defaultOffSelection: Readonly<ModelSelection> = { provider: 'mock', model: 'm-off' }
    const defaultOffDecision: PreStepEffortDecision = { kind: 'enter', messages: [] }
    expect(await runSkydive(defaultOffSelection, defaultOffDecision)).toBe(defaultOffDecision)

    // Elevated upstream override on an 'off' baseline is stripped rather than raising thinking from off to on.
    const strippedUpstream = await runSkydive(defaultOffSelection, {
      kind: 'enter',
      messages: [],
      ephemeralEffort: { effort: ReasoningEffortId('xhigh'), reason: 'upstream', preserveExplicitEffort: false },
    })
    expect(strippedUpstream.kind === 'enter' ? strippedUpstream.ephemeralEffort : undefined).toBeUndefined()

    // Default effort 'none' must never be elevated to 'minimal' on Skydive.
    defaultEffort = ReasoningEffortId('none')
    expect(await runSkydive(defaultOffSelection, defaultOffDecision)).toBe(defaultOffDecision)

    // Explicit reasoningEffort 'off' or 'none' stays untouched even when model default is 'high'.
    defaultEffort = ReasoningEffortId('high')
    const explicitOffSelection: Readonly<ModelSelection> = {
      provider: 'mock',
      model: 'm-off',
      reasoningEffort: ReasoningEffortId('off'),
    }
    const explicitNoneSelection: Readonly<ModelSelection> = {
      provider: 'mock',
      model: 'm-off',
      reasoningEffort: ReasoningEffortId('none'),
    }
    expect(await runSkydive(explicitOffSelection, defaultOffDecision)).toBe(defaultOffDecision)
    expect(await runSkydive(explicitNoneSelection, defaultOffDecision)).toBe(defaultOffDecision)
  })
})
