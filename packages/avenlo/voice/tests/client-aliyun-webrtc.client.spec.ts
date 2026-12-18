// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  extractVideoTelemetryFromStats,
  preferH264InSdp,
  prioritizeH264Codecs,
} from '../src/client/aliyun-webrtc.js'
import { LiveClientSession } from '../src/client/session.js'

const OFFER_SDP = [
  'v=0',
  'o=- 1 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=rtpmap:111 opus/48000/2',
  'm=video 9 UDP/TLS/RTP/SAVPF 96 102',
  'a=rtpmap:96 VP8/90000',
  'a=rtpmap:102 H264/90000',
  'a=fmtp:102 packetization-mode=1;profile-level-id=42e01f',
  '',
].join('\r\n')

const ANSWER_SDP = [
  'v=0',
  'o=- 2 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'm=video 9 UDP/TLS/RTP/SAVPF 102',
  'a=rtpmap:102 H264/90000',
  '',
].join('\r\n')

function registerListener<T>(map: Map<string, Set<(event: T) => void>>, name: string, fn: (event: T) => void): void {
  const set = map.get(name) ?? new Set()
  set.add(fn)
  map.set(name, set)
}

function parseJsonBody(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
}

class StubEventTarget<T = unknown> {
  readonly listeners = new Map<string, Set<(event: T) => void>>()
  addEventListener(name: string, fn: (event: T) => void): void { registerListener(this.listeners, name, fn) }
  removeEventListener(name: string, fn: (event: T) => void): void { this.listeners.get(name)?.delete(fn) }
}

function makeTrack(kind: 'audio' | 'video', label: string) {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  return {
    kind,
    label,
    enabled: true,
    contentHint: '',
    readyState: 'live' as MediaStreamTrackState,
    stop: vi.fn(function (this: { readyState: MediaStreamTrackState }) { this.readyState = 'ended' }),
    addEventListener: vi.fn((name: string, fn: (...args: unknown[]) => void) => {
      const set = listeners.get(name) ?? new Set()
      set.add(fn)
      listeners.set(name, set)
    }),
    removeEventListener: vi.fn((name: string, fn: (...args: unknown[]) => void) => {
      listeners.get(name)?.delete(fn)
    }),
  }
}

