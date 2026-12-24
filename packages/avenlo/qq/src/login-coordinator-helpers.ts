/**
 * Pure helper functions and configuration contracts for `QqLoginCoordinator`.
 *
 * @module packages/avenlo/qq/src/login-coordinator-helpers.ts
 */

import type { BiliQrLoginService } from './bili-qr-login.ts'
import { NapCatInstallError, validateMirrorBaseUrl, type NapCatProvisioner } from './napcat-provisioner.ts'
import { NapCatWebUIError, normalizeLoopbackWebuiUrl, type NapCatWebUI } from './napcat-webui.ts'
import type { AvenloSqlSource, LoggerLike, QqLoginActionInput } from './types.ts'

/** Persisted login configuration view read by `QqLoginCoordinator`. */
export interface QqLoginConfigView {
  readonly safetyAcknowledged: boolean
  readonly onebotMode: 'managed' | 'external'
  readonly webuiUrl: string
  readonly webuiToken: string | null
  readonly mirrorBase?: string | undefined
  readonly wsUrl: string
  readonly botQq: string
  readonly oneBotToken: string | null
}

/** Partial persisted login configuration update emitted by `QqLoginCoordinator`. */
export interface QqLoginConfigPatch {
  readonly safetyAcknowledged?: boolean | undefined
  readonly onebotMode?: 'managed' | 'external' | undefined
  readonly webuiUrl?: string | undefined
  readonly webuiToken?: string | null | undefined
  readonly mirrorBase?: string | undefined
}

/** Authenticated QQ OneBot endpoint payload passed to `onQqAuthenticated`. */
export interface QqAuthenticatedPayload {
  readonly wsUrl: string
  readonly oneBotToken: string | null
  readonly botQq: string
  readonly nickname: string
}

/** Options constructing a `QqLoginCoordinator`. */
export interface QqLoginCoordinatorOptions {
  readonly stateDir: string
  readonly sql: AvenloSqlSource
  readonly getConfig: () => QqLoginConfigView
  readonly updateConfig: (patch: QqLoginConfigPatch) => void
  readonly onQqAuthenticated: (payload: QqAuthenticatedPayload) => void
  readonly onDisconnectGateway?: (() => void) | undefined
  readonly isGatewayConnected?: (() => boolean) | undefined
  readonly provisioner?: NapCatProvisioner | undefined
  readonly bili?: BiliQrLoginService | undefined
  readonly createWebui?: ((opts: { readonly baseUrl: string; readonly token: string }) => NapCatWebUI) | undefined
  readonly platform?: string | undefined
  readonly nowMs?: (() => number) | undefined
  readonly webuiReadyTimeoutMs?: number | undefined
  readonly webuiRetryIntervalMs?: number | undefined
  readonly log?: LoggerLike | undefined
}

/** Numeric QQ UIN validator used for quick-login actions. */
export const VALID_UIN_RE = /^[1-9]\d{4,18}$/u
/** Default total wait budget (ms) for managed NapCat WebUI Express warmup + initial QR fetch. */
export const DEFAULT_WEBUI_READY_TIMEOUT_MS = 15_000 as const
/** Default retry delay (ms) between transient WebUI warmup probes. */
export const DEFAULT_WEBUI_RETRY_INTERVAL_MS = 800 as const

const FATAL_WEBUI_POLL_ERR_RE = /rate limit|限速|太频繁|token|Unauthorized|2FA|两步验证/iu
const TRANSIENT_STARTUP_ERR_RE = new RegExp(
  [
    'ECONNREFUSED',
    'ECONNRESET',
    'EPIPE',
    'ETIMEDOUT',
    'fetch failed',
    'Server token not initialized',
    'QRCode Get Error',
    '还没初始化完成',
    '还没生成好?二维码',
    '连不上 NapCat WebUI',
    '连接 NapCat WebUI 被重置',
    '请求 NapCat WebUI 超时',
  ].join('|'),
  'iu',
)
const TRANSIENT_QR_EMPTY_RE = /QRCode Get Error|还没生成好?二维码/iu

/** Check whether an unknown value is a plain object record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Extract a human-readable error message from an unknown thrown value. */
export function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : '未知错误'
}

