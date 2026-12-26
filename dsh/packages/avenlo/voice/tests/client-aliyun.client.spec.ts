import { afterEach, expect, test, vi } from 'vitest'
import { createAliyunPeer, liveAudioSocketUrl } from '../src/client/aliyun.js'
import { Pcm16CaptureResampler } from '../src/client/audio-utils.js'
import { MicrophoneAccessError } from '../src/client/microphone-error.js'

const micMock = vi.hoisted(() => ({
  impl: undefined as undefined | ((signal?: AbortSignal) => Promise<unknown>),
}))

vi.mock('../src/client/microphone.js', () => ({
  captureMicrophone: (signal?: AbortSignal) => {
    if (micMock.impl !== undefined) return micMock.impl(signal)
    return Promise.resolve({
      getAudioTracks: () => [{ label: 'fake', readyState: 'live', muted: false }],
      getTracks: () => [{ stop() {} }],
    })
  },
}))
class FakeSocket extends EventTarget {
  static OPEN = 1
  static CLOSED = 3
  static initialReadyState = 1
  static instance: FakeSocket
  static instances: FakeSocket[] = []
  readyState = FakeSocket.initialReadyState
  bufferedAmount = 0
  binaryType = ''
  closed = false
  constructor() {
    super()
    FakeSocket.instance = this
    FakeSocket.instances.push(this)
  }
  send = vi.fn<(frame: ArrayBuffer | string) => void>()
  close() {
    this.closed = true
    this.readyState = FakeSocket.CLOSED
  }
  receive(data: string | ArrayBuffer) { this.dispatchEvent(new MessageEvent('message', { data })) }
}
class FakeAudioContext extends EventTarget {
  static inputRate = 48000
  static instance: FakeAudioContext
  state = 'running'
  currentTime = 0
  sampleRate = FakeAudioContext.inputRate
  destination = {}
  starts = 0
  readonly endedListeners: (() => void)[] = []
  constructor() { super(); FakeAudioContext.instance = this }
  resume() { return Promise.resolve() }
  close() { return Promise.resolve() }
  createMediaStreamSource() { return { connect() {}, disconnect() {} } }
  createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
  processor = {
    connect() {},
    disconnect() {},
    onaudioprocess: null as null | ((event: { inputBuffer: { getChannelData(): Float32Array } }) => void),
  }
  createScriptProcessor() { return this.processor }
  createBuffer(_channels: number, length: number, rate: number) {
    const channel = new Float32Array(length)
    return { duration: length / rate, getChannelData: () => channel }
  }
  createBufferSource() {
    return {
      buffer: null as { getChannelData(): Float32Array } | null,
      connect(_target?: unknown) {},
      disconnect() {},
      stop(_when?: number) {},
      addEventListener: (type: string, listener: () => void) => {
        if (type === 'ended') this.endedListeners.push(listener)
      },
      start: () => { this.starts++ },
    }
  }
}
afterEach(() => {
  FakeAudioContext.inputRate = 48000
  FakeSocket.initialReadyState = 1
  FakeSocket.instances.length = 0
  micMock.impl = undefined
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

test('resolves the desktop audio upgrade against the Host stream base', () => {
  vi.stubGlobal('window', { location: { href: 'dsh-app://app/' } })
  vi.stubGlobal('__DSH_TRANSPORT__', { streamBaseUrl: 'http://127.0.0.1:4321' })
  expect(liveAudioSocketUrl('/api/live-voice/audio', 'call + token')).toBe(
    'ws://127.0.0.1:4321/api/live-voice/audio?call=call+%2B+token',
  )
})

test('falls back to HTTPS and rejects a non-WebSocket transport with a typed error', () => {
  vi.stubGlobal('window', { location: { href: 'https://app.example/' } })
  vi.stubGlobal('document', { baseURI: 'https://app.example/' })
  expect(liveAudioSocketUrl(undefined, 'token')).toBe('wss://app.example/plugins/avenlo-voice/audio?call=token')
  expect(() => liveAudioSocketUrl('ftp://invalid.example/audio', 'token')).toThrow(expect.objectContaining({
    name: 'LiveCallError',
    kind: 'signaling',
  }))
})

test('resolves both audio route versions beneath the frozen Web mount', () => {
  vi.stubGlobal('window', { location: { href: 'https://app.example/shell/dsh/conversation/7' } })
  vi.stubGlobal('document', { baseURI: 'https://app.example/shell/dsh/' })
  const expected = 'wss://app.example/shell/dsh/plugins/avenlo-voice/audio?call=token'
  expect(liveAudioSocketUrl(undefined, 'token')).toBe(expected)
  expect(liveAudioSocketUrl('plugins/avenlo-voice/audio', 'token')).toBe(expected)
  expect(liveAudioSocketUrl('/plugins/avenlo-voice/audio', 'token')).toBe(expected)
})

async function setup(onOutputLevel?: (level: number) => void) {
  vi.stubGlobal('window', { location: { href: 'https://example.test/' }, setTimeout, clearTimeout })
  vi.stubGlobal('document', { baseURI: 'https://example.test/' })
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('AudioContext', FakeAudioContext)
  vi.spyOn(performance, 'now').mockReturnValue(1000)
  const peer = await createAliyunPeer({ context: new AudioContext(), callToken: 'test', ...(onOutputLevel ? { onOutputLevel } : {}) })
  return { peer, socket: FakeSocket.instance, audio: FakeAudioContext.instance }
}
test('ordered filtered clear accepts the next new audio within 700 ms', async () => {
  const { peer, socket, audio } = await setup()
  socket.receive(JSON.stringify({ type: 'clear-audio', acceptNewAudioImmediately: true }))
  socket.receive(new Int16Array([123]).buffer)
  expect(audio.starts).toBe(1)
  peer.close()
})
test('legacy and local clears continue dropping audio briefly', async () => {
  const { peer, socket, audio } = await setup()
  socket.receive(JSON.stringify({ type: 'clear-audio' }))
  socket.receive(new Int16Array([123]).buffer)
  expect(audio.starts).toBe(0)
  peer.clearPlayback()
  socket.receive(new Int16Array([123]).buffer)
  expect(audio.starts).toBe(0)
  vi.spyOn(performance, 'now').mockReturnValue(1701)
  socket.receive(new Int16Array([123]).buffer)
  expect(audio.starts).toBe(1)
  peer.close()
})
test('reports non-zero outputLevel on PCM16 playback and resets to zero when playback drains or clears', async () => {
  const levels: number[] = []
  const { peer, socket, audio } = await setup(level => levels.push(level))
  const frame = new Int16Array(240).fill(9000)
  socket.receive(frame.buffer)
  expect(levels.some(level => level > 0.05)).toBe(true)
  audio.endedListeners.splice(0).forEach((fn) => { fn() })
  expect(levels.at(-1)).toBe(0)
  socket.receive(frame.buffer)
  expect(levels.at(-1)).toBeGreaterThan(0.05)
  peer.clearPlayback()
  expect(levels.at(-1)).toBe(0)
  peer.close()
})

test('separates scheduling from actual playback start and audible detection with analyser and outputLatency', async () => {
  const logs: string[] = []
  vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(item => String(item)).join(' '))
  })
  const starts: Array<{ turn: number; audioState: string }> = []
  vi.stubGlobal('window', { location: { href: 'https://example.test/' }, setTimeout, clearTimeout })
  vi.stubGlobal('document', { baseURI: 'https://example.test/' })
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('AudioContext', FakeAudioContext)
  vi.spyOn(performance, 'now').mockReturnValue(1000)

  const ctx = Object.assign(new AudioContext(), {
    outputLatency: 0.04,
    createAnalyser() {
      return {
        fftSize: 256,
        smoothingTimeConstant: 0.5,
        connect() {},
        disconnect() {},
        getByteTimeDomainData(array: Uint8Array) {
          array.fill(FakeAudioContext.instance.currentTime >= 0.05 ? 160 : 128)
        },
      }
    },
  })
  FakeAudioContext.instance.state = 'suspended'

  const nowTs = Date.now()
  const peer = await createAliyunPeer({
    context: ctx,
    callToken: 'trace-call-1',
    callId: 'call-12345678',
    onPlaybackStart: info => starts.push({ turn: info.turn, audioState: info.audioState }),
  })
  try {
    FakeSocket.instance.receive(JSON.stringify({
      type: 'playback-trace',
      callId: 'call-123',
      turn: 3,
      mode: 'omni',
      turnStartTs: nowTs - 120,
      firstPcmTs: nowTs - 10,
    }))
    FakeSocket.instance.receive(new Int16Array(2400).fill(9000).buffer)

    // Suspended or before scheduled start: scheduled ONLY, NEVER client_play_start or client_audible.
    expect(starts).toEqual([])
    expect(logs.some(line => line.includes('stage=client_play_scheduled') && line.includes('sinceFirstPcmMs='))).toBe(true)
    expect(logs.some(line => line.includes('stage=client_play_start'))).toBe(false)
    expect(logs.some(line => line.includes('stage=client_audible'))).toBe(false)

    // Resume AudioContext at t=0.06 (>= scheduled 0.05, < scheduled + outputLatency 0.09):
    // client_play_start fires, audible waits for hardware outputLatency + analyser.
    FakeAudioContext.instance.state = 'running'
    FakeAudioContext.instance.currentTime = 0.06
    ctx.dispatchEvent(new Event('statechange'))
    expect(starts).toEqual([{ turn: 3, audioState: 'running' }])
    expect(logs.some(line => line.includes('stage=client_play_start') && line.includes('audioState=running'))).toBe(true)
    expect(logs.some(line => line.includes('stage=client_audible'))).toBe(false)

    // Cross scheduled + outputLatency (0.09) with active analyser waveform -> client_audible fires with analyser basis.
    FakeAudioContext.instance.currentTime = 0.1
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(logs.some(line =>
      line.includes('stage=client_audible')
      && line.includes('basis=analyser')
      && line.includes('outputLatencyMs=40'),
    )).toBe(true)
  } finally {
    peer.close()
  }
})

