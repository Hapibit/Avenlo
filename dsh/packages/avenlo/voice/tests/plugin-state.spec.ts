import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import SystemPrompt, { renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import { LiveCallRegistry } from '../src/controller.ts'
import * as liveVoicePlugin from '../src/index.ts'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.ts'
import { createDetachedTestSession, createTestAgent, provideTestSessionProjections } from './test-doubles.ts'

function createFakeAgent(_ctx: Context, id: string) {
  const built = createTestAgent(id)
  return {
    agent: built.agent,
    followup: built.followup,
    claim(message: Parameters<typeof built.followup>[0], turn: number) {
      built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message, turn })
    },
    pushSessionEvent(event: SessionEvent) {
      built.events.push(event)
      built.ctx.emit('session/event', built.session, event)
    },
  }
}

async function readPluginStateSnapshot(ctx: Context, sessionId: string): Promise<string> {
  const target = assembleContextFor({
    ...createTestAgent(sessionId).agent,
    ctx,
    session: createDetachedTestSession(SessionId(sessionId)),
  })
  return renderContextSnapshot(await ctx.systemPrompt.assemble(target))
}

function createFakeAliyunProvider() {
  let latestEvents: VoiceProviderEvents | undefined
  const provider: VoiceProvider = {
    kind: 'aliyun',
    status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
    start: async (_input, events) => {
      latestEvents = events
      return {
        kind: 'aliyun',
        callId: 'fake-call',
        transport: 'aliyun-websocket',
        connect: async () => {},
        send: async () => {},
        sendAudio: async () => {},
        cancelSpeech: async () => {},
        close: async () => {},
      }
    },
  }
  return { provider, getEvents: () => latestEvents }
}

