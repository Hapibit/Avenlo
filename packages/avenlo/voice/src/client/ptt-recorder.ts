import { captureMicrophone } from './microphone.js'

const TARGET_SAMPLE_RATE = 16_000
const FRAME_SAMPLES = 640
const DEFAULT_MAX_DURATION_MS = 45_000
const MAX_PCM_BYTES = 1_920_000
const RESUME_TIMEOUT_MS = 1_500

const PTT_WORKLET_PROCESSOR = 'avenlo-pet-ptt-capture'
const PTT_WORKLET_SOURCE = `
class AvenloPetPttProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.inputRate = sampleRate
    this.frame = new Int16Array(${FRAME_SAMPLES})
    this.offset = 0
    this.weight = 0
    this.sum = 0
    this.previous = undefined
    this.port.onmessage = (event) => {
      if (event && event.data === 'flush') {
        if (this.offset > 0) {
          const tail = this.frame.slice(0, this.offset)
          this.port.postMessage(tail.buffer, [tail.buffer])
          this.frame = new Int16Array(${FRAME_SAMPLES})
          this.offset = 0
        }
        this.port.postMessage('flushed')
      }
    }
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0]
    if (!channel || channel.length === 0) return true
    for (let index = 0; index < channel.length; index += 1) {
      const sample = channel[index]
      const previous = this.previous ?? sample
      let remaining = ${TARGET_SAMPLE_RATE}
      while (remaining > 0) {
        const weight = Math.min(remaining, this.inputRate - this.weight)
        const value = this.inputRate < ${TARGET_SAMPLE_RATE}
          ? previous + (sample - previous) * (1 - (remaining - weight / 2) / ${TARGET_SAMPLE_RATE})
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
        this.frame = new Int16Array(${FRAME_SAMPLES})
        this.offset = 0
      }
      this.previous = sample
    }
    return true
  }
}

registerProcessor('${PTT_WORKLET_PROCESSOR}', AvenloPetPttProcessor)
`

class Pcm16Resampler {
  private frame = new Int16Array(FRAME_SAMPLES)
  private offset = 0
  private weight = 0
  private sum = 0
  private previous: number | undefined

  constructor(
    private readonly inputRate: number,
    private readonly emit: (frame: ArrayBuffer) => void,
  ) {}

  push(samples: Float32Array): void {
    for (let index = 0; index < samples.length; index += 1) {
      const sample = samples[index] ?? 0
      const previous = this.previous ?? sample
      let remaining = TARGET_SAMPLE_RATE
      while (remaining > 0) {
        const weight = Math.min(remaining, this.inputRate - this.weight)
        const value = this.inputRate < TARGET_SAMPLE_RATE
          ? previous + (sample - previous) * (1 - (remaining - weight / 2) / TARGET_SAMPLE_RATE)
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
        this.frame = new Int16Array(FRAME_SAMPLES)
        this.offset = 0
      }
      this.previous = sample
    }
  }

  flushPartial(): void {
    if (this.offset <= 0) return
    this.emit(this.frame.buffer.slice(0, this.offset * 2))
    this.frame = new Int16Array(FRAME_SAMPLES)
    this.offset = 0
  }
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x4000
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length))
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

/** Handle representing one active local single-utterance microphone recording. */
export interface SingleUtteranceRecorder {
  /** Stop capturing, release hardware tracks, and encode buffered 16 kHz mono PCM16 bytes as base64. */
  stop(): Promise<string>
  /** Discard buffered audio and release hardware tracks immediately. */
  cancel(): void
}

/** Options controlling local single-utterance microphone capture. */
export interface SingleUtteranceRecorderOptions {
  /** Maximum recording length in milliseconds before {@link onAutoStop} fires (default 45s). */
  maxDurationMs?: number
  /** Callback invoked when the recording reaches {@link maxDurationMs} or hits the 60s PCM byte ceiling. */
  onAutoStop?: () => void
  /** Optional abort signal to cancel startup or active capture and release hardware tracks immediately. */
  signal?: AbortSignal
}

/**
 * Capture mono 16 kHz PCM16 microphone audio locally with zero WebSocket setup delay.
 * Designed for lightweight pet push-to-talk replies without dialing a realtime voice call.
 * @param options - Maximum recording duration, auto-stop callback, and optional abort signal.
 * @returns Handle for stopping or cancelling the active single-utterance recording.
 */
