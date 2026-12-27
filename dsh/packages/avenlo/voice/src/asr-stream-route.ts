import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { WebSocketServer, type RawData, type WebSocket } from 'ws'
import { createAliyunAsr, type AliyunAsrEvents } from './aliyun/asr.js'
import { rawDataToString } from './aliyun/client-wire-helpers.js'
import { audioBuffer, joinVoiceSegments } from './controller-helpers.js'
import { LiveVoiceError } from './failure.js'
import { asPlainRecord, pickDefined } from './host-utils.js'
import { admissionError, errorMessage, rejectUpgrade, voiceRequestRejection } from './http.js'
import { LIVE_ASR_STREAM_PATH } from './ids.js'
import { aliyunConfigError, readStoredProviderConfig, resolveAliyunConfigFor } from './settings.js'

const MAX_STREAM_PCM_BYTES = 1_920_000
const MAX_PRE_READY_PCM_BYTES = 320_000
const DEFAULT_FINISH_TIMEOUT_MS = 5_000
const DEFAULT_IDLE_TIMEOUT_MS = 60_000
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000

/** Server-to-client JSON control messages emitted on {@link LIVE_ASR_STREAM_PATH}. */
export type AsrStreamServerMessage =
  | { readonly type: 'ready' }
  | { readonly type: 'partial'; readonly text: string }
  | { readonly type: 'done'; readonly text: string }
  | { readonly type: 'error'; readonly code: string; readonly message: string }

/** Resolved Bailian ASR connection target or structured unavailability error. */
export type AsrStreamConfigResolution =
  | { readonly ok: true; readonly apiKey: string; readonly baseUrl: string; readonly workspaceId?: string }
  | { readonly ok: false; readonly code: string; readonly message: string }

/** Minimal streaming ASR controller surface consumed by {@link registerAsrStreamRoute}. */
export interface AsrStreamHandle {
  appendPcm(data: Buffer): void
  finish(): void
  close(): Promise<void>
}

/** Optional test/host overrides for {@link registerAsrStreamRoute}. */
export interface AsrStreamRouteOptions {
  readonly resolveConfig?: (ctx: Context) => Promise<AsrStreamConfigResolution>
  readonly createAsr?: (options: AliyunAsrEvents) => AsrStreamHandle
  readonly finishTimeoutMs?: number
  readonly idleTimeoutMs?: number
  readonly heartbeatIntervalMs?: number
}

async function defaultResolveConfig(ctx: Context): Promise<AsrStreamConfigResolution> {
  const stored = await readStoredProviderConfig()
  if (stored.provider === 'openai-compatible') {
    return {
      ok: false,
      code: 'STREAMING_UNSUPPORTED_FOR_PROVIDER',
      message: 'Streaming ASR is only available for Aliyun Bailian; use batch transcription for openai-compatible.',
    }
  }
  const resolved = await resolveAliyunConfigFor(ctx, process.env, stored)
  const issue = aliyunConfigError(resolved, 'asr-tts')
  if (issue !== undefined) {
    return {
      ok: false,
      code: issue.code ?? 'API_KEY_REQUIRED',
      message: issue.message,
    }
  }
  return {
    ok: true,
    apiKey: resolved.apiKey,
    baseUrl: resolved.inferenceBaseUrl ?? resolved.baseUrl,
    ...pickDefined({ workspaceId: resolved.workspaceId }),
  }
}

function parseClientControl(data: RawData, isBinary: boolean): { readonly type?: string } | undefined {
  if (isBinary) return undefined
  try {
    const parsed: unknown = JSON.parse(rawDataToString(data))
    const record = asPlainRecord(parsed)
    return record === undefined ? undefined : { ...(typeof record.type === 'string' ? { type: record.type } : {}) }
  } catch {
    return undefined
  }
}

function sendJson(ws: WebSocket, payload: AsrStreamServerMessage, logger?: Context['logger']): void {
  if (ws.readyState !== 1) return
  try {
    ws.send(JSON.stringify(payload))
  } catch (error) {
    logger?.debug('[avenlo-voice] asr-stream send skipped: %s', errorMessage(error))
  }
}

