/**
 * Outbound HTTP(S) transport helpers for NapCat downloads: SSRF/redirect guards,
 * pinned-IP HTTPS, env/Windows system proxy resolution, HTTP CONNECT TLS tunneling,
 * bounded response reading, and HTTP Range header parsing.
 *
 * @module packages/avenlo/qq/src/napcat-proxy.ts
 */

import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest, type RequestOptions } from 'node:https'
import { isIP } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { isPrivateOrLoopbackIp } from './media-guard.ts'
import { isSafePublicHostname, NapCatInstallError } from './napcat-provisioner-helpers.ts'
import type { RunExecFn } from './napcat-installer.ts'
import { sanitizeRedirectHopHeaders } from './qq-shared-utils.ts'

const MAX_REDIRECT_HOPS = 5
const PROXY_CONNECT_TIMEOUT_MS = 10_000
const WIN_INET_REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

function ssrfErr(stage: string, detail: string, cause?: unknown): NapCatInstallError {
  return new NapCatInstallError(`SSRF_BLOCKED: ${detail}`, { stage, code: 'SSRF_BLOCKED', cause })
}

function redirectLimitErr(stage: string, url?: string): NapCatInstallError {
  return new NapCatInstallError('REDIRECT_LIMIT_EXCEEDED: exceeded maximum redirect hops (5)', {
    stage,
    code: 'REDIRECT_LIMIT_EXCEEDED',
    url,
  })
}

async function cancelReadableBestEffort(stream: { cancel(reason?: unknown): Promise<void> } | null, reason?: string): Promise<boolean> {
  if (!stream) return false
  try { await stream.cancel(reason); return true } catch { return false }
}

function assertEmbeddedTargetSafe(pathname: string, stage: string): void {
  let decoded: string
  try { decoded = decodeURIComponent(pathname) } catch (err) {
    throw ssrfErr(stage, 'malformed percent encoding in outbound path', err)
  }
  if (
    pathname.startsWith('//') || decoded.startsWith('//')
    || /\/https?:\/(?!\/)/iu.test(pathname) || /\/https?:\/(?!\/)/iu.test(decoded)
    || /\/http:\/\//iu.test(pathname) || /\/http:\/\//iu.test(decoded)
  ) {
    throw ssrfErr(stage, 'unsafe embedded scheme path rejected')
  }
  const match = /\/(https:\/\/.+)$/iu.exec(decoded) ?? /\/(https:\/\/.+)$/iu.exec(pathname)
  if (!match?.[1]) return
  let embedded: URL
  try { embedded = new URL(match[1]) } catch (err) { throw ssrfErr(stage, 'embedded target URL is malformed', err) }
  if (
    embedded.protocol !== 'https:' || Boolean(embedded.username || embedded.password)
    || !isSafePublicHostname(embedded.hostname) || /https?:/iu.test(embedded.pathname)
  ) {
    throw ssrfErr(stage, 'embedded target host is not a safe public HTTPS endpoint')
  }
}

/** Validate an outbound release/download URL synchronously against non-HTTPS, credentials, private hosts, and `/https:/` bypasses. */
export function validateInstallOutboundUrl(rawUrl: string, stage: string): URL {
  const trimmed = rawUrl.trim()
  if (!trimmed) throw new NapCatInstallError('INVALID_DOWNLOAD_TARGET: outbound URL is empty', { stage, code: 'INVALID_DOWNLOAD_TARGET' })
  let parsed: URL
  try { parsed = new URL(trimmed) } catch (err) {
    throw new NapCatInstallError('INVALID_DOWNLOAD_TARGET: outbound URL is malformed', { stage, code: 'INVALID_DOWNLOAD_TARGET', cause: err })
  }
  if (parsed.protocol !== 'https:') throw ssrfErr(stage, 'outbound download URL must use https://')
  if (parsed.username || parsed.password) throw ssrfErr(stage, 'outbound URL must not contain credentials')
  if (!isSafePublicHostname(parsed.hostname)) throw ssrfErr(stage, 'outbound host is loopback, private, or non-public')
  assertEmbeddedTargetSafe(parsed.pathname, stage)
  return parsed
}

