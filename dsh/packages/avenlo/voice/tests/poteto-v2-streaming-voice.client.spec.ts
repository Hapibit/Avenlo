// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LIVE_ASR_STREAM_ROUTE } from '../src/ids.ts'
import { LiveVoiceOwner, PTT_COMMIT_TAIL_MS } from '../src/client/session.ts'
import {
  startStreamingAsrSession,
  StreamingAsrError,
  type StreamingAsrSession,
} from '../src/client/streaming-asr.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

describe('Poteto v2 A2 Client: Streaming ASR & Tightened PTT Tail', () => {
  it('streams PCM16 live in startStreamingAsrSession + LiveVoiceOwner.startStreamingAsr and handles partial/stop/cancel', async () => {
    expect(PTT_COMMIT_TAIL_MS).toBe(100)

    const trackStop = vi.fn()
    const track = { readyState: 'live', muted: false, stop: trackStop }
    const ctxClose = vi.fn(async () => {})
    const order: string[] = []
    const workletPortRef: { handler: ((event: MessageEvent) => void) | null } = { handler: null }

    class FakeAudioWorkletNode {
      port = {
        set onmessage(fn: ((event: MessageEvent) => void) | null) { workletPortRef.handler = fn },
        get onmessage() { return workletPortRef.handler },
        postMessage: (data: unknown) => {
          if (data === 'flush') {
            queueMicrotask(() => {
              workletPortRef.handler?.({ data: new Int16Array([400, -400]).buffer } as MessageEvent)
              workletPortRef.handler?.({ data: 'flushed' } as MessageEvent)
            })
          }
        },
        close: vi.fn(),
      }
      connect = vi.fn()
      disconnect = vi.fn()
    }

    const seenFloatBuffers: Float32Array[] = []
    class FakeAudioContext {
      state = 'running'
      sampleRate = 16_000
      destination = {}
      audioWorklet = { addModule: vi.fn(async () => {}) }
      resume = vi.fn(async () => {})
      close = ctxClose
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
      createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }))
      createAnalyser = vi.fn(() => ({
        fftSize: 256,
        connect: vi.fn(),
        disconnect: vi.fn(),
        getFloatTimeDomainData: (buf: Float32Array) => {
          seenFloatBuffers.push(buf)
          buf.fill(0.25)
        },
      }))
    }

    const createdSockets: FakeBrowserWs[] = []
    class FakeBrowserWs extends EventTarget {
      static readonly CONNECTING = 0
      static readonly OPEN = 1
      static readonly CLOSING = 2
      static readonly CLOSED = 3
      readonly CONNECTING = 0
      readonly OPEN = 1
      readonly CLOSING = 2
      readonly CLOSED = 3
      readyState = 0
      binaryType = 'blob'
      sent: Array<string | ArrayBuffer> = []
      close = vi.fn(() => { this.readyState = 3 })
      send = vi.fn((data: string | ArrayBuffer) => {
        this.sent.push(data)
        if (typeof data === 'string' && data.includes('"finish"')) {
          queueMicrotask(() => {
            this.dispatchEvent(new MessageEvent('message', {
              data: JSON.stringify({ type: 'done', text: '最终流式识别结果' }),
            }))
          })
        }
      })
      constructor(readonly url: string) {
        super()
        order.push('ws')
        createdSockets.push(this)
        queueMicrotask(() => {
          this.readyState = 1
          this.dispatchEvent(new Event('open'))
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'ready' }) }))
        })
      }
    }

    vi.stubGlobal('__DSH_TRANSPORT__', { streamBaseUrl: 'http://127.0.0.1:4321/' })
    vi.stubGlobal('WebSocket', FakeBrowserWs)
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => {
          order.push('mic')
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        }),
      },
    })
    vi.stubGlobal('AudioContext', FakeAudioContext)
    vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode)
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:stream-asr'),
      revokeObjectURL: vi.fn(),
    }))

    const partials: string[] = []
    const session: StreamingAsrSession = await startStreamingAsrSession({
      onPartial: (text) => { partials.push(text) },
    })

    expect(createdSockets[0]?.url).toBe(`ws://127.0.0.1:4321/${LIVE_ASR_STREAM_ROUTE}`)
    expect(order).toContain('ws')
    expect(order).toContain('mic')
    expect(session.amplitude()).toBeGreaterThan(0)
    expect(session.amplitude()).toBeGreaterThan(0)
    expect(seenFloatBuffers).toHaveLength(2)
    expect(seenFloatBuffers[0]).toBe(seenFloatBuffers[1])

    const pcmChunk = new Int16Array(640).fill(1000).buffer
    workletPortRef.handler?.({ data: pcmChunk } as MessageEvent)
    expect(createdSockets[0]?.sent.some(item => item instanceof ArrayBuffer && item.byteLength === 1280)).toBe(true)

    createdSockets[0]?.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({ type: 'partial', text: '最终流式' }),
    }))
    expect(partials).toEqual(['最终流式'])

    const finalText = await session.stop()
    expect(finalText).toBe('最终流式识别结果')
    expect(createdSockets[0]?.sent.some(item => typeof item === 'string' && item.includes('"finish"'))).toBe(true)
    expect(trackStop).toHaveBeenCalledOnce()
    expect(ctxClose).toHaveBeenCalledOnce()

    // LiveVoiceOwner.startStreamingAsr delegates cleanly and cancel() releases hardware.
    const owner = new LiveVoiceOwner()
    cleanups.push(() => { owner.dispose() })
    const owned = await owner.startStreamingAsr()
    owned.cancel()
    expect(trackStop).toHaveBeenCalledTimes(2)

    // API_KEY_REQUIRED from server rejects with StreamingAsrError and releases mic/AudioContext.
    vi.stubGlobal('WebSocket', class extends EventTarget {
      static readonly OPEN = 1
      readyState = 1
      binaryType = 'blob'
      close = vi.fn()
      send = vi.fn()
      constructor() {
        super()
        queueMicrotask(() => {
          this.dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({ type: 'error', code: 'API_KEY_REQUIRED', message: 'API key required' }),
          }))
        })
      }
    })
    await expect(startStreamingAsrSession()).rejects.toMatchObject({
      name: StreamingAsrError.name,
      code: 'API_KEY_REQUIRED',
    })
    expect(trackStop).toHaveBeenCalledTimes(3)
  })
})