test('marks unavailable outputLatency and missing analyser honestly when runtime lacks them', async () => {
  const logs: string[] = []
  vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(item => String(item)).join(' '))
  })
  const { peer, socket, audio } = await setup()
  try {
    socket.receive(JSON.stringify({ type: 'playback-trace', callId: 'call-no-ana', turn: 1, mode: 'session' }))
    socket.receive(new Int16Array(2400).fill(9000).buffer)
    expect(logs.some(line => line.includes('stage=client_play_scheduled'))).toBe(true)
    expect(logs.some(line => line.includes('stage=client_play_start'))).toBe(false)

    audio.currentTime = 0.06
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(logs.some(line => line.includes('stage=client_play_start'))).toBe(true)
    expect(logs.some(line =>
      line.includes('stage=client_audible')
      && line.includes('missing=analyser')
      && line.includes('outputLatencyMs=unavailable'),
    )).toBe(true)
  } finally {
    peer.close()
  }
})

test('resamples a 40 ms 8 kHz microphone chunk to one 640-sample frame across callback boundaries', async () => {
  const pureFrames: ArrayBuffer[] = []
  const pureResampler = new Pcm16CaptureResampler(8000, (frame) => { pureFrames.push(frame) }, { denoise: false })
  pureResampler.push(new Float32Array(127).fill(0.5))
  expect(pureFrames).toHaveLength(0)
  pureResampler.push(new Float32Array(193).fill(0.5))
  expect(pureFrames).toHaveLength(1)
  expect(pureFrames[0]?.byteLength).toBe(1280)
  expect(new Int16Array(pureFrames[0] ?? new ArrayBuffer(0)).every(sample => sample === 16384)).toBe(true)

  // Default denoiser attenuates DC / 60 Hz mains hum while passing 440 Hz / 1000 Hz speech-band sine waves.
  const dcFrames: ArrayBuffer[] = []
  const denoisedResampler = new Pcm16CaptureResampler(16000, (frame) => { dcFrames.push(frame) })
  for (let i = 0; i < 6; i += 1) {
    const hum = new Float32Array(640)
    for (let s = 0; s < hum.length; s += 1) {
      hum[s] = 0.5 + 0.15 * Math.sin((2 * Math.PI * 60 * (i * 640 + s)) / 16000)
    }
    denoisedResampler.push(hum)
  }
  const lastDcFrame = new Int16Array(dcFrames.at(-1) ?? new ArrayBuffer(0))
  const dcPeak = lastDcFrame.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0)
  expect(dcPeak).toBeLessThan(1200)

  const toneFrames: ArrayBuffer[] = []
  const toneResampler = new Pcm16CaptureResampler(16000, (frame) => { toneFrames.push(frame) })
  for (let i = 0; i < 12; i += 1) {
    const speechSine = new Float32Array(640)
    for (let s = 0; s < speechSine.length; s += 1) {
      const idx = i * 640 + s
      speechSine[s] = 0.25 * Math.sin((2 * Math.PI * 440 * idx) / 16000)
        + 0.2 * Math.sin((2 * Math.PI * 1000 * idx) / 16000)
    }
    toneResampler.push(speechSine)
  }
  const lastToneFrame = new Int16Array(toneFrames.at(-1) ?? new ArrayBuffer(0))
  const toneRms = Math.sqrt(lastToneFrame.reduce((sum, sample) => sum + sample * sample, 0) / Math.max(1, lastToneFrame.length))
  expect(toneRms).toBeGreaterThan(2500)

  FakeAudioContext.inputRate = 8000
  const { peer, socket, audio } = await setup()
  try {
    const capture = (length: number): void => {
      audio.processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(length).fill(0.5) } })
    }
    capture(127)
    expect(socket.send).not.toHaveBeenCalled()
    capture(193)
    expect(socket.send).toHaveBeenCalledOnce()
    const [pcm] = socket.send.mock.lastCall ?? []
    expect(pcm instanceof ArrayBuffer ? pcm.byteLength : 0).toBe(1280)
    const livePeak = new Int16Array(pcm instanceof ArrayBuffer ? pcm : new ArrayBuffer(0))
      .reduce((max, sample) => Math.max(max, Math.abs(sample)), 0)
    expect(livePeak).toBeLessThan(1200)
  } finally {
    peer.close()
  }
})

