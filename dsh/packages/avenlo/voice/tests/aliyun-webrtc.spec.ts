import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { EventEmitter } from 'node:events'
import type { AddressInfo } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AliyunVoiceProvider } from '../src/aliyun/client.js'
import {
  ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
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
import { classifySkydiveVoiceReflex, isSingleStepOmniFastActionCandidate } from '../src/skydive-reflex.js'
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
    expect(toolNames).toEqual([ALIYUN_SKYDIVE_FAST_ACTION_TOOL, 'voice_delegate_task', 'voice_end_call'])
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

    // Spoken Skydive command over DataChannel binds verified currentSkydiveInstruction & dispatches to agent.
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'item-w1' } })
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'item-w1' } })
    bridgeSocket.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-w1', transcript: '点击右上角设置按钮' },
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

  it('classifies non-mutating scroll and page navigation reflexes while keeping mutating undo out of reflex', () => {
    expect(classifySkydiveVoiceReflex('下一页')).toEqual({ kind: 'key', key: 'PageDown', label: '下一页' })
    expect(classifySkydiveVoiceReflex('往上翻页')).toEqual({ kind: 'key', key: 'PageUp', label: '上一页' })
    expect(classifySkydiveVoiceReflex('回顶部')).toEqual({ kind: 'key', key: 'Home', label: '顶部' })
    expect(classifySkydiveVoiceReflex('拉到底')).toEqual({ kind: 'key', key: 'End', label: '底部' })
    expect(classifySkydiveVoiceReflex('取消弹窗')).toEqual({ kind: 'key', key: 'Escape', label: 'Esc' })
    expect(classifySkydiveVoiceReflex('往下滚')).toEqual({ kind: 'scroll', deltaY: -4, label: '向下滚动' })
    expect(classifySkydiveVoiceReflex('scroll up')).toEqual({ kind: 'scroll', deltaY: 4, label: '向上滚动' })
    expect(classifySkydiveVoiceReflex('撤销')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('撤回')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('undo')).toBeUndefined()
    // Tier-1 named UIA/OCR click classification excludes spatial hints and multi-clause commands.
    expect(classifySkydiveVoiceReflex('点击确定')).toEqual({ kind: 'click_target', targetLabel: '确定', label: '确定' })
    expect(classifySkydiveVoiceReflex('双击报表')).toEqual({ kind: 'click_target', targetLabel: '报表', doubleClick: true, label: '报表' })
    expect(classifySkydiveVoiceReflex('右键刷新')).toEqual({ kind: 'click_target', targetLabel: '刷新', button: 'right', label: '刷新' })
    expect(classifySkydiveVoiceReflex('点击右上角设置按钮')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('点击设置然后输入测试')).toBeUndefined()
  })

  it('executes single-brain WebRTC skydive_fast_action directly without outer Agent LLM and enforces verified-ASR gating', async () => {
    const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, { 'content-type': 'application/sdp' })
      res.end(SAMPLE_ANSWER_SDP)
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    servers.push(() => new Promise<void>((resolve) => { server.close(() => { resolve() }) }))
    const port = (server.address() as AddressInfo).port

    const provider = new AliyunVoiceProvider(async () => ({
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: 'sk-test-fast-action',
      model: 'qwen3.8-omni-flash-realtime',
      workspaceId: 'ws-live-fast',
    }), { allowLoopback: true })

    const hostCtx = new Context()
    const dispatchSkydiveOmniAction = vi.fn(async () => ({
      handled: true,
      delegate: false,
      performed: 'click',
      snappedTo: '设置',
    }))
    const dispatchSkydiveReflexTarget = vi.fn(async () => ({
      handled: true,
      delegate: false,
      performed: 'click',
      snappedTo: '确定',
    }))
    const captureSkydiveInitialFrame = vi.fn(async () => ({
      target: 'screen' as const,
      attachment: { attachmentId: 'deferred-att', mediaType: 'image/jpeg' as const, bytes: 16, width: 1280, height: 720, name: 'deferred.jpg' },
      width: 1280,
      height: 720,
      captureMs: 5,
    }))
    const prewarmSkydivePerception = vi.fn()
    hostCtx.provide('avenloDesktopPulse', {
      current: () => ({ enabled: false, category: 'other', appName: 'msedge', focusDurationMs: 0, switchCount5m: 0, ideTerminalPingPong5m: 0, sampledAt: Date.now() }),
      subscribe: () => () => {},
      isEnabled: () => false,
      setEnabled: () => ({ enabled: false, category: 'other', appName: 'msedge', focusDurationMs: 0, switchCount5m: 0, ideTerminalPingPong5m: 0, sampledAt: Date.now() }),
      interruptForRedirect: vi.fn(() => false),
      dispatchSkydiveOmniAction,
      dispatchSkydiveReflexTarget,
      captureSkydiveInitialFrame,
      prewarmSkydivePerception,
    } as never)

    const { agent, followups } = createFakeAgent('sess-fast-1')
    const registry = new LiveCallRegistry(
      sid => (sid === 'sess-fast-1' ? agent : undefined),
      { aliyun: provider, ctx: hostCtx },
    )
    const handle = await registry.start({
      sessionId: 'sess-fast-1',
      voice: 'Cherry',
      skydive: true,
      shareScreen: true,
      transport: 'aliyun-webrtc',
      offerSdp: SAMPLE_MULTI_CODEC_OFFER,
    })
    const bridgeSocket = new FakeControlSocket()
    await handle.attachAudio?.(bridgeSocket as never)
    bridgeSocket.emitClientJson({ type: 'webrtc-open' })
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'session.updated' } })

    // 0. Unattributed fast action BEFORE any user speech_started MUST be rejected immediately.
    bridgeSocket.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        call_id: 'call-unattributed',
        response_id: 'resp-0',
        name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
        arguments: JSON.stringify({ action: 'click', x: 500, y: 500 }),
      },
    })
    expect(dispatchSkydiveOmniAction).not.toHaveBeenCalled()
    const rejectedReply = bridgeSocket.sent.find((msg) => {
      const payload = msg.payload as Record<string, unknown> | undefined
      const item = payload?.item as Record<string, unknown> | undefined
      return msg.type === 'webrtc-send' && item?.call_id === 'call-unattributed'
    })
    expect(JSON.parse(String(((rejectedReply?.payload as Record<string, unknown>).item as Record<string, unknown>).output)))
      .toMatchObject({ status: 'rejected', reason: 'unattributed_utterance' })

    // 1. Fast action arriving BEFORE verified ASR MUST wait until verified ASR arrives, and speech_started prewarms perception.
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'item-f1' } })
    expect(prewarmSkydivePerception).toHaveBeenCalledWith('sess-fast-1')
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'item-f1' } })
    bridgeSocket.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        call_id: 'call-fast-1',
        response_id: 'resp-1',
        name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
        arguments: JSON.stringify({ action: 'click', x: 840, y: 100, target_name: '设置' }),
      },
    })
    expect(dispatchSkydiveOmniAction).not.toHaveBeenCalled()

    // Verified ASR arrives -> immediately dispatches single-brain action and skips outer Agent completely!
    bridgeSocket.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-f1', transcript: '点一下右上角图标' },
    })
    await vi.waitFor(() => { expect(dispatchSkydiveOmniAction).toHaveBeenCalledTimes(1) })
    expect(dispatchSkydiveOmniAction).toHaveBeenCalledWith(
      'sess-fast-1',
      { action: 'click', x: 840, y: 100, targetName: '设置' },
      { awaitObservation: true },
    )
    expect(followups).toHaveLength(0)

    // Verify Host replies with executed function_call_output over DataChannel.
    let toolReply: Record<string, unknown> | undefined
    await vi.waitFor(() => {
      toolReply = bridgeSocket.sent.find((msg) => {
        const payload = msg.payload as Record<string, unknown> | undefined
        const item = payload?.item as Record<string, unknown> | undefined
        return msg.type === 'webrtc-send' && item?.type === 'function_call_output' && item?.call_id === 'call-fast-1'
      })
      expect(toolReply).toBeDefined()
    })
    expect(JSON.parse(String(((toolReply?.payload as Record<string, unknown>).item as Record<string, unknown>).output)))
      .toMatchObject({ status: 'executed', performed: 'click', snapped_to: '设置' })

    // 2. Fast action arriving AFTER verified ASR (real Bailian order) executes within fast window without outer Agent!
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'item-f2' } })
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'item-f2' } })
    bridgeSocket.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-f2', transcript: '圈一下那个红色图标' },
    })
    bridgeSocket.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        call_id: 'call-fast-2',
        response_id: 'resp-2',
        name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
        arguments: JSON.stringify({ action: 'annotate', x: 500, y: 300, annotation_shape: 'circle', annotation_note: '这里' }),
      },
    })
    await vi.waitFor(() => { expect(dispatchSkydiveOmniAction).toHaveBeenCalledTimes(2) })
    expect(followups).toHaveLength(0)
    expect(captureSkydiveInitialFrame).not.toHaveBeenCalled()

    // 3. On WebRTC Skydive, named click ("点击确定") routes through Omni instead of blind Tier-1 regex bypass.
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'item-f3' } })
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'item-f3' } })
    bridgeSocket.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-f3', transcript: '点击确定' },
    })
    bridgeSocket.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        call_id: 'call-fast-confirm',
        response_id: 'resp-3',
        name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
        arguments: JSON.stringify({ action: 'click', x: 520, y: 580, target_name: '确定' }),
      },
    })
    await vi.waitFor(() => { expect(dispatchSkydiveOmniAction).toHaveBeenCalledTimes(3) })
    expect(dispatchSkydiveReflexTarget).not.toHaveBeenCalled()
    expect(followups).toHaveLength(0)

    // 4. Direct non-WebRTC helper keeps named click opt-in while WebRTC disables blind named click.
    expect(classifySkydiveVoiceReflex('点击设置', { allowNamedClick: false })).toBeUndefined()
    expect(classifySkydiveVoiceReflex('点击设置')).toEqual({ kind: 'click_target', targetLabel: '设置', label: '设置' })
    expect(dispatchSkydiveOmniAction).toHaveBeenCalledTimes(3)
    expect(followups).toHaveLength(0)

    // 5. Greeting early return acknowledges and discards any pending fast action cleanly.
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'item-f5' } })
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'item-f5' } })
    bridgeSocket.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        call_id: 'call-greeting',
        response_id: 'resp-5',
        name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
        arguments: JSON.stringify({ action: 'click', x: 100, y: 100 }),
      },
    })
    bridgeSocket.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-f5', transcript: '你好' },
    })
    await vi.waitFor(() => {
      const greetingReply = bridgeSocket.sent.find((msg) => {
        const payload = msg.payload as Record<string, unknown> | undefined
        const item = payload?.item as Record<string, unknown> | undefined
        return msg.type === 'webrtc-send' && item?.call_id === 'call-greeting'
      })
      expect(greetingReply).toBeDefined()
      expect(JSON.parse(String(((greetingReply?.payload as Record<string, unknown>).item as Record<string, unknown>).output)))
        .toMatchObject({ status: 'greeting_ignored' })
    })

    // 5b. Fallback on WebRTC (response.done without fast action) skips 100ms wait and captures initial frame only on fallback.
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'item-fb' } })
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'item-fb' } })
    bridgeSocket.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.done', response: { id: 'resp-fb', status: 'completed', output: [] } },
    })
    bridgeSocket.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-fb', transcript: '点一下左下角按钮' },
    })
    await vi.waitFor(() => { expect(followups).toHaveLength(1) })
    expect(captureSkydiveInitialFrame).toHaveBeenCalledTimes(1)

    // 6. Unexpected control WS close notifies provider instead of leaving the Host call orphaned.
    const uiEvents: LiveUiEvent[] = []
    handle.subscribe((ev) => { uiEvents.push(ev) })
    bridgeSocket.close()
    await vi.waitFor(() => { expect(uiEvents.some(ev => ev.type === 'error' || ev.type === 'closed')).toBe(true) })

    await handle.close()
    await hostCtx.fiber.dispose()
  })

  it('tracks skydive_fast_action and direct_stream requests/acks in VoiceTraceTracker alongside avenlo_observe_act', () => {
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((msg: unknown) => { logs.push(String(msg)) })
    const tracker = new VoiceTraceTracker({ callId: 'trace-fast', t0: 1_000, mode: () => 'omni' })
    const u1 = tracker.createUtterance(1_010)
    tracker.recordActionRequest(u1.trace, 'skydive_fast_action', 1_050)
    tracker.recordActionAck(u1.trace, 'skydive_fast_action', 1_090, 1_050)
    expect(u1.trace.firstActionRequestAt).toBe(1_050)
    expect(u1.trace.firstInputAckAt).toBe(1_090)
    expect(logs.some(line => line.includes('stage=first_action_request') && line.includes('path=skydive_fast_action'))).toBe(true)
    expect(logs.some(line => line.includes('stage=first_input_ack') && line.includes('path=skydive_fast_action') && line.includes('sinceActionRequestMs=40'))).toBe(true)

    const u2 = tracker.createUtterance(2_000)
    tracker.recordActionRequest(u2.trace, 'direct_stream', 2_020)
    tracker.recordActionAck(u2.trace, 'direct_stream', 2_075, 2_020)
    expect(u2.trace.firstActionRequestAt).toBe(2_020)
    expect(u2.trace.firstInputAckAt).toBe(2_075)

    const u3 = tracker.createUtterance(3_000)
    u3.trace.claimedAt = 3_010
    tracker.bySessionTurn.set(7, u3.trace)
    tracker.trackSkydiveStream({ type: 'start', turn: 7, step: 1, attemptId: LlmAttemptId('att-1'), revision: 1 })
    tracker.trackSkydiveEvent({
      type: 'tool/call',
      seq: SessionSeq(1),
      time: 3_030,
      data: { turn: 7, step: 1, callId: 'c-fast', name: 'skydive_fast_action', arguments: '{}' },
    } as SessionEvent)
    expect(u3.trace.firstActionRequestAt).toBe(3_030)
  })

  it('parses press_key, hotkey, and type_text skydive_fast_action strictly at the WebRTC boundary', () => {
    const received: Array<{ itemId: string; callId: string; action: unknown }> = []
    const ac = new AbortController()
    const session = new AliyunWebRtcSession(
      { apiKey: 'dummy-test', model: 'qwen3.8-omni-flash-realtime', baseUrl: 'https://example.invalid' },
      'https://example.invalid/realtime',
      SAMPLE_MULTI_CODEC_OFFER,
      {
        sessionId: 'rt-kbd',
        realtimeSessionId: 'rt-kbd',
        instructions: 'test',
        voice: 'Cherry',
        skydive: true,
        signal: ac.signal,
      },
      {
        onEvent: () => {},
        onClose: () => {},
        onSkydiveFastAction: (itemId, callId, action) => { received.push({ itemId, callId, action }) },
      },
    )
    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_started', item_id: 'u-kbd-1' })
    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-kbd-1' })
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done', call_id: 'c-key', response_id: 'r1',
      name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL, arguments: JSON.stringify({ action: 'press_key', key: ' Enter ' }),
    })
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done', call_id: 'c-hk', response_id: 'r2',
      name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL, arguments: JSON.stringify({ action: 'hotkey', keys: ['Ctrl', 's'] }),
    })
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done', call_id: 'c-txt', response_id: 'r3',
      name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL, arguments: JSON.stringify({ action: 'type_text', text: '你好' }),
    })
    // Malformed payloads are rejected strictly at the wire boundary.
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done', call_id: 'c-bad1', response_id: 'r4',
      name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL, arguments: JSON.stringify({ action: 'hotkey', keys: [] }),
    })
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done', call_id: 'c-bad2', response_id: 'r5',
      name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL, arguments: JSON.stringify({ action: 'click', x: 1500, y: 10 }),
    })
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done', call_id: 'c-bad3', response_id: 'r6',
      name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL, arguments: JSON.stringify({ action: 'type_text', text: 'a'.repeat(201) }),
    })
    expect(received).toEqual([
      { itemId: 'u-kbd-1', callId: 'c-key', action: { action: 'press_key', key: 'Enter' } },
      { itemId: 'u-kbd-1', callId: 'c-hk', action: { action: 'hotkey', keys: ['Ctrl', 's'] } },
      { itemId: 'u-kbd-1', callId: 'c-txt', action: { action: 'type_text', text: '你好' } },
    ])
    expect(isSingleStepOmniFastActionCandidate('按 Ctrl+S 保存')).toBe(true)
    expect(isSingleStepOmniFastActionCandidate('输入你好')).toBe(true)
    expect(isSingleStepOmniFastActionCandidate('点击确定然后输入你好')).toBe(false)
    expect(classifySkydiveVoiceReflex('点击确定然后输入你好')).toBeUndefined()
  })
})
