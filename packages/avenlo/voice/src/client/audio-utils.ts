/** Shared WebAudio, MediaStream, AudioWorklet resampling, software DSP wiring, and abort-cleanup helpers for voice client modules. */

import { LIVE_ACTION_HEADER, LIVE_MICROPHONE_SETTINGS_ROUTE } from '../ids.js'
import {
  buildVoiceDspKernelSource,
  buildWebRtcDenoiseWorkletSource,
  VoiceSoftwareDenoiser,
  WEBRTC_DENOISE_PROCESSOR,
} from './audio-dsp.js'

/** Target mono capture sample rate required by Aliyun realtime voice and pet PTT transcription. */
export const TARGET_CAPTURE_SAMPLE_RATE = 16_000
/** Number of 16 kHz samples per 40 ms binary PCM16 frame. */
export const CAPTURE_FRAME_SAMPLES = 640
const WEBRTC_DSP_SETUP_TIMEOUT_MS = 800

/**
 * Log non-DOMException teardown or fallback audio diagnostics without throwing.
 * @param scope - Short diagnostic scope label.
 * @param error - Caught error value.
 */
export function logAudioFallback(scope: string, error: unknown): void {
  if (error instanceof DOMException) return
  console.debug(`[avenlo-voice] ${scope}:`, error)
}

/**
 * Stop every track on a `MediaStream` if present.
 * @param stream - Active or partially acquired media stream.
 */
export function stopMediaStream(stream: MediaStream | undefined | null): void {
  if (stream === undefined || stream === null) return
  for (const track of stream.getTracks()) {
    track.stop()
  }
}

/**
 * Disconnect an `AudioNode`-like handle, ignoring teardown errors.
 * @param node - Audio node supporting `disconnect()`.
 * @param scope - Diagnostic scope label on unexpected failure.
 */
export function disconnectAudioNode(
  node: { disconnect(): void } | undefined | null,
  scope: string,
): void {
  if (node === undefined || node === null) return
  try {
    node.disconnect()
  } catch (error) {
    logAudioFallback(scope, error)
  }
}

/**
 * Stop a scheduled `AudioBufferSourceNode`, ignoring already-stopped/unstarted errors.
 * @param node - Buffer source node to stop.
 * @param scope - Diagnostic scope label.
 * @param when - Optional AudioContext timestamp to stop at.
 */
export function stopAudioNode(
  node: { stop(when?: number): void } | undefined | null,
  scope: string,
  when?: number,
): void {
  if (node === undefined || node === null) return
  try {
    if (when === undefined) node.stop()
    else node.stop(when)
  } catch (error) {
    logAudioFallback(scope, error)
  }
}

/**
 * Close an `AudioContext` when not already closed, ignoring runtime close errors.
 * @param context - Target AudioContext instance.
 * @param scope - Diagnostic scope label.
 */
export function closeAudioContext(context: AudioContext | undefined | null, scope: string): void {
  if (context === undefined || context === null || context.state === 'closed') return
  void Promise.resolve(context.close()).catch((error: unknown) => {
    logAudioFallback(scope, error)
  })
}

/**
 * Detach and close an `AudioWorkletNode` message port safely.
 * @param port - Worklet `MessagePort` instance.
 * @param scope - Diagnostic scope label.
 */
export function detachWorkletPort(port: MessagePort | undefined | null, scope: string): void {
  if (port === undefined || port === null) return
  port.onmessage = null
  if (typeof port.close !== 'function') return
  try {
    port.close()
  } catch (error) {
    logAudioFallback(scope, error)
  }
}

/**
 * Close a `WebSocket` quietly if present.
 * @param socket - WebSocket instance.
 * @param scope - Diagnostic scope label.
 * @param code - Optional close code.
 */
export function closeSocketQuietly(socket: WebSocket | undefined | null, scope: string, code?: number): void {
  if (socket === undefined || socket === null) return
  try {
    if (code === undefined) socket.close()
    else socket.close(code)
  } catch (error) {
    logAudioFallback(scope, error)
  }
}

