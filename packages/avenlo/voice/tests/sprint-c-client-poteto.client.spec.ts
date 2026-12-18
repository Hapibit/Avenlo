// @vitest-environment jsdom
/**
 * Sprint C (Poteto Rule 2: RED-before-GREEN) client voice regression suite verifying:
 * - P1-V2: WebRTC -> WebSocket fallback cleans up dead token without pinning stopAction so WS hangup stops the live WS call
 * - P1-V5: WebRTC clearPlayback does NOT unconditionally unmute audioElement after 650ms while call is muted or no new response arrived
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { prepareAliyunWebRtcOffer } from '../src/client/aliyun-webrtc.js'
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
  '',
].join('\r\n')

const ANSWER_SDP = [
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
    stop: vi.fn(function (this: { readyState: MediaStreamTrackState }) { this.readyState = 'ended' }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }
}

describe('Sprint C Client Voice Poteto Regressions (P1-V2, P1-V5)', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('P1-V2: stops the live fallback WebSocket token even when earlier failed WebRTC token cleanup failed', async () => {
    const micTrack = makeTrack('audio', 'Mic')
    const videoTrack = makeTrack('video', 'Screen')

    class FailingRemoteDescPC extends StubEventTarget {
      iceGatheringState = 'complete'
      connectionState = 'new'
      iceConnectionState = 'new'
      localDescription = { type: 'offer', sdp: OFFER_SDP }
      addTrack = vi.fn(() => ({ setParameters: vi.fn(async () => {}), getParameters: () => ({ encodings: [{}] }) }))
      addTransceiver = vi.fn(() => ({
        sender: { setParameters: vi.fn(async () => {}), getParameters: () => ({ encodings: [{}] }) },
        setCodecPreferences: vi.fn(),
      }))
      createDataChannel = vi.fn(() => new StubEventTarget())
      createOffer = vi.fn(async () => ({ type: 'offer', sdp: OFFER_SDP }))
      setLocalDescription = vi.fn(async () => {})
      setRemoteDescription = vi.fn(async () => { throw new Error('SDP answer rejected') })
      close = vi.fn()
    }

    class FakeWs extends StubEventTarget {
      static readonly OPEN = 1
      readyState = 1
      binaryType = 'arraybuffer'
      constructor(_url: string) {
        super()
        queueMicrotask(() => { for (const fn of this.listeners.get('open') ?? []) fn({}) })
      }
      send(): void {}
      close(): void { this.readyState = 3 }
    }

    let sseListeners: Map<string, Set<(event: MessageEvent) => void>> | undefined
    class FakeEventSource extends StubEventTarget<MessageEvent> {
      static readonly CLOSED = 2
      readyState = 1
      constructor(_url: string) { super(); sseListeners = this.listeners }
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
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
      createScriptProcessor = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null }))
      createGain = vi.fn(() => ({
        gain: { value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }))
      createAnalyser = vi.fn(() => ({ fftSize: 256, getFloatTimeDomainData: vi.fn(), connect: vi.fn(), disconnect: vi.fn() }))
    }

    const stoppedTokens: string[] = []
    let callCount = 0
    vi.stubGlobal('RTCPeerConnection', FailingRemoteDescPC)
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [{ mimeType: 'video/H264', clockRate: 90_000 }] }) })
    vi.stubGlobal('WebSocket', FakeWs)
    vi.stubGlobal('EventSource', FakeEventSource)
    vi.stubGlobal('AudioContext', FakeAudioContext)
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [micTrack], getAudioTracks: () => [micTrack] })),
        getDisplayMedia: vi.fn(async () => ({ getTracks: () => [videoTrack], getVideoTracks: () => [videoTrack] })),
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
        callCount += 1
        if (callCount === 1) {
          return new Response(JSON.stringify({
            skydive: true, shareScreen: true, transport: 'aliyun-webrtc',
            callToken: 'tok-dead-webrtc', callId: 'call-dead', answer: ANSWER_SDP,
            audioPath: 'plugins/avenlo-voice/audio', voice: 'Cherry',
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          skydive: true, shareScreen: true, transport: 'aliyun-websocket',
          callToken: 'tok-live-ws', callId: 'call-live-ws',
          audioPath: 'plugins/avenlo-voice/audio', voice: 'Cherry',
        }), { status: 200 })
      }
      if (input.includes('/stop')) {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { callToken?: string }
        const tok = body.callToken ?? ''
        stoppedTokens.push(tok)
        if (tok === 'tok-dead-webrtc') {
          // Simulate transient failure while cleaning up failed WebRTC call
          return new Response('err', { status: 500 })
        }
        return new Response(JSON.stringify({ stopped: true, confirmation: 'provider-close-v1' }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }))

    const session = new LiveClientSession('sess-v2-fallback')
    const dialPromise = session.start({ skydive: true, shareScreen: true })

    await vi.waitFor(() => {
      expect(callCount).toBe(2)
      expect(sseListeners).toBeDefined()
    })
    for (const fn of sseListeners?.get('ready') ?? []) {
      fn(new MessageEvent('ready', { data: JSON.stringify({ type: 'ready' }) }))
    }
    await dialPromise

    // Now hang up the live fallback WebSocket call -> MUST send /stop for 'tok-live-ws', NOT only 'tok-dead-webrtc'!
    await session.stop()
    expect(stoppedTokens).toContain('tok-live-ws')
  })

  it('P1-V5: keeps remote WebRTC audioElement muted across 650ms after clearPlayback while muted or until new response arrives', async () => {
    vi.useFakeTimers()
    const micTrack = makeTrack('audio', 'Mic')
    const videoTrack = makeTrack('video', 'Screen')
    const createdAudioEls: HTMLAudioElement[] = []
    const stubAudio = new window.Audio()
    stubAudio.play = vi.fn(async () => undefined)
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag === 'audio') {
        createdAudioEls.push(stubAudio)
        return stubAudio
      }
      return new window.HTMLDivElement()
    }) as never)

    let dcRef: StubEventTarget & { readyState: string; send: ReturnType<typeof vi.fn> } | undefined
    class FakePC extends StubEventTarget {
      iceGatheringState = 'complete'
      connectionState = 'connected'
      iceConnectionState = 'connected'
      localDescription = { type: 'offer', sdp: OFFER_SDP }
      ontrack: ((ev: { streams: MediaStream[]; track: { kind: string } }) => void) | null = null
      addTrack = vi.fn(() => ({ setParameters: vi.fn(async () => {}), getParameters: () => ({ encodings: [{}] }) }))
      addTransceiver = vi.fn(() => ({
        sender: { setParameters: vi.fn(async () => {}), getParameters: () => ({ encodings: [{}] }) },
        setCodecPreferences: vi.fn(),
      }))
      createDataChannel = vi.fn(() => {
        dcRef = Object.assign(new StubEventTarget(), { readyState: 'open', send: vi.fn() })
        return dcRef
      })
      createOffer = vi.fn(async () => ({ type: 'offer', sdp: OFFER_SDP }))
      setLocalDescription = vi.fn(async () => {})
      setRemoteDescription = vi.fn(async () => {
        for (const fn of this.listeners.get('track') ?? []) {
          fn({ streams: [{} as MediaStream], track: { kind: 'audio' } })
        }
      })
      close = vi.fn()
    }

    class FakeWs extends StubEventTarget {
      static readonly OPEN = 1
      readyState = 1
      constructor(_url: string) {
        super()
        queueMicrotask(() => { for (const fn of this.listeners.get('open') ?? []) fn({}) })
      }
      send(): void {}
      close(): void { this.readyState = 3 }
    }

    vi.stubGlobal('RTCPeerConnection', FakePC)
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [{ mimeType: 'video/H264', clockRate: 90_000 }] }) })
    vi.stubGlobal('WebSocket', FakeWs)
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [micTrack], getAudioTracks: () => [micTrack] })),
        getDisplayMedia: vi.fn(async () => ({ getTracks: () => [videoTrack], getVideoTracks: () => [videoTrack] })),
      },
    })

    const abort = new AbortController()
    const prepared = await prepareAliyunWebRtcOffer(abort.signal)
    const peer = await prepared.complete({
      context: { state: 'running', destination: {} } as unknown as AudioContext,
      callToken: 'tok-v5',
      callId: 'call-v5',
      answerSdp: ANSWER_SDP,
      audioPath: 'plugins/avenlo-voice/audio',
      startMuted: false,
      skydive: true,
      signal: abort.signal,
    })

    const audioEl = createdAudioEls[0]
    expect(audioEl).toBeDefined()

    // User mutes call AND clears playback -> audio MUST stay muted past 650ms!
    peer.setMuted(true)
    peer.clearPlayback()
    expect(audioEl!.muted).toBe(true)

    await vi.advanceTimersByTimeAsync(1_500)
    // Stale 650ms timer MUST NOT unmute remote audio while user is muted / no new response started!
    expect(audioEl!.muted).toBe(true)

    // Now user unmutes and a fresh response arrives over oai-events DataChannel -> unmutes cleanly!
    peer.setMuted(false)
    for (const fn of dcRef?.listeners.get('message') ?? []) {
      fn({ data: JSON.stringify({ type: 'response.created', response: { id: 'resp-new-1' } }) })
    }
    expect(audioEl!.muted).toBe(false)

    peer.close()
  })

  it('BlindReview P1-3: WebRTC remote <audio> mounts muted when ontrack fires after startMuted:true or early clearPlayback()', async () => {
    const micTrack = makeTrack('audio', 'Mic')
    const videoTrack = makeTrack('video', 'Screen')
    const createdAudioEls: HTMLAudioElement[] = []
    const stubAudio = new window.Audio()
    stubAudio.play = vi.fn(async () => undefined)
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag === 'audio') {
        createdAudioEls.push(stubAudio)
        return stubAudio
      }
      return new window.HTMLDivElement()
    }) as never)

    let triggerOntrack: ((ev: { track: { kind: string }; streams: MediaStream[] }) => void) | undefined
    class LateTrackPC extends StubEventTarget {
      iceGatheringState = 'complete'
      connectionState = 'connected'
      iceConnectionState = 'connected'
      localDescription = { type: 'offer', sdp: OFFER_SDP }
      ontrack: ((ev: { track: { kind: string }; streams: MediaStream[] }) => void) | null = null
      addTrack = vi.fn(() => ({ setParameters: vi.fn(async () => {}), getParameters: () => ({ encodings: [{}] }) }))
      addTransceiver = vi.fn(() => ({
        sender: { setParameters: vi.fn(async () => {}), getParameters: () => ({ encodings: [{}] }) },
        setCodecPreferences: vi.fn(),
      }))
      createDataChannel = vi.fn(() => Object.assign(new StubEventTarget(), { readyState: 'open', send: vi.fn() }))
      createOffer = vi.fn(async () => ({ type: 'offer', sdp: OFFER_SDP }))
      setLocalDescription = vi.fn(async () => {})
      setRemoteDescription = vi.fn(async () => {
        triggerOntrack = (ev) => {
          for (const fn of this.listeners.get('track') ?? []) fn(ev)
          this.ontrack?.(ev)
        }
      })
      close = vi.fn()
    }
    class FakeWs extends StubEventTarget {
      static readonly OPEN = 1
      readyState = 1
      constructor(_url: string) {
        super()
        queueMicrotask(() => { for (const fn of this.listeners.get('open') ?? []) fn({}) })
      }
      send(): void {}
      close(): void { this.readyState = 3 }
    }

    vi.stubGlobal('RTCPeerConnection', LateTrackPC)
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [{ mimeType: 'video/H264', clockRate: 90_000 }] }) })
    vi.stubGlobal('WebSocket', FakeWs)
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [micTrack], getAudioTracks: () => [micTrack] })),
        getDisplayMedia: vi.fn(async () => ({ getTracks: () => [videoTrack], getVideoTracks: () => [videoTrack] })),
      },
    })

    const abort = new AbortController()
    const prepared = await prepareAliyunWebRtcOffer(abort.signal)
    const peer = await prepared.complete({
      context: { state: 'running', destination: {} } as unknown as AudioContext,
      callToken: 'tok-late-track',
      callId: 'call-late-track',
      answerSdp: ANSWER_SDP,
      audioPath: 'plugins/avenlo-voice/audio',
      startMuted: true,
      skydive: true,
      signal: abort.signal,
    })

    // Early clearPlayback before ontrack fires, then delayed remote audio track arrives -> MUST mount muted!
    peer.clearPlayback()
    expect(triggerOntrack).toBeDefined()
    triggerOntrack!({ track: { kind: 'audio' }, streams: [{} as MediaStream] })

    const audioEl = createdAudioEls[0]
    expect(audioEl).toBeDefined()
    expect(audioEl!.muted).toBe(true)
    peer.close()
  })
})
