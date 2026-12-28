/** Local Web document and authenticated HTTP forwarding for the application window. */
import { open, readFile, realpath, stat, type FileHandle } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'

const MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.woff2': 'font/woff2', '.png': 'image/png', '.ico': 'image/x-icon', '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
}
const BOOT = '<script>globalThis.__DSH_BOOT_READY__ = Promise.withResolvers()</script>'
const APPLICATION_POLICY = [
  "default-src 'self'",
  // The packaged Cordis loader evaluates config expressions. Script resources remain limited to this origin.
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  // CSP host expressions cannot match IPv6 literals. The Electron request gate restricts these socket schemes to the owned Host.
  "connect-src 'self' ws: wss:",
  "img-src 'self' blob: data: https: http:",
  "media-src 'self' blob: data:",
  "font-src 'self' data:",
  "worker-src 'self' blob:",
  "frame-src 'self' blob: data: about:",
  "base-uri 'none'",
  "object-src 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ')

const SVG_POLICY = "default-src 'none'; sandbox"

function errnoHttpStatus(error: unknown): 400 | 404 | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null
  const code = error.code
  if (code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR') return 404
  if (code === 'EINVAL' || code === 'ENAMETOOLONG' || code === 'ERR_INVALID_ARG_VALUE') return 400
  return null
}

/** Options controlling static local web document responses. */
export interface ServeWebDocumentOptions {
  /** Whether to inject `__DSH_BOOT_READY__` into `/index.html` (default `true`). */
  injectBootReady?: boolean
}

type ByteRangeResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'unsatisfiable' }
  | { readonly kind: 'range'; readonly start: number; readonly end: number }

const SINGLE_BYTE_RANGE_RE = /^bytes=(\d*)-(\d*)$/iu

function parseSingleByteRange(header: string | null, total: number): ByteRangeResult {
  if (header === null) return { kind: 'none' }
  const trimmed = header.trim()
  if (trimmed.length < 6 || trimmed.slice(0, 6).toLowerCase() !== 'bytes=') return { kind: 'none' }
  const match = SINGLE_BYTE_RANGE_RE.exec(trimmed)
  if (match === null) {
    // Multiple comma-separated ranges fall back to 200 full content per RFC 9110; malformed single range is 416.
    return trimmed.includes(',') ? { kind: 'none' } : { kind: 'unsatisfiable' }
  }
  const startPart = match[1] ?? ''
  const endPart = match[2] ?? ''
  if (total <= 0 || (startPart === '' && endPart === '')) {
    return { kind: 'unsatisfiable' }
  }
  if (startPart === '') {
    const suffix = Number(endPart)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' }
    const start = Math.max(0, total - suffix)
    return { kind: 'range', start, end: total - 1 }
  }
  const start = Number(startPart)
  if (!Number.isSafeInteger(start) || start < 0 || start >= total) {
    return { kind: 'unsatisfiable' }
  }
  if (endPart === '') {
    return { kind: 'range', start, end: total - 1 }
  }
  const requestedEnd = Number(endPart)
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
    return { kind: 'unsatisfiable' }
  }
  return { kind: 'range', start, end: Math.min(requestedEnd, total - 1) }
}

function contentSecurityPolicyForExt(ext: string): string | undefined {
  if (ext === '.html') return APPLICATION_POLICY
  if (ext === '.svg') return SVG_POLICY
  return undefined
}

function isContainedPath(realTarget: string, realPrefix: string): boolean {
  if (process.platform === 'win32') {
    return realTarget.toLowerCase().startsWith(realPrefix.toLowerCase())
  }
  return realTarget.startsWith(realPrefix)
}

function buildBaseDocumentHeaders(realTarget: string): Readonly<Record<string, string>> {
  const ext = extname(realTarget).toLowerCase()
  const headers: Record<string, string> = {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'accept-ranges': 'bytes',
  }
  const csp = contentSecurityPolicyForExt(ext)
  if (csp !== undefined) headers['content-security-policy'] = csp
  return headers
}

function buildRangeErrorResponse(
  baseHeaders: Readonly<Record<string, string>>,
  total: number,
): Response {
  return new Response(null, {
    status: 416,
    headers: {
      ...baseHeaders,
      'content-length': '0',
      'content-range': `bytes */${String(total)}`,
    },
  })
}

function buildPartialResponse(
  body: Uint8Array<ArrayBuffer> | null,
  baseHeaders: Readonly<Record<string, string>>,
  start: number,
  end: number,
  total: number,
  contentLength: number,
): Response {
  return new Response(body, {
    status: 206,
    headers: {
      ...baseHeaders,
      'content-length': String(contentLength),
      'content-range': `bytes ${String(start)}-${String(end)}/${String(total)}`,
    },
  })
}