test('sends playback-drained when responseId queue finishes naturally and reconnects socket in-place', async () => {
  const { peer, socket, audio } = await setup()
  try {
    socket.receive(JSON.stringify({ type: 'playback-response', responseId: 'resp-drain-1' }))
    socket.receive(new Int16Array(240).fill(6000).buffer)
    socket.receive(JSON.stringify({ type: 'speech-finished', responseId: 'resp-drain-1' }))
    expect(socket.send).not.toHaveBeenCalled()

    audio.endedListeners.splice(0).forEach((fn) => { fn() })
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'playback-drained', responseId: 'resp-drain-1' }))

    // Forced clearPlayback must NOT report playback-drained.
    socket.send.mockClear()
    vi.spyOn(performance, 'now').mockReturnValue(2500)
    socket.receive(JSON.stringify({ type: 'playback-response', responseId: 'resp-cancelled' }))
    socket.receive(new Int16Array(240).fill(6000).buffer)
    peer.clearPlayback()
    expect(socket.send).not.toHaveBeenCalled()

    // In-place reconnectSocket opens a fresh WebSocket while preserving localStream and AudioContext.
    const countBefore = FakeSocket.instances.length
    await peer.reconnectSocket()
    expect(FakeSocket.instances.length).toBe(countBefore + 1)
    const reconnected = FakeSocket.instance
    reconnected.receive(JSON.stringify({ type: 'playback-response', responseId: 'resp-after-rec' }))
    vi.spyOn(performance, 'now').mockReturnValue(4000)
    reconnected.receive(new Int16Array(240).fill(6000).buffer)
    audio.endedListeners.splice(0).forEach((fn) => { fn() })
    expect(reconnected.send).toHaveBeenCalledWith(JSON.stringify({ type: 'playback-drained', responseId: 'resp-after-rec' }))
  } finally {
    peer.close()
  }
})

