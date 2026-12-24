import type { Agent } from '@deepseek-ai/dsh-agent'
import { describe, expect, it, vi } from 'vitest'
import { summarizeSessionUpdatedConfig } from '../src/aliyun/client-wire-helpers.ts'
import { AliyunWebRtcSession } from '../src/aliyun/webrtc.ts'
import { LiveCallRegistry } from '../src/controller.js'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.ts'

const flush = async (): Promise<void> => {
  await Promise.resolve()
  await new Promise<void>(resolve => setImmediate(resolve))
}

function makeFakeAgent(id: string) {
  const followup = vi.fn()
  const steer = vi.fn()
  const agent: Agent = {
    id,
    status: 'idle',
    ctx: { get: () => undefined, on: () => () => {}, emit: vi.fn() },
    session: { id, events: [], append: vi.fn() },
    inbox: { nextTurn: [], nextStep: [], remove: vi.fn() },
    followup,
    steer,
  } as never
  return { agent, followup, steer }
}

describe('Skydive voice pipeline hardening (kept invariants)', () => {
  it('A6a: rejects late ASR #1 when newer #2 is still unresolved, but accepts #1 if #2 resolves to empty noise', async () => {
    const built = makeFakeAgent('skydive-a6a-session')
    let events!: VoiceProviderEvents
    const provider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: false,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, nextEvents) => {
        events = nextEvents
        return {
          kind: 'aliyun',
          callId: 'call-a6a',
          transport: 'aliyun-websocket',
          sessionOwned: false,
          connect: async () => { events.onEvent({ type: 'session.started', session: { id: 'call-a6a' } }) },
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, turnSettleMs: 0 })
    const call = await registry.start({ sessionId: 'skydive-a6a-session', skydive: true })
    try {
      events.onEvent({ type: 'user.speech.started', itemId: 'utt-1' })
      events.onEvent({ type: 'user.speech.started', itemId: 'utt-2' })
      events.onFinalTranscript?.('utt-1', '打开浏览器')
      await flush()
      expect(built.followup).not.toHaveBeenCalled()

      events.onFinalTranscript?.('utt-2', '打开记事本')
      await events.onSkydiveToolCall?.({ callId: 'tc-2', name: 'voice_delegate_task', args: '{"text":"打开记事本"}', speechItemId: 'utt-2' })
      await flush()
      expect(built.followup).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(built.followup.mock.calls[0])).toContain('打开记事本')

      events.onEvent({ type: 'user.speech.started', itemId: 'utt-3' })
      events.onEvent({ type: 'user.speech.started', itemId: 'noise-4' })
      events.onFinalTranscript?.('noise-4', '')
      events.onFinalTranscript?.('utt-3', '打开计算器')
      await events.onSkydiveToolCall?.({ callId: 'tc-3', name: 'voice_delegate_task', args: '{"text":"打开计算器"}', speechItemId: 'utt-3' })
      await flush()
      expect(built.followup).toHaveBeenCalledTimes(2)
      expect(JSON.stringify(built.followup.mock.calls[1])).toContain('打开计算器')
    } finally {
      await call.close()
    }
  })

  it('sends response.cancel immediately on WebRTC speech_started when an active response exists', async () => {
    const sent: Record<string, unknown>[] = []
    const session = new AliyunWebRtcSession(
      { apiKey: 'test-key', baseUrl: 'https://dashscope.aliyuncs.com', model: 'qwen3.8-omni-flash-realtime' },
      'https://dashscope.aliyuncs.com/api/v1/webrtc/realtime',
      'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n',
      {
        sessionId: 's1',
        realtimeSessionId: 'rt-cancel',
        voice: 'Cherry',
        instructions: 'test',
        skydive: true,
        signal: new AbortController().signal,
      },
      { onEvent: vi.fn(), onClose: vi.fn() },
    )
    session.attachWebRtcSender((payload) => { sent.push(payload) })
    session.handleWebRtcOpen()
    session.handleWebRtcEvent({ type: 'session.updated', session: { id: 'rt-cancel' } })
    session.handleWebRtcEvent({ type: 'response.created', response: { id: 'resp-active-1' } })
    sent.length = 0

    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_started', item_id: 'item-barge' })
    expect(sent.some(frame => frame.type === 'response.cancel' && frame.response_id === 'resp-active-1')).toBe(true)
    await session.close()
  })

  it('summarizeSessionUpdatedConfig reports accepted semantic_vad_ec vs server downgrade', () => {
    expect(summarizeSessionUpdatedConfig({
      session: { turn_detection: { type: 'semantic_vad_ec', silence_duration_ms: 500, threshold: 0.45 } },
    })).toEqual({
      vadType: 'semantic_vad_ec',
      silenceDurationMs: 500,
      threshold: 0.45,
      downgradedFromEc: false,
    })
    expect(summarizeSessionUpdatedConfig({
      session: { turn_detection: { type: 'server_vad', silence_duration_ms: 800 } },
    })).toEqual({
      vadType: 'server_vad',
      silenceDurationMs: 800,
      downgradedFromEc: true,
    })
  })
})
