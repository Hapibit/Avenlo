/**
 * Full-streaming 16 kHz mono PCM16 WebSocket ASR recorder (`plugins/avenlo-voice/asr-stream`)
 * and non-blocking cached voice-settings readiness gate for instant 0ms Pet PTT mic open.
 */
import { isPlainRecord } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import {
  reportOptionalBridgeFailure,
  type PetStreamingSpeechOptions,
  type PetStreamingSpeechRecorder,
} from './desktop-bridge-types.ts'

/** Document-relative WebSocket endpoint for streaming Pet PTT speech recognition. */
export const PET_ASR_STREAM_ROUTE = 'plugins/avenlo-voice/asr-stream'

/** Document-relative HTTP endpoint for cached voice settings readiness checks. */
export const PET_VOICE_SETTINGS_ROUTE = 'plugins/avenlo-voice/settings'

const TARGET_SAMPLE_RATE = 16_000
const FRAME_SAMPLES = 640
const MAX_QUEUED_FRAMES = 250
const DEFAULT_MAX_DURATION_MS = 45_000
const HANDSHAKE_TIMEOUT_MS = 2_500
const FINISH_TIMEOUT_MS = 10_000
const RESUME_TIMEOUT_MS = 1_500
const SETTINGS_FETCH_TIMEOUT_MS = 2_000
const SETTINGS_STALE_MS = 30_000
const WORKLET_PROCESSOR_NAME = 'avenlo-pet-asr-stream-capture'

/** Typed error signaling that streaming ASR WebSocket is unavailable and caller should fall back to batch PTT. */
export class AsrStreamUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AsrStreamUnavailableError'
  }
}

type VoiceSettingsReadiness = 'unknown' | 'ready' | 'missing-key'

/** Non-blocking voice settings readiness cache preventing 2000ms blocking fetches on PTT press. */
export interface VoiceSettingsReadinessCache {
  prefetch(): void
  ensureReady(signal?: AbortSignal): Promise<void>
  dispose(): void
}

/**
 * Resolve the voice settings readiness URL against `document.baseURI`, returning `undefined`
 * outside HTTP(S) or packaged Electron (`dsh-app://app/`) document environments so
 * non-document/jsdom harnesses never trigger `ERR_INVALID_URL`.
 * @param route - Document-relative settings path (defaults to `plugins/avenlo-voice/settings`).
 * @returns Resolved `http://`, `https://`, or `dsh-app://app/` URL string, or `undefined` when unavailable.
 */
export function resolveVoiceSettingsUrl(route: string = PET_VOICE_SETTINGS_ROUTE): string | undefined {
  if (typeof globalThis.fetch !== 'function') return undefined
  const base = typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI.length > 0
    ? document.baseURI
    : undefined
  if (base === undefined) return undefined
  let url: URL
  try {
    url = new URL(route, base)
  } catch {
    return undefined
  }
  const allowedOrigin = url.protocol === 'http:'
    || url.protocol === 'https:'
    || (url.protocol === 'dsh-app:' && url.hostname === 'app')
  if (!allowedOrigin) return undefined
  return url.toString()
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function createVoiceSettingsCancelError(signal: AbortSignal | undefined): Error {
  return signal?.reason instanceof Error ? signal.reason : new Error('Voice settings check cancelled')
}

async function awaitWithCallerSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  disposeSignal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted === true) throw createVoiceSettingsCancelError(signal)
  if (disposeSignal?.aborted === true) throw createVoiceSettingsCancelError(signal)
  if (signal === undefined && disposeSignal === undefined) return await promise
  let onCallerAbort: (() => void) | undefined
  let onDisposeAbort: (() => void) | undefined
  const abortPromise = new Promise<never>((_resolve, reject) => {
    if (signal !== undefined) {
      onCallerAbort = () => { reject(createVoiceSettingsCancelError(signal)) }
      signal.addEventListener('abort', onCallerAbort, { once: true })
    }
    if (disposeSignal !== undefined) {
      onDisposeAbort = () => { reject(createVoiceSettingsCancelError(signal)) }
      disposeSignal.addEventListener('abort', onDisposeAbort, { once: true })
    }
  })
  try {
    return await Promise.race([promise, abortPromise])
  } finally {
    if (signal !== undefined && onCallerAbort !== undefined) {
      signal.removeEventListener('abort', onCallerAbort)
    }
    if (disposeSignal !== undefined && onDisposeAbort !== undefined) {
      disposeSignal.removeEventListener('abort', onDisposeAbort)
    }
  }
}