test('blocks stale async ended callbacks after clearPlayback and fades playbackGain before stopping', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('window', { location: { href: 'https://example.test/' }, setTimeout, clearTimeout })
  vi.stubGlobal('document', { baseURI: 'https://example.test/' })
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.spyOn(performance, 'now').mockReturnValue(1000)

  const gainNodes: Array<{
    gain: {
      value: number
      setValueAtTime: ReturnType<typeof vi.fn>
      linearRampToValueAtTime: ReturnType<typeof vi.fn>
      cancelScheduledValues: ReturnType<typeof vi.fn>
    }
    disconnect: ReturnType<typeof vi.fn>
  }> = []
  const stoppedWith: Array<number | undefined> = []
  const connectedTo: unknown[] = []
  const idleCalls: Array<string | undefined> = []
  const levels: number[] = []
  const endedCallbacks: Array<() => void> = []

  class RampingAudioContext extends FakeAudioContext {
    override createGain() {
      const node = {
        gain: {
          value: 1,
          setValueAtTime: vi.fn(),
          linearRampToValueAtTime: vi.fn(),
          cancelScheduledValues: vi.fn(),
        },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }
      gainNodes.push(node)
      return node
    }
    override createBufferSource() {
      return {
        buffer: null,
        connect: (target: unknown) => { connectedTo.push(target) },
        disconnect: vi.fn(),
        stop: (when?: number) => { stoppedWith.push(when) },
        addEventListener: (type: string, listener: () => void) => {
          if (type === 'ended') endedCallbacks.push(listener)
        },
        start: () => { this.starts++ },
      }
    }
  }

  vi.stubGlobal('AudioContext', RampingAudioContext)
  const audioCtx = new AudioContext()
  const ctx = RampingAudioContext.instance
  ctx.currentTime = 1.0
  const peer = await createAliyunPeer({
    context: audioCtx,
    callToken: 'fade-test',
    onOutputLevel: level => levels.push(level),
    onPlaybackIdle: id => idleCalls.push(id),
  })
  try {
    const socket = FakeSocket.instance
    // First GainNode is playbackGain; second is sinkNode.
    const firstPlaybackGain = gainNodes[0]!
    expect(firstPlaybackGain.gain.setValueAtTime).toHaveBeenCalledWith(1, 1.0)

    socket.receive(JSON.stringify({ type: 'playback-response', responseId: 'resp-fade-1' }))
    socket.receive(new Int16Array(2400).fill(9000).buffer)
    expect(connectedTo[0]).toBe(firstPlaybackGain)
    expect(idleCalls).toEqual([])

    socket.receive(JSON.stringify({ type: 'clear-audio', acceptNewAudioImmediately: true }))
    // Synchronously resets outputLevel to 0 and creates a fresh playbackGain while fading out the old gain over 12ms.
    expect(levels.at(-1)).toBe(0)
    expect(idleCalls).toHaveLength(1)
    expect(firstPlaybackGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 1.012)
    expect(stoppedWith[0]).toBeCloseTo(1.012, 6)
    expect(socket.send).not.toHaveBeenCalled()

    // New audio immediately attaches to the fresh playbackGain at 0ms while old node's late async ended is ignored.
    const freshPlaybackGain = gainNodes.at(-1)!
    expect(freshPlaybackGain).not.toBe(firstPlaybackGain)
    socket.receive(JSON.stringify({ type: 'playback-response', responseId: 'resp-fade-2' }))
    socket.receive(new Int16Array(2400).fill(8000).buffer)
    expect(connectedTo[1]).toBe(freshPlaybackGain)

    // Firing the stale node's async 'ended' callback must NOT trigger playback-drained or idle!
    endedCallbacks[0]?.()
    expect(idleCalls).toHaveLength(1)
    expect(socket.send).not.toHaveBeenCalled()
    expect(levels.at(-1)).toBeGreaterThan(0.05)

    await vi.advanceTimersByTimeAsync(30)
    expect(firstPlaybackGain.disconnect).toHaveBeenCalledOnce()
  } finally {
    peer.close()
  }
})

