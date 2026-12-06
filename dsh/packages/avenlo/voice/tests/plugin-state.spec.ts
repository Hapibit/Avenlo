import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { Session, SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import SystemPrompt, { renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import { LiveCallRegistry } from '../src/controller.ts'
import * as liveVoicePlugin from '../src/index.ts'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.ts'
import { createTestAgent } from './test-doubles.ts'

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
    id: SessionId(sessionId),
    ctx,
    session: Session.create(SessionId(sessionId)),
  } as Agent)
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
  it('registers bounded session-scoped state across phase transitions and clears + disposes on call close', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt, { includeRuntimeContext: false })
    await ctx.plugin(PluginState)
    try {
      const registerSpy = vi.spyOn(ctx.pluginState, 'register')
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

      const connectingSnap = await readPluginStateSnapshot(ctx, 'session-a')
      expect(connectingSnap).toContain('"domain":"avenlo-voice"')
      expect(connectingSnap).toContain('"active":true')
      expect(connectingSnap).toContain('"provider":"aliyun"')
      expect(connectingSnap).toContain('"phase":"connecting"')
      expect(connectingSnap).toContain('"sessionId":"session-a"')
      // Session-scoped domain must never leak into another session's snapshot.
      expect(await readPluginStateSnapshot(ctx, 'session-b')).toBe('')

      getEvents()?.onEvent({ type: 'session.started', session: { id: 'live-1' } })
      expect(await readPluginStateSnapshot(ctx, 'session-a')).toContain('"phase":"listening"')

      getEvents()?.onEvent({
        type: 'delegation.created',
        item: { type: 'delegation', target: 'client', id: 'del-1', content: [{ type: 'input_text', text: 'check build' }] },
      })
      const sentMessage = sessionA.followup.mock.calls[0]?.[0]
      if (!sentMessage) throw new Error('expected delegation followup')
      sessionA.claim(sentMessage, 1)
      expect(await readPluginStateSnapshot(ctx, 'session-a')).toContain('"phase":"working"')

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
      expect(await readPluginStateSnapshot(ctx, 'session-a')).toContain('"phase":"listening"')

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
    await ctx.plugin(SystemPrompt, { includeRuntimeContext: false })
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
