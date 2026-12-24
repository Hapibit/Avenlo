/**
 * Loopback-only NapCat WebUI HTTP client with Credential caching, concurrent login deduplication,
 * single-shot auth-expiry retry, and human-readable Chinese diagnostics.
 * Adapted from `xingzhu/dsh-dafeiyu-home/lib/webui.mjs` (MIT).
 *
 * @module packages/avenlo/qq/src/napcat-webui.ts
 */

import { createHash } from 'node:crypto'
import type { LoggerLike } from './types.ts'

/** Default NapCat WebUI loopback origin. */
export const DEFAULT_WEBUI_BASE_URL = 'http://127.0.0.1:6099' as const
/** Default single-request timeout in milliseconds. */
export const DEFAULT_WEBUI_TIMEOUT_MS = 8_000 as const

const CREDENTIAL_TTL_MS = 60 * 60 * 1000
const CREDENTIAL_REFRESH_BEFORE_MS = 5 * 60 * 1000
const LOGIN_PATH = '/api/auth/login'

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/** Error kind classification for `NapCatWebUIError`. */
export type NapCatWebUIErrorKind = 'config' | 'security' | 'env' | 'format' | 'auth' | 'api' | 'network' | 'timeout' | 'connect' | 'empty' | 'disposed'

/** Structured error thrown by `NapCatWebUI` with human-readable Chinese `message`. */
export class NapCatWebUIError extends Error {
  /** NapCat API response code, if present. */
  readonly code: number | undefined
  /** HTTP status code returned by the WebUI server (0 for network errors). */
  readonly httpStatus: number
  /** Request path or URL associated with the failure. */
  readonly path: string
  /** High-level error classification for caller retry/polling control. */
  readonly kind: NapCatWebUIErrorKind
  /** Raw diagnostic detail string from NapCat or the network stack. */
  readonly detail: string

  constructor(
    message: string,
    info: {
      readonly code?: number | undefined
      readonly httpStatus?: number | undefined
      readonly path?: string | undefined
      readonly kind?: NapCatWebUIErrorKind | undefined
      readonly detail?: string | undefined
      readonly cause?: unknown
    } = {},
  ) {
    super(message, info.cause !== undefined ? { cause: info.cause } : undefined)
    this.name = 'NapCatWebUIError'
    this.code = info.code
    this.httpStatus = info.httpStatus ?? 0
    this.path = info.path ?? ''
    this.kind = info.kind ?? 'api'
    this.detail = info.detail ?? ''
  }
}

const MESSAGE_HINTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^QQ Is Logined$/i, 'QQ 已经登录了，不用再扫二维码'],
  [/^QRCode Get Error$/i, 'NapCat 还没生成好二维码（可能仍在启动），稍后再点「刷新二维码」'],
  [/^uin is empty$/i, '快速登录缺少 QQ 号'],
  [/^token is invalid$/i, 'WebUI token 不对：NapCat 重启后 token 可能变了，请重新读取 token'],
  [/^token is empty$/i, '请求里缺少 token'],
  [/^login rate limit$/i, 'WebUI 登录太频繁（默认每分钟最多 3 次），请等一分钟再试'],
  [/^Unauthorized$/i, 'WebUI 登录态失效了（Credential 过期或 NapCat 重启）'],
  [/^Authorization Failed$/i, 'WebUI 鉴权失败（Credential 不对）'],
  [/^Server token not initialized$/i, 'NapCat WebUI 还没初始化完成，稍等几秒再试'],
  [/^QRCode Refresh Error/i, '刷新二维码失败（NapCat 登录服务可能还没就绪）'],
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : '未知错误'
}

function humanMessage(message: string): string {
  const text = message.trim()
  if (!text) return 'NapCat WebUI 返回了错误（没有 message）'
  for (const [pattern, hint] of MESSAGE_HINTS) {
    if (pattern.test(text)) return `${hint}（NapCat 原文：${text}）`
  }
  return `NapCat WebUI 返回错误：${text}`
}

