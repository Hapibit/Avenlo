import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { registerVoiceHangupTool, VOICE_HANGUP_TOOL_NAME, VoiceHangupCoordinator } from '../src/hangup-tool.js'
import { ALIYUN_VOICE_END_CALL_TOOL, buildAliyunSessionUpdate } from '../src/aliyun/protocol.js'

describe('voice auto-hangup tool & coordinator', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('waits for assistant turn and farewell playback drain before closing the call', () => {
    vi.useFakeTimers()
    const onHangup = vi.fn()
    const coord = new VoiceHangupCoordinator({
      onHangup,
      postDrainDelayMs: 200,
      silentTurnDelayMs: 250,
      toolMaxWaitMs: 5_000,
      omniMaxWaitMs: 3_000,
    })

    coord.requestFromTool({ immediate: false })
    expect(coord.isPending()).toBe(true)
    vi.advanceTimersByTime(1_000)
    expect(onHangup).not.toHaveBeenCalled()

    // Turn finishes with active TTS audio: still waits for audio drain!
    coord.onTurnCompleted(true)
    vi.advanceTimersByTime(500)
    expect(onHangup).not.toHaveBeenCalled()

    // Audio finishes draining -> closes after natural 200ms tail.
    coord.onPlaybackDrained(false)
    vi.advanceTimersByTime(199)
    expect(onHangup).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(onHangup).toHaveBeenCalledTimes(1)
    expect(coord.isPending()).toBe(false)
  })

  it('hangs up promptly when immediate=true or when Omni calls voice_end_call without audio', () => {
    vi.useFakeTimers()
    const onHangup1 = vi.fn()
    const immediateCoord = new VoiceHangupCoordinator({ onHangup: onHangup1, immediateDelayMs: 100 })
    immediateCoord.requestFromTool({ immediate: true })
    vi.advanceTimersByTime(100)
    expect(onHangup1).toHaveBeenCalledTimes(1)

    const onHangup2 = vi.fn()
    const omniCoord = new VoiceHangupCoordinator({ onHangup: onHangup2, omniSilentDelayMs: 300 })
    omniCoord.requestFromOmni()
    omniCoord.onOmniResponseDone(false)
    vi.advanceTimersByTime(300)
    expect(onHangup2).toHaveBeenCalledTimes(1)
  })

  it('registers avenlo_voice_hangup on root agent, guards subagents/inactive calls, and exposes voice_end_call in Aliyun session.update', async () => {
    const registered = new Map<string, Record<string, unknown>>()
    const rootId = SessionId('voice-hangup-root')
    const fakeAgent = {
      session: { id: rootId, header: { origin: 'user' } },
      ctx: {
        get: (key: string) => key === 'tools'
          ? {
            register: (def: Record<string, unknown>) => {
              registered.set(String(def.name), def)
              return () => { registered.delete(String(def.name)) }
            },
          }
          : undefined,
      },
    } as never

    let active = true
    const reqSpy = vi.fn()
    const dispose = registerVoiceHangupTool({
      agent: fakeAgent,
      isCallActive: () => active,
      requestHangup: reqSpy,
    })

    const tool = registered.get(VOICE_HANGUP_TOOL_NAME) as {
      timeoutMs?: number
      execute(args: unknown, exec: { agent: unknown; signal?: AbortSignal }): Promise<{ result: string }>
    }
    expect(tool).toBeDefined()
    expect(tool.timeoutMs).toBe(10_000)

    // Aborted exec.signal must abort cleanly before hanging up.
    const aborted = new AbortController()
    aborted.abort(new Error('user cancelled'))
    await expect(
      tool.execute({ reason: 'farewell' }, { agent: fakeAgent, signal: aborted.signal }),
    ).rejects.toThrow(/user cancelled/)
    expect(reqSpy).not.toHaveBeenCalled()

    // Reject unexpected non-object, unknown-key, non-string reason, and non-boolean immediate payloads cleanly.
    for (const badArgs of [null, 'farewell', ['farewell'], { unknown: true }, { reason: 123 }, { immediate: 'true' }]) {
      await expect(
        tool.execute(badArgs, { agent: fakeAgent, signal: new AbortController().signal }),
      ).rejects.toThrow(/avenlo_voice_hangup/)
    }
    expect(reqSpy).not.toHaveBeenCalled()

    // Subagent cannot hang up root call.
    await expect(
      tool.execute({}, { agent: { session: { id: rootId, header: { origin: 'subagent' } } } }),
    ).rejects.toThrow(/根会话/)
    expect(reqSpy).not.toHaveBeenCalled()

    // Root agent schedules graceful hangup (and truncates long surrogate-pair reason cleanly).
    const emojiReason = `${'a'.repeat(119)}👋extra`
    const emojiRes = await tool.execute(
      { reason: emojiReason, immediate: false },
      { agent: fakeAgent, signal: new AbortController().signal },
    )
    const parsedEmoji = JSON.parse(emojiRes.result) as { reason: string }
    expect(parsedEmoji.reason).toBe(`${'a'.repeat(119)}👋`)

    const res = await tool.execute({ reason: 'farewell', immediate: false }, { agent: fakeAgent })
    expect(JSON.parse(res.result)).toMatchObject({ ok: true, scheduled: true, mode: 'after_farewell', reason: 'farewell' })
    expect(reqSpy).toHaveBeenCalledWith({ reason: 'farewell', immediate: false })

    // Inactive call reports no_active_call gracefully.
    active = false
    const inactiveRes = await tool.execute({}, { agent: fakeAgent })
    expect(JSON.parse(inactiveRes.result)).toMatchObject({ ok: false, reason: 'no_active_call' })

    dispose()
    expect(registered.has(VOICE_HANGUP_TOOL_NAME)).toBe(false)

    // Aliyun session.update includes voice_end_call for both normal and Skydive calls.
    const normalTools = (buildAliyunSessionUpdate({ instructions: 'hi' }).session as { tools: Array<{ function: { name: string } }> }).tools
    expect(normalTools.map(t => t.function.name)).toContain(ALIYUN_VOICE_END_CALL_TOOL)
  })

  it('registers avenlo_voice_hangup statically on chat and super-agent root agents only (never standard, minimal, or subagents) via apply()', async () => {
    const { Context } = await import('@deepseek-ai/cordis')
    const voicePlugin = await import('../src/index.js')
    const ctx = new Context()
    const registered = new Map<string, Map<string, Record<string, unknown>>>()
    const listeners = new Map<string, Array<(payload: unknown) => void>>()
    const makeAgent = (
      id: string,
      preset: 'chat' | 'super-agent' | 'standard' | 'minimal' | undefined,
      origin: 'user' | 'subagent' = 'user',
    ) => {
      const bag = new Map<string, Record<string, unknown>>()
      registered.set(id, bag)
      return {
        id,
        session: { id: SessionId(id), header: { origin, ...(preset === undefined ? {} : { agentPreset: preset }) } },
        ctx: {
          get: (key: string) => key === 'tools'
            ? {
              register: (def: Record<string, unknown>) => {
                bag.set(String(def.name), def)
                return () => { bag.delete(String(def.name)) }
              },
            }
            : undefined,
        },
      }
    }
    const existingChat = makeAgent('existing-chat', 'chat')
    const existingSuper = makeAgent('existing-super-agent', 'super-agent')
    const existingStandard = makeAgent('existing-standard', 'standard')
    const existingMinimal = makeAgent('existing-minimal', 'minimal')
    const fakeCtx = Object.assign(ctx, {
      http: {
        get: () => () => {},
        post: () => () => {},
        delete: () => () => {},
        ws: () => () => {},
      },
      commands: { register: () => () => {} },
      agents: { list: () => [existingChat, existingSuper, existingStandard, existingMinimal], get: () => undefined },
      on: (event: string, fn: (payload: unknown) => void) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
        return () => {}
      },
    })
    voicePlugin.apply(fakeCtx, {})
    try {
      expect(registered.get('existing-chat')?.has(VOICE_HANGUP_TOOL_NAME)).toBe(true)
      expect(registered.get('existing-super-agent')?.has(VOICE_HANGUP_TOOL_NAME)).toBe(true)
      expect(registered.get('existing-standard')?.has(VOICE_HANGUP_TOOL_NAME)).toBe(false)
      expect(registered.get('existing-minimal')?.has(VOICE_HANGUP_TOOL_NAME)).toBe(false)

      const lateChat = makeAgent('late-chat', 'chat')
      const lateSuper = makeAgent('late-super-agent', 'super-agent')
      const lateStandard = makeAgent('late-standard', 'standard')
      const lateMinimal = makeAgent('late-minimal', 'minimal')
      const lateSubagent = makeAgent('late-subagent', 'chat', 'subagent')
      const lateSuperSubagent = makeAgent('late-super-subagent', 'super-agent', 'subagent')
      for (const fn of listeners.get('agent/created') ?? []) {
        fn({ agent: lateChat })
        fn({ agent: lateSuper })
        fn({ agent: lateStandard })
        fn({ agent: lateMinimal })
        fn({ agent: lateSubagent })
        fn({ agent: lateSuperSubagent })
      }
      expect(registered.get('late-chat')?.has(VOICE_HANGUP_TOOL_NAME)).toBe(true)
      expect(registered.get('late-super-agent')?.has(VOICE_HANGUP_TOOL_NAME)).toBe(true)
      expect(registered.get('late-standard')?.has(VOICE_HANGUP_TOOL_NAME)).toBe(false)
      expect(registered.get('late-minimal')?.has(VOICE_HANGUP_TOOL_NAME)).toBe(false)
      expect(registered.get('late-subagent')?.has(VOICE_HANGUP_TOOL_NAME)).toBe(false)
      expect(registered.get('late-super-subagent')?.has(VOICE_HANGUP_TOOL_NAME)).toBe(false)

      // Calling hangup while no call is active returns no_active_call without mutating tools.
      const tool = registered.get('late-super-agent')?.get(VOICE_HANGUP_TOOL_NAME) as {
        execute(args: unknown, exec: { agent: unknown }): Promise<{ result: string }>
      }
      const res = await tool.execute({}, { agent: lateSuper })
      expect(JSON.parse(res.result)).toMatchObject({ ok: false, reason: 'no_active_call' })
      expect(registered.get('late-super-agent')?.has(VOICE_HANGUP_TOOL_NAME)).toBe(true)

      for (const fn of listeners.get('agent/disposed') ?? []) {
        fn({ agent: lateChat })
        fn({ agent: lateSuper })
      }
      expect(registered.get('late-chat')?.has(VOICE_HANGUP_TOOL_NAME)).toBe(false)
      expect(registered.get('late-super-agent')?.has(VOICE_HANGUP_TOOL_NAME)).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