/**
 * Subscribe to an optional `AbortSignal` (invoking `onAbort` synchronously if already aborted) and return a detach callback.
 * @param signal - Optional upstream abort signal.
 * @param onAbort - Handler invoked once when aborted.
 * @returns Listener removal callback.
 */
export function linkAbortSignal(signal: AbortSignal | undefined, onAbort: () => void): () => void {
  if (signal === undefined) return () => {}
  if (signal.aborted) {
    onAbort()
    return () => {}
  }
  signal.addEventListener('abort', onAbort, { once: true })
  return () => { signal.removeEventListener('abort', onAbort) }
}

/** Options controlling timeout, extra abort signal, and error factories for {@link fetchWithTimeout}. */
export interface FetchWithTimeoutOptions {
  readonly timeoutMs: number
  readonly secondarySignal?: AbortSignal
  readonly failFastOnCallerAbort?: boolean
  readonly createTimeoutError?: (timeoutMs: number) => Error
  readonly createCallerAbortError?: () => Error
}

/** Perform a same-origin `fetch` with bounded timeout and composed caller/secondary abort signals. */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit | undefined,
  options: FetchWithTimeoutOptions,
): Promise<Response> {
  const callerSignal = init?.signal ?? undefined
  if (options.failFastOnCallerAbort === true && callerSignal?.aborted === true) {
    throw options.createCallerAbortError?.() ?? new DOMException('The operation was aborted.', 'AbortError')
  }
  const abort = new AbortController()
  const state = { timedOut: false, abortedByCaller: false, abortedBySecondary: false }
  const detachCaller = linkAbortSignal(callerSignal, () => { state.abortedByCaller = true; abort.abort() })
  const detachSecondary = linkAbortSignal(options.secondarySignal, () => { state.abortedBySecondary = true; abort.abort() })
  const timer = globalThis.setTimeout(() => { state.timedOut = true; abort.abort() }, options.timeoutMs)
  try {
    return await fetch(url, { credentials: 'same-origin', ...init, signal: abort.signal })
  } catch (error) {
    if (state.timedOut && !state.abortedBySecondary && options.createTimeoutError !== undefined) {
      throw options.createTimeoutError(options.timeoutMs)
    }
    if (state.abortedByCaller && options.createCallerAbortError !== undefined) {
      throw options.createCallerAbortError()
    }
    throw error
  } finally {
    globalThis.clearTimeout(timer)
    detachCaller()
    detachSecondary()
  }
}

/**
 * Build an inline `AudioWorkletProcessor` script that resamples mono input to 16 kHz PCM16 frames.
 * @param processorName - Processor name passed to `registerProcessor`.
 * @param options - Optional worklet capabilities (e.g. `flushable` for PTT trailing frames).
 * @returns JavaScript module source string.
 */
