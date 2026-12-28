/**
 * Root-cause regression tests for P1 voice fixes:
 * - #3: `LiveCallSession.close()` cleans `voiceDomain`, emits `'closed'`, clears listeners on `provider.close()` reject, avoids `CALL_BUSY`
 * - #4: Overlapping `discardInputAudio()` resets `#clearDeadline` in both `AliyunWebRtcSession` and `AliyunVoiceSession`
 * - #11: `/asr-stream` WS enforces bounded idle inactivity timeout + ping/pong liveness teardown with zero timer leaks
 */
import { createServer } from 'node:http'
import { Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { AliyunVoiceProvider } from '../src/aliyun/client.ts'
import { AliyunWebRtcSession } from '../src/aliyun/webrtc.ts'
import { registerAsrStreamRoute } from '../src/asr-stream-route.ts'
import { LiveCallRegistry, type LiveUiEvent } from '../src/controller.ts'
import { LIVE_ASR_STREAM_PATH } from '../src/ids.ts'
import type { VoiceProviderEvents } from '../src/provider/types.ts'
import { createFakeAliyunProvider, createTestAgent, provideOwnerAdmission, provideTestSessionProjections } from './test-doubles.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

function rawToText(data: RawData): string {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

describe('Voice P1 Root-Cause Regressions (#3, #4, #11)', () => {
  it('#3: LiveCallSession.close() disposes voiceDomain, emits closed, clears listeners on provider.close() reject, and never leaves CALL_BUSY stuck', async () => {
    const hostCtx = new Context()
    cleanups.push(() => hostCtx.fiber.dispose())
    provideTestSessionProjections(hostCtx)
    await hostCtx.plugin(SystemPrompt, { includeRuntimeContext: false })
    await hostCtx.plugin(PluginState)

    const agentA = createTestAgent('p1-close-a')
    const agentB = createTestAgent('p1-close-b')
    const domainClearSpy = vi.fn()
    const origRegister = hostCtx.pluginState.register.bind(hostCtx.pluginState)
    vi.spyOn(hostCtx.pluginState, 'register').mockImplementation((domain, opts) => {
      const handle = origRegister(domain, opts)
      if (domain !== 'avenlo-voice') return handle
      const origClear = handle.clear.bind(handle)
      return {
        ...handle,
        clear() {
          domainClearSpy()
          origClear()
        },
      }
    })
    let shouldFailClose = true
    const closeSpy = vi.fn(async () => {
      if (shouldFailClose) throw new Error('socket close ECONNRESET')
    })
    const { provider } = createFakeAliyunProvider({ onClose: closeSpy })
    const registry = new LiveCallRegistry(
      sid => (sid === 'p1-close-a' ? agentA.agent : sid === 'p1-close-b' ? agentB.agent : undefined),
      { aliyun: provider, ctx: hostCtx },
    )

    const callA = await registry.start({ sessionId: 'p1-close-a', skydive: true })
    const uiEvents: LiveUiEvent[] = []
    callA.subscribe(event => uiEvents.push(event))

    expect(domainClearSpy).toHaveBeenCalledTimes(0)

    // 1. Provider close rejects -> voiceDomain MUST be disposed, UI listeners MUST receive 'closed' and be cleared.
    await expect(callA.close()).rejects.toThrow('socket close ECONNRESET')
    expect(domainClearSpy).toHaveBeenCalledTimes(1)
    expect(uiEvents.filter(event => event.type === 'closed')).toHaveLength(1)

    // 2. Cross-session Skydive dial MUST NOT fail with CALL_BUSY; once retry succeeds it cleans this.calls cleanly.
    shouldFailClose = false
    const callB = await registry.start({ sessionId: 'p1-close-b', skydive: true })
    try {
      expect(callB.sessionId).toBe('p1-close-b')
      expect(registry.get(callA.callToken)).toBeUndefined()
      expect(registry.isStopConfirmed(callA.callToken)).toBe(true)
      // Listener from callA received exactly one closed event (no duplicate on retry).
      expect(uiEvents.filter(event => event.type === 'closed')).toHaveLength(1)
    } finally {
      await callB.close()
    }
  })

  it('#4a: overlapping discardInputAudio() resets #clearDeadline in AliyunWebRtcSession', async () => {
    vi.useFakeTimers()
    const transcripts: Array<readonly [string, string]> = []
    const events: VoiceProviderEvents = {
      onEvent: () => {},
      onClose: () => {},
      onFinalTranscript: (itemId, text) => { transcripts.push([itemId, text]) },
    }
    const abort = new AbortController()
    const session = new AliyunWebRtcSession(
      { apiKey: 'sk-test', baseUrl: 'https://dashscope.aliyuncs.com', model: 'qwen-omni-turbo-realtime' },
      'https://dashscope.aliyuncs.com/api-ws/v1/realtime',
      'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
      {
        sessionId: 'webrtc-clear-overlap',
        realtimeSessionId: 'rt-1',
        voice: 'Cherry',
        instructions: 'test',
        skydive: true,
        signal: abort.signal,
      },
      events,
    )
    cleanups.push(() => session.close())
    const sent: Record<string, unknown>[] = []
    session.attachWebRtcSender((payload) => { sent.push(payload) })
    session.handleWebRtcOpen()

    // t=0: first clear -> arms 1200ms timer.
    await session.discardInputAudio()
    // t=1000: second overlapping clear -> MUST clear old timer and arm fresh 1200ms timer (until t=2200).
    vi.advanceTimersByTime(1_000)
    await session.discardInputAudio()

    // t=1100: server acknowledges only the first clear (#pendingAudioClears: 2 -> 1).
    vi.advanceTimersByTime(100)
    session.handleWebRtcEvent({ type: 'input_audio_buffer.cleared' })

    // t=1500: past first timer's stale deadline (1200ms), still 700ms before second clear's deadline (2200ms)!
    vi.advanceTimersByTime(400)
    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_started', item_id: 'stale-item' })
    session.handleWebRtcEvent({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'stale-item', transcript: '旧音频残留' })
    expect(transcripts).toEqual([])

    // t=2250: past second clear's fresh deadline -> barrier lifts and admits new speech cleanly.
    vi.advanceTimersByTime(750)
    session.handleWebRtcEvent({ type: 'input_audio_buffer.speech_started', item_id: 'fresh-item' })
    session.handleWebRtcEvent({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'fresh-item', transcript: '新的指令' })
    expect(transcripts).toEqual([['fresh-item', '新的指令']])
  })

  it('#4b: overlapping discardInputAudio() resets #clearDeadline in AliyunVoiceSession (WebSocket)', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    cleanups.push(() => new Promise<void>((resolve) => { wss.close(() => { resolve() }) }))
    await new Promise<void>((resolve) => { wss.once('listening', resolve) })
    const addr = wss.address()
    if (!addr || typeof addr === 'string') throw new Error('expected ws port')

    let serverSocket: WebSocket | undefined
    wss.on('connection', (ws) => {
      serverSocket = ws
      ws.send(JSON.stringify({ type: 'session.created' }))
      ws.on('message', (raw) => {
        const msg = JSON.parse(rawToText(raw)) as { type?: string }
        if (msg.type === 'session.update') {
          ws.send(JSON.stringify({ type: 'session.updated' }))
        }
      })
    })

    const transcripts: Array<readonly [string, string]> = []
    const provider = new AliyunVoiceProvider(
      { DASHSCOPE_API_KEY: 'sk-test', DASHSCOPE_BASE_URL: `http://127.0.0.1:${addr.port}` },
      { allowLoopback: true },
    )
    const abort = new AbortController()
    const session = await provider.start(
      {
        sessionId: 'ws-clear-overlap',
        realtimeSessionId: 'rt-ws-1',
        voice: 'Cherry',
        instructions: 'test',
        skydive: true,
        signal: abort.signal,
      },
      {
        onEvent: () => {},
        onClose: () => {},
        onFinalTranscript: (itemId, text) => { transcripts.push([itemId, text]) },
      },
    )
    cleanups.push(() => session.close())
    await session.connect()
    expect(serverSocket).toBeDefined()

    // Switch to fake timers AFTER loopback WS connection is established.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    await session.sendAudio(Buffer.alloc(320, 1))
    await session.discardInputAudio?.()

    // t=1000: send audio + second overlapping clear -> resets deadline to t=2200.
    vi.advanceTimersByTime(1_000)
    await session.sendAudio(Buffer.alloc(320, 2))
    await session.discardInputAudio?.()

    // t=1100: server sends only 1 cleared ack.
    vi.advanceTimersByTime(100)
    serverSocket!.send(JSON.stringify({ type: 'input_audio_buffer.cleared' }))
    await vi.waitFor(() => { expect(serverSocket?.readyState).toBe(WebSocket.OPEN) })
    await new Promise<void>((resolve) => { setImmediate(resolve) })

    // t=1500: past first timer's original 1200ms deadline -> stale ASR MUST still be blocked!
    vi.advanceTimersByTime(400)
    serverSocket!.send(JSON.stringify({ type: 'input_audio_buffer.speech_started', item_id: 'ws-stale' }))
    serverSocket!.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'ws-stale', transcript: '过期语音' }))
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(transcripts).toEqual([])

    // t=2250: past second clear's 1200ms deadline -> barrier lifts and admits new speech.
    vi.advanceTimersByTime(750)
    serverSocket!.send(JSON.stringify({ type: 'input_audio_buffer.speech_started', item_id: 'ws-fresh' }))
    serverSocket!.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'ws-fresh', transcript: '正常语音' }))
    await vi.waitFor(() => {
      expect(transcripts).toEqual([['ws-fresh', '正常语音']])
    })
  })

  it('#11: /asr-stream WS enforces idle inactivity timeout (reset on PCM frames) and ping/pong heartbeat teardown', async () => {
    const startRouteServer = async (routeOpts: { readonly idleTimeoutMs?: number; readonly heartbeatIntervalMs?: number }) => {
      const upgrades = new Map<string, (req: import('node:http').IncomingMessage, socket: Socket, head: Buffer) => void>()
      const ctx = new Context()
      provideOwnerAdmission(ctx)
      const webServerKey: string = 'webServer'
      ctx.provide(webServerKey, {
        register: () => () => {},
        registerUpgrade: (route: { path: string; handler: (req: import('node:http').IncomingMessage, socket: Socket, head: Buffer) => void }) => {
          upgrades.set(route.path, route.handler)
          return () => { upgrades.delete(route.path) }
        },
      })
      const asrCloseSpy = vi.fn(async () => {})
      let onReadyCb: (() => void) | undefined
      let onPartialCb: ((text: string, segId: string) => void) | undefined
      const fiber = await ctx.plugin({
        apply(pluginCtx) {
          registerAsrStreamRoute(pluginCtx, {
            ...routeOpts,
            resolveConfig: async () => ({ ok: true, apiKey: 'sk-test', baseUrl: 'https://dashscope.aliyuncs.com' }),
            createAsr: (opts) => {
              onReadyCb = opts.onReady
              onPartialCb = opts.onPartial
              opts.onReady?.()
              return {
                appendPcm: () => {},
                finish: () => {},
                close: asrCloseSpy,
              }
            },
          })
        },
      })
      cleanups.push(() => fiber.dispose())
      await new Promise<void>(resolve => setImmediate(resolve))

      const server = createServer()
      server.on('upgrade', (req, socket, head) => {
        if (socket instanceof Socket) upgrades.get(LIVE_ASR_STREAM_PATH)?.(req, socket, head)
      })
      await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
      cleanups.push(async () => {
        server.closeAllConnections()
        await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
      })
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('expected port')
      return { port: addr.port, asrCloseSpy, emitPartial: (text: string) => onPartialCb?.(text, 'seg-1'), onReadyCb }
    }

    // 11a. Idle client receives { type: 'done', text } and closes upstream ASR cleanly after idleTimeoutMs.
    const idleSrv = await startRouteServer({ idleTimeoutMs: 80, heartbeatIntervalMs: 5_000 })
    const idleFrames: Array<Record<string, unknown>> = []
    const wsIdle = new WebSocket(`ws://127.0.0.1:${idleSrv.port}${LIVE_ASR_STREAM_PATH}`)
    cleanups.push(() => { wsIdle.terminate() })
    wsIdle.on('message', (raw) => { idleFrames.push(JSON.parse(rawToText(raw)) as Record<string, unknown>) })
    const idleClosed = new Promise<void>((resolve) => { wsIdle.once('close', () => { resolve() }) })
    await vi.waitFor(() => { expect(idleFrames).toContainEqual({ type: 'ready' }) })
    idleSrv.emitPartial('半句话')
    await idleClosed
    expect(idleFrames).toContainEqual({ type: 'done', text: '半句话' })
    expect(idleSrv.asrCloseSpy).toHaveBeenCalledTimes(1)

    // 11b. Active binary PCM frames reset the idle timeout until silence resumes.
    const keepAliveSrv = await startRouteServer({ idleTimeoutMs: 220, heartbeatIntervalMs: 5_000 })
    const kaFrames: Array<Record<string, unknown>> = []
    const wsActive = new WebSocket(`ws://127.0.0.1:${keepAliveSrv.port}${LIVE_ASR_STREAM_PATH}`)
    cleanups.push(() => { wsActive.terminate() })
    const readyReceived = Promise.withResolvers<undefined>()
    wsActive.on('message', (raw) => {
      const frame = JSON.parse(rawToText(raw)) as Record<string, unknown>
      kaFrames.push(frame)
      if (frame.type === 'ready') readyReceived.resolve(undefined)
    })
    let closedEarly = false
    const activeClosed = new Promise<void>((resolve) => { wsActive.once('close', () => { resolve() }) })
    wsActive.once('close', () => { closedEarly = true })
    await readyReceived.promise
    for (let i = 0; i < 6; i += 1) {
      wsActive.send(Buffer.alloc(64, i + 1))
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(closedEarly).toBe(false)
    }
    // After stopping frames, idle timer closes cleanly.
    await activeClosed
    expect(kaFrames).toContainEqual({ type: 'done', text: '' })
    expect(keepAliveSrv.asrCloseSpy).toHaveBeenCalledTimes(1)

    // 11c. Unresponsive client (autoPong: false) is terminated by ping/pong liveness heartbeat and closes upstream ASR.
    const hbSrv = await startRouteServer({ idleTimeoutMs: 5_000, heartbeatIntervalMs: 40 })
    const wsDead = new WebSocket(`ws://127.0.0.1:${hbSrv.port}${LIVE_ASR_STREAM_PATH}`, { autoPong: false })
    cleanups.push(() => { wsDead.terminate() })
    const hbClosed = new Promise<void>((resolve) => { wsDead.once('close', () => { resolve() }) })
    let sawPing = false
    wsDead.on('ping', () => { sawPing = true })
    await hbClosed
    expect(sawPing).toBe(true)
    expect(hbSrv.asrCloseSpy).toHaveBeenCalledTimes(1)
  })
})
