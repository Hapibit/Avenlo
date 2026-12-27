/** Friendly sanitization helpers for user-facing live voice settings and connection errors. */

const INVALID_URL_RE = /\bERR_INVALID_URL\b|invalid url/iu
const TIMEOUT_RE = /\b(?:ETIMEDOUT|TimeoutError)\b|timed?\s*out|timeout|aborted/iu
const CONNECTION_CODE_RE = /\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ERR_CONNECTION_\w+|ERR_NAME_NOT_RESOLVED|ERR_NETWORK)\b/iu
const CONNECTION_TEXT_RE = new RegExp([
  String.raw`fetch failed|failed to fetch|socket hang up|networkerror|disconnect`,
  String.raw`websocket.*(?:closed|not open|error)|readystate`,
].join('|'), 'iu')
const MISSING_API_KEY_RE = new RegExp([
  String.raw`\bAPI_KEY_REQUIRED\b`,
  String.raw`(?:missing|no|empty|unconfigured)\s+api[\s_-]?key`,
  String.raw`api[\s_-]?key\s+(?:required|missing|is\s+not\s+configured|not\s+(?:configured|set|provided))`,
].join('|'), 'iu')
const AUTH_RE = /\b(?:401|403|unauthorized|forbidden)\b|invalid api key|credential|authentication failed/iu
const QUOTA_RATE_RE = /\b429\b|rate[\s-]?limit|too many requests|quota|insufficient_quota/iu
const MEDIA_RE = /\bmicrophone\b|\bgetusermedia\b|\bnotallowederror\b|\bnotfounderror\b/iu
const SERVER_5XX_RE = /\b(?:500|502|503|504)\b|internal server error|bad gateway|service unavailable|gateway timeout/iu
const STACK_TRACE_RE = /\n\s*at\s+/u
const JS_RUNTIME_ERROR_RE = /^(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AggregateError)\b/iu
const RAW_TECHNICAL_ERROR_RE = new RegExp([
  String.raw`\b(?:ENOENT|EACCES|EPERM|EISDIR|EMFILE|ENOSPC|EPIPE|SQLITE_[A-Z_]+|ERR_[A-Z0-9_]+)\b`,
  String.raw`unexpected token|json at position|cannot read propert|is not a function|is not defined`,
].join('|'), 'iu')
const CJK_RE = /[\u4e00-\u9fff]/u
const DEFAULT_ZH_FALLBACK = '语音服务暂时不可用，请稍后重试。'

function extractRawErrorText(error: unknown): string {
  if (error instanceof Error) return error.message.trim()
  if (typeof error === 'string') return error.trim()
  if (typeof error === 'number' || typeof error === 'boolean' || typeof error === 'bigint') {
    return String(error).trim()
  }
  return ''
}

/**
 * Sanitize raw transport, authentication, quota, rate-limit, URL, HTTP 5xx, stack trace,
 * or JS runtime errors into clean localized messages aligned with `LiveChip`.
 * Preserves safe localized messages while preventing unmapped raw English technical
 * exceptions from leaking into Chinese UI surfaces.
 * @param error - Unknown thrown error or raw message string.
 * @param fallback - Localized fallback copy used for unsafe/unmapped raw runtime errors or empty messages.
 * @returns User-safe error string.
 */
export function formatFriendlyLiveError(error: unknown, fallback: string): string {
  const safeFallback = fallback.trim().length > 0 ? fallback.trim() : DEFAULT_ZH_FALLBACK
  const raw = extractRawErrorText(error)
  if (raw.length === 0) return safeFallback
  const zh = CJK_RE.test(safeFallback)

  if (INVALID_URL_RE.test(raw)) {
    return zh ? '服务地址格式无效，请检查后重试。' : 'The service URL is invalid. Please check it and try again.'
  }
  if (MISSING_API_KEY_RE.test(raw)) {
    return zh
      ? '尚未配置语音服务 API Key，请在「设置 → 语音通话」中填写。'
      : 'Voice API key is not configured. Configure it in Settings → Voice call.'
  }
  if (AUTH_RE.test(raw)) {
    return zh
      ? '语音未配置或鉴权失败，可在「设置 → 语音通话」中填写 API Key。'
      : 'Voice API key is not configured or invalid. Configure it in Settings → Voice call.'
  }
  if (QUOTA_RATE_RE.test(raw)) {
    return zh
      ? '语音额度不足或请求过于频繁，请稍后重试。'
      : 'Voice quota exceeded or too many requests. Please try again later.'
  }
  if (TIMEOUT_RE.test(raw)) {
    return zh ? '请求超时，请检查网络后重试。' : 'The request timed out. Please check your connection and try again.'
  }
  if (CONNECTION_CODE_RE.test(raw) || CONNECTION_TEXT_RE.test(raw)) {
    return zh ? '语音连接失败。请检查网络后重试。' : 'The voice connection failed. Check your connection and try again.'
  }
  if (MEDIA_RE.test(raw)) {
    return zh ? '音频通道异常，请检查麦克风后重试。' : 'The audio channel failed. Check the microphone and try again.'
  }
  if (SERVER_5XX_RE.test(raw)) {
    return zh ? '语音服务暂时不可用，请稍后重试。' : 'Voice service is temporarily unavailable. Please try again.'
  }

  if (
    STACK_TRACE_RE.test(raw)
    || RAW_TECHNICAL_ERROR_RE.test(raw)
    || JS_RUNTIME_ERROR_RE.test(raw)
    || error instanceof TypeError
    || error instanceof ReferenceError
    || error instanceof RangeError
    || error instanceof SyntaxError
    || error instanceof URIError
  ) {
    return safeFallback
  }

  if (zh) {
    return CJK_RE.test(raw) ? raw : safeFallback
  }

  return raw
}
