/**
 * Bounded, SSRF- and credential-safe connection probe for local loopback and remote HTTPS
 * OpenAI-compatible embedding endpoints.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/embedding-probe
 */

import { reportKnowledgeUnexpectedFallback } from './events.ts'
import type {
  EmbeddingProbeRequest,
  EmbeddingProbeResult,
} from './types.ts'

export type {
  EmbeddingProbeFailure,
  EmbeddingProbeRequest,
  EmbeddingProbeResult,
  EmbeddingProbeSuccess,
} from './types.ts'

/** Minimal fetch signature accepted for deterministic offline embedding probe tests. */
export type EmbeddingProbeFetch = (
  input: string,
  init?: RequestInit,
) => Promise<
  Pick<Response, 'ok' | 'status' | 'json'> & {
    readonly text?: () => Promise<string>
    readonly body?: Response['body']
  }
>

/** Options controlling {@link testEmbeddingConnection}. */
export interface TestEmbeddingConnectionOptions {
  /** Bounded probe timeout in milliseconds (clamped to `<= 8000`, defaults to `8000`). */
  readonly timeoutMs?: number
  /** Optional caller cancellation signal composed with the probe timeout. */
  readonly signal?: AbortSignal
  /** Injectable fetch implementation for deterministic offline testing. */
  readonly fetch?: EmbeddingProbeFetch
}

/** Default timeout budget in milliseconds for embedding connection probes. */
export const DEFAULT_EMBEDDING_PROBE_TIMEOUT_MS = 8_000

/** Hard upper bound in milliseconds for embedding connection probes. */
export const MAX_EMBEDDING_PROBE_TIMEOUT_MS = 8_000

const MAX_ERROR_LENGTH = 200
const LOOPBACK_HOSTS = new Set<string>(['localhost', '127.0.0.1', '[::1]'])
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function measureLatencyMs(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt))
}

function resolveProbeTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) return DEFAULT_EMBEDDING_PROBE_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('探测超时时间必须是大于 0 的有限毫秒数。')
  }
  return Math.min(MAX_EMBEDDING_PROBE_TIMEOUT_MS, Math.ceil(timeoutMs))
}

/**
 * Redact known API secrets, bearer tokens, common key prefixes, and embedded URL credentials
 * from an error string before surfacing it to callers or UI.
 * @param text - Raw error or response message text.
 * @param secret - Optional explicit API key used during the request.
 * @returns Single-line, length-bounded, redacted diagnostic text.
 */
export function redactEmbeddingProbeSecrets(text: string, secret?: string): string {
  let sanitized = text
  if (secret !== undefined && secret.length > 0) {
    sanitized = sanitized.replaceAll(secret, '[REDACTED]')
    const encoded = encodeURIComponent(secret)
    if (encoded !== secret) {
      sanitized = sanitized.replaceAll(encoded, '[REDACTED]')
    }
  }
  sanitized = sanitized
    .replace(/\bBearer\s+\S+/giu, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/gu, '[REDACTED]')
    .replace(/https?:\/\/[^/\s@]+@/giu, 'https://[REDACTED]@')
    .replace(/\s+/gu, ' ')
    .trim()
  if (sanitized.length <= MAX_ERROR_LENGTH) return sanitized
  return `${sanitized.slice(0, MAX_ERROR_LENGTH - 1)}…`
}

