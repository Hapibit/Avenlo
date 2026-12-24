// Seals dsh-aurabot-qq/src/bili/vision.js:47-56 302-redirect FFmpeg SSRF via per-hop pinned-IP DNS/TLS validation.
import { lookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import type { LoggerLike } from './types.ts'

/** Allowlisted media CDN host suffixes for QQ, Bilibili, and Douyin downloads. */
export const ALLOWED_MEDIA_HOST_SUFFIXES = [
  '.bilibili.com',
  'b23.tv',
  '.hdslb.com',
  '.biliimg.com',
  '.bilivideo.com',
  '.bilivideo.cn',
  '.douyin.com',
  '.iesdouyin.com',
  '.douyinvod.com',
  'multimedia.nt.qq.com.cn',
  'gchat.qpic.cn',
  'c2cpicdw.qpic.cn',
] as const

/** Maximum HTTP redirect hops validated by `safeFetchMediaBuffer`. */
export const DEFAULT_MAX_REDIRECT_HOPS = 5
/** Default per-hop download timeout in milliseconds preventing tarpit hangs. */
export const DEFAULT_MEDIA_TIMEOUT_MS = 15_000

function isPrivateIpv4Nums(a: number, b: number): boolean {
  return (
    a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
  )
}

function isEmbeddedIpv4WordPrivate(hiWord: number, loWord: number): boolean {
  return isPrivateIpv4Nums((hiWord >>> 8) & 0xff, hiWord & 0xff) || (hiWord === 0 && loWord <= 1)
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  if (isIP(ip) !== 4) return null
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 0]
}

function parseIpv6Side(part: string, allowTrailingIpv4: boolean): number[] | null {
  if (!part) return []
  const tokens = part.split(':')
  const words: number[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? ''
    if (tok.includes('.')) {
      if (!allowTrailingIpv4 || i !== tokens.length - 1) return null
      const v4 = parseIpv4Octets(tok)
      if (!v4) return null
      words.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
      continue
    }
    if (!/^[0-9a-f]{1,4}$/iu.test(tok)) return null
    words.push(Number.parseInt(tok, 16))
  }
  return words
}

/**
 * Parse an IPv6 literal into canonical 8×16-bit hextets (handling `::` compression and trailing dotted-quad IPv4).
 * @param ip - Raw IPv6 address without brackets or zone identifier.
 * @returns Eight 16-bit integers, or `null` when malformed.
 */
function parseIpv6Hextets(ip: string): readonly number[] | null {
  const halves = ip.split('::')
  if (halves.length > 2) return null
  if (halves.length === 1) {
    const words = parseIpv6Side(halves[0] ?? '', true)
    return words && words.length === 8 ? words : null
  }
  const left = parseIpv6Side(halves[0] ?? '', false)
  const right = parseIpv6Side(halves[1] ?? '', true)
  if (!left || !right || left.length + right.length >= 8) return null
  const zeros = Array.from<number>({ length: 8 - left.length - right.length }).fill(0)
  return [...left, ...zeros, ...right]
}

/**
 * Check whether an IPv4 or IPv6 literal resolves to loopback, private, link-local, NAT64, 6to4, or reserved space.
 * @param ip - Raw IPv4 or IPv6 address string.
 * @returns `true` when the address is non-public or unparseable (fail-closed).
 */
export function isPrivateOrLoopbackIp(ip: string): boolean {
  const raw = ip.trim().replace(/^\[|\]$/gu, '').split('%')[0]?.toLowerCase() ?? ''
  const kind = isIP(raw)
  if (kind === 4) {
    const v4 = parseIpv4Octets(raw)
    return !v4 || isPrivateIpv4Nums(v4[0], v4[1])
  }
  if (kind !== 6) return true
  const h = parseIpv6Hextets(raw)
  if (!h) return true
  const [h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0, h5 = 0, h6 = 0, h7 = 0] = h
  const prefix96Zero = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0
  // ::/128, ::1/128, and all IPv4-compatible addresses in ::/96 (including ::127.0.0.1).
  if (prefix96Zero && h5 === 0) return true
  // ::ffff:0:0/96 IPv4-mapped addresses.
  if (prefix96Zero && h5 === 0xffff) return isEmbeddedIpv4WordPrivate(h6, h7)
  // ::ffff:0:0:0/96 IPv4-translated addresses (RFC 2765).
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return isEmbeddedIpv4WordPrivate(h6, h7)
  }
  // 64:ff9b::/96 well-known NAT64 (check embedded IPv4) and 64:ff9b:1::/48 local-use NAT64.
  if (h0 === 0x0064 && h1 === 0xff9b) {
    if (h2 === 0x0001) return true
    if (h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return isEmbeddedIpv4WordPrivate(h6, h7)
  }
  // 100::/64 discard-only prefix.
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true
  // 2001::/32 Teredo, 2001:10::/28 ORCHID, 2001:20::/28 ORCHIDv2, 2001:db8::/32 documentation.
  if (h0 === 0x2001) {
    if (h1 === 0x0000 || h1 === 0x0db8) return true
    if ((h1 & 0xfff0) === 0x0010 || (h1 & 0xfff0) === 0x0020) return true
  }
  // 2002::/16 6to4 (check embedded IPv4).
  if (h0 === 0x2002) return isEmbeddedIpv4WordPrivate(h1, h2)
  // fc00::/7 ULA, fe80::/10 link-local, fec0::/10 site-local, ff00::/8 multicast.
  return (h0 & 0xfe00) === 0xfc00
    || (h0 & 0xffc0) === 0xfe80
    || (h0 & 0xffc0) === 0xfec0
    || (h0 & 0xff00) === 0xff00
}

