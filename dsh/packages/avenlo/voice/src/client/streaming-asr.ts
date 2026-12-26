import { isPlainRecord } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { LIVE_ASR_STREAM_ROUTE } from '../ids.js'
import {
  addWorkletModule,
  buildPcm16WorkletSource,
  closeAudioContext,
  closeSocketQuietly,
  createMonoWorkletNode,
  createScriptProcessorCapture,
  detachWorkletPort,
  disconnectAudioNode,
  linkAbortSignal,
  logAudioFallback,
  stopMediaStream,
} from './audio-utils.js'
import { rmsFromAnalyser, rmsFromPcm16 } from './levels.js'
import { captureMicrophone } from './microphone.js'

const DEFAULT_MAX_DURATION_MS = 45_000
const MAX_PCM_BYTES = 1_920_000
const RESUME_TIMEOUT_MS = 1_500
const MIC_ACQUIRE_TIMEOUT_MS = 15_000
const WS_CONNECT_TIMEOUT_MS = 8_000
const DEFAULT_FINISH_TIMEOUT_MS = 8_000
const MAX_SOCKET_BACKLOG_BYTES = 512_000

const STREAMING_ASR_PROCESSOR = 'avenlo-streaming-asr-capture'
const STREAMING_ASR_WORKLET_SOURCE = buildPcm16WorkletSource(STREAMING_ASR_PROCESSOR, { flushable: true })

/** Structured error raised when streaming ASR handshake or transport fails. */
export class StreamingAsrError extends Error {
  constructor(message: string, readonly code: string = 'ASR_STREAM_ERROR') {
    super(message)
    this.name = 'StreamingAsrError'
  }
}

/** Options controlling a real-time client streaming ASR session. */
export interface StreamingAsrOptions {
  /** Invoked whenever the server emits a new interim or committed transcript snapshot. */
  readonly onPartial?: (text: string) => void
  /** Invoked when recording reaches `maxDurationMs` or the 60s PCM byte ceiling. */
  readonly onAutoStop?: () => void
  /** Invoked on an unexpected mid-session WebSocket error after startup succeeded. */
  readonly onError?: (error: Error) => void
  /** Maximum recording length in milliseconds (default 45s, clamped to 1..60s). */
  readonly maxDurationMs?: number
  /** Optional abort signal cancelling startup or active capture immediately. */
  readonly signal?: AbortSignal
  /** Optional explicit microphone device identifier. */
  readonly deviceId?: string
  /** Optional streaming ASR WebSocket route (defaults to {@link LIVE_ASR_STREAM_ROUTE}). */
  readonly route?: string
  /** Optional finish response timeout in milliseconds (default 8s). */
  readonly finishTimeoutMs?: number
}

/** Live handle representing one active client streaming ASR capture session. */
export interface StreamingAsrSession {
  /** Flush trailing PCM16 samples, send `{ type: 'finish' }`, release hardware, and resolve the final transcript. */
  stop(): Promise<string>
  /** Immediately abort streaming, close WebSocket, and release microphone hardware. */
  cancel(): void
  /** Read current live microphone RMS amplitude in `[0, 1]`. */
  amplitude(): number
}

/**
 * Resolve the WebSocket URL for the shared Host streaming ASR endpoint (`LIVE_ASR_STREAM_ROUTE`).
 * @param route - Relative route or path (defaults to `plugins/avenlo-voice/asr-stream`).
 * @returns Validated `ws:` or `wss:` endpoint URL string.
 */
