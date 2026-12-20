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
      execute(args: unknown, exec: { agent: unknown }): Promise<{ result: string }>
    }
    expect(tool).toBeDefined()

    // Subagent cannot hang up root call.
    await expect(
      tool.execute({}, { agent: { session: { id: rootId, header: { origin: 'subagent' } } } }),
    ).rejects.toThrow(/根会话/)
    expect(reqSpy).not.toHaveBeenCalled()

    // Root agent schedules graceful hangup.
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
})
