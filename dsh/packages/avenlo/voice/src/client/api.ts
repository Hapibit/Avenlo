import type { LiveUiEvent } from '../events.js'
import {
  LIVE_CALLS_ROUTE,
  LIVE_EVENTS_ROUTE,
  LIVE_STATUS_ROUTE,
  LIVE_STOP_ROUTE,
  LIVE_CANCEL_ROUTE,
  LIVE_VOICES_PREVIEW_ROUTE,
} from '../ids.js'
import {
  isLiveClientErrorCode,
  isLiveFailureKind,
  type LiveClientErrorCode,
  type LiveConnectionCode,
  type LiveFailureKind,
  type VoiceProviderKind,
} from '../kinds.js'
import type { LiveServerEvent } from '../protocol.js'
import type { LiveVoice } from '../voices.js'

export type { LiveUiEvent }

const CONTROL_HTTP_TIMEOUT_MS = 12_000
const CALL_START_TIMEOUT_MS = 40_000

export type LiveCallTransport = 'aliyun-websocket'

export interface LiveStatus {
  microphone?: 'missing-audio-entitlement' | 'unknown'
  ready: boolean
  silent?: boolean
  provider?: {
    kind: VoiceProviderKind
    ready: boolean
    voiceId?: string
    error?: string
    errorCode?: LiveConnectionCode
    migrationWarning?: string
  }
  transport?: LiveCallTransport
  voices: readonly { value: LiveVoice; label: string }[]
  voiceId?: LiveVoice
  defaultVoice: LiveVoice
}

export interface LiveCallResponse {
  callToken: string
  callId: string
  transport: LiveCallTransport
  audioPath?: string
  voice: LiveVoice
}

export class LiveCallError extends Error {
  readonly kind: LiveFailureKind
  readonly upstreamStatus?: number | undefined
  readonly status?: number | undefined
  readonly cancelled?: boolean | undefined

  constructor(
    message: string,
    kind: LiveFailureKind = 'unknown',
    upstreamStatus?: number,
    readonly code?: LiveClientErrorCode,
    status?: number,
    cancelled?: boolean,
  ) {
    super(message)
    this.name = 'LiveCallError'
    this.kind = kind
    this.upstreamStatus = upstreamStatus
    this.status = status
    this.cancelled = cancelled
  }
}

/** 音色试听请求失败，保留结构化错误码和能力标志以便前端给出精准提示。 */
export class VoicePreviewApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly supported = true,
  ) {
    super(message)
    this.name = 'VoicePreviewApiError'
  }
}

function liveErrorFromBody(parsed: unknown, status: number, fallback: string): LiveCallError {
  if (typeof parsed !== 'object' || parsed === null) {
    return new LiveCallError(fallback, status === 401 ? 'auth' : 'unknown', status, undefined, status)
  }
  const record = parsed as { error?: unknown; kind?: unknown; upstreamStatus?: unknown; code?: unknown }
  const message = typeof record.error === 'string' && record.error.length > 0 ? record.error : fallback
  const kind = typeof record.kind === 'string' && isLiveFailureKind(record.kind)
    ? record.kind
    : status === 401 ? 'auth'
      : status === 403 ? 'forbidden'
        : status === 429 ? 'quota'
          : status === 409 ? 'session'
            : 'unknown'
  const upstream = typeof record.upstreamStatus === 'number' ? record.upstreamStatus : status
  return new LiveCallError(message, kind, upstream, isLiveClientErrorCode(record.code) ? record.code : undefined, status)
}

async function readJson<T>(response: Response): Promise<T> {
  const text = await response.text()
  let parsed: unknown = {}
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      if (response.ok) throw error
    }
  }
  if (!response.ok) {
    throw liveErrorFromBody(parsed, response.status, `Live voice request failed (${response.status})`)
  }
  return parsed as T
}

export async function fetchLiveStatus(signal?: AbortSignal): Promise<LiveStatus> {
  return readJson<LiveStatus>(await fetchWithTimeout(LIVE_STATUS_ROUTE, {
    ...(signal === undefined ? {} : { signal }),
  }, CONTROL_HTTP_TIMEOUT_MS))
}

/**
 * 请求服务端返回指定音色的 WAV 试听音频（命中磁盘缓存或现场合成）。
 * @param input - 试听类型（`tts` 或 `omni`）、音色 ID 与可选取消信号。
 * @returns 可转为 ObjectURL 的 WAV Blob。
 */