export async function startSingleUtteranceRecorder(
  options: SingleUtteranceRecorderOptions = {},
): Promise<SingleUtteranceRecorder> {
  const abortSignal = options.signal
  if (abortSignal?.aborted) {
    throw abortSignal.reason instanceof Error
      ? abortSignal.reason
      : new Error('Single-utterance recording was cancelled')
  }
  const controller = new AbortController()
  const chunks: Uint8Array[] = []
  const stoppedStreams = new WeakSet<MediaStream>()
  let stream: MediaStream | undefined
  let totalBytes = 0
  const captureState = {
    stopped: false,
    cancelled: false,
    hardwareReleased: false,
    acceptingFrames: true,
    autoTriggered: false,
  }
  const isCancelled = (): boolean => captureState.cancelled
  let resampler: Pcm16Resampler | undefined
  let autoTimer: ReturnType<typeof setTimeout> | undefined
  let resumeTimer: ReturnType<typeof setTimeout> | undefined
  let audioCtx: AudioContext | undefined
  let sourceNode: MediaStreamAudioSourceNode | undefined
  let captureNode: AudioNode | undefined
  let sinkNode: GainNode | undefined
  let workletPort: MessagePort | undefined
  let detachCaptureHandlers: (() => void) | undefined
  let workletFlushedWaiter: (() => void) | undefined
  let rejectStartupAbort: ((error: Error) => void) | undefined

  const stopStreamTracks = (target: MediaStream | undefined): void => {
    if (target === undefined || stoppedStreams.has(target)) return
    stoppedStreams.add(target)
    target.getTracks().forEach((track) => { track.stop() })
  }

  const triggerAutoStop = (): void => {
    if (captureState.autoTriggered || captureState.stopped || captureState.cancelled) return
    captureState.autoTriggered = true
    options.onAutoStop?.()
  }

  const pushFrame = (buffer: ArrayBuffer): void => {
    if (!captureState.acceptingFrames || captureState.cancelled || buffer.byteLength === 0) return
    if (totalBytes + buffer.byteLength > MAX_PCM_BYTES) {
      triggerAutoStop()
      return
    }
    const copy = new Uint8Array(buffer)
    chunks.push(copy)
    totalBytes += copy.byteLength
  }

  const releaseHardware = (): void => {
    if (captureState.hardwareReleased) return
    captureState.hardwareReleased = true
    if (autoTimer !== undefined) {
      clearTimeout(autoTimer)
      autoTimer = undefined
    }
    if (resumeTimer !== undefined) {
      clearTimeout(resumeTimer)
      resumeTimer = undefined
    }
    abortSignal?.removeEventListener('abort', onExternalAbort)
    controller.abort()
    detachCaptureHandlers?.()
    detachCaptureHandlers = undefined
    workletPort = undefined
    try { sourceNode?.disconnect() } catch { /* Already disconnected. */ }
    try { captureNode?.disconnect() } catch { /* Already disconnected. */ }
    try { sinkNode?.disconnect() } catch { /* Already disconnected. */ }
    stopStreamTracks(stream)
    void audioCtx?.close().catch(() => {})
  }

  const cancelRecorder = (): void => {
    if (captureState.cancelled) return
    captureState.cancelled = true
    captureState.stopped = true
    captureState.acceptingFrames = false
    const waiter = workletFlushedWaiter
    workletFlushedWaiter = undefined
    waiter?.()
    chunks.length = 0
    totalBytes = 0
    releaseHardware()
  }

  const onExternalAbort = (): void => {
    const err = abortSignal?.reason instanceof Error
      ? abortSignal.reason
      : new Error('Single-utterance recording was cancelled')
    cancelRecorder()
    rejectStartupAbort?.(err)
    rejectStartupAbort = undefined
  }
  abortSignal?.addEventListener('abort', onExternalAbort, { once: true })

  const streamPromise = captureMicrophone(controller.signal).then((resolved) => {
    stream = resolved
    if (captureState.cancelled || captureState.stopped) {
      stopStreamTracks(resolved)
    }
    return resolved
  })

  try {
    audioCtx = new AudioContext()
    const ctx = audioCtx
    const resumeTask = ctx.state === 'suspended'
      ? new Promise<void>((resolve, reject) => {
        let settled = false
        const settle = (failure?: unknown): void => {
          if (settled) return
          settled = true
          if (resumeTimer !== undefined) {
            clearTimeout(resumeTimer)
            resumeTimer = undefined
          }
          if (ctx.state === 'suspended') {
            const detail = failure instanceof Error ? failure.message : typeof failure === 'string' ? failure : ''
            reject(new Error(detail.length > 0
              ? `AudioContext remained suspended after resume: ${detail}`
              : 'AudioContext remained suspended and could not resume microphone capture.'))
            return
          }
          resolve()
        }
        resumeTimer = setTimeout(() => { settle() }, RESUME_TIMEOUT_MS)
        void ctx.resume().then(
          () => { settle() },
          (error: unknown) => { settle(error) },
        )
      })
      : Promise.resolve()
    const { audioWorklet } = ctx as Partial<Pick<AudioContext, 'audioWorklet'>>
    const workletReadyTask = (async (): Promise<boolean> => {
      if (audioWorklet === undefined || typeof AudioWorkletNode === 'undefined') return false
      try {
        const moduleUrl = URL.createObjectURL(new Blob([PTT_WORKLET_SOURCE], { type: 'text/javascript' }))
        try {
          await audioWorklet.addModule(moduleUrl)
        } finally {
          URL.revokeObjectURL(moduleUrl)
        }
        return true
      } catch {
        return false
      }
    })()

    const startupAbortPromise = new Promise<never>((_resolve, reject) => {
      rejectStartupAbort = reject
    })
    if (abortSignal?.aborted) {
      throw abortSignal.reason instanceof Error
        ? abortSignal.reason
        : new Error('Single-utterance recording was cancelled')
    }

    const [resolvedStream, , workletLoaded] = await Promise.race([
      Promise.all([streamPromise, resumeTask, workletReadyTask]),
      startupAbortPromise,
    ])
    rejectStartupAbort = undefined
    if (isCancelled() || abortSignal?.aborted) {
      throw abortSignal?.reason instanceof Error
        ? abortSignal.reason
        : new Error('Single-utterance recording was cancelled')
    }
    stream = resolvedStream
    sourceNode = ctx.createMediaStreamSource(stream)
    sinkNode = ctx.createGain()
    sinkNode.gain.value = 0
    if (workletLoaded) {
      try {
        const workletNode = new AudioWorkletNode(ctx, PTT_WORKLET_PROCESSOR, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          channelCount: 1,
          channelCountMode: 'explicit',
        })
        workletNode.port.onmessage = (event: MessageEvent) => {
          if (event.data instanceof ArrayBuffer) pushFrame(event.data)
          else if (event.data === 'flushed') workletFlushedWaiter?.()
        }
        workletPort = workletNode.port
        detachCaptureHandlers = () => {
          workletNode.port.onmessage = null
          try { workletNode.port.close() } catch { /* Port may already be closed. */ }
        }
        captureNode = workletNode
      } catch {
        captureNode = undefined
      }
    }
    if (captureNode === undefined) {
      /* oxlint-disable typescript/no-deprecated */
      const scriptNode = ctx.createScriptProcessor(4096, 1, 1)
      resampler = new Pcm16Resampler(ctx.sampleRate, pushFrame)
      scriptNode.onaudioprocess = (event) => {
        resampler?.push(event.inputBuffer.getChannelData(0))
      }
      detachCaptureHandlers = () => {
        scriptNode.onaudioprocess = null
      }
      captureNode = scriptNode
      /* oxlint-enable typescript/no-deprecated */
    }
    sourceNode.connect(captureNode)
    captureNode.connect(sinkNode)
    sinkNode.connect(ctx.destination)
    const maxMs = Math.max(1_000, Math.min(60_000, options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS))
    autoTimer = setTimeout(triggerAutoStop, maxMs)
  } catch (error) {
    captureState.cancelled = true
    captureState.stopped = true
    captureState.acceptingFrames = false
    rejectStartupAbort = undefined
    releaseHardware()
    await streamPromise.then((lateStream) => {
      stopStreamTracks(lateStream)
    }, () => {})
    throw error
  }

  return {
    async stop(): Promise<string> {
      if (captureState.stopped || captureState.cancelled) return ''
      captureState.stopped = true
      if (autoTimer !== undefined) {
        clearTimeout(autoTimer)
        autoTimer = undefined
      }
      resampler?.flushPartial()
      if (workletPort !== undefined) {
        const port = workletPort
        workletPort = undefined
        await new Promise<void>((resolve) => {
          let settled = false
          const done = (): void => {
            if (settled) return
            settled = true
            clearTimeout(flushTimer)
            if (workletFlushedWaiter === done) workletFlushedWaiter = undefined
            resolve()
          }
          const flushTimer = setTimeout(done, 50)
          workletFlushedWaiter = done
          try {
            port.postMessage('flush')
          } catch {
            done()
          }
        })
      }
      captureState.acceptingFrames = false
      releaseHardware()
      if (isCancelled() || totalBytes < 2) {
        chunks.length = 0
        totalBytes = 0
        return ''
      }
      const aligned = totalBytes - (totalBytes % 2)
      const combined = new Uint8Array(aligned)
      let offset = 0
      for (const chunk of chunks) {
        if (offset >= aligned) break
        const take = Math.min(chunk.byteLength, aligned - offset)
        combined.set(chunk.subarray(0, take), offset)
        offset += take
      }
      chunks.length = 0
      return uint8ArrayToBase64(combined)
    },
    cancel: cancelRecorder,
  }
}