async function resolveAndVerifyHopIp(
  parsed: URL,
  resolveHostIps: (hostname: string) => Promise<readonly string[]>,
  stage: string,
): Promise<string> {
  const unbracketed = parsed.hostname.replace(/^\[|\]$/gu, '')
  if (isIP(unbracketed) !== 0) {
    if (isPrivateOrLoopbackIp(unbracketed)) throw ssrfErr(stage, 'outbound IP is private or loopback')
    return unbracketed
  }
  let ips: readonly string[]
  try { ips = await resolveHostIps(unbracketed) } catch (err) { throw ssrfErr(stage, 'outbound hostname DNS resolution failed', err) }
  const pinned = ips[0]
  if (!pinned || ips.some(ip => isPrivateOrLoopbackIp(ip))) {
    throw ssrfErr(stage, 'outbound hostname resolved to private or loopback IP')
  }
  return pinned
}

/** Optional TLS trust options for pinned or proxied HTTPS requests (`rejectUnauthorized` always remains `true`). */
export interface ProxiedHttpsTlsOptions {
  readonly ca?: string | Buffer | readonly (string | Buffer)[] | undefined
}

function normalizeTlsCa(ca: ProxiedHttpsTlsOptions['ca']): string | Buffer | Array<string | Buffer> | undefined {
  if (ca === undefined) return undefined
  return typeof ca === 'string' || Buffer.isBuffer(ca) ? ca : [...ca]
}

function sanitizeOutboundHeaders(headers: Record<string, string>): Record<string, string> {
  const safeHeaders: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase()
    if (lower !== 'host' && lower !== 'connection') safeHeaders[k] = v
  }
  return safeHeaders
}

/** Open a direct HTTPS GET request pinned to a pre-validated public IP (blocking DNS rebinding). */
export function openPinnedHttpsRequest(
  parsed: URL,
  pinnedIp: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  tlsOptions?: ProxiedHttpsTlsOptions,
): Promise<IncomingMessage> {
  const family: 4 | 6 = isIP(pinnedIp) === 6 ? 6 : 4
  const unbracketed = parsed.hostname.replace(/^\[|\]$/gu, '')
  const safeHeaders = sanitizeOutboundHeaders(headers)
  const tlsCa = normalizeTlsCa(tlsOptions?.ca)
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
      return
    }
    let settled = false
    const onAbort = (): void => {
      const reason = signal.reason instanceof Error ? signal.reason : new Error('Aborted')
      req.destroy(reason)
      if (!settled) { settled = true; reject(reason) }
    }
    const reqOpts: RequestOptions = {
      protocol: 'https:',
      hostname: unbracketed,
      ...(isIP(unbracketed) === 0 ? { servername: unbracketed } : {}),
      port: parsed.port ? Number(parsed.port) : 443,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      agent: false,
      rejectUnauthorized: true,
      ...(tlsCa !== undefined ? { ca: tlsCa } : {}),
      headers: { ...safeHeaders, Host: parsed.host, Connection: 'close' },
      lookup: (_host, lookupOpts, cb) => {
        const allMode = typeof lookupOpts === 'object' && 'all' in lookupOpts && lookupOpts.all === true
        if (allMode) cb(null, [{ address: pinnedIp, family }])
        else cb(null, pinnedIp, family)
      },
    }
    const req = httpsRequest(reqOpts, (res) => {
      signal.removeEventListener('abort', onAbort)
      if (!settled) { settled = true; resolve(res) }
    })
    signal.addEventListener('abort', onAbort, { once: true })
    req.on('error', (err) => {
      signal.removeEventListener('abort', onAbort)
      if (!settled) { settled = true; reject(err) }
    })
    req.end()
  })
}

/** Normalize and validate an HTTP(S) proxy specification (`host:port` or `http(s)://host:port`). */
export function normalizeOutboundProxyUrl(raw: string | undefined): string | null {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return null
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `http://${trimmed}`
  let parsed: URL
  try { parsed = new URL(candidate) } catch { return null }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (!parsed.hostname) return null
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null
  return parsed.toString()
}

