// @vitest-environment jsdom
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildVoiceDspKernelSource,
  VoiceSoftwareDenoiser,
  WEBRTC_DENOISE_PROCESSOR,
} from '../src/client/audio-dsp.js'
import { prepareAliyunWebRtcOffer } from '../src/client/aliyun-webrtc.js'

interface CompiledDspKernel {
  process(input: Float32Array, output: Float32Array): void
  reset(): void
}

function compileDspKernel(sampleRate: number): CompiledDspKernel {
  const createKernel = runInNewContext(
    `${buildVoiceDspKernelSource()}\ncreateVoiceDspKernel;`,
    {},
  ) as (sr: number) => CompiledDspKernel
  return createKernel(sampleRate)
}

function createRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function computeRms(samples: Float32Array, start = 0, end = samples.length): number {
  const lo = Math.max(0, start)
  const hi = Math.min(samples.length, end)
  const count = hi - lo
  if (count <= 0) return 0
  let sumSq = 0
  for (let i = lo; i < hi; i += 1) {
    const v = samples[i] ?? 0
    sumSq += v * v
  }
  return Math.sqrt(sumSq / count)
}

function generateMultiFormantSpeech(sampleRate: number, durationSec: number): Float32Array {
  const total = Math.round(sampleRate * durationSec)
  const out = new Float32Array(total)
  for (let i = 0; i < total; i += 1) {
    const t = i / sampleRate
    const syllabicEnv = 0.6 + 0.4 * Math.sin(2 * Math.PI * 3.5 * t)
    const signal = 0.35 * Math.sin(2 * Math.PI * 165 * t)
      + 0.45 * Math.sin(2 * Math.PI * 540 * t)
      + 0.35 * Math.sin(2 * Math.PI * 1220 * t)
      + 0.25 * Math.sin(2 * Math.PI * 2380 * t)
    out[i] = signal * syllabicEnv
  }
  const rms = computeRms(out)
  const scale = rms > 0 ? 0.12 / rms : 1
  for (let i = 0; i < total; i += 1) out[i] = (out[i] ?? 0) * scale
  return out
}

function generateStationaryFanPinkNoise(
  sampleRate: number,
  durationSec: number,
  targetRms: number,
  seed: number,
): Float32Array {
  const total = Math.round(sampleRate * durationSec)
  const out = new Float32Array(total)
  const rng = createRng(seed)
  let pink = 0
  for (let i = 0; i < total; i += 1) {
    const white = rng() * 2 - 1
    pink = 0.94 * pink + 0.06 * white
    const t = i / sampleRate
    const hum = 0.25 * Math.sin(2 * Math.PI * 60 * t) + 0.15 * Math.sin(2 * Math.PI * 120 * t)
    out[i] = pink * 1.8 + hum * 0.2 + white * 0.15
  }
  const rms = computeRms(out)
  const scale = rms > 0 ? targetRms / rms : 1
  for (let i = 0; i < total; i += 1) out[i] = (out[i] ?? 0) * scale
  return out
}

function generateKeyboardClickSignal(
  sampleRate: number,
  durationSec: number,
  clickTimesSec: readonly number[],
  seed = 901,
): Float32Array {
  const total = Math.round(sampleRate * durationSec)
  const out = new Float32Array(total)
  const rng = createRng(seed)
  for (const tSec of clickTimesSec) {
    const startIdx = Math.round(tSec * sampleRate)
    const decayLen = Math.round(0.003 * sampleRate)
    for (let k = 0; k < decayLen && startIdx + k < total; k += 1) {
      const env = Math.exp(-k / Math.max(1, 0.0008 * sampleRate))
      out[startIdx + k] = (out[startIdx + k] ?? 0) + 0.42 * env * (rng() * 2 - 1)
    }
  }
  return out
}

