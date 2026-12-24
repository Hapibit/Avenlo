import { EventEmitter } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AliyunVoiceProvider } from '../src/aliyun/client.js'
import { AliyunWebRtcSession } from '../src/aliyun/webrtc.js'
import { classifyVoiceUtterance } from '../src/controller-helpers.js'
import { LiveCallRegistry } from '../src/controller.js'
import { renderLiveInstructions } from '../src/prompts.js'
import { isLikelySkydiveNoiseTranscript } from '../src/transcript-filter.js'
import { createTestAgent } from './test-doubles.js'

const SAMPLE_OFFER = [
  'v=0',
  'o=- 1 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=rtpmap:111 opus/48000/2',
  'm=video 9 UDP/TLS/RTP/SAVPF 102',
  'a=rtpmap:102 H264/90000',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'a=sctp-port:5000',
  '',
].join('\r\n')

const SAMPLE_ANSWER = [
  'v=0',
  'o=- 2 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=rtpmap:111 opus/48000/2',
  'm=video 9 UDP/TLS/RTP/SAVPF 102',
  'a=rtpmap:102 H264/90000',
  '',
].join('\r\n')

class FakeBridgeSocket extends EventEmitter {
  readyState = 1
  readonly sent: Record<string, unknown>[] = []

  send(data: string): void { this.sent.push(JSON.parse(data) as Record<string, unknown>) }
  close(): void { this.readyState = 3; this.emit('close') }
  emitClientJson(payload: Record<string, unknown>): void { this.emit('message', JSON.stringify(payload), false) }
}

const fakeSdpFetch: typeof fetch = async () => new Response(SAMPLE_ANSWER, {
  status: 201,
  headers: { 'content-type': 'application/sdp' },
})

function findSentPayloads(socket: FakeBridgeSocket, type: string): Record<string, unknown>[] {
  return socket.sent
    .filter(entry => entry.type === 'webrtc-send')
    .map(entry => entry.payload as Record<string, unknown>)
    .filter(payload => payload?.type === type)
}

