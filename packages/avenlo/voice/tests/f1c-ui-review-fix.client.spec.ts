// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiveClientSession } from '../src/client/session.js'
import { dialAliyunWebRtcCall } from '../src/client/webrtc-dial.js'

class StubEventTarget<T = unknown> {
  readonly listeners = new Map<string, Set<(event: T) => void>>()
  addEventListener(name: string, fn: (event: T) => void): void {
    const set = this.listeners.get(name) ?? new Set()
    set.add(fn)
    this.listeners.set(name, set)
  }
  removeEventListener(name: string, fn: (event: T) => void): void {
    this.listeners.get(name)?.delete(fn)
  }
}

function makeTrack(kind: 'audio' | 'video', label: string) {
  return {
    kind,
    label,
    enabled: true,
    contentHint: '',
    readyState: 'live' as MediaStreamTrackState,
    stop: vi.fn(),
    getSettings: () => ({ width: 1280, height: 720, frameRate: 30 }),
    applyConstraints: vi.fn(async () => undefined),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }
}

function parseJsonBody(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
}

function installFallbackGlobals(options: {
  readonly getDisplayMedia: () => Promise<MediaStream>
  readonly onCalls?: (body: Record<string, unknown>) => Response
}) {
  const issuedMicTracks: Array<ReturnType<typeof makeTrack>> = []
  let eventSourceListeners: Map<string, Set<(event: MessageEvent) => void>> | undefined
  let audioContextState: AudioContextState = 'running'
  const audioListeners = new Map<string, Set<() => void>>()
  const callsBodies: Record<string, unknown>[] = []

  class FallbackWebSocket extends StubEventTarget {
    static readonly OPEN = 1
    readyState = 1
    binaryType = 'arraybuffer'
    constructor(_url: string) {
      super()
      queueMicrotask(() => {
        for (const fn of this.listeners.get('open') ?? []) fn({})
      })
    }
    send(): void {}
    close(): void { this.readyState = 3 }
  }
  class FallbackEventSource extends StubEventTarget<MessageEvent> {
    static readonly CLOSED = 2
    readyState = 1
    constructor(_url: string) {
      super()
      eventSourceListeners = this.listeners
    }
    close(): void { this.readyState = 2 }
  }
  class FakeAudioContext {
    sampleRate = 16_000
    currentTime = 0
    destination = {}
    get state(): AudioContextState { return audioContextState }
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
    createScriptProcessor = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null }))
    createGain = vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() }))
    addEventListener = vi.fn((name: string, fn: () => void) => {
      const set = audioListeners.get(name) ?? new Set()
      set.add(fn)
      audioListeners.set(name, set)
    })
    removeEventListener = vi.fn((name: string, fn: () => void) => {
      audioListeners.get(name)?.delete(fn)
    })
    resume = vi.fn(async () => undefined)
    close = vi.fn(async () => undefined)
  }

  vi.stubGlobal('RTCPeerConnection', vi.fn())
  vi.stubGlobal('WebSocket', FallbackWebSocket)
  vi.stubGlobal('EventSource', FallbackEventSource)
  vi.stubGlobal('AudioContext', FakeAudioContext)
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => {
        const track = makeTrack('audio', 'Built-in Mic')
        issuedMicTracks.push(track)
        return {
          getTracks: () => [track],
          getAudioTracks: () => [track],
        }
      }),
      getDisplayMedia: vi.fn(options.getDisplayMedia),
    },
  })
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    if (input.includes('/status')) {
      return new Response(JSON.stringify({
        skydive: true, ready: true, webrtc: true, voices: [], defaultVoice: 'Cherry',
        provider: { kind: 'aliyun', ready: true },
      }), { status: 200 })
    }
    if (input.includes('/calls')) {
      const body = parseJsonBody(init)
      callsBodies.push(body)
      if (options.onCalls) return options.onCalls(body)
      return new Response(JSON.stringify({
        skydive: true, shareScreen: false, transport: 'aliyun-websocket',
        callToken: 'tok-ws-audio', callId: 'call-ws-audio',
        audioPath: 'plugins/avenlo-voice/audio', voice: 'Cherry',
      }), { status: 200 })
    }
    if (input.includes('/stop')) {
      return new Response(JSON.stringify({ stopped: true, confirmation: 'provider-close-v1' }), { status: 200 })
    }
    return new Response('{}', { status: 200 })
  }))

  return {
    callsBodies,
    issuedMicTracks,
    emitReady: () => {
      for (const fn of eventSourceListeners?.get('ready') ?? []) {
        fn(new MessageEvent('ready', { data: JSON.stringify({ type: 'ready' }) }))
      }
    },
    emitAudioRunning: () => {
      audioContextState = 'running'
      for (const fn of audioListeners.get('statechange') ?? []) fn()
    },
  }
}

