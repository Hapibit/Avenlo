import { EventEmitter } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AliyunVoiceProvider } from '../src/aliyun/client.js'
import { ALIYUN_SKYDIVE_FAST_ACTION_TOOL } from '../src/aliyun/protocol.js'
import { AliyunWebRtcSession } from '../src/aliyun/webrtc.js'
import { classifyVoiceUtterance } from '../src/controller-helpers.js'
import { LiveCallRegistry } from '../src/controller.js'
import type { LiveUiEvent } from '../src/events.js'
import { renderLiveInstructions } from '../src/prompts.js'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.js'
import {
  OMNI_FAST_ACTION_EXTENDED_WAIT_MS,
  OMNI_FAST_ACTION_INITIAL_WAIT_MS,
} from '../src/skydive-fast-path.js'
import {
  classifySkydiveVoiceReflex,
  isDirectStreamDesktopCommand,
  isSingleStepOmniFastActionCandidate,
} from '../src/skydive-reflex.js'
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

async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}

function findToolReplyOutput(socket: FakeBridgeSocket, callId: string): Record<string, unknown> | undefined {
  const msg = socket.sent.find((entry) => {
    const payload = entry.payload as Record<string, unknown> | undefined
    const item = payload?.item as Record<string, unknown> | undefined
    return entry.type === 'webrtc-send' && item?.type === 'function_call_output' && item?.call_id === callId
  })
  if (!msg) return undefined
  const item = (msg.payload as Record<string, unknown>).item as Record<string, unknown>
  return JSON.parse(String(item.output)) as Record<string, unknown>
}

function findSentPayloads(socket: FakeBridgeSocket, type: string): Record<string, unknown>[] {
  return socket.sent
    .filter(entry => entry.type === 'webrtc-send')
    .map(entry => entry.payload as Record<string, unknown>)
    .filter(payload => payload?.type === type)
}

const fakeSdpFetch: typeof fetch = async () => new Response(SAMPLE_ANSWER, {
  status: 201,
  headers: { 'content-type': 'application/sdp' },
})