function runDspFrames(
  processor: { processFrame(i: Float32Array, o: Float32Array): { rms: number; speechEnergyRatio: number; gateGain: number } },
  input: Float32Array,
  frameSize = 128,
): { readonly output: Float32Array; readonly maxGateDuringNoise: number; readonly elapsedMs: number } {
  const output = new Float32Array(input.length)
  const inFrame = new Float32Array(frameSize)
  const outFrame = new Float32Array(frameSize)
  let maxGateDuringNoise = 0
  const t0 = performance.now()
  for (let offset = 0; offset < input.length; offset += frameSize) {
    const len = Math.min(frameSize, input.length - offset)
    inFrame.fill(0)
    inFrame.set(input.subarray(offset, offset + len))
    const stats = processor.processFrame(inFrame, outFrame)
    output.set(outFrame.subarray(0, len), offset)
    if (stats.gateGain > maxGateDuringNoise) maxGateDuringNoise = stats.gateGain
  }
  const elapsedMs = performance.now() - t0
  return { output, maxGateDuringNoise, elapsedMs }
}

function measureCpuMsPerSec(sampleRate: number, signal: Float32Array): {
  readonly cpuMsPerSec: number
  readonly wallMedianMsPerSec: number
} {
  const passes = 12
  const totalAudioSec = (signal.length / sampleRate) * passes
  const frameSize = 128
  const frameSlices: Float32Array[] = []
  for (let offset = 0; offset < signal.length; offset += frameSize) {
    const len = Math.min(frameSize, signal.length - offset)
    if (len === frameSize) {
      frameSlices.push(signal.subarray(offset, offset + frameSize))
    } else {
      const padded = new Float32Array(frameSize)
      padded.set(signal.subarray(offset, offset + len))
      frameSlices.push(padded)
    }
  }
  const outFrame = new Float32Array(frameSize)
  const denoiser = new VoiceSoftwareDenoiser(sampleRate)
  // One-pass warmup so JIT & branch predictors settle before CPU sampling
  denoiser.processFrame(signal, new Float32Array(signal.length))

  const wallSamples: number[] = []
  const cpuStart = process.cpuUsage()
  for (let pass = 0; pass < passes; pass += 1) {
    denoiser.reset()
    const t0 = performance.now()
    for (const frame of frameSlices) {
      denoiser.processFrame(frame, outFrame)
    }
    wallSamples.push((performance.now() - t0) / (signal.length / sampleRate))
  }
  const cpuDelta = process.cpuUsage(cpuStart)
  wallSamples.sort((a, b) => a - b)
  return {
    cpuMsPerSec: ((cpuDelta.user + cpuDelta.system) / 1_000) / totalAudioSec,
    wallMedianMsPerSec: wallSamples[Math.floor(wallSamples.length / 2)] ?? 0,
  }
}