export function buildPcm16WorkletSource(
  processorName: string,
  options?: { readonly flushable?: boolean },
): string {
  const flushHandler = options?.flushable === true
    ? `    this.port.onmessage = (event) => {
      if (event && event.data === 'flush') {
        if (this.offset > 0) {
          const tail = this.frame.slice(0, this.offset)
          this.port.postMessage(tail.buffer, [tail.buffer])
          this.frame = new Int16Array(${CAPTURE_FRAME_SAMPLES})
          this.offset = 0
        }
        this.port.postMessage('flushed')
      }
    }`
    : `    this.port.onmessage = ({ data }) => {
      if (!Number.isSafeInteger(data?.resetEpoch)) return
      this.frame.fill(0)
      this.offset = 0
      this.weight = 0
      this.sum = 0
      this.previous = undefined
      this.dsp.reset(true)
      this.port.postMessage(data.resetEpoch)
    }`
  return `${buildVoiceDspKernelSource()}
class Pcm16CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.inputRate = sampleRate
    this.frame = new Int16Array(${CAPTURE_FRAME_SAMPLES})
    this.offset = 0
    this.weight = 0
    this.sum = 0
    this.previous = undefined
    this.dsp = createVoiceDspKernel(this.inputRate)
    this.scratch = new Float32Array(128)
${flushHandler}
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0]
    if (!channel || channel.length === 0) return true
    const len = channel.length
    if (this.scratch.length < len) this.scratch = new Float32Array(len)
    this.dsp.process(channel, this.scratch)
    for (let index = 0; index < len; index += 1) {
      const sample = this.scratch[index]
      const previous = this.previous ?? sample
      let remaining = ${TARGET_CAPTURE_SAMPLE_RATE}
      while (remaining > 0) {
        const weight = Math.min(remaining, this.inputRate - this.weight)
        const value = this.inputRate < ${TARGET_CAPTURE_SAMPLE_RATE}
          ? previous + (sample - previous) * (1 - (remaining - weight / 2) / ${TARGET_CAPTURE_SAMPLE_RATE})
          : sample
        this.sum += value * weight
        this.weight += weight
        remaining -= weight
        if (this.weight < this.inputRate) continue
        const clamped = Math.min(1, Math.max(-1, this.sum / this.inputRate))
        this.frame[this.offset++] = Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff)
        this.weight = 0
        this.sum = 0
        if (this.offset < this.frame.length) continue
        this.port.postMessage(this.frame.buffer, [this.frame.buffer])
        this.frame = new Int16Array(${CAPTURE_FRAME_SAMPLES})
        this.offset = 0
      }
      this.previous = sample
    }
    return true
  }
}

registerProcessor('${processorName}', Pcm16CaptureProcessor)
`
}

/**
 * Load an inline `AudioWorkletProcessor` script via a temporary Blob URL and revoke the URL afterwards.
 * @param context - Target AudioContext supporting `audioWorklet`.
 * @param source - JavaScript module source string.
 */
export async function addWorkletModule(context: AudioContext, source: string): Promise<void> {
  const { audioWorklet } = context as Partial<Pick<AudioContext, 'audioWorklet'>>
  if (audioWorklet === undefined || typeof AudioWorkletNode === 'undefined') {
    throw new Error('AudioWorklet is unavailable')
  }
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
  try {
    await audioWorklet.addModule(url)
  } finally {
    URL.revokeObjectURL(url)
  }
}

/**
 * Instantiate a mono `AudioWorkletNode` and bind its message handler.
 * @param context - Target AudioContext.
 * @param processorName - Registered worklet processor name.
 * @param onMessage - Message handler attached to `node.port.onmessage`.
 * @returns Configured mono `AudioWorkletNode`.
 */
export function createMonoWorkletNode(
  context: AudioContext,
  processorName: string,
  onMessage: (event: MessageEvent) => void,
): AudioWorkletNode {
  const node = new AudioWorkletNode(context, processorName, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: 'explicit',
  })
  node.port.onmessage = onMessage
  return node
}

/** Fallback Float32-to-16 kHz PCM16 frame resampler with integrated 4-stage software DSP denoising. */
export class Pcm16CaptureResampler {
  private frame = new Int16Array(CAPTURE_FRAME_SAMPLES)
  private offset = 0
  private weight = 0
  private sum = 0
  private previous: number | undefined
  private readonly denoiser: VoiceSoftwareDenoiser | undefined
  private scratch = new Float32Array(0)

  constructor(
    private readonly inputRate: number,
    private readonly emit: (frame: ArrayBuffer) => void,
    options?: { readonly denoise?: boolean },
  ) {
    this.denoiser = options?.denoise === false ? undefined : new VoiceSoftwareDenoiser(inputRate)
  }

  reset(): void {
    this.denoiser?.reset()
    this.frame.fill(0)
    this.offset = 0
    this.weight = 0
    this.sum = 0
    this.previous = undefined
  }

