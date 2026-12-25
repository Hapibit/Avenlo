/**
 * Bilibili Passport QR login persisted in SQLite `companion_kv` (`avenlo_qq:bili_auth_v1`).
 * Never exposes raw cookies in UI snapshots; supplies read-only `Cookie` header to `video-surf.ts`.
 * Adapted from `xingzhu/dsh-dafeiyu-home/lib/bili/qrlogin.mjs` (MIT).
 *
 * @module packages/avenlo/qq/src/bili-qr-login.ts
 */

import { COMPANION_KV_DDL } from './config-store.ts'
import { isRecord, maskIdentifier } from './qq-shared-utils.ts'
import { renderQrSvgDataUrl } from './qr-svg.ts'
import {
  asSqlString,
  resolveSqlRunner,
  type AvenloSqlSource,
  type LoggerLike,
  type QqBiliLoginPhase,
  type QqLoginStateSnapshot,
  type SqlRunner,
} from './types.ts'

/** KV key storing Bilibili QR login credentials inside `companion_kv`. */
export const BILI_AUTH_KV_KEY = 'avenlo_qq:bili_auth_v1' as const

const BILI_PASSPORT = 'https://passport.bilibili.com'
const BILI_NAV_URL = 'https://api.bilibili.com/x/web-interface/nav'
const BILI_MOBILE_UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36'
const BILI_REFERER = 'https://www.bilibili.com/'
const REQUEST_TIMEOUT_MS = 15_000

/** Persisted Bilibili session credentials stored under `avenlo_qq:bili_auth_v1`. */
export interface PersistedBiliAuth {
  readonly SESSDATA: string
  readonly bili_jct: string
  readonly buvid3: string
  readonly buvid4: string
  readonly DedeUserID: string
  readonly DedeUserID__ckMd5: string
  readonly uname: string
  readonly savedAtMs: number
}

/** Result returned by `BiliQrLoginService.generateQr()`. */
export type BiliQrGenerateResult =
  | { readonly ok: true; readonly qrKey: string; readonly qrDataUrl: string }
  | { readonly ok: false; readonly error: string }

/** Result returned by `BiliQrLoginService.pollQr()`. */
export type BiliQrPollResult =
  | { readonly ok: true; readonly phase: QqBiliLoginPhase; readonly message: string }
  | { readonly ok: false; readonly error: string }

function parsePersistedBiliAuth(rawJson: string): PersistedBiliAuth | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (err) {
    if (err instanceof SyntaxError) return null
    throw err
  }
  if (!isRecord(parsed)) return null
  const sessdata = asSqlString(parsed.SESSDATA).trim()
  if (!sessdata) return null
  return {
    SESSDATA: sessdata,
    bili_jct: asSqlString(parsed.bili_jct).trim(),
    buvid3: asSqlString(parsed.buvid3).trim(),
    buvid4: asSqlString(parsed.buvid4).trim(),
    DedeUserID: asSqlString(parsed.DedeUserID).trim(),
    DedeUserID__ckMd5: asSqlString(parsed.DedeUserID__ckMd5).trim(),
    uname: asSqlString(parsed.uname).trim(),
    savedAtMs: typeof parsed.savedAtMs === 'number' && Number.isFinite(parsed.savedAtMs) ? parsed.savedAtMs : 0,
  }
}

function extractCookiesFromResponse(response: Response, callbackUrl: string): Record<string, string> {
  const cookies: Record<string, string> = {}
  const setCookieList: string[] = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie') ?? ''] : [])
  for (const header of setCookieList) {
    const m = /^([^=\s]+)=([^;]*)/u.exec(header.trim())
    if (m?.[1] && m[2] !== undefined) cookies[m[1]] = m[2]
  }
  if (callbackUrl) {
    try {
      const parsed = new URL(callbackUrl)
      for (const [k, v] of parsed.searchParams) {
        if (!cookies[k] && v) cookies[k] = v
      }
    } catch (err) {
      if (!(err instanceof TypeError)) throw err
    }
  }
  return cookies
}

function buildCookieString(auth: PersistedBiliAuth): string {
  const pairs: string[] = []
  if (auth.SESSDATA) pairs.push(`SESSDATA=${auth.SESSDATA}`)
  if (auth.bili_jct) pairs.push(`bili_jct=${auth.bili_jct}`)
  if (auth.buvid3) pairs.push(`buvid3=${auth.buvid3}`)
  if (auth.buvid4) pairs.push(`buvid4=${auth.buvid4}`)
  if (auth.DedeUserID) pairs.push(`DedeUserID=${auth.DedeUserID}`)
  return pairs.join('; ')
}

