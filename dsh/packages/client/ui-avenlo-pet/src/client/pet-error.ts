/** Friendly sanitization helpers for user-facing pet settings and organizer errors. */

const INVALID_URL_RE = /\bERR_INVALID_URL\b|invalid url/iu
const TIMEOUT_RE = /\b(?:ETIMEDOUT|TimeoutError)\b|timed?\s*out|timeout|aborted/iu
const CONNECTION_CODE_RE = /\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ERR_CONNECTION_\w+|ERR_NAME_NOT_RESOLVED|ERR_NETWORK)\b/iu
const CONNECTION_TEXT_RE = /fetch failed|failed to fetch|networkerror|socket hang up/iu
const AUTH_RE = /\b(?:401|403|unauthorized|forbidden)\b|invalid api key|authentication failed/iu
const RATE_LIMIT_RE = /\b429\b|rate[\s-]?limit|too many requests|quota exceeded/iu
const SERVER_5XX_RE = /\b(?:500|502|503|504)\b|internal server error|bad gateway|service unavailable|gateway timeout/iu
const STACK_TRACE_RE = /\n\s*at\s+/u
const JS_RUNTIME_ERROR_RE = /^(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AggregateError)\b/iu
const CJK_RE = /[\u4e00-\u9fff]/u

function extractRawErrorText(error: unknown): string {
  if (error instanceof Error) return error.message.trim()
  if (typeof error === 'string') return error.trim()
  if (typeof error === 'number' || typeof error === 'boolean' || typeof error === 'bigint') {
    return String(error).trim()
  }
  return ''
}

function isZhLocale(fallback: string, localeHint?: string): boolean {
  if (localeHint !== undefined && localeHint.trim().length > 0) {
    return /^zh\b/iu.test(localeHint.trim())
  }
  return CJK_RE.test(fallback)
}

/**
 * Sanitize raw transport, LLM HTTP status, URL, stack trace, or JS runtime errors into
 * clean localized user-facing text while preserving already-localized or domain errors.
 * @param error - Unknown thrown error or raw error string.
 * @param fallback - Localized fallback copy used when the raw error cannot be shown safely.
 * @param localeHint - Optional BCP-47 locale tag (e.g. `'zh-CN'` or `'en'`); defaults to inspecting `fallback`.
 * @returns User-safe localized error message.
 */
export function formatFriendlyPetError(error: unknown, fallback: string, localeHint?: string): string {
  const raw = extractRawErrorText(error)
  if (raw.length === 0) return fallback
  const zh = isZhLocale(fallback, localeHint)

  if (INVALID_URL_RE.test(raw)) {
    return zh ? '服务地址格式无效，请检查后重试。' : 'The service URL is invalid. Please check it and try again.'
  }
  if (TIMEOUT_RE.test(raw)) {
    return zh ? '请求超时，请检查连接后重试。' : 'The request timed out. Please check your connection and try again.'
  }
  if (CONNECTION_CODE_RE.test(raw) || CONNECTION_TEXT_RE.test(raw)) {
    return zh ? '网络连接失败，请确认服务可用后重试。' : 'Network connection failed. Please check that the service is reachable and try again.'
  }
  if (AUTH_RE.test(raw)) {
    return zh ? '鉴权失败或无访问权限，请检查 API Key 与配置。' : 'Authentication failed or access was denied. Please check your API key and settings.'
  }
  if (RATE_LIMIT_RE.test(raw)) {
    return zh ? '请求过于频繁或额度不足，请稍后重试。' : 'Too many requests or quota exceeded. Please try again later.'
  }
  if (SERVER_5XX_RE.test(raw)) {
    return zh ? '服务暂时不可用，请稍后重试。' : 'The service is temporarily unavailable. Please try again later.'
  }

  if (STACK_TRACE_RE.test(raw)) return fallback
  if (
    zh
    && !CJK_RE.test(raw)
    && (
      JS_RUNTIME_ERROR_RE.test(raw)
      || error instanceof TypeError
      || error instanceof ReferenceError
      || error instanceof RangeError
      || error instanceof SyntaxError
      || error instanceof URIError
    )
  ) {
    return fallback
  }

  return raw
}

/**
 * Format an optional failure detail displayed alongside a primary localized error heading,
 * omitting duplicates when the sanitized message matches `fallback`.
 * @param error - Unknown thrown error or raw error string.
 * @param fallback - Primary localized error message already shown to the user.
 * @param localeHint - Optional BCP-47 locale tag.
 * @returns Sanitized detail string, or `null` when it duplicates `fallback`.
 */
export function formatPetFailureDetail(error: unknown, fallback: string, localeHint?: string): string | null {
  const friendly = formatFriendlyPetError(error, fallback, localeHint)
  return friendly === fallback ? null : friendly
}
