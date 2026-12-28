/** Trusted-window Chromium downloads and clipboard fallback reads. */
import { app, ipcMain, session } from 'electron'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { lookup as dnsLookup } from 'node:dns/promises'
import { closeSync, openSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import type { LookupFunction } from 'node:net'
import { extname, join } from 'node:path'
import { resolveDragFileName } from '@deepseek-ai/dsh-util-file-drag'
import { randomUUID } from 'node:crypto'
import type { FileSaveResult } from '@deepseek-ai/dsh-client-ui-file-actions/types'
import { isLoopbackHost } from './browser-guests.ts'
import { DESKTOP_IPC } from './ipc.ts'
import { resolveDurationMs } from './duration-env.ts'

/** DNS resolver returning all IP records for a hostname (injectable for deterministic tests). */
export type ImageHostLookup = (
  hostname: string,
  options: { all: true },
) => Promise<ReadonlyArray<{ readonly address: string; readonly family?: number }>>

/** Resolved public IP address and family pinned for a single clipboard-image HTTP(S) hop. */
export interface PinnedImageAddress {
  readonly address: string
  readonly family: 4 | 6
}

/** Single-hop HTTP(S) response consumed by clipboard image redirect, type, and size checks. */
export interface PinnedImageResponse {
  readonly status: number
  header(name: string): string | undefined
  /** Read body bytes up to `maxBytes`, aborting and destroying the stream on overflow or error. */
  readBody(maxBytes: number): Promise<Uint8Array>
  /** Discard the response body and release the underlying socket immediately. */
  cancel(): void
}

/** Injectable single-hop HTTP(S) transport receiving the validated pinned address. */
export type PinnedImageTransport = (
  url: URL,
  pinned: PinnedImageAddress,
  signal: AbortSignal,
) => Promise<PinnedImageResponse>

/** Optional test overrides for {@link installFileActions}. */
export interface InstallFileActionsOptions {
  /** Override the pinned single-hop HTTP(S) transport for deterministic tests. */
  readonly transport?: PinnedImageTransport
}

const defaultImageHostLookup: ImageHostLookup = (hostname, options) => dnsLookup(hostname, options)

function createAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('The operation was aborted', 'AbortError')
}

/**
 * Perform a single credential-less HTTP(S) GET pinned to an already-validated IP and family.
 * Preserves the original `Host` header and TLS SNI (`servername`) for domain hostnames.
 */
export function requestPinnedImage(
  url: URL,
  pinned: PinnedImageAddress,
  signal: AbortSignal,
): Promise<PinnedImageResponse> {
  if (signal.aborted) return Promise.reject(createAbortError(signal))
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest
  const bareHost = normalizeImageHost(url.hostname)
  const isLiteralIp = isIP(bareHost) !== 0
  const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
    if (options.all) {
      callback(null, [{ address: pinned.address, family: pinned.family }])
      return
    }
    callback(null, pinned.address, pinned.family)
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const settleReject = (error: unknown): void => {
      if (settled) return
      settled = true
      reject(error instanceof Error ? error : new Error('Original image unavailable'))
    }
    const req = send({
      protocol: url.protocol,
      hostname: bareHost,
      port: url.port ? Number(url.port) : undefined,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      agent: false,
      family: pinned.family,
      lookup: pinnedLookup,
      signal,
      headers: { Host: url.host },
      ...(url.protocol === 'https:' && !isLiteralIp ? { servername: bareHost } : {}),
    }, (res) => {
      if (settled) {
        res.destroy()
        return
      }
      settled = true
      let consumed = false
      const cancel = (): void => {
        if (!consumed) res.on('error', () => {})
        consumed = true
        res.destroy()
        req.destroy()
      }
      resolve({
        status: res.statusCode ?? 0,
        header(name: string): string | undefined {
          const value = res.headers[name.toLowerCase()]
          if (typeof value === 'string') return value
          if (Array.isArray(value)) return value.join(', ')
          return undefined
        },
        cancel,
        async readBody(maxBytes: number): Promise<Uint8Array> {
          if (consumed) return new Uint8Array(0)
          consumed = true
          const chunks: Uint8Array[] = []
          let size = 0
          try {
            for await (const rawChunk of res) {
              signal.throwIfAborted()
              const chunk: unknown = rawChunk
              if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) {
                throw new Error('Original image unavailable')
              }
              const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
              size += buffer.byteLength
              if (size > maxBytes) throw new Error('Original image exceeds the download limit')
              chunks.push(buffer)
            }
            signal.throwIfAborted()
            if (!res.complete) throw new Error('Original image unavailable')
            return new Uint8Array(Buffer.concat(chunks, size))
          } finally {
            res.destroy()
            req.destroy()
          }
        },
      })
    })
    req.on('error', settleReject)
    req.end()
  })
}

