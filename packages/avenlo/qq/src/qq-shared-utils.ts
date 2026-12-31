/**
 * Acyclic leaf utilities shared across `@deepseek-ai/dsh-avenlo-qq`:
 * type guards, error extraction, secret/identifier masking, abortable sleep,
 * Windows/redirect/path security guards, image MIME sniffing, XML escaping,
 * quote stripping, and OneBot v11 WS config extraction.
 *
 * @module packages/avenlo/qq/src/qq-shared-utils.ts
 */

import { existsSync, rmSync } from 'node:fs'
import { isAbsolute, relative, resolve as resolvePath } from 'node:path'

/** Masked secret placeholder rendered in UI password fields without echoing real credentials. */
export const SECRET_MASK = '••••••••' as const

/** Windows NT/Win32 device path prefixes (`\\?\`, `\\.\`, `\??\`, `/??/`, `\?\`). */
export const WINDOWS_DEVICE_PREFIX_RE = /^(?:[\\/]{2}[?.][\\/]|[\\/][?]{2}[\\/]|\\[?][\\/])/u
/** Windows reserved DOS device names (including `CONIN$`/`CONOUT$`, `COM0`/`LPT0`, and superscripts `¹²³`). */
export const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(?:\.|$)/iu

/** HTTP request headers stripped on cross-origin redirects to prevent credential leakage. */
export const SENSITIVE_REDIRECT_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
])

/** Check whether an unknown value is a non-null, non-array plain object record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Extract a human-readable error message from an unknown thrown value. */
export function errorMessageOf(error: unknown, fallback = '未知错误'): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : fallback
}

/** Mask a QQ user, group, or Bilibili UID identifier (`12****56`) for safe display. */
export function maskIdentifier(raw: string): string {
  const s = raw.trim()
  return !s ? '' : s.length <= 4 ? '****' : `${s.slice(0, 2)}****${s.slice(-2)}`
}

/** Check whether an input string is a masked secret placeholder (`••••••••` or `****`). */
export function isMaskPlaceholder(value?: string): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return trimmed === SECRET_MASK || /^[•*]+$/u.test(trimmed)
}

/** Options controlling `sleepAbortable` cancellation and timer unref behavior. */
export interface SleepAbortableOptions {
  readonly signal?: AbortSignal | undefined
  readonly onAbort?: 'resolve' | 'reject' | undefined
  readonly unref?: boolean | undefined
}

/** Normalize an `AbortSignal`'s abort reason into an `Error` instance (defaulting to `AbortError`). */
export function abortReasonToError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  const err = new Error(typeof reason === 'string' && reason.trim() ? reason : 'The operation was aborted.')
  err.name = 'AbortError'
  return err
}

/**
 * Race `promise` against `signal` abort, always removing the abort listener upon settlement
 * and suppressing late unhandled rejections from the underlying promise if abort wins first.
 */
export function raceWithAbortSignal<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  if (signal.aborted) {
    void promise.then(() => undefined, () => undefined)
    return Promise.reject(abortReasonToError(signal))
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(abortReasonToError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err: unknown) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(err instanceof Error ? err : new Error(String(err)))
      },
    )
  })
}

/**
 * Run an async operation bounded by timeout, parent abort signals, and periodic liveness predicates.
 * @param params - Timeout, parent signals, poll interval, liveness check, and async factory.
 * @returns Resolved operation output unless aborted or timed out.
 */
export async function withGuardedTimeoutSignal<T>(params: {
  readonly timeoutMs: number
  readonly parentSignals: readonly AbortSignal[]
  readonly pollMs: number
  readonly checkAbortReason: () => string | null
  readonly fn: (signal: AbortSignal) => Promise<T>
}): Promise<T> {
  const localController = new AbortController()
  const poll = (): void => {
    if (localController.signal.aborted) return
    const reason = params.checkAbortReason()
    if (reason) localController.abort(new Error(reason))
  }
  poll()
  const timer = setInterval(poll, params.pollMs)
  timer.unref()
  const timeoutTimer = setTimeout(() => {
    if (!localController.signal.aborted) {
      const timeoutErr = new Error(`QQ turn operation timed out after ${params.timeoutMs}ms`)
      timeoutErr.name = 'TimeoutError'
      localController.abort(timeoutErr)
    }
  }, Math.max(1, Math.trunc(params.timeoutMs)))
  timeoutTimer.unref()
  const signal = AbortSignal.any([...params.parentSignals, localController.signal])
  try {
    signal.throwIfAborted()
    return await raceWithAbortSignal(signal, Promise.resolve().then(() => params.fn(signal)))
  } finally {
    clearInterval(timer)
    clearTimeout(timeoutTimer)
  }
}

/** Sleep asynchronously for `ms` milliseconds with explicit abort resolution or rejection behavior. */
export function sleepAbortable(ms: number, opts?: SleepAbortableOptions): Promise<void> {
  const bounded = Number.isFinite(ms) ? Math.max(0, Math.trunc(ms)) : 0
  if (bounded === 0) return Promise.resolve()
  const signal = opts?.signal
  const onAbortMode = opts?.onAbort ?? 'resolve'
  if (signal?.aborted) {
    return onAbortMode === 'reject' ? Promise.reject(new Error('SLEEP_ABORTED')) : Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      if (onAbortMode === 'reject') reject(new Error('SLEEP_ABORTED'))
      else resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, bounded)
    if (opts?.unref) timer.unref()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Strip sensitive authentication/cookie headers when following a cross-origin HTTP redirect. */
export function sanitizeRedirectHopHeaders(
  headers: Record<string, string>,
  sameOrigin: boolean,
): Record<string, string> {
  if (sameOrigin) return headers
  const cleaned: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (!SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) cleaned[key] = value
  }
  return cleaned
}