export async function fetchVoicePreview(input: {
  kind: 'tts' | 'omni'
  voiceId: string
  signal?: AbortSignal
}): Promise<Blob> {
  const response = await fetch(LIVE_VOICES_PREVIEW_ROUTE, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: input.kind, voiceId: input.voiceId }),
    credentials: 'same-origin',
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  if (!response.ok) {
    let code = 'PREVIEW_FAILED'
    let message = ''
    let supported = true
    try {
      const parsed = await response.json() as { error?: unknown; message?: unknown; supported?: unknown }
      if (typeof parsed.error === 'string' && parsed.error.length > 0) code = parsed.error
      if (typeof parsed.message === 'string' && parsed.message.length > 0) message = parsed.message
      if (typeof parsed.supported === 'boolean') supported = parsed.supported
    } catch {
      // Fall back to status-based error when non-JSON body is returned.
    }
    throw new VoicePreviewApiError(response.status, code, message, supported)
  }
  return response.blob()
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const abort = new AbortController()
  const state = { timedOut: false, abortedByCaller: false }
  const callerSignal = init.signal
  if (callerSignal?.aborted === true) {
    throw new LiveCallError('Live voice request was cancelled.', 'network', undefined, undefined, undefined, true)
  }
  const onCallerAbort = (): void => {
    state.abortedByCaller = true
    abort.abort()
  }
  if (callerSignal !== undefined && callerSignal !== null) {
    callerSignal.addEventListener('abort', onCallerAbort, { once: true })
  }
  const timer = globalThis.setTimeout(() => {
    state.timedOut = true
    abort.abort()
  }, timeoutMs)
  try {
    return await fetch(url, { ...init, signal: abort.signal, credentials: 'same-origin' })
  } catch (error) {
    if (state.timedOut) {
      throw new LiveCallError(
        `Live voice request timed out after ${Math.round(timeoutMs / 1000)}s`,
        'network',
      )
    }
    if (state.abortedByCaller) {
      throw new LiveCallError('Live voice request was cancelled.', 'network', undefined, undefined, undefined, true)
    }
    throw error
  } finally {
    globalThis.clearTimeout(timer)
    callerSignal?.removeEventListener('abort', onCallerAbort)
  }
}

export async function startLiveCall(input: {
  sessionId: string
  voice: LiveVoice
  signal?: AbortSignal
}): Promise<LiveCallResponse> {
  return readJson<LiveCallResponse>(await fetchWithTimeout(LIVE_CALLS_ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: input.sessionId, voice: input.voice }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  }, CALL_START_TIMEOUT_MS))
}

export async function stopLiveCall(callToken: string): Promise<void> {
  await readJson(await fetchWithTimeout(LIVE_STOP_ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ callToken }),
  }, CONTROL_HTTP_TIMEOUT_MS))
}

async function requestConfirmedStop(payload: { callToken: string } | { sessionId: string }): Promise<void> {
  const result = await readJson<{ stopped?: boolean; confirmation?: string }>(await fetchWithTimeout(LIVE_STOP_ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...payload, requireConfirmation: true }),
  }, CONTROL_HTTP_TIMEOUT_MS))
  if (result.stopped !== true || result.confirmation !== 'provider-close-v1') {
    throw new LiveCallError('Live voice stop was not confirmed.', 'session')
  }
}

/** @param callToken 已知通话身份。 @returns Host 确认关闭后完成；未知结果抛错。 */
export async function stopLiveCallConfirmed(callToken: string): Promise<void> {
  await requestConfirmedStop({ callToken })
}

/** @param sessionId 根会话身份。 @returns Host 确认关闭该会话活跃通话后完成；未知结果抛错。 */
export async function stopLiveSessionConfirmed(sessionId: string): Promise<void> {
  await requestConfirmedStop({ sessionId })
}

/** Ask the provider to cancel the current spoken response; the call stays up. */
export async function cancelLiveSpeech(callToken: string): Promise<void> {
  await readJson(await fetchWithTimeout(LIVE_CANCEL_ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ callToken }),
  }, CONTROL_HTTP_TIMEOUT_MS))
}

export function subscribeLiveEvents(
  callToken: string,
  onEvent: (event: LiveUiEvent) => void,
): () => void {
  const source = new EventSource(`${LIVE_EVENTS_ROUTE}?call=${encodeURIComponent(callToken)}`)
  let terminalReported = false
  const handle = (message: Event): void => {
    if (!(message instanceof MessageEvent) || typeof message.data !== 'string') return
    try {
      onEvent(JSON.parse(message.data) as LiveUiEvent)
    } catch {
      // Ignore a malformed frame; the next event still updates the UI.
    }
  }
  const handleSourceError = (event: Event): void => {
    if (event instanceof MessageEvent) {
      handle(event)
      return
    }
    if (terminalReported || source.readyState !== EventSource.CLOSED) return
    terminalReported = true
    source.close()
    onEvent({
      type: 'error',
      message: 'Live voice call ended or was replaced. Try again.',
      kind: 'network',
    })
  }
  source.addEventListener('phase', handle)
  source.addEventListener('silent', handle)
  source.addEventListener('ready', handle)
  source.addEventListener('transcript', handle)
  source.addEventListener('reply-text-only', handle)
  source.addEventListener('task-receipt', handle)
  source.addEventListener('usage', handle)
  source.addEventListener('error', handleSourceError)
  source.addEventListener('closed', handle)
  return () => { source.close() }
}

export type { LiveServerEvent }