  push(samples: Float32Array): void {
    let processed = samples
    if (this.denoiser !== undefined) {
      if (this.scratch.length < samples.length) {
        this.scratch = new Float32Array(samples.length)
      }
      this.denoiser.processFrame(samples, this.scratch)
      processed = this.scratch
    }
    for (let index = 0; index < samples.length; index += 1) {
      const sample = processed[index] ?? 0
      const previous = this.previous ?? sample
      let remaining = TARGET_CAPTURE_SAMPLE_RATE
      while (remaining > 0) {
        const weight = Math.min(remaining, this.inputRate - this.weight)
        const value = this.inputRate < TARGET_CAPTURE_SAMPLE_RATE
          ? previous + (sample - previous) * (1 - (remaining - weight / 2) / TARGET_CAPTURE_SAMPLE_RATE)
          : sample
        this.sum += value * weight
        this.weight += weight
        remaining -= weight
        if (this.weight < this.inputRate) continue
        const clamped = Math.min(1, Math.max(-1, this.sum / this.inputRate))
        this.frame[this.offset] = Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff)
        this.offset += 1
        this.weight = 0
        this.sum = 0
        if (this.offset < this.frame.length) continue
        this.emit(this.frame.buffer)
        this.frame = new Int16Array(CAPTURE_FRAME_SAMPLES)
        this.offset = 0
      }
      this.previous = sample
    }
  }

  flushPartial(): void {
    if (this.offset <= 0) return
    this.emit(this.frame.buffer.slice(0, this.offset * 2))
    this.frame = new Int16Array(CAPTURE_FRAME_SAMPLES)
    this.offset = 0
  }
}

/** Handle wrapping the legacy `ScriptProcessorNode` PCM16 capture fallback. */
export interface ScriptProcessorCaptureHandle {
  readonly node: AudioNode
  readonly flushPartial: () => void
  readonly detach: () => void
}

/** Create a legacy `ScriptProcessorNode` fallback capturing mono Float32 input into 16 kHz PCM16 frames. */
/* oxlint-disable typescript/no-deprecated -- Legacy Web Audio fallback when AudioWorklet is unavailable. */
export function createScriptProcessorCapture(
  context: AudioContext,
  emit: (frame: ArrayBuffer) => void,
  options?: { readonly getEpoch?: () => number },
): ScriptProcessorCaptureHandle {
  const node = context.createScriptProcessor(4096, 1, 1)
  let resampler = new Pcm16CaptureResampler(context.sampleRate, emit)
  const getEpoch = options?.getEpoch
  let epoch = getEpoch?.()
  node.onaudioprocess = (event) => {
    if (getEpoch !== undefined && epoch !== getEpoch()) {
      epoch = getEpoch()
      resampler = new Pcm16CaptureResampler(context.sampleRate, emit)
      return
    }
    resampler.push(event.inputBuffer.getChannelData(0))
  }
  return {
    node,
    flushPartial: () => { resampler.flushPartial() },
    detach: () => { node.onaudioprocess = null },
  }
}
/* oxlint-enable typescript/no-deprecated */

/** Active WebRTC microphone uplink AudioWorklet DSP graph and cleanup handle. */
export interface WebRtcMicDenoiserGraph {
  readonly processedStream: MediaStream
  readonly processedTrack: MediaStreamTrack
  dispose(): void
}

/**
 * Create a dedicated DSP AudioContext running `micStream -> AudioWorkletNode(WEBRTC_DENOISE_PROCESSOR) -> MediaStreamAudioDestinationNode`.
 * Falls back safely to `undefined` within <= 800 ms when WebAudio worklets or MediaStream destinations are unavailable.
 */
