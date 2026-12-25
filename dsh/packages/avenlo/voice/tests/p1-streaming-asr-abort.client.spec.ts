// @vitest-environment jsdom
/**
 * Root-cause regression tests for P1 #7:
 * `startStreamingAsrSession` with explicit `deviceId` MUST race `getUserMedia` with `signal` abort
 * instead of hanging forever, and MUST stop all tracks if `getUserMedia` resolves after abort.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startStreamingAsrSession, StreamingAsrError } from '../src/client/streaming-asr.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

class FakeAudioContext {
  state = 'running'
  sampleRate = 16_000
  destination = {}
  audioWorklet = { addModule: vi.fn(async () => {}) }
  resume = vi.fn(async () => {})
  close = vi.fn(async () => {})
  createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
  createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }))
}

describe('Voice Client P1 #7: startStreamingAsrSession deviceId abort & late-track cleanup', () => {
  it('rejects immediately on signal abort while deviceId getUserMedia is pending and stops late-resolving tracks', async () => {
    const deferredStream = Promise.withResolvers<MediaStream>()
    const lateTrackStop = vi.fn()
    const wsCloseSpy = vi.fn()

    class PendingBrowserWs extends EventTarget {
      static readonly OPEN = 1
      readonly OPEN = 1
      readyState = 0
      binaryType = 'blob'
      close = wsCloseSpy
      send = vi.fn()
    }

    vi.stubGlobal('__DSH_TRANSPORT__', { streamBaseUrl: 'http://127.0.0.1:4321/' })
    vi.stubGlobal('WebSocket', PendingBrowserWs)
    vi.stubGlobal('AudioContext', FakeAudioContext)
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:stream-asr-abort'),
      revokeObjectURL: vi.fn(),
    }))
    const makeFakeMediaStream = (stop: () => void): MediaStream => {
      const track: MediaStreamTrack = Object.assign(new EventTarget(), {
        contentHint: '',
        enabled: true,
        id: 'fake-audio-track',
        kind: 'audio',
        label: 'Fake Mic',
        muted: false,
        readyState: 'live' as const,
        onended: null,
        onmute: null,
        onunmute: null,
        applyConstraints: async () => {},
        clone: () => track,
        getCapabilities: () => ({}),
        getConstraints: () => ({}),
        getSettings: () => ({}),
        stop,
      })
      const stream: MediaStream = Object.assign(new EventTarget(), {
        active: true,
        id: 'fake-stream',
        onaddtrack: null,
        onremovetrack: null,
        addTrack: () => {},
        clone: () => stream,
        getAudioTracks: () => [track],
        getTrackById: () => track,
        getTracks: () => [track],
        getVideoTracks: () => [],
        removeTrack: () => {},
      })
      return stream
    }
    const getUserMedia = vi.fn<(_constraints?: MediaStreamConstraints) => Promise<MediaStream>>(() => deferredStream.promise)
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })

    const abort = new AbortController()
    const startPromise = startStreamingAsrSession({
      deviceId: 'usb-mic-1',
      signal: abort.signal,
    })

    // Abort while getUserMedia is still unresolved.
    abort.abort(new StreamingAsrError('user aborted mic', 'CANCELLED'))
    await expect(startPromise).rejects.toThrow('user aborted mic')
    expect(getUserMedia).toHaveBeenCalledTimes(1)
    expect(getUserMedia.mock.calls[0]?.[0]).toMatchObject({
      audio: { deviceId: { exact: 'usb-mic-1' } },
    })
    expect(wsCloseSpy).toHaveBeenCalled()

    // Late resolution of getUserMedia MUST stop all tracks immediately so hardware mic is never leaked.
    const lateStream = makeFakeMediaStream(lateTrackStop)
    deferredStream.resolve(lateStream)
    await Promise.resolve()
    await Promise.resolve()
    expect(lateTrackStop).toHaveBeenCalledOnce()
  })

  it('does not hang when WS startup fails while deviceId getUserMedia is still pending and stops late tracks', async () => {
    const deferredStream = Promise.withResolvers<MediaStream>()
    const lateTrackStop = vi.fn()

    class FailingBrowserWs extends EventTarget {
      static readonly OPEN = 1
      readonly OPEN = 1
      readyState = 1
      binaryType = 'blob'
      close = vi.fn()
      send = vi.fn()
      constructor() {
        super()
        queueMicrotask(() => {
          this.dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({ type: 'error', code: 'API_KEY_REQUIRED', message: 'Missing key' }),
          }))
        })
      }
    }

    vi.stubGlobal('__DSH_TRANSPORT__', { streamBaseUrl: 'http://127.0.0.1:4321/' })
    vi.stubGlobal('WebSocket', FailingBrowserWs)
    vi.stubGlobal('AudioContext', FakeAudioContext)
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:stream-asr-ws-fail'),
      revokeObjectURL: vi.fn(),
    }))
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn(() => deferredStream.promise) } })

    await expect(startStreamingAsrSession({ deviceId: 'usb-mic-2' })).rejects.toMatchObject({
      code: 'API_KEY_REQUIRED',
    })

    const track: MediaStreamTrack = Object.assign(new EventTarget(), {
      contentHint: '',
      enabled: true,
      id: 'fake-audio-track-2',
      kind: 'audio',
      label: 'Fake Mic 2',
      muted: false,
      readyState: 'live' as const,
      onended: null,
      onmute: null,
      onunmute: null,
      applyConstraints: async () => {},
      clone: () => track,
      getCapabilities: () => ({}),
      getConstraints: () => ({}),
      getSettings: () => ({}),
      stop: lateTrackStop,
    })
    const lateStream: MediaStream = Object.assign(new EventTarget(), {
      active: true,
      id: 'fake-stream-2',
      onaddtrack: null,
      onremovetrack: null,
      addTrack: () => {},
      clone: () => lateStream,
      getAudioTracks: () => [track],
      getTrackById: () => track,
      getTracks: () => [track],
      getVideoTracks: () => [],
      removeTrack: () => {},
    })
    deferredStream.resolve(lateStream)
    await Promise.resolve()
    await Promise.resolve()
    expect(lateTrackStop).toHaveBeenCalledOnce()
  })
})
