// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  extractVideoTelemetryFromStats,
  preferH264InSdp,
  prepareAliyunWebRtcOffer,
  prioritizeH264Codecs,
} from '../src/client/aliyun-webrtc.js'
import { answerSdpHasH264Video, WebRtcDataChannelHub } from '../src/client/aliyun-webrtc-channel.js'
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
    const replaceTrack = vi.fn(async () => undefined)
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
      static mockGetStats = 0
      iceGatheringState: RTCIceGatheringState = 'complete'
      connectionState: RTCPeerConnectionState = 'connected'
      localDescription: RTCSessionDescriptionInit | null = null
      addEventListener = vi.fn()
      removeEventListener = vi.fn()
      addTransceiver = vi.fn((track: string | { kind: string }) => {
        const kind = typeof track === 'string' ? track : track.kind
        return {
          setCodecPreferences: kind === 'video' ? setCodecPreferences : undefined,
          sender: {
            getParameters: () => ({ encodings: [{}] }),
            setParameters,
            replaceTrack: kind === 'video' ? replaceTrack : vi.fn(async () => undefined),
          },
        }
      })
      createDataChannel = vi.fn(() => fakeDataChannel)
      createOffer = vi.fn(async () => ({ type: 'offer' as const, sdp: OFFER_SDP }))
      setLocalDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => { this.localDescription = desc })
      setRemoteDescription = setRemoteDescription
      getStats = vi.fn(async () => {
        FakeRTCPeerConnection.mockGetStats += 1
        return new Map<string, Record<string, unknown>>([
          ['c1', { id: 'c1', type: 'codec', mimeType: 'video/H264' }],
          ['v1', { id: 'v1', type: 'outbound-rtp', kind: 'video', codecId: 'c1', frameWidth: 1280, frameHeight: 720, framesPerSecond: 15, framesSent: 20, bytesSent: 90_000, timestamp: 1_000 }],
        ])
      })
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

    // Fast JSON relay preserves nested "type" payloads without corrupting DataChannel framing.
    const nestedPayload = { type: 'session.update', response: { output: [{ type: 'message' }] } }
    for (const fn of activeWsListeners?.get('message') ?? []) {
      fn({ data: JSON.stringify({ type: 'webrtc-send', payload: nestedPayload }) })
    }
    expect(JSON.parse(dcSent[1]!)).toEqual(nestedPayload)

    // Video track MUST NOT attach/enable before session.updated confirms readiness.
    expect(videoTrack.enabled).toBe(false)
    expect(replaceTrack).not.toHaveBeenCalledWith(videoTrack)

    // Emit server session.updated over oai-events DataChannel -> mounts video via replaceTrack.
    for (const fn of dcListeners.get('message') ?? []) {
      fn({ data: JSON.stringify({ type: 'session.updated', session: { turn_detection: { type: 'semantic_vad_ec' } } }) })
    }
    expect(videoTrack.enabled).toBe(true)
    expect(replaceTrack).toHaveBeenCalledWith(videoTrack)
    session.toggleMute()
    expect(videoTrack.enabled).toBe(false)
    expect(replaceTrack).toHaveBeenCalledWith(null)
    session.toggleMute()
    expect(videoTrack.enabled).toBe(true)
    expect(replaceTrack).toHaveBeenLastCalledWith(videoTrack)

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
          skydive: true, shareScreen: false, transport: 'aliyun-websocket',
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
    expect(callsBodies[0]?.shareScreen).toBe(false)
    expect(session.skydiveShareEnabled).toBe(false)
    expect(session.snapshot.mediaWarning).toMatch(/屏幕共享|screen/i)
    expect(issuedMicTracks).toHaveLength(2)
    expect(issuedMicTracks[0]?.stop).toHaveBeenCalled()
    expect(session.snapshot.transport).toBe('aliyun-websocket')
    expect(session.snapshot.phase).toBe('listening')
    await session.stop()
  })

  it('finishes ICE gathering immediately on first host candidate when iceServers is empty and overlaps DSP with getDisplayMedia', async () => {
    vi.useFakeTimers()
    try {
      const micTrack = makeTrack('audio', 'Mic')
      const videoTrack = makeTrack('video', 'Screen')
      const listeners = new Map<string, Set<(event: unknown) => void>>()
      const eventsOrder: string[] = []
      let releaseDisplay!: () => void
      let markDspStarted!: () => void
      const dspStarted = new Promise<void>((resolve) => { markDspStarted = resolve })

      class GatheringFakePC {
        iceGatheringState: RTCIceGatheringState = 'gathering'
        localDescription: RTCSessionDescriptionInit | null = null
        addEventListener(name: string, fn: (event: unknown) => void): void {
          registerListener(listeners, name, fn)
          if (name === 'icecandidate') {
            queueMicrotask(() => {
              fn({ candidate: { candidate: 'candidate:1 1 UDP 1 127.0.0.1 9 typ host' } })
            })
          }
        }
        removeEventListener(name: string, fn: (event: unknown) => void): void { listeners.get(name)?.delete(fn) }
        addTransceiver = vi.fn(() => ({
          sender: {
            getParameters: () => ({ encodings: [{}] }),
            setParameters: vi.fn(async () => undefined),
          },
        }))
        createDataChannel = vi.fn(() => ({
          label: 'oai-events',
          readyState: 'connecting',
          send: vi.fn(),
          close: vi.fn(),
          addEventListener: vi.fn(),
        }))
        createOffer = vi.fn(async () => ({ type: 'offer' as const, sdp: OFFER_SDP }))
        setLocalDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => { this.localDescription = desc })
        close = vi.fn()
      }
      class DspOrderAudioContext {
        state: AudioContextState = 'running'
        audioWorklet = {
          addModule: vi.fn(async () => {
            eventsOrder.push('dsp-addModule')
            markDspStarted()
          }),
        }
        resume = vi.fn(async () => undefined)
        close = vi.fn(async () => undefined)
        createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
        createMediaStreamDestination = vi.fn(() => ({
          stream: { getTracks: () => [micTrack], getAudioTracks: () => [micTrack] },
          disconnect: vi.fn(),
        }))
      }

      vi.stubGlobal('RTCPeerConnection', GatheringFakePC)
      vi.stubGlobal('AudioContext', DspOrderAudioContext)
      vi.stubGlobal('AudioWorkletNode', class {
        port = { onmessage: null, close: vi.fn() }
        connect = vi.fn()
        disconnect = vi.fn()
      })
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:order')
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: vi.fn(async () => ({ getTracks: () => [micTrack], getAudioTracks: () => [micTrack] })),
          getDisplayMedia: vi.fn(() => new Promise<MediaStream>((resolve) => {
            releaseDisplay = () => {
              eventsOrder.push('display-resolved')
              resolve({ getTracks: () => [videoTrack], getVideoTracks: () => [videoTrack] } as never)
            }
          })),
        },
      })

      const offerPromise = prepareAliyunWebRtcOffer(new AbortController().signal)
      await dspStarted
      expect(eventsOrder).toEqual(['dsp-addModule'])
      releaseDisplay()
      const offer = await offerPromise
      expect(eventsOrder).toEqual(['dsp-addModule', 'display-resolved'])
      // Zero timer advancement needed -> resolved immediately on first host candidate (not 80ms ICE_HOST_SETTLE_MS).
      expect(offer.hasH264Video).toBe(true)
      offer.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('multiplexes server-created txt DataChannel with event_id deduplication and Answer SDP H.264 verification', () => {
    const makeChannel = (label: string, initialState: RTCDataChannelState) => {
      const listeners = new Map<string, Set<(event: unknown) => void>>()
      const sent: string[] = []
      const channel = {
        label,
        readyState: initialState,
        send: vi.fn((data: string) => { sent.push(data) }),
        close: vi.fn(),
        addEventListener: vi.fn((name: string, fn: (event: unknown) => void) => {
          registerListener(listeners, name, fn)
        }),
        removeEventListener: vi.fn(),
        emit(name: string, event: unknown = {}): void {
          for (const fn of listeners.get(name) ?? []) fn(event)
        },
      }
      return { channel, sent }
    }

    const hub = new WebRtcDataChannelHub()
    const localDc = makeChannel('oai-events', 'connecting')
    const remoteTxt = makeChannel('txt', 'connecting')
    const onFirstOpen = vi.fn()
    const onMessage = vi.fn()
    const onAllClosed = vi.fn()

    hub.attachChannel(localDc.channel as never, 'local')
    hub.bindHandlers({ onFirstOpen, onMessage, onAllClosed })
    // Outbound frames before open are buffered FIFO and flushed on first open.
    expect(hub.send('{"type":"session.update"}')).toBe(false)

    hub.attachChannel(remoteTxt.channel as never, 'remote')
    remoteTxt.channel.readyState = 'open'
    remoteTxt.channel.emit('open')
    expect(onFirstOpen).toHaveBeenCalledTimes(1)
    expect(onFirstOpen).toHaveBeenCalledWith('txt', 'remote')
    expect(remoteTxt.sent).toEqual(['{"type":"session.update"}'])

    // Opening the second channel must NOT emit a duplicate webrtc-open.
    localDc.channel.readyState = 'open'
    localDc.channel.emit('open')
    expect(onFirstOpen).toHaveBeenCalledTimes(1)

    // Identical event_id across both channels is delivered exactly once.
    const dup = JSON.stringify({ event_id: 'evt-1', type: 'session.updated' })
    remoteTxt.channel.emit('message', { data: dup })
    localDc.channel.emit('message', { data: dup })
    expect(onMessage).toHaveBeenCalledTimes(1)
    expect(onMessage).toHaveBeenCalledWith(dup)

    // Closing oai-events while txt stays open must NOT close the call.
    localDc.channel.readyState = 'closed'
    localDc.channel.emit('close')
    expect(onAllClosed).not.toHaveBeenCalled()

    // Closing the last remaining channel closes the hub listener.
    remoteTxt.channel.readyState = 'closed'
    remoteTxt.channel.emit('close')
    expect(onAllClosed).toHaveBeenCalledTimes(1)

    hub.close()

    expect(answerSdpHasH264Video(ANSWER_SDP)).toBe(true)
    expect(answerSdpHasH264Video(ANSWER_SDP.replace('m=video 9', 'm=video 0'))).toBe(false)
    expect(answerSdpHasH264Video(`${ANSWER_SDP}a=inactive\r\n`)).toBe(false)
  })

  it('stops replaying buffered inbound messages if hub.close() runs inside the first replayed message', () => {
    const listeners = new Map<string, Set<(event: unknown) => void>>()
    const channel = {
      label: 'oai-events',
      readyState: 'open' as RTCDataChannelState,
      send: vi.fn(),
      close: vi.fn(),
      addEventListener: vi.fn((name: string, fn: (event: unknown) => void) => {
        registerListener(listeners, name, fn)
      }),
      removeEventListener: vi.fn(),
      emit(name: string, event: unknown = {}): void {
        for (const fn of listeners.get(name) ?? []) fn(event)
      },
    }
    const hub = new WebRtcDataChannelHub()
    hub.attachChannel(channel as never, 'local')
    channel.emit('message', { data: '{"event_id":"e1","type":"first"}' })
    channel.emit('message', { data: '{"event_id":"e2","type":"second"}' })

    const received: string[] = []
    hub.bindHandlers({
      onFirstOpen: vi.fn(),
      onMessage: (raw) => {
        received.push(raw)
        hub.close()
      },
      onAllClosed: vi.fn(),
    })
    expect(received).toEqual(['{"event_id":"e1","type":"first"}'])

    // Throwing inside one buffered inbound message must NOT drop or strand subsequent buffered messages.
    const hub2 = new WebRtcDataChannelHub()
    const channel2 = {
      ...channel,
      addEventListener: vi.fn((name: string, fn: (event: unknown) => void) => {
        registerListener(listeners, `c2:${name}`, fn)
      }),
      emit(name: string, event: unknown = {}): void {
        for (const fn of listeners.get(`c2:${name}`) ?? []) fn(event)
      },
    }
    hub2.attachChannel(channel2 as never, 'local')
    channel2.emit('message', { data: '{"event_id":"m1","type":"first"}' })
    channel2.emit('message', { data: '{"event_id":"m2","type":"second"}' })
    const seen2: string[] = []
    hub2.bindHandlers({
      onFirstOpen: vi.fn(),
      onMessage: (raw) => {
        seen2.push(raw)
        if (raw.includes('first')) throw new Error('boom')
      },
      onAllClosed: vi.fn(),
    })
    expect(seen2).toEqual(['{"event_id":"m1","type":"first"}', '{"event_id":"m2","type":"second"}'])
    hub2.close()
  })

  it('retries video replaceTrack after rejection instead of leaving attachedVideo stuck', async () => {
    const micTrack = makeTrack('audio', 'Mic')
    const videoTrack = makeTrack('video', 'Screen')
    const replaceTrack = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('transient replaceTrack failure'))
      .mockResolvedValue(undefined)
    const dcListeners = new Map<string, Set<(event: unknown) => void>>()
    const fakeDataChannel = {
      label: 'oai-events',
      readyState: 'open',
      send: vi.fn(),
      close: vi.fn(),
      addEventListener: vi.fn((name: string, fn: (event: unknown) => void) => {
        registerListener(dcListeners, name, fn)
      }),
      removeEventListener: vi.fn(),
    }
    class RetryPeerConnection {
      iceGatheringState: RTCIceGatheringState = 'complete'
      connectionState: RTCPeerConnectionState = 'connected'
      localDescription: RTCSessionDescriptionInit | null = null
      addEventListener = vi.fn()
      removeEventListener = vi.fn()
      addTransceiver = vi.fn((track: string | { kind: string }) => {
        const kind = typeof track === 'string' ? track : track.kind
        return {
          setCodecPreferences: kind === 'video' ? vi.fn() : undefined,
          sender: {
            getParameters: () => ({ encodings: [{}] }),
            setParameters: vi.fn(async () => undefined),
            replaceTrack: kind === 'video' ? replaceTrack : vi.fn(async () => undefined),
          },
        }
      })
      createDataChannel = vi.fn(() => fakeDataChannel)
      createOffer = vi.fn(async () => ({ type: 'offer' as const, sdp: OFFER_SDP }))
      setLocalDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => { this.localDescription = desc })
      setRemoteDescription = vi.fn(async () => undefined)
      getStats = vi.fn(async () => new Map())
      close = vi.fn()
    }
    class OpenWebSocket extends StubEventTarget {
      static readonly OPEN = 1
      readyState = 1
      binaryType = 'arraybuffer'
      readonly sent: string[] = []
      constructor(url: string) {
        super()
        this.sent.push(`connect:${url}`)
        queueMicrotask(() => {
          for (const fn of this.listeners.get('open') ?? []) fn({})
        })
      }
      send = vi.fn()
      close(): void { this.readyState = 3 }
    }
    class StubAudioContext {
      state: AudioContextState = 'running'
      currentTime = 0
      destination = {}
      addEventListener = vi.fn()
      removeEventListener = vi.fn()
      resume = vi.fn(async () => undefined)
      close = vi.fn(async () => undefined)
    }

    vi.stubGlobal('RTCPeerConnection', RetryPeerConnection)
    vi.stubGlobal('RTCRtpSender', {
      getCapabilities: () => ({
        codecs: [{ mimeType: 'video/H264', clockRate: 90_000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e01f' }],
      }),
    })
    vi.stubGlobal('WebSocket', OpenWebSocket)
    vi.stubGlobal('AudioContext', StubAudioContext)
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [micTrack], getAudioTracks: () => [micTrack] })),
        getDisplayMedia: vi.fn(async () => ({ getTracks: () => [videoTrack], getVideoTracks: () => [videoTrack] })),
      },
    })

    const offer = await prepareAliyunWebRtcOffer(new AbortController().signal)
    const peer = await offer.complete({
      context: new StubAudioContext() as never,
      audioPath: 'plugins/avenlo-voice/audio',
      callToken: 'tok-retry',
      answerSdp: ANSWER_SDP,
      skydive: true,
      startMuted: false,
    })
    try {
      // First session.updated triggers replaceTrack(videoTrack) which rejects.
      for (const fn of dcListeners.get('message') ?? []) {
        fn({ data: JSON.stringify({ type: 'session.updated' }) })
      }
      await vi.waitFor(() => { expect(replaceTrack).toHaveBeenCalledTimes(1) })
      await Promise.resolve()
      // Subsequent session.updated retries replaceTrack(videoTrack) cleanly.
      for (const fn of dcListeners.get('message') ?? []) {
        fn({ data: JSON.stringify({ type: 'session.updated' }) })
      }
      await vi.waitFor(() => { expect(replaceTrack).toHaveBeenCalledTimes(2) })
      expect(replaceTrack).toHaveBeenLastCalledWith(videoTrack)
    } finally {
      peer.close()
    }
  })

  it('P0-MM-1: defers replaceTrack while active turn is busy, unblocks on speech_stopped/response.done, and relays webrtc-viewport after keyframe barrier', async () => {
    vi.useFakeTimers()
    const micTrack = makeTrack('audio', 'Mic')
    const videoTrack = makeTrack('video', 'Display 2')
    const boundVp = {
      displayId: '2002',
      physicalBounds: { x: 1920, y: 0, width: 2560, height: 1440 },
      logicalBounds: { x: 1920, y: 0, width: 2560, height: 1440 },
      dpiScale: 1,
      captureEpoch: 3,
    }
    let senderTrack: ReturnType<typeof makeTrack> | null = null
    const replaceTrack = vi.fn(async (next: ReturnType<typeof makeTrack> | null) => { senderTrack = next })
    let framesSent = 0
    const dcListeners = new Map<string, Set<(event: { data: string }) => void>>()
    const fakeDataChannel = {
      label: 'oai-events',
      readyState: 'open',
      send: vi.fn(),
      close: vi.fn(),
      addEventListener: vi.fn((type: string, fn: (event: { data: string }) => void) => {
        const set = dcListeners.get(type) ?? new Set()
        set.add(fn)
        dcListeners.set(type, set)
      }),
      removeEventListener: vi.fn(),
    }
    class DeferPeerConnection extends StubEventTarget {
      iceGatheringState = 'complete'
      connectionState = 'connected'
      localDescription: RTCSessionDescriptionInit | null = null
      addTransceiver = vi.fn((kind: string) => ({
        setCodecPreferences: vi.fn(),
        sender: {
          get track() { return kind === 'video' ? senderTrack : micTrack },
          getParameters: () => ({ encodings: [{}] }),
          setParameters: vi.fn(async () => undefined),
          replaceTrack: kind === 'video' ? replaceTrack : vi.fn(async () => undefined),
        },
      }))
      createDataChannel = vi.fn(() => fakeDataChannel)
      createOffer = vi.fn(async () => ({ type: 'offer' as const, sdp: OFFER_SDP }))
      setLocalDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => { this.localDescription = desc })
      setRemoteDescription = vi.fn(async () => undefined)
      getStats = vi.fn(async () => new Map([
        ['c1', { id: 'c1', type: 'codec', mimeType: 'video/H264' }],
        ['v1', { id: 'v1', type: 'outbound-rtp', kind: 'video', codecId: 'c1', bytesSent: framesSent * 4000, framesSent, frameWidth: 1280, frameHeight: 720, timestamp: Date.now() }],
      ]))
      close = vi.fn()
    }
    const wsSent: string[] = []
    class CaptureWebSocket extends StubEventTarget {
      static readonly OPEN = 1
      readyState = 1
      binaryType = 'arraybuffer'
      readonly connectedUrl: string
      constructor(url: string) {
        super()
        this.connectedUrl = url
        queueMicrotask(() => {
          for (const fn of this.listeners.get('open') ?? []) fn({})
        })
      }
      send = vi.fn((data: string) => { wsSent.push(data) })
      close(): void { this.readyState = 3 }
    }
    class StubAudioContext {
      state: AudioContextState = 'running'
      currentTime = 0
      destination = {}
      addEventListener = vi.fn()
      removeEventListener = vi.fn()
      resume = vi.fn(async () => undefined)
      close = vi.fn(async () => undefined)
    }

    vi.stubGlobal('dshDesktop', { displayMediaViewport: vi.fn(async () => boundVp) })
    vi.stubGlobal('RTCPeerConnection', DeferPeerConnection)
    vi.stubGlobal('RTCRtpSender', {
      getCapabilities: () => ({
        codecs: [{ mimeType: 'video/H264', clockRate: 90_000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e01f' }],
      }),
    })
    vi.stubGlobal('WebSocket', CaptureWebSocket)
    vi.stubGlobal('AudioContext', StubAudioContext)
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [micTrack], getAudioTracks: () => [micTrack] })),
        getDisplayMedia: vi.fn(async () => ({ getTracks: () => [videoTrack], getVideoTracks: () => [videoTrack] })),
      },
    })

    const offer = await prepareAliyunWebRtcOffer(new AbortController().signal)
    const peer = await offer.complete({
      context: new StubAudioContext() as never,
      audioPath: 'plugins/avenlo-voice/audio',
      callToken: 'tok-defer',
      answerSdp: ANSWER_SDP,
      skydive: true,
      startMuted: false,
    })
    const emitDc = (payload: Record<string, unknown>) => {
      for (const fn of dcListeners.get('message') ?? []) fn({ data: JSON.stringify(payload) })
    }
    try {
      // Initial webrtc-viewport sent on open
      expect(wsSent.some(m => m.includes('"type":"webrtc-viewport"') && m.includes('"displayId":"2002"'))).toBe(true)

      // 1. session.updated mounts video track
      emitDc({ type: 'session.updated' })
      await Promise.resolve()
      expect(replaceTrack).toHaveBeenCalledTimes(1)
      expect(replaceTrack).toHaveBeenLastCalledWith(videoTrack)

      // 2. Mid-flight response.created defers replaceTrack on setMuted(true) until response.done!
      emitDc({ type: 'response.created' })
      peer.setMuted(true)
      expect(replaceTrack).toHaveBeenCalledTimes(1)
      emitDc({ type: 'response.done' })
      await Promise.resolve()
      expect(replaceTrack).toHaveBeenCalledTimes(2)
      expect(replaceTrack).toHaveBeenLastCalledWith(null)

      // 3. Brief VAD noise (speech_started -> speech_stopped without response) unblocks deferred replaceTrack!
      emitDc({ type: 'input_audio_buffer.speech_started' })
      peer.setMuted(false)
      expect(replaceTrack).toHaveBeenCalledTimes(2)
      emitDc({ type: 'input_audio_buffer.speech_stopped' })
      await Promise.resolve()
      expect(replaceTrack).toHaveBeenCalledTimes(3)
      expect(replaceTrack).toHaveBeenLastCalledWith(videoTrack)

      // 4. Keyframe barrier: advancing framesSent emits refreshed webrtc-viewport
      wsSent.length = 0
      framesSent = 5
      await vi.advanceTimersByTimeAsync(1_600)
      expect(wsSent.some(m => m.includes('"type":"webrtc-viewport"') && m.includes('"captureEpoch":3'))).toBe(true)
    } finally {
      peer.close()
      vi.useRealTimers()
    }
  })
})