function closeSocketQuietly(ws: WebSocket, code: number, reason: string, logger?: Context['logger']): void {
  if (ws.readyState === 2 || ws.readyState === 3) return
  try {
    ws.close(code, reason)
  } catch (error) {
    logger?.debug('[avenlo-voice] asr-stream close skipped: %s', errorMessage(error))
  }
}

function terminateSocketQuietly(ws: WebSocket, logger?: Context['logger']): void {
  if (ws.readyState === 3) return
  try {
    ws.terminate()
  } catch (error) {
    logger?.debug('[avenlo-voice] asr-stream terminate skipped: %s', errorMessage(error))
    closeSocketQuietly(ws, 1001, 'heartbeat_timeout', logger)
  }
}

function attachAsrStreamSession(
  webCtx: Context,
  ws: WebSocket,
  options: AsrStreamRouteOptions,
): void {
  const resolveConfig = options.resolveConfig ?? defaultResolveConfig
  const createAsr = options.createAsr ?? createAliyunAsr
  const finishTimeoutMs = options.finishTimeoutMs ?? DEFAULT_FINISH_TIMEOUT_MS
  const idleTimeoutMs = options.idleTimeoutMs !== undefined
    && Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs > 0
    ? Math.trunc(options.idleTimeoutMs)
    : DEFAULT_IDLE_TIMEOUT_MS
  const heartbeatIntervalMs = options.heartbeatIntervalMs !== undefined
    && Number.isFinite(options.heartbeatIntervalMs) && options.heartbeatIntervalMs > 0
    ? Math.trunc(options.heartbeatIntervalMs)
    : DEFAULT_HEARTBEAT_INTERVAL_MS

  type PreReadyBufferState =
    | { readonly status: 'buffering'; readonly chunks: Buffer[]; bytes: number }
    | { readonly status: 'overflowed'; readonly chunks: Buffer[]; bytes: number }
    | { readonly status: 'ready' }

  let closed = false
  let preReadyState: PreReadyBufferState = { status: 'buffering', chunks: [], bytes: 0 }
  let finishRequested = false
  let finishDispatched = false
  let terminalSent = false
  let totalStreamedBytes = 0
  let carryByte: Buffer | undefined
  let asr: AsrStreamHandle | undefined
  let finishTimer: ReturnType<typeof setTimeout> | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  let alive = true
  let committedText = ''
  let currentPartial = ''

  const clearFinishTimer = (): void => {
    if (finishTimer !== undefined) {
      clearTimeout(finishTimer)
      finishTimer = undefined
    }
  }

  const clearIdleTimer = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }

  const clearHeartbeatTimer = (): void => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
  }

  const clearAllTimers = (): void => {
    clearFinishTimer()
    clearIdleTimer()
    clearHeartbeatTimer()
  }

  const joinTranscript = (): string => (
    currentPartial.length === 0
      ? committedText
      : committedText.length === 0
        ? currentPartial
        : joinVoiceSegments(committedText, currentPartial)
  )

  const cleanup = (): void => {
    if (closed) return
    closed = true
    clearAllTimers()
    if (preReadyState.status !== 'ready') {
      preReadyState.chunks.length = 0
      preReadyState.bytes = 0
    }
    carryByte = undefined
    const activeAsr = asr
    asr = undefined
    if (activeAsr !== undefined) {
      try {
        void Promise.resolve(activeAsr.close()).catch((error: unknown) => {
          webCtx.logger.debug('[avenlo-voice] asr-stream upstream close skipped: %s', errorMessage(error))
        })
      } catch (error: unknown) {
        webCtx.logger.debug('[avenlo-voice] asr-stream upstream close threw synchronously: %s', errorMessage(error))
      }
    }
  }

  const sendDoneAndClose = (): void => {
    if (terminalSent) return
    terminalSent = true
    clearAllTimers()
    const text = joinTranscript()
    sendJson(ws, { type: 'done', text }, webCtx.logger)
    cleanup()
    closeSocketQuietly(ws, 1000, 'done', webCtx.logger)
  }

  const sendErrorAndClose = (code: string, message: string, closeCode = 1011): void => {
    if (terminalSent) return
    terminalSent = true
    clearAllTimers()
    sendJson(ws, { type: 'error', code, message }, webCtx.logger)
    cleanup()
    closeSocketQuietly(ws, closeCode, code, webCtx.logger)
  }

  const resetIdleTimer = (): void => {
    clearIdleTimer()
    if (closed || terminalSent || finishRequested) return
    idleTimer = setTimeout(() => {
      idleTimer = undefined
      if (closed || terminalSent) return
      webCtx.logger.debug('[avenlo-voice] asr-stream idle timeout (%dms), closing session', idleTimeoutMs)
      sendDoneAndClose()
    }, idleTimeoutMs)
    idleTimer.unref()
  }

  const normalizeEvenPcm = (chunk: Buffer): Buffer | undefined => {
    const combined = carryByte !== undefined ? Buffer.concat([carryByte, chunk]) : chunk
    if (combined.length < 2) {
      carryByte = combined.length === 1 ? Buffer.from(combined) : undefined
      return undefined
    }
    const evenLength = combined.length - (combined.length % 2)
    carryByte = evenLength < combined.length ? Buffer.from(combined.subarray(evenLength)) : undefined
    return combined.subarray(0, evenLength)
  }

  const forwardPcm = (pcm: Buffer): void => {
    if (closed || finishRequested || pcm.length === 0) return
    if (totalStreamedBytes + pcm.length > MAX_STREAM_PCM_BYTES) {
      beginFinish()
      return
    }
    if (preReadyState.status === 'ready') {
      if (asr === undefined) return
      totalStreamedBytes += pcm.length
      try {
        asr.appendPcm(pcm)
      } catch (error) {
        sendErrorAndClose('ASR_SEND_FAILED', errorMessage(error))
      }
      return
    }
    if (preReadyState.status === 'overflowed') return
    if (preReadyState.bytes + pcm.length <= MAX_PRE_READY_PCM_BYTES) {
      totalStreamedBytes += pcm.length
      preReadyState.chunks.push(Buffer.from(pcm))
      preReadyState.bytes += pcm.length
    } else {
      preReadyState = { status: 'overflowed', chunks: preReadyState.chunks, bytes: preReadyState.bytes }
    }
  }

  const armFinishTimer = (): void => {
    if (finishTimer !== undefined) return
    finishTimer = setTimeout(() => {
      finishTimer = undefined
      if (!closed && !terminalSent) sendDoneAndClose()
    }, finishTimeoutMs)
    finishTimer.unref()
  }

  const beginFinish = (): void => {
    finishRequested = true
    clearIdleTimer()
    if (closed || terminalSent) return
    armFinishTimer()
    if (preReadyState.status !== 'ready' || asr === undefined || finishDispatched) return
    finishDispatched = true
    try {
      asr.finish()
    } catch (error) {
      if (joinTranscript().length > 0) sendDoneAndClose()
      else sendErrorAndClose('ASR_FINISH_FAILED', errorMessage(error))
    }
  }

  resetIdleTimer()
  ws.on('pong', () => { alive = true })
  heartbeatTimer = setInterval(() => {
    if (closed || terminalSent) {
      clearHeartbeatTimer()
      return
    }
    if (ws.readyState !== 1) {
      cleanup()
      return
    }
    if (!alive) {
      webCtx.logger.debug('[avenlo-voice] asr-stream heartbeat pong timeout, terminating dead socket')
      cleanup()
      terminateSocketQuietly(ws, webCtx.logger)
      return
    }
    alive = false
    try {
      ws.ping()
    } catch (error) {
      webCtx.logger.debug('[avenlo-voice] asr-stream ping failed: %s', errorMessage(error))
      cleanup()
      terminateSocketQuietly(ws, webCtx.logger)
    }
  }, heartbeatIntervalMs)
  heartbeatTimer.unref()

  ws.on('message', (data: RawData, isBinary: boolean) => {
    if (closed || terminalSent) return
    alive = true
    resetIdleTimer()
    if (isBinary) {
      const raw = audioBuffer(data)
      if (raw === undefined || raw.length === 0) return
      const even = normalizeEvenPcm(raw)
      if (even !== undefined) forwardPcm(even)
      return
    }
    const control = parseClientControl(data, isBinary)
    if (control?.type === 'finish') beginFinish()
  })

  ws.on('close', () => { cleanup() })
  ws.on('error', (error) => {
    webCtx.logger.debug('[avenlo-voice] asr-stream socket error: %s', errorMessage(error))
    cleanup()
  })

  void resolveConfig(webCtx).then((resolved) => {
    if (closed || terminalSent) return
    if (!resolved.ok) {
      sendErrorAndClose(resolved.code, resolved.message, 1008)
      return
    }
    try {
      const initState = { initializing: true, readyFired: false }
      const flushOnReady = (): void => {
        const isInactive = (): boolean => closed || terminalSent || asr === undefined
        if (isInactive()) return
        const activeAsr = asr
        if (activeAsr === undefined) return
        const buffered = preReadyState.status === 'ready' ? [] : preReadyState.chunks.splice(0)
        preReadyState = { status: 'ready' }
        sendJson(ws, { type: 'ready' }, webCtx.logger)
        for (const chunk of buffered) {
          if (isInactive()) return
          try {
            activeAsr.appendPcm(chunk)
          } catch (error) {
            sendErrorAndClose('ASR_SEND_FAILED', errorMessage(error))
            return
          }
        }
        if (finishRequested && !finishDispatched) beginFinish()
      }
      asr = createAsr({
        apiKey: resolved.apiKey,
        baseUrl: resolved.baseUrl,
        ...pickDefined({ workspaceId: resolved.workspaceId }),
        onReady: () => {
          initState.readyFired = true
          // Defer flush until `createAsr` returns so `asr` is assigned for synchronous readiness.
          if (initState.initializing) return
          flushOnReady()
        },
        onPartial: (text) => {
          if (closed || terminalSent) return
          const trimmed = text.trim()
          if (trimmed.length === 0 || trimmed === currentPartial) return
          currentPartial = trimmed
          sendJson(ws, { type: 'partial', text: joinTranscript() }, webCtx.logger)
        },
        onFinal: (text) => {
          if (closed || terminalSent) return
          const trimmed = text.trim()
          currentPartial = ''
          if (trimmed.length > 0) {
            committedText = committedText.length === 0 ? trimmed : joinVoiceSegments(committedText, trimmed)
          }
          sendJson(ws, { type: 'partial', text: joinTranscript() }, webCtx.logger)
        },
        onFinished: () => {
          sendDoneAndClose()
        },
        onError: (error) => {
          if (closed || terminalSent) return
          const code = error instanceof LiveVoiceError && error.code !== undefined ? error.code : 'ASR_STREAM_FAILED'
          sendErrorAndClose(code, errorMessage(error))
        },
      })
      initState.initializing = false
      if (initState.readyFired) flushOnReady()
    } catch (error) {
      sendErrorAndClose('ASR_INIT_FAILED', errorMessage(error))
    }
  }).catch((error: unknown) => {
    sendErrorAndClose('ASR_CONFIG_FAILED', errorMessage(error))
  })
}