describe('avenlo-voice session-scoped pluginState domain', () => {
  it('registers bounded session-scoped coarse lifecycle state without churning on rapid listening/working/speaking ticks', async () => {
    const ctx = new Context()
    provideTestSessionProjections(ctx)
    await ctx.plugin(SystemPrompt, { includeRuntimeContext: true })
    await ctx.plugin(PluginState)
    try {
      const originalRegister = ctx.pluginState.register.bind(ctx.pluginState)
      const writePayloads: unknown[] = []
      const registerSpy = vi.spyOn(ctx.pluginState, 'register').mockImplementation((domain, options) => {
        const handle = originalRegister(domain, options)
        if (domain !== 'avenlo-voice') return handle
        const rawWrite = handle.write.bind(handle)
        return {
          ...handle,
          write(value) {
            writePayloads.push(value)
            rawWrite(value)
          },
        }
      })
      const sessionA = createFakeAgent(ctx, 'session-a')
      const { provider, getEvents } = createFakeAliyunProvider()
      const registry = new LiveCallRegistry(
        id => (id === 'session-a' ? sessionA.agent : undefined),
        { aliyun: provider, ctx },
      )

      const call = await registry.start({ sessionId: 'session-a' })
      expect(registerSpy).toHaveBeenCalledWith('avenlo-voice', {
        scope: { kind: 'session', id: SessionId('session-a') },
        maxBytes: 4096,
      })

      const uiPhases: string[] = []
      const unsubscribeUi = call.subscribe((event) => {
        if (event.type === 'phase') uiPhases.push(event.phase)
      })

      const connectingSnap = await readPluginStateSnapshot(ctx, 'session-a')
      expect(connectingSnap).toContain('"domain":"avenlo-voice"')
      expect(connectingSnap).toContain('"active":true')
      expect(connectingSnap).toContain('"provider":"aliyun"')
      expect(connectingSnap).toContain('"phase":"connecting"')
      expect(connectingSnap).toContain('"sessionId":"session-a"')
      expect(writePayloads).toHaveLength(1)
      // Session-scoped domain must never leak into another session's snapshot.
      expect(await readPluginStateSnapshot(ctx, 'session-b')).toBe('')

      // Coarse transition connecting -> active writes pluginState once while UI receives 'listening'.
      getEvents()?.onEvent({ type: 'session.started', session: { id: 'live-1' } })
      expect(await readPluginStateSnapshot(ctx, 'session-a')).toContain('"phase":"active"')
      expect(writePayloads).toHaveLength(2)

      // Rapid micro-phase transitions (listening -> working -> speaking -> listening) update UI live callbacks
      // with ZERO pluginState writes so active LLM sessions never suffer runtime-context KV-Cache churn.
      getEvents()?.onEvent({
        type: 'delegation.created',
        item: { type: 'delegation', target: 'client', id: 'del-1', content: [{ type: 'input_text', text: 'check build' }] },
      })
      const sentMessage = sessionA.followup.mock.calls[0]?.[0]
      if (!sentMessage) throw new Error('expected delegation followup')
      sessionA.claim(sentMessage, 1)
      expect(await readPluginStateSnapshot(ctx, 'session-a')).toContain('"phase":"active"')
      expect(writePayloads).toHaveLength(2)

      getEvents()?.onEvent({ type: 'turn.created', turn: { role: 'assistant', transcript: '正在检查构建。' } })
      getEvents()?.onEvent({ type: 'turn.done', turn: { role: 'assistant', transcript: '正在检查构建。' } })
      expect(writePayloads).toHaveLength(2)

      sessionA.pushSessionEvent({
        type: 'assistant/message',
        seq: SessionSeq(2),
        time: 1,
        data: {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'text', text: 'Build passed.' }],
            source: { provider: 'fake', model: 'fake' },
          }),
          stream: [],
        },
        surfaceOp: 'append',
      })
      sessionA.pushSessionEvent({
        type: 'turn/end',
        seq: SessionSeq(3),
        time: 2,
        data: { turn: 1, reason: { kind: 'completed' } },
      })
      getEvents()?.onEvent({ type: 'turn.created', turn: { role: 'assistant', transcript: '构建通过啦。' } })
      getEvents()?.onEvent({ type: 'turn.done', turn: { role: 'assistant', transcript: '构建通过啦。' } })
      expect(await readPluginStateSnapshot(ctx, 'session-a')).toContain('"phase":"active"')
      expect(writePayloads).toHaveLength(2)
      expect(uiPhases).toEqual(['connecting', 'listening', 'working', 'listening', 'speaking', 'listening'])
      unsubscribeUi()

      await call.close()
      expect(await readPluginStateSnapshot(ctx, 'session-a')).toBe('')

      // Handle/fiber was disposed, so another independent fiber can claim the same session domain without conflict.
      const probe = await ctx.plugin({
        inject: ['pluginState'],
        apply(owner) {
          const handle = owner.pluginState.register('avenlo-voice', {
            scope: { kind: 'session', id: SessionId('session-a') },
            maxBytes: 4096,
          })
          expect(handle.read()).toBeUndefined()
        },
      })
      await probe.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('clears and disposes domain state on spontaneous provider close, closeAll, and plugin disposal', async () => {
    const ctx = new Context()
    provideTestSessionProjections(ctx)
    await ctx.plugin(SystemPrompt, { includeRuntimeContext: true })
    await ctx.plugin(PluginState)
    try {
      const sessionA = createFakeAgent(ctx, 'session-a')
      const { provider, getEvents } = createFakeAliyunProvider()
      let registry!: LiveCallRegistry
      const pluginFiber = await ctx.plugin({
        apply(pluginCtx) {
          registry = new LiveCallRegistry(
            () => sessionA.agent,
            { aliyun: provider, ctx: pluginCtx },
          )
          pluginCtx.effect(() => () => registry.closeAll(), 'avenlo-voice: close live calls')
        },
      })

      await registry.start({ sessionId: 'session-a' })
      expect(await readPluginStateSnapshot(ctx, 'session-a')).toContain('"active":true')
      getEvents()?.onClose('remote socket closed')
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(await readPluginStateSnapshot(ctx, 'session-a')).toBe('')

      await registry.start({ sessionId: 'session-a' })
      expect(await readPluginStateSnapshot(ctx, 'session-a')).toContain('"active":true')
      await registry.closeAll()
      expect(await readPluginStateSnapshot(ctx, 'session-a')).toBe('')

      await registry.start({ sessionId: 'session-a' })
      expect(await readPluginStateSnapshot(ctx, 'session-a')).toContain('"active":true')
      await pluginFiber.dispose()
      expect(await readPluginStateSnapshot(ctx, 'session-a')).toBe('')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps avenlo-voice plugin compatible when pluginState is absent and wires it automatically when present', async () => {
    expect(liveVoicePlugin.inject).not.toContain('pluginState')
    const clearSpy = vi.fn()
    const writeSpy = vi.fn()
    const registerSpy = vi.fn(() => ({
      write: writeSpy,
      read: () => undefined,
      clear: clearSpy,
    }))
    const fakeAgent = createFakeAgent(new Context(), 'session-host')
    const { provider } = createFakeAliyunProvider()
    const registry = new LiveCallRegistry(
      () => fakeAgent.agent,
      { aliyun: provider, pluginState: { register: registerSpy } },
    )
    const call = await registry.start({ sessionId: 'session-host' })
    expect(registerSpy).toHaveBeenCalledWith('avenlo-voice', {
      scope: { kind: 'session', id: SessionId('session-host') },
      maxBytes: 4096,
    })
    expect(writeSpy).toHaveBeenCalledWith({
      active: true,
      provider: 'aliyun',
      phase: 'connecting',
      sessionId: 'session-host',
    })
    await call.close()
    expect(clearSpy).toHaveBeenCalledTimes(1)
  })
})