/** Parse Windows `ProxyServer` registry value (`127.0.0.1:7897` or `https=127.0.0.1:7897;http=...`). */
export function parseWindowsProxyServer(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (!trimmed.includes('=')) return normalizeOutboundProxyUrl(trimmed)
  const byScheme = new Map<string, string>()
  for (const part of trimmed.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const key = part.slice(0, eq).trim().toLowerCase()
    const val = part.slice(eq + 1).trim()
    if (key && val) byScheme.set(key, val)
  }
  const preferred = byScheme.get('https') ?? byScheme.get('http')
  return preferred ? normalizeOutboundProxyUrl(preferred) : null
}

/** Resolve an outbound HTTP(S) proxy URL from environment variables or Windows system proxy settings. */
export async function resolveOutboundProxyUrl(opts: {
  readonly platform: string
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly runExec?: RunExecFn | undefined
}): Promise<string | null> {
  const env = opts.env ?? process.env
  const envProxy = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy
  const normalizedEnv = normalizeOutboundProxyUrl(envProxy)
  if (normalizedEnv) return normalizedEnv
  if (opts.platform !== 'win32' || !opts.runExec) return null
  try {
    const res = await opts.runExec('reg.exe', ['query', WIN_INET_REG_KEY], 2_500, 64 * 1024)
    if (res.error || !res.stdout) return null
    const enabled = /^\s*ProxyEnable\s+REG_DWORD\s+0x0*1\b/imu.test(res.stdout)
    if (!enabled) return null
    const match = /^\s*ProxyServer\s+REG_SZ\s+(.+)$/imu.exec(res.stdout)
    return match?.[1] ? parseWindowsProxyServer(match[1]) : null
  } catch {
    return null
  }
}

/** Parse `Content-Range: bytes <start>-<end>/<total|*>` header for safe HTTP 206 resume verification. */
export function parseContentRange(header: string | undefined): { readonly start: number; readonly total: number } | null {
  if (!header) return null
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/iu.exec(header.trim())
  if (!match?.[1] || !match[3]) return null
  const start = Number(match[1])
  const total = match[3] === '*' ? 0 : Number(match[3])
  if (!Number.isSafeInteger(start) || start < 0) return null
  if (!Number.isSafeInteger(total) || total < 0) return null
  return { start, total }
}