/**
 * Verify that a hostname matches `ALLOWED_MEDIA_HOST_SUFFIXES`.
 * @param hostname - Parsed URL hostname.
 * @returns `true` when allowlisted.
 */
export function isAllowedMediaHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/u, '')
  return Boolean(host) && ALLOWED_MEDIA_HOST_SUFFIXES.some(
    s => (s.startsWith('.') ? host === s.slice(1) || host.endsWith(s) : host === s),
  )
}

async function cancelReaderSafely(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason: string,
  log?: LoggerLike,
): Promise<void> {
  try {
    await reader.cancel(reason)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    log?.warn?.(`[avenlo-qq] reader cancel warning: ${msg}`)
  }
}

/** Options controlling `safeFetchMediaBuffer` byte limits, timeout, redirect budget, and DNS/transport hooks. */
export interface SafeFetchOptions {
  readonly maxBytes: number
  readonly maxHops?: number | undefined
  readonly timeoutMs?: number | undefined
  readonly headers?: Record<string, string> | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
  readonly allowAnyPublicHttpsHost?: boolean | undefined
  readonly log?: LoggerLike | undefined
}

const SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization'])

function sanitizeHeadersForHop(
  headers: Record<string, string> | undefined,
  sameOrigin: boolean,
): Record<string, string> | undefined {
  if (!headers) return undefined
  if (sameOrigin) return headers
  const cleaned: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (!SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) cleaned[key] = value
  }
  return cleaned
}

function assertHttpsPort443(parsed: URL): void {
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error(`Blocked unsafe media URL: ${parsed.protocol}`)
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new Error(`Blocked non-443 media port: ${parsed.port}`)
  }
}