type Ipv6Words = readonly [number, number, number, number, number, number, number, number]

function normalizeImageHost(hostname: string): string {
  const normalized = hostname.replace(/\.+$/u, '').toLowerCase()
  const unwrapped = normalized.startsWith('[') && normalized.endsWith(']') ? normalized.slice(1, -1) : normalized
  const zoneAt = unwrapped.indexOf('%')
  return zoneAt === -1 ? unwrapped : unwrapped.slice(0, zoneAt)
}

function parseIpv4Octets(raw: string): readonly [number, number, number, number] | undefined {
  if (isIP(raw) !== 4) return undefined
  const parts = raw.split('.').map(Number)
  if (parts.length !== 4) return undefined
  const [a, b, c, d] = parts
  return a !== undefined && b !== undefined && c !== undefined && d !== undefined ? [a, b, c, d] : undefined
}

function parseIpv6Words(raw: string): Ipv6Words | undefined {
  if (isIP(raw) !== 6) return undefined
  let addr = raw
  const lastColon = addr.lastIndexOf(':')
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(addr.slice(lastColon + 1))
    if (v4 === undefined) return undefined
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = addr.split('::')
  if (halves.length > 2) return undefined
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return undefined
  const words = [...left, ...Array.from({ length: missing }, () => '0'), ...right].map(w => Number.parseInt(w, 16))
  if (words.length !== 8 || !words.every(w => Number.isInteger(w) && w >= 0 && w <= 0xffff)) return undefined
  const [w0, w1, w2, w3, w4, w5, w6, w7] = words
  return w0 !== undefined && w1 !== undefined && w2 !== undefined && w3 !== undefined
    && w4 !== undefined && w5 !== undefined && w6 !== undefined && w7 !== undefined
    ? [w0, w1, w2, w3, w4, w5, w6, w7]
    : undefined
}

function isPrivateOrLocalIpv4([a, b]: readonly [number, number, number, number]): boolean {
  return a === 0
    || a === 10
    || (a === 100 && b >= 64 && b <= 127)
    || a === 127
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
    || a >= 224
}

function isPrivateOrLocalIpv6(words: Ipv6Words): boolean {
  const [w0, w1, w2, w3, w4, w5, w6, w7] = words
  const isAllZeroPrefix = w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0
  if (isAllZeroPrefix && w4 === 0 && w5 === 0 && w6 === 0 && (w7 === 0 || w7 === 1)) return true
  const isIpv4Embedded = (isAllZeroPrefix && w4 === 0 && (w5 === 0xffff || w5 === 0))
    || (isAllZeroPrefix && w4 === 0xffff && w5 === 0)
    || (w0 === 0x0064 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0)
  if (isIpv4Embedded) {
    return isPrivateOrLocalIpv4([(w6 >> 8) & 0xff, w6 & 0xff, (w7 >> 8) & 0xff, w7 & 0xff])
  }
  return w0 === 0x2002
    || (w0 === 0x0064 && w1 === 0xff9b && w2 === 0x0001)
    || (w0 & 0xfe00) === 0xfc00
    || (w0 & 0xffc0) === 0xfe80
    || (w0 & 0xffc0) === 0xfec0
    || (w0 & 0xff00) === 0xff00
}

function isDisallowedImageHost(hostname: string): boolean {
  if (isLoopbackHost(hostname)) return true
  const host = normalizeImageHost(hostname)
  if (host.length === 0 || host === 'localhost' || host.endsWith('.localhost')) return true
  const v4 = parseIpv4Octets(host)
  if (v4 !== undefined) return isPrivateOrLocalIpv4(v4)
  const v6 = parseIpv6Words(host)
  if (v6 !== undefined) return isPrivateOrLocalIpv6(v6)
  return false
}