/** Return `true` when a NapCat WebUI poll error is terminal and should exit active polling phases. */
export function isTerminalWebuiPollError(error: unknown): boolean {
  if (error instanceof NapCatWebUIError) {
    if (error.kind === 'auth' || error.kind === 'config') return true
    if (FATAL_WEBUI_POLL_ERR_RE.test(error.detail) || FATAL_WEBUI_POLL_ERR_RE.test(error.message)) return true
  }
  return FATAL_WEBUI_POLL_ERR_RE.test(errorMessageOf(error))
}

const MIRROR_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  INVALID_MIRROR_URL: '下载镜像地址格式无效，请输入有效的 https:// 地址',
  MIRROR_HTTPS_REQUIRED: '下载镜像地址仅支持 https:// 协议',
  MIRROR_CREDENTIALS_FORBIDDEN: '下载镜像地址不能包含用户名或密码',
  MIRROR_QUERY_FORBIDDEN: '下载镜像地址不能包含查询参数或片段',
  MIRROR_HOST_FORBIDDEN: '下载镜像地址不能指向本机、内网或受限主机',
  MIRROR_PATH_FORBIDDEN: '下载镜像地址路径格式不受支持',
  SSRF_BLOCKED: '下载镜像地址不能指向本机、内网或受限主机',
}

/** Map a mirror-URL validation error into a clean Chinese validation message. */
export function formatMirrorValidationMessage(error: unknown): string {
  if (error instanceof NapCatInstallError && error.code && MIRROR_ERROR_MESSAGES[error.code]) {
    return MIRROR_ERROR_MESSAGES[error.code] ?? '下载镜像地址格式无效'
  }
  return '下载镜像地址格式无效，请输入有效的 https:// 地址'
}

/** Mask a QQ UIN (`12****56`) for safe UI snapshots. */
export function maskUin(raw: string): string {
  const s = raw.trim()
  if (!s) return ''
  return s.length <= 4 ? '****' : `${s.slice(0, 2)}****${s.slice(-2)}`
}

/** Check whether a token input is a masked placeholder (`••••••••` or `****`). */
export function isMaskToken(value: string): boolean {
  const trimmed = value.trim()
  return trimmed === '••••••••' || /^[•*]+$/u.test(trimmed)
}

/** Extract a valid TCP port from a URL string, or `0` if absent/invalid. */
export function parseUrlPort(rawUrl: string): number {
  if (!rawUrl.trim()) return 0
  try {
    const port = Number(new URL(rawUrl.trim()).port)
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : 0
  } catch { return 0 }
}

/** Read the first enabled OneBot v11 WebSocket server port and token from a WebUI config payload. */
export function extractOb11WsFromConfig(cfg: Record<string, unknown> | null): { readonly port: number; readonly token: string } {
  if (!cfg) return { port: 0, token: '' }
  const network = isRecord(cfg.network) ? cfg.network : null
  const servers: readonly unknown[] = network && Array.isArray(network.websocketServers)
    ? (network.websocketServers as readonly unknown[])
    : []
  const enabled = servers.find((item): item is Record<string, unknown> => isRecord(item) && item.enable === true)
  const chosen = enabled ?? (isRecord(servers[0]) ? servers[0] : null)
  if (!chosen) return { port: 0, token: '' }
  const port = Number(chosen.port)
  const validP = Number.isInteger(port) && port > 0 && port < 65536 ? port : 0
  const token = typeof chosen.token === 'string' ? chosen.token.trim() : ''
  return { port: validP, token }
}

/** Extract QQ UIN digits and nickname from a NapCat `GetLoginInfo` response record. */
export function extractUinAndNick(info: Record<string, unknown>): { readonly uin: string; readonly nickname: string } {
  const rawUin = info.user_id ?? info.uin ?? info.uid
  const uin = typeof rawUin === 'string' || typeof rawUin === 'number' ? String(rawUin).replace(/\D/gu, '') : ''
  const rawNick = info.nickname ?? info.nick ?? info.nickName
  const nickname = typeof rawNick === 'string' ? rawNick.trim() : ''
  return { uin, nickname }
}

/** Return `true` when an error during managed NapCat WebUI startup warmup is transient and retryable. */
export function isTransientWebuiStartupError(error: unknown): boolean {
  if (error instanceof NapCatWebUIError) {
    if (error.kind === 'connect' || error.kind === 'network' || error.kind === 'timeout' || error.kind === 'empty') {
      return true
    }
    if (error.kind === 'config' || error.kind === 'security' || error.kind === 'disposed') return false
    if (/Server token not initialized|QRCode Get Error/iu.test(error.detail)
      || /Server token not initialized|QRCode Get Error/iu.test(error.message)) {
      return true
    }
    if (error.kind === 'auth') return false
  }
  const msg = errorMessageOf(error)
  if (/rate limit|限速|太频繁|token is invalid|token is empty|Unauthorized|Authorization Failed|2FA|两步验证|QQ Is Logined|已经登录/iu.test(msg)) {
    return false
  }
  return TRANSIENT_STARTUP_ERR_RE.test(msg)
}

