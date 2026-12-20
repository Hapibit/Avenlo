import {
  addWorkletModule,
  buildPcm16WorkletSource,
  closeAudioContext,
  createMonoWorkletNode,
  detachWorkletPort,
  disconnectAudioNode,
  linkAbortSignal,
  logAudioFallback,
  Pcm16CaptureResampler,
  stopMediaStream,
} from './audio-utils.js'
import { arrayBufferToBase64 } from './builtin-whale-voice.js'
import { captureMicrophone } from './microphone.js'

const DEFAULT_MAX_DURATION_MS = 45_000
const MAX_PCM_BYTES = 1_920_000
const RESUME_TIMEOUT_MS = 1_500

const PTT_WORKLET_PROCESSOR = 'avenlo-pet-ptt-capture'
const PTT_WORKLET_SOURCE = buildPcm16WorkletSource(PTT_WORKLET_PROCESSOR, { flushable: true })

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
  let resampler: Pcm16CaptureResampler | undefined
  let autoTimer: ReturnType<typeof setTimeout> | undefined
  let resumeTimer: ReturnType<typeof setTimeout> | undefined
  let audioCtx: AudioContext | undefined
  let sourceNode: MediaStreamAudioSourceNode | undefined
  let captureNode: AudioNode | undefined
  let sinkNode: GainNode | undefined
  let workletPort: MessagePort | undefined
  let detachCaptureHandlers: (() => void) | undefined
  let detachExternalAbort: (() => void) | undefined
  let workletFlushedWaiter: (() => void) | undefined
  let rejectStartupAbort: ((error: Error) => void) | undefined

  const stopStreamTracks = (target: MediaStream | undefined): void => {
    if (target === undefined || stoppedStreams.has(target)) return
    stoppedStreams.add(target)
    stopMediaStream(target)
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
    detachExternalAbort?.()
    detachExternalAbort = undefined
    controller.abort()
    detachCaptureHandlers?.()
    detachCaptureHandlers = undefined
    workletPort = undefined
    disconnectAudioNode(sourceNode, 'PTT sourceNode disconnect skipped')
    disconnectAudioNode(captureNode, 'PTT captureNode disconnect skipped')
    disconnectAudioNode(sinkNode, 'PTT sinkNode disconnect skipped')
    stopStreamTracks(stream)
    closeAudioContext(audioCtx, 'PTT AudioContext close skipped')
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

  detachExternalAbort = linkAbortSignal(abortSignal, () => {
    const err = abortSignal?.reason instanceof Error
      ? abortSignal.reason
      : new Error('Single-utterance recording was cancelled')
    cancelRecorder()
    rejectStartupAbort?.(err)
    rejectStartupAbort = undefined
  })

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
    const workletReadyTask = (async (): Promise<boolean> => {
      try {
        await addWorkletModule(ctx, PTT_WORKLET_SOURCE)
        return true
      } catch (error) {
        logAudioFallback('PTT AudioWorklet unavailable, falling back to ScriptProcessor', error)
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
        const workletNode = createMonoWorkletNode(ctx, PTT_WORKLET_PROCESSOR, (event: MessageEvent) => {
          if (event.data instanceof ArrayBuffer) pushFrame(event.data)
          else if (event.data === 'flushed') workletFlushedWaiter?.()
        })
        workletPort = workletNode.port
        detachCaptureHandlers = () => {
          detachWorkletPort(workletNode.port, 'PTT worklet port close skipped')
        }
        captureNode = workletNode
      } catch (error) {
        logAudioFallback('PTT AudioWorkletNode setup fallback to ScriptProcessor', error)
        captureNode = undefined
      }
    }
    if (captureNode === undefined) {
      /* oxlint-disable typescript/no-deprecated -- Legacy Web Audio fallback when AudioWorklet is unavailable. */
      const scriptNode = ctx.createScriptProcessor(4096, 1, 1)
      resampler = new Pcm16CaptureResampler(ctx.sampleRate, pushFrame)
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
    }, (streamErr: unknown) => {
      logAudioFallback('PTT late stream acquire failed during abort', streamErr)
    })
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
          } catch (error) {
            logAudioFallback('PTT worklet flush message skipped', error)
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
      return arrayBufferToBase64(combined.buffer)
    },
    cancel: cancelRecorder,
  }
}