test('caps suspended playback backlog, uses 45ms idle lead, smooths underrun with 2ms ramp, and unblocks fresh responseId', async () => {
  vi.stubGlobal('window', { location: { href: 'https://example.test/' }, setTimeout, clearTimeout })
  vi.stubGlobal('document', { baseURI: 'https://example.test/' })
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.spyOn(performance, 'now').mockReturnValue(1000)

  const scheduledStarts: number[] = []
  const startedFirstSamples: number[] = []
  const buffers: Float32Array[] = []
  class SchedulingAudioContext extends FakeAudioContext {
    override createBuffer(channels: number, length: number, rate: number) {
      expect(channels).toBe(1)
      const channel = new Float32Array(length)
      buffers.push(channel)
      return { duration: length / rate, getChannelData: () => channel }
    }
    override createBufferSource() {
      const source = {
        buffer: null as { getChannelData(): Float32Array } | null,
        connect() {},
        disconnect() {},
        stop() {},
        addEventListener() {},
        start: (when?: number) => {
          this.starts++
          scheduledStarts.push(when ?? 0)
          startedFirstSamples.push(source.buffer?.getChannelData()[0] ?? 0)
        },
      }
      return source
    }
  }

  vi.stubGlobal('AudioContext', SchedulingAudioContext)
  const audioCtx = new AudioContext()
  const ctx = SchedulingAudioContext.instance as SchedulingAudioContext
  ctx.state = 'suspended'
  const peer = await createAliyunPeer({ context: audioCtx, callToken: 'sched-test' })
  try {
    const socket = FakeSocket.instance
    // While suspended, <= 2.0s schedules (2 starts); exceeding 2.0s evicts stale head (1000)
    // and realigns recent tail (2000, 3000) on resume.
    socket.receive(new Int16Array(24_000).fill(1000).buffer)
    socket.receive(new Int16Array(24_000).fill(2000).buffer)
    expect(ctx.starts).toBe(2)
    socket.receive(new Int16Array(24_000).fill(3000).buffer)
    expect(ctx.starts).toBe(2)
    ctx.state = 'running'
    ctx.dispatchEvent(new Event('statechange'))
    expect(ctx.starts).toBe(4)
    expect(scheduledStarts[2]).toBeCloseTo(0.045, 6)
    expect(scheduledStarts[3]).toBeCloseTo(1.045, 6)
    expect(startedFirstSamples[2]).toBeCloseTo(2000 / 0x8000, 3)
    expect(startedFirstSamples[3]).toBeCloseTo(3000 / 0x8000, 3)

    // Clear with 700ms drop window, then receive a brand new responseId -> unblocks dropInboundUntil immediately!
    socket.receive(JSON.stringify({ type: 'playback-response', responseId: 'resp-old' }))
    peer.clearPlayback()
    socket.receive(new Int16Array(2400).fill(5000).buffer)
    expect(ctx.starts).toBe(4)
    socket.receive(JSON.stringify({ type: 'playback-response', responseId: 'resp-old' }))
    socket.receive(new Int16Array(2400).fill(5000).buffer)
    expect(ctx.starts).toBe(4)
    socket.receive(JSON.stringify({ type: 'playback-trace', turn: 2, responseId: 'resp-new' }))
    socket.receive(new Int16Array(2400).fill(5000).buffer)
    expect(ctx.starts).toBe(5)

    // Advance clock 6ms past the previous end (underrun < 12ms) -> schedules at now + 0.004 with 2ms fade ramp.
    const prevEnd = scheduledStarts[4]! + 0.1
    ctx.currentTime = prevEnd + 0.006
    socket.receive(new Int16Array(2400).fill(16384).buffer)
    expect(ctx.starts).toBe(6)
    expect(scheduledStarts[5]).toBeCloseTo(ctx.currentTime + 0.004, 6)
    const underrunBuf = buffers.at(-1)!
    expect(underrunBuf[0]).toBeLessThan(0.05)
    expect(underrunBuf[Math.floor(underrunBuf.length / 2)]).toBeCloseTo(0.5, 3)
    expect(underrunBuf.at(-1)!).toBeLessThan(0.05)
  } finally {
    peer.close()
  }
})