function isTransientQrEmptyError(error: unknown): boolean {
  if (error instanceof NapCatWebUIError && error.kind === 'empty') return true
  const text = error instanceof NapCatWebUIError ? `${error.detail} ${error.message}` : errorMessageOf(error)
  return TRANSIENT_QR_EMPTY_RE.test(text)
}

/** Sleep for `ms` milliseconds, resolving immediately if `signal` aborts. */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, Math.max(1, ms))
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Outcome of `waitWebuiReady` retry loop during managed NapCat startup. */
export type WaitWebuiReadyOutcome =
  | { readonly kind: 'qr'; readonly qrcode: string; readonly startedAt: number }
  | { readonly kind: 'fallback_qr'; readonly qrUrl?: string; readonly qrPng?: string }
  | { readonly kind: 'logged_in' }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'error'; readonly error: unknown }

/**
 * Wait for managed NapCat WebUI to finish Express warmup and produce an initial QR code.
 * Retries transient `ECONNREFUSED` / `ECONNRESET` / `Server token not initialized` / `QRCode Get Error` / `empty`
 * errors every `retryIntervalMs` (default 800ms) up to `timeoutMs` (default 15s), with stdout/PNG QR fallback.
 */
export async function waitWebuiReady(opts: {
  readonly webui: NapCatWebUI
  readonly provisioner: Pick<NapCatProvisioner, 'getObservedQrUrl' | 'readQrPng'>
  readonly timeoutMs?: number | undefined
  readonly retryIntervalMs?: number | undefined
  readonly nowMs: () => number
  readonly isAborted: () => boolean
  readonly signal?: AbortSignal | undefined
}): Promise<WaitWebuiReadyOutcome> {
  const timeoutMs = opts.timeoutMs !== undefined && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_WEBUI_READY_TIMEOUT_MS
  const retryIntervalMs = opts.retryIntervalMs !== undefined && opts.retryIntervalMs > 0
    ? opts.retryIntervalMs
    : DEFAULT_WEBUI_RETRY_INTERVAL_MS
  const startedAt = opts.nowMs()
  const deadline = startedAt + timeoutMs
  let lastError: unknown = null

  while (!opts.isAborted()) {
    try {
      await opts.webui.login({ signal: opts.signal })
      const qr = await opts.webui.getQr({ signal: opts.signal })
      if (opts.isAborted()) return { kind: 'aborted' }
      if (qr.qrcode) return { kind: 'qr', qrcode: qr.qrcode, startedAt }
    } catch (err) {
      if (opts.isAborted()) return { kind: 'aborted' }
      const msg = errorMessageOf(err)
      if (/QQ Is Logined|已经登录/iu.test(msg)) return { kind: 'logged_in' }
      if (opts.webui.credentialFresh && isTransientQrEmptyError(err)) {
        const observed = opts.provisioner.getObservedQrUrl()
        if (observed) return { kind: 'fallback_qr', qrUrl: observed }
        const freshPng = await opts.provisioner.readQrPng(startedAt)
        if (freshPng) return { kind: 'fallback_qr', qrPng: freshPng }
      }
      if (!isTransientWebuiStartupError(err)) return { kind: 'error', error: err }
      lastError = err
    }
    const remaining = deadline - opts.nowMs()
    if (remaining <= 0) break
    await sleepAbortable(Math.min(retryIntervalMs, remaining), opts.signal)
  }

  if (opts.isAborted()) return { kind: 'aborted' }
  const observed = opts.provisioner.getObservedQrUrl()
  if (observed) return { kind: 'fallback_qr', qrUrl: observed }
  const png = await opts.provisioner.readQrPng(0)
  if (png) return { kind: 'fallback_qr', qrPng: png }
  return { kind: 'error', error: lastError ?? new Error('等待 NapCat WebUI 就绪超时') }
}

