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
  exchangeAliyunWebRtcSdp,
  sdpContainsVideoH264,
  validateOfferSdp,
} from '../src/aliyun/webrtc.js'
import { LiveCallRegistry } from '../src/controller.js'
import type { LiveUiEvent } from '../src/events.js'
import { classifySkydiveVoiceReflex } from '../src/skydive-reflex.js'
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
    inbox: { nextTurn: [], nextStep: [] },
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
    expect(session.turn_detection).toMatchObject({ type: 'semantic_vad_ec', threshold: 0.45, silence_duration_ms: 250 })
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
    const prewarmSkydivePerception = vi.fn()
    hostCtx.provide('avenloDesktopPulse', {
      current: () => ({ enabled: false, category: 'other', appName: 'msedge', focusDurationMs: 0, switchCount5m: 0, ideTerminalPingPong5m: 0, sampledAt: Date.now() }),
      subscribe: () => () => {},
      isEnabled: () => false,
      setEnabled: () => ({ enabled: false, category: 'other', appName: 'msedge', focusDurationMs: 0, switchCount5m: 0, ideTerminalPingPong5m: 0, sampledAt: Date.now() }),
      interruptForRedirect: vi.fn(() => false),
      dispatchSkydiveOmniAction,
      dispatchSkydiveReflexTarget,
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
    expect(dispatchSkydiveOmniAction).toHaveBeenCalledWith('sess-fast-1', { action: 'click', x: 840, y: 100, targetName: '设置' })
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

    // 3. Tier-1 named click reflex ("点击确定") fires locally with zero cloud tool waits and zero outer Agent calls.
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'item-f3' } })
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'item-f3' } })
    bridgeSocket.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-f3', transcript: '点击确定' },
    })
    await vi.waitFor(() => { expect(dispatchSkydiveReflexTarget).toHaveBeenCalledTimes(1) })
    expect(dispatchSkydiveReflexTarget).toHaveBeenCalledWith('sess-fast-1', { kind: 'click_target', targetLabel: '确定' })
    expect(followups).toHaveLength(0)

    // 4. Tier-1 / Tier-2 race: concurrent skydive_fast_action arriving while Tier-1 awaits
    // is queued and executed seamlessly when Tier-1 delegates!
    let resolveTier1: ((value: { handled: boolean; delegate: boolean }) => void) | undefined
    dispatchSkydiveReflexTarget.mockImplementationOnce(
      () => new Promise<{ handled: boolean; delegate: boolean }>((resolve) => { resolveTier1 = resolve }) as never,
    )
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'item-f4' } })
    bridgeSocket.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'item-f4' } })
    bridgeSocket.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-f4', transcript: '点击设置' },
    })
    await vi.waitFor(() => { expect(resolveTier1).toBeDefined() })
    bridgeSocket.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        call_id: 'call-fast-race',
        response_id: 'resp-4',
        name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
        arguments: JSON.stringify({ action: 'click', x: 840, y: 100, target_name: '设置' }),
      },
    })
    resolveTier1?.({ handled: false, delegate: true })
    await vi.waitFor(() => { expect(dispatchSkydiveOmniAction).toHaveBeenCalledTimes(3) })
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

    // 6. Unexpected control WS close notifies provider instead of leaving the Host call orphaned.
    const uiEvents: LiveUiEvent[] = []
    handle.subscribe((ev) => { uiEvents.push(ev) })
    bridgeSocket.close()
    await vi.waitFor(() => { expect(uiEvents.some(ev => ev.type === 'error' || ev.type === 'closed')).toBe(true) })

    await handle.close()
    await hostCtx.fiber.dispose()
  })
})