test('prioritizes MicrophoneAccessError during parallel setup and closes pending WebSocket', async () => {
  vi.stubGlobal('window', { location: { href: 'https://example.test/' }, setTimeout, clearTimeout })
  vi.stubGlobal('document', { baseURI: 'https://example.test/' })
  FakeSocket.initialReadyState = 0
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('AudioContext', FakeAudioContext)

  micMock.impl = () => Promise.reject(new MicrophoneAccessError())
  await expect(createAliyunPeer({ context: new AudioContext(), callToken: 'mic-prio' })).rejects.toBeInstanceOf(
    MicrophoneAccessError,
  )
  expect(FakeSocket.instance.closed).toBe(true)
})

test('throttles onInputLevel while unmuted, forwards audioTrack events, and detaches handlers on close', async () => {
  vi.stubGlobal('window', { location: { href: 'https://example.test/' }, setTimeout, clearTimeout })
  vi.stubGlobal('document', { baseURI: 'https://example.test/' })
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('AudioContext', FakeAudioContext)

  const trackListeners = new Map<string, Set<() => void>>()
  const track = {
    label: 'USB Mic',
    readyState: 'live',
    muted: false,
    stop: vi.fn(),
    addEventListener: vi.fn((type: string, listener: () => void) => {
      const set = trackListeners.get(type) ?? new Set<() => void>()
      set.add(listener)
      trackListeners.set(type, set)
    }),
    removeEventListener: vi.fn((type: string, listener: () => void) => {
      trackListeners.get(type)?.delete(listener)
    }),
  }
  micMock.impl = () => Promise.resolve({
    getAudioTracks: () => [track],
    getTracks: () => [track],
  })

  const inputLevels: number[] = []
  const micMutedStates: boolean[] = []
  const micEndedReasons: string[] = []
  let now = 1000
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  FakeAudioContext.inputRate = 16_000

  const peer = await createAliyunPeer({
    context: new AudioContext(),
    callToken: 'track-and-level',
    onInputLevel: level => inputLevels.push(level),
    onMicrophoneMuted: muted => micMutedStates.push(muted),
    onMicrophoneEnded: reason => micEndedReasons.push(reason),
  })

  const audio = FakeAudioContext.instance
  const captureChunk = (): void => {
    audio.processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(640).fill(0.5) } })
  }
  captureChunk()
  expect(inputLevels).toHaveLength(1)
  now = 1040
  captureChunk()
  expect(inputLevels).toHaveLength(1)
  now = 1080
  captureChunk()
  expect(inputLevels).toHaveLength(2)

  peer.setMuted(true)
  now = 1200
  captureChunk()
  expect(inputLevels).toHaveLength(2)

  trackListeners.get('mute')?.forEach((fn) => { fn() })
  trackListeners.get('unmute')?.forEach((fn) => { fn() })
  trackListeners.get('ended')?.forEach((fn) => { fn() })
  expect(micMutedStates).toEqual([true, false])
  expect(micEndedReasons).toHaveLength(1)

  peer.close()
  expect(audio.processor.onaudioprocess).toBeNull()
  expect(track.removeEventListener).toHaveBeenCalledTimes(3)
})