/** Validate and normalize a `qq_set_mode` action payload into a persisted `QqLoginConfigPatch`. */
export function resolveSetModeConfigPatch(
  cfg: QqLoginConfigView,
  input: QqLoginActionInput,
): { readonly ok: true; readonly patch: QqLoginConfigPatch }
| { readonly ok: false; readonly message: string; readonly fieldErrors?: Record<string, string> } {
  const rawMode: unknown = input.mode ?? cfg.onebotMode
  if (rawMode !== 'managed' && rawMode !== 'external') {
    return { ok: false, message: '不支持的 NapCat 模式' }
  }
  const nextMode: 'managed' | 'external' = rawMode
  let nextWebuiUrl = cfg.webuiUrl
  if (input.webuiUrl !== undefined) {
    const trimmed = input.webuiUrl.trim()
    if (!trimmed) {
      nextWebuiUrl = ''
    } else {
      try {
        nextWebuiUrl = normalizeLoopbackWebuiUrl(trimmed)
      } catch (err) {
        const msg = err instanceof NapCatWebUIError ? err.message : errorMessageOf(err)
        return { ok: false, message: msg, fieldErrors: { webuiUrl: msg } }
      }
    }
  }
  let nextWebuiToken: string | null | undefined
  if (input.clearWebuiToken) {
    nextWebuiToken = null
  } else if (input.webuiToken !== undefined && input.webuiToken.trim() && !isMaskToken(input.webuiToken)) {
    nextWebuiToken = input.webuiToken.trim()
  }
  let nextMirrorBase: string | undefined
  if (input.clearMirrorBase) {
    nextMirrorBase = ''
  } else if (input.mirrorBase !== undefined) {
    const trimmedMirror = input.mirrorBase.trim()
    if (!trimmedMirror) {
      nextMirrorBase = ''
    } else {
      try {
        nextMirrorBase = validateMirrorBaseUrl(trimmedMirror)
      } catch (err) {
        const msg = formatMirrorValidationMessage(err)
        return { ok: false, message: msg, fieldErrors: { mirrorBase: msg } }
      }
    }
  }
  return {
    ok: true,
    patch: {
      onebotMode: nextMode,
      webuiUrl: nextWebuiUrl,
      ...(nextWebuiToken !== undefined ? { webuiToken: nextWebuiToken } : {}),
      ...(nextMirrorBase !== undefined ? { mirrorBase: nextMirrorBase } : {}),
    },
  }
}

/** Resolve OneBot WebSocket URL and token after QQ authentication from managed disk config or WebUI OB11 config. */
export async function resolveAuthenticatedOneBotEndpoint(opts: {
  readonly cfg: QqLoginConfigView
  readonly uin: string
  readonly provisioner: Pick<NapCatProvisioner, 'detectManaged'>
  readonly webui: NapCatWebUI
  readonly log?: LoggerLike | undefined
}): Promise<{ readonly wsUrl: string; readonly oneBotToken: string | null }> {
  let wsUrl = opts.cfg.wsUrl
  let oneBotToken: string | null = opts.cfg.oneBotToken
  if (opts.cfg.onebotMode === 'managed') {
    const managed = await opts.provisioner.detectManaged({ force: true, uin: opts.uin })
    let port = managed.onebotPort
    let token = managed.onebotToken
    if (!port || !token) {
      try {
        const parsed = extractOb11WsFromConfig(await opts.webui.getOb11Config())
        if (!port && parsed.port) port = parsed.port
        if (!token && parsed.token) token = parsed.token
      } catch (err) {
        opts.log?.warn?.(`[avenlo-qq/login] getOb11Config warning: ${errorMessageOf(err)}`)
      }
    }
    if (port > 0) wsUrl = `ws://127.0.0.1:${port}`
    if (token) oneBotToken = token
  } else if (!oneBotToken || !wsUrl || wsUrl === 'ws://127.0.0.1:3001') {
    try {
      const parsed = extractOb11WsFromConfig(await opts.webui.getOb11Config())
      if (parsed.port > 0 && (!wsUrl || wsUrl === 'ws://127.0.0.1:3001')) {
        wsUrl = `ws://127.0.0.1:${parsed.port}`
      }
      if (!oneBotToken && parsed.token) oneBotToken = parsed.token
    } catch (err) {
      opts.log?.warn?.(`[avenlo-qq/login] external getOb11Config warning: ${errorMessageOf(err)}`)
    }
  }
  return { wsUrl, oneBotToken }
}