export async function createWebRtcMicDenoiserGraph(
  micStream: MediaStream,
  signal: AbortSignal,
): Promise<WebRtcMicDenoiserGraph | undefined> {
  if (signal.aborted) return undefined
  if (
    typeof AudioContext !== 'function'
    || typeof AudioWorkletNode !== 'function'
    || typeof URL === 'undefined'
    || typeof URL.createObjectURL !== 'function'
  ) {
    return undefined
  }
  let dspContext: AudioContext
  try {
    dspContext = new AudioContext({ latencyHint: 'interactive' })
  } catch (error) {
    logAudioFallback('WebRTC DSP AudioContext creation fallback to raw mic', error)
    return undefined
  }
  const worklet: unknown = Reflect.get(dspContext, 'audioWorklet')
  const hasWorklet = typeof worklet === 'object'
    && worklet !== null
    && typeof Reflect.get(worklet, 'addModule') === 'function'
  if (
    !hasWorklet
    || typeof dspContext.createMediaStreamSource !== 'function'
    || typeof dspContext.createMediaStreamDestination !== 'function'
  ) {
    closeAudioContext(dspContext, 'WebRTC DSP unsupported AudioContext close skipped')
    return undefined
  }

  const state = { disposed: false }
  const isStale = (): boolean => state.disposed || signal.aborted
  let sourceNode: MediaStreamAudioSourceNode | undefined
  let workletNode: AudioWorkletNode | undefined
  let destNode: MediaStreamAudioDestinationNode | undefined

  const dispose = (): void => {
    if (state.disposed) return
    state.disposed = true
    detachWorkletPort(workletNode?.port, 'WebRTC DSP worklet port close skipped')
    disconnectAudioNode(sourceNode, 'WebRTC DSP sourceNode disconnect skipped')
    disconnectAudioNode(workletNode, 'WebRTC DSP workletNode disconnect skipped')
    disconnectAudioNode(destNode, 'WebRTC DSP destNode disconnect skipped')
    stopMediaStream(destNode?.stream)
    closeAudioContext(dspContext, 'WebRTC DSP AudioContext close skipped')
  }

  const setupTask = (async (): Promise<WebRtcMicDenoiserGraph | undefined> => {
    try {
      if (dspContext.state === 'suspended' && typeof dspContext.resume === 'function') {
        await dspContext.resume()
      }
      if (isStale()) return undefined
      await addWorkletModule(dspContext, buildWebRtcDenoiseWorkletSource())
      if (isStale()) return undefined
      sourceNode = dspContext.createMediaStreamSource(micStream)
      workletNode = createMonoWorkletNode(dspContext, WEBRTC_DENOISE_PROCESSOR, () => undefined)
      destNode = dspContext.createMediaStreamDestination()
      sourceNode.connect(workletNode)
      workletNode.connect(destNode)
      const processedTrack = destNode.stream.getAudioTracks().at(0)
      if (processedTrack === undefined || isStale()) {
        dispose()
        return undefined
      }
      return {
        processedStream: destNode.stream,
        processedTrack,
        dispose,
      }
    } catch (error) {
      logAudioFallback('WebRTC DSP AudioWorklet setup failed; falling back to raw mic', error)
      dispose()
      return undefined
    }
  })()

  let timeoutId: ReturnType<typeof setTimeout> | undefined
  let detachAbort: (() => void) | undefined
  try {
    const result = await Promise.race([
      setupTask,
      new Promise<undefined>((resolve) => {
        timeoutId = globalThis.setTimeout(() => {
          logAudioFallback('WebRTC DSP AudioWorklet setup timed out; falling back to raw mic', WEBRTC_DSP_SETUP_TIMEOUT_MS)
          dispose()
          resolve(undefined)
        }, WEBRTC_DSP_SETUP_TIMEOUT_MS)
        detachAbort = linkAbortSignal(signal, () => {
          dispose()
          resolve(undefined)
        })
      }),
    ])
    if (result === undefined) dispose()
    return result
  } finally {
    if (timeoutId !== undefined) globalThis.clearTimeout(timeoutId)
    detachAbort?.()
  }
}

/**
 * Sanitize and truncate a call identifier for structured client latency trace logs.
 * @param value - Raw call identifier.
 * @returns Safe 1–12 character identifier or `'unknown'`.
 */
export function shortTraceCallId(value: string | undefined): string {
  if (value === undefined) return 'unknown'
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/gu, '').slice(0, 12)
  return cleaned.length > 0 ? cleaned : 'unknown'
}

/**
 * Request the host to open OS/browser microphone privacy settings.
 * @param signal - Optional cancellation signal.
 * @returns Whether the host responded with an OK HTTP status.
 */
export async function openMicrophonePrivacySettings(signal?: AbortSignal): Promise<boolean> {
  const response = await fetch(LIVE_MICROPHONE_SETTINGS_ROUTE, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { [LIVE_ACTION_HEADER]: 'microphone-settings' },
    ...(signal === undefined ? {} : { signal }),
  })
  return response.ok
}