/**
 * Register the shared streaming ASR WebSocket upgrade route at {@link LIVE_ASR_STREAM_PATH}.
 * Accepts 16 kHz mono signed 16-bit LE PCM frames, emits real-time `{ type: 'partial', text }`
 * frames, and resolves `{ type: 'done', text }` on `{ type: 'finish' }`.
 * @param ctx - Host Cordis context.
 * @param options - Optional config/ASR factory overrides for tests.
 */
export function registerAsrStreamRoute(ctx: Context, options: AsrStreamRouteOptions = {}): void {
  ctx.inject(['webServer'], (webCtx) => {
    if (typeof webCtx.webServer.registerUpgrade !== 'function') return
    webCtx.effect(() => {
      const sockets = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 })
      const dispose = webCtx.webServer.registerUpgrade({
        path: LIVE_ASR_STREAM_PATH,
        handler: (req, socket, head, peer) => {
          const rejection = voiceRequestRejection(webCtx, req, peer)
          if (rejection !== undefined) {
            rejectUpgrade(socket, rejection, admissionError(rejection))
            return
          }
          sockets.handleUpgrade(req, socket, head, (ws) => {
            attachAsrStreamSession(webCtx, ws, options)
          })
        },
      })
      return () => {
        dispose()
        for (const client of sockets.clients) {
          try {
            client.terminate()
          } catch (error) {
            webCtx.logger.debug('[avenlo-voice] asr-stream client terminate skipped: %s', errorMessage(error))
          }
        }
        sockets.close()
      }
    }, 'avenlo-voice asr-stream upgrade')
  })
}