/** Options constructing `BiliQrLoginService`. */
export interface BiliQrLoginOptions {
  readonly fetchImpl?: typeof fetch | undefined
  readonly nowMs?: (() => number) | undefined
  readonly log?: LoggerLike | undefined
}

/** Bilibili Passport QR login state machine backed by SQLite `companion_kv`. */
export class BiliQrLoginService {
  private readonly sql: SqlRunner
  private readonly fetchImpl: typeof fetch
  private readonly nowMs: () => number
  private readonly log: LoggerLike | undefined
  private phase: QqBiliLoginPhase = 'idle'
  private qrDataUrl = ''
  private qrKey = ''
  private error = ''

  constructor(source: AvenloSqlSource, options: BiliQrLoginOptions = {}) {
    this.sql = resolveSqlRunner(source)
    this.sql.execDdl(COMPANION_KV_DDL)
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.nowMs = options.nowMs ?? Date.now
    this.log = options.log
  }

  /** Return the most recently issued QR key, if any. */
  get activeQrKey(): string {
    return this.qrKey
  }

  /**
   * Load persisted Bilibili auth credentials from `companion_kv`, or `null` when logged out.
   * @returns Validated persisted auth record or `null`.
   */
  loadAuth(): PersistedBiliAuth | null {
    return this.sql.read((prepare) => {
      const row = prepare('SELECT value_json FROM companion_kv WHERE key = ?').get(BILI_AUTH_KV_KEY)
      if (!row || typeof row.value_json !== 'string') return null
      return parsePersistedBiliAuth(row.value_json)
    }, null)
  }