describe('Root-cause Voice & WebRTC Skydive fixes (P0-1, P0-4, P1-2, P1-4, P2)', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  it('P0-1 & P0-4 & P1-4: WebRTC delayed fast-action is not self-cancelled, early queuedOmni honors negation, #speechItemId clears after completion, unsolicited RTP is cancelled, and unmute clears audio barrier', async () => {
    const built = createTestAgent('sess-voice-rc-1')
    const hostCtx = new Context()
    cleanups.push(() => hostCtx.fiber.dispose())
    const dispatchSkydiveOmniAction = vi.fn(async () => ({
      handled: true,
      delegate: false,
      performed: 'click',
      snappedTo: '蓝色按钮',
    }))
    const dispatchSkydiveReflexTarget = vi.fn(async () => ({
      handled: false,
      delegate: false,
      reason: 'read_only',
    }))
    const dispatchSkydiveReflexKey = vi.fn(async () => ({
      handled: false,
      reason: 'read_only',
    }))
    const captureSkydiveInitialFrame = vi.fn(async () => undefined)
    const pulseKey: string = 'avenloDesktopPulse'
    hostCtx.provide(pulseKey, {
      current: () => ({ enabled: true, category: 'browsing', paused: false, continuousCategoryMs: 0 }),
      isLiveVisionActive: () => true,
      dispatchSkydiveOmniAction,
      dispatchSkydiveReflexTarget,
      dispatchSkydiveReflexKey,
      captureSkydiveInitialFrame,
    })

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

    // 1. P0-1: Real-world timing where response.created + skydive_fast_action arrive 15ms AFTER ASR final.
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-p01' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-p01' } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-p01', transcript: '点一下右上角的蓝色按钮' },
    })
    await flushMicrotasks()
    expect(findSentPayloads(bridge, 'response.cancel')).toHaveLength(0)

    await new Promise(resolve => setTimeout(resolve, 15))
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-p01' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        call_id: 'call-p01',
        response_id: 'resp-p01',
        name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
        arguments: JSON.stringify({ action: 'click', x: 880, y: 120 }),
      },
    })
    await vi.waitFor(() => { expect(dispatchSkydiveOmniAction).toHaveBeenCalledTimes(1) })
    expect(findSentPayloads(bridge, 'response.cancel')).toHaveLength(0)
    expect(built.followup).not.toHaveBeenCalled()

    // Complete resp-p01 -> #speechItemId is cleared so any late unattributed fast action is rejected.
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.done', response: { id: 'resp-p01', status: 'completed', output: [] } },
    })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        call_id: 'call-after-done',
        response_id: 'resp-stale-1',
        name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
        arguments: JSON.stringify({ action: 'click', x: 100, y: 100 }),
      },
    })
    expect(findToolReplyOutput(bridge, 'call-after-done')).toMatchObject({ status: 'rejected', reason: 'unattributed_utterance' })

    // Trigger Tier-1 navigation reflex with spokenAck (sending client response.create -> resp-ack-1) and verify
    // client-initiated ack responses can never attribute fast actions to speech.
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-t1' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-t1' } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-t1', transcript: '下一页' },
    })
    await vi.waitFor(() => { expect(findSentPayloads(bridge, 'response.create').length).toBeGreaterThanOrEqual(1) })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-ack-1' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        call_id: 'call-from-ack',
        response_id: 'resp-ack-1',
        name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
        arguments: JSON.stringify({ action: 'click', x: 100, y: 100 }),
      },
    })
    expect(findToolReplyOutput(bridge, 'call-from-ack')).toMatchObject({ status: 'rejected', reason: 'unattributed_utterance' })
    expect(dispatchSkydiveOmniAction).toHaveBeenCalledTimes(1)
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.done', response: { id: 'resp-ack-1', status: 'completed', output: [] } },
    })

    // 2. P0-4: Early queuedOmni must be rejected when final ASR contains negation ("不要点那个按钮").
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-neg' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-neg' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-neg' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        call_id: 'call-neg',
        response_id: 'resp-neg',
        name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
        arguments: JSON.stringify({ action: 'click', x: 500, y: 500 }),
      },
    })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-neg', transcript: '不要点那个按钮' },
    })
    await vi.waitFor(() => {
      expect(findToolReplyOutput(bridge, 'call-neg')).toMatchObject({ status: 'rejected', reason: 'negated_utterance' })
    })
    expect(dispatchSkydiveOmniAction).toHaveBeenCalledTimes(1)
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.done', response: { id: 'resp-neg', status: 'cancelled', output: [] } },
    })

    // 3. P1-4: Unsolicited WebRTC assistant audio transcript without playback grant triggers response.cancel to stop RTP audio leak.
    const cancelCountBeforeUnsolicited = findSentPayloads(bridge, 'response.cancel').length
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-rtp' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-rtp' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-unsolicited' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.audio_transcript.delta', response_id: 'resp-unsolicited', delta: '我已经帮你点好了' },
    })
    await flushMicrotasks()
    expect(findSentPayloads(bridge, 'response.cancel').length).toBeGreaterThan(cancelCountBeforeUnsolicited)
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.done', response: { id: 'resp-unsolicited', status: 'cancelled', output: [] } },
    })

    // 4. P1-4: Mute + immediate unmute clears pending input_audio_buffer.clear barrier so next speech is not dropped.
    bridge.emitClientJson({ type: 'skydive-input', muted: true })
    bridge.emitClientJson({ type: 'skydive-input', muted: false })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-unmute' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-unmute' } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-unmute', transcript: '点一下左下角按钮' },
    })
    await flushMicrotasks()
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-unmute' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        call_id: 'call-unmute',
        response_id: 'resp-unmute',
        name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
        arguments: JSON.stringify({ action: 'click', x: 100, y: 900 }),
      },
    })
    await vi.waitFor(() => { expect(dispatchSkydiveOmniAction).toHaveBeenCalledTimes(2) })
  })

  it('P1-2: noise speech_started + noise ASR interrupting in-flight direct_stream settles back to listening and clears skydiveCommand', async () => {
    const built = createTestAgent('sess-voice-p12')
    const hostCtx = new Context()
    cleanups.push(() => hostCtx.fiber.dispose())
    let resolveDirect: ((value: { handled: boolean; reason?: string }) => void) | undefined
    let directSignal: AbortSignal | undefined
    let directMessageId = ''
    const dispatchSkydiveDirectStream = vi.fn(
      (_sessionId: string, req: { readonly messageId: string }, signal: AbortSignal) =>
        new Promise<{ handled: boolean; reason?: string }>((resolve) => {
          directMessageId = req.messageId
          directSignal = signal
          resolveDirect = resolve
        }),
    )
    const pulseKey: string = 'avenloDesktopPulse'
    hostCtx.provide(pulseKey, {
      current: () => ({ enabled: true, category: 'browsing', paused: false, continuousCategoryMs: 0 }),
      isLiveVisionActive: () => true,
      interruptForRedirect: vi.fn(() => true),
      dispatchSkydiveDirectStream,
    })

    let providerEvents!: VoiceProviderEvents
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, ev) => {
        providerEvents = ev
        return {
          kind: 'aliyun',
          callId: 'p12-call',
          transport: 'aliyun-websocket',
          sessionOwned: false,
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, ctx: hostCtx })
    const call = await registry.start({ sessionId: 'sess-voice-p12', skydive: true })
    cleanups.push(() => call.close())
    const phases: string[] = []
    call.subscribe((ev: LiveUiEvent) => {
      if (ev.type === 'phase') phases.push(ev.phase)
    })

    providerEvents.onEvent({ type: 'user.speech.started', itemId: 'u-cmd' })
    providerEvents.onFinalTranscript?.('u-cmd', '打开微信')
    await vi.waitFor(() => { expect(dispatchSkydiveDirectStream).toHaveBeenCalledTimes(1) })
    expect(phases.at(-1)).toBe('working')
    expect(registry.currentSkydiveInstruction('sess-voice-p12', directMessageId)).toBe('打开微信')

    // Unverified noise speech_started interrupts direct_stream, followed by noise ASR ("嗯").
    providerEvents.onEvent({ type: 'user.speech.started', itemId: 'u-noise' })
    expect(directSignal?.aborted).toBe(true)
    expect(registry.currentSkydiveInstruction('sess-voice-p12', directMessageId)).toBeUndefined()
    expect(phases.at(-1)).toBe('listening')

    providerEvents.onFinalTranscript?.('u-noise', '嗯')
    resolveDirect?.({ handled: false, reason: 'aborted' })
    await flushMicrotasks()
    expect(registry.currentSkydiveInstruction('sess-voice-p12', directMessageId)).toBeUndefined()
    expect(phases.at(-1)).toBe('listening')
  })

  it('P1-4: WebRTC outbound rollback on open-channel error and tail preservation on flush error', async () => {
    const errors: string[] = []
    const session = new AliyunWebRtcSession(
      {
        apiKey: 'sk-test',
        baseUrl: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
        model: 'qwen3-omni-flash-realtime',
      },
      'https://dashscope.aliyuncs.com/api/v1/realtime',
      SAMPLE_OFFER,
      {
        realtimeSessionId: 'call-outbound',
        sessionId: 'sess-outbound',
        voice: 'Cherry',
        instructions: '',
        skydive: true,
        signal: new AbortController().signal,
      },
      {
        onEvent: (ev) => {
          if (ev.type === 'error') errors.push(ev.message)
        },
        onAudio: () => {},
        onClose: () => {},
      },
      { fetchImpl: fakeSdpFetch },
    )
    await session.connect()
    cleanups.push(() => session.close())

    // Queue 2 frames before channel opens; fail on first flush send and verify second frame is NOT lost.
    await session.send({ type: 'delegation.context.append', delegation_item_id: 'd1', channel: 'commentary', content: [{ type: 'input_text', text: 'first' }] })
    await session.send({ type: 'delegation.context.append', delegation_item_id: 'd2', channel: 'commentary', content: [{ type: 'input_text', text: 'second' }] })
    const sentPayloads: Record<string, unknown>[] = []
    let failNext = true
    session.attachWebRtcSender((payload) => {
      if (failNext) {
        failNext = false
        throw new Error('bridge_write_failed')
      }
      sentPayloads.push(payload)
    })
    session.handleWebRtcOpen()
    // First frame failed during flush and stayed at head; second open flushes all preserved frames.
    session.handleWebRtcOpen()
    const texts = sentPayloads
      .filter(p => p.type === 'conversation.item.create')
      .map(p => JSON.stringify(p))
    expect(texts.some(t => t.includes('first'))).toBe(true)
    expect(texts.some(t => t.includes('second'))).toBe(true)

    // Now fail during strict #dispatchCreateSlot on open channel -> slot must roll back so next speakable succeeds immediately.
    failNext = true
    await session.send({ type: 'session.context.append', channel: 'speakable', content: [{ type: 'input_text', text: 'fail-ack' }] })
    expect(errors.length).toBeGreaterThanOrEqual(1)
    const beforeCreates = sentPayloads.filter(p => p.type === 'response.create').length
    await session.send({ type: 'session.context.append', channel: 'speakable', content: [{ type: 'input_text', text: 'next-ack' }] })
    expect(sentPayloads.filter(p => p.type === 'response.create').length).toBe(beforeCreates + 1)
  })

  it('P2: regex negation/word boundaries, "喂" greeting consistency, and lean Skydive prompt gating', () => {
    expect(classifySkydiveVoiceReflex('点击打开')).toMatchObject({ kind: 'click_target', targetLabel: '打开' })
    expect(classifySkydiveVoiceReflex('点一下搜索')).toMatchObject({ kind: 'click_target', targetLabel: '搜索' })
    expect(classifySkydiveVoiceReflex('不要点确认')).toBeUndefined()
    expect(classifySkydiveVoiceReflex('别点关闭')).toBeUndefined()
    expect(isSingleStepOmniFastActionCandidate('不要点右上角按钮')).toBe(false)
    expect(isSingleStepOmniFastActionCandidate('good morning')).toBe(false)
    expect(isDirectStreamDesktopCommand('不要打开微信')).toBe(false)
    expect(isDirectStreamDesktopCommand('background music')).toBe(false)
    expect(isDirectStreamDesktopCommand('click submit')).toBe(true)

    expect(isLikelySkydiveNoiseTranscript('喂')).toBe(false)
    expect(classifyVoiceUtterance('喂')).toBe('greeting')

    const audioOnlySkydive = renderLiveInstructions('', { skydive: true, shareScreen: false })
    expect(audioOnlySkydive).not.toContain('skydive_fast_action')
    expect(audioOnlySkydive).not.toContain('knowledge base')
    const screenSkydive = renderLiveInstructions('', { skydive: true, shareScreen: true })
    expect(screenSkydive).toContain('skydive_fast_action')

    for (const negated of [
      '别删除这个文件',
      '别双击那个按钮',
      '别右键',
      '别保存',
      '别回车',
      '别翻页',
      '别关掉',
      'stop clicking',
      'stop deleting',
    ]) {
      expect(isSingleStepOmniFastActionCandidate(negated), negated).toBe(false)
      expect(isDirectStreamDesktopCommand(negated), negated).toBe(false)
    }
  })

  it('P0-1 & P0-4 & P1-4 review regressions: cancelled unsolicited RTP wakes awaiting_omni fast without hangup, overlapping cancelled response.done never poisons next utterance, cancelSpeech clears #speechItemId, and outbound preserves strict FIFO', async () => {
    const built = createTestAgent('sess-voice-rc-2')
    const hostCtx = new Context()
    cleanups.push(() => hostCtx.fiber.dispose())
    const dispatchSkydiveOmniAction = vi.fn(async () => ({
      handled: true,
      delegate: false,
      performed: 'click',
      snappedTo: '目标按钮',
    }))
    const captureSkydiveInitialFrame = vi.fn(async () => undefined)
    const pulseKey: string = 'avenloDesktopPulse'
    hostCtx.provide(pulseKey, {
      current: () => ({ enabled: true, category: 'browsing', paused: false, continuousCategoryMs: 0 }),
      isLiveVisionActive: () => true,
      dispatchSkydiveOmniAction,
      captureSkydiveInitialFrame,
    })

    const provider = new AliyunVoiceProvider(
      async () => ({
        apiKey: 'sk-test-webrtc-2',
        baseUrl: 'http://127.0.0.1:9999/api-ws/v1/realtime',
        model: 'qwen3-omni-flash-realtime',
        workspaceId: 'ws-test',
      }),
      { allowLoopback: true, fetchImpl: fakeSdpFetch },
    )
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, ctx: hostCtx })
    const handle = await registry.start({
      sessionId: 'sess-voice-rc-2',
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

    // 1. Overlapping cancelled resp-old arriving AFTER speech_started(u2) must NOT poison u2's #speechItemId.
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-old' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-old' } } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-next' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.done', response: { id: 'resp-old', status: 'cancelled', output: [] } } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-next' } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-next', transcript: '点一下中间按钮' },
    })
    await flushMicrotasks()
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-next' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        call_id: 'call-next',
        response_id: 'resp-next',
        name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
        arguments: JSON.stringify({ action: 'click', x: 500, y: 500 }),
      },
    })
    await vi.waitFor(() => { expect(dispatchSkydiveOmniAction).toHaveBeenCalledTimes(1) })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.done', response: { id: 'resp-next', status: 'completed', output: [] } },
    })

    // 2. Unsolicited RTP delta during awaiting_omni cancels response, and its cancelled response.done wakes awaiting_omni
    // immediately (well under the 100ms timeout) to fall back to the agent instead of stalling.
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-unsol' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-unsol' } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-unsol', transcript: '点一下设置图标' },
    })
    await flushMicrotasks()
    const tBeforeCancelDone = performance.now()
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-unsol' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.audio_transcript.delta', response_id: 'resp-unsol', delta: '好的' },
    })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.done', response: { id: 'resp-unsol', status: 'cancelled', output: [] } },
    })
    await vi.waitFor(() => { expect(built.followup).toHaveBeenCalledTimes(1) }, { timeout: 500 })
    expect(performance.now() - tBeforeCancelDone).toBeLessThan(80)

    // 3. Direct session check: cancelSpeech() after ASR clears #speechItemId, late speech_stopped cannot resurrect it,
    // and #enqueueOutbound preserves strict FIFO when a queued head frame previously failed.
    const endedCalls: Array<{ hadFastAction: boolean; itemId: string | undefined; cancelled: boolean | undefined }> = []
    const directFastActions = vi.fn()
    const session = new AliyunWebRtcSession(
      {
        apiKey: 'sk-test',
        baseUrl: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
        model: 'qwen3-omni-flash-realtime',
      },
      'https://dashscope.aliyuncs.com/api/v1/realtime',
      SAMPLE_OFFER,
      {
        realtimeSessionId: 'call-fifo',
        sessionId: 'sess-fifo',
        voice: 'Cherry',
        instructions: '',
        skydive: true,
        signal: new AbortController().signal,
      },
      {
        onEvent: () => {},
        onAudio: () => {},
        onClose: () => {},
        onSkydiveFastAction: directFastActions,
        onProviderResponseEnded: (hadFastAction, itemId, cancelled) => {
          endedCalls.push({ hadFastAction, itemId, cancelled })
        },
      },
      { fetchImpl: fakeSdpFetch },
    )
    await session.connect()
    cleanups.push(() => session.close())
    const sent: Record<string, unknown>[] = []
    let failCount = 0
    session.attachWebRtcSender((payload) => {
      if (failCount > 0) {
        failCount -= 1
        throw new Error('transient_send_error')
      }
      sent.push(payload)
    })
    session.handleWebRtcOpen()

    // (a) Post-ASR cancelSpeech clears #speechItemId; even after unsolicited suppression lifts via client ack,
    // late speech_stopped(u-done) cannot resurrect u-done so stray fast actions are rejected.
    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_started', item_id: 'u-done' })
    session.handleWebRtcEvent({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u-done',
      transcript: '测试取消',
    })
    await session.cancelSpeech()
    await session.send({ type: 'session.context.append', channel: 'speakable', content: [{ type: 'input_text', text: 'ack' }] })
    session.handleWebRtcEvent({ type: 'response.created', response: { id: 'resp-ack-clear' } })
    session.handleWebRtcEvent({ type: 'response.done', response: { id: 'resp-ack-clear', status: 'completed', output: [] } })
    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_stopped', item_id: 'u-done' })
    session.handleWebRtcEvent({
      type: 'response.function_call_arguments.done',
      call_id: 'call-resurrect',
      response_id: 'resp-resurrect',
      name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
      arguments: JSON.stringify({ action: 'click', x: 100, y: 100 }),
    })
    expect(directFastActions).not.toHaveBeenCalled()
    const rejectReply = sent.find((p) => {
      const item = p.item as Record<string, unknown> | undefined
      return item?.call_id === 'call-resurrect'
    })
    expect(rejectReply).toBeDefined()
    expect(JSON.parse(String((rejectReply?.item as Record<string, unknown>).output))).toMatchObject({
      status: 'rejected',
      reason: 'unattributed_utterance',
    })

    // Strict FIFO on open-channel failure: frame A fails and stays in queue; frame B MUST NOT overtake frame A.
    sent.length = 0
    failCount = 1
    await session.send({ type: 'delegation.context.append', delegation_item_id: 'da', channel: 'commentary', content: [{ type: 'input_text', text: 'ORDER_A' }] })
    await session.send({ type: 'delegation.context.append', delegation_item_id: 'db', channel: 'commentary', content: [{ type: 'input_text', text: 'ORDER_B' }] })
    const itemTexts = sent
      .filter(p => p.type === 'conversation.item.create')
      .map(p => JSON.stringify(p))
    const idxA = itemTexts.findIndex(t => t.includes('ORDER_A'))
    const idxB = itemTexts.findIndex(t => t.includes('ORDER_B'))
    expect(idxA).toBeGreaterThanOrEqual(0)
    expect(idxB).toBeGreaterThan(idxA)
    expect(endedCalls.every(c => c.cancelled !== true || !c.hadFastAction)).toBe(true)
  })

  it('Gap 1: WebRTC awaiting_omni uses 2500ms WAN budget, extends once to 5000ms on skydive_fast_action output_item.added/delta, and keeps 0ms early wake on response.done/explicit escalation', async () => {
    vi.useFakeTimers()
    cleanups.push(() => { vi.useRealTimers() })

    expect(OMNI_FAST_ACTION_INITIAL_WAIT_MS).toBe(2_500)
    expect(OMNI_FAST_ACTION_EXTENDED_WAIT_MS).toBe(5_000)

    const built = createTestAgent('sess-voice-gap1')
    const hostCtx = new Context()
    cleanups.push(() => hostCtx.fiber.dispose())
    const dispatchSkydiveOmniAction = vi.fn(async () => ({
      handled: true,
      delegate: false,
      performed: 'click',
      snappedTo: '导出',
    }))
    const pulseKey: string = 'avenloDesktopPulse'
    hostCtx.provide(pulseKey, {
      current: () => ({ enabled: true, category: 'browsing', paused: false, continuousCategoryMs: 0 }),
      isLiveVisionActive: () => true,
      interruptForRedirect: vi.fn(() => false),
      dispatchSkydiveOmniAction,
      prewarmSkydivePerception: vi.fn(),
    })

    const fakeSdpFetch: typeof fetch = async () =>
      new Response(SAMPLE_ANSWER, { status: 200, headers: { 'content-type': 'application/sdp' } })
    const provider = new AliyunVoiceProvider(
      async () => ({
        baseUrl: 'http://127.0.0.1:9999/api-ws/v1/realtime',
        apiKey: 'sk-test-gap1',
        model: 'qwen3-omni-flash-realtime',
        workspaceId: 'ws-test',
      }),
      { allowLoopback: true, fetchImpl: fakeSdpFetch },
    )
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, ctx: hostCtx, turnSettleMs: 0 })
    const handle = await registry.start({
      sessionId: 'sess-voice-gap1',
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

    // 1. Tool call finishing at 900ms (past Qwen3.8-Omni WAN TTFT, within 2500ms budget) executes directly without fallback.
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-wan-180' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-wan-180' } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-wan-180', transcript: '点一下右上角按钮' },
    })
    await vi.advanceTimersByTimeAsync(900)
    expect(built.followup).not.toHaveBeenCalled()
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-wan-180' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        call_id: 'call-wan-180',
        response_id: 'resp-wan-180',
        name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
        arguments: JSON.stringify({ action: 'click', x: 880, y: 120 }),
      },
    })
    await Promise.resolve()
    expect(dispatchSkydiveOmniAction).toHaveBeenCalledTimes(1)
    expect(built.followup).not.toHaveBeenCalled()
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.done', response: { id: 'resp-wan-180', status: 'completed', output: [] } } })

    // 2. output_item.added at 2000ms extends deadline once to 5000ms so streaming JSON finishing at 3200ms is NOT aborted at 2500ms!
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-stream-420' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-stream-420' } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-stream-420', transcript: '点一下导出按钮' },
    })
    await vi.advanceTimersByTimeAsync(2_000)
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-stream-420' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.output_item.added',
        response_id: 'resp-stream-420',
        item: { id: 'out-420', type: 'function_call', call_id: 'call-stream-420', name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL },
      },
    })
    // Advance past 2500ms initial deadline (to 2900ms) and send a delta without repeating tool name.
    await vi.advanceTimersByTimeAsync(900)
    expect(built.followup).not.toHaveBeenCalled()
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.delta',
        response_id: 'resp-stream-420',
        item_id: 'out-420',
        call_id: 'call-stream-420',
        delta: '{"action":"click"',
      },
    })
    await vi.advanceTimersByTimeAsync(300) // total 3200ms
    expect(built.followup).not.toHaveBeenCalled()
    // .done omits name and relies on #callToolNames recorded from output_item.added
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        response_id: 'resp-stream-420',
        item_id: 'out-420',
        call_id: 'call-stream-420',
        arguments: JSON.stringify({ action: 'click', x: 400, y: 300 }),
      },
    })
    await Promise.resolve()
    expect(dispatchSkydiveOmniAction).toHaveBeenCalledTimes(2)
    expect(built.followup).not.toHaveBeenCalled()
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.done', response: { id: 'resp-stream-420', status: 'completed', output: [] } } })

    // 3. Repeated deltas NEVER push extended deadline past 5000ms hard cap; fallback fires cleanly at 5000ms if .done never lands.
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-cap-650' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-cap-650' } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-cap-650', transcript: '点一下左侧图标' },
    })
    await vi.advanceTimersByTimeAsync(1_000)
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-cap-650' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.delta',
        response_id: 'resp-cap-650',
        call_id: 'call-cap-650',
        name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
        delta: '{"action":',
      },
    })
    await vi.advanceTimersByTimeAsync(3_500) // total 4500ms
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.delta',
        response_id: 'resp-cap-650',
        call_id: 'call-cap-650',
        name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
        delta: '"click"',
      },
    })
    expect(built.followup).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(505) // total 5005ms -> past 5000ms hard cap
    expect(built.followup).toHaveBeenCalledTimes(1)
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.done', response: { id: 'resp-cap-650', status: 'cancelled', output: [] } } })

    // 4. Explicit voice_delegate_task wakes immediately at 0ms instead of waiting for the 2500ms budget!
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-other-tool' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-other-tool' } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-other-tool', transcript: '点一下底部按钮' },
    })
    await vi.advanceTimersByTimeAsync(100)
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-other-tool' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        response_id: 'resp-other-tool',
        call_id: 'call-other',
        name: 'voice_delegate_task',
        arguments: JSON.stringify({ text: '点一下底部按钮' }),
      },
    })
    await Promise.resolve()
    expect(built.followup).toHaveBeenCalledTimes(2)
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.done', response: { id: 'resp-other-tool', status: 'completed', output: [] } } })

    // 5. Early output_item.added arriving BEFORE verified final ASR preserves the 5000ms budget once ASR completes,
    // and mid-stream response.done (failed/empty) still wakes immediately at 0ms.
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-early-start' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-early-start' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-early-start' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.output_item.added',
        response_id: 'resp-early-start',
        item: { id: 'out-early', type: 'function_call', call_id: 'call-early', name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL },
      },
    })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-early-start', transcript: '点一下保存图标' },
    })
    await vi.advanceTimersByTimeAsync(2_700) // past 2500ms -> still held by extended 5000ms budget!
    expect(built.followup).toHaveBeenCalledTimes(2)
    // Now provider finishes with failure/no fast action -> wakes at 0ms!
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.done', response: { id: 'resp-early-start', status: 'failed', output: [] } },
    })
    await Promise.resolve()
    expect(built.followup).toHaveBeenCalledTimes(3)

    // 6. Noise ASR clears earlyOmniStartedItemId, and a late delta without response_id from a cancelled call
    // MUST NOT extend a new utterance's 260ms budget.
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-noise-start' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-noise-start' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-noise-start' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.output_item.added',
        response_id: 'resp-noise-start',
        item: { id: 'out-noise', type: 'function_call', call_id: 'call-noise', name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL },
      },
    })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-noise-start', transcript: '嗯' },
    })
    await vi.advanceTimersByTimeAsync(700)
    expect(built.followup).toHaveBeenCalledTimes(3)

    // New utterance cancels resp-noise-start; a late delta for call-noise omitting response_id MUST be dropped.
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-fresh-after-cancel' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-fresh-after-cancel' } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-fresh-after-cancel', transcript: '点一下刷新按钮' },
    })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.delta',
        call_id: 'call-noise',
        delta: '{"action":"click"}',
      },
    })
    await vi.advanceTimersByTimeAsync(2_505)
    expect(built.followup).toHaveBeenCalledTimes(4)

    // 7. Finished/failed response IDs NEVER re-attribute late tool calls onto a subsequent utterance,
    // and early response.done (no fast action) arriving before ASR while a prior skydiveCommand is active
    // still wakes at 0ms instead of stalling 260ms!
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-dead-1' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-dead-1' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-dead-1' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.output_item.added',
        response_id: 'resp-dead-1',
        item: { id: 'out-dead-1', type: 'function_call', call_id: 'call-dead-1', name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL },
      },
    })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.done', response: { id: 'resp-dead-1', status: 'failed', output: [] } },
    })

    // Start brand new utterance u-live-2 while skydiveCommand from followup #4 is still active.
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-live-2' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-live-2' } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-live-2', transcript: '点一下刷新按钮' },
    })
    // Late .delta and .done for finished resp-dead-1 MUST be dropped (never execute on u-live-2 and never extend 260ms!).
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.delta',
        response_id: 'resp-dead-1',
        call_id: 'call-dead-1',
        name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
        delta: '{"action":"click"}',
      },
    })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        response_id: 'resp-dead-1',
        call_id: 'call-dead-1',
        name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
        arguments: JSON.stringify({ action: 'click', x: 100, y: 100 }),
      },
    })
    await Promise.resolve()
    expect(dispatchSkydiveOmniAction).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(2_505)
    expect(built.followup).toHaveBeenCalledTimes(5)

    // 8. Early response.done (no fast action) BEFORE ASR while prior skydiveCommand is active preserves 0ms wakeup!
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-early-noact' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-early-noact' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-early-noact' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.done', response: { id: 'resp-early-noact', status: 'completed', output: [] } },
    })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-early-noact', transcript: '点一下设置图标' },
    })
    await Promise.resolve()
    expect(built.followup).toHaveBeenCalledTimes(6)

    // 9. Early output_item.added 200ms before ASR budgets remaining 450ms (650ms from start, not 850ms) and
    // response.output_item.done executes idempotently when function_call_arguments.done is omitted.
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-early-200' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-early-200' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-early-200' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.output_item.added',
        response_id: 'resp-early-200',
        item: { id: 'out-200', type: 'function_call', call_id: 'call-200', name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL },
      },
    })
    await vi.advanceTimersByTimeAsync(200)
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-early-200', transcript: '点一下确定按钮' },
    })
    await vi.advanceTimersByTimeAsync(400) // 600ms since output_item.added -> still waiting
    expect(built.followup).toHaveBeenCalledTimes(6)
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.output_item.done',
        response_id: 'resp-early-200',
        item: {
          id: 'out-200',
          type: 'function_call',
          call_id: 'call-200',
          name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL,
          arguments: JSON.stringify({ action: 'click', x: 500, y: 500 }),
        },
      },
    })
    // Duplicate output_item.done or function_call_arguments.done must remain idempotent!
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.function_call_arguments.done',
        response_id: 'resp-early-200',
        item_id: 'out-200',
        call_id: 'call-200',
        arguments: JSON.stringify({ action: 'click', x: 500, y: 500 }),
      },
    })
    await Promise.resolve()
    expect(dispatchSkydiveOmniAction).toHaveBeenCalledTimes(3)
    expect(built.followup).toHaveBeenCalledTimes(6)

    // 10. Non-skydive WebRTC call resolves voice_end_call when name only appears on output_item.added and .done omits name.
    const endCalls: Array<{ callId: string; reason?: string }> = []
    const nonSkydiveSession = new AliyunWebRtcSession(
      {
        apiKey: 'sk-test-endcall',
        baseUrl: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
        model: 'qwen3-omni-flash-realtime',
      },
      'https://dashscope.aliyuncs.com/api/v1/realtime',
      SAMPLE_OFFER,
      {
        realtimeSessionId: 'call-non-skydive-end',
        sessionId: 'sess-non-skydive-end',
        voice: 'Cherry',
        instructions: '',
        signal: new AbortController().signal,
      },
      {
        onEvent: () => {},
        onClose: () => {},
        onEndCallRequested: (callId, reason) => { endCalls.push({ callId, ...(reason === undefined ? {} : { reason }) }) },
      },
      { fetchImpl: fakeSdpFetch },
    )
    await nonSkydiveSession.connect()
    cleanups.push(() => nonSkydiveSession.close())
    nonSkydiveSession.attachWebRtcSender(() => {})
    nonSkydiveSession.handleWebRtcOpen()
    nonSkydiveSession.handleWebRtcEvent({ type: 'response.created', response: { id: 'resp-end' } })
    nonSkydiveSession.handleWebRtcEvent({
      type: 'response.output_item.added',
      response_id: 'resp-end',
      item: { id: 'out-end', type: 'function_call', call_id: 'call-end', name: 'voice_end_call' },
    })
    nonSkydiveSession.handleWebRtcEvent({
      type: 'response.function_call_arguments.done',
      response_id: 'resp-end',
      item_id: 'out-end',
      call_id: 'call-end',
      arguments: JSON.stringify({ reason: 'user_said_bye' }),
    })
    expect(endCalls).toEqual([{ callId: 'call-end', reason: JSON.stringify({ reason: 'user_said_bye' }) }])

    // 11. Stale response-less output_item.added from an earlier speechSeq MUST NOT leak across barge-in into the next turn,
    // and early output_item.added 200ms before ASR after omni_completed caps total wait at 650ms (450ms post-ASR).
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.done', response: { id: 'resp-early-200', status: 'completed', output: [] } } })
    // Turn A emits output_item.added WITHOUT response_id (no response.created), then user barges in with Turn B.
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-seq-a' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-seq-a' } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.output_item.added',
        item: { id: 'out-seq-a', type: 'function_call', call_id: 'call-seq-a', name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL },
      },
    })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-seq-b' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-seq-b' } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-seq-b', transcript: '点一下保存图标' },
    })
    // Late response-less delta/done for call-seq-a MUST be dropped due to speechSeq mismatch!
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.function_call_arguments.delta', call_id: 'call-seq-a', delta: '{"action":"click"}' },
    })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'response.function_call_arguments.done', call_id: 'call-seq-a', arguments: JSON.stringify({ action: 'click', x: 50, y: 50 }) },
    })
    await Promise.resolve()
    expect(dispatchSkydiveOmniAction).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(2_505)
    expect(built.followup).toHaveBeenCalledTimes(7)

    // 12. Early output_item.added 200ms before ASR times out at 4800ms post-ASR (5000ms total, not 5200ms).
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_started', item_id: 'u-early-cap' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'input_audio_buffer.speech_stopped', item_id: 'u-early-cap' } })
    bridge.emitClientJson({ type: 'webrtc-event', payload: { type: 'response.created', response: { id: 'resp-early-cap' } } })
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: {
        type: 'response.output_item.added',
        response_id: 'resp-early-cap',
        item: { id: 'out-early-cap', type: 'function_call', call_id: 'call-early-cap', name: ALIYUN_SKYDIVE_FAST_ACTION_TOOL },
      },
    })
    await vi.advanceTimersByTimeAsync(200)
    bridge.emitClientJson({
      type: 'webrtc-event',
      payload: { type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-early-cap', transcript: '点一下导出图标' },
    })
    await vi.advanceTimersByTimeAsync(4_750) // 4950ms since output_item.added -> still waiting
    expect(built.followup).toHaveBeenCalledTimes(7)
    await vi.advanceTimersByTimeAsync(55) // 5005ms since output_item.added -> falls back!
    expect(built.followup).toHaveBeenCalledTimes(8)
  })
})
