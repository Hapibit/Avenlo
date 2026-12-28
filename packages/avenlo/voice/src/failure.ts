import { errorMessage } from './http.js'
import type { LiveConnectionCode, LiveFailureKind } from './kinds.js'

export type LiveFailure = {
  readonly kind: LiveFailureKind
  readonly status: number
  readonly message: string
  readonly upstreamStatus?: number
  readonly code?: LiveConnectionCode
  readonly upstreamCode?: string
}

/** 语音上游或配置异常，携带语义化失败类型与可选上游 HTTP 状态码。 */
export class LiveVoiceError extends Error {
  constructor(
    readonly kind: LiveFailureKind,
    readonly status: number,
    message: string,
    readonly upstreamStatus?: number,
    readonly code?: LiveConnectionCode,
    readonly upstreamCode?: string,
  ) {
    super(message)
    this.name = 'LiveVoiceError'
  }
}

const PROVIDER_REASONS = {
  MissingApiKey: 'API_KEY_REQUIRED',
  InvalidApiKey: 'API_KEY_INVALID',
  InvalidApiKeyFormat: 'API_KEY_INVALID',
  invalid_api_key: 'API_KEY_INVALID',
  WorkspaceRequired: 'WORKSPACE_ID_REQUIRED',
  WorkspaceNotFound: 'REGION_MISMATCH',
  InvalidWorkspace: 'REGION_MISMATCH',
  RegionMismatch: 'REGION_MISMATCH',
  VoiceNotFound: 'VOICE_UNAVAILABLE',
  InvalidVoice: 'VOICE_UNAVAILABLE',
  VoiceNotReady: 'VOICE_UNAVAILABLE',
  invalid_voice: 'VOICE_UNAVAILABLE',
} as const satisfies Readonly<Record<string, LiveConnectionCode>>

const CONNECTION_MESSAGES: Record<LiveConnectionCode, string> = {
  CALL_BUSY: 'A voice call is already active. Hang up the current call before starting another.',
  SKYDIVE_REALTIME_REQUIRED: 'Skydive requires Alibaba Cloud Bailian with a Model Studio workspace. Select Alibaba Cloud Bailian in Settings → Voice calls.',
  API_KEY_REQUIRED: 'Aliyun API key is required.',
  API_KEY_INVALID: 'Aliyun rejected the API key. Check the key and selected region.',
  WORKSPACE_ID_REQUIRED: 'Qwen3.8 realtime needs the Model Studio workspace ID.',
  REGION_MISMATCH: 'The Aliyun workspace and region do not match.',
  VOICE_UNAVAILABLE: 'The selected voice is unavailable. Refresh its review status or choose another voice.',
  INVALID_BASE_URL: 'Aliyun API base URL is invalid.',
}

/** Create a safe error for a known configuration or upstream connection problem. */
export function voiceConnectionError(code: LiveConnectionCode, upstreamStatus?: number, upstreamCode?: string): LiveVoiceError {
  if (code === 'CALL_BUSY') return new LiveVoiceError('session', 409, CONNECTION_MESSAGES[code], undefined, code)
  const credential = code === 'API_KEY_REQUIRED' || code === 'API_KEY_INVALID'
  return new LiveVoiceError(credential ? 'auth' : 'signaling', credential ? 401 : 400,
    CONNECTION_MESSAGES[code], upstreamStatus, code, upstreamCode)
}

/** Map documented upstream codes and status to safe output without copying a provider message. */
export function aliyunProviderFailure(code: unknown, status: number | undefined, fallback: string): LiveVoiceError {
  const reason = Object.entries(PROVIDER_REASONS).find(([name]) => name === code)
  if (reason !== undefined) return voiceConnectionError(reason[1], status, reason[0])
  if (status === 401 || status === 403) return voiceConnectionError('API_KEY_INVALID', status)
  if (status === 429) return new LiveVoiceError('quota', 429, 'Aliyun voice quota or request rate exceeded.', status)
  return new LiveVoiceError('signaling', 502, fallback, status)
}

/** Classify the status reported by ws without exposing its error message or upstream body. */
export function aliyunSocketFailure(error: Error, fallback: string, handshakeFallback = fallback): LiveVoiceError {
  const status = /^Unexpected server response: ([1-5]\d{2})$/u.exec(error.message)?.[1]
  return status === undefined
    ? new LiveVoiceError('network', 502, fallback)
    : aliyunProviderFailure(undefined, Number(status), handshakeFallback)
}

const QUOTA_RE = /\b(quota|rate limit|too many requests|usage limit|exceeded.*limit)\b/i
const LOCAL_PATH_RE = /(?:[a-z]:[\\/]|\\\\[^\\/\s]+\\|\/(?:Users|home|var|tmp|etc|opt|root|mnt|Volumes)\/|\.(?:lock|tmp|json)\b)/iu

function containsLocalPath(message: string): boolean {
  return LOCAL_PATH_RE.test(message)
}

function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return true
  return /fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|network/i.test(errorMessage(error))
}

/**
 * 将未知异常归类为前端可理解的结构化语音失败体，并对未知/系统异常脱敏以避免暴露本机路径或内部堆栈信息。
 * @param error - 捕获到的异常对象。
 * @returns 结构化失败类型、HTTP 状态与安全文案。
 */
export function liveFailureFromUnknown(error: unknown): LiveFailure {
  if (error instanceof LiveVoiceError) {
    return {
      kind: error.kind,
      status: error.status,
      message: error.message,
      ...(error.upstreamStatus === undefined ? {} : { upstreamStatus: error.upstreamStatus }),
      ...(error.code === undefined ? {} : { code: error.code }),
      ...(error.upstreamCode === undefined ? {} : { upstreamCode: error.upstreamCode }),
    }
  }
  const message = errorMessage(error)
  if (/API[_ ]?key is required|not configured/i.test(message)) {
    return {
      kind: 'auth',
      status: 401,
      message: containsLocalPath(message) ? 'Aliyun API key is not configured.' : message,
    }
  }
  if (/is not active/i.test(message)) {
    return {
      kind: 'session',
      status: 409,
      message: containsLocalPath(message) ? 'The selected session is not active.' : message,
    }
  }
  if (QUOTA_RE.test(message)) {
    return { kind: 'quota', status: 429, message: 'Voice service quota or request rate exceeded.' }
  }
  if (isNetworkError(error)) {
    return { kind: 'network', status: 502, message: 'Voice service network connection failed.' }
  }
  return { kind: 'unknown', status: 502, message: 'Voice service encountered an unexpected error.' }
}

/**
 * 将 {@link LiveFailure} 转换为 HTTP JSON 错误响应体。
 * @param failure - 归类后的失败描述。
 * @returns 脱敏后的错误 JSON 字段。
 */
export function liveFailureBody(failure: LiveFailure): {
  error: string
  kind: LiveFailureKind
  upstreamStatus?: number
  code?: LiveConnectionCode
  upstreamCode?: string
} {
  return {
    error: failure.message,
    kind: failure.kind,
    ...failure.upstreamStatus === undefined ? {} : { upstreamStatus: failure.upstreamStatus },
    ...failure.code === undefined ? {} : { code: failure.code },
    ...failure.upstreamCode === undefined ? {} : { upstreamCode: failure.upstreamCode },
  }
}
