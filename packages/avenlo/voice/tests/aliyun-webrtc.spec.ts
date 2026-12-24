import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { EventEmitter } from 'node:events'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AliyunVoiceProvider } from '../src/aliyun/client.js'
import {
  aliyunWebRtcRealtimeUrl,
  buildAliyunSessionUpdate,
  supportsAliyunWebRtc,
} from '../src/aliyun/protocol.js'
import {
  AliyunWebRtcSession,
  exchangeAliyunWebRtcSdp,
  sdpContainsVideoH264,
  validateOfferSdp,
} from '../src/aliyun/webrtc.js'
import { LiveCallRegistry } from '../src/controller.js'
import type { LiveUiEvent } from '../src/events.js'
import { classifySkydiveVoiceReflex } from '../src/skydive-reflex.js'
import { VoiceTraceTracker } from '../src/voice-trace-tracker.js'
import { LlmAttemptId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'

const SAMPLE_MULTI_CODEC_OFFER = [
  'v=0',
  'o=- 123456 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=rtpmap:111 opus/48000/2',
  'm=video 9 UDP/TLS/RTP/SAVPF 96 97 98 99 102 103',
  'a=rtpmap:96 VP8/90000',
  'a=rtpmap:97 rtx/90000',
  'a=fmtp:97 apt=96',
  'a=rtpmap:98 VP9/90000',
  'a=rtpmap:99 AV1/90000',
  'a=rtpmap:102 H264/90000',
  'a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
  'a=rtpmap:103 rtx/90000',
  'a=fmtp:103 apt=102',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'a=sctp-port:5000',
  '',
].join('\r\n')

const SAMPLE_ANSWER_SDP = [
  'v=0',
  'o=- 654321 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=rtpmap:111 opus/48000/2',
  'm=video 9 UDP/TLS/RTP/SAVPF 102 103',
  'a=rtpmap:102 H264/90000',
  'a=rtpmap:103 rtx/90000',
  'a=fmtp:103 apt=102',
  '',
].join('\r\n')

class FakeControlSocket extends EventEmitter {
  readyState = 1
  readonly sent: Record<string, unknown>[] = []
  closed = false

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    this.emit('close')
  }

  emitClientJson(payload: Record<string, unknown>): void {
    this.emit('message', JSON.stringify(payload), false)
  }
}

function createFakeAgent(sessionId: string): {
  readonly agent: Agent
  readonly followups: unknown[]
} {
  const followups: unknown[] = []
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const agent = {
    status: 'idle',
    session: {
      id: sessionId,
      requestHeader: () => undefined,
      events: () => [],
    },
    ctx: {
      on: (event: string, listener: (...args: unknown[]) => void) => {
        const set = listeners.get(event) ?? new Set()
        set.add(listener)
        listeners.set(event, set)
        return () => { set.delete(listener) }
      },
      get: () => undefined,
      emit: vi.fn(),
    },
    inbox: { nextTurn: [], nextStep: [], remove: () => false },
    followup: (message: unknown) => { followups.push(message) },
    steer: (message: unknown) => { followups.push(message) },
  } as never
  return { agent, followups }
}