/** Remove a directory tree on a best-effort basis without throwing; optionally warns on failure. */
export function removeDirBestEffort(dirPath: string, warnPrefix?: string): boolean {
  try {
    if (existsSync(dirPath)) rmSync(dirPath, { recursive: true, force: true })
    return true
  } catch (err) {
    if (warnPrefix) console.warn(`${warnPrefix}: ${errorMessageOf(err)}`)
    return false
  }
}

function normalizeComparablePath(target: string, platform: string): string {
  const resolved = resolvePath(target)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Compare two filesystem paths for equality, case-insensitively on Windows. */
export function samePath(left: string, right: string, platform: string = process.platform): boolean {
  return normalizeComparablePath(left, platform) === normalizeComparablePath(right, platform)
}

/** Check whether `target` lies strictly inside `root`. */
export function isInside(root: string, target: string, platform: string = process.platform): boolean {
  const rel = relative(normalizeComparablePath(root, platform), normalizeComparablePath(target, platform))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/** Check whether `child` equals or lies inside `parent`. */
export function isSameOrParentPath(parent: string, child: string, platform: string = process.platform): boolean {
  return samePath(parent, child, platform) || isInside(parent, child, platform)
}

/** Detect supported image MIME type strictly from magic bytes, returning `null` for non-image payloads. */
export function sniffImageMime(buf: Buffer): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null {
  if (
    buf.length >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 6) {
    const gifSig = buf.subarray(0, 6).toString('ascii')
    if (gifSig === 'GIF87a' || gifSig === 'GIF89a') return 'image/gif'
  }
  if (
    buf.length >= 12
    && buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) return 'image/webp'
  return null
}

/** Escape XML special characters (`&`, `<`, `>`, `"`, `'`) for safe embedding in XML-delimited prompt envelopes. */
export function escapeXmlText(input: string): string {
  return input
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&apos;')
}

const QUOTE_PAIR_PRESETS = {
  double: [['"', '"']],
  shell: [['"', '"'], ["'", "'"]],
  cjk: [['"', '"'], ['“', '”'], ['「', '」']],
} as const satisfies Record<string, ReadonlyArray<readonly [string, string]>>

/** Strip one pair of matching outer quotes from trimmed text (`double`, `shell`, or `cjk` pairs). */
export function stripOuterQuotes(
  raw: string,
  style: keyof typeof QUOTE_PAIR_PRESETS = 'double',
): string {
  const trimmed = raw.trim()
  if (trimmed.length < 2) return trimmed
  for (const [open, close] of QUOTE_PAIR_PRESETS[style]) {
    if (trimmed.startsWith(open) && trimmed.endsWith(close)) {
      return style === 'double' ? trimmed.slice(1, -1) : trimmed.slice(1, -1).trim()
    }
  }
  return trimmed
}

/** Read the first enabled OneBot v11 WebSocket server entry (port, token, host) from an OB11 config object. */
export function extractOb11WsFromConfig(
  cfg: Record<string, unknown> | null,
): { readonly port: number; readonly token: string; readonly host: string; readonly found: boolean } {
  if (!cfg) return { port: 0, token: '', host: '', found: false }
  const network = isRecord(cfg.network) ? cfg.network : null
  const servers: readonly unknown[] = network && Array.isArray(network.websocketServers)
    ? network.websocketServers
    : []
  const enabled = servers.find((item): item is Record<string, unknown> => isRecord(item) && item.enable === true)
  const chosen = enabled ?? (isRecord(servers[0]) ? servers[0] : null)
  if (!chosen) return { port: 0, token: '', host: '', found: false }
  const port = Number(chosen.port)
  const validPort = Number.isInteger(port) && port > 0 && port < 65536 ? port : 0
  const token = typeof chosen.token === 'string' ? chosen.token.trim() : ''
  const host = typeof chosen.host === 'string' ? chosen.host : ''
  return { port: validPort, token, host, found: true }
}

/** Defaults for QQ proactive owner reachout configuration. */
export const DEFAULT_PROACTIVE_REACHOUT_CONFIG = {
  enabled: false,
  minIntervalMinutes: 90,
  quietStartHour: 23,
  quietEndHour: 8,
  threshold: 85,
  ratePerMin: 0.75,
} as const

/**
 * Determine whether `nowMs` falls inside the configured local quiet-hours window.
 * Supports same-day (`start < end`) and overnight wrap-around (`start > end`, e.g. `23..8`).
 * Equal hours (`start === end`) disable quiet hours (`false`).
 * @param nowMs - Current timestamp in milliseconds.
 * @param startHour - Quiet window start hour (`0..23`).
 * @param endHour - Quiet window end hour (`0..23`).
 * @returns `true` when local hour is inside quiet hours.
 */
export function isInQuietHours(nowMs: number, startHour: number, endHour: number): boolean {
  const start = Math.trunc(startHour)
  const end = Math.trunc(endHour)
  if (start === end) return false
  const hour = new Date(nowMs).getHours()
  if (start < end) return hour >= start && hour < end
  return hour >= start || hour < end
}