export function streamingAsrSocketUrl(route: string = LIVE_ASR_STREAM_ROUTE): string {
  const rawTransport: unknown = Reflect.get(globalThis, '__DSH_TRANSPORT__')
  const streamBaseUrl = isPlainRecord(rawTransport) && typeof rawTransport.streamBaseUrl === 'string'
    ? rawTransport.streamBaseUrl
    : undefined
  const base = streamBaseUrl
    ?? (typeof document !== 'undefined' && typeof document.baseURI === 'string' ? document.baseURI : undefined)
    ?? (typeof globalThis.location === 'object' && typeof globalThis.location.href === 'string'
      ? globalThis.location.href
      : undefined)
  if (!base) throw new StreamingAsrError('Streaming ASR base URL is unavailable.', 'WS_UNAVAILABLE')
  const reference = route.startsWith('/') && !route.startsWith('//') ? route.slice(1) : route
  const url = new URL(reference, base)
  if (url.protocol === 'https:') url.protocol = 'wss:'
  else if (url.protocol === 'http:') url.protocol = 'ws:'
  if (url.protocol !== 'wss:' && url.protocol !== 'ws:') {
    throw new StreamingAsrError('Unsupported streaming ASR endpoint protocol.', 'WS_UNAVAILABLE')
  }
  return url.toString()
}

async function acquireStream(deviceId: string | undefined, signal: AbortSignal): Promise<MediaStream> {
  if (!deviceId) return captureMicrophone(signal)
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new StreamingAsrError('Streaming ASR was cancelled.', 'CANCELLED')
  }
  const devices = (navigator as Partial<Navigator>).mediaDevices
  if (devices === undefined || typeof devices.getUserMedia !== 'function') {
    throw new StreamingAsrError('Microphone capture is unavailable.', 'MIC_UNAVAILABLE')
  }
  return new Promise<MediaStream>((resolve, reject) => {
    let settled = false
    const finish = (result: { readonly stream: MediaStream } | { readonly error: Error }): void => {
      if (settled) {
        if ('stream' in result) stopMediaStream(result.stream)
        return
      }
      settled = true
      globalThis.clearTimeout(timer)
      detachAbort()
      if ('stream' in result) resolve(result.stream)
      else reject(result.error)
    }
    const timer = globalThis.setTimeout(() => {
      finish({ error: new StreamingAsrError('Microphone permission timed out.', 'MIC_TIMEOUT') })
    }, MIC_ACQUIRE_TIMEOUT_MS)
    const detachAbort = linkAbortSignal(signal, () => {
      finish({
        error: signal.reason instanceof Error
          ? signal.reason
          : new StreamingAsrError('Streaming ASR was cancelled.', 'CANCELLED'),
      })
    })
    let rawRequest: Promise<MediaStream>
    try {
      rawRequest = devices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: { ideal: 1 },
          sampleRate: { ideal: 16_000 },
          deviceId: { exact: deviceId },
        },
        video: false,
      })
    } catch (error: unknown) {
      finish({ error: error instanceof Error ? error : new StreamingAsrError(String(error), 'MIC_UNAVAILABLE') })
      return
    }
    rawRequest.then(
      (stream) => { finish({ stream }) },
      (error: unknown) => {
        finish({ error: error instanceof Error ? error : new StreamingAsrError(String(error), 'MIC_UNAVAILABLE') })
      },
    )
  })
}

/**
 * Start a true full-streaming ASR session: opens microphone capture (`AudioWorklet` 40 ms 16 kHz
 * mono PCM16 with `ScriptProcessor` fallback) and the shared Host `/plugins/avenlo-voice/asr-stream`
 * WebSocket **in parallel**, streams PCM16 frames live while speaking, invokes `onPartial` in real
 * time, and resolves the final transcript immediately on `stop()`.
 * @param options - Partial transcript callback, duration limit, abort signal, and optional overrides.
 * @returns Active {@link StreamingAsrSession} handle.
 */