function hasCanonicalLoopbackAuthority(rawUrl: string): boolean {
  const schemeSep = rawUrl.indexOf('://')
  if (schemeSep < 0) return false
  const rest = rawUrl.slice(schemeSep + 3)
  const authorityEnd = rest.search(/[/?#]/u)
  const authority = (authorityEnd < 0 ? rest : rest.slice(0, authorityEnd)).toLowerCase()
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/u.test(authority)
}

/**
 * Strictly validate and normalize an embedding endpoint URL.
 * Allows `https://` for remote or loopback hosts and `http://` only for canonical literal
 * loopback authorities (`localhost`, `127.0.0.1`, `[::1]`). Rejects obfuscated loopback encodings
 * (such as `0x7f000001`, `127.1`, or `0177.0.0.1`), credentials, query strings, fragments,
 * non-HTTP(S) schemes, backslashes, and control characters. Normalizes bare origins and
 * `/v1` base paths to `/v1/embeddings` while preserving explicit `/embeddings` paths.
 * @param rawEndpoint - User-supplied base URL or full embeddings endpoint URL.
 * @returns Normalized embeddings endpoint URL ready for `POST` requests.
 */
export function normalizeEmbeddingProbeEndpoint(rawEndpoint: string): string {
  if (CONTROL_CHAR_PATTERN.test(rawEndpoint)) {
    throw new Error('接口地址不能包含控制字符或换行符。')
  }
  const input = rawEndpoint.trim()
  if (input.length === 0) {
    throw new Error('接口地址不能为空。')
  }
  if (/[?#\\\s]/u.test(input)) {
    throw new Error('接口地址不能包含查询参数、片段、反斜杠或空白字符。')
  }
  const authority = /^https?:\/\/([^/\\\s?#]+)(?:\/|$)/iu.exec(input)?.[1]
  if (authority === undefined) {
    throw new Error('仅支持 HTTP(S) 协议的接口地址。')
  }
  if (authority.includes('@')) {
    throw new Error('接口地址不能包含嵌入凭据。')
  }
  const parsed = URL.parse(input)
  if (
    parsed === null
    || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.search !== ''
    || parsed.hash !== ''
  ) {
    throw new Error('接口地址格式无效，仅支持无凭据、无查询参数、无片段的 HTTP(S) 地址。')
  }
  if (
    parsed.protocol === 'http:'
    && (!LOOPBACK_HOSTS.has(parsed.hostname) || !hasCanonicalLoopbackAuthority(input))
  ) {
    throw new Error('仅允许对本机环回地址（localhost、127.0.0.1、[ ::1 ]）使用 HTTP，远端地址必须使用 HTTPS。')
  }

  const trimmedPath = parsed.pathname.replace(/\/+$/u, '')
  let normalizedPath: string
  if (trimmedPath === '') {
    normalizedPath = '/v1/embeddings'
  } else if (trimmedPath.endsWith('/embeddings')) {
    normalizedPath = trimmedPath
  } else if (trimmedPath.endsWith('/v1')) {
    normalizedPath = `${trimmedPath}/embeddings`
  } else {
    normalizedPath = trimmedPath
  }

  return `${parsed.origin}${normalizedPath}`
}

function extractErrorDetailFromBody(rawBody: string): string {
  const trimmed = rawBody.trim()
  if (trimmed.length === 0) return ''
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (isPlainObject(parsed)) {
      if (isPlainObject(parsed.error) && typeof parsed.error.message === 'string') {
        return parsed.error.message
      }
      if (typeof parsed.error === 'string') return parsed.error
      if (typeof parsed.message === 'string') return parsed.message
    }
  } catch (error: unknown) {
    // Non-JSON error bodies fall through to safe plain-text extraction.
    if (!(error instanceof SyntaxError)) {
      reportKnowledgeUnexpectedFallback('embedding-probe-error-json', error, undefined, true)
    }
  }
  if (/^\s*<(?:!doctype|html)\b/iu.test(trimmed)) return ''
  return trimmed.slice(0, 300)
}

function extractEmbeddingDimensions(payload: unknown): number | null {
  if (!isPlainObject(payload) || !Array.isArray(payload.data) || payload.data.length === 0) {
    return null
  }
  const first: unknown = payload.data[0]
  if (!isPlainObject(first) || !Array.isArray(first.embedding) || first.embedding.length === 0) {
    return null
  }
  const vector: readonly unknown[] = first.embedding
  for (const item of vector) {
    if (typeof item !== 'number' || !Number.isFinite(item)) {
      return null
    }
  }
  return vector.length
}

/**
 * Send a minimal single-token embedding probe (`POST { model, input: ['Avenlo'] }`) to verify
 * endpoint reachability, authentication, and returned vector dimensions.
 * Enforces strict URL validation, `redirect: 'error'`, `credentials: 'omit'`, bounded timeout (`<= 8000ms`),
 * and secret redaction on every error path.
 * @param request - Target endpoint URL, model name, optional provider hint, and optional API key.
 * @param options - Optional bounded timeout, caller abort signal, and fetch override for testing.
 * @returns Discriminated success result with `dimensions` and `latencyMs`, or redacted error result.
 */
export async function testEmbeddingConnection(
  request: EmbeddingProbeRequest,
  options: TestEmbeddingConnectionOptions = {},
): Promise<EmbeddingProbeResult> {
  const callerSignal = options.signal
  callerSignal?.throwIfAborted()

  let timeoutMs: number
  let endpoint: string
  try {
    timeoutMs = resolveProbeTimeoutMs(options.timeoutMs)
    endpoint = normalizeEmbeddingProbeEndpoint(request.endpoint)
  } catch (error) {
    return {
      ok: false,
      latencyMs: 0,
      error: redactEmbeddingProbeSecrets(error instanceof Error ? error.message : String(error)),
    }
  }

  if (CONTROL_CHAR_PATTERN.test(request.model)) {
    return { ok: false, latencyMs: 0, error: '模型名称不能包含控制字符或换行符。' }
  }
  const model = request.model.trim()
  if (model.length === 0) {
    return { ok: false, latencyMs: 0, error: '模型名称不能为空。' }
  }

  if (request.apiKey !== undefined && CONTROL_CHAR_PATTERN.test(request.apiKey)) {
    return { ok: false, latencyMs: 0, error: 'API 密钥包含非法控制字符。' }
  }
  const trimmedKey = request.apiKey?.trim()
  const apiKey = trimmedKey !== undefined && trimmedKey.length > 0 ? trimmedKey : undefined

  const fetchImpl: EmbeddingProbeFetch = options.fetch ?? globalThis.fetch
  const startedAt = performance.now()
  const timeoutController = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onCallerAbort: (() => void) | undefined

  const abortRace = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const timeoutError = new Error(`请求超时（${timeoutMs} ms）`)
      timeoutController.abort(timeoutError)
      reject(timeoutError)
    }, timeoutMs)

    if (callerSignal !== undefined) {
      onCallerAbort = () => {
        reject(callerSignal.reason instanceof Error ? callerSignal.reason : new Error('Probe aborted'))
      }
      callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    }
  })

  const signal = callerSignal === undefined
    ? timeoutController.signal
    : AbortSignal.any([callerSignal, timeoutController.signal])

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...(apiKey === undefined ? {} : { Authorization: `Bearer ${apiKey}` }),
  }

  const probePromise = (async (): Promise<EmbeddingProbeResult> => {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers,
      body: JSON.stringify({ model, input: ['Avenlo'] }),
      signal,
    })

    if (!response.ok) {
      let detail = ''
      if (typeof response.text === 'function') {
        try {
          detail = extractErrorDetailFromBody(await response.text())
        } catch (error: unknown) {
          // Body read failure still reports HTTP status cleanly.
          reportKnowledgeUnexpectedFallback('embedding-probe-error-body', error, undefined, true)
        }
      } else {
        void response.body?.cancel().catch(() => undefined)
      }
      const redactedDetail = detail.length > 0 ? redactEmbeddingProbeSecrets(detail, apiKey) : ''
      return {
        ok: false,
        latencyMs: measureLatencyMs(startedAt),
        error: redactedDetail.length > 0 ? `HTTP ${response.status}: ${redactedDetail}` : `HTTP ${response.status}`,
      }
    }

    const payload: unknown = await response.json()
    const dimensions = extractEmbeddingDimensions(payload)
    if (dimensions === null) {
      return {
        ok: false,
        latencyMs: measureLatencyMs(startedAt),
        error: '服务返回的数据格式无效：缺少非空有限数值向量 data[0].embedding。',
      }
    }

    return {
      ok: true,
      dimensions,
      latencyMs: measureLatencyMs(startedAt),
      endpoint,
      model,
    }
  })()

  void probePromise.catch(() => undefined)

  try {
    return await Promise.race([probePromise, abortRace])
  } catch (error) {
    if (callerSignal?.aborted) {
      callerSignal.throwIfAborted()
    }
    if (timeoutController.signal.aborted) {
      return {
        ok: false,
        latencyMs: measureLatencyMs(startedAt),
        error: `请求超时（${timeoutMs} ms）`,
      }
    }
    const rawMessage = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
    const redacted = redactEmbeddingProbeSecrets(rawMessage, apiKey)
    return {
      ok: false,
      latencyMs: measureLatencyMs(startedAt),
      error: redacted.length > 0 ? redacted : '连接失败',
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (callerSignal !== undefined && onCallerAbort !== undefined) {
      callerSignal.removeEventListener('abort', onCallerAbort)
    }
  }
}