/** Open an HTTPS GET request to a pre-validated public URL through an HTTP(S) CONNECT proxy tunnel. */
export function openProxiedHttpsRequest(
  parsed: URL,
  proxyUrl: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  tlsOptions?: ProxiedHttpsTlsOptions,
): Promise<IncomingMessage> {
  const proxy = new URL(proxyUrl)
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
    return Promise.reject(new Error(`unsupported proxy protocol: ${proxy.protocol}`))
  }
  const proxyHost = proxy.hostname.replace(/^\[|\]$/gu, '')
  const isHttpsProxy = proxy.protocol === 'https:'
  const tlsCa = normalizeTlsCa(tlsOptions?.ca)
  const targetHost = parsed.hostname.replace(/^\[|\]$/gu, '')
  const targetPort = parsed.port ? Number(parsed.port) : 443
  const authority = `${isIP(targetHost) === 6 ? `[${targetHost}]` : targetHost}:${targetPort}`
  const safeHeaders = sanitizeOutboundHeaders(headers)
  const connectHeaders: Record<string, string> = { Host: authority }
  if (proxy.username || proxy.password) {
    const rawAuth = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
    connectHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(rawAuth, 'utf8').toString('base64')}`
  }
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted')); return }
    let settled = false
    let outerSocket: { destroy(err?: Error): void } | null = null
    let activeSocket: { destroy(err?: Error): void } | null = null
    let activeReq: { destroy(err?: Error): void } | null = null
    const fail = (err: unknown): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      reject(err instanceof Error ? err : new Error(String(err)))
    }
    const onAbort = (): void => {
      const reason = signal.reason instanceof Error ? signal.reason : new Error('Aborted')
      activeReq?.destroy(reason)
      activeSocket?.destroy(reason)
      if (outerSocket && outerSocket !== activeSocket) outerSocket.destroy(reason)
      fail(reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const connectOpts = {
      hostname: proxyHost,
      port: proxy.port ? Number(proxy.port) : (isHttpsProxy ? 443 : 80),
      method: 'CONNECT',
      path: authority,
      headers: connectHeaders,
      timeout: PROXY_CONNECT_TIMEOUT_MS,
      agent: false as const,
    }
    const connectReq = isHttpsProxy
      ? httpsRequest({
        ...connectOpts,
        protocol: 'https:',
        ...(isIP(proxyHost) === 0 ? { servername: proxyHost } : {}),
        rejectUnauthorized: true,
        ...(tlsCa !== undefined ? { ca: tlsCa } : {}),
      })
      : httpRequest({
        ...connectOpts,
        protocol: 'http:',
      })
    activeReq = connectReq
    connectReq.on('timeout', () => { const err = new Error('proxy CONNECT timed out'); connectReq.destroy(err); fail(err) })
    connectReq.on('error', fail)
    connectReq.on('connect', (connectRes, tunnelSocket, head) => {
      outerSocket = tunnelSocket
      activeSocket = tunnelSocket
      tunnelSocket.on('error', fail)
      if (connectRes.statusCode !== 200) {
        const err = new Error(`proxy CONNECT failed (HTTP ${connectRes.statusCode ?? 0})`)
        tunnelSocket.destroy(err); fail(err); return
      }
      tunnelSocket.setTimeout(0)
      if (head.length > 0) tunnelSocket.unshift(head)
      const tlsSocket = tlsConnect({
        socket: tunnelSocket,
        ...(isIP(targetHost) === 0 ? { servername: targetHost } : {}),
        rejectUnauthorized: true,
        ...(tlsCa !== undefined ? { ca: tlsCa } : {}),
      })
      activeSocket = tlsSocket
      tlsSocket.on('error', fail)
      const innerReq = httpsRequest(
        {
          protocol: 'https:',
          hostname: targetHost,
          port: targetPort,
          path: `${parsed.pathname}${parsed.search}`,
          method: 'GET',
          // Keep `agent: undefined` with `createConnection`: in Node `https.request`, `agent: false`
          // spawns an `https.Agent` that ignores `createConnection`, while `agent: undefined` +
          // `createConnection` bypasses `https.globalAgent` (`req.agent === undefined`) and uses `tlsSocket`.
          agent: undefined,
          headers: { ...safeHeaders, Host: parsed.host, Connection: 'close' },
          createConnection: () => tlsSocket,
        },
        (res) => {
          if (settled) { res.resume(); return }
          settled = true
          signal.removeEventListener('abort', onAbort)
          resolve(res)
        },
      )
      activeReq = innerReq
      innerReq.on('error', fail)
      innerReq.end()
    })
    connectReq.end()
  })
}

/** Early redirect classification used during release-page tag resolution. */
export type EarlyRedirectAction = { readonly kind: 'tag'; readonly tag: string } | { readonly kind: 'no-release' }

/** Normalized response returned by {@link fetchSafeWithRedirects}. */
export interface SafeHopResponse {
  readonly status: number
  readonly location: string
  readonly finalUrl: string
  readonly contentLength: number
  readonly contentRange: string
  readonly earlyRedirect?: EarlyRedirectAction | undefined
  readonly incoming?: IncomingMessage | undefined
  readonly webRes?: Response | undefined
  drain(): Promise<void>
}

async function openOneHop(
  parsed: URL,
  pinnedIp: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
  usePinnedHttps: boolean,
  stage: string,
  proxyUrl?: string | null,
): Promise<SafeHopResponse> {
  if (usePinnedHttps) {
    const res = proxyUrl
      ? await openProxiedHttpsRequest(parsed, proxyUrl, headers, signal)
      : await openPinnedHttpsRequest(parsed, pinnedIp, headers, signal)
    return {
      status: res.statusCode ?? 0,
      location: typeof res.headers.location === 'string' ? res.headers.location : '',
      finalUrl: parsed.toString(),
      contentLength: Number(res.headers['content-length'] ?? 0) || 0,
      contentRange: typeof res.headers['content-range'] === 'string' ? res.headers['content-range'] : '',
      incoming: res,
      drain: () => { res.resume(); return Promise.resolve() },
    }
  }
  const res = await fetchImpl(parsed.toString(), { method: 'GET', headers, redirect: 'manual', signal })
  const finalUrl = res.url ? validateInstallOutboundUrl(res.url, stage).toString() : parsed.toString()
  return {
    status: res.status,
    location: res.headers.get('location') ?? '',
    finalUrl,
    contentLength: Number(res.headers.get('content-length') ?? 0) || 0,
    contentRange: res.headers.get('content-range') ?? '',
    webRes: res,
    drain: async () => { await cancelReadableBestEffort(res.body) },
  }
}

/** Execute a bounded manual-redirect HTTPS GET with per-hop SSRF/host/IP validation and optional proxy tunnel. */
export async function fetchSafeWithRedirects(opts: {
  readonly url: string
  readonly headers: Record<string, string>
  readonly signal: AbortSignal
  readonly fetchImpl: typeof fetch
  readonly usePinnedHttps: boolean
  readonly proxyUrl?: string | null | undefined
  readonly resolveHostIps: (hostname: string) => Promise<readonly string[]>
  readonly stage: string
  readonly onBeforeHop?: (() => void) | undefined
  readonly onRedirectUrl?: ((nextUrl: string) => EarlyRedirectAction | null) | undefined
  readonly requireLocationOnRedirect?: boolean | undefined
}): Promise<SafeHopResponse> {
  const initialOrigin = validateInstallOutboundUrl(opts.url, opts.stage).origin
  let currentUrl = opts.url
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const parsed = validateInstallOutboundUrl(currentUrl, opts.stage)
    const pinnedIp = opts.proxyUrl ? '' : await resolveAndVerifyHopIp(parsed, opts.resolveHostIps, opts.stage)
    const hopHeaders = sanitizeRedirectHopHeaders(opts.headers, parsed.origin === initialOrigin)
    opts.onBeforeHop?.()
    const res = await openOneHop(
      parsed,
      pinnedIp,
      hopHeaders,
      opts.signal,
      opts.fetchImpl,
      opts.usePinnedHttps,
      opts.stage,
      opts.proxyUrl,
    )
    if (res.status >= 300 && res.status < 400) {
      await res.drain()
      if (!res.location) {
        if (opts.requireLocationOnRedirect) throw redirectLimitErr(opts.stage, currentUrl)
        return res
      }
      const nextUrl = new URL(res.location, parsed).toString()
      const nextParsed = validateInstallOutboundUrl(nextUrl, opts.stage)
      const allowEarly = nextParsed.hostname.toLowerCase() === 'github.com' || nextParsed.origin === parsed.origin
      const early = allowEarly ? (opts.onRedirectUrl?.(nextUrl) ?? null) : null
      if (early !== null) return { ...res, finalUrl: nextUrl, earlyRedirect: early }
      if (hop === MAX_REDIRECT_HOPS) throw redirectLimitErr(opts.stage, nextUrl)
      currentUrl = nextUrl
      continue
    }
    return res
  }
  throw redirectLimitErr(opts.stage, opts.url)
}

/** Read a bounded UTF-8 text body from a {@link SafeHopResponse}. */
export async function readHopTextBounded(res: SafeHopResponse, maxBytes: number, signal: AbortSignal): Promise<string> {
  if (res.incoming) {
    const chunks: Buffer[] = []
    let total = 0
    const onAbort = (): void => { res.incoming?.destroy(signal.reason instanceof Error ? signal.reason : new Error('Aborted')) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      for await (const chunk of res.incoming) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
        total += buf.byteLength
        if (total > maxBytes) { res.incoming.destroy(); break }
        chunks.push(buf)
      }
      return Buffer.concat(chunks).toString('utf8')
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }
  if (!res.webRes) return ''
  if (!res.webRes.body) return (await res.webRes.text()).slice(0, maxBytes)
  const reader = res.webRes.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const step = await reader.read()
      if (step.done) break
      total += step.value.byteLength
      if (total > maxBytes) { await cancelReadableBestEffort(reader, 'maxBytes'); break }
      chunks.push(Buffer.from(step.value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}