/**
 * Create a cached voice settings readiness tracker that refreshes asynchronously in the background
 * so Pet PTT opens the microphone in 0ms without blocking on `plugins/avenlo-voice/settings`.
 * @param missingKeyMessage - Localized error text thrown when voice API key is confirmed missing.
 * @returns Cache controller with background prefetch, fast readiness check, and unmount cleanup.
 */
export function createVoiceSettingsReadinessCache(
  missingKeyMessage: () => string,
): VoiceSettingsReadinessCache {
  const disposeAbort = new AbortController()
  const cache = {
    status: 'unknown' as VoiceSettingsReadiness,
    lastCheckedAt: 0,
    reportedMissingSinceLastCheck: false,
    inFlight: undefined as Promise<VoiceSettingsReadiness> | undefined,
    activeAbort: undefined as AbortController | undefined,
    disposed: false,
  }
  const isDisposed = (): boolean => cache.disposed

  const refresh = (
    externalSignal?: AbortSignal,
    disposeSignal?: AbortSignal,
  ): Promise<VoiceSettingsReadiness> => {
    const settingsUrl = resolveVoiceSettingsUrl()
    if (isDisposed() || settingsUrl === undefined) {
      return isSignalAborted(externalSignal) || disposeSignal?.aborted === true
        ? Promise.reject(createVoiceSettingsCancelError(externalSignal))
        : Promise.resolve(cache.status)
    }
    if (cache.inFlight !== undefined) {
      return awaitWithCallerSignal(cache.inFlight, externalSignal, disposeSignal)
    }
    const checkAbort = new AbortController()
    cache.activeAbort = checkAbort
    const timer = setTimeout(() => { checkAbort.abort() }, SETTINGS_FETCH_TIMEOUT_MS)
    const runFetch = async (): Promise<VoiceSettingsReadiness> => {
      try {
        const res = await fetch(settingsUrl, {
          credentials: 'same-origin',
          signal: checkAbort.signal,
        })
        if (isDisposed()) return cache.status
        if (res.ok) {
          const data: unknown = await res.json()
          if (isDisposed()) return cache.status
          if (
            isPlainRecord(data)
            && data.ready !== true
            && data.hasKey === false
          ) {
            cache.status = 'missing-key'
          } else {
            cache.status = 'ready'
          }
          cache.reportedMissingSinceLastCheck = false
          cache.lastCheckedAt = Date.now()
        }
      } catch (error) {
        reportOptionalBridgeFailure(
          'voice settings readiness refresh skipped',
          error,
          checkAbort.signal.aborted ? checkAbort.signal : undefined,
        )
      } finally {
        clearTimeout(timer)
        if (cache.activeAbort === checkAbort) cache.activeAbort = undefined
        if (cache.inFlight === task) cache.inFlight = undefined
      }
      return cache.status
    }
    const task = runFetch()
    cache.inFlight = task
    return awaitWithCallerSignal(task, externalSignal, disposeSignal)
  }

  return {
    prefetch() {
      void refresh()
    },
    async ensureReady(signal?: AbortSignal): Promise<void> {
      if (isSignalAborted(signal) || isDisposed()) {
        throw createVoiceSettingsCancelError(signal)
      }
      if (cache.status === 'missing-key') {
        if (!cache.reportedMissingSinceLastCheck) {
          cache.reportedMissingSinceLastCheck = true
          throw new Error(missingKeyMessage())
        }
        const nextStatus = await refresh(signal, disposeAbort.signal)
        if (isSignalAborted(signal) || isDisposed()) {
          throw createVoiceSettingsCancelError(signal)
        }
        if (nextStatus === 'missing-key') {
          throw new Error(missingKeyMessage())
        }
        return
      }
      if (cache.status === 'unknown' || Date.now() - cache.lastCheckedAt >= SETTINGS_STALE_MS) {
        void refresh()
      }
    },
    dispose() {
      if (cache.disposed) return
      cache.disposed = true
      disposeAbort.abort()
      cache.activeAbort?.abort()
      cache.activeAbort = undefined
      cache.inFlight = undefined
    },
  }
}

/**
 * Resolve the streaming ASR WebSocket URL from `__DSH_TRANSPORT__.streamBaseUrl ?? document.baseURI`.
 * @param route - Document-relative streaming ASR path (defaults to `plugins/avenlo-voice/asr-stream`).
 * @returns `ws://` or `wss://` URL string, or `undefined` if no valid HTTP(S)/WS(S) base is available.
 */
