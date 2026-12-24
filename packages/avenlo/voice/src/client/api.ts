import { isPlainRecord, pickDefined } from '@deepseek-ai/dsh-client-ui-primitives'
import type { LiveUiEvent } from '../events.js'
import { linkAbortSignal } from './audio-utils.js'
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
  type VoiceCallIntent,
} from '../kinds.js'
import type { LiveServerEvent } from '../protocol.js'
import type { LiveVoice } from '../voices.js'

export type { LiveUiEvent }

const CONTROL_HTTP_TIMEOUT_MS = 12_000
const CALL_START_TIMEOUT_MS = 40_000

import type { WebRtcVideoQosProfile } from './webrtc-qos.js'

export type LiveCallTransport = 'aliyun-websocket' | 'aliyun-webrtc'

/** Truthful live media state surfaced to the Skydive floating bar. */
export type LiveVideoMediaState = 'live_video' | 'low_fps_video' | 'audio_only' | 'video_unavailable'

/** Real-time WebRTC outbound video telemetry sampled from `RTCPeerConnection.getStats()`. */
export interface LiveVideoTelemetry {
  readonly transport: 'aliyun-webrtc'
  readonly codec: string
  readonly fps: number
  readonly width: number
  readonly height: number
  readonly bitrateKbps: number
  readonly framesSent: number
  readonly capturedAt: number
  /** Truthful media readiness state derived from track status and `getStats()`. */
  readonly mediaState?: LiveVideoMediaState
  /** Active adaptive H.264 QoS profile (`idle_static | reading | active | turbo`). */
  readonly qosProfile?: WebRtcVideoQosProfile
  /** Estimated bandwidth/token reduction percentage vs constant 1.5 Mbps streaming. */
  readonly estimatedSavingsPct?: number
}

export interface LiveStatus {
  skydive?: true
  /** True when the configured Model Studio workspace supports native WebRTC H.264 video+audio. */
  webrtc?: boolean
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

export interface LiveCallResponse extends VoiceCallIntent {
  callToken: string
  callId: string
  transport: LiveCallTransport
  /** Server-returned WebRTC Answer SDP when `transport === 'aliyun-webrtc'`. */
  answer?: string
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
  if (!isPlainRecord(parsed)) {
    return new LiveCallError(fallback, status === 401 ? 'auth' : status >= 500 ? 'network' : 'unknown', status, undefined, status)
  }
  const message = typeof parsed.error === 'string' && parsed.error.length > 0 ? parsed.error : fallback
  const kind = typeof parsed.kind === 'string' && isLiveFailureKind(parsed.kind)
    ? parsed.kind
    : status === 401 ? 'auth'
      : status === 403 ? 'forbidden'
        : status === 429 ? 'quota'
          : status === 409 ? 'session'
            : status >= 500 ? 'network'
              : 'unknown'
  const upstream = typeof parsed.upstreamStatus === 'number' ? parsed.upstreamStatus : status
  return new LiveCallError(message, kind, upstream, isLiveClientErrorCode(parsed.code) ? parsed.code : undefined, status)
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

export async function fetchLiveStatus(signal?: AbortSignal, skydive = false, dial = false): Promise<LiveStatus> {
  const route = skydive ? `${LIVE_STATUS_ROUTE}?skydive=1` : dial ? `${LIVE_STATUS_ROUTE}?dial=1` : LIVE_STATUS_ROUTE
  return readJson<LiveStatus>(await fetchWithTimeout(route, pickDefined({ signal }), CONTROL_HTTP_TIMEOUT_MS))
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
    ...pickDefined({ signal: input.signal }),
  })
  if (!response.ok) {
    let code = 'PREVIEW_FAILED'
    let message = ''
    let supported = true
    try {
      const parsed: unknown = await response.json()
      if (isPlainRecord(parsed)) {
        if (typeof parsed.error === 'string' && parsed.error.length > 0) code = parsed.error
        if (typeof parsed.message === 'string' && parsed.message.length > 0) message = parsed.message
        if (typeof parsed.supported === 'boolean') supported = parsed.supported
      }
    } catch (error) {
      // Fall back to status-based error when non-JSON body is returned.
      if (!(error instanceof SyntaxError)) {
        console.debug('[avenlo-voice] voice preview error body parse skipped:', error)
      }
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
  const detachCallerAbort = linkAbortSignal(callerSignal ?? undefined, () => {
    state.abortedByCaller = true
    abort.abort()
  })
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
    detachCallerAbort()
  }
}

async function postJson<T = unknown>(
  route: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  return readJson<T>(await fetchWithTimeout(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    ...pickDefined({ signal }),
  }, timeoutMs))
}

export async function startLiveCall(input: VoiceCallIntent & {
  sessionId: string
  voice: LiveVoice
  transport?: LiveCallTransport
  offerSdp?: string
  signal?: AbortSignal
}): Promise<LiveCallResponse> {
  return postJson<LiveCallResponse>(
    LIVE_CALLS_ROUTE,
    {
      sessionId: input.sessionId, voice: input.voice,
      ...(input.skydive ? { skydive: true, shareScreen: input.shareScreen === true } : {}),
      ...pickDefined({ transport: input.transport, offerSdp: input.offerSdp }),
    },
    CALL_START_TIMEOUT_MS,
    input.signal,
  )
}

export async function stopLiveCall(callToken: string): Promise<void> {
  await postJson(LIVE_STOP_ROUTE, { callToken }, CONTROL_HTTP_TIMEOUT_MS)
}

async function requestConfirmedStop(payload: { callToken: string } | { sessionId: string }): Promise<void> {
  const result = await postJson<{ stopped?: boolean; confirmation?: string }>(
    LIVE_STOP_ROUTE,
    { ...payload, requireConfirmation: true },
    CONTROL_HTTP_TIMEOUT_MS,
  )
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
  await postJson(LIVE_CANCEL_ROUTE, { callToken }, CONTROL_HTTP_TIMEOUT_MS)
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
    } catch (error) {
      // Ignore a malformed frame; the next event still updates the UI.
      if (!(error instanceof SyntaxError)) {
        console.debug('[avenlo-voice] live event listener handling failed:', error)
      }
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
  for (const eventName of ['phase', 'silent', 'ready', 'transcript', 'reply-text-only', 'task-receipt', 'usage', 'closed']) {
    source.addEventListener(eventName, handle)
  }
  source.addEventListener('error', handleSourceError)
  return () => { source.close() }
}

export type { LiveServerEvent }
