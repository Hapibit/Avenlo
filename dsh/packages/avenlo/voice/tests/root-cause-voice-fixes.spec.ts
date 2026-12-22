import { EventEmitter } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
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
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-rtp' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-rtp' } })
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
    await vi.waitFor(() => { expect(built.followup).toHaveBeenCalledTimes(1) })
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