export function resolvePetAsrStreamUrl(route: string = PET_ASR_STREAM_ROUTE): string | undefined {
  const rawTransport: unknown = Reflect.get(globalThis, '__DSH_TRANSPORT__')
  const streamBaseUrl = isPlainRecord(rawTransport) && typeof rawTransport.streamBaseUrl === 'string'
    ? rawTransport.streamBaseUrl
    : undefined
  const fallbackBase = typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI.length > 0
    ? document.baseURI
    : undefined
  const base = streamBaseUrl ?? fallbackBase
  if (base === undefined) return undefined
  let url: URL
  try {
    const reference = route.startsWith('/') && !route.startsWith('//') ? route.slice(1) : route
    url = new URL(reference, base)
  } catch {
    return undefined
  }
  if (url.protocol === 'https:') url.protocol = 'wss:'
  else if (url.protocol === 'http:') url.protocol = 'ws:'
  if (url.protocol !== 'wss:' && url.protocol !== 'ws:') return undefined
  return url.toString()
}

function buildWorkletSource(): string {
  return `
class PetAsrPcm16Processor extends AudioWorkletProcessor {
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
    for (let i = 0; i < channel.length; i += 1) {
      const sample = channel[i]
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
registerProcessor('${WORKLET_PROCESSOR_NAME}', PetAsrPcm16Processor)
`
}

class MonoPcm16Resampler {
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

function stopTracks(stream: MediaStream | undefined): void {
  if (stream === undefined) return
  for (const track of stream.getTracks()) {
    try {
      track.stop()
    } catch (error) {
      reportOptionalBridgeFailure('asr-stream track stop skipped', error)
    }
  }
}

function disconnectQuietly(node: { disconnect(): void } | undefined): void {
  if (node === undefined) return
  try {
    node.disconnect()
  } catch (error) {
    reportOptionalBridgeFailure('asr-stream AudioNode disconnect skipped', error)
  }
}

function closeSocketQuietly(socket: WebSocket | undefined): void {
  if (socket === undefined) return
  try {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close()
    }
  } catch (error) {
    reportOptionalBridgeFailure('asr-stream WebSocket close skipped', error)
  }
}

/**
 * Start a full-streaming 16 kHz mono PCM16 WebSocket ASR capture session against `plugins/avenlo-voice/asr-stream`.
 * Throws {@link AsrStreamUnavailableError} when WebSocket or media capture APIs are unavailable or handshake fails,
 * enabling transparent fallback to batch `recordSpeech` + `remote.transcribeSpeech`.
 */