describe('Aliyun WebRTC continuous H.264 protocol & SDP signaling', () => {
  const servers: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.()
    }
    vi.restoreAllMocks()
  })

  it('validates official Model Studio workspace endpoints and rejects shared or untrusted hosts', () => {
    expect(aliyunWebRtcRealtimeUrl('https://ws-live01.cn-beijing.maas.aliyuncs.com', 'qwen3.8-omni-flash-realtime'))
      .toBe('https://ws-live01.cn-beijing.maas.aliyuncs.com/api/v1/webrtc/realtime?model=qwen3.8-omni-flash-realtime')
    expect(aliyunWebRtcRealtimeUrl('wss://ws-sg02.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime', 'qwen3.8-omni-flash-realtime'))
      .toBe('https://ws-sg02.ap-southeast-1.maas.aliyuncs.com/api/v1/webrtc/realtime?model=qwen3.8-omni-flash-realtime')
    expect(supportsAliyunWebRtc('https://ws-live01.cn-beijing.maas.aliyuncs.com', 'qwen3.8-omni-flash-realtime')).toBe(true)

    expect(supportsAliyunWebRtc('https://dashscope.aliyuncs.com', 'qwen3.8-omni-flash-realtime')).toBe(false)
    expect(() => aliyunWebRtcRealtimeUrl('https://evil.example.com', 'qwen3.8-omni-flash-realtime')).toThrow()
    expect(() => aliyunWebRtcRealtimeUrl('https://user:pass@ws-live01.cn-beijing.maas.aliyuncs.com', 'qwen3.8-omni-flash-realtime')).toThrow()
    expect(() => aliyunWebRtcRealtimeUrl('https://ws-live01.cn-beijing.maas.aliyuncs.com:8443', 'qwen3.8-omni-flash-realtime')).toThrow()
    expect(() => aliyunWebRtcRealtimeUrl('http://127.0.0.1:9999', 'qwen3.8-omni-flash-realtime')).toThrow()
    expect(aliyunWebRtcRealtimeUrl('http://127.0.0.1:9999', 'qwen3.8-omni-flash-realtime', { allowLoopback: true }))
      .toBe('http://127.0.0.1:9999/api/v1/webrtc/realtime?model=qwen3.8-omni-flash-realtime')
  })

  it('builds WebRTC session.update with video.input.representation_compact=none and no conflicting PCM overrides', () => {
    const payload = buildAliyunSessionUpdate({
      instructions: 'Skydive desktop instructions',
      voice: 'Cherry',
      skydive: true,
      webrtc: true,
      webrtcVideo: true,
    })
    const session = payload.session as Record<string, unknown>
    expect(payload.type).toBe('session.update')
    expect(session.modalities).toEqual(['text', 'audio'])
    expect(session.video).toEqual({ input: { representation_compact: 'none' } })
    expect(session.audio).toEqual({ output: { voice: 'Cherry' } })
    expect(session.voice).toBe('Cherry')
    expect(session.turn_detection).toMatchObject({ type: 'semantic_vad_ec', threshold: 0.45, silence_duration_ms: 500 })
    const toolNames = (session.tools as Array<{ function?: { name?: string } }>).map(t => t.function?.name)
    expect(toolNames).toEqual(['voice_delegate_task', 'desktop_quick_action', 'voice_end_call'])
  })

  it('validates Offer SDP boundaries and detects video H.264 capability', () => {
    expect(sdpContainsVideoH264(SAMPLE_MULTI_CODEC_OFFER)).toBe(true)
    expect(validateOfferSdp(SAMPLE_MULTI_CODEC_OFFER)).toBeDefined()
    expect(validateOfferSdp('')).toBeUndefined()
    expect(validateOfferSdp('not-an-sdp')).toBeUndefined()
    expect(validateOfferSdp('v=0\r\n\0m=video 9')).toBeUndefined()
  })

  it('performs real loopback HTTP SDP exchange, relays oai-events session.update, and verifies Skydive ASR commands', async () => {
    interface ReceivedSdpRequest {
      readonly url: string
      readonly auth: string | undefined
      readonly contentType: string | undefined
      readonly workspace: string | undefined
      readonly body: string
    }
    const receivedRequests: ReceivedSdpRequest[] = []
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      req.on('end', () => {
        receivedRequests.push({
          url: req.url ?? '',
          auth: req.headers.authorization,
          contentType: req.headers['content-type'],
          workspace: typeof req.headers['x-dashscope-workspace'] === 'string' ? req.headers['x-dashscope-workspace'] : undefined,
          body: Buffer.concat(chunks).toString('utf8'),
        })
        res.writeHead(200, { 'content-type': 'application/sdp' })
        res.end(SAMPLE_ANSWER_SDP)
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    servers.push(() => new Promise<void>((resolve) => { server.close(() => { resolve() }) }))
    const port = (server.address() as AddressInfo).port

    const provider = new AliyunVoiceProvider(async () => ({
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: 'sk-test-webrtc-secret',
      model: 'qwen3.8-omni-flash-realtime',
      workspaceId: 'ws-live-test',
    }), { allowLoopback: true })

    const { agent, followups } = createFakeAgent('sess-webrtc-1')
    const registry = new LiveCallRegistry(
      sid => (sid === 'sess-webrtc-1' ? agent : undefined),
      { aliyun: provider },
    )

    const handle = await registry.start({
      sessionId: 'sess-webrtc-1',
      voice: 'Cherry',
      skydive: true,
      shareScreen: true,
      transport: 'aliyun-webrtc',
      offerSdp: SAMPLE_MULTI_CODEC_OFFER,
    })

    expect(handle.transport).toBe('aliyun-webrtc')
    expect(handle.answer).toContain('m=video 9 UDP/TLS/RTP/SAVPF 102 103')
    expect(receivedRequests).toHaveLength(1)
    expect(receivedRequests[0]).toMatchObject({
      url: '/api/v1/webrtc/realtime?model=qwen3.8-omni-flash-realtime',
      auth: 'Bearer sk-test-webrtc-secret',
      contentType: 'application/sdp',
      workspace: 'ws-live-test',
    })
    expect(sdpContainsVideoH264(receivedRequests[0]!.body)).toBe(true)

    const uiEvents: LiveUiEvent[] = []
    handle.subscribe((event) => { uiEvents.push(event) })
    const bridgeSocket = new FakeControlSocket()
    await handle.attachAudio?.(bridgeSocket as never)

    // Client DataChannel opens -> Host pushes initial session.update with video.input.representation_compact=none.
    bridgeSocket.emitClientJson({ type: 'webrtc-open' })
    const sentUpdate = bridgeSocket.sent.find(
      msg => msg.type === 'webrtc-send' && (msg.payload as Record<string, unknown>)?.type === 'session.update',
    )
    expect(sentUpdate).toBeDefined()
    expect(((sentUpdate?.payload as Record<string, unknown>).session as Record<string, unknown>).video)
      .toEqual({ input: { representation_compact: 'none' } })

    // Server confirms session.updated over DataChannel -> Host emits SSE ready.
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'session.updated' } })
    expect(uiEvents.some(event => event.type === 'ready')).toBe(true)

    // Spoken Skydive command over DataChannel admits Omni tool call and binds verified currentSkydiveInstruction.
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'item-w1' } })
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'item-w1' } })
    bridgeSocket.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-w1', transcript: '点击右上角设置按钮' },
    })
    bridgeSocket.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.function_call_arguments.done', call_id: 'fc-w1', name: 'voice_delegate_task', arguments: '{"text":"omni paraphrase"}' },
    })
    await vi.waitFor(() => { expect(followups).toHaveLength(1) })
    const dispatched = followups[0] as { id: string }
    expect(registry.currentSkydiveInstruction('sess-webrtc-1', dispatched.id)).toBe('点击右上角设置按钮')

    await handle.close()
  })

  it('maps HTTP 401 and 429 failures during SDP exchange to typed LiveVoiceError without leaking secrets', async () => {
    const abort = new AbortController()
    await expect(exchangeAliyunWebRtcSdp({
      url: 'http://127.0.0.1:9999/api/v1/webrtc/realtime?model=qwen3.8-omni-flash-realtime',
      apiKey: 'sk-secret-do-not-leak',
      offerSdp: SAMPLE_MULTI_CODEC_OFFER,
      signal: abort.signal,
      fetchImpl: vi.fn(async () => new Response('invalid sk-secret-do-not-leak', { status: 401 })),
    })).rejects.toMatchObject({ kind: 'auth', code: 'API_KEY_INVALID' })

    await expect(exchangeAliyunWebRtcSdp({
      url: 'http://127.0.0.1:9999/api/v1/webrtc/realtime?model=qwen3.8-omni-flash-realtime',
      apiKey: 'sk-secret-do-not-leak',
      offerSdp: SAMPLE_MULTI_CODEC_OFFER,
      signal: abort.signal,
      fetchImpl: vi.fn(async () => new Response('too many requests', { status: 429 })),
    })).rejects.toMatchObject({ kind: 'quota', status: 429 })
  })

  it('classifies only minimal Route A reflexes and sends named clicks to Route B agent', () => {
    expect(classifySkydiveVoiceReflex('下一页')).toEqual({ kind: 'key', key: 'PageDown', label: '下一页' })
    expect(classifySkydiveVoiceReflex('上一页')).toEqual({ kind: 'key', key: 'PageUp', label: '上一页' })
    expect(classifySkydiveVoiceReflex('按esc')).toEqual({ kind: 'key', key: 'Escape', label: 'Esc' })
    expect(classifySkydiveVoiceReflex('往下滚')).toEqual({ kind: 'scroll', deltaY: -4, label: '向下滚动' })
    expect(classifySkydiveVoiceReflex('scroll up')).toEqual({ kind: 'scroll', deltaY: 4, label: '向上滚动' })
    expect(classifySkydiveVoiceReflex('撤销')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('undo')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('点击设置')).toEqual({ kind: 'click', name: '设置', label: '设置' })
    expect(classifySkydiveVoiceReflex('点击确定')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('双击报表')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('右键刷新')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('点击设置然后输入测试')).toBeUndefined()
  })

  it('tracks local_reflex and avenlo_observe_act events in VoiceTraceTracker', () => {
    const emitted: Array<{ stage: string; route?: string | undefined; reason?: string | undefined }> = []
    const tracker = new VoiceTraceTracker({
      callId: 'trace-fast',
      t0: 1_000,
      mode: () => 'omni',
      emit: (ev) => { emitted.push({ stage: ev.stage, route: ev.route, reason: ev.reason }) },
    })
    const u1 = tracker.createUtterance(1_010)
    tracker.emitRoute(u1.trace, 'local_reflex', 'key', 1_020)
    tracker.recordActionRequest(u1.trace, 'local_reflex', 1_050)
    tracker.recordActionAck(u1.trace, 'local_reflex', 1_090, 1_050)
    expect(u1.trace.firstActionRequestAt).toBe(1_050)
    expect(u1.trace.firstInputAckAt).toBe(1_090)
    expect(emitted[0]).toEqual({ stage: 'route', route: 'local_reflex', reason: 'key' })

    const u2 = tracker.createUtterance(3_000)
    u2.trace.claimedAt = 3_010
    tracker.bySessionTurn.set(7, u2.trace)
    tracker.trackSkydiveStream({ type: 'start', turn: 7, step: 1, attemptId: LlmAttemptId('att-1'), revision: 1 })
    tracker.trackSkydiveEvent({
      type: 'tool/call',
      seq: SessionSeq(1),
      time: 3_030,
      data: { turn: 7, step: 1, callId: 'c-obs', name: 'avenlo_observe_act', arguments: '{}' },
    } as SessionEvent)
    expect(u2.trace.firstActionRequestAt).toBe(3_030)
  })

  it('keeps in-flight Skydive WebRTC tools alive on raw VAD speech_started and protects completed responses on cancelSpeech', async () => {
    const signals = new Map<string, AbortSignal | undefined>()
    const gates = new Map<string, PromiseWithResolvers<{ output: string; continue: boolean }>>()
    const outbound: Array<Record<string, unknown>> = []
    const session = new AliyunWebRtcSession(
      { baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'sk-test', model: 'qwen3.8-omni-flash-realtime' },
      'https://dashscope.aliyuncs.com/api/v1/webrtc/realtime?model=qwen3.8-omni-flash-realtime',
      SAMPLE_MULTI_CODEC_OFFER,
      {
        sessionId: 'sess-webrtc-barge',
        realtimeSessionId: 'rt-webrtc-barge',
        voice: 'Cherry',
        instructions: 'Skydive',
        skydive: true,
        signal: new AbortController().signal,
      },
      {
        onEvent: () => {},
        onClose: () => {},
        onSkydiveToolCall: (call) => {
          signals.set(call.callId, call.signal)
          const gate = Promise.withResolvers<{ output: string; continue: boolean }>()
          gates.set(call.callId, gate)
          return gate.promise
        },
      },
    )
    session.attachWebRtcSender((payload) => { outbound.push(payload) })
    session.handleWebRtcOpen()
    session.handleWebRtcEvent({ type: 'session.updated' })

    // 1. Raw VAD speech_started cancels audio playback only, never aborting an in-flight Skydive tool call.
    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_started', item_id: 'w-u1' })
    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_stopped', item_id: 'w-u1' })
    session.handleWebRtcEvent({ type: 'response.created', response: { id: 'w-resp-barge' } })
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done',
      response_id: 'w-resp-barge',
      call_id: 'w-fc-barge',
      name: 'desktop_quick_action',
      arguments: '{"action":"open","name":"微信"}',
    })
    await vi.waitFor(() => { expect(signals.has('w-fc-barge')).toBe(true) })
    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_started', item_id: 'w-cough' })
    session.handleWebRtcEvent({ type: 'response.done', response: { id: 'w-resp-barge', status: 'cancelled' } })
    expect(signals.get('w-fc-barge')?.aborted).toBe(false)
    gates.get('w-fc-barge')?.resolve({ output: '{"status":"verified"}', continue: false })

    // 2. Explicit cancelSpeech() aborts active extra response without aborting an already-completed response's tool.
    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_stopped', item_id: 'w-cough' })
    session.handleWebRtcEvent({ type: 'response.created', response: { id: 'w-resp-done' } })
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done',
      response_id: 'w-resp-done',
      call_id: 'w-fc-done',
      name: 'desktop_quick_action',
      arguments: '{"action":"open","name":"记事本"}',
    })
    await vi.waitFor(() => { expect(signals.has('w-fc-done')).toBe(true) })
    session.handleWebRtcEvent({ type: 'response.done', response: { id: 'w-resp-done', status: 'completed' } })
    session.handleWebRtcEvent({ type: 'response.created', response: { id: 'w-resp-extra' } })
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done',
      response_id: 'w-resp-extra',
      call_id: 'w-fc-extra',
      name: 'desktop_quick_action',
      arguments: '{"action":"key","key":"ArrowDown"}',
    })
    await vi.waitFor(() => { expect(signals.has('w-fc-extra')).toBe(true) })
    await session.cancelSpeech()
    expect(signals.get('w-fc-extra')?.aborted).toBe(true)
    expect(signals.get('w-fc-done')?.aborted).toBe(false)
    gates.get('w-fc-done')?.resolve({ output: '{"status":"verified"}', continue: false })
    await session.close()
  })
})