function buildFullResponse(
  body: Uint8Array<ArrayBuffer> | null,
  baseHeaders: Readonly<Record<string, string>>,
  contentLength: number,
): Response {
  return new Response(body, {
    headers: { ...baseHeaders, 'content-length': String(contentLength) },
  })
}

function decodeRequestPathname(requestUrl: string): string | null {
  const pathname = new URL(requestUrl).pathname
  if (!pathname.includes('%')) return pathname
  try {
    return decodeURIComponent(pathname)
  } catch {
    return null
  }
}

async function resolveContainedTarget(root: string, pathname: string): Promise<string | Response> {
  const directory = resolve(root)
  const directoryPrefix = directory.endsWith(sep) ? directory : directory + sep
  const target = resolve(directory, '.' + (pathname === '/' ? '/index.html' : pathname))
  if (!target.startsWith(directoryPrefix)) return new Response(null, { status: 403 })
  let realDirectory: string
  let realTarget: string
  try {
    ;[realDirectory, realTarget] = await Promise.all([realpath(directory), realpath(target)])
  } catch (error) {
    const status = errnoHttpStatus(error)
    if (status !== null) return new Response(null, { status })
    throw error
  }
  const realPrefix = realDirectory.endsWith(sep) ? realDirectory : realDirectory + sep
  if (!isContainedPath(realTarget, realPrefix)) return new Response(null, { status: 403 })
  return realTarget
}

function serveBufferedDocument(
  body: Buffer<ArrayBuffer> | null,
  total: number,
  baseHeaders: Readonly<Record<string, string>>,
  rangeHeader: string | null,
  isHead: boolean,
): Response {
  const parsedRange = parseSingleByteRange(rangeHeader, total)
  if (parsedRange.kind === 'unsatisfiable') {
    return buildRangeErrorResponse(baseHeaders, total)
  }
  if (parsedRange.kind === 'range') {
    const len = parsedRange.end - parsedRange.start + 1
    const slice = isHead || body === null
      ? null
      : new Uint8Array(body.buffer, body.byteOffset + parsedRange.start, len)
    return buildPartialResponse(slice, baseHeaders, parsedRange.start, parsedRange.end, total, len)
  }
  const fullBody = isHead || body === null
    ? null
    : new Uint8Array(body.buffer, body.byteOffset, total)
  return buildFullResponse(fullBody, baseHeaders, total)
}

async function readRangeSlice(
  fh: FileHandle,
  start: number,
  len: number,
): Promise<{ readonly buf: Buffer<ArrayBuffer>; readonly bytesRead: number }> {
  const buf = Buffer.allocUnsafe(len)
  let bytesRead = 0
  while (bytesRead < len) {
    const { bytesRead: n } = await fh.read(buf, bytesRead, len - bytesRead, start + bytesRead)
    if (n === 0) break
    bytesRead += n
  }
  return { buf, bytesRead }
}

async function serveHandleDocument(
  realTarget: string,
  baseHeaders: Readonly<Record<string, string>>,
  rangeHeader: string | null,
  isHead: boolean,
): Promise<Response> {
  if (isHead) {
    let st: Awaited<ReturnType<typeof stat>>
    try {
      st = await stat(realTarget)
    } catch (error) {
      const status = errnoHttpStatus(error)
      if (status !== null) return new Response(null, { status })
      throw error
    }
    if (!st.isFile()) return new Response(null, { status: 404 })
    return serveBufferedDocument(null, st.size, baseHeaders, rangeHeader, true)
  }
  let fh: FileHandle
  try {
    fh = await open(realTarget, 'r')
  } catch (error) {
    const status = errnoHttpStatus(error)
    if (status !== null) return new Response(null, { status })
    throw error
  }
  try {
    const st = await fh.stat()
    if (!st.isFile()) return new Response(null, { status: 404 })
    const total = st.size
    const parsedRange = parseSingleByteRange(rangeHeader, total)
    if (parsedRange.kind === 'unsatisfiable') {
      return buildRangeErrorResponse(baseHeaders, total)
    }
    if (parsedRange.kind === 'range') {
      const len = parsedRange.end - parsedRange.start + 1
      const { buf, bytesRead } = await readRangeSlice(fh, parsedRange.start, len)
      if (bytesRead === 0) {
        const actualSize = (await fh.stat()).size
        return buildRangeErrorResponse(baseHeaders, actualSize)
      }
      const actualEnd = parsedRange.start + bytesRead - 1
      return buildPartialResponse(
        new Uint8Array(buf.buffer, buf.byteOffset, bytesRead),
        baseHeaders,
        parsedRange.start,
        actualEnd,
        total,
        bytesRead,
      )
    }
    const buf = await fh.readFile()
    return buildFullResponse(
      new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      baseHeaders,
      buf.byteLength,
    )
  } catch (error) {
    const status = errnoHttpStatus(error)
    if (status !== null) return new Response(null, { status })
    throw error
  } finally {
    await fh.close()
  }
}