describe('Root-cause Voice & WebRTC fixes (kept invariants)', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  it('cancels unsolicited WebRTC assistant RTP and clears audio barrier on mute/unmute', async () => {
    const built = createTestAgent('sess-voice-rc-1')
    const hostCtx = new Context()
    cleanups.push(() => hostCtx.fiber.dispose())
    const provider = new AliyunVoiceProvider(
      async () => ({
        apiKey: 'sk-test-webrtc',
        baseUrl: 'http://127.0.0.1:9999/api-ws/v1/realtime',
        model: 'qwen3-omni-flash-realtime',
        workspaceId: 'ws-test',
      }),
      { allowLoopback: true, fetchImpl: fakeSdpFetch },
    )
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, ctx: hostCtx })
    const handle = await registry.start({
      sessionId: 'sess-voice-rc-1',
      voice: 'Cherry',
      skydive: true,
      shareScreen: true,
      transport: 'aliyun-webrtc',
      offerSdp: SAMPLE_OFFER,
    })
    cleanups.push(() => handle.close())
    const bridge = new FakeBridgeSocket()
    await handle.attachAudio?.(bridge as never)
    bridge.emitClientJson({ type: 'webrtc-open' })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'session.updated' } })

    const beforeCancels = findSentPayloads(bridge, 'response.cancel').length
    // Unsolicited assistant output before any user speech_stopped must be cancelled immediately.
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-unsolicited' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.audio_transcript.delta', response_id: 'resp-unsolicited', delta: '我已经帮你点好了' },
    })
    await Promise.resolve()
    expect(findSentPayloads(bridge, 'response.cancel').length).toBeGreaterThan(beforeCancels)

    bridge.emitClientJson({ type: 'skydive-input', muted: true })
    bridge.emitClientJson({ type: 'skydive-input', muted: false })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-unmute' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-unmute' } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-unmute', transcript: '点一下左下角按钮' },
    })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-unmute' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.function_call_arguments.done', response_id: 'resp-unmute', call_id: 'fc-unmute', name: 'voice_delegate_task', arguments: '{"text":"点按钮"}' },
    })
    await vi.waitFor(() => { expect(built.followup).toHaveBeenCalledTimes(1) })

    // Delegation concludes right before a late cough final arrives: explicit delegation grant must NOT be revoked/cancelled.
    const delMsg = built.followup.mock.calls[0]?.[0]
    if (!delMsg) throw new Error('expected delegation followup message')
    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: delMsg, turn: 1 })
    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(1),
      time: 1,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'text', text: '左下角按钮已点击完成。' }],
          source: { provider: 'mock', model: 'mock' },
        }),
      },
    })
    built.ctx.emit('session/event', built.session, {
      type: 'turn/end',
      seq: SessionSeq(2),
      time: 2,
      data: { turn: 1, reason: { kind: 'completed' } },
    })
    await new Promise(resolve => setTimeout(resolve, 15))
    const cancelsBeforeDelCough = findSentPayloads(bridge, 'response.cancel').length
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-del-cough', transcript: '嗯' },
    })
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(findSentPayloads(bridge, 'response.cancel').length).toBe(cancelsBeforeDelCough)

    // Noise speech_started -> speech_stopped -> noise/empty final MUST revoke speculative Omni grant and cancel unsolicited WebRTC RTP.
    const cancelsBeforeNoise = findSentPayloads(bridge, 'response.cancel').length
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-cough' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-cough' } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-cough', transcript: '嗯' },
    })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-noise' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.audio_transcript.delta', response_id: 'resp-noise', delta: '请问有什么需要？' },
    })
    await vi.waitFor(() => {
      expect(findSentPayloads(bridge, 'response.cancel').length).toBeGreaterThan(cancelsBeforeNoise)
    })

    // Noise final arriving while hangup is pending must NOT cancel farewell playback.
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-bye' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-bye' } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-bye', transcript: '好了，拜拜' },
    })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-end-bye' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        response_id: 'resp-end-bye',
        call_id: 'fc-end-bye',
        name: 'voice_end_call',
        arguments: '{"reason":"user_said_bye"}',
      },
    })
    await vi.waitFor(() => {
      expect(bridge.sent.some(
        entry => entry.type === 'webrtc-send'
          && (entry.payload as Record<string, unknown>)?.type === 'conversation.item.create'
          && ((entry.payload as Record<string, unknown>)?.item as Record<string, unknown>)?.call_id === 'fc-end-bye'
          && ((entry.payload as Record<string, unknown>)?.item as Record<string, unknown>)?.output === '{"status":"hanging_up"}',
      )).toBe(true)
    })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-late-cough' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-late-cough' } })
    const cancelsBeforeHangupNoise = findSentPayloads(bridge, 'response.cancel').length
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-late-cough', transcript: '嗯' },
    })
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(findSentPayloads(bridge, 'response.cancel').length).toBe(cancelsBeforeHangupNoise)
  })

  it('queues WebRTC tool-continuation response.create while busy and degrades outbound failure to warn-only without fatal error', async () => {
    const errors: string[] = []
    const session = new AliyunWebRtcSession(
      { apiKey: 'sk-test', baseUrl: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime', model: 'qwen3-omni-flash-realtime' },
      'https://dashscope.aliyuncs.com/api/v1/realtime',
      SAMPLE_OFFER,
      {
        realtimeSessionId: 'call-rtc-cont',
        sessionId: 'sess-rtc-cont',
        voice: 'Cherry',
        instructions: 'Skydive',
        skydive: true,
        signal: new AbortController().signal,
      },
      {
        onEvent: (ev) => { if (ev.type === 'error') errors.push(ev.message) },
        onClose: () => {},
        onSkydiveToolCall: async () => ({ output: '{"status":"rejected","reason":"unsafe_or_invalid"}', continue: true }),
      },
      { fetchImpl: fakeSdpFetch },
    )
    await session.connect()
    cleanups.push(() => session.close())
    const sent: Record<string, unknown>[] = []
    let failOutputOnce = false
    session.attachWebRtcSender((payload) => {
      if (failOutputOnce && payload.type === 'conversation.item.create') {
        failOutputOnce = false
        throw new Error('transient_dc_stall')
      }
      sent.push(payload)
    })
    session.handleWebRtcOpen()

    // 1. Busy response: tool continuation queues response.create and flushes on response.done (never premature).
    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_started', item_id: 'u-rtc-1' })
    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-rtc-1' })
    session.handleWebRtcEvent({ type: 'response.created', response: { id: 'resp-rtc-1' } })
    const createsBefore = sent.filter(p => p.type === 'response.create').length
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-rtc-1',
      call_id: 'fc-rtc-1',
      name: 'desktop_quick_action',
      arguments: '{"action":"click","name":"发送"}',
    })
    await vi.waitFor(() => {
      expect(sent.some(p => p.type === 'conversation.item.create' && (p.item as Record<string, unknown>)?.call_id === 'fc-rtc-1')).toBe(true)
    })
    expect(sent.filter(p => p.type === 'response.create').length).toBe(createsBefore)
    session.handleWebRtcEvent({ type: 'response.done', response: { id: 'resp-rtc-1', status: 'completed' } })
    expect(sent.filter(p => p.type === 'response.create').length).toBe(createsBefore + 1)

    // 2. Transient outbound failure leaving pending queue must warn-only on requestResponseCreate (0 fatal errors).
    session.handleWebRtcEvent({ type: 'response.done', response: { id: 'resp-rtc-cont', status: 'completed' } })
    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_started', item_id: 'u-rtc-2' })
    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-rtc-2' })
    failOutputOnce = true
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done',
      call_id: 'fc-rtc-2',
      name: 'desktop_quick_action',
      arguments: '{"action":"click","name":"发送"}',
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(errors).toEqual([])
  })

  it('preserves outbound FIFO/rollback and resolves voice_end_call when .done omits tool name', async () => {
    const errors: string[] = []
    const endCalls: Array<{ callId: string; reason?: string }> = []
    const session = new AliyunWebRtcSession(
      { apiKey: 'sk-test', baseUrl: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime', model: 'qwen3-omni-flash-realtime' },
      'https://dashscope.aliyuncs.com/api/v1/realtime',
      SAMPLE_OFFER,
      { realtimeSessionId: 'call-fifo', sessionId: 'sess-fifo', voice: 'Cherry', instructions: '', signal: new AbortController().signal },
      {
        onEvent: (ev) => { if (ev.type === 'error') errors.push(ev.message) },
        onClose: () => {},
        onEndCallRequested: (callId, reason) => { endCalls.push({ callId, ...(reason === undefined ? {} : { reason }) }) },
      },
      { fetchImpl: fakeSdpFetch },
    )
    await session.connect()
    cleanups.push(() => session.close())

    await session.send({ type: 'delegation.context.append', delegation_item_id: 'd1', channel: 'commentary', content: [{ type: 'input_text', text: 'ORDER_A' }] })
    await session.send({ type: 'delegation.context.append', delegation_item_id: 'd2', channel: 'commentary', content: [{ type: 'input_text', text: 'ORDER_B' }] })
    const sent: Record<string, unknown>[] = []
    let failNext = true
    session.attachWebRtcSender((payload) => {
      if (failNext) { failNext = false; throw new Error('transient_send_error') }
      sent.push(payload)
    })
    session.handleWebRtcOpen()
    session.handleWebRtcOpen()
    const texts = sent.filter(p => p.type === 'conversation.item.create').map(p => JSON.stringify(p))
    expect(texts.findIndex(t => t.includes('ORDER_A'))).toBeGreaterThanOrEqual(0)
    expect(texts.findIndex(t => t.includes('ORDER_B'))).toBeGreaterThan(texts.findIndex(t => t.includes('ORDER_A')))

    failNext = true
    await session.send({ type: 'session.context.append', channel: 'speakable', content: [{ type: 'input_text', text: 'fail-ack' }] })
    expect(errors.length).toBeGreaterThanOrEqual(1)
    const beforeCreates = sent.filter(p => p.type === 'response.create').length
    await session.send({ type: 'session.context.append', channel: 'speakable', content: [{ type: 'input_text', text: 'next-ack' }] })
    expect(sent.filter(p => p.type === 'response.create').length).toBe(beforeCreates + 1)

    // Without verified hangup ASR, voice_end_call MUST be rejected with no_hangup_intent and continue=true.
    session.handleWebRtcEvent({ type: 'response.created', response: { id: 'resp-end-unverified' } })
    session.handleWebRtcEvent({
      type: 'response.output_item.added',
      response_id: 'resp-end-unverified',
      item: { id: 'out-end-bad', type: 'function_call', call_id: 'call-end-bad', name: 'voice_end_call' },
    })
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-end-unverified',
      item_id: 'out-end-bad',
      call_id: 'call-end-bad',
      arguments: JSON.stringify({ reason: 'hallucinated' }),
    })
    expect(endCalls).toEqual([])
    const badRejectFrame = sent.find(
      p => p.type === 'conversation.item.create' && (p.item as { call_id?: string } | undefined)?.call_id === 'call-end-bad',
    )
    expect(JSON.parse((badRejectFrame?.item as { output?: string } | undefined)?.output ?? '{}')).toMatchObject({
      status: 'rejected',
      reason: 'no_hangup_intent',
    })

    // With verified explicit hangup ASR, .done omitting tool name resolves voice_end_call from output_item.added.
    session.handleWebRtcEvent({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u-end-bye',
      transcript: '好了，拜拜，挂了吧',
    })
    session.handleWebRtcEvent({ type: 'response.created', response: { id: 'resp-end' } })
    session.handleWebRtcEvent({
      type: 'response.output_item.added',
      response_id: 'resp-end',
      item: { id: 'out-end', type: 'function_call', call_id: 'call-end', name: 'voice_end_call' },
    })
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-end',
      item_id: 'out-end',
      call_id: 'call-end',
      arguments: JSON.stringify({ reason: 'user_said_bye' }),
    })
    expect(endCalls).toEqual([{ callId: 'call-end', reason: JSON.stringify({ reason: 'user_said_bye' }) }])
  })

  it('keeps "喂" greeting consistency and omits skydive_fast_action in both audio-only and screen-shared prompts', () => {
    expect(isLikelySkydiveNoiseTranscript('喂')).toBe(false)
    expect(classifyVoiceUtterance('喂')).toBe('greeting')
    for (const shareScreen of [false, true]) {
      const prompt = renderLiveInstructions('', { skydive: true, shareScreen })
      expect(prompt).not.toContain('skydive_fast_action')
      expect(prompt).not.toContain('knowledge base')
    }
  })
})
