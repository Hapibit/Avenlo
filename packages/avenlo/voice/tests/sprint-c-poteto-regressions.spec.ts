/**
 * Sprint C (Poteto Rule 2: RED-before-GREEN) host voice regression suite verifying:
 * - P1-V1b: pending hangup ignores trailing final ASR so farewell playback completes
 * - P1-V3: Speculative TTS `prepareSpeech` errors do NOT kill an active live call via `events.onError`
 * - P1-V4: `closeSession()` during in-flight `startExclusive()` causes `throwIfTerminated()` to reject instead of returning dead handle
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiveCallRegistry } from '../src/controller.ts'
import { AliyunSessionVoiceProvider } from '../src/provider/aliyun-asr-tts.ts'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.ts'
import { createTestAgent } from './test-doubles.ts'

describe('Sprint C Host Voice Poteto Regressions (P1-V1b, P1-V3, P1-V4)', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('P1-V1b: trailing final transcript while hangup is pending does NOT cancel farewell playback', async () => {
    const built = createTestAgent('v1b-hangup-sess')
    let capturedEvents: VoiceProviderEvents | undefined
    const send = vi.fn(async () => {})
    const cancelSpeech = vi.fn(async () => {})
    const provider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: false,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, events) => {
        capturedEvents = events
        return {
          kind: 'aliyun',
          callId: 'v1b-call',
          transport: 'aliyun-websocket',
          sessionOwned: false,
          connect: async () => {},
          send,
          sendAudio: async () => {},
          cancelSpeech,
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, turnSettleMs: 0, turnContinuationMs: 0 })
    cleanups.push(() => registry.closeAll())
    await registry.start({ sessionId: built.agent.session.id, voice: 'Cherry' })

    // User explicitly requested hangup, then Omni triggers end-call while farewell audio is playing
    capturedEvents?.onFinalTranscript?.('user-bye-1', '好了，拜拜，挂了吧')
    capturedEvents?.onEndCallRequested?.('call-end-1', 'bye')
    send.mockClear()
    cancelSpeech.mockClear()

    // Background noise / trailing final ASR arrives during pending farewell hangup
    capturedEvents?.onFinalTranscript?.('noise-item-1', '请帮我打开设置')
    await new Promise(resolve => setTimeout(resolve, 60))

    // Farewell audio MUST NOT be cancelled!
    expect(cancelSpeech).not.toHaveBeenCalled()
  })

  it('P1-V3: speculative prepareSpeech TTS error does NOT propagate to events.onError and kill the live call', async () => {
    let ttsErrorCb: ((err: Error) => void) | undefined
    const provider = new AliyunSessionVoiceProvider({
      resolveConfig: () => ({ baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'sk-test' }),
      resolveVoice: () => 'longanyang',
      recognition: {
        kind: 'aliyun',
        sessionOwned: false,
        status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
        start: async () => ({
          kind: 'aliyun',
          callId: 'v3-rec',
          transport: 'aliyun-websocket',
          sessionOwned: false,
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          cancelSpeech: async () => {},
          close: async () => {},
        }),
      },
      createTts: (opts) => {
        ttsErrorCb = opts.onError
        return {
          speak: vi.fn(),
          finish: vi.fn(),
          close: vi.fn(async () => {}),
        }
      },
    })

    const providerEvents: Array<{ type: string }> = []
    const session = await provider.start({
      sessionId: 'sess-v3',
      realtimeSessionId: 'rt-v3',
      voice: 'longanyang',
      instructions: 'hi',
      signal: new AbortController().signal,
    }, {
      onEvent: (ev) => { providerEvents.push(ev) },
      onClose: () => {},
    })
    cleanups.push(() => session.close())
    await session.connect()

    // Speculative pre-warm fails immediately on TTS handshake error
    await session.prepareSpeech?.('resp-speculative-1')
    ttsErrorCb?.(new Error('transient tts prewarm socket failure'))

    // Active live voice call MUST remain alive (no fatal `{ type: 'error' }` event emitted for speculative prewarm!)
    expect(providerEvents.some(ev => ev.type === 'error')).toBe(false)
  })

  it('P1-V4: closeSession() during in-flight connect() causes start() to throw instead of returning a dead call handle', async () => {
    const built = createTestAgent('v4-race-sess')
    let releaseConnect: (() => void) | undefined
    const connectStarted = new Promise<void>((resolve) => {
      releaseConnect = resolve
    })
    let finishConnect: (() => void) | undefined
    const provider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: true,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async () => ({
        kind: 'aliyun',
        callId: 'v4-call',
        transport: 'aliyun-websocket',
        sessionOwned: true,
        connect: async () => {
          releaseConnect?.()
          await new Promise<void>((resolve) => { finishConnect = resolve })
        },
        send: async () => {},
        sendAudio: async () => {},
        cancelSpeech: async () => {},
        close: async () => {},
      }),
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider })
    cleanups.push(() => registry.closeAll())

    const startPromise = registry.start({ sessionId: built.agent.session.id, voice: 'longanyang' })
    await connectStarted

    // Concurrent /stop calls closeSession while connect() is still in flight
    const closePromise = registry.closeSession(built.agent.session.id)
    await Promise.resolve()
    finishConnect?.()

    await expect(startPromise).rejects.toThrow(/closed|terminated|cancel/iu)
    await closePromise
  })
})