  private saveAuth(auth: PersistedBiliAuth): void {
    const payload = JSON.stringify(auth)
    const now = this.nowMs()
    this.sql.writeTx((prepare) => {
      prepare(
        `INSERT INTO companion_kv (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).run(BILI_AUTH_KV_KEY, payload, now)
    }, 'qq_bili_auth')
  }

  /**
   * Build the `Cookie` header string for read-only Bilibili API requests, or `null` when logged out.
   * Never expose this value in UI snapshots or logs.
   * @returns Formatted HTTP `Cookie` header value or `null`.
   */
  getCookieHeader(): string | null {
    const auth = this.loadAuth()
    if (!auth || !auth.SESSDATA) return null
    const header = buildCookieString(auth)
    return header || null
  }

  /**
   * Generate a fresh Bilibili Passport QR code and render it as a crisp SVG data URL.
   * @returns Generated QR key and SVG data URL or error payload.
   */
  async generateQr(): Promise<BiliQrGenerateResult> {
    try {
      const res = await this.fetchImpl(`${BILI_PASSPORT}/x/passport-login/web/qrcode/generate`, {
        method: 'GET',
        headers: { 'user-agent': BILI_MOBILE_UA, referer: BILI_REFERER },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      const json: unknown = await res.json()
      if (!isRecord(json) || json.code !== 0 || !isRecord(json.data)) {
        const msg = isRecord(json) ? (asSqlString(json.message) || `code ${asSqlString(json.code)}`) : `HTTP ${res.status}`
        this.error = `获取 B 站二维码失败：${msg}`
        return { ok: false, error: this.error }
      }
      const url = asSqlString(json.data.url).trim()
      const key = asSqlString(json.data.qrcode_key).trim()
      if (!url || !key) {
        this.error = 'B 站返回了空的二维码数据'
        return { ok: false, error: this.error }
      }
      const dataUrl = renderQrSvgDataUrl(url)
      this.phase = 'waiting'
      this.qrKey = key
      this.qrDataUrl = dataUrl
      this.error = ''
      return { ok: true, qrKey: key, qrDataUrl: dataUrl }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.error = `请求 B 站二维码失败：${msg}`
      return { ok: false, error: this.error }
    }
  }

  /**
   * Poll Bilibili Passport QR login status, persisting credentials into `companion_kv` on confirmation.
   * @param qrKey - Optional Passport `qrcode_key` overriding the active session key.
   * @returns Current Bilibili QR login phase or error payload.
   */
  async pollQr(qrKey?: string): Promise<BiliQrPollResult> {
    const key = (qrKey ?? this.qrKey).trim()
    if (!key) {
      this.error = '缺少 B 站二维码 key，请先点击生成二维码'
      return { ok: false, error: this.error }
    }
    try {
      const res = await this.fetchImpl(
        `${BILI_PASSPORT}/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key)}`,
        {
          method: 'GET',
          headers: { 'user-agent': BILI_MOBILE_UA, referer: BILI_REFERER },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      )
      const json: unknown = await res.json()
      if (!isRecord(json) || json.code !== 0 || !isRecord(json.data)) {
        const msg = isRecord(json) ? (asSqlString(json.message) || `code ${asSqlString(json.code)}`) : `HTTP ${res.status}`
        this.error = `轮询 B 站登录失败：${msg}`
        return { ok: false, error: this.error }
      }
      const d = json.data
      const code = Number(d.code)
      const message = asSqlString(d.message)
      if (code === 0) {
        const cookies = extractCookiesFromResponse(res, asSqlString(d.url))
        const freshSessdata = (cookies.SESSDATA ?? '').trim()
        if (!freshSessdata) {
          this.error = 'B 站登录回调缺少 SESSDATA 凭据'
          return { ok: false, error: this.error }
        }
        const existing = this.loadAuth()
        const freshDraft: PersistedBiliAuth = {
          SESSDATA: freshSessdata,
          bili_jct: (cookies.bili_jct ?? '').trim(),
          buvid3: (cookies.buvid3 ?? '').trim(),
          buvid4: (cookies.buvid4 ?? '').trim(),
          DedeUserID: (cookies.DedeUserID ?? '').trim(),
          DedeUserID__ckMd5: (cookies.DedeUserID__ckMd5 ?? '').trim(),
          uname: '',
          savedAtMs: this.nowMs(),
        }
        const enriched = await this.enrichNavProfile(freshDraft)
        const isSameAccount = Boolean(
          existing
          && existing.DedeUserID
          && enriched.DedeUserID
          && existing.DedeUserID === enriched.DedeUserID,
        )
        const finalAuth: PersistedBiliAuth = isSameAccount && existing
          ? {
            ...enriched,
            buvid3: enriched.buvid3 || existing.buvid3,
            buvid4: enriched.buvid4 || existing.buvid4,
          }
          : enriched
        this.saveAuth(finalAuth)
        this.phase = 'ok'
        this.qrDataUrl = ''
        this.qrKey = ''
        this.error = ''
        return { ok: true, phase: 'ok', message }
      }
      if (code === 86090) {
        this.phase = 'scanned'
        this.error = ''
        return { ok: true, phase: 'scanned', message }
      }
      if (code === 86101) {
        this.phase = 'waiting'
        this.error = ''
        return { ok: true, phase: 'waiting', message }
      }
      this.phase = 'expired'
      this.error = message || 'B 站二维码已过期，请重新生成'
      return { ok: true, phase: 'expired', message: this.error }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.error = `轮询 B 站登录异常：${msg}`
      return { ok: false, error: this.error }
    }
  }

  private async enrichNavProfile(draft: PersistedBiliAuth): Promise<PersistedBiliAuth> {
    const cookie = buildCookieString(draft)
    if (!cookie) return draft
    try {
      const res = await this.fetchImpl(BILI_NAV_URL, {
        method: 'GET',
        headers: { 'user-agent': BILI_MOBILE_UA, referer: BILI_REFERER, cookie },
        signal: AbortSignal.timeout(8_000),
      })
      const json: unknown = await res.json()
      if (isRecord(json) && json.code === 0 && isRecord(json.data)) {
        const uname = asSqlString(json.data.uname).trim()
        const mid = asSqlString(json.data.mid).trim()
        return {
          ...draft,
          uname: uname || draft.uname,
          DedeUserID: draft.DedeUserID || mid,
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.log?.warn?.(`[avenlo-qq/bili] optional nav profile lookup skipped: ${msg}`)
    }
    return draft
  }

  /** Remove persisted Bilibili credentials from `companion_kv` and reset transient QR state. */
  logout(): void {
    this.sql.writeTx((prepare) => {
      prepare('DELETE FROM companion_kv WHERE key = ?').run(BILI_AUTH_KV_KEY)
    }, 'qq_bili_auth')
    this.phase = 'idle'
    this.qrDataUrl = ''
    this.qrKey = ''
    this.error = ''
  }

  /**
   * Build the masked browser-safe `bili` section of `QqLoginStateSnapshot`.
   * @returns Masked Bilibili login status snapshot.
   */
  getSnapshot(): QqLoginStateSnapshot['bili'] {
    const auth = this.loadAuth()
    const loggedIn = Boolean(auth?.SESSDATA)
    return {
      loggedIn,
      maskedUid: loggedIn && auth ? maskIdentifier(auth.DedeUserID) : '',
      uname: loggedIn && auth ? auth.uname : '',
      phase: loggedIn ? 'ok' : this.phase,
      qrDataUrl: loggedIn ? '' : this.qrDataUrl,
      qrKey: loggedIn ? '' : this.qrKey,
      error: this.error,
    }
  }
}