export async function startStreamingAsrSession(
  options: StreamingAsrOptions = {},
): Promise<StreamingAsrSession> {
  const abortSignal = options.signal
  if (abortSignal?.aborted) {
    throw abortSignal.reason instanceof Error
      ? abortSignal.reason
      : new StreamingAsrError('Streaming ASR was cancelled.', 'CANCELLED')
  }
  if (typeof WebSocket !== 'function') {
    throw new StreamingAsrError('WebSocket is unavailable in this environment.', 'WS_UNAVAILABLE')
  }

  const socketUrl = streamingAsrSocketUrl(options.route)
  const controller = new AbortController()
  const stoppedStreams = new WeakSet<MediaStream>()
  const state = {
    started: false,
    stopped: false,
    cancelled: false,
    hardwareReleased: false,
    acceptingFrames: true,
    autoTriggered: false,
    totalBytes: 0,
    latestTranscript: '',
    latestRms: 0,
  }

  let stream: MediaStream | undefined
  let socket: WebSocket | undefined
  let audioCtx: AudioContext | undefined
  let sourceNode: MediaStreamAudioSourceNode | undefined
  let analyserNode: AnalyserNode | undefined
  let analyserBuffer: Uint8Array<ArrayBuffer> | undefined
  let analyserFloatBuffer: Float32Array<ArrayBuffer> | undefined
  let captureNode: AudioNode | undefined
  let sinkNode: GainNode | undefined
  let flushFallbackCapture: (() => void) | undefined
  let workletPort: MessagePort | undefined
  let detachCaptureHandlers: (() => void) | undefined
  let detachSocketHandlers: (() => void) | undefined
  let detachExternalAbort: (() => void) | undefined
  let workletFlushedWaiter: (() => void) | undefined
  let stopPromise: Promise<string> | undefined
  let resolveDoneWaiter: ((text: string) => void) | undefined
  let rejectDoneWaiter: ((error: Error) => void) | undefined
  let rejectStartupAbort: ((error: Error) => void) | undefined
  let autoTimer: ReturnType<typeof setTimeout> | undefined
  let resumeTimer: ReturnType<typeof setTimeout> | undefined
  let connectTimer: ReturnType<typeof setTimeout> | undefined
  let finishTimer: ReturnType<typeof setTimeout> | undefined

  const stopStreamTracks = (target: MediaStream | undefined): void => {
    if (target === undefined || stoppedStreams.has(target)) return
    stoppedStreams.add(target)
    stopMediaStream(target)
  }

  const clearTimers = (): void => {
    if (autoTimer !== undefined) { clearTimeout(autoTimer); autoTimer = undefined }
    if (resumeTimer !== undefined) { clearTimeout(resumeTimer); resumeTimer = undefined }
    if (connectTimer !== undefined) { clearTimeout(connectTimer); connectTimer = undefined }
    if (finishTimer !== undefined) { clearTimeout(finishTimer); finishTimer = undefined }
  }

  const releaseHardware = (): void => {
    if (state.hardwareReleased) return
    state.hardwareReleased = true
    if (autoTimer !== undefined) { clearTimeout(autoTimer); autoTimer = undefined }
    if (resumeTimer !== undefined) { clearTimeout(resumeTimer); resumeTimer = undefined }
    detachExternalAbort?.()
    detachExternalAbort = undefined
    controller.abort()
    detachCaptureHandlers?.()
    detachCaptureHandlers = undefined
    workletPort = undefined
    disconnectAudioNode(sourceNode, 'Streaming ASR sourceNode disconnect skipped')
    disconnectAudioNode(analyserNode, 'Streaming ASR analyserNode disconnect skipped')
    disconnectAudioNode(captureNode, 'Streaming ASR captureNode disconnect skipped')
    disconnectAudioNode(sinkNode, 'Streaming ASR sinkNode disconnect skipped')
    analyserNode = undefined
    analyserBuffer = undefined
    analyserFloatBuffer = undefined
    state.latestRms = 0
    stopStreamTracks(stream)
    closeAudioContext(audioCtx, 'Streaming ASR AudioContext close skipped')
  }

  const closeSocketNow = (): void => {
    detachSocketHandlers?.()
    detachSocketHandlers = undefined
    closeSocketQuietly(socket, 'Streaming ASR socket close skipped', 1000)
    socket = undefined
  }

  const settleDone = (text: string): void => {
    if (finishTimer !== undefined) { clearTimeout(finishTimer); finishTimer = undefined }
    const resolve = resolveDoneWaiter
    resolveDoneWaiter = undefined
    rejectDoneWaiter = undefined
    closeSocketNow()
    resolve?.(text)
  }

  const failDone = (error: Error): void => {
    if (finishTimer !== undefined) { clearTimeout(finishTimer); finishTimer = undefined }
    const reject = rejectDoneWaiter
    resolveDoneWaiter = undefined
    rejectDoneWaiter = undefined
    closeSocketNow()
    reject?.(error)
  }

  const triggerAutoStop = (): void => {
    if (state.autoTriggered || state.stopped || state.cancelled) return
    state.autoTriggered = true
    options.onAutoStop?.()
  }

  const sendPcmFrame = (buffer: ArrayBuffer): void => {
    if (!state.acceptingFrames || state.cancelled || buffer.byteLength < 2) return
    const samples = new Int16Array(buffer, 0, Math.floor(buffer.byteLength / 2))
    state.latestRms = rmsFromPcm16(samples)
    if (state.totalBytes + buffer.byteLength > MAX_PCM_BYTES) {
      triggerAutoStop()
      return
    }
    state.totalBytes += buffer.byteLength
    const rawBuffered: unknown = socket === undefined ? undefined : Reflect.get(socket, 'bufferedAmount')
    const withinBacklog = typeof rawBuffered !== 'number' || rawBuffered <= MAX_SOCKET_BACKLOG_BYTES
    if (socket !== undefined && socket.readyState === WebSocket.OPEN && withinBacklog) {
      try {
        socket.send(buffer)
      } catch (error) {
        logAudioFallback('Streaming ASR frame send skipped', error)
      }
    }
  }

  const cancelSession = (): void => {
    if (state.cancelled) return
    state.cancelled = true
    state.stopped = true
    state.acceptingFrames = false
    clearTimers()
    const flushWaiter = workletFlushedWaiter
    workletFlushedWaiter = undefined
    flushWaiter?.()
    releaseHardware()
    settleDone('')
  }

  detachExternalAbort = linkAbortSignal(abortSignal, () => {
    const err = abortSignal?.reason instanceof Error
      ? abortSignal.reason
      : new StreamingAsrError('Streaming ASR was cancelled.', 'CANCELLED')
    cancelSession()
    rejectStartupAbort?.(err)
    rejectStartupAbort = undefined
  })

  // Open microphone + AudioContext/Worklet + streaming ASR WebSocket in parallel.
  const streamPromise = acquireStream(options.deviceId, controller.signal).then((resolved) => {
    stream = resolved
    if (state.cancelled || state.stopped) stopStreamTracks(resolved)
    return resolved
  })

  const wsReadyPromise = new Promise<void>((resolve, reject) => {
    let settled = false
    const settleOk = (): void => {
      if (settled) return
      settled = true
      if (connectTimer !== undefined) { clearTimeout(connectTimer); connectTimer = undefined }
      resolve()
    }
    const settleErr = (error: Error): void => {
      if (settled) return
      settled = true
      if (connectTimer !== undefined) { clearTimeout(connectTimer); connectTimer = undefined }
      reject(error)
    }

    let ws: WebSocket
    try {
      ws = new WebSocket(socketUrl)
    } catch (error) {
      settleErr(new StreamingAsrError(error instanceof Error ? error.message : 'Could not open streaming ASR socket.', 'WS_UNAVAILABLE'))
      return
    }
    ws.binaryType = 'arraybuffer'
    socket = ws

    connectTimer = setTimeout(() => {
      connectTimer = undefined
      settleErr(new StreamingAsrError('Streaming ASR connection timed out.', 'WS_TIMEOUT'))
    }, WS_CONNECT_TIMEOUT_MS)

    const onMessage = (event: MessageEvent): void => {
      if (state.cancelled || typeof event.data !== 'string') return
      let parsed: unknown
      try {
        parsed = JSON.parse(event.data)
      } catch {
        return
      }
      if (!isPlainRecord(parsed) || typeof parsed.type !== 'string') return
      switch (parsed.type) {
        case 'ready':
          settleOk()
          return
        case 'partial':
          if (typeof parsed.text === 'string') {
            state.latestTranscript = parsed.text
            if (!state.stopped) options.onPartial?.(parsed.text)
          }
          return
        case 'done': {
          const finalText = typeof parsed.text === 'string' ? parsed.text : state.latestTranscript
          state.latestTranscript = finalText
          settleDone(finalText.trim())
          return
        }
        case 'error': {
          const code = typeof parsed.code === 'string' && parsed.code.length > 0 ? parsed.code : 'ASR_STREAM_ERROR'
          const detail = typeof parsed.message === 'string' && parsed.message.length > 0 ? parsed.message : 'Streaming ASR failed.'
          const err = new StreamingAsrError(detail, code)
          if (!settled) {
            settleErr(err)
          } else if (rejectDoneWaiter !== undefined) {
            failDone(err)
          } else if (state.started && !state.stopped) {
            options.onError?.(err)
          }
          return
        }
        default:
          return
      }
    }

    const onError = (): void => {
      const err = new StreamingAsrError('Streaming ASR WebSocket connection failed.', 'WS_UNAVAILABLE')
      if (!settled) settleErr(err)
      else if (rejectDoneWaiter !== undefined) failDone(err)
      else if (state.started && !state.stopped) options.onError?.(err)
    }

    const onClose = (): void => {
      if (!settled) {
        settleErr(new StreamingAsrError('Streaming ASR WebSocket closed before ready.', 'WS_CLOSED'))
        return
      }
      if (resolveDoneWaiter !== undefined) {
        settleDone(state.latestTranscript.trim())
      }
    }

    ws.addEventListener('message', onMessage)
    ws.addEventListener('error', onError)
    ws.addEventListener('close', onClose)
    detachSocketHandlers = () => {
      ws.removeEventListener('message', onMessage)
      ws.removeEventListener('error', onError)
      ws.removeEventListener('close', onClose)
    }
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
          if (resumeTimer !== undefined) { clearTimeout(resumeTimer); resumeTimer = undefined }
          if (ctx.state === 'suspended') {
            const detail = failure instanceof Error ? failure.message : typeof failure === 'string' ? failure : ''
            reject(new StreamingAsrError(
              detail.length > 0 ? `AudioContext remained suspended: ${detail}` : 'AudioContext remained suspended.',
              'AUDIO_SUSPENDED',
            ))
            return
          }
          resolve()
        }
        resumeTimer = setTimeout(() => { settle() }, RESUME_TIMEOUT_MS)
        void ctx.resume().then(() => { settle() }, (error: unknown) => { settle(error) })
      })
      : Promise.resolve()

    const workletReadyTask = (async (): Promise<boolean> => {
      try {
        await addWorkletModule(ctx, STREAMING_ASR_WORKLET_SOURCE)
        return true
      } catch (error) {
        logAudioFallback('Streaming ASR AudioWorklet unavailable, falling back to ScriptProcessor', error)
        return false
      }
    })()

    const startupAbortPromise = new Promise<never>((_resolve, reject) => {
      rejectStartupAbort = reject
    })

    const [resolvedStream, , workletLoaded] = await Promise.race([
      Promise.all([streamPromise, resumeTask, workletReadyTask, wsReadyPromise]),
      startupAbortPromise,
    ])
    rejectStartupAbort = undefined
    if (state.cancelled || abortSignal?.aborted) {
      throw abortSignal?.reason instanceof Error
        ? abortSignal.reason
        : new StreamingAsrError('Streaming ASR was cancelled.', 'CANCELLED')
    }

    stream = resolvedStream
    sourceNode = ctx.createMediaStreamSource(stream)
    if (typeof ctx.createAnalyser === 'function') {
      try {
        const analyser = ctx.createAnalyser()
        analyser.fftSize = 256
        sourceNode.connect(analyser)
        analyserNode = analyser
        analyserBuffer = new Uint8Array(new ArrayBuffer(analyser.fftSize))
        analyserFloatBuffer = new Float32Array(new ArrayBuffer(analyser.fftSize * Float32Array.BYTES_PER_ELEMENT))
      } catch (error) {
        logAudioFallback('Streaming ASR analyser init skipped', error)
      }
    }

    sinkNode = ctx.createGain()
    sinkNode.gain.value = 0
    if (workletLoaded) {
      try {
        const workletNode = createMonoWorkletNode(ctx, STREAMING_ASR_PROCESSOR, (event: MessageEvent) => {
          if (event.data instanceof ArrayBuffer) sendPcmFrame(event.data)
          else if (event.data === 'flushed') workletFlushedWaiter?.()
        })
        workletPort = workletNode.port
        detachCaptureHandlers = () => {
          detachWorkletPort(workletNode.port, 'Streaming ASR worklet port close skipped')
        }
        captureNode = workletNode
      } catch (error) {
        logAudioFallback('Streaming ASR AudioWorkletNode setup fallback to ScriptProcessor', error)
        captureNode = undefined
      }
    }
    if (captureNode === undefined) {
      const fallback = createScriptProcessorCapture(ctx, sendPcmFrame)
      flushFallbackCapture = fallback.flushPartial
      detachCaptureHandlers = fallback.detach
      captureNode = fallback.node
    }
    sourceNode.connect(captureNode)
    captureNode.connect(sinkNode)
    sinkNode.connect(ctx.destination)
    state.started = true

    const maxMs = Math.max(1_000, Math.min(60_000, options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS))
    autoTimer = setTimeout(triggerAutoStop, maxMs)
  } catch (error) {
    state.cancelled = true
    state.stopped = true
    state.acceptingFrames = false
    rejectStartupAbort = undefined
    clearTimers()
    releaseHardware()
    closeSocketNow()
    await streamPromise.then(
      (lateStream) => { stopStreamTracks(lateStream) },
      (streamErr: unknown) => { logAudioFallback('Streaming ASR late stream acquire failed during abort', streamErr) },
    )
    throw error
  }

  return {
    stop(): Promise<string> {
      if (stopPromise !== undefined) return stopPromise
      if (state.cancelled) return Promise.resolve('')
      state.stopped = true
      if (autoTimer !== undefined) { clearTimeout(autoTimer); autoTimer = undefined }
      stopPromise = (async (): Promise<string> => {
        flushFallbackCapture?.()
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
              logAudioFallback('Streaming ASR worklet flush skipped', error)
              done()
            }
          })
        }
        state.acceptingFrames = false
        releaseHardware()
        if (state.cancelled) {
          closeSocketNow()
          return ''
        }
        const activeSocket = socket
        if (activeSocket === undefined || activeSocket.readyState !== WebSocket.OPEN) {
          closeSocketNow()
          return state.latestTranscript.trim()
        }
        return await new Promise<string>((resolve, reject) => {
          resolveDoneWaiter = resolve
          rejectDoneWaiter = reject
          finishTimer = setTimeout(() => {
            finishTimer = undefined
            settleDone(state.latestTranscript.trim())
          }, options.finishTimeoutMs ?? DEFAULT_FINISH_TIMEOUT_MS)
          try {
            activeSocket.send(JSON.stringify({ type: 'finish' }))
          } catch (error) {
            failDone(error instanceof Error ? error : new StreamingAsrError(String(error), 'WS_SEND_FAILED'))
          }
        })
      })()
      return stopPromise
    },
    cancel: cancelSession,
    amplitude(): number {
      if (state.stopped || state.cancelled) return 0
      if (analyserNode !== undefined && analyserBuffer !== undefined) {
        try {
          if (typeof analyserNode.getFloatTimeDomainData === 'function') {
            if (analyserFloatBuffer === undefined || analyserFloatBuffer.length !== analyserNode.fftSize) {
              analyserFloatBuffer = new Float32Array(new ArrayBuffer(analyserNode.fftSize * Float32Array.BYTES_PER_ELEMENT))
            }
            analyserNode.getFloatTimeDomainData(analyserFloatBuffer)
            let sum = 0
            for (let i = 0; i < analyserFloatBuffer.length; i += 1) {
              const sample = analyserFloatBuffer[i] ?? 0
              sum += sample * sample
            }
            return Math.min(1, Math.sqrt(sum / analyserFloatBuffer.length))
          }
          if (typeof analyserNode.getByteTimeDomainData === 'function') {
            return rmsFromAnalyser(analyserNode, analyserBuffer)
          }
        } catch (error) {
          logAudioFallback('Streaming ASR analyser amplitude fallback', error)
        }
      }
      return state.latestRms
    },
  }
}