export async function startPetAsrStreamRecorder(
  options: PetStreamingSpeechOptions = {},
): Promise<PetStreamingSpeechRecorder> {
  const abortSignal = options.signal
  if (abortSignal?.aborted === true) {
    throw abortSignal.reason instanceof Error ? abortSignal.reason : new Error('Streaming ASR recording cancelled')
  }
  const wsUrl = resolvePetAsrStreamUrl()
  if (wsUrl === undefined || typeof WebSocket !== 'function' || typeof AudioContext !== 'function') {
    throw new AsrStreamUnavailableError('Streaming ASR transport unavailable')
  }
  const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined
  if (mediaDevices === undefined || typeof mediaDevices.getUserMedia !== 'function') {
    throw new AsrStreamUnavailableError('Streaming ASR microphone API unavailable')
  }

  let socket: WebSocket | undefined
  let stream: MediaStream | undefined
  let audioCtx: AudioContext | undefined
  let sourceNode: MediaStreamAudioSourceNode | undefined
  let captureNode: AudioNode | undefined
  let sinkNode: GainNode | undefined
  let workletPort: MessagePort | undefined
  let resampler: MonoPcm16Resampler | undefined
  let detachCapture: (() => void) | undefined
  let workletFlushWaiter: (() => void) | undefined
  let autoTimer: ReturnType<typeof setTimeout> | undefined
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined
  let finishTimer: ReturnType<typeof setTimeout> | undefined

  const state = {
    ready: false,
    stopped: false,
    cancelled: false,
    hardwareReleased: false,
    autoTriggered: false,
  }
  const isCancelled = (): boolean => state.cancelled
  const reportStreamOptionalFailure = (scope: string, error: unknown): void => {
    if (state.cancelled || (error instanceof Error && error.name === 'AbortError')) return
    reportOptionalBridgeFailure(scope, error, abortSignal)
  }
  const queuedFrames: ArrayBuffer[] = []
  let serverDoneText: string | undefined
  let serverError: Error | undefined
  const socketListeners: { detach?: () => void } = {}
  let settleReady: ((err?: Error) => void) | undefined
  let settleFinish: ((result: { ok: true; text: string } | { ok: false; error: Error }) => void) | undefined

  const releaseAudioHardware = (): void => {
    if (state.hardwareReleased) return
    state.hardwareReleased = true
    if (autoTimer !== undefined) { clearTimeout(autoTimer); autoTimer = undefined }
    detachCapture?.()
    detachCapture = undefined
    workletPort = undefined
    disconnectQuietly(sourceNode)
    disconnectQuietly(captureNode)
    disconnectQuietly(sinkNode)
    stopTracks(stream)
    if (audioCtx !== undefined && audioCtx.state !== 'closed') {
      void Promise.resolve(audioCtx.close()).catch((error: unknown) => {
        reportStreamOptionalFailure('asr-stream AudioContext close skipped', error)
      })
    }
  }

  const sendBinaryFrame = (frame: ArrayBuffer): void => {
    if (state.cancelled || frame.byteLength === 0) return
    if (state.ready && socket !== undefined && socket.readyState === WebSocket.OPEN) {
      try {
        socket.send(frame)
      } catch (error) {
        reportOptionalBridgeFailure('asr-stream binary frame send skipped', error)
      }
      return
    }
    if (queuedFrames.length < MAX_QUEUED_FRAMES) {
      queuedFrames.push(frame)
    }
  }

  const flushQueuedFrames = (): void => {
    if (!state.ready || socket === undefined || socket.readyState !== WebSocket.OPEN) return
    while (queuedFrames.length > 0) {
      const next = queuedFrames.shift()
      if (next !== undefined) {
        try { socket.send(next) } catch { break }
      }
    }
  }

  const cancel = (): void => {
    if (state.cancelled) return
    state.cancelled = true
    state.stopped = true
    if (handshakeTimer !== undefined) { clearTimeout(handshakeTimer); handshakeTimer = undefined }
    if (finishTimer !== undefined) { clearTimeout(finishTimer); finishTimer = undefined }
    queuedFrames.length = 0
    const waiter = workletFlushWaiter
    workletFlushWaiter = undefined
    waiter?.()
    releaseAudioHardware()
    socketListeners.detach?.()
    closeSocketQuietly(socket)
    const readyCb = settleReady
    settleReady = undefined
    readyCb?.(new Error('Streaming ASR recording cancelled'))
    const finishCb = settleFinish
    settleFinish = undefined
    finishCb?.({ ok: false, error: new Error('Streaming ASR recording cancelled') })
  }

  const onAbort = (): void => { cancel() }
  abortSignal?.addEventListener('abort', onAbort, { once: true })

  const readyPromise = new Promise<void>((resolve, reject) => {
    let done = false
    settleReady = (err?: Error) => {
      if (done) return
      done = true
      if (handshakeTimer !== undefined) { clearTimeout(handshakeTimer); handshakeTimer = undefined }
      if (err !== undefined) reject(err)
      else resolve()
    }
    handshakeTimer = setTimeout(() => {
      settleReady?.(new AsrStreamUnavailableError('ASR stream ready handshake timed out'))
    }, HANDSHAKE_TIMEOUT_MS)
  })
  void readyPromise.catch((error: unknown) => {
    if (error instanceof AsrStreamUnavailableError) return
    reportStreamOptionalFailure('asr-stream ready handshake rejected', error)
  })

  try {
    socket = new WebSocket(wsUrl)
    socket.binaryType = 'arraybuffer'
  } catch (error) {
    abortSignal?.removeEventListener('abort', onAbort)
    cancel()
    throw new AsrStreamUnavailableError(error instanceof Error ? error.message : 'WebSocket open failed')
  }

  const activeSocket = socket
  const onSocketMessage = (event: MessageEvent): void => {
    if (state.cancelled || typeof event.data !== 'string') return
    let parsed: unknown
    try { parsed = JSON.parse(event.data) } catch { return }
    if (!isPlainRecord(parsed) || typeof parsed.type !== 'string') return
    if (parsed.type === 'ready') {
      state.ready = true
      flushQueuedFrames()
      settleReady?.()
      return
    }
    if (parsed.type === 'partial') {
      if (!state.stopped && typeof parsed.text === 'string' && parsed.text.trim().length > 0) {
        options.onPartial?.(parsed.text.trim())
      }
      return
    }
    if (parsed.type === 'done') {
      const text = typeof parsed.text === 'string' ? parsed.text.trim() : ''
      serverDoneText = text
      const finishCb = settleFinish
      settleFinish = undefined
      finishCb?.({ ok: true, text })
      return
    }
    if (parsed.type === 'error') {
      const detail = typeof parsed.message === 'string' && parsed.message.trim().length > 0
        ? parsed.message.trim()
        : (typeof parsed.error === 'string' && parsed.error.trim().length > 0 ? parsed.error.trim() : 'Streaming ASR error')
      if (!state.ready) {
        settleReady?.(new AsrStreamUnavailableError(detail))
      } else {
        const err = new Error(detail)
        serverError = err
        const finishCb = settleFinish
        settleFinish = undefined
        finishCb?.({ ok: false, error: err })
      }
    }
  }
  const onSocketError = (): void => {
    if (!state.ready) {
      settleReady?.(new AsrStreamUnavailableError('ASR stream WebSocket error'))
    } else if (settleFinish !== undefined) {
      const finishCb = settleFinish
      settleFinish = undefined
      finishCb({ ok: false, error: new Error('语音识别连接中断，请稍后重试~') })
    } else if (state.stopped && serverDoneText === undefined) {
      serverError ??= new Error('语音识别连接中断，请稍后重试~')
    }
  }
  const onSocketClose = (): void => {
    if (!state.ready) {
      settleReady?.(new AsrStreamUnavailableError('ASR stream WebSocket closed before ready'))
    } else if (settleFinish !== undefined) {
      const finishCb = settleFinish
      settleFinish = undefined
      finishCb({ ok: false, error: new Error('语音识别连接已关闭，请稍后重试~') })
    } else if (state.stopped && serverDoneText === undefined) {
      serverError ??= new Error('语音识别连接已关闭，请稍后重试~')
    }
  }
  activeSocket.addEventListener('message', onSocketMessage)
  activeSocket.addEventListener('error', onSocketError)
  activeSocket.addEventListener('close', onSocketClose)
  socketListeners.detach = () => {
    activeSocket.removeEventListener('message', onSocketMessage)
    activeSocket.removeEventListener('error', onSocketError)
    activeSocket.removeEventListener('close', onSocketClose)
  }

  let streamPromise: Promise<MediaStream> | undefined
  try {
    streamPromise = mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    }).then((resolved) => {
      stream = resolved
      if (state.cancelled || state.stopped) stopTracks(resolved)
      return resolved
    })
    audioCtx = new AudioContext()
    const ctx = audioCtx
    const resumeTask = ctx.state === 'suspended'
      ? new Promise<void>((resolve, reject) => {
        let settled = false
        const done = (err?: unknown): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (ctx.state === 'suspended') {
            reject(err instanceof Error ? err : new Error('AudioContext remained suspended'))
            return
          }
          resolve()
        }
        const timer = setTimeout(() => { done() }, RESUME_TIMEOUT_MS)
        void ctx.resume().then(() => { done() }, done)
      })
      : Promise.resolve()

    const workletTask = (async (): Promise<boolean> => {
      const worklet: unknown = Reflect.get(ctx, 'audioWorklet')
      if (
        typeof worklet !== 'object'
        || worklet === null
        || typeof Reflect.get(worklet, 'addModule') !== 'function'
        || typeof AudioWorkletNode !== 'function'
        || typeof URL.createObjectURL !== 'function'
      ) {
        return false
      }
      const url = URL.createObjectURL(new Blob([buildWorkletSource()], { type: 'text/javascript' }))
      try {
        await (worklet as AudioWorklet).addModule(url)
        return true
      } catch (error) {
        reportOptionalBridgeFailure('asr-stream AudioWorklet addModule fallback', error)
        return false
      } finally {
        URL.revokeObjectURL(url)
      }
    })()

    const [resolvedStream, , workletLoaded] = await Promise.all([
      streamPromise,
      resumeTask,
      workletTask,
      readyPromise,
    ])
    if (state.cancelled || isSignalAborted(abortSignal)) {
      throw abortSignal?.reason instanceof Error ? abortSignal.reason : new Error('Streaming ASR recording cancelled')
    }

    stream = resolvedStream
    sourceNode = ctx.createMediaStreamSource(resolvedStream)
    sinkNode = ctx.createGain()
    sinkNode.gain.value = 0

    if (workletLoaded) {
      try {
        const node = new AudioWorkletNode(ctx, WORKLET_PROCESSOR_NAME, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          channelCount: 1,
          channelCountMode: 'explicit',
        })
        node.port.onmessage = (event: MessageEvent) => {
          if (event.data instanceof ArrayBuffer) sendBinaryFrame(event.data)
          else if (event.data === 'flushed') workletFlushWaiter?.()
        }
        workletPort = node.port
        detachCapture = () => {
          node.port.onmessage = null
          if (typeof node.port.close === 'function') {
            try {
              node.port.close()
            } catch (error) {
              reportOptionalBridgeFailure('asr-stream worklet port close skipped', error)
            }
          }
        }
        captureNode = node
      } catch (error) {
        reportOptionalBridgeFailure('asr-stream AudioWorkletNode fallback', error)
        captureNode = undefined
      }
    }

    if (captureNode === undefined) {
      /* oxlint-disable typescript/no-deprecated -- Legacy Web Audio fallback when AudioWorklet is unavailable. */
      const scriptNode = ctx.createScriptProcessor(2048, 1, 1)
      resampler = new MonoPcm16Resampler(ctx.sampleRate, sendBinaryFrame)
      scriptNode.onaudioprocess = (event) => {
        resampler?.push(event.inputBuffer.getChannelData(0))
      }
      detachCapture = () => { scriptNode.onaudioprocess = null }
      captureNode = scriptNode
      /* oxlint-enable typescript/no-deprecated */
    }

    sourceNode.connect(captureNode)
    captureNode.connect(sinkNode)
    sinkNode.connect(ctx.destination)
    flushQueuedFrames()

    const maxMs = Math.max(1_000, Math.min(60_000, options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS))
    autoTimer = setTimeout(() => {
      if (state.autoTriggered || state.stopped || state.cancelled) return
      state.autoTriggered = true
      options.onAutoStop?.()
    }, maxMs)
  } catch (error) {
    abortSignal?.removeEventListener('abort', onAbort)
    cancel()
    void streamPromise?.catch((streamError: unknown) => {
      reportStreamOptionalFailure('asr-stream microphone capture rejected after startup failure', streamError)
    })
    throw error
  }

  let finishPromise: Promise<string> | undefined

  return {
    finish(): Promise<string> {
      if (finishPromise !== undefined) return finishPromise
      if (state.stopped || state.cancelled) return Promise.resolve('')
      state.stopped = true
      finishPromise = (async (): Promise<string> => {
        if (autoTimer !== undefined) { clearTimeout(autoTimer); autoTimer = undefined }
        resampler?.flushPartial()
        if (workletPort !== undefined) {
          const port = workletPort
          workletPort = undefined
          await new Promise<void>((resolve) => {
            let settled = false
            const done = (): void => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              if (workletFlushWaiter === done) workletFlushWaiter = undefined
              resolve()
            }
            const timer = setTimeout(done, 50)
            workletFlushWaiter = done
            try { port.postMessage('flush') } catch { done() }
          })
        }
        releaseAudioHardware()
        if (isCancelled()) return ''
        try {
          if (serverError !== undefined) throw serverError
          if (serverDoneText !== undefined) return serverDoneText
          return await new Promise<string>((resolve, reject) => {
            settleFinish = (outcome) => {
              if (finishTimer !== undefined) { clearTimeout(finishTimer); finishTimer = undefined }
              if (outcome.ok) resolve(outcome.text)
              else reject(outcome.error)
            }
            finishTimer = setTimeout(() => {
              const cb = settleFinish
              settleFinish = undefined
              cb?.({ ok: false, error: new Error('语音识别超时，请稍后重试~') })
            }, FINISH_TIMEOUT_MS)
            if (activeSocket.readyState !== WebSocket.OPEN) {
              const cb = settleFinish
              settleFinish = undefined
              cb({ ok: false, error: new Error('语音识别连接已关闭，请稍后重试~') })
              return
            }
            activeSocket.send(JSON.stringify({ type: 'finish' }))
          })
        } finally {
          abortSignal?.removeEventListener('abort', onAbort)
          socketListeners.detach?.()
          closeSocketQuietly(activeSocket)
        }
      })()
      return finishPromise
    },
    cancel() {
      abortSignal?.removeEventListener('abort', onAbort)
      cancel()
    },
  }
}