async function withDeadline<T>(promise: Promise<T>, remainingMs: number, totalTimeoutMs: number): Promise<T> {
  if (remainingMs <= 0) throw new Error(`Media request timed out after ${totalTimeoutMs} ms`)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Media request timed out after ${totalTimeoutMs} ms`))
        }, remainingMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Validated media payload returned by `safeFetchMediaBuffer`. */
export interface SafeFetchedMedia {
  readonly buffer: Buffer
  readonly finalUrl: string
  readonly contentType: string
  readonly hops: number
}

function fetchPinnedHttpsHop(
  parsed: URL,
  pinnedIp: string,
  maxBytes: number,
  timeoutMs: number,
  totalTimeoutMs: number,
  headers?: Record<string, string>,
): Promise<{ status: number; location: string | null; contentType: string; buffer: Buffer }> {
  assertHttpsPort443(parsed)
  const family: 4 | 6 = isIP(pinnedIp) === 6 ? 6 : 4
  return new Promise((resolve, reject) => {
    let settled = false
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    const clearTimer = (): void => {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer)
        deadlineTimer = undefined
      }
    }
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      clearTimer()
      reject(err)
    }
    const succeed = (result: { status: number; location: string | null; contentType: string; buffer: Buffer }): void => {
      if (settled) return
      settled = true
      clearTimer()
      resolve(result)
    }
    const unbracketedHost = parsed.hostname.replace(/^\[|\]$/gu, '')
    const safeHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(headers ?? {})) {
      if (k.toLowerCase() !== 'host') safeHeaders[k] = v
    }
    const req = httpsRequest(
      {
        protocol: 'https:',
        hostname: unbracketedHost,
        ...(isIP(unbracketedHost) === 0 ? { servername: unbracketedHost } : {}),
        port: 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: { ...safeHeaders, Host: parsed.host },
        lookup: (_host, lookupOpts, cb) => {
          const allMode = typeof lookupOpts === 'object' && 'all' in lookupOpts && lookupOpts.all === true
          if (allMode) cb(null, [{ address: pinnedIp, family }])
          else cb(null, pinnedIp, family)
        },
      },
      (res) => {
        const status = res.statusCode ?? 0
        const locHeader = res.headers.location
        const location = typeof locHeader === 'string' ? locHeader : null
        const ctHeader = res.headers['content-type']
        const contentType = typeof ctHeader === 'string' ? ctHeader : 'application/octet-stream'
        if (status >= 300 && status < 400) {
          res.resume()
          succeed({ status, location, contentType, buffer: Buffer.alloc(0) })
          return
        }
        if (Number(res.headers['content-length'] ?? 0) > maxBytes) {
          res.destroy()
          fail(new Error('Media content-length exceeded'))
          return
        }
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer | Uint8Array) => {
          total += chunk.byteLength
          if (total > maxBytes) {
            res.destroy()
            fail(new Error(`Media stream exceeded ${maxBytes} bytes`))
            return
          }
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        })
        res.on('end', () => {
          succeed({ status, location, contentType, buffer: Buffer.concat(chunks) })
        })
        res.on('error', (err) => {
          fail(err)
        })
      },
    )
    deadlineTimer = setTimeout(() => {
      const err = new Error(`Media request timed out after ${totalTimeoutMs} ms`)
      req.destroy(err)
      fail(err)
    }, Math.max(1, timeoutMs))
    req.setTimeout(Math.max(1, timeoutMs), () => {
      const err = new Error(`Media request timed out after ${totalTimeoutMs} ms`)
      req.destroy(err)
      fail(err)
    })
    req.on('error', (err) => {
      fail(err)
    })
    req.end()
  })
}

/**
 * Download an HTTPS media asset with per-hop allowlist, pinned-IP DNS/TLS SSRF validation, hard total deadline, and byte-cap enforcement.
 * @param url - Initial HTTPS media URL.
 * @param opts - Byte cap, timeout, hop limit, and injectable fetch/DNS resolvers.
 * @returns Bounded media buffer and final resolved metadata.
 */
export async function safeFetchMediaBuffer(url: string, opts: SafeFetchOptions): Promise<SafeFetchedMedia> {
  if (!Number.isFinite(opts.maxBytes) || opts.maxBytes <= 0) throw new Error('Invalid maxBytes')
  const maxHops = opts.maxHops ?? DEFAULT_MAX_REDIRECT_HOPS
  const timeoutMs = opts.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS
  const deadlineAt = Date.now() + timeoutMs
  const initialOrigin = new URL(url).origin
  const remainingMs = (): number => {
    const rem = deadlineAt - Date.now()
    if (rem <= 0) throw new Error(`Media request timed out after ${timeoutMs} ms`)
    return rem
  }
  const resolveIps = opts.resolveHostIps ?? (async (h: string) => {
    const records = await lookup(h, { all: true, order: 'verbatim' })
    return records.map(r => r.address)
  })

  let currentUrl = url
  for (let hop = 0; hop <= maxHops; hop += 1) {
    const parsed = new URL(currentUrl)
    assertHttpsPort443(parsed)
    if (!opts.allowAnyPublicHttpsHost && !isAllowedMediaHost(parsed.hostname)) {
      throw new Error(`Blocked untrusted media host: ${parsed.hostname}`)
    }
    const ips = await withDeadline(resolveIps(parsed.hostname), remainingMs(), timeoutMs)
    const pinnedIp = ips[0]
    if (!pinnedIp || ips.some(isPrivateOrLoopbackIp)) {
      throw new Error(`Blocked SSRF target IP for host ${parsed.hostname}`)
    }
    const hopHeaders = sanitizeHeadersForHop(opts.headers, parsed.origin === initialOrigin)

    if (!opts.fetchImpl) {
      const pinned = await fetchPinnedHttpsHop(parsed, pinnedIp, opts.maxBytes, remainingMs(), timeoutMs, hopHeaders)
      if (pinned.status >= 300 && pinned.status < 400) {
        if (!pinned.location || hop === maxHops) throw new Error(`Redirect failed at hop ${hop}`)
        currentUrl = new URL(pinned.location, parsed).toString()
        continue
      }
      if (pinned.status < 200 || pinned.status >= 300) throw new Error(`Media HTTP ${pinned.status}`)
      return { buffer: pinned.buffer, finalUrl: parsed.toString(), contentType: pinned.contentType, hops: hop }
    }

    const res = await withDeadline(
      opts.fetchImpl(parsed.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(remainingMs()),
        ...(hopHeaders ? { headers: hopHeaders } : {}),
      }),
      remainingMs(),
      timeoutMs,
    )
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc || hop === maxHops) throw new Error(`Redirect failed at hop ${hop}`)
      currentUrl = new URL(loc, parsed).toString()
      continue
    }
    if (!res.ok) throw new Error(`Media HTTP ${res.status}`)
    if (Number(res.headers.get('content-length') ?? 0) > opts.maxBytes) {
      throw new Error('Media content-length exceeded')
    }

    const chunks: Buffer[] = []
    let total = 0
    if (res.body) {
      const reader = res.body.getReader()
      try {
        for (;;) {
          const step = await withDeadline(reader.read(), remainingMs(), timeoutMs)
          if (step.done) break
          total += step.value.byteLength
          if (total > opts.maxBytes) {
            await cancelReaderSafely(reader, 'maxBytes', opts.log)
            throw new Error(`Media stream exceeded ${opts.maxBytes} bytes`)
          }
          chunks.push(Buffer.from(step.value))
        }
      } finally {
        reader.releaseLock()
      }
    } else {
      const buf = Buffer.from(await withDeadline(res.arrayBuffer(), remainingMs(), timeoutMs))
      if (buf.byteLength > opts.maxBytes) throw new Error(`Media exceeded ${opts.maxBytes} bytes`)
      chunks.push(buf)
    }
    return {
      buffer: Buffer.concat(chunks),
      finalUrl: parsed.toString(),
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      hops: hop,
    }
  }
  throw new Error('Max redirect hops exceeded')
}

/**
 * Download an HTTPS audio payload from any public port-443 host with pinned-IP SSRF validation and byte caps.
 * @param url - Initial HTTPS audio URL.
 * @param opts - Byte cap, timeout, hop limit, and injectable fetch/DNS resolvers.
 * @returns Bounded audio buffer and final resolved metadata.
 */
export async function safeFetchArbitraryHttpsAudio(url: string, opts: SafeFetchOptions): Promise<SafeFetchedMedia> {
  return safeFetchMediaBuffer(url, { ...opts, allowAnyPublicHttpsHost: true })
}

/**
 * Check whether a byte buffer carries an ISO BMFF / MP4 `ftyp` box header at offset 4.
 * @param buf - Raw leading media bytes.
 * @returns `true` when `ftyp` magic bytes are present.
 */
export function hasMp4FtypSignature(buf: Uint8Array): boolean {
  return buf.byteLength >= 12 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70
}

const WINDOWS_DEVICE_PREFIX_RE = /^(?:[\\/]{2}[?.][\\/]|[\\/][?]{2}[\\/]|\\[?][\\/])/u
const WINDOWS_UNC_PATH_RE = /^[\\/]{2}[^\\/]+[\\/]/u
const WINDOWS_DRIVE_PATH_RE = /^[a-zA-Z]:[\\/]/u
const PROTOCOL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u

/**
 * Build network-isolated FFmpeg arguments (`-protocol_whitelist file,pipe`) for local frame extraction.
 * @param localFilePath - Staged local filesystem path (remote URLs, schemes, flags, and device paths are rejected).
 * @param atSec - Seek timestamp in seconds.
 * @param width - Output JPEG width in pixels.
 * @returns Safe FFmpeg CLI argument vector.
 */
export function buildSafeLocalFfmpegArgs(localFilePath: string, atSec: number, width = 725): string[] {
  const trimmed = localFilePath.trim()
  if (!trimmed) throw new Error('Local media path must not be empty')
  if (/[\x00-\x1f\x7f]/u.test(trimmed)) throw new Error('Control characters forbidden in FFmpeg path')
  if (trimmed.startsWith('-')) throw new Error('Leading dash flag forbidden in FFmpeg path')
  if (WINDOWS_DEVICE_PREFIX_RE.test(trimmed)) throw new Error('Windows device path forbidden in FFmpeg')
  if (WINDOWS_UNC_PATH_RE.test(trimmed)) throw new Error('UNC path forbidden in FFmpeg')
  if (!WINDOWS_DRIVE_PATH_RE.test(trimmed) && PROTOCOL_SCHEME_RE.test(trimmed)) {
    throw new Error('Remote URL or protocol scheme forbidden in FFmpeg; stage local file first')
  }
  const sec = Math.max(0, Number.isFinite(atSec) ? atSec : 0).toFixed(2)
  const safeWidth = Number.isFinite(width) ? width : 725
  const w = Math.max(128, Math.min(1920, Math.trunc(safeWidth)))
  return [
    '-nostdin', '-hide_banner', '-loglevel', 'error',
    '-protocol_whitelist', 'file,pipe',
    '-ss', sec, '-i', trimmed,
    '-frames:v', '1', '-vf', `scale=${w}:-2`,
    '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
  ]
}
