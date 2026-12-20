/**
 * Sprint F Wave F2 (Poteto Rule 2: RED-before-GREEN) host voice regressions:
 * - P2-Voice-1b: AliyunVoiceSession preserves bounded PCM16 audio during WS reconnect and flushes on reconnect
 * - P2-Voice-3: noise / empty Skydive final ASR early return clears matching awaitingOmniFastAction instead of leaking it
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { AliyunVoiceProvider } from '../src/aliyun/client.ts'
import { LiveCallRegistry } from '../src/controller.ts'
import type { VoiceProvider, VoiceProviderEvents } from '../src/provider/types.ts'
import { createTestAgent } from './test-doubles.ts'

describe('Sprint F Wave F2 Host Voice Poteto Regressions (P2-Voice-1b + P2-Voice-3)', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const fn of cleanups.splice(0).reverse()) await fn()
  })

  it('P2-Voice-1b: buffers PCM16 audio sent while AliyunVoiceSession is reconnecting and flushes it after session.updated', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve) => { wss.once('listening', () => { resolve() }) })
    cleanups.push(() => new Promise<void>((resolve) => { wss.close(() => { resolve() }) }))
    const addr = wss.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0

    const sockets: Array<{ close(code?: number, reason?: string): void }> = []
    const secondSocketAudio: string[] = []
    let connIndex = 0
    wss.on('connection', (ws) => {
      const idx = connIndex++
      sockets.push(ws)
      ws.send(JSON.stringify({ type: 'session.created', session: { id: `sess-rec-${String(idx)}` } }))
      ws.on('message', (raw) => {
        const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : (typeof raw === 'string' ? raw : '{}')
        const msg = JSON.parse(text) as { type?: string; audio?: string }
        if (msg.type === 'session.update') {
          ws.send(JSON.stringify({ type: 'session.updated', session: { id: `sess-rec-${String(idx)}` } }))
        } else if (msg.type === 'input_audio_buffer.append' && idx === 1 && typeof msg.audio === 'string') {
          secondSocketAudio.push(msg.audio)
        }
      })
    })

    const provider = new AliyunVoiceProvider(
      async () => ({ baseUrl: `ws://127.0.0.1:${String(port)}`, apiKey: 'sk-test', model: 'qwen-omni' }),
      { allowLoopback: true },
    )
    const session = await provider.start({
      sessionId: 'sess-rec',
      realtimeSessionId: 'rt-rec',
      voice: 'Cherry',
      instructions: 'hi',
      signal: new AbortController().signal,
    }, {
      onEvent: () => {},
      onClose: () => {},
    })
    cleanups.push(() => session.close())
    await session.connect()
    await vi.waitFor(() => { expect(sockets).toHaveLength(1) })

    // Trigger transient disconnect -> enters reconnect backoff
    sockets[0]!.close(1011, 'transient drop')
    await new Promise(resolve => setTimeout(resolve, 40))

    // Send user audio while reconnecting -> MUST be buffered and flushed onto socket #2!
    const chunk = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])
    await session.sendAudio?.(chunk)

    await vi.waitFor(() => {
      expect(secondSocketAudio).toContain(chunk.toString('base64'))
    }, { timeout: 2_500 })
  })

  it('P2-Voice-3: noise Skydive final transcript clears pending Omni fast-action state instead of firing late fallback or accepting stale actions', async () => {
    vi.useFakeTimers()
    cleanups.push(() => { vi.useRealTimers() })
    const built = createTestAgent('sprint-f-v3-noise')
    let capturedEvents: VoiceProviderEvents | undefined
    const respondToFunctionCall = vi.fn()
    const send = vi.fn(async () => {})
    const provider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: false,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, events) => {
        capturedEvents = events
        return {
          kind: 'aliyun',
          callId: 'v3-noise-call',
          transport: 'aliyun-webrtc',
          sessionOwned: false,
          connect: async () => {},
          send,
          sendAudio: async () => {},
          respondToFunctionCall,
          cancelSpeech: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, turnSettleMs: 0, turnContinuationMs: 0 })
    cleanups.push(() => registry.closeAll())
    await registry.start({
      sessionId: built.agent.session.id,
      voice: 'Cherry',
      skydive: true,
      shareScreen: true,
    })

    // Speech starts, Omni proposes a fast action early, then final ASR resolves as noise -> MUST discard and never delegate.
    capturedEvents?.onEvent({ type: 'user.speech.started', itemId: 'item-noise-1' })
    capturedEvents?.onSkydiveFastAction?.('item-noise-1', 'fc-noise-1', { action: 'click', x: 400, y: 400 })
    capturedEvents?.onFinalTranscript?.('item-noise-1', '嗯')

    expect(respondToFunctionCall).toHaveBeenCalledWith('fc-noise-1', expect.stringContaining('discarded'))
    await vi.advanceTimersByTimeAsync(200)
    expect(built.followup).not.toHaveBeenCalled()
  })

  it('BlindReview P2-5: noise/empty final Skydive ASR clears already-queued Omni fast action and acknowledges its callId', async () => {
    const built = createTestAgent('sprint-f-p2-5-pending-omni')
    let capturedEvents: VoiceProviderEvents | undefined
    const respondToFunctionCall = vi.fn()
    const provider: VoiceProvider = {
      kind: 'aliyun',
      sessionOwned: false,
      status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
      start: async (_input, events) => {
        capturedEvents = events
        return {
          kind: 'aliyun',
          callId: 'p2-5-call',
          transport: 'aliyun-webrtc',
          sessionOwned: false,
          connect: async () => {},
          send: async () => {},
          sendAudio: async () => {},
          respondToFunctionCall,
          cancelSpeech: async () => {},
          close: async () => {},
        }
      },
    }
    const registry = new LiveCallRegistry(() => built.agent, { aliyun: provider, turnSettleMs: 0, turnContinuationMs: 0 })
    cleanups.push(() => registry.closeAll())
    await registry.start({
      sessionId: built.agent.session.id,
      voice: 'Cherry',
      skydive: true,
      shareScreen: true,
    })

    // Omni fast action arrives BEFORE final ASR -> queued pending verified ASR
    capturedEvents?.onEvent({ type: 'user.speech.started', itemId: 'item-early-noise' })
    capturedEvents?.onSkydiveFastAction?.('item-early-noise', 'fc-early-noise', { action: 'click', x: 500, y: 500 })
    expect(respondToFunctionCall).not.toHaveBeenCalled()

    // Final ASR resolves as noise -> MUST clear queued fast action and acknowledge fc-early-noise!
    capturedEvents?.onFinalTranscript?.('item-early-noise', '嗯')
    expect(respondToFunctionCall).toHaveBeenCalledWith('fc-early-noise', expect.stringContaining('discarded'))
    // Subsequent valid utterance must NOT receive the cleared action as stale
    respondToFunctionCall.mockClear()
    capturedEvents?.onEvent({ type: 'user.speech.started', itemId: 'item-after-noise' })
    capturedEvents?.onFinalTranscript?.('item-after-noise', '你好')
    expect(respondToFunctionCall).not.toHaveBeenCalled()
  })
})