test('tracks playback-drained per responseId across overlapping responses without premature sampleOutput drain', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('window', { location: { href: 'https://example.test/' }, setTimeout, clearTimeout })
  vi.stubGlobal('document', { baseURI: 'https://example.test/' })
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('AudioContext', FakeAudioContext)
  vi.spyOn(performance, 'now').mockReturnValue(1000)

  const idleCalls: Array<string | undefined> = []
  const audioCtx = new AudioContext()
  const audio = FakeAudioContext.instance
  audio.currentTime = 0.1
  const peer = await createAliyunPeer({
    context: audioCtx,
    callToken: 'per-response-id',
    onPlaybackIdle: id => idleCalls.push(id),
  })
  try {
    const socket = FakeSocket.instance

    // 1. Overlapping resp-1 and resp-2: resp-1 finishes its last node while resp-2 is queued.
    socket.receive(JSON.stringify({ type: 'playback-response', responseId: 'resp-1' }))
    socket.receive(new Int16Array(2400).fill(5000).buffer)
    socket.receive(JSON.stringify({ type: 'speech-finished', responseId: 'resp-1' }))
    socket.receive(JSON.stringify({ type: 'playback-response', responseId: 'resp-2' }))
    socket.receive(new Int16Array(2400).fill(4000).buffer)
    expect(audio.endedListeners).toHaveLength(2)

    // Even if audio clock advances past resp-1 & resp-2 end timestamps, sampleOutput must NOT drain while nodes stay scheduled.
    audio.currentTime = 2.0
    await vi.advanceTimersByTimeAsync(60)
    expect(socket.send).not.toHaveBeenCalled()
    expect(idleCalls).toEqual([])

    // Finish ONLY resp-1's node -> drains ONLY resp-1 (never overwrites with resp-2 or marks resp-2 drained!).
    const endResp1 = audio.endedListeners.shift()
    if (endResp1 === undefined) throw new Error('expected resp-1 ended listener')
    endResp1()
    expect(socket.send).toHaveBeenCalledTimes(1)
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'playback-drained', responseId: 'resp-1' }))
    expect(idleCalls).toEqual([])

    // Finish resp-2 after speech-finished -> drains resp-2 and signals idle.
    socket.receive(JSON.stringify({ type: 'speech-finished', responseId: 'resp-2' }))
    const endResp2 = audio.endedListeners.shift()
    if (endResp2 === undefined) throw new Error('expected resp-2 ended listener')
    endResp2()
    expect(socket.send).toHaveBeenCalledTimes(2)
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'playback-drained', responseId: 'resp-2' }))
    expect(idleCalls).toEqual(['resp-2'])
  } finally {
    peer.close()
  }
})