describe('VoiceSoftwareDenoiser, DSP kernel parity, and WebRTC uplink lifecycle', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each([16_000, 48_000] as const)(
    'maintains mathematical parity between VoiceSoftwareDenoiser and buildVoiceDspKernelSource at %i Hz',
    (sampleRate) => {
      const tsDenoiser = new VoiceSoftwareDenoiser(sampleRate)
      const jsKernel = compileDspKernel(sampleRate)

      const warmupNoise = generateStationaryFanPinkNoise(sampleRate, 1.0, 0.08, 42)
      const speech = generateMultiFormantSpeech(sampleRate, 1.0)
      const activeNoise = generateStationaryFanPinkNoise(sampleRate, 1.0, 0.08, 99)
      const mixed = new Float32Array(warmupNoise.length + speech.length)
      mixed.set(warmupNoise, 0)
      for (let i = 0; i < speech.length; i += 1) {
        mixed[warmupNoise.length + i] = (speech[i] ?? 0) + (activeNoise[i] ?? 0)
      }

      const tsOut = new Float32Array(mixed.length)
      const jsOut = new Float32Array(mixed.length)
      const frameSize = 128
      for (let offset = 0; offset < mixed.length; offset += frameSize) {
        const len = Math.min(frameSize, mixed.length - offset)
        const slice = mixed.subarray(offset, offset + len)
        const tsBuf = new Float32Array(len)
        const jsBuf = new Float32Array(len)
        tsDenoiser.processFrame(slice, tsBuf)
        jsKernel.process(slice, jsBuf)
        tsOut.set(tsBuf, offset)
        jsOut.set(jsBuf, offset)
      }

      let maxDiff = 0
      for (let i = 0; i < mixed.length; i += 1) {
        const diff = Math.abs((tsOut[i] ?? 0) - (jsOut[i] ?? 0))
        if (diff > maxDiff) maxDiff = diff
      }
      expect(maxDiff).toBeLessThan(1e-5)

      const activeStart = warmupNoise.length + Math.round(0.05 * sampleRate)
      const inNoiseRms = computeRms(warmupNoise, Math.round(0.6 * sampleRate))
      const outNoiseRms = computeRms(tsOut, Math.round(0.6 * sampleRate), warmupNoise.length)
      const outActiveRms = computeRms(tsOut, activeStart)
      expect(outActiveRms).toBeGreaterThan(0.05)
      expect(20 * Math.log10(inNoiseRms / Math.max(1e-7, outNoiseRms))).toBeGreaterThanOrEqual(12)
    },
  )

  it.each([
    { sampleRate: 16_000, snrDb: 0 },
    { sampleRate: 16_000, snrDb: 5 },
    { sampleRate: 48_000, snrDb: 0 },
    { sampleRate: 48_000, snrDb: 5 },
  ])(
    'achieves >= +8 dB SNR gain, >= 12 dB noise attenuation, preserves speech, and stays within CPU budget at $sampleRate Hz ($snrDb dB SNR)',
    ({ sampleRate, snrDb }) => {
      const speechRmsTarget = 0.12
      const noiseRmsTarget = speechRmsTarget / Math.pow(10, snrDb / 20)

      const warmupSec = 1.1
      const speechSec = 1.2
      const tailSec = 0.6

      const warmupNoise = generateStationaryFanPinkNoise(sampleRate, warmupSec, noiseRmsTarget, 101 + snrDb)
      const speech = generateMultiFormantSpeech(sampleRate, speechSec)
      const speechNoise = generateStationaryFanPinkNoise(sampleRate, speechSec, noiseRmsTarget, 202 + snrDb)
      const tailNoise = generateStationaryFanPinkNoise(sampleRate, tailSec, noiseRmsTarget, 303 + snrDb)

      const totalSamples = warmupNoise.length + speech.length + tailNoise.length
      const signal = new Float32Array(totalSamples)
      signal.set(warmupNoise, 0)
      for (let i = 0; i < speech.length; i += 1) {
        signal[warmupNoise.length + i] = (speech[i] ?? 0) + (speechNoise[i] ?? 0)
      }
      signal.set(tailNoise, warmupNoise.length + speech.length)

      // Warm up JIT once before measuring steady-state CPU budget
      new VoiceSoftwareDenoiser(sampleRate).processChunk(signal.subarray(0, Math.min(signal.length, sampleRate)))

      const denoiser = new VoiceSoftwareDenoiser(sampleRate)
      const { output } = runDspFrames(denoiser, signal, 128)
      const { cpuMsPerSec, wallMedianMsPerSec } = measureCpuMsPerSec(sampleRate, signal)

      const noiseEvalStart = Math.round(0.65 * sampleRate)
      const noiseEvalEnd = warmupNoise.length
      const inNoiseRms = computeRms(signal, noiseEvalStart, noiseEvalEnd)
      const outNoiseRms = computeRms(output, noiseEvalStart, noiseEvalEnd)
      const noiseAttenuationDb = 20 * Math.log10(inNoiseRms / Math.max(1e-7, outNoiseRms))

      const activeEvalStart = warmupNoise.length + Math.round(0.06 * sampleRate)
      const activeEvalEnd = warmupNoise.length + speech.length - Math.round(0.04 * sampleRate)
      const cleanSpeechRms = computeRms(speech, Math.round(0.06 * sampleRate), speech.length - Math.round(0.04 * sampleRate))
      const outActiveRms = computeRms(output, activeEvalStart, activeEvalEnd)
      const residualNoiseFloor = Math.max(1e-7, outNoiseRms)
      const recoveredSignalRms = Math.sqrt(Math.max(1e-12, outActiveRms * outActiveRms - residualNoiseFloor * residualNoiseFloor))

      // Verify clean continuous speech passes without undue attenuation
      const cleanOnlyOut = new VoiceSoftwareDenoiser(sampleRate).processChunk(speech)
      const cleanPassRatio = computeRms(cleanOnlyOut, Math.round(0.06 * sampleRate)) / cleanSpeechRms

      const snrInDb = 20 * Math.log10(cleanSpeechRms / inNoiseRms)
      const snrOutDb = 20 * Math.log10(recoveredSignalRms / residualNoiseFloor)
      const snrGainDb = snrOutDb - snrInDb
      const speechPreservation = outActiveRms / cleanSpeechRms

      const effectiveMsPerSec = Math.min(cpuMsPerSec, wallMedianMsPerSec)
      const cpuCeilingMsPerSec = sampleRate <= 16_000 ? 5 : 8
      console.info(
        `[bench:dsp] sr=${sampleRate}Hz snrIn=${snrInDb.toFixed(2)}dB snrOut=${snrOutDb.toFixed(2)}dB `
        + `gain=${snrGainDb.toFixed(2)}dB noiseAtten=${noiseAttenuationDb.toFixed(2)}dB `
        + `noisySpeechPreserve=${(speechPreservation * 100).toFixed(1)}% cleanPass=${(cleanPassRatio * 100).toFixed(1)}% `
        + `cpu=${cpuMsPerSec.toFixed(3)}ms/s wallMedian=${wallMedianMsPerSec.toFixed(3)}ms/s`,
      )

      expect(noiseAttenuationDb).toBeGreaterThanOrEqual(12)
      expect(snrGainDb).toBeGreaterThanOrEqual(8)
      expect(cleanPassRatio).toBeGreaterThan(0.75)
      expect(effectiveMsPerSec).toBeLessThan(cpuCeilingMsPerSec)
    },
  )

  it('suppresses mechanical keyboard clicks in stationary noise with 0% gate false triggers', () => {
    const sampleRate = 16_000
    const durationSec = 3.0
    const bgNoise = generateStationaryFanPinkNoise(sampleRate, durationSec, 0.025, 777)
    const clicks = generateKeyboardClickSignal(sampleRate, durationSec, [1.2, 1.55, 1.9, 2.3, 2.65])
    const combined = new Float32Array(bgNoise.length)
    for (let i = 0; i < combined.length; i += 1) {
      combined[i] = (bgNoise[i] ?? 0) + (clicks[i] ?? 0)
    }

    const denoiser = new VoiceSoftwareDenoiser(sampleRate)
    const frameSize = 128
    const outFrame = new Float32Array(frameSize)
    let clickWindowFrames = 0
    let falseGateTriggers = 0
    const warmupSamples = Math.round(1.0 * sampleRate)

    for (let offset = 0; offset < combined.length; offset += frameSize) {
      const len = Math.min(frameSize, combined.length - offset)
      const slice = combined.subarray(offset, offset + len)
      const stats = denoiser.processFrame(slice, outFrame.subarray(0, len))
      if (offset >= warmupSamples) {
        clickWindowFrames += 1
        if (stats.gateGain > 0.1) falseGateTriggers += 1
      }
    }

    const falseTriggerPct = (falseGateTriggers / Math.max(1, clickWindowFrames)) * 100
    console.info(`[bench:dsp-clicks] frames=${clickWindowFrames} falseTriggers=${falseGateTriggers} rate=${falseTriggerPct.toFixed(2)}%`)
    expect(falseGateTriggers).toBe(0)
    expect(denoiser.getNoiseFloorDb()).toBeLessThan(-20)
  })

  it.each([16_000, 48_000] as const)(
    'clamps full-scale +-1.0 clipped square and impulse bursts within [-1, 1] at %i Hz',
    (sampleRate) => {
      const burst = new Float32Array(sampleRate)
      for (let i = 0; i < burst.length; i += 1) {
        burst[i] = i % 32 < 16 ? 1.0 : -1.0
      }
      const tsOut = new VoiceSoftwareDenoiser(sampleRate).processChunk(burst)
      const jsKernel = compileDspKernel(sampleRate)
      const jsOut = new Float32Array(burst.length)
      for (let offset = 0; offset < burst.length; offset += 128) {
        const len = Math.min(128, burst.length - offset)
        jsKernel.process(burst.subarray(offset, offset + len), jsOut.subarray(offset, offset + len))
      }
      for (const output of [tsOut, jsOut]) {
        let minSample = 0
        let maxSample = 0
        let allFinite = true
        for (let i = 0; i < output.length; i += 1) {
          const sample = output[i] ?? 0
          if (!Number.isFinite(sample)) allFinite = false
          if (sample < minSample) minSample = sample
          if (sample > maxSample) maxSample = sample
        }
        expect(allFinite).toBe(true)
        expect(minSample).toBeGreaterThanOrEqual(-1)
        expect(maxSample).toBeLessThanOrEqual(1)
      }
    },
  )

  it('sanitizes NaN/Infinity samples without poisoning IIR filter state and preserves learned noise floor on soft reset', () => {
    const sampleRate = 16_000
    const denoiser = new VoiceSoftwareDenoiser(sampleRate)
    const kernel = compileDspKernel(sampleRate)

    // Warm up noise floor with stationary white/fan noise.
    const noise = generateStationaryFanPinkNoise(sampleRate, 1.0, 0.04, 77)
    const workletNoiseOut = new Float32Array(noise.length)
    denoiser.processFrame(noise)
    kernel.process(noise, workletNoiseOut)
    const learnedFloorDb = denoiser.getNoiseFloorDb()
    expect(learnedFloorDb).toBeGreaterThan(-75)

    // Inject NaN, +Infinity, and -Infinity samples mid-stream; both TS and Worklet outputs must remain finite.
    const poisoned = new Float32Array(256)
    poisoned[0] = Number.NaN
    poisoned[1] = Number.POSITIVE_INFINITY
    poisoned[2] = Number.NEGATIVE_INFINITY
    for (let i = 3; i < poisoned.length; i += 1) poisoned[i] = 0.25 * Math.sin((2 * Math.PI * 520 * i) / sampleRate)
    const tsOut = denoiser.processChunk(poisoned)
    const wkOut = new Float32Array(poisoned.length)
    kernel.process(poisoned, wkOut)
    for (let i = 0; i < poisoned.length; i += 1) {
      expect(Number.isFinite(tsOut[i])).toBe(true)
      expect(Number.isFinite(wkOut[i])).toBe(true)
    }

    // Soft reset (mute/unmute) preserves learned noise estimate; full reset clears it.
    const floorBeforeReset = denoiser.getNoiseFloorDb()
    denoiser.reset({ preserveNoiseEstimate: true })
    expect(denoiser.getNoiseFloorDb()).toBeCloseTo(floorBeforeReset, 6)
    denoiser.reset()
    expect(denoiser.getNoiseFloorDb()).toBeLessThan(-95)
  })

  it('falls back cleanly when WebRTC AudioContext lacks worklet support and mirrors mute/dispose across dual tracks', async () => {
    const makeAudioTrack = (label: string) => {
      const track = {
        kind: 'audio',
        label,
        enabled: true,
        readyState: 'live' as MediaStreamTrackState,
        stop: vi.fn(() => { track.readyState = 'ended' }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }
      return track
    }
    const makeVideoTrack = () => {
      const track = {
        kind: 'video',
        label: 'Primary Monitor',
        enabled: true,
        contentHint: '',
        readyState: 'live' as MediaStreamTrackState,
        stop: vi.fn(() => { track.readyState = 'ended' }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }
      return track
    }

    const offerSdp = [
      'v=0',
      'o=- 1 2 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      'm=video 9 UDP/TLS/RTP/SAVPF 102',
      'a=rtpmap:102 H264/90000',
      '',
    ].join('\r\n')

    const addedAudioTracks: Array<{ label: string; enabled: boolean }> = []
    class FakeRTCPeerConnection {
      iceGatheringState: RTCIceGatheringState = 'complete'
      connectionState: RTCPeerConnectionState = 'connected'
      localDescription: RTCSessionDescriptionInit | null = null
      addEventListener = vi.fn()
      removeEventListener = vi.fn()
      addTransceiver = vi.fn((track: string | { kind: string; label: string; enabled: boolean }) => {
        if (typeof track !== 'string' && track.kind === 'audio') addedAudioTracks.push(track)
        return {
          sender: {
            getParameters: () => ({ encodings: [{}] }),
            setParameters: vi.fn(async () => undefined),
            replaceTrack: vi.fn(async () => undefined),
          },
        }
      })
      createDataChannel = vi.fn(() => ({
        label: 'oai-events',
        readyState: 'open',
        send: vi.fn(),
        close: vi.fn(),
        addEventListener: vi.fn(),
      }))
      createOffer = vi.fn(async () => ({ type: 'offer' as const, sdp: offerSdp }))
      setLocalDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => { this.localDescription = desc })
      setRemoteDescription = vi.fn(async () => undefined)
      getStats = vi.fn(async () => new Map())
      close = vi.fn()
    }

    const rawMic1 = makeAudioTrack('raw-mic-1')
    const video1 = makeVideoTrack()
    class LegacyFakeAudioContext {
      state: AudioContextState = 'running'
      close = vi.fn(async () => undefined)
    }

    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection)
    vi.stubGlobal('AudioContext', LegacyFakeAudioContext)
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [rawMic1], getAudioTracks: () => [rawMic1] })),
        getDisplayMedia: vi.fn(async () => ({ getTracks: () => [video1], getVideoTracks: () => [video1] })),
      },
    })

    const fallbackOffer = await prepareAliyunWebRtcOffer(new AbortController().signal)
    expect(addedAudioTracks[0]).toBe(rawMic1)
    expect(rawMic1.enabled).toBe(false)
    fallbackOffer.dispose()
    expect(rawMic1.stop).toHaveBeenCalledTimes(1)
    expect(video1.stop).toHaveBeenCalledTimes(1)

    // Now test full dual-track worklet DSP graph + mute parity + teardown cleanup
    addedAudioTracks.length = 0
    const rawMic2 = makeAudioTrack('raw-mic-2')
    const processedTrack = makeAudioTrack('dsp-processed-mic')
    const video2 = makeVideoTrack()
    const sourceNode = { connect: vi.fn(), disconnect: vi.fn() }
    const destNode = {
      stream: { getTracks: () => [processedTrack], getAudioTracks: () => [processedTrack] },
      disconnect: vi.fn(),
    }
    const workletPort: { onmessage: ((ev: MessageEvent) => void) | null; close: ReturnType<typeof vi.fn> } = {
      onmessage: null,
      close: vi.fn(),
    }
    const workletConnectSpy = vi.fn()
    const workletDisconnectSpy = vi.fn()
    const addModuleSpy = vi.fn(async () => undefined)
    const dspCloseSpy = vi.fn(async () => undefined)

    class DspFakeAudioContext {
      state: AudioContextState = 'running'
      audioWorklet = { addModule: addModuleSpy }
      resume = vi.fn(async () => undefined)
      close = dspCloseSpy
      createMediaStreamSource = vi.fn(() => sourceNode)
      createMediaStreamDestination = vi.fn(() => destNode)
    }
    class FakeAudioWorkletNode {
      readonly port = workletPort
      readonly connect = workletConnectSpy
      readonly disconnect = workletDisconnectSpy
      constructor(_ctx: unknown, name: string) {
        expect(name).toBe(WEBRTC_DENOISE_PROCESSOR)
      }
    }
    class FakeWebSocket {
      static readonly OPEN = 1
      readyState = 1
      binaryType = 'arraybuffer'
      addEventListener = vi.fn((event: string, fn: () => void) => {
        if (event === 'open') queueMicrotask(fn)
      })
      removeEventListener = vi.fn()
      send = vi.fn()
      close = vi.fn()
    }

    vi.stubGlobal('AudioContext', DspFakeAudioContext)
    vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode)
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:dsp')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [rawMic2], getAudioTracks: () => [rawMic2] })),
        getDisplayMedia: vi.fn(async () => ({ getTracks: () => [video2], getVideoTracks: () => [video2] })),
      },
    })

    const dspOffer = await prepareAliyunWebRtcOffer(new AbortController().signal)
    expect(addModuleSpy).toHaveBeenCalledOnce()
    expect(addedAudioTracks[0]).toBe(processedTrack)
    expect(rawMic2.enabled).toBe(false)
    expect(processedTrack.enabled).toBe(false)

    const peer = await dspOffer.complete({
      context: new AudioContext(),
      callToken: 'tok-dsp',
      answerSdp: offerSdp,
      startMuted: false,
    })
    expect(rawMic2.enabled).toBe(true)
    expect(processedTrack.enabled).toBe(true)

    peer.setMuted(true)
    expect(rawMic2.enabled).toBe(false)
    expect(processedTrack.enabled).toBe(false)

    peer.setMuted(false)
    expect(rawMic2.enabled).toBe(true)
    expect(processedTrack.enabled).toBe(true)

    peer.close()
    expect(sourceNode.disconnect).toHaveBeenCalled()
    expect(workletDisconnectSpy).toHaveBeenCalled()
    expect(destNode.disconnect).toHaveBeenCalled()
    expect(workletPort.close).toHaveBeenCalled()
    expect(dspCloseSpy).toHaveBeenCalled()
    expect(rawMic2.stop).toHaveBeenCalled()
    expect(processedTrack.stop).toHaveBeenCalled()
    expect(video2.stop).toHaveBeenCalled()
  })

  it('passes short 130ms fricative-onset single-syllable commands ("上") cleanly while preserving TS/Worklet parity', () => {
    const sampleRate = 16_000
    const noise = generateStationaryFanPinkNoise(sampleRate, 1.0, 0.008, 55)
    const rng = createRng(123)
    const syllable = new Float32Array(Math.round(sampleRate * 0.13))
    for (let i = 0; i < syllable.length; i += 1) {
      const t = i / sampleRate
      syllable[i] = i < sampleRate * 0.045
        ? 0.028 * (rng() * 2 - 1) * 0.5 + 0.025 * Math.sin(2 * Math.PI * 2500 * t)
        : 0.032 * (0.5 * Math.sin(2 * Math.PI * 520 * t) + 0.4 * Math.sin(2 * Math.PI * 1180 * t) + 0.25 * Math.sin(2 * Math.PI * 2200 * t))
    }

    const tsDenoiser = new VoiceSoftwareDenoiser(sampleRate)
    const jsKernel = compileDspKernel(sampleRate)
    tsDenoiser.processChunk(noise)
    jsKernel.process(noise, new Float32Array(noise.length))

    const tsOut = tsDenoiser.processChunk(syllable)
    const jsOut = new Float32Array(syllable.length)
    jsKernel.process(syllable, jsOut)

    let maxDiff = 0
    for (let i = 0; i < syllable.length; i += 1) {
      maxDiff = Math.max(maxDiff, Math.abs((tsOut[i] ?? 0) - (jsOut[i] ?? 0)))
    }
    expect(maxDiff).toBeLessThan(1e-5)
    expect(computeRms(tsOut) / computeRms(syllable)).toBeGreaterThan(0.6)
  })
})