describe('F1-C UI review fix: screen share denial never silently falls back with shareScreen:true', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each(['NotAllowedError', 'PermissionDeniedError', 'AbortError'] as const)(
    'dialAliyunWebRtcCall returns fallback-audio-only when getDisplayMedia throws %s',
    async (errorName) => {
      vi.stubGlobal('RTCPeerConnection', vi.fn())
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: vi.fn(async () => {
            const track = makeTrack('audio', 'Mic')
            return { getTracks: () => [track], getAudioTracks: () => [track] }
          }),
          getDisplayMedia: vi.fn(async () => { throw new DOMException('denied', errorName) }),
        },
      })

      const outcome = await dialAliyunWebRtcCall({
        sessionId: 'sess-denied',
        intent: { skydive: true, shareScreen: true },
        voice: 'Cherry',
        abort: new AbortController(),
        context: {} as AudioContext,
        dialStart: Date.now(),
        isCurrent: () => true,
        onStage: vi.fn(),
        receiveCall: vi.fn(),
        closeLateCall: vi.fn(),
        bindLiveCall: vi.fn(),
        cleanupBoundCall: vi.fn(async () => undefined),
        onInputLevel: vi.fn(),
        onOutputLevel: vi.fn(),
        onMicrophoneEnded: vi.fn(),
        onMicrophoneMuted: vi.fn(),
        onScreenShareEnded: vi.fn(),
        onClose: vi.fn(),
      })

      expect(outcome).toEqual({ status: 'fallback-audio-only', reason: 'screen-share-denied' })
    },
  )

  it('falls back to audio-only WS with shareScreen:false and preserves denial warning', async () => {
    const env = installFallbackGlobals({
      getDisplayMedia: async () => { throw new DOMException('Permission denied', 'NotAllowedError') },
    })

    const session = new LiveClientSession('sess-f1c-audio-only')
    const dialPromise = session.start({ skydive: true, shareScreen: true })
    await vi.waitFor(() => { expect(env.callsBodies).toHaveLength(1) })
    env.emitReady()
    await dialPromise

    expect(env.callsBodies[0]).toMatchObject({ skydive: true, shareScreen: false })
    expect(session.skydiveShareEnabled).toBe(false)
    expect(session.snapshot.transport).toBe('aliyun-websocket')
    expect(session.snapshot.phase).toBe('listening')
    expect(session.snapshot.mediaWarning).toMatch(/屏幕共享|screen/i)

    env.emitAudioRunning()
    expect(session.snapshot.mediaWarning).toMatch(/屏幕共享|screen/i)
    await session.stop()
  })

  it('rejects a WS response that falsely confirms shareScreen:true after getDisplayMedia denial', async () => {
    const env = installFallbackGlobals({
      getDisplayMedia: async () => { throw new DOMException('Permission denied', 'NotAllowedError') },
      onCalls: () => new Response(JSON.stringify({
        skydive: true, shareScreen: true, transport: 'aliyun-websocket',
        callToken: 'tok-ws-lying', callId: 'call-ws-lying',
        audioPath: 'plugins/avenlo-voice/audio', voice: 'Cherry',
      }), { status: 200 }),
    })

    const session = new LiveClientSession('sess-f1c-reject-lying-host')
    await session.start({ skydive: true, shareScreen: true })

    expect(env.callsBodies[0]).toMatchObject({ skydive: true, shareScreen: false })
    expect(session.skydiveShareEnabled).toBe(false)
    expect(session.snapshot.phase).toBe('idle')
    expect(session.snapshot.errorCode).toBe('SKYDIVE_REALTIME_REQUIRED')
  })
})
