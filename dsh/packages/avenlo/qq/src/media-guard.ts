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

/**
 * Check whether an IPv4 or IPv6 literal resolves to loopback, private, link-local, NAT64, 6to4, or reserved space.
 * @param ip - Raw IPv4 or IPv6 address string.
 * @returns `true` when the address is non-public or unparseable (fail-closed).
 */
export function isPrivateOrLoopbackIp(ip: string): boolean {
  const raw = ip.trim().replace(/^\[|\]$/gu, '').split('%')[0]?.toLowerCase() ?? ''
  const kind = isIP(raw)
  if (kind === 4) {
    const [a = 0, b = 0] = raw.split('.').map(Number)
    return isPrivateIpv4Nums(a, b)
  }
  if (kind !== 6) return true
  try {
    // WHATWG URL normalizes all IPv6 forms (including ::ffff:127.0.0.1 -> ::ffff:7f00:1).
    const norm = new URL(`http://[${raw}]`).hostname.slice(1, -1)
    if (norm === '::' || norm === '::1') return true
    if (norm.startsWith('::ffff:') || norm.startsWith('64:ff9b::')) {
      const prefixLen = norm.startsWith('::ffff:') ? 7 : 9
      const tail = norm.slice(prefixLen).split(':')
      const w0 = tail[0]
      const w1 = tail[1]
      return tail.length === 2 && w0 !== undefined && w1 !== undefined
        ? isEmbeddedIpv4WordPrivate(Number.parseInt(w0, 16), Number.parseInt(w1, 16))
        : true
    }
    const segs = norm.split(':')
    const h0 = Number.parseInt(segs[0] || '0', 16)
    const h1 = Number.parseInt(segs[1] || '0', 16)
    if (h0 === 0x2002) return isEmbeddedIpv4WordPrivate(h1, Number.parseInt(segs[2] || '0', 16))
    if (h0 === 0x2001 && (h1 === 0x0000 || h1 === 0x0db8)) return true
    return (h0 & 0xfe00) === 0xfc00 || (h0 & 0xffc0) === 0xfe80 || (h0 & 0xff00) === 0xff00
  } catch {
    return true
  }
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
  readonly log?: LoggerLike | undefined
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
  headers?: Record<string, string>,
): Promise<{ status: number; location: string | null; contentType: string; buffer: Buffer }> {
  const family: 4 | 6 = isIP(pinnedIp) === 6 ? 6 : 4
  return new Promise((resolve, reject) => {
    let settled = false
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      reject(err)
    }
    const req = httpsRequest(
      {
        protocol: 'https:',
        hostname: parsed.hostname,
        servername: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: { Host: parsed.host, ...(headers ?? {}) },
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
          settled = true
          resolve({ status, location, contentType, buffer: Buffer.alloc(0) })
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
          if (settled) return
          settled = true
          resolve({ status, location, contentType, buffer: Buffer.concat(chunks) })
        })
        res.on('error', (err) => {
          fail(err)
        })
      },
    )
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Media request timed out after ${timeoutMs} ms`))
    })
    req.on('error', (err) => {
      fail(err)
    })
    req.end()
  })
}

/**
 * Download an HTTPS media asset with per-hop allowlist, pinned-IP DNS/TLS SSRF validation, timeout, and byte-cap enforcement.
 * @param url - Initial HTTPS media URL.
 * @param opts - Byte cap, timeout, hop limit, and injectable fetch/DNS resolvers.
 * @returns Bounded media buffer and final resolved metadata.
 */
export async function safeFetchMediaBuffer(url: string, opts: SafeFetchOptions): Promise<SafeFetchedMedia> {
  if (!Number.isFinite(opts.maxBytes) || opts.maxBytes <= 0) throw new Error('Invalid maxBytes')
  const maxHops = opts.maxHops ?? DEFAULT_MAX_REDIRECT_HOPS
  const timeoutMs = opts.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS
  const resolveIps = opts.resolveHostIps ?? (async (h: string) => {
    const records = await lookup(h, { all: true, order: 'verbatim' })
    return records.map(r => r.address)
  })

  let currentUrl = url
  for (let hop = 0; hop <= maxHops; hop += 1) {
    const parsed = new URL(currentUrl)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      throw new Error(`Blocked unsafe media URL: ${parsed.protocol}`)
    }
    if (!isAllowedMediaHost(parsed.hostname)) throw new Error(`Blocked untrusted media host: ${parsed.hostname}`)
    const ips = await resolveIps(parsed.hostname)
    const pinnedIp = ips[0]
    if (!pinnedIp || ips.some(isPrivateOrLoopbackIp)) {
      throw new Error(`Blocked SSRF target IP for host ${parsed.hostname}`)
    }

    if (!opts.fetchImpl) {
      const pinned = await fetchPinnedHttpsHop(parsed, pinnedIp, opts.maxBytes, timeoutMs, opts.headers)
      if (pinned.status >= 300 && pinned.status < 400) {
        if (!pinned.location || hop === maxHops) throw new Error(`Redirect failed at hop ${hop}`)
        currentUrl = new URL(pinned.location, parsed).toString()
        continue
      }
      if (pinned.status < 200 || pinned.status >= 300) throw new Error(`Media HTTP ${pinned.status}`)
      return { buffer: pinned.buffer, finalUrl: parsed.toString(), contentType: pinned.contentType, hops: hop }
    }

    const res = await opts.fetchImpl(parsed.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      ...(opts.headers ? { headers: opts.headers } : {}),
    })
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
          const step = await reader.read()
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
      const buf = Buffer.from(await res.arrayBuffer())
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
 * Check whether a byte buffer carries an ISO BMFF / MP4 `ftyp` box header at offset 4.
 * @param buf - Raw leading media bytes.
 * @returns `true` when `ftyp` magic bytes are present.
 */
export function hasMp4FtypSignature(buf: Uint8Array): boolean {
  return buf.byteLength >= 12 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70
}

/**
 * Build network-isolated FFmpeg arguments (`-protocol_whitelist file,pipe`) for local frame extraction.
 * @param localFilePath - Staged local filesystem path (remote URLs are rejected).
 * @param atSec - Seek timestamp in seconds.
 * @param width - Output JPEG width in pixels.
 * @returns Safe FFmpeg CLI argument vector.
 */
export function buildSafeLocalFfmpegArgs(localFilePath: string, atSec: number, width = 725): string[] {
  if (/^(?:https?|ftp|rtmp|rtsp|tcp|udp|tls|mmsh?):/iu.test(localFilePath.trim())) {
    throw new Error('Remote URL forbidden in FFmpeg; stage local file first')
  }
  const sec = Math.max(0, Number.isFinite(atSec) ? atSec : 0).toFixed(2)
  const w = Math.max(128, Math.min(1920, Math.trunc(width)))
  return [
    '-nostdin', '-hide_banner', '-loglevel', 'error',
    '-protocol_whitelist', 'file,pipe',
    '-ss', sec, '-i', localFilePath,
    '-frames:v', '1', '-vf', `scale=${w}:-2`,
    '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
  ]
}