const AUTH_ERROR_RE = new RegExp(
  'unauthorized|authorization failed|token has been revoked|'
  + 'token is invalid|token is empty|server token not initialized',
  'i',
)

function isAuthError(message: string, httpStatus: number): boolean {
  if (httpStatus === 401 || httpStatus === 403) return true
  return AUTH_ERROR_RE.test(message)
}

function normalizeApiPath(path: string): string {
  let value = path.trim()
  if (!value) throw new NapCatWebUIError('NapCat WebUI 调用缺少接口路径', { kind: 'config' })
  if (/^https?:\/\//i.test(value)) throw new NapCatWebUIError(`接口路径不能是完整 URL：${value}`, { kind: 'config' })
  if (!value.startsWith('/')) value = `/${value}`
  if (!/^\/api(\/|$)/i.test(value)) value = `/api${value}`
  return value
}

/**
 * Compute NapCat WebUI login password hash (`sha256(token + ".napcat")` hex).
 * @param token - Raw WebUI token string.
 * @returns Lowercase hex SHA-256 digest.
 */
export function hashWebuiToken(token: string): string {
  return createHash('sha256').update(`${token}.napcat`).digest('hex')
}

/**
 * Normalize and enforce loopback-only origin for a NapCat WebUI URL to prevent SSRF.
 * Maps `0.0.0.0` / `::` to `127.0.0.1` and rejects non-loopback hosts or URL credentials.
 * @param baseUrl - Candidate WebUI URL (may omit protocol or port).
 * @returns Normalized loopback `origin` (e.g. `http://127.0.0.1:6099`).
 */
export function normalizeLoopbackWebuiUrl(baseUrl?: string): string {
  let text = (baseUrl ?? '').trim() || DEFAULT_WEBUI_BASE_URL
  if (!/^https?:\/\//i.test(text)) text = `http://${text}`
  let url: URL
  try {
    url = new URL(text)
  } catch (err) {
    throw new NapCatWebUIError(`NapCat WebUI 地址格式不对：${text}（示例 http://127.0.0.1:6099）`, {
      kind: 'config',
      cause: err,
    })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new NapCatWebUIError(`NapCat WebUI 仅支持 http/https 协议：${url.protocol}`, { kind: 'security' })
  }
  if (url.username || url.password) {
    throw new NapCatWebUIError('NapCat WebUI 地址不允许包含用户名或密码', { kind: 'security' })
  }
  const hostLower = url.hostname.toLowerCase()
  if (hostLower === '0.0.0.0' || hostLower === '::' || hostLower === '[::]') {
    url.hostname = '127.0.0.1'
  } else if (!LOOPBACK_HOSTS.has(hostLower)) {
    throw new NapCatWebUIError(
      `出于安全限制，NapCat WebUI 仅允许连接本机回环地址（127.0.0.1 / localhost / [::1]），已拒绝：${url.hostname}`,
      { kind: 'security' },
    )
  }
  if (!url.port && url.protocol === 'http:') url.port = '6099'
  return url.origin
}

/** Normalized NapCat `CheckLoginStatus` response payload. */
export interface NapCatLoginStatus {
  readonly isLogin: boolean
  readonly isOffline: boolean
  readonly loginPhase: string
  readonly qrLoginAccepted: boolean
  readonly coreReady: boolean
  readonly qrcodeurl: string
  readonly loginError: string
}

/** Normalized quick-login account item returned by NapCat WebUI. */
export interface NapCatQuickLoginEntry {
  readonly uin: string
  readonly nickname: string
  readonly avatarUrl: string
  readonly isQuickLogin: boolean
}

/** Options constructing a `NapCatWebUI` client. */
export interface NapCatWebUIOptions {
  readonly baseUrl?: string | undefined
  readonly token: string
  readonly log?: LoggerLike | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly timeoutMs?: number | undefined
  readonly now?: (() => number) | undefined
}

function normalizeQuickList(data: unknown): NapCatQuickLoginEntry[] {
  const list = Array.isArray(data)
    ? data
    : (isRecord(data) && Array.isArray(data.list) ? data.list : [])
  const out: NapCatQuickLoginEntry[] = []
  for (const item of list) {
    if (typeof item === 'string' || typeof item === 'number') {
      const uin = String(item).replace(/\D/gu, '')
      if (uin) out.push({ uin, nickname: '', avatarUrl: '', isQuickLogin: true })
      continue
    }
    if (!isRecord(item)) continue
    const rawUin = item.uin ?? item.uid ?? item.user_id ?? item.userId
    const uin = typeof rawUin === 'string' || typeof rawUin === 'number' ? String(rawUin).replace(/\D/gu, '') : ''
    if (!uin) continue
    const rawNick = item.nickName ?? item.nickname ?? item.nick ?? item.name ?? item.nickNameA
    const rawAvatar = item.avatarUrl ?? item.avatar ?? item.faceUrl ?? item.face_url
    out.push({
      uin,
      nickname: typeof rawNick === 'string' ? rawNick : '',
      avatarUrl: typeof rawAvatar === 'string' ? rawAvatar : '',
      isQuickLogin: item.isQuickLogin !== false,
    })
  }
  return out
}

type NapCatLoginReceipt = {
  readonly ok: true
  readonly createdAt: number
  readonly expiresAt: number
  readonly cached?: boolean
}

/** Loopback-only NapCat WebUI HTTP client with Credential caching and single auth-expiry retry. */
export class NapCatWebUI {
  /** Normalized loopback origin of the NapCat WebUI server. */
  baseUrl: string
  /** Raw WebUI authentication token. */
  token: string
  /** Most recent human-readable error message recorded by this client. */
  lastError = ''
  /** Whether `dispose()` has been called on this client. */
  disposed = false

  private readonly log: LoggerLike | undefined
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly now: () => number
  private readonly disposeCtrl = new AbortController()
  private credential = ''
  private credentialCreatedAt = 0
  private credentialExpiresAt = 0
  private inFlightLogin: Promise<NapCatLoginReceipt> | null = null

  constructor(options: NapCatWebUIOptions) {
    this.baseUrl = normalizeLoopbackWebuiUrl(options.baseUrl)
    this.token = options.token.trim()
    this.log = options.log
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_WEBUI_TIMEOUT_MS
    this.now = options.now ?? Date.now
  }

  /**
   * Replace the WebUI token and invalidate any cached Credential.
   * @param token - New WebUI authentication token.
   */
  setToken(token: string): void {
    this.token = token.trim()
    this.clearCredential()
  }

  /**
   * Replace the loopback base URL and invalidate any cached Credential.
   * @param baseUrl - New candidate loopback WebUI URL.
   */
  setBaseUrl(baseUrl: string): void {
    this.baseUrl = normalizeLoopbackWebuiUrl(baseUrl)
    this.clearCredential()
  }

  /** Return `true` when the cached Credential still has more than 5 minutes before expiry. */
  get credentialFresh(): boolean {
    return this.credential.length > 0 && this.now() < this.credentialExpiresAt - CREDENTIAL_REFRESH_BEFORE_MS
  }

  private clearCredential(): void {
    this.credential = ''
    this.credentialCreatedAt = 0
    this.credentialExpiresAt = 0
  }

  /**
   * Exchange the hashed WebUI token for a Bearer Credential (`POST /api/auth/login`).
   * Concurrent callers share the same in-flight promise to respect NapCat's 3/min login rate limit.
   * @param options - Optional force-refresh settings.
   * @returns Login receipt with credential timestamps.
   */
  async login(options: { readonly force?: boolean | undefined; readonly signal?: AbortSignal | undefined } = {}): Promise<{
    readonly ok: true
    readonly createdAt: number
    readonly expiresAt: number
    readonly cached?: boolean
  }> {
    if (this.disposed) throw new NapCatWebUIError('WebUI 客户端已释放', { kind: 'disposed' })
    if (options.signal?.aborted) {
      throw new NapCatWebUIError('NapCat WebUI 请求已取消', { kind: 'timeout', path: LOGIN_PATH })
    }
    if (!options.force && this.credentialFresh) {
      return { ok: true, createdAt: this.credentialCreatedAt, expiresAt: this.credentialExpiresAt, cached: true }
    }
    if (this.inFlightLogin) {
      if (!options.signal) return this.inFlightLogin
      const callerSignal = options.signal
      return new Promise((resolve, reject) => {
        const onAbort = (): void => {
          reject(new NapCatWebUIError('NapCat WebUI 请求已取消', { kind: 'timeout', path: LOGIN_PATH }))
        }
        callerSignal.addEventListener('abort', onAbort, { once: true })
        this.inFlightLogin?.then(
          (res) => { callerSignal.removeEventListener('abort', onAbort); resolve(res) },
          (err: unknown) => { callerSignal.removeEventListener('abort', onAbort); reject(err instanceof Error ? err : new Error(String(err))) },
        )
      })
    }
    const pending = this.performLogin(options.signal).finally(() => {
      this.inFlightLogin = null
    })
    this.inFlightLogin = pending
    return pending
  }

  private async performLogin(
    signal?: AbortSignal,
  ): Promise<{ readonly ok: true; readonly createdAt: number; readonly expiresAt: number }> {
    if (!this.token) {
      throw new NapCatWebUIError(
        '还没有 NapCat WebUI token：请先安装/启动托管 NapCat，或在外部模式填入 WebUI token',
        { kind: 'config' },
      )
    }
    const hash = hashWebuiToken(this.token)
    const { status, payload, text } = await this.rawRequest(LOGIN_PATH, { hash }, 'POST', '', this.timeoutMs, signal)
    if (!isRecord(payload)) {
      throw new NapCatWebUIError(
        `NapCat WebUI 登录接口返回的不是 JSON（HTTP ${status}）：请检查本机端口是否指向 NapCat`,
        { kind: 'format', httpStatus: status, path: LOGIN_PATH, detail: text.slice(0, 200) },
      )
    }
    const detail = typeof payload.message === 'string' ? payload.message : ''
    if (payload.code !== 0) {
      const err = new NapCatWebUIError(humanMessage(detail), {
        code: typeof payload.code === 'number' ? payload.code : undefined,
        httpStatus: status,
        path: LOGIN_PATH,
        detail,
        kind: isAuthError(detail, status) ? 'auth' : 'api',
      })
      this.lastError = err.message
      throw err
    }
    const data = isRecord(payload.data) ? payload.data : {}
    if (data.require2FA === true) {
      const err = new NapCatWebUIError(
        '这个 NapCat WebUI 开启了两步验证（2FA），暂不支持自动登录：请在 NapCat WebUI 里关闭 2FA 后再试',
        { kind: 'auth', path: LOGIN_PATH },
      )
      this.lastError = err.message
      throw err
    }
    const credential = typeof data.Credential === 'string' ? data.Credential : ''
    if (!credential) {
      throw new NapCatWebUIError('NapCat WebUI 登录成功但没返回 Credential（版本可能不兼容）', {
        kind: 'format',
        path: LOGIN_PATH,
        detail: JSON.stringify(data).slice(0, 200),
      })
    }
    const at = this.now()
    this.credential = credential
    this.credentialCreatedAt = at
    this.credentialExpiresAt = at + CREDENTIAL_TTL_MS
    this.lastError = ''
    this.log?.info?.('[avenlo-qq/webui] NapCat WebUI login succeeded (credential cached 1h)')
    return { ok: true, createdAt: at, expiresAt: this.credentialExpiresAt }
  }

  /**
   * Call an authenticated NapCat WebUI endpoint, retrying once after re-login on auth expiry.
   * @param path - Relative WebUI API path.
   * @param body - Optional JSON request body.
   * @param opts - HTTP method, timeout, and auth-retry options.
   * @returns Parsed `data` payload returned by NapCat WebUI.
   */
  async call(
    path: string,
    body: Record<string, unknown> = {},
    opts: {
      readonly method?: 'GET' | 'POST' | undefined
      readonly timeoutMs?: number | undefined
      readonly retryOnAuth?: boolean | undefined
      readonly signal?: AbortSignal | undefined
    } = {},
  ): Promise<unknown> {
    if (this.disposed) throw new NapCatWebUIError('WebUI 客户端已释放', { kind: 'disposed' })
    const apiPath = normalizeApiPath(path)
    const method = opts.method ?? 'POST'
    const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : this.timeoutMs
    const retryOnAuth = opts.retryOnAuth !== false

    let lastErr: NapCatWebUIError | null = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!this.credentialFresh) await this.login({ signal: opts.signal })
      const { status, payload, text } = await this.rawRequest(apiPath, body, method, this.credential, timeoutMs, opts.signal)
      if (!isRecord(payload)) {
        const err = new NapCatWebUIError(`NapCat WebUI 返回的不是 JSON（HTTP ${status}）：${apiPath}`, {
          kind: 'format',
          httpStatus: status,
          path: apiPath,
          detail: text.slice(0, 200),
        })
        this.lastError = err.message
        throw err
      }
      if (payload.code === 0) return payload.data ?? null
      const detail = typeof payload.message === 'string' ? payload.message : ''
      const authLike = isAuthError(detail, status)
      const err = new NapCatWebUIError(humanMessage(detail), {
        code: typeof payload.code === 'number' ? payload.code : undefined,
        httpStatus: status,
        path: apiPath,
        detail,
        kind: authLike ? 'auth' : 'api',
      })
      this.lastError = err.message
      if (authLike && retryOnAuth && attempt === 0) {
        this.log?.warn?.('[avenlo-qq/webui] WebUI credential expired; re-authenticating once')
        this.clearCredential()
        lastErr = err
        continue
      }
      throw err
    }
    throw lastErr ?? new NapCatWebUIError(`调用 ${apiPath} 失败`, { path: apiPath })
  }

  private async rawRequest(
    apiPath: string,
    body: Record<string, unknown>,
    method: 'GET' | 'POST',
    authHeader: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ readonly status: number; readonly payload: unknown; readonly text: string }> {
    const url = `${this.baseUrl}${apiPath}`
    const headers: Record<string, string> = { accept: 'application/json' }
    let payloadBody: string | undefined
    if (method !== 'GET') {
      headers['content-type'] = 'application/json'
      payloadBody = JSON.stringify(body)
    }
    if (authHeader) headers.authorization = `Bearer ${authHeader}`

    const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs), this.disposeCtrl.signal]
    if (signal) signals.push(signal)
    const requestSignal = AbortSignal.any(signals)

    let response: Response
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        ...(payloadBody !== undefined ? { body: payloadBody } : {}),
        redirect: 'error',
        signal: requestSignal,
      })
    } catch (err) {
      if (this.disposed || this.disposeCtrl.signal.aborted) {
        throw new NapCatWebUIError('WebUI 客户端已释放', { kind: 'disposed', path: url, cause: err })
      }
      throw this.wrapNetworkError(err, url, timeoutMs)
    }
    let text = ''
    try {
      text = await response.text()
    } catch (err) {
      this.log?.warn?.(`[avenlo-qq/webui] failed to read response text: ${errorMessageOf(err)}`)
    }
    let payload: unknown = null
    if (text) {
      try {
        payload = JSON.parse(text)
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err
        payload = null
      }
    }
    return { status: response.status, payload, text }
  }

  private wrapNetworkError(error: unknown, url: string, timeoutMs: number): NapCatWebUIError {
    const errObj = error instanceof Error ? error : null
    const cause = errObj && isRecord(errObj.cause) ? errObj.cause : null
    const causeCode = (typeof cause?.code === 'string' ? cause.code : '')
      || (isRecord(error) && typeof error.code === 'string' ? error.code : '')
    const name = errObj?.name ?? ''
    const isTimeout = name === 'TimeoutError'
      || name === 'AbortError'
      || causeCode === 'UND_ERR_CONNECT_TIMEOUT'
      || causeCode === 'ETIMEDOUT'

    let kind: NapCatWebUIErrorKind = 'network'
    let message: string
    if (isTimeout) {
      kind = 'timeout'
      message = `请求 NapCat WebUI 超时（${Math.round(timeoutMs / 1000)} 秒）：${url}。若 NapCat 刚启动，请稍后再试`
    } else if (causeCode === 'ECONNREFUSED') {
      kind = 'connect'
      message = `连不上 NapCat WebUI（${url}）：可能 NapCat 还没启动，或端口填错了`
    } else if (causeCode === 'ECONNRESET' || causeCode === 'EPIPE') {
      kind = 'connect'
      message = `连接 NapCat WebUI 被重置（${url}）：NapCat 可能刚重启，稍后再试`
    } else {
      message = `连接 NapCat WebUI 失败（${url}）：${errorMessageOf(error)}`
    }
    const wrapped = new NapCatWebUIError(message, { kind, path: url, detail: errorMessageOf(error), cause: error })
    this.lastError = wrapped.message
    return wrapped
  }

  /**
   * Request the current QQ QR login URL (`POST /api/QQLogin/GetQQLoginQrcode`).
   * @param opts - Optional cancellation signal.
   * @returns Object containing the QR login URL payload.
   */
  async getQr(opts?: { readonly signal?: AbortSignal | undefined }): Promise<{ readonly qrcode: string }> {
    const data = await this.call('/api/QQLogin/GetQQLoginQrcode', {}, { signal: opts?.signal })
    const qrcode = isRecord(data) && typeof data.qrcode === 'string' ? data.qrcode.trim() : ''
    if (!qrcode) {
      throw new NapCatWebUIError('NapCat 还没生成二维码（可能仍在启动），稍后再点「刷新二维码」', {
        kind: 'empty',
        path: '/api/QQLogin/GetQQLoginQrcode',
      })
    }
    return { qrcode }
  }

  /**
   * Poll QQ login progress (`POST /api/QQLogin/CheckLoginStatus`).
   * @param opts - Optional cancellation signal.
   * @returns Normalized NapCat login status snapshot.
   */
  async checkStatus(opts?: { readonly signal?: AbortSignal | undefined }): Promise<NapCatLoginStatus> {
    const data = await this.call('/api/QQLogin/CheckLoginStatus', {}, { signal: opts?.signal })
    const v = isRecord(data) ? data : {}
    return {
      isLogin: v.isLogin === true,
      isOffline: v.isOffline === true,
      loginPhase: typeof v.loginPhase === 'string' ? v.loginPhase : '',
      qrLoginAccepted: v.qrLoginAccepted === true,
      coreReady: v.coreReady === true,
      qrcodeurl: typeof v.qrcodeurl === 'string' ? v.qrcodeurl : '',
      loginError: typeof v.loginError === 'string' ? v.loginError : '',
    }
  }

  /**
   * Force a fresh QR code (`POST /api/QQLogin/RefreshQRcode`).
   * @returns Refreshed QR payload and whether NapCat is restarting.
   */
  async refreshQr(): Promise<{ readonly qrcodeurl: string; readonly restarting: boolean }> {
    const data = await this.call('/api/QQLogin/RefreshQRcode')
    const v = isRecord(data) ? data : {}
    return {
      qrcodeurl: typeof v.qrcodeurl === 'string' ? v.qrcodeurl : '',
      restarting: v.restarting === true,
    }
  }

  /**
   * List cached quick-login accounts (`GetQuickLoginListNew` with fallback to `GetQuickLoginList`).
   * @returns Normalized quick-login account entries.
   */
  async quickList(): Promise<NapCatQuickLoginEntry[]> {
    let data: unknown
    try {
      data = await this.call('/api/QQLogin/GetQuickLoginListNew')
    } catch (newErr) {
      try {
        data = await this.call('/api/QQLogin/GetQuickLoginList')
      } catch (legacyErr) {
        this.log?.warn?.(`[avenlo-qq/webui] fallback GetQuickLoginList failed: ${errorMessageOf(legacyErr)}`)
        throw newErr
      }
    }
    return normalizeQuickList(data)
  }

  /**
   * Trigger quick login for a previously authenticated QQ number.
   * @param uin - Target QQ number.
   * @returns Raw WebUI API response data.
   */
  async quickLogin(uin: string): Promise<unknown> {
    const digits = uin.replace(/\D/gu, '')
    if (!digits) throw new NapCatWebUIError('快速登录需要有效的 QQ 号', { kind: 'config' })
    return this.call('/api/QQLogin/SetQuickLogin', { uin: digits })
  }

  /**
   * Read the authenticated QQ account info (`POST /api/QQLogin/GetQQLoginInfo`).
   * @returns Account info key-value map.
   */
  async getLoginInfo(): Promise<Record<string, unknown>> {
    const data = await this.call('/api/QQLogin/GetQQLoginInfo')
    return isRecord(data) ? data : {}
  }

  /**
   * Read OneBot v11 configuration (`POST /api/OB11Config/GetConfig`), parsing JSON strings if wrapped.
   * @returns Parsed OneBot v11 config object or `null`.
   */
  async getOb11Config(): Promise<Record<string, unknown> | null> {
    const data = await this.call('/api/OB11Config/GetConfig')
    if (typeof data === 'string') {
      try {
        const parsed: unknown = JSON.parse(data)
        return isRecord(parsed) ? parsed : null
      } catch (err) {
        if (err instanceof SyntaxError) return null
        throw err
      }
    }
    if (isRecord(data) && typeof data.config === 'string') {
      try {
        const parsed: unknown = JSON.parse(data.config)
        return isRecord(parsed) ? parsed : data
      } catch (err) {
        if (err instanceof SyntaxError) return data
        throw err
      }
    }
    return isRecord(data) ? data : null
  }

  /**
   * Write OneBot v11 configuration as a JSON string (`POST /api/OB11Config/SetConfig`).
   * @param config - OneBot v11 config object or serialized JSON string.
   * @returns Receipt containing raw WebUI response data.
   */
  async setOb11Config(config: Record<string, unknown> | string): Promise<{ readonly ok: true; readonly data: unknown }> {
    const text = typeof config === 'string' ? config : JSON.stringify(config)
    const data = await this.call('/api/OB11Config/SetConfig', { config: text })
    return { ok: true, data }
  }

  /** Best-effort logout of the active WebUI Credential (`POST /api/auth/logout`), always clearing local cache. */
  async logout(): Promise<void> {
    if (!this.disposed && this.credential) {
      try {
        await this.call('/api/auth/logout', {}, { retryOnAuth: false })
      } catch (err) {
        this.log?.warn?.(`[avenlo-qq/webui] WebUI logout skipped: ${errorMessageOf(err)}`)
      }
    }
    this.clearCredential()
  }

  /** Release cached credentials, abort any in-flight WebUI requests, and prevent further requests. */
  dispose(): void {
    this.disposed = true
    if (!this.disposeCtrl.signal.aborted) {
      this.disposeCtrl.abort(new Error('WebUI client disposed'))
    }
    this.clearCredential()
    this.token = ''
  }
}