/** @param value - untrusted IPC input. @returns captured URL and destination policy. */
function saveRequest(value: unknown): { url: URL; name?: string; mediaType?: string; mode: 'download' | 'saveAs' } {
  if (typeof value !== 'object' || value === null
    || !('url' in value) || typeof value.url !== 'string'
    || ('name' in value && typeof value.name !== 'string')
    || ('mediaType' in value && typeof value.mediaType !== 'string')
    || !('mode' in value) || (value.mode !== 'download' && value.mode !== 'saveAs')) throw new Error('Invalid file save request')
  const url = new URL(value.url)
  if (!['https:', 'http:', 'blob:', 'data:'].includes(url.protocol) || url.username || url.password) throw new Error('Unsupported file source')
  return { url, mode: value.mode,
    ...'name' in value ? { name: value.name as string } : {},
    ...'mediaType' in value ? { mediaType: value.mediaType as string } : {},
  }
}

/**
 * Install trusted-window original-file operations.
 * @param assertOwner - rejects shell pages, subframes, and unowned windows.
 * @param hostUrl - current application Host excluded from image reads.
 * @param lookup - optional DNS lookup override for SSRF resolution checks.
 * @param options - optional transport override for deterministic tests.
 */
export function installFileActions(
  assertOwner: (event: IpcMainInvokeEvent) => BrowserWindow,
  hostUrl: () => string | undefined = () => undefined,
  lookup: ImageHostLookup = defaultImageHostLookup,
  options?: InstallFileActionsOptions,
): void {
  const transport = options?.transport ?? requestPinnedImage
  const timeoutMs = resolveDurationMs(process.env, 'DSH_DESKTOP_IMAGE_READ_TIMEOUT_MS', 30_000)
  const maxBytes = Number(process.env.DSH_DESKTOP_IMAGE_READ_MAX_BYTES ?? 64 * 1024 * 1024)
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('DSH_DESKTOP_IMAGE_READ_MAX_BYTES must be a positive integer')
  const pending = new Map<string, {
    event: IpcMainInvokeEvent
    owner: BrowserWindow
    request: ReturnType<typeof saveRequest>
    finish: (result: FileSaveResult | Error) => void
    started: () => void
    item?: Electron.DownloadItem
  }>()
  session.defaultSession.on('will-download', (_event, item, contents) => {
    const url = item.getURLChain()[0]
    if (url === undefined || !new URL(url).hash.startsWith('#dsh-download=')) return
    const entry = pending.get(url)
    if (entry === undefined || entry.owner.webContents !== contents) { item.cancel(); return }
    entry.started()
    entry.item = item
    let reserved: string | undefined
    try {
      assertOwner(entry.event)
      const name = resolveDragFileName({
        name: entry.request.name ?? item.getFilename(),
        mediaType: item.getMimeType() || entry.request.mediaType || '',
      })
      let destination = join(app.getPath('downloads'), name)
      if (entry.request.mode === 'saveAs') {
        item.setSaveDialogOptions({ defaultPath: destination, properties: ['showOverwriteConfirmation', 'createDirectory'] })
      } else {
        const extension = extname(destination)
        const stem = destination.slice(0, destination.length - extension.length)
        for (let index = 0; ; index++) {
          destination = index === 0 ? `${stem}${extension}` : `${stem} (${index})${extension}`
          try { closeSync(openSync(destination, 'wx')); break }
          catch (error) {
            if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST') continue
            throw error
          }
        }
        reserved = destination
        item.setSavePath(destination)
      }
      item.once('done', (_event, state) => {
        try {
          if (state !== 'completed') {
            if (reserved !== undefined) rmSync(reserved, { force: true })
            entry.finish(state === 'cancelled' ? { status: 'cancelled' } : new Error('File download interrupted'))
            return
          }
          if (!pending.has(url)) return
          assertOwner(entry.event)
          entry.finish({ status: 'saved', path: item.getSavePath() })
        } catch (error) { entry.finish(error instanceof Error ? error : new Error('File download unavailable')) }
      })
    } catch (error) {
      item.cancel()
      try { if (reserved !== undefined) rmSync(reserved, { force: true }) }
      catch (cleanupError) {
        entry.finish(new AggregateError([error, cleanupError], 'File download failed and its partial file could not be removed'))
        return
      }
      entry.finish(error instanceof Error ? error : new Error('File download unavailable'))
    }
  })
  const downloadTimeoutMs = resolveDurationMs(process.env, 'DSH_DESKTOP_FILE_DOWNLOAD_TIMEOUT_MS', 300_000)
  ipcMain.handle(DESKTOP_IPC.fileSave, (event, value: unknown): Promise<FileSaveResult> => {
    const owner = assertOwner(event)
    const request = saveRequest(value)
    // Fragments do not change the fetched resource; each native request has its own completion identity.
    request.url.hash = `dsh-download=${randomUUID()}`
    const url = request.url.href
    return new Promise((resolve, reject) => {
      const contents = owner.webContents
      const finish = (result: FileSaveResult | Error): void => {
        if (!pending.delete(url)) return
        clearTimeout(timer)
        owner.removeListener('closed', cancel)
        contents.removeListener('did-start-navigation', navigate)
        if (result instanceof Error) reject(result)
        else resolve(result)
      }
      const cancel = (): void => {
        const item = pending.get(url)?.item
        finish({ status: 'cancelled' })
        item?.cancel()
      }
      const navigate = (_event: Electron.Event, _url: string, inPlace: boolean, mainFrame: boolean): void => {
        if (mainFrame && !inPlace) cancel()
      }
      const timer = setTimeout(() => {
        const item = pending.get(url)?.item
        finish(new Error('File download timed out'))
        item?.cancel()
      }, downloadTimeoutMs)
      pending.set(url, { event, owner, request, finish, started: () => { clearTimeout(timer) } })
      owner.once('closed', cancel)
      contents.on('did-start-navigation', navigate)
      try { contents.downloadURL(url) }
      catch (error) { finish(error instanceof Error ? error : new Error('File download unavailable')) }
    })
  })
  ipcMain.handle(DESKTOP_IPC.clipboardImageRead, async (event, value: unknown) => {
    const owner = assertOwner(event)
    if (typeof value !== 'string') throw new Error('Invalid image URL')
    const checkedUrl = (value: string): URL => {
      const url = new URL(value)
      const host = hostUrl()
      const application = host === undefined ? undefined : new URL(host)
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password
        || isDisallowedImageHost(url.hostname)
        || (application !== undefined && url.port === application.port
          && (url.hostname === application.hostname || isLoopbackHost(url.hostname)))) {
        throw new Error('Invalid image URL')
      }
      return url
    }
    const resolvePinnedImageAddress = async (target: URL, signal: AbortSignal): Promise<PinnedImageAddress> => {
      const bareHost = normalizeImageHost(target.hostname)
      const literalFamily = isIP(bareHost)
      if (literalFamily === 4 || literalFamily === 6) return { address: bareHost, family: literalFamily }
      const records = await lookup(bareHost, { all: true })
      signal.throwIfAborted()
      const [first] = records
      if (first === undefined || records.some(record => isDisallowedImageHost(record.address))) {
        throw new Error('Invalid image URL')
      }
      const address = normalizeImageHost(first.address)
      const family = isIP(address)
      if (family !== 4 && family !== 6) throw new Error('Invalid image URL')
      return { address, family }
    }
    let url = checkedUrl(value)
    const contents = owner.webContents
    const lifetime = new AbortController()
    const abort = (): void => { lifetime.abort() }
    owner.once('closed', abort)
    const navigate = (_event: Electron.Event, _url: string, inPlace: boolean, mainFrame: boolean): void => {
      if (mainFrame && !inPlace) abort()
    }
    contents.on('did-start-navigation', navigate)
    try {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs)])
      let response: PinnedImageResponse
      for (let redirects = 0; ; redirects++) {
        const pinned = await resolvePinnedImageAddress(url, signal)
        response = await transport(url, pinned, signal)
        if (![301, 302, 303, 307, 308].includes(response.status)) break
        response.cancel()
        const location = response.header('location')
        if (redirects >= 20 || location === undefined) throw new Error('Invalid image redirect')
        url = checkedUrl(new URL(location, url).href)
      }
      if (response.status < 200 || response.status >= 300) {
        response.cancel()
        throw new Error('Original image unavailable')
      }
      const mediaType = response.header('content-type') ?? ''
      const mimeType = (mediaType.split(';', 1)[0] ?? '').trim().toLowerCase()
      if (!mimeType.startsWith('image/') || mimeType.length === 'image/'.length) {
        response.cancel()
        throw new Error('Invalid image content type')
      }
      const bytes = await response.readBody(maxBytes)
      assertOwner(event)
      lifetime.signal.throwIfAborted()
      return { bytes, mediaType }
    } finally {
      owner.removeListener('closed', abort)
      contents.removeListener('did-start-navigation', navigate)
    }
  })
}
