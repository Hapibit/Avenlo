import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { Socket } from 'node:net'
import { Duplex } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer, type WebSocket as WsSocket } from 'ws'
import type { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, LlmAttemptId, type LlmCallControls } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { AliyunSocketCloseTimeoutError, trackClose, type VoiceSocket } from '../src/aliyun/asr.ts'
import { AliyunVoiceProvider } from '../src/aliyun/client.ts'
import { createAliyunTts } from '../src/aliyun/tts.ts'
import { LiveCallRegistry, type LiveCallHandle, type LiveUiEvent } from '../src/controller.ts'
import { computeVoiceContinuationRemainingMs, VOICE_CONTINUATION_MAX_MS, VoiceInputBuffer } from '../src/controller-helpers.ts'
import { LIVE_AUDIO_PATH, LIVE_CALLS_PATH, LIVE_EVENTS_PATH } from '../src/ids.ts'
import { PTT_RELEASE_SILENCE_BYTES } from '../src/protocol.ts'
import { AliyunSessionVoiceProvider } from '../src/provider/aliyun-asr-tts.ts'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.ts'
import { AUDIO_WS_HEARTBEAT_INTERVAL_MS, AUDIO_WS_MAX_PAYLOAD_BYTES, registerLiveVoiceRoutes } from '../src/routes.ts'
import { closeWebSocket } from '../src/socket-close.ts'
import { SpokenStreamExtractor } from '../src/text.ts'
import { createHttpExchange, createTestAgent, createTestRegistry, installMockVoiceEphemeralLlm, mountRouteRegistry } from './test-doubles.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve()
}

type MockAuxRoute = { readonly provider: string; readonly model: string }
type MockAuxPrimary = MockAuxRoute | (() => MockAuxRoute | undefined | Promise<MockAuxRoute | undefined>) | undefined

function installMockVoiceAuxiliaryModel(ctx: Context, fallbackRoute: MockAuxRoute = { provider: 'mock', model: 'mock' }): void {
  if (ctx.get('auxiliaryModel') !== undefined) return
  const tasks = new Map<string, object[]>()
  ctx.reflect.provide('auxiliaryModel', {
    tasks,
    preferences: new Map<string, () => object>(),
    checkDeclaration: () => {},
    register: (descriptor: { readonly id: string }) => {
      const list = tasks.get(descriptor.id) ?? []
      list.push(descriptor)
      tasks.set(descriptor.id, list)
      return () => {
        const current = tasks.get(descriptor.id)
        if (current !== undefined) tasks.set(descriptor.id, current.filter(item => item !== descriptor))
      }
    },
    select: async (_descriptor: unknown, _warn: unknown, primary: MockAuxPrimary) => {
      const raw = typeof primary === 'function' ? await primary() : primary
      const route = raw !== undefined ? { provider: raw.provider, model: raw.model } : fallbackRoute
      return { route, configure: (controls: LlmCallControls) => controls }
    },
  })
}

