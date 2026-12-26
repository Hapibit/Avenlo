import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildAliyunSessionUpdate } from '../src/aliyun/protocol.js'
import { LiveCallRegistry } from '../src/controller.js'
import { renderLiveInstructions } from '../src/prompts.js'
import type { VoiceProvider, VoiceProviderEvents, VoiceProviderSession } from '../src/provider/types.js'
import {
  classifySkydiveInstantKeyOrScroll,
  executeSkydiveVoiceReflex,
} from '../src/skydive-reflex.js'
import { UtteranceLifecycleMachine } from '../src/utterance-lifecycle.js'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Skydive mid-task interrupt, VAD noise grace, and LLM-native routing fixes', () => {
  it('ignores noise partials in promoteToAsrPartial and tracks speech order cleanly without freezing', () => {
    const machine = new UtteranceLifecycleMachine()
    machine.recordSpeechOrder('utt-cough')
    machine.promoteToAsrPartial('utt-cough', '嗯')
    expect(machine.state).toMatchObject({ phase: 'idle' })

    machine.recordSpeechOrder('utt-cmd')
    machine.promoteToAsrPartial('utt-cmd', '打开浏览器')
    expect(machine.state).toMatchObject({ phase: 'asr_partial', utteranceId: 'utt-cmd', text: '打开浏览器' })
    expect(machine.claimDispatch('utt-cmd', 1, 'local_reflex')).toBe(true)
    machine.resetForInvalidation('utt-mute')
    expect(machine.state).toMatchObject({ phase: 'idle' })
  })

  it('keeps active skydiveCommand intact on ambient VAD noise, greetings, and directional reflexes, unfreezes on confirmed speech, and retires on explicit pause/stop', async () => {
    vi.useFakeTimers()
    const hostCtx = new Context()
    const freezeDispatch = vi.fn(() => true)
    const resumeDispatch = vi.fn(() => true)
    const interruptForRedirect = vi.fn(() => true)
    const dispatchSkydiveReflexKey = vi.fn(async () => ({ handled: true, fastKeyboard: true }))
    const handleSkydivePlayControl = vi.fn(() => ({ handled: true, phase: 'paused_for_human', gear: 'fast', spokenAck: '已暂停，你来操作。' }))
    hostCtx.provide('avenloDesktopPulse' as never, {
      current: () => ({ enabled: true, category: 'desktop', paused: false, continuousCategoryMs: 0 }),
      freezeDispatch,
      resumeDispatch,
      interruptForRedirect,
      dispatchSkydiveReflexKey,
      handleSkydivePlayControl,
      prewarmSkydivePerception: vi.fn(),
      releaseSkydiveLease: vi.fn(),
    } as never)

    let providerEvents!: VoiceProviderEvents
    const providerSession: VoiceProviderSession = {
      callId: 'call-interrupt-guard',
      kind: 'aliyun',
      transport: 'aliyun-websocket',
      connect: vi.fn(async () => {}),
      send: vi.fn(async () => {}),
      sendAudio: vi.fn(async () => {}),
      cancelSpeech: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    }
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, events) => {
        providerEvents = events
        return providerSession
      },
    }
    const agentCtx = new Context()
    const fakeAgent = {
      ctx: agentCtx,
      status: 'idle' as const,
      session: { id: 'sess-voice-guard', append: vi.fn() },
      inbox: { remove: vi.fn() },
      followup: vi.fn(),
      steer: vi.fn(),
    }
    const registry = new LiveCallRegistry(() => fakeAgent as never, {
      ctx: hostCtx,
      aliyun: provider,
      turnSettleMs: 0,
    })
    const call = await registry.start({ sessionId: 'sess-voice-guard', skydive: true })
    try {
      // 1. Start a live Skydive command admitted via Omni voice_delegate_task.
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 'u-1' })
      providerEvents.onFinalTranscript?.('u-1', '打开浏览器')
      await providerEvents.onSkydiveToolCall?.({ callId: 'tc-1', name: 'voice_delegate_task', args: '{"text":"打开浏览器"}', speechItemId: 'u-1' })
      await vi.waitFor(() => { expect(fakeAgent.followup).toHaveBeenCalledTimes(1) })
      const dispatchedMessageId = (fakeAgent.followup.mock.calls[0]?.[0] as { id: string }).id
      expect(registry.currentSkydiveInstruction('sess-voice-guard', dispatchedMessageId)).toBe('打开浏览器')

      // 2. Raw VAD onset followed by noise at 900ms must NOT retire skydiveCommand.
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 'u-noise' })
      vi.advanceTimersByTime(900)
      providerEvents.onFinalTranscript?.('u-noise', '嗯')
      expect(registry.currentSkydiveInstruction('sess-voice-guard', dispatchedMessageId)).toBe('打开浏览器')

      // 3. Greeting ("在吗") must NOT retire active skydiveCommand.
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 'u-greet' })
      providerEvents.onFinalTranscript?.('u-greet', '在吗')
      expect(registry.currentSkydiveInstruction('sess-voice-guard', dispatchedMessageId)).toBe('打开浏览器')

      // 4. Omni desktop_quick_action ("上") executes WITHOUT freezing or retiring skydiveCommand.
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 'u-up' })
      providerEvents.onFinalTranscript?.('u-up', '上')
      await providerEvents.onSkydiveToolCall?.({ callId: 'tc-up', name: 'desktop_quick_action', args: '{"action":"key","key":"ArrowUp"}', speechItemId: 'u-up' })
      await vi.waitFor(() => { expect(dispatchSkydiveReflexKey).toHaveBeenCalledTimes(1) })
      expect(freezeDispatch).not.toHaveBeenCalled()
      expect(resumeDispatch).not.toHaveBeenCalled()
      expect(registry.currentSkydiveInstruction('sess-voice-guard', dispatchedMessageId)).toBe('打开浏览器')

      // 5. Explicit "暂停" DOES retire skydiveCommand.
      providerEvents.onEvent({ type: 'user.speech.started', itemId: 'u-pause' })
      providerEvents.onFinalTranscript?.('u-pause', '暂停')
      expect(registry.currentSkydiveInstruction('sess-voice-guard', dispatchedMessageId)).toBeUndefined()
    } finally {
      await call.close()
      await hostCtx.fiber.dispose()
      await agentCtx.fiber.dispose()
    }
  })

  it('delegates requires_control_review reflex denials cleanly and keeps minimal KEY_REFLEX_RULES', async () => {
    expect(classifySkydiveInstantKeyOrScroll('上')).toEqual({ kind: 'key', key: 'ArrowUp', label: '上' })
    expect(classifySkydiveInstantKeyOrScroll('往左')).toEqual({ kind: 'key', key: 'ArrowLeft', label: '左' })
    expect(classifySkydiveInstantKeyOrScroll('第一个动作向上')).toBeUndefined()

    const hostCtx = new Context()
    hostCtx.provide('avenloDesktopPulse' as never, {
      dispatchSkydiveReflexKey: vi.fn(async () => ({ handled: false, reason: 'requires_control_review' })),
    } as never)
    try {
      expect(await executeSkydiveVoiceReflex(hostCtx, 'sess-cf', { kind: 'key', key: 'ArrowUp', label: '上' })).toEqual({ kind: 'escalated' })
    } finally {
      await hostCtx.fiber.dispose()
    }
  })

  it('exposes desktop_quick_action and voice_delegate_task in Omni-led Skydive prompts & WebRTC tool schema (no skydive_fast_action)', () => {
    const prompt = renderLiveInstructions('', { skydive: true, shareScreen: true })
    expect(prompt).not.toContain('skydive_fast_action')
    expect(prompt).not.toContain('primary desktop controller')
    expect(prompt).toContain('voice_delegate_task')
    expect(prompt).toContain('desktop_quick_action')

    const update = buildAliyunSessionUpdate({
      skydive: true,
      webrtc: true,
      webrtcVideo: true,
      instructions: prompt,
    })
    const tools = ((update.session as Record<string, unknown>).tools as Array<{ function: { name: string } }>)
    expect(tools.map(t => t.function.name)).toEqual(['voice_delegate_task', 'desktop_quick_action', 'voice_end_call'])
  })
})