/**
 * Read an application-owned static asset; the index waits for asynchronous Host injections.
 * Supports `Content-Length`, `Accept-Ranges: bytes`, and single-interval HTTP `Range` (`206`/`416`).
 * @param request - Local application request.
 * @param root - Packaged Web dist directory.
 * @param options - Optional HTML boot-injection controls.
 * @returns Static response, or a missing/invalid/range-error response.
 */
export async function serveWebDocument(
  request: Request,
  root: string,
  options?: ServeWebDocumentOptions,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 })
  const pathname = decodeRequestPathname(request.url)
  if (pathname === null) return new Response(null, { status: 400 })
  const resolved = await resolveContainedTarget(root, pathname)
  if (resolved instanceof Response) return resolved
  const baseHeaders = buildBaseDocumentHeaders(resolved)
  const injectBootReady = options?.injectBootReady !== false
  const isHead = request.method === 'HEAD'
  const rangeHeader = request.headers.get('range')
  if (injectBootReady && (pathname === '/' || pathname === '/index.html')) {
    let body: Buffer
    try {
      body = await readFile(resolved)
    } catch (error) {
      const status = errnoHttpStatus(error)
      if (status !== null) return new Response(null, { status })
      throw error
    }
    const injected = Buffer.from(body.toString('utf8').replace('<head>', '<head>' + BOOT), 'utf8')
    return serveBufferedDocument(injected, injected.byteLength, baseHeaders, rangeHeader, isHead)
  }
  return serveHandleDocument(resolved, baseHeaders, rangeHeader, isHead)
}

/** Cookie store operations used to remove legacy Host authentication cookies. */
export interface HostCookieStore {
  get(filter: { url: string }): Promise<readonly { readonly name: string }[]>
  remove(url: string, name: string): Promise<void>
}

/**
 * Remove every `dsh-auth-*` cookie that earlier releases left in a cookie store for the Host's hostname.
 * Cookies ignore ports, so cookies from earlier random-port Hosts would otherwise travel with every
 * request to that hostname until they expire.
 * @param cookies - Electron session cookie store.
 * @param url - Host URL; cookies for its hostname on every port are removed.
 */
export async function removeLegacyHostCookies(cookies: HostCookieStore, url: string): Promise<void> {
  const origin = new URL(url).origin
  for (const { name } of await cookies.get({ url: origin })) {
    if (name.startsWith('dsh-auth-')) await cookies.remove(origin, name)
  }
}

/**
 * Response headers not relayed to the renderer. `set-cookie` would hand the
 * Host's authentication cookie to the page's cookie jar, which the shell owns
 * instead; the rest describe the Node `fetch` connection (its encoding, length,
 * and hop-by-hop transport), which Chromium never sees.
 */
const WITHHELD_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  'set-cookie',
  'content-encoding', 'content-length',
  'transfer-encoding', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade', 'proxy-authenticate', 'proxy-authorization',
])

/** Host routes whose responses carry immutable cache headers keyed by a per-process revision. */
const PLUGIN_BUNDLE_PATH = /^\/plugins\//u

/**
 * Forward local application requests to its authenticated Host, preserving streaming and cancellation.
 * Plugin bundle responses lose their `cache-control` for `no-store`: the Host marks them immutable
 * under a revision that changes every launch, so Chromium's disk cache would only accumulate bundles
 * no later launch can reuse.
 * @param request - Request from the application origin.
 * @param host - Owned Host URL.
 * @param cookie - Desktop-private credential carried in the Cookie header for the owned Host.
 * @returns Host response without connection-level headers.
 */
export async function forwardWebRequest(request: Request, host: string, cookie: string): Promise<Response> {
  const source = new URL(request.url)
  const origin = request.headers.get('origin')
  if (origin !== null && origin !== 'dsh-app://app') return new Response(null, { status: 403 })
  const target = new URL(host)
  target.pathname = source.pathname
  target.search = source.search
  const headers = new Headers(request.headers)
  for (const name of ['host', 'origin', 'cookie', 'sec-fetch-site']) headers.delete(name)
  headers.set('cookie', cookie)
  const init = { method: request.method, headers, body: request.body, signal: request.signal, duplex: 'half', redirect: 'manual' as const }
  const response = await fetch(target, init)
  const outgoing = new Headers()
  for (const [name, value] of response.headers) {
    if (!WITHHELD_RESPONSE_HEADERS.has(name)) outgoing.append(name, value)
  }
  if (PLUGIN_BUNDLE_PATH.test(source.pathname)) outgoing.set('cache-control', 'no-store')
  return new Response(response.body, { status: response.status, headers: outgoing })
}