async function waitFor<T>(check: () => T | undefined, timeoutMs = 4_000): Promise<T> {
  const startedAt = Date.now()
  while (true) {
    const value = check()
    if (value !== undefined) return value
    if (Date.now() - startedAt > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('voice backend P0/P1/P2 regression coverage', () => {
  it('handles /audio WS playback-drained and __ptt_commit__ once via attachAudio without double listener', async () => {
    const built = createTestAgent('audio-dedup-s1')
    const sendAudio = vi.fn(async (_pcm: Buffer) => {})
    const provider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: true,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async () => ({
        kind: 'aliyun',
        callId: 'audio-dedup-call',
        transport: 'aliyun-websocket',
        sessionOwned: true,
        connect: async () => {},
        send: async () => {},
        sendAudio,
        cancelSpeech: async () => {},
        close: async () => {},
      }),
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const realCall = await registry.start({ sessionId: 'audio-dedup-s1' })
    cleanups.push(() => realCall.close())

    const notifySpy = vi.fn()
    const spiedCall: LiveCallHandle = {
      ...realCall,
      notifyPlaybackDrained: (id) => {
        notifySpy(id)
        realCall.notifyPlaybackDrained?.(id)
      },
    }
    const origGet = registry.get.bind(registry)
    vi.spyOn(registry, 'get').mockImplementation(token => (token === realCall.callToken ? spiedCall : origGet(token)))

    const { ctx, upgrades } = await mountRouteRegistry(registry, registerLiveVoiceRoutes)
    cleanups.push(() => ctx.fiber.dispose())

    const upgradeHandler = upgrades.get(LIVE_AUDIO_PATH)
    expect(upgradeHandler).toBeDefined()

    const server = createServer()
    server.on('upgrade', (req, socket, head) => {
      if (socket instanceof Socket) upgradeHandler!(req, socket, head)
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    cleanups.push(async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    })

    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('expected numeric port')
    const client = new WebSocket(`ws://127.0.0.1:${address.port}${LIVE_AUDIO_PATH}?call=${realCall.callToken}`)
    cleanups.push(() => { client.terminate() })
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => { resolve() })
      client.once('error', reject)
    })

    client.send(JSON.stringify({ type: 'playback-drained', responseId: '__ptt_commit__:1' }))
    await waitFor(() => (sendAudio.mock.calls.length > 0 ? true : undefined))
    await new Promise(resolve => setTimeout(resolve, 40))

    // Sent once via attachAudio -> handlePlaybackDrained -> setPushToTalk(false) (10_240 byte / 320ms silence tail),
    // and never re-dispatched by a duplicate routes.ts message listener.
    expect(sendAudio).toHaveBeenCalledTimes(1)
    expect(sendAudio.mock.calls[0]?.[0].length).toBe(PTT_RELEASE_SILENCE_BYTES)
    expect(notifySpy).not.toHaveBeenCalled()
  })

  it('aborts step stream speech on committed assistant/attempt end frame and speaks retried assistant/message', async () => {
    const built = createTestAgent('attempt-abort-s1')
    let events!: VoiceProviderEvents
    const speakSegment = vi.fn(async (_text: string, _id: string, _opts?: { finish?: boolean }) => {})
    const finishSpeech = vi.fn(async (_id: string) => {})
    const cancelSpeech = vi.fn(async () => {})
    const provider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: true,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, nextEvents) => {
        events = nextEvents
        return {
          kind: 'aliyun',
          callId: 'attempt-call',
          transport: 'aliyun-websocket',
          sessionOwned: true,
          speakSegment,
          finishSpeech,
          cancelSpeech,
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'attempt-abort-s1' })
    cleanups.push(() => call.close())

    events.onFinalTranscript?.('u-att-1', '查一下版本')
    const msg = built.followup.mock.calls[0]?.[0]
    if (!msg) throw new Error('expected followup message')
    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: msg, turn: 1 })
    await settle()
    cancelSpeech.mockClear()

    // Failed attempt 1 streams partial text without sentence terminator, then settles as committed assistant/attempt.
    const att1 = LlmAttemptId('att-failed-1')
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'start', attemptId: att1, revision: 1, turn: 1, step: 1 },
    })
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'chunk',
        attemptId: att1,
        revision: 1,
        index: 0,
        time: 10,
        chunk: { type: 'text-delta', index: 0, text: '<spoken>失败半截测试文本' },
      },
    })
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'end',
        attemptId: att1,
        revision: 1,
        index: 1,
        outcome: { kind: 'committed', eventType: 'assistant/attempt', seq: SessionSeq(1) },
      },
    })
    await settle()
    expect(speakSegment).not.toHaveBeenCalled()

    // Failed attempt 2 already sent 1st sentence and buffered tail, then ends as
    // committed assistant/attempt -> must cancel & NOT flush tail!
    const att2 = LlmAttemptId('att-failed-2')
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'start', attemptId: att2, revision: 2, turn: 1, step: 1 },
    })
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'chunk',
        attemptId: att2,
        revision: 2,
        index: 0,
        time: 20,
        chunk: { type: 'text-delta', index: 0, text: '<spoken>第一句失误内容。未提交的尾巴' },
      },
    })
    await settle()
    expect(speakSegment).toHaveBeenCalledTimes(1)
    speakSegment.mockClear()
    cancelSpeech.mockClear()

    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'end',
        attemptId: att2,
        revision: 2,
        index: 1,
        outcome: { kind: 'committed', eventType: 'assistant/attempt', seq: SessionSeq(2) },
      },
    })
    await settle()
    expect(speakSegment).not.toHaveBeenCalled()
    expect(cancelSpeech).toHaveBeenCalledTimes(1)

    // Retry attempt 3 succeeds with committed assistant/message -> speaks cleanly.
    const att3 = LlmAttemptId('att-ok-3')
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: { type: 'start', attemptId: att3, revision: 3, turn: 1, step: 1 },
    })
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'chunk',
        attemptId: att3,
        revision: 3,
        index: 0,
        time: 30,
        chunk: { type: 'text-delta', index: 0, text: '<spoken>重试后确认的正确版本。</spoken>' },
      },
    })
    built.ctx.emit('agent/assistant-stream', {
      agent: built.agent,
      frame: {
        type: 'end',
        attemptId: att3,
        revision: 3,
        index: 1,
        outcome: { kind: 'committed', eventType: 'assistant/message', seq: SessionSeq(3) },
      },
    })
    await settle()
    expect(speakSegment).toHaveBeenCalledExactlyOnceWith('重试后确认的正确版本。', expect.any(String), { finish: true })
  })

  it('bounds WebSocket close, inference trackClose, and LiveCallSession sendChain drain without deadlocking registry', async () => {
    vi.useFakeTimers()

    // 1. closeWebSocket terminates half-open WS at 1_500ms and resolves cleanly.
    const halfOpenProps: {
      readyState: number
      close: ReturnType<typeof vi.fn>
      terminate: ReturnType<typeof vi.fn>
    } = {
      readyState: WebSocket.OPEN,
      close: vi.fn(() => { halfOpen.readyState = WebSocket.CLOSING }),
      terminate: vi.fn(() => { halfOpen.readyState = WebSocket.CLOSED }),
    }
    const halfOpen = Object.assign(new EventEmitter(), halfOpenProps)
    let wsResolved = false
    const wsClosing = closeWebSocket(halfOpen as never).then(() => { wsResolved = true })
    await vi.advanceTimersByTimeAsync(1_499)
    expect(wsResolved).toBe(false)
    expect(halfOpen.terminate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await wsClosing
    expect(wsResolved).toBe(true)
    expect(halfOpen.terminate).toHaveBeenCalledTimes(1)

    // 2. trackClose terminates hung inference socket at 2_500ms instead of waiting 10s.
    const inferenceTerminate = vi.fn()
    const hungInference: VoiceSocket & EventEmitter = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      close: vi.fn(),
      terminate: inferenceTerminate,
    })
    const closeTrackedSocket = trackClose(hungInference)
    const trackResult = closeTrackedSocket().then(
      () => 'resolved',
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    )
    await vi.advanceTimersByTimeAsync(2_499)
    expect(inferenceTerminate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await trackResult).toBe('Aliyun socket close timed out')
    expect(inferenceTerminate).toHaveBeenCalledTimes(1)

    // 3. LiveCallSession.close() times out hung sendChain after 1_000ms so Registry operationTail keeps advancing.
    const built = createTestAgent('hung-send-s1')
    const closeSpy = vi.fn(async () => {})
    let events!: VoiceProviderEvents
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, nextEvents) => {
        events = nextEvents
        return {
          kind: 'aliyun',
          callId: 'hung-send-call',
          transport: 'aliyun-websocket',
          connect: async () => {},
          send: () => new Promise<void>(() => {}),
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: closeSpy,
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const call1 = await registry.start({ sessionId: 'hung-send-s1' })
    events.onEvent({ type: 'delegation.created', item: {
      type: 'delegation', target: 'client', id: 'del-hung', content: [{ type: 'input_text', text: 'check repo' }],
    } })
    let closeDone = false
    const closing1 = call1.close().then(() => { closeDone = true })
    await vi.advanceTimersByTimeAsync(999)
    expect(closeDone).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await closing1
    expect(closeDone).toBe(true)
    expect(closeSpy).toHaveBeenCalledTimes(1)

    const call2 = await registry.start({ sessionId: 'hung-send-s1' })
    await call2.close()
  })

  it('queues same-generation Omni playback grants FIFO and switches cleanly to subsequent responses while blocking ungranted ones', async () => {
    const built = createTestAgent('omni-fifo-s1')
    let events!: VoiceProviderEvents
    const cancelSpeech = vi.fn(async () => {})
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, nextEvents) => {
        events = nextEvents
        return {
          kind: 'aliyun',
          callId: 'omni-fifo-call',
          transport: 'aliyun-websocket',
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech,
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'omni-fifo-s1' })
    cleanups.push(() => call.close())

    const audioFrames: (Buffer | string)[] = []
    const socket = Object.assign(new Duplex({ read() {}, write(_c, _e, cb) { cb() } }), {
      send: vi.fn((data: Buffer | string) => { audioFrames.push(data) }),
    })
    await call.attachAudio?.(socket)
    events.onEvent({ type: 'session.started', session: { id: 'omni-fifo-call' } })

    // Enqueue 2 delegations and complete both turns without user interruption (same speechGeneration).
    events.onEvent({ type: 'delegation.created', item: {
      type: 'delegation', target: 'client', id: 'del-1', content: [{ type: 'input_text', text: '查第一项' }],
    } })
    const msg1 = built.followup.mock.calls[0]?.[0]
    events.onEvent({ type: 'delegation.created', item: {
      type: 'delegation', target: 'client', id: 'del-2', content: [{ type: 'input_text', text: '查第二项' }],
    } })
    const msg2 = built.followup.mock.calls[1]?.[0]
    if (!msg1 || !msg2) throw new Error('expected two delegations')

    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: msg1, turn: 1 })
    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(1),
      time: 1,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: createAssistantMessage({ content: [{ type: 'text', text: '第一项结果。' }], source: { provider: 'mock', model: 'mock' } }),
      },
    })
    built.ctx.emit('session/event', built.session, {
      type: 'turn/end',
      seq: SessionSeq(2),
      time: 2,
      data: { turn: 1, reason: { kind: 'completed' } },
    })

    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: msg2, turn: 2 })
    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(3),
      time: 3,
      surfaceOp: 'append',
      data: {
        turn: 2,
        step: 1,
        stream: [],
        message: createAssistantMessage({ content: [{ type: 'text', text: '第二项结果。' }], source: { provider: 'mock', model: 'mock' } }),
      },
    })
    built.ctx.emit('session/event', built.session, {
      type: 'turn/end',
      seq: SessionSeq(4),
      time: 4,
      data: { turn: 2, reason: { kind: 'completed' } },
    })
    await settle()
    cancelSpeech.mockClear()

    const pcm1 = Buffer.from([10, 20, 30, 40])
    const pcm2 = Buffer.from([50, 60, 70, 80])
    const pcm3 = Buffer.from([90, 91, 92, 93])

    events.onAudio?.(pcm1, 'resp-1')
    events.onAudio?.(pcm2, 'resp-2')
    // Late stale packet for resp-1 after resp-2 took over must be dropped without cancelling resp-2.
    events.onAudio?.(pcm1, 'resp-1')
    await settle()
    expect(cancelSpeech).not.toHaveBeenCalled()
    expect(audioFrames.filter(frame => Buffer.isBuffer(frame))).toEqual([pcm1, pcm2])

    // A 3rd unsolicited responseId with no remaining grant MUST be blocked & cancelled.
    events.onAudio?.(pcm3, 'resp-3')
    await settle()
    expect(cancelSpeech).toHaveBeenCalledTimes(1)
    expect(audioFrames.filter(frame => Buffer.isBuffer(frame))).toEqual([pcm1, pcm2])
  })

  it('caps settleVoiceInput continuation under continuous background noise and preserves delegation alongside pure greetings', async () => {
    vi.useFakeTimers()
    const built = createTestAgent('settle-cap-s1')
    let events!: VoiceProviderEvents
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, nextEvents) => {
        events = nextEvents
        return {
          kind: 'aliyun',
          callId: 'settle-cap-call',
          transport: 'aliyun-websocket',
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, {
      aliyun: provider,
      turnSettleMs: 300,
      turnContinuationMs: 3_000,
    })
    const call = await registry.start({ sessionId: 'settle-cap-s1' })
    cleanups.push(() => call.close())

    const audioSocket = new Duplex({ read() {}, write(_c, _e, cb) { cb() } })
    await call.attachAudio?.(audioSocket)

    const loudPcm = Buffer.alloc(640)
    for (let offset = 0; offset < loudPcm.length; offset += 2) loudPcm.writeInt16LE(1_500, offset)

    // 1. Stuck inputSpeechItem + continuous loud background frames must still dispatch by observedAt + 6_000ms.
    events.onEvent({ type: 'user.speech.started', itemId: 'seg-1' })
    events.onFinalTranscript?.('seg-1', '查一下项目日志')
    events.onEvent({ type: 'user.speech.started', itemId: 'seg-noise-stuck' })
    for (let elapsed = 0; elapsed < 6_000; elapsed += 500) {
      audioSocket.emit('data', loudPcm)
      await vi.advanceTimersByTimeAsync(500)
    }
    expect(built.followup).toHaveBeenCalledTimes(1)
    const firstBlock = built.followup.mock.calls[0]?.[0].content[0]
    expect(firstBlock?.type === 'text' ? firstBlock.text : '').toContain('查一下项目日志')

    // Clearing the stuck inputSpeechItem means the next utterance settles in normal turnSettleMs (300ms).
    events.onFinalTranscript?.('seg-next', '再查一下测试结果')
    await vi.advanceTimersByTimeAsync(300)
    expect(built.followup).toHaveBeenCalledTimes(2)

    // 2. Pure greeting final + delegation in either arrival order falls back to acceptDelegation.
    events.onEvent({ type: 'user.speech.started', itemId: 'greet-a' })
    events.onSpeechStopped?.('greet-a')
    events.onEvent({ type: 'delegation.created', item: {
      type: 'delegation', target: 'client', id: 'del-order-a', content: [{ type: 'input_text', text: '帮我查一下依赖' }],
    } })
    events.onFinalTranscript?.('greet-a', '嗯。')
    await vi.advanceTimersByTimeAsync(300)
    expect(built.followup).toHaveBeenCalledTimes(3)
    const blockA = built.followup.mock.calls[2]?.[0].content[0]
    expect(blockA?.type === 'text' ? blockA.text : '').toContain('帮我查一下依赖')

    events.onEvent({ type: 'user.speech.started', itemId: 'greet-b' })
    events.onSpeechStopped?.('greet-b')
    events.onFinalTranscript?.('greet-b', '你好')
    events.onEvent({ type: 'delegation.created', item: {
      type: 'delegation', target: 'client', id: 'del-order-b', content: [{ type: 'input_text', text: '帮我跑一下单测' }],
    } })
    await vi.advanceTimersByTimeAsync(300)
    expect(built.followup).toHaveBeenCalledTimes(4)
    const blockB = built.followup.mock.calls[3]?.[0].content[0]
    expect(blockB?.type === 'text' ? blockB.text : '').toContain('帮我跑一下单测')
  })

  it('pre-warms prepareSpeech before ephemeral selection in selectOwnedSpokenExcerpt and cancels on invalid selection', async () => {
    const built = createTestAgent('excerpt-prewarm-s1')
    let events!: VoiceProviderEvents
    const prepareSpeech = vi.fn(async (_id: string) => {})
    const speak = vi.fn(async (_text: string, _id: string) => {})
    const cancelSpeech = vi.fn(async () => {})
    const provider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: true,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, nextEvents) => {
        events = nextEvents
        return {
          kind: 'aliyun',
          callId: 'excerpt-prewarm-call',
          transport: 'aliyun-websocket',
          sessionOwned: true,
          prepareSpeech,
          speak,
          cancelSpeech,
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'excerpt-prewarm-s1' })
    cleanups.push(() => call.close())
    const ui: LiveUiEvent[] = []
    call.subscribe(event => ui.push(event))

    const longAnswer = '第一段背景说明。\n\n第二段确认结果是四十二。\n\n来源：手册.md'
    const ephemeralGate = Promise.withResolvers<string>()
    let nextReply: () => Promise<string> = () => ephemeralGate.promise
    installMockVoiceAuxiliaryModel(built.ctx)
    installMockVoiceEphemeralLlm(built, () => nextReply())

    events.onFinalTranscript?.('u-pre-1', '结果是多少？')
    const msg1 = built.followup.mock.calls[0]?.[0]
    if (!msg1) throw new Error('expected msg1')
    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: msg1, turn: 1 })
    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(1),
      time: 1,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: createAssistantMessage({ content: [{ type: 'text', text: longAnswer }], source: { provider: 'mock', model: 'mock' } }),
      },
    })
    built.ctx.emit('session/event', built.session, {
      type: 'turn/end',
      seq: SessionSeq(2),
      time: 2,
      data: { turn: 1, reason: { kind: 'completed' } },
    })

    // prepareSpeech must fire BEFORE ephemeral selection resolves!
    await waitFor(() => (prepareSpeech.mock.calls.length === 1 ? true : undefined))
    const prewarmId = prepareSpeech.mock.calls[0]?.[0]
    expect(prewarmId).toBeTruthy()
    expect(speak).not.toHaveBeenCalled()

    ephemeralGate.resolve('[2]')
    await waitFor(() => (speak.mock.calls.length === 1 ? true : undefined))
    expect(speak).toHaveBeenCalledExactlyOnceWith('第二段确认结果是四十二。', prewarmId)

    // Invalid selection ('[]') must cancel the pre-warmed speech stream.
    prepareSpeech.mockClear()
    speak.mockClear()
    cancelSpeech.mockClear()
    nextReply = async () => '[]'

    events.onFinalTranscript?.('u-pre-2', '另一段问题')
    const msg2 = built.followup.mock.calls[1]?.[0]
    if (!msg2) throw new Error('expected msg2')
    built.ctx.emit('agent/inbox/claimed', { agent: built.agent, message: msg2, turn: 2 })
    built.ctx.emit('session/event', built.session, {
      type: 'assistant/message',
      seq: SessionSeq(3),
      time: 3,
      surfaceOp: 'append',
      data: {
        turn: 2,
        step: 1,
        stream: [],
        message: createAssistantMessage({ content: [{ type: 'text', text: longAnswer }], source: { provider: 'mock', model: 'mock' } }),
      },
    })
    built.ctx.emit('session/event', built.session, {
      type: 'turn/end',
      seq: SessionSeq(4),
      time: 4,
      data: { turn: 2, reason: { kind: 'completed' } },
    })

    await waitFor(() => (ui.some(event => event.type === 'reply-text-only') ? true : undefined))
    expect(prepareSpeech).toHaveBeenCalledTimes(1)
    expect(speak).not.toHaveBeenCalled()
    expect(cancelSpeech).toHaveBeenCalled()
  })

  it('closes finished TTS asynchronously without TDZ, avoids waiting when already closed, and catches sendText/sendFinish errors', async () => {
    // 1. Synchronous onReady inside buildTts has no TDZ; early async close on onFinished skips wait on next turn once settled.
    let releaseClose1!: () => void
    const closeGate1 = new Promise<void>((resolve) => { releaseClose1 = resolve })
    const ttsOpts: Array<Parameters<typeof createAliyunTts>[0]> = []
    const tts1 = {
      speak: vi.fn(),
      finish: vi.fn(),
      close: vi.fn(() => closeGate1),
    }
    const tts2 = {
      speak: vi.fn(),
      finish: vi.fn(),
      close: vi.fn(async () => {}),
    }
    const createTts = vi.fn<typeof createAliyunTts>((options) => {
      const idx = ttsOpts.length
      ttsOpts.push(options)
      options.onReady?.()
      return idx === 0 ? tts1 : tts2
    })
    const provider = new AliyunSessionVoiceProvider({
      resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'sk-test' }),
      resolveVoice: () => 'longanhuan_v3',
      createTts,
      recognition: {
        kind: 'aliyun',
        status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
        start: async () => ({
          kind: 'aliyun',
          callId: 'rec-early-close',
          transport: 'aliyun-websocket',
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: async () => {},
        }),
      },
    })
    const session = await provider.start(
      { sessionId: 's', realtimeSessionId: 'r', voice: '', instructions: '', signal: new AbortController().signal },
      { onEvent: vi.fn(), onClose: vi.fn() },
    )
    cleanups.push(() => session.close())
    await session.connect()
    await session.speakSegment?.('第一轮同步就绪。', 'r1', { finish: true })
    expect(tts1.speak).toHaveBeenCalledWith('第一轮同步就绪。')

    ttsOpts[0]?.onFinished?.()
    expect(tts1.close).toHaveBeenCalledTimes(1)
    releaseClose1()
    await settle()

    // Now pendingTtsClose is already cleared -> Turn 2 creates tts2 immediately without awaiting.
    await session.speakSegment?.('第二轮直接起播。', 'r2', { finish: true })
    expect(createTts).toHaveBeenCalledTimes(2)
    expect(tts2.speak).toHaveBeenCalledWith('第二轮直接起播。')

    // 2. tts.ts sendText / sendFinish throwing routes to onError cleanly.
    const onError = vi.fn<(error: Error) => void>()
    const sendSpy = vi.fn((data: string | Buffer) => {
      if (typeof data === 'string' && data.includes('continue-task')) throw new Error('write EPIPE')
    })
    const failingSocket: VoiceSocket & EventEmitter = Object.assign(new EventEmitter(), {
      send: sendSpy,
      close: vi.fn(() => { failingSocket.emit('close') }),
    })
    const rawTts = createAliyunTts({
      apiKey: 'test',
      baseUrl: 'https://dashscope.aliyuncs.com',
      voice: 'longanhuan_v3',
      onAudio: vi.fn(),
      onError,
      socketFactory: () => failingSocket,
    })
    failingSocket.emit('open')
    const initCmd = JSON.parse(String(sendSpy.mock.calls[0]?.[0])) as { header?: { task_id?: string } }
    const startEvent = JSON.stringify({ header: { event: 'task-started', task_id: initCmd.header?.task_id } })
    failingSocket.emit('message', Buffer.from(startEvent), false)
    expect(() => { rawTts.speak('触发发送异常') }).not.toThrow()
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'write EPIPE' }))
  })

  it('waits for cancel acknowledgement before retrying response.create in AliyunVoiceSession', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve, reject) => {
      wss.once('listening', resolve)
      wss.once('error', reject)
    })
    const frames: Array<Record<string, unknown>> = []
    let serverSocket: WsSocket | undefined
    wss.on('connection', (socket) => {
      serverSocket = socket
      socket.send(JSON.stringify({ type: 'session.created', session: { id: 'srv-retry' } }))
      socket.on('message', (raw) => {
        const bytes = Buffer.isBuffer(raw) ? raw : Buffer.concat(Array.isArray(raw) ? raw : [Buffer.from(raw)])
        const frame = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>
        frames.push(frame)
        if (frame.type === 'session.update') {
          socket.send(JSON.stringify({ type: 'session.updated', session: { id: 'srv-retry' } }))
        }
      })
    })
    cleanups.push(async () => {
      serverSocket?.terminate()
      await new Promise<void>((resolve) => { wss.close(() => { resolve() }) })
    })
    const address = wss.address()
    if (!address || typeof address === 'string') throw new Error('expected numeric port')

    const seenEvents: string[] = []
    const provider = new AliyunVoiceProvider({
      DASHSCOPE_API_KEY: 'test-key',
      DASHSCOPE_BASE_URL: `ws://127.0.0.1:${address.port}`,
      ALIYUN_REALTIME_MODEL: 'qwen3.8-omni-flash-realtime',
    }, { allowLoopback: true })
    const session = await provider.start({
      sessionId: 's-retry',
      realtimeSessionId: 'rt-retry',
      voice: 'Tina',
      instructions: 'Be concise.',
      signal: new AbortController().signal,
    }, { onEvent: (event) => { seenEvents.push(event.type) }, onClose: () => {} })
    cleanups.push(() => session.close())
    await session.connect()

    // Ensure client processes resp-stuck before calling session.send so #isServerBusy() triggers #scheduleSpeakableRetry.
    serverSocket?.send(JSON.stringify({ type: 'response.created', response: { id: 'resp-stuck' } }))
    serverSocket?.send(JSON.stringify({ type: 'response.audio_transcript.delta', response_id: 'resp-stuck', delta: 'wait' }))
    await waitFor(() => (seenEvents.includes('turn.created') ? true : undefined))

    await session.send({
      type: 'session.context.append',
      channel: 'speakable',
      content: [{ type: 'input_text', text: 'Retry message' }],
    })
    await waitFor(() => frames.find(frame => frame.type === 'response.cancel' && frame.response_id === 'resp-stuck'))
    // Right after response.cancel, response.create MUST NOT be emitted in the same tick!
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(frames.filter(frame => frame.type === 'response.create')).toHaveLength(0)

    // Once cancel ack (response.done) arrives, response.create is sent immediately.
    serverSocket?.send(JSON.stringify({ type: 'response.done', response: { id: 'resp-stuck', status: 'cancelled' } }))
    await waitFor(() => (frames.filter(frame => frame.type === 'response.create').length === 1 ? true : undefined))
    const cancelIdx = frames.findIndex(frame => frame.type === 'response.cancel')
    const createIdx = frames.findIndex(frame => frame.type === 'response.create')
    expect(cancelIdx).toBeGreaterThanOrEqual(0)
    expect(createIdx).toBeGreaterThan(cancelIdx)

    // Also verify the ~200ms fallback when a second stuck response never receives response.done.
    serverSocket?.send(JSON.stringify({ type: 'response.created', response: { id: 'resp-stuck-2' } }))
    serverSocket?.send(JSON.stringify({ type: 'response.audio_transcript.delta', response_id: 'resp-stuck-2', delta: 'wait2' }))
    await waitFor(() => (seenEvents.filter(type => type === 'turn.created').length >= 2 ? true : undefined))
    await session.send({
      type: 'session.context.append',
      channel: 'speakable',
      content: [{ type: 'input_text', text: 'Fallback message' }],
    })
    await waitFor(() => frames.find(frame => frame.type === 'response.cancel' && frame.response_id === 'resp-stuck-2'))
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(frames.filter(frame => frame.type === 'response.create')).toHaveLength(1)
    await waitFor(() => (frames.filter(frame => frame.type === 'response.create').length === 2 ? true : undefined))
  })

  it('propagates POST /calls abort signal and cleans up SSE subscriptions on res close/error', async () => {
    // 1. POST /calls abort signal propagation
    const realReg = createTestRegistry()
    let capturedSignal: AbortSignal | undefined
    const startGate = Promise.withResolvers<undefined>()
    const patchedRegistry = Object.assign(realReg, {
      start: vi.fn((input: { signal?: AbortSignal }) => {
        capturedSignal = input.signal
        startGate.resolve(undefined)
        return new Promise<LiveCallHandle>(() => {})
      }),
    })
    const { ctx, routes } = await mountRouteRegistry(patchedRegistry, registerLiveVoiceRoutes)
    cleanups.push(() => ctx.fiber.dispose())

    const callsHandler = routes.get(LIVE_CALLS_PATH)
    const eventsHandler = routes.get(LIVE_EVENTS_PATH)
    if (!callsHandler || !eventsHandler) throw new Error('expected routes')

    const callExchange = createHttpExchange({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'abort-s1' }),
    })
    void callsHandler(callExchange.req, callExchange.res)
    await startGate.promise
    expect(capturedSignal?.aborted).toBe(false)
    callExchange.res.emit('close')
    expect(capturedSignal?.aborted).toBe(true)

    // 2. SSE idempotent cleanup on res.close / res.error and guard on destroyed res
    const unsubscribe = vi.fn()
    let pushSse!: (event: LiveUiEvent) => void
    const sseCall: LiveCallHandle = {
      callToken: 'sse-token',
      callId: 'sse-call',
      voice: 'Tina',
      sessionId: 'sse-s1',
      subscribe: (listener) => {
        pushSse = listener
        return unsubscribe
      },
      cancelSpeech: async () => {},
      close: async () => {},
    }
    vi.spyOn(patchedRegistry, 'get').mockReturnValue(sseCall)
    const sseExchange = createHttpExchange({ method: 'GET' })
    sseExchange.req.url = `${LIVE_EVENTS_PATH}?call=sse-token`
    const writeSpy = vi.spyOn(sseExchange.res, 'write').mockReturnValue(true)
    await eventsHandler(sseExchange.req, sseExchange.res)

    pushSse({ type: 'ready' })
    expect(writeSpy).toHaveBeenCalledTimes(1)

    sseExchange.res.destroy()
    sseExchange.res.emit('error', new Error('broken pipe'))
    sseExchange.req.emit('close')
    expect(unsubscribe).toHaveBeenCalledTimes(1)

    writeSpy.mockClear()
    pushSse({ type: 'phase', phase: 'listening' })
    expect(writeSpy).not.toHaveBeenCalled()
  })

  it('advances safeStreamingCut on 、 and ASCII ", " without splitting numeric thousands like 1,000', () => {
    const enumExtractor = new SpokenStreamExtractor()
    const s1 = enumExtractor.push('<spoken>包含北京、')
    expect(s1.matched).toBe(true)
    expect(s1.delta).toBe('包含北京、')

    const asciiExtractor = new SpokenStreamExtractor()
    const s2 = asciiExtractor.push('<spoken>Gemini 2.5 Pro, ')
    expect(s2.delta).toBe('Gemini 2.5 Pro, ')
    const s3 = asciiExtractor.push('and Gemini 2.5 Flash.</spoken>')
    expect(s3.delta).toBe('and Gemini 2.5 Flash. ')

    const numExtractor = new SpokenStreamExtractor()
    expect(numExtractor.push('<spoken>大约 1,000').delta).toBe('')
    expect(numExtractor.finish().delta.trim()).toBe('大约 1,000')
  })

  it('keeps late-error absorbers attached on forced WebSocket / trackClose teardown and handles CONNECTING sockets safely', async () => {
    vi.useFakeTimers()

    const mutableReadyState = (state: number): number => state

    // 1. closeWebSocket keeps ignoreLateError across async nextTick teardown error after timeout.
    const timeoutWs = Object.assign(new EventEmitter(), {
      readyState: mutableReadyState(WebSocket.OPEN),
      close: vi.fn(() => { timeoutWs.readyState = WebSocket.CLOSING }),
      terminate: vi.fn(() => {
        queueMicrotask(() => {
          timeoutWs.emit('error', new Error('async forced terminate error'))
          timeoutWs.readyState = WebSocket.CLOSED
          timeoutWs.emit('close')
        })
      }),
    })
    const wsClosing = closeWebSocket(timeoutWs as never)
    await vi.advanceTimersByTimeAsync(1_500)
    await expect(wsClosing).resolves.toBeUndefined()
    await settle()

    // 2. closeWebSocket on CONNECTING socket detaches rejecting onError, absorbs teardown error, and resolves on close.
    const connectingWs = Object.assign(new EventEmitter(), {
      readyState: mutableReadyState(WebSocket.CONNECTING),
      close: vi.fn(),
      terminate: vi.fn(() => {
        queueMicrotask(() => {
          connectingWs.emit('error', new Error('WebSocket was closed before the connection was established'))
          connectingWs.readyState = WebSocket.CLOSED
          connectingWs.emit('close')
        })
      }),
    })
    const connectingClose = closeWebSocket(connectingWs as never)
    await settle()
    await expect(connectingClose).resolves.toBeUndefined()
    expect(connectingWs.terminate).toHaveBeenCalledOnce()

    // 3. trackClose on CONNECTING socket, throwing socket.close(), and timeout termination absorbs late errors.
    const connectingVoice = Object.assign(new EventEmitter(), {
      readyState: WebSocket.CONNECTING,
      send: vi.fn(),
      close: vi.fn(() => { throw new Error('close not allowed while connecting') }),
      terminate: vi.fn(() => {
        queueMicrotask(() => {
          connectingVoice.emit('error', new Error('late connecting error'))
          connectingVoice.emit('close')
        })
      }),
    })
    await expect(trackClose(connectingVoice)()).resolves.toBeUndefined()
    expect(connectingVoice.terminate).toHaveBeenCalledOnce()

    const throwingCloseVoice = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
      close: vi.fn(() => { throw new Error('boom on close') }),
      terminate: vi.fn(() => {
        queueMicrotask(() => {
          throwingCloseVoice.emit('error', new Error('late error after close throw'))
        })
      }),
    })
    await expect(trackClose(throwingCloseVoice)()).rejects.toThrow('Aliyun socket close failed')
    expect(throwingCloseVoice.terminate).toHaveBeenCalledOnce()
    await settle()

    const timeoutVoice = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(() => {
        queueMicrotask(() => {
          timeoutVoice.emit('error', new Error('late error after timeout terminate'))
        })
      }),
    })
    const trackedTimeout = trackClose(timeoutVoice)()
    const rejection = expect(trackedTimeout).rejects.toThrow('Aliyun socket close timed out')
    await vi.advanceTimersByTimeAsync(2_500)
    await rejection
    await settle()
  })

  it('closes or terminates incoming sockets on attachAudio after session close and anchors continuation deadline to firstObservedAt', async () => {
    const built = createTestAgent('closed-attach-s1')
    const provider: VoiceProvider = {
      kind: 'aliyun',
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async () => ({
        kind: 'aliyun',
        callId: 'closed-attach-call',
        transport: 'aliyun-websocket',
        connect: async () => {},
        send: async () => {},
        sendAudio: async () => {},
        cancelSpeech: async () => {},
        close: async () => {},
      }),
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'closed-attach-s1' })
    await call.close()

    const wsOpen = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(),
    })
    await call.attachAudio?.(wsOpen as never)
    expect(wsOpen.close).toHaveBeenCalledWith(1000, 'call closed')

    const wsConnecting = Object.assign(new EventEmitter(), {
      readyState: WebSocket.CONNECTING,
      send: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(),
    })
    await call.attachAudio?.(wsConnecting as never)
    expect(wsConnecting.terminate).toHaveBeenCalledOnce()

    const duplex = new Duplex({ read() {}, write(_c, _e, cb) { cb() } })
    const destroySpy = vi.spyOn(duplex, 'destroy')
    await call.attachAudio?.(duplex)
    expect(destroySpy).toHaveBeenCalledOnce()

    // computeVoiceContinuationRemainingMs bases localResume on inputSpeechActivityAt and caps at firstObservedAt.
    expect(computeVoiceContinuationRemainingMs({
      firstObservedAt: 1_000,
      observedAt: 1_000,
      speechStoppedAt: 950,
      inputSpeechActivityAt: 1_400,
      hasOpenSpeechItem: false,
      turnContinuationMs: 500,
      now: 1_600,
    })).toBe(300)

    expect(computeVoiceContinuationRemainingMs({
      firstObservedAt: 1_000,
      observedAt: 6_800,
      speechStoppedAt: 6_700,
      inputSpeechActivityAt: 6_900,
      hasOpenSpeechItem: true,
      turnContinuationMs: 500,
      now: 1_000 + VOICE_CONTINUATION_MAX_MS + 10,
    })).toBe(-10)

    // VoiceInputBuffer preserves firstObservedAt across appended segments.
    vi.useFakeTimers()
    vi.setSystemTime(1_000)
    const committed: unknown[] = []
    const buffer = new VoiceInputBuffer({
      t0: 1_000,
      turnContinuationMs: 2_000,
      isTerminated: () => false,
      getSpeechStoppedAt: () => 950,
      onCommit: (pending) => { committed.push(pending) },
    })
    buffer.pending = { final: { id: 'seg-1', text: '第一段', observedAt: 1_000 } }
    buffer.speechItem = 'seg-2'
    buffer.speechActivityAt = 1_000
    buffer.settle(2_000)
    expect(buffer.firstObservedAt).toBe(1_000)

    // Advance in segments up to t=5_500 and append a new segment at observedAt=5_500 ->
    // firstObservedAt remains 1_000, so maxDeadline stays anchored at 7_000ms (1_000 + 6_000)!
    await vi.advanceTimersByTimeAsync(1_500)
    buffer.speechActivityAt = Date.now()
    buffer.settle(2_000)
    await vi.advanceTimersByTimeAsync(1_500)
    buffer.speechActivityAt = Date.now()
    buffer.settle(2_000)
    await vi.advanceTimersByTimeAsync(1_500)
    buffer.pending = { final: { id: 'seg-1', text: '第一段 第二段', observedAt: Date.now() } }
    buffer.speechActivityAt = Date.now()
    buffer.settle(2_000)
    expect(buffer.firstObservedAt).toBe(1_000)

    await vi.advanceTimersByTimeAsync(2_000)
    expect(committed).toHaveLength(1)
    expect(buffer.firstObservedAt).toBeUndefined()
  })

  it('keeps an active sessionOwned call alive when old TTS close hits 2.5s timeout during barge-in', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const built = createTestAgent('barge-in-close-timeout')
    let events!: VoiceProviderEvents
    const callEvents: LiveUiEvent[] = []
    const cancelSpeech = vi.fn(async () => {
      throw new AliyunSocketCloseTimeoutError()
    })
    const provider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: true,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, nextEvents) => {
        events = nextEvents
        return {
          kind: 'aliyun',
          callId: 'barge-timeout-call',
          transport: 'aliyun-websocket',
          sessionOwned: true,
          connect: async () => { events.onEvent({ type: 'session.started', session: { id: 'barge-timeout-call' } }) },
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech,
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'barge-in-close-timeout' })
    cleanups.push(() => call.close())
    call.subscribe((event) => { callEvents.push(event) })

    events.onEvent({ type: 'user.speech.started', itemId: 'barge-seg-1' })
    await settle()
    expect(cancelSpeech).toHaveBeenCalledOnce()
    expect(warnSpy).toHaveBeenCalled()
    expect(callEvents.some(event => event.type === 'error' || event.type === 'closed')).toBe(false)

    // Subsequent utterance after barge-in timeout still reaches the live call agent.
    events.onFinalTranscript?.('barge-seg-1', '继续检查一下报错')
    await settle()
    expect(built.followup).toHaveBeenCalled()
    await expect(call.close()).resolves.toBeUndefined()
  })

  it('resets pairSpeechAfterReset on fresh speech_started after reset and removes retired Skydive commands from inbox', async () => {
    const built = createTestAgent('skydive-reset-and-inbox')
    const removeSpy = vi.spyOn(built.agent.inbox, 'remove')
    let events!: VoiceProviderEvents
    const provider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: false,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, nextEvents) => {
        events = nextEvents
        return {
          kind: 'aliyun',
          callId: 'skydive-reset-call',
          transport: 'aliyun-websocket',
          sessionOwned: false,
          connect: async () => { events.onEvent({ type: 'session.started', session: { id: 'skydive-reset-call' } }) },
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, turnSettleMs: 0 })
    const call = await registry.start({ sessionId: 'skydive-reset-and-inbox', skydive: true })
    cleanups.push(() => call.close())

    // Simulate initial reset/invalidation (latches pairSpeechAfterReset = true).
    events.onInputInvalidated?.()
    // Fresh speech_started WITHOUT itemId must clear pairSpeechAfterReset so the final transcript is accepted!
    events.onEvent({ type: 'user.speech.started' })
    events.onFinalTranscript?.('seg-after-reset', '打开我的谷歌浏览器')
    await events.onSkydiveToolCall?.({ callId: 'tc-ar', name: 'voice_delegate_task', args: '{"text":"打开浏览器"}', speechItemId: 'seg-after-reset' })
    await settle()
    expect(built.followup).toHaveBeenCalledTimes(1)
    const firstMsgId = built.followup.mock.calls[0]?.[0]?.id
    expect(firstMsgId).toBeDefined()

    // Transient speech_started alone must NOT retire/remove the active Skydive command (anti-disconnect on noise/breath).
    events.onEvent({ type: 'user.speech.started', itemId: 'seg-2' })
    expect(removeSpy).not.toHaveBeenCalled()

    // Next Omni-delegated command atomically retires and removes the prior unclaimed command.
    events.onFinalTranscript?.('seg-2', '打开记事本')
    await events.onSkydiveToolCall?.({ callId: 'tc-s2', name: 'voice_delegate_task', args: '{"text":"打开记事本"}', speechItemId: 'seg-2' })
    await settle()
    expect(removeSpy).toHaveBeenCalledWith(firstMsgId)
    expect(built.followup).toHaveBeenCalledTimes(2)
    const secondMsgId = built.followup.mock.calls[1]?.[0]?.id
    expect(secondMsgId).toBeDefined()

    // Explicit input invalidation also retires and removes the active queued command.
    events.onInputInvalidated?.('seg-2')
    expect(removeSpy).toHaveBeenCalledWith(secondMsgId)
    await expect(call.close()).resolves.toBeUndefined()
  })

  it('preserves a transcribing Skydive utterance when overlapping ambient noise triggers speech_started, while still rejecting late finals after newer verified speech', async () => {
    const built = createTestAgent('skydive-overlapping-speech')
    let events!: VoiceProviderEvents
    const provider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: false,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, nextEvents) => {
        events = nextEvents
        return {
          kind: 'aliyun',
          callId: 'skydive-overlap-call',
          transport: 'aliyun-websocket',
          sessionOwned: false,
          connect: async () => { events.onEvent({ type: 'session.started', session: { id: 'skydive-overlap-call' } }) },
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, turnSettleMs: 0 })
    const call = await registry.start({ sessionId: 'skydive-overlapping-speech', skydive: true })
    cleanups.push(() => call.close())

    // 1. User says phrase A, then a brief breath/click starts B before A's ASR returns; B resolves to empty noise.
    // A MUST still be dispatched (not silently swallowed by B's speech_started).
    events.onEvent({ type: 'user.speech.started', itemId: 'utt-a' })
    events.onSpeechStopped?.('utt-a')
    events.onEvent({ type: 'user.speech.started', itemId: 'noise-b' })
    events.onFinalTranscript?.('noise-b', '')
    events.onFinalTranscript?.('utt-a', '帮我打开谷歌浏览器')
    await events.onSkydiveToolCall?.({ callId: 'tc-a', name: 'voice_delegate_task', args: '{"text":"打开浏览器"}', speechItemId: 'utt-a' })
    await settle()
    expect(built.followup).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(built.followup.mock.calls[0])).toContain('帮我打开谷歌浏览器')

    // 2. User starts C, then immediately says real correction D which completes first; late C MUST be rejected.
    events.onEvent({ type: 'user.speech.started', itemId: 'utt-c' })
    events.onEvent({ type: 'user.speech.started', itemId: 'utt-d' })
    events.onFinalTranscript?.('utt-d', '不用了，打开记事本')
    await events.onSkydiveToolCall?.({ callId: 'tc-d', name: 'voice_delegate_task', args: '{"text":"打开记事本"}', speechItemId: 'utt-d' })
    await settle()
    expect(built.followup).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(built.followup.mock.calls[1])).toContain('不用了，打开记事本')

    events.onFinalTranscript?.('utt-c', '迟到的旧指令')
    await settle()
    expect(built.followup).toHaveBeenCalledTimes(2)

    await expect(call.close()).resolves.toBeUndefined()
  })

  it('enforces 256 KiB maxPayload and 20s ping/pong heartbeat termination on /audio WebSocket', async () => {
    const built = createTestAgent('audio-ws-hardening')
    const provider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: true,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async () => ({
        kind: 'aliyun',
        callId: 'audio-ws-hardening-call',
        transport: 'aliyun-websocket',
        sessionOwned: true,
        connect: async () => {},
        send: async () => {},
        sendAudio: async () => {},
        cancelSpeech: async () => {},
        close: async () => {},
      }),
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    const call = await registry.start({ sessionId: 'audio-ws-hardening' })
    cleanups.push(() => call.close())

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { ctx, upgrades } = await mountRouteRegistry(registry, registerLiveVoiceRoutes)
    cleanups.push(() => ctx.fiber.dispose())

    const upgradeHandler = upgrades.get(LIVE_AUDIO_PATH)
    expect(upgradeHandler).toBeDefined()
    if (!upgradeHandler) throw new Error(`expected upgrade handler for ${LIVE_AUDIO_PATH}`)

    const server = createServer()
    server.on('upgrade', (req, socket, head) => {
      if (socket instanceof Socket) upgradeHandler(req, socket, head)
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    cleanups.push(async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('expected numeric port')

    // 1. Oversized frame (> 256 KiB) is rejected with close code 1009 (Message Too Big).
    const oversizedClient = new WebSocket(`ws://127.0.0.1:${address.port}${LIVE_AUDIO_PATH}?call=${call.callToken}`)
    cleanups.push(() => { oversizedClient.terminate() })
    await new Promise<void>((resolve, reject) => {
      oversizedClient.once('open', () => { resolve() })
      oversizedClient.once('error', reject)
    })
    const oversizedClose = new Promise<number>((resolve) => {
      oversizedClient.once('close', (code) => { resolve(code) })
    })
    oversizedClient.send(Buffer.alloc(AUDIO_WS_MAX_PAYLOAD_BYTES + 1024))
    expect(await oversizedClose).toBe(1009)

    // 2. Dead client that ignores server ping (autoPong: false) is terminated after missed pong cycle.
    const silentClient = new WebSocket(`ws://127.0.0.1:${address.port}${LIVE_AUDIO_PATH}?call=${call.callToken}`, { autoPong: false })
    cleanups.push(() => { silentClient.terminate() })
    let pingsReceived = 0
    silentClient.on('ping', () => { pingsReceived += 1 })
    await new Promise<void>((resolve, reject) => {
      silentClient.once('open', () => { resolve() })
      silentClient.once('error', reject)
    })
    const silentClosed = new Promise<void>((resolve) => {
      silentClient.once('close', () => { resolve() })
    })
    vi.advanceTimersByTime(AUDIO_WS_HEARTBEAT_INTERVAL_MS)
    await waitFor(() => (pingsReceived >= 1 ? true : undefined))
    vi.advanceTimersByTime(AUDIO_WS_HEARTBEAT_INTERVAL_MS)
    await silentClosed
    expect(pingsReceived).toBe(1)
  })
})
