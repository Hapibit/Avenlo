import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { installModelSelection, type ModelSelectionRef } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createAssistantMessage,
  createUserMessage,
  LlmAdapter,
  ReasoningEffortId,
  type GenerateOptions,
  type LlmCallConfig,
  type LlmModelReasoningInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { LiveCallRegistry } from '../src/controller.ts'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.ts'
import { createTestAgent } from './test-doubles.ts'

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

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
})

describe('asr-tts voice low-reasoning alignment', () => {
  it('passes preferLowReasoning: true to tryGenerateEphemeral during oral excerpt selection', async () => {
    const built = createTestAgent('oral-selection-session')
    const { provider, getEvents } = createProvider(true)
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'oral-selection-session' })
    cleanups.push(async () => {
      await call.close()
      await built.ctx.fiber.dispose()
    })

    const spy = vi.spyOn(built.agent, 'tryGenerateEphemeral').mockResolvedValue({
      kind: 'text',
      text: '周末值班去海棠厅。',
    })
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
    expect(Reflect.get(spy.mock.calls[0]![0], 'preferLowReasoning')).toBe(true)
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

    const dispatchRequest = async (
      subject: typeof targetAgent,
      proposed: LlmCallConfig = { provider: 'mock', model: 'm1', reasoningEffort: ReasoningEffortId('high') },
    ): Promise<LlmCallConfig> => {
      const dispatch = Reflect.get(subject, 'dispatch') as {
        waterfall(event: 'agent/request', payload: { turn: number; step: number; signal: AbortSignal }, fallback: () => Promise<LlmCallConfig>): Promise<LlmCallConfig>
      }
      return dispatch.waterfall('agent/request', { turn: 1, step: 1, signal: new AbortController().signal }, () => Promise.resolve(proposed))
    }

    const { provider } = createProvider(true)
    const registry = new LiveCallRegistry(id => (id === 'voice-target' ? targetAgent : undefined), {
      aliyun: provider,
      ctx,
    })

    // Before call: normal config
    expect(await dispatchRequest(targetAgent)).toEqual({
      provider: 'mock',
      model: 'm1',
      reasoningEffort: ReasoningEffortId('high'),
    })

    const call = await registry.start({ sessionId: 'voice-target' })

    // 1. Prefers 'low' over 'minimal' / 'off' / 'none' when effort is 'high' or defaulted
    expect((await dispatchRequest(targetAgent)).reasoningEffort).toBe(ReasoningEffortId('low'))
    expect((await dispatchRequest(targetAgent, { provider: 'mock', model: 'm1' })).reasoningEffort).toBe(ReasoningEffortId('low'))

    // 2. Falls back along ['low', 'minimal', 'off', 'none']
    activeReasoning = {
      efforts: [
        { id: ReasoningEffortId('none'), name: 'None' },
        { id: ReasoningEffortId('minimal'), name: 'Minimal' },
        { id: ReasoningEffortId('high'), name: 'High' },
      ],
    }
    expect((await dispatchRequest(targetAgent)).reasoningEffort).toBe(ReasoningEffortId('minimal'))

    activeReasoning = {
      efforts: [
        { id: ReasoningEffortId('none'), name: 'None' },
        { id: ReasoningEffortId('off'), name: 'Off' },
        { id: ReasoningEffortId('high'), name: 'High' },
      ],
    }
    expect((await dispatchRequest(targetAgent)).reasoningEffort).toBe(ReasoningEffortId('off'))

    // 3. Preserves already-low/minimal/off/none effort (never raises 'off' to 'low')
    activeReasoning = {
      efforts: [
        { id: ReasoningEffortId('off'), name: 'Off' },
        { id: ReasoningEffortId('low'), name: 'Low' },
        { id: ReasoningEffortId('high'), name: 'High' },
      ],
      defaultEffort: ReasoningEffortId('off'),
    }
    expect((await dispatchRequest(targetAgent, { provider: 'mock', model: 'm1' })).reasoningEffort).toBeUndefined()
    expect((await dispatchRequest(targetAgent, { provider: 'mock', model: 'm1', reasoningEffort: ReasoningEffortId('off') })).reasoningEffort)
      .toBe(ReasoningEffortId('off'))

    // 4. Models without efforts and resolveModelInfo errors leave config untouched
    activeReasoning = undefined
    expect((await dispatchRequest(targetAgent)).reasoningEffort).toBe(ReasoningEffortId('high'))

    activeReasoning = { efforts: [{ id: ReasoningEffortId('low'), name: 'Low' }, { id: ReasoningEffortId('high'), name: 'High' }] }
    resolveThrows = true
    expect((await dispatchRequest(targetAgent)).reasoningEffort).toBe(ReasoningEffortId('high'))
    resolveThrows = false

    // 5. Scoped strictly to active call's agent/sessionId
    expect((await dispatchRequest(peerAgent)).reasoningEffort).toBe(ReasoningEffortId('high'))

    // 6. Hangup unregisters cleanly and restores normal behavior
    await call.close()
    expect((await dispatchRequest(targetAgent)).reasoningEffort).toBe(ReasoningEffortId('high'))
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
    const selection: ModelSelectionRef = {
      current: { provider: 'mock', model: 'm1', reasoningEffort: ReasoningEffortId('high') },
      assembled: undefined,
    }
    const disposeSelection = installModelSelection(agent.ctx, selection)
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

  it('restores original high reasoningEffort after hangup with a real consuming ModelSelectionRef (qwen-plus/qwen-flash & DeepSeek)', async () => {
    const installConsumingSelection = (
      ctx: Context,
      agent: Awaited<ReturnType<Awaited<ReturnType<typeof mountAgentLoopTestHarness>>['create']>>,
      initial: { provider: string; model: string; reasoningEffort?: ReasoningEffortId },
    ) => {
      let picked: typeof initial | undefined = initial
      const selection: ModelSelectionRef = {
        get current() {
          if (picked !== undefined) return picked
          const loggedHeader = agent.session.requestHeader()
          if (loggedHeader === undefined) return initial
          const logged = loggedHeader.config
          return {
            provider: logged.provider,
            model: logged.model,
            ...(logged.reasoningEffort === undefined || loggedHeader.adapterDefaults?.reasoningEffort === true
              ? {}
              : { reasoningEffort: logged.reasoningEffort }),
          }
        },
        set current(next) {
          picked = next
        },
        assembled: undefined,
      }
      const offSelection = installModelSelection(agent.ctx, selection)
      const offConsume = ctx.on('session/event', (session, event) => {
        if (session.id !== agent.session.id || event.type !== 'request/header') return
        const { provider, model, reasoningEffort } = event.data.header.config
        if (picked?.provider === provider && picked.model === model && picked.reasoningEffort === reasoningEffort) {
          picked = undefined
        }
      })
      return {
        select(next: { provider: string; model: string; reasoningEffort?: ReasoningEffortId }) {
          agent.session.append('model/selection', {
            provider: next.provider,
            model: next.model,
            ...(next.reasoningEffort === undefined ? {} : { reasoningEffort: String(next.reasoningEffort) }),
          })
          selection.current = next
        },
        dispose() {
          offConsume()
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

      // Active asr-tts call lowers request/header to 'low'
      const { provider } = createProvider(true)
      const registry = new LiveCallRegistry(() => agent, { aliyun: provider, ctx })
      const call1 = await registry.start({ sessionId: 'voice-restore-qwen' })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'voice turn' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(adapter.requests[1]?.reasoningEffort).toBe(ReasoningEffortId('low'))
      expect(agent.session.requestHeader()?.config.reasoningEffort).toBe(ReasoningEffortId('low'))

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
  })
})