describe('LiveClientSession WebRTC H.264 dial and graceful WebSocket fallback', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('prioritizes H.264 profiles and paired RTX in both RTCRtpCodec capabilities and Offer SDP m=video lines', () => {
    const ordered = prioritizeH264Codecs([
      { mimeType: 'video/VP8', clockRate: 90_000 },
      { mimeType: 'video/AV1', clockRate: 90_000 },
      { mimeType: 'video/H264', clockRate: 90_000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=64001f' },
      { mimeType: 'video/rtx', clockRate: 90_000, sdpFmtpLine: 'apt=102' },
      { mimeType: 'video/H264', clockRate: 90_000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e01f' },
    ])
    expect(ordered.map(codec => `${codec.mimeType}:${codec.sdpFmtpLine ?? ''}`)).toEqual([
      'video/H264:packetization-mode=1;profile-level-id=42e01f',
      'video/H264:packetization-mode=1;profile-level-id=64001f',
      'video/rtx:apt=102',
      'video/VP8:',
      'video/AV1:',
    ])

    const multiCodecSdp = [
      'v=0',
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
      '',
    ].join('\r\n')
    const rewritten = preferH264InSdp(multiCodecSdp)
    const videoLine = rewritten.split('\r\n').find(line => line.startsWith('m=video '))
    expect(videoLine).toBe('m=video 9 UDP/TLS/RTP/SAVPF 102 103 96 97 98 99')
  })

  it('extracts real H.264 codec, resolution, FPS, and bitrate telemetry from RTCStatsReport samples', () => {
    const first = extractVideoTelemetryFromStats([
      { id: 'codec-h264', type: 'codec', mimeType: 'video/H264' },
      {
        id: 'outbound-video',
        type: 'outbound-rtp',
        kind: 'video',
        codecId: 'codec-h264',
        frameWidth: 1280,
        frameHeight: 720,
        framesPerSecond: 15,
        framesSent: 30,
        bytesSent: 150_000,
        timestamp: 10_000,
      },
    ])
    expect(first?.telemetry).toMatchObject({
      transport: 'aliyun-webrtc',
      codec: 'H264',
      width: 1280,
      height: 720,
      fps: 15,
      framesSent: 30,
    })

    const second = extractVideoTelemetryFromStats([
      { id: 'codec-h264', type: 'codec', mimeType: 'video/H264' },
      {
        id: 'outbound-video',
        type: 'outbound-rtp',
        kind: 'video',
        codecId: 'codec-h264',
        frameWidth: 1280,
        frameHeight: 720,
        framesSent: 60,
        bytesSent: 350_000,
        timestamp: 12_000,
      },
    ], first?.sample)
    expect(second?.telemetry).toMatchObject({
      codec: 'H264',
      fps: 15,
      bitrateKbps: 800,
      framesSent: 60,
    })
  })

  it('negotiates H.264 WebRTC video+audio when workspace supports WebRTC, bridges oai-events, and stops tracks on hangup', async () => {
    const micTrack = makeTrack('audio', 'Built-in Mic')
    const videoTrack = makeTrack('video', 'Primary Monitor')
    const setCodecPreferences = vi.fn()
    const setParameters = vi.fn(async () => undefined)
    const setRemoteDescription = vi.fn(async () => undefined)
    const dcSent: string[] = []
    const dcListeners = new Map<string, Set<(event: unknown) => void>>()
    const fakeDataChannel = {
      label: 'oai-events',
      readyState: 'open',
      send: vi.fn((data: string) => { dcSent.push(data) }),
      close: vi.fn(),
      addEventListener: vi.fn((name: string, fn: (event: unknown) => void) => {
        const set = dcListeners.get(name) ?? new Set()
        set.add(fn)
        dcListeners.set(name, set)
      }),
    }

    class FakeRTCPeerConnection {
      iceGatheringState: RTCIceGatheringState = 'complete'
      connectionState: RTCPeerConnectionState = 'connected'
      localDescription: RTCSessionDescriptionInit | null = null
      addEventListener = vi.fn()
      removeEventListener = vi.fn()
      addTransceiver = vi.fn((track: { kind: string }) => ({
        setCodecPreferences: track.kind === 'video' ? setCodecPreferences : undefined,
        sender: {
          getParameters: () => ({ encodings: [{}] }),
          setParameters,
        },
      }))
      createDataChannel = vi.fn(() => fakeDataChannel)
      createOffer = vi.fn(async () => ({ type: 'offer' as const, sdp: OFFER_SDP }))
      setLocalDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => { this.localDescription = desc })
      setRemoteDescription = setRemoteDescription
      getStats = vi.fn(async () => new Map<string, Record<string, unknown>>([
        ['c1', { id: 'c1', type: 'codec', mimeType: 'video/H264' }],
        ['v1', { id: 'v1', type: 'outbound-rtp', kind: 'video', codecId: 'c1', frameWidth: 1280, frameHeight: 720, framesPerSecond: 15, framesSent: 20, bytesSent: 90_000, timestamp: 1_000 }],
      ]))
      close = vi.fn()
    }

    const wsSent: string[] = []
    let activeWsListeners: Map<string, Set<(event: unknown) => void>> | undefined
    class FakeWebSocket extends StubEventTarget {
      static readonly OPEN = 1
      readyState = 1
      binaryType = 'arraybuffer'
      constructor(_url: string) {
        super()
        activeWsListeners = this.listeners
        queueMicrotask(() => {
          for (const fn of this.listeners.get('open') ?? []) fn({})
        })
      }
      send(data: string): void { wsSent.push(data) }
      close(): void { this.readyState = 3 }
    }

    let eventSourceListeners: Map<string, Set<(event: MessageEvent) => void>> | undefined
    class FakeEventSource extends StubEventTarget<MessageEvent> {
      static readonly CLOSED = 2
      readyState = 1
      constructor(_url: string) { super(); eventSourceListeners = this.listeners }
      close(): void { this.readyState = 2 }
    }

    class FakeAudioContext {
      state: AudioContextState = 'running'
      currentTime = 0
      destination = {}
      addEventListener = vi.fn()
      removeEventListener = vi.fn()
      resume = vi.fn(async () => undefined)
      close = vi.fn(async () => undefined)
    }

    const callsBodies: Record<string, unknown>[] = []
    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection)
    vi.stubGlobal('RTCRtpSender', {
      getCapabilities: () => ({
        codecs: [
          { mimeType: 'video/VP8', clockRate: 90_000 },
          { mimeType: 'video/H264', clockRate: 90_000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e01f' },
        ],
      }),
    })
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.stubGlobal('EventSource', FakeEventSource)
    vi.stubGlobal('AudioContext', FakeAudioContext)
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [micTrack],
          getAudioTracks: () => [micTrack],
        })),
        getDisplayMedia: vi.fn(async () => ({
          getTracks: () => [videoTrack],
          getVideoTracks: () => [videoTrack],
        })),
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
        callsBodies.push(parseJsonBody(init))
        return new Response(JSON.stringify({
          skydive: true, shareScreen: true, transport: 'aliyun-webrtc',
          callToken: 'tok-webrtc', callId: 'call-webrtc', answer: ANSWER_SDP,
          audioPath: 'plugins/avenlo-voice/audio', voice: 'Cherry',
        }), { status: 200 })
      }
      if (input.includes('/stop')) {
        return new Response(JSON.stringify({ stopped: true, confirmation: 'provider-close-v1' }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }))

    const session = new LiveClientSession('sess-client-webrtc')
    const dialPromise = session.start({ skydive: true, shareScreen: true })

    await vi.waitFor(() => {
      expect(wsSent.some(msg => msg.includes('"type":"webrtc-open"'))).toBe(true)
    })

    // Host sends session.update over control socket -> forwarded directly into oai-events DataChannel.
    for (const fn of activeWsListeners?.get('message') ?? []) {
      fn({ data: JSON.stringify({ type: 'webrtc-send', payload: { type: 'session.update', session: { voice: 'Cherry' } } }) })
    }
    expect(dcSent).toHaveLength(1)
    expect(JSON.parse(dcSent[0]!)).toMatchObject({ type: 'session.update' })

    // Emit SSE ready to complete session proof.
    for (const fn of eventSourceListeners?.get('ready') ?? []) {
      fn(new MessageEvent('ready', { data: JSON.stringify({ type: 'ready' }) }))
    }
    await dialPromise

    expect(callsBodies).toHaveLength(1)
    expect(callsBodies[0]).toMatchObject({ skydive: true, shareScreen: true, transport: 'aliyun-webrtc' })
    expect(String(callsBodies[0]!.offerSdp)).toContain('m=video 9 UDP/TLS/RTP/SAVPF 102 96')
    expect(setCodecPreferences).toHaveBeenCalledTimes(1)
    expect((setCodecPreferences.mock.calls[0]?.[0] as Array<{ mimeType: string }>)[0]?.mimeType).toBe('video/H264')
    expect(setRemoteDescription).toHaveBeenCalledWith({ type: 'answer', sdp: ANSWER_SDP })
    expect(videoTrack.contentHint).toBe('detail')
    expect(session.snapshot.transport).toBe('aliyun-webrtc')
    expect(session.snapshot.phase).toBe('listening')

    await session.stop()
    expect(micTrack.stop).toHaveBeenCalled()
    expect(videoTrack.stop).toHaveBeenCalled()
    expect(session.snapshot.phase).toBe('idle')
    expect(session.snapshot.transport).toBeUndefined()
  })

  it('falls back cleanly to aliyun-websocket when user cancels screen capture prompt', async () => {
    const issuedMicTracks: Array<ReturnType<typeof makeTrack>> = []
    const callsBodies: Record<string, unknown>[] = []

    const StubPeerConnection = vi.fn()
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
    let eventSourceListeners: Map<string, Set<(event: MessageEvent) => void>> | undefined
    class FallbackEventSource extends StubEventTarget<MessageEvent> {
      static readonly CLOSED = 2
      readyState = 1
      constructor(_url: string) { super(); eventSourceListeners = this.listeners }
      close(): void { this.readyState = 2 }
    }
    class FakeAudioContext {
      state: AudioContextState = 'running'
      sampleRate = 16_000
      currentTime = 0
      destination = {}
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
      createScriptProcessor = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null }))
      createGain = vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() }))
      addEventListener = vi.fn()
      removeEventListener = vi.fn()
      resume = vi.fn(async () => undefined)
      close = vi.fn(async () => undefined)
    }

    vi.stubGlobal('RTCPeerConnection', StubPeerConnection)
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
        getDisplayMedia: vi.fn(async () => { throw new DOMException('Permission denied', 'NotAllowedError') }),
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
        callsBodies.push(parseJsonBody(init))
        return new Response(JSON.stringify({
          skydive: true, shareScreen: true, transport: 'aliyun-websocket',
          callToken: 'tok-ws', callId: 'call-ws',
          audioPath: 'plugins/avenlo-voice/audio', voice: 'Cherry',
        }), { status: 200 })
      }
      if (input.includes('/stop')) {
        return new Response(JSON.stringify({ stopped: true, confirmation: 'provider-close-v1' }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }))

    const session = new LiveClientSession('sess-client-fallback')
    const dialPromise = session.start({ skydive: true, shareScreen: true })
    await vi.waitFor(() => { expect(eventSourceListeners).toBeDefined() })
    for (const fn of eventSourceListeners?.get('ready') ?? []) {
      fn(new MessageEvent('ready', { data: JSON.stringify({ type: 'ready' }) }))
    }
    await dialPromise

    expect(callsBodies).toHaveLength(1)
    expect(callsBodies[0]?.transport).toBeUndefined()
    expect(issuedMicTracks).toHaveLength(2)
    expect(issuedMicTracks[0]?.stop).toHaveBeenCalled()
    expect(session.snapshot.transport).toBe('aliyun-websocket')
    expect(session.snapshot.phase).toBe('listening')
    await session.stop()
  })
})