test('marks evicted suspended head responses drained cleanly and realigns surviving tail timestamps on resume', async () => {
  vi.stubGlobal('window', { location: { href: 'https://example.test/' }, setTimeout, clearTimeout })
  vi.stubGlobal('document', { baseURI: 'https://example.test/' })
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.spyOn(performance, 'now').mockReturnValue(1000)

  const startedAt: number[] = []
  class ResumeAlignContext extends FakeAudioContext {
    override createBufferSource() {
      const ended = this.endedListeners
      return {
        buffer: null,
        connect() {},
        disconnect() {},
        stop() {},
        addEventListener: (type: string, fn: () => void) => {
          if (type === 'ended') ended.push(fn)
        },
        start: (when?: number) => {
          this.starts++
          startedAt.push(when ?? 0)
        },
      }
    }
  }
  vi.stubGlobal('AudioContext', ResumeAlignContext)
  const audioCtx = new AudioContext()
  const ctx = ResumeAlignContext.instance
  ctx.state = 'suspended'
  ctx.currentTime = 10.0

  const peer = await createAliyunPeer({ context: audioCtx, callToken: 'suspend-realign' })
  try {
    const socket = FakeSocket.instance
    // Old 1.5s response finishes synthesis while suspended.
    socket.receive(JSON.stringify({ type: 'playback-response', responseId: 'resp-evicted' }))
    socket.receive(new Int16Array(36_000).fill(1200).buffer)
    socket.receive(JSON.stringify({ type: 'speech-finished', responseId: 'resp-evicted' }))

    // Newer 1.5s response exceeds 2.0s suspended backlog, evicting resp-evicted head and draining it cleanly.
    socket.receive(JSON.stringify({ type: 'playback-response', responseId: 'resp-tail' }))
    socket.receive(new Int16Array(36_000).fill(2400).buffer)
    expect(socket.send).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({ type: 'playback-drained', responseId: 'resp-evicted' }),
    )
    expect(ctx.starts).toBe(1)

    // Resume aligns surviving tail to currentTime + 45ms lead.
    ctx.state = 'running'
    ctx.dispatchEvent(new Event('statechange'))
    expect(ctx.starts).toBe(2)
    expect(startedAt[1]).toBeCloseTo(10.045, 6)

    socket.receive(JSON.stringify({ type: 'speech-finished', responseId: 'resp-tail' }))
    ctx.endedListeners.splice(0).forEach((fn) => { fn() })
    expect(socket.send).toHaveBeenLastCalledWith(
      JSON.stringify({ type: 'playback-drained', responseId: 'resp-tail' }),
    )
  } finally {
    peer.close()
  }
})

test('cleans up listeners and closes a timed-out WebSocket during reconnectSocket to prevent zombie streams', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('window', { location: { href: 'https://example.test/' }, setTimeout, clearTimeout })
  vi.stubGlobal('document', { baseURI: 'https://example.test/' })
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('AudioContext', FakeAudioContext)

  const onClose = vi.fn()
  const onOutputLevel = vi.fn()
  const peer = await createAliyunPeer({
    context: new AudioContext(),
    callToken: 'zombie-guard',
    onClose,
    onOutputLevel,
  })
  try {
    const firstSocket = FakeSocket.instances[0]
    expect(firstSocket).toBeDefined()

    FakeSocket.initialReadyState = 0
    const reconnect = peer.reconnectSocket?.()
    expect(reconnect).toBeDefined()
    const timedOutSocket = FakeSocket.instances[1]
    expect(timedOutSocket).toBeDefined()
    if (timedOutSocket === undefined) throw new Error('expected reconnect socket')

    const rejection = expect(reconnect).rejects.toThrow(/timed out/i)
    await vi.advanceTimersByTimeAsync(15_001)
    await rejection

    expect(timedOutSocket.closed).toBe(true)
    expect(timedOutSocket.readyState).toBe(FakeSocket.CLOSED)

    // Even if the zombie socket later emits open / PCM / close, listeners were detached and state was cleared.
    timedOutSocket.dispatchEvent(new Event('open'))
    timedOutSocket.receive(new Int16Array(240).fill(9000).buffer)
    timedOutSocket.dispatchEvent(new CloseEvent('close', { code: 1006 }))
    expect(onOutputLevel).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()

    FakeSocket.initialReadyState = 1
    await peer.reconnectSocket?.()
    expect(FakeSocket.instances).toHaveLength(3)
  } finally {
    peer.close()
  }
})

test('aborts an in-flight reconnectSocket immediately on peer.close() without waiting for the 15s timeout', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('window', { location: { href: 'https://example.test/' }, setTimeout, clearTimeout })
  vi.stubGlobal('document', { baseURI: 'https://example.test/' })
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('AudioContext', FakeAudioContext)

  const peer = await createAliyunPeer({
    context: new AudioContext(),
    callToken: 'reconnect-abort-on-close',
  })

  // Prevent FakeSocket.close() from synchronously dispatching a close event so cancellation must come from peerAbort.
  FakeSocket.initialReadyState = 0
  const reconnect = peer.reconnectSocket()
  const pendingSocket = FakeSocket.instances[1]
  expect(pendingSocket).toBeDefined()
  if (pendingSocket === undefined) throw new Error('expected reconnect socket')
  pendingSocket.close = () => { pendingSocket.closed = true }

  peer.close()
  await expect(reconnect).rejects.toThrow(/cancelled/i)
  expect(pendingSocket.closed).toBe(true)
})
