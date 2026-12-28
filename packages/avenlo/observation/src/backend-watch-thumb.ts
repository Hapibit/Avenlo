/**
 * BGRA32-to-PNG encoding and cached/scoped watch-thumbnail samplers extracted from
 * `@deepseek-ai/dsh-avenlo-observation/src/backend`.
 *
 * @module @deepseek-ai/dsh-avenlo-observation/src/backend-watch-thumb
 */

import { promisify } from 'node:util'
import { deflate, deflateSync } from 'node:zlib'
import { assemblePngBytes } from './internal-utils.ts'
import { parseScreenScope } from './screen-target.ts'
import type { RawWatchThumbnailSample } from './types.ts'

const deflateAsync = promisify(deflate)

function prepareBgra32PngInputs(
  bgra: Uint8Array,
  width: number,
  height: number,
): { readonly scanlines: Buffer; readonly ihdr: Buffer } {
  const w = Math.max(1, Math.trunc(width))
  const h = Math.max(1, Math.trunc(height))
  const rowStride = 1 + w * 4
  const scanlines = Buffer.allocUnsafe(h * rowStride)
  for (let y = 0; y < h; y += 1) {
    const dstRow = y * rowStride
    scanlines[dstRow] = 0
    for (let x = 0; x < w; x += 1) {
      const src = (y * w + x) * 4
      const dst = dstRow + 1 + x * 4
      scanlines[dst] = bgra[src + 2] ?? 0
      scanlines[dst + 1] = bgra[src + 1] ?? 0
      scanlines[dst + 2] = bgra[src] ?? 0
      scanlines[dst + 3] = 255
    }
  }
  const ihdr = Buffer.allocUnsafe(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return { scanlines, ihdr }
}

/**
 * Encode raw 32-bit BGRA pixels (with zeroed/opaque alpha) into an uncompressed-filter RGBA PNG buffer.
 * @param bgra - Row-major top-down BGRA pixel buffer (`>= width * height * 4` bytes).
 * @param width - Pixel width (`>= 1`).
 * @param height - Pixel height (`>= 1`).
 * @returns Encoded PNG bytes.
 */
export function encodeBgra32ToPng(bgra: Uint8Array, width: number, height: number): Uint8Array {
  const { scanlines, ihdr } = prepareBgra32PngInputs(bgra, width, height)
  const compressed = deflateSync(scanlines, { level: 1 })
  return assemblePngBytes(ihdr, compressed)
}

/**
 * Asynchronous variant of {@link encodeBgra32ToPng} offloading zlib deflate to libuv so
 * watch-thumbnail PNG encoding never stalls the Host event loop.
 * @param bgra - Raw BGRA pixel buffer (4 bytes per pixel).
 * @param width - Image width in pixels.
 * @param height - Image height in pixels.
 * @returns Encoded RGBA PNG bytes.
 */
export async function encodeBgra32ToPngAsync(bgra: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  const { scanlines, ihdr } = prepareBgra32PngInputs(bgra, width, height)
  const compressed = await deflateAsync(scanlines, { level: 1 })
  return assemblePngBytes(ihdr, compressed)
}

/** Raw color/luma watch thumbnail frame returned by OS screen probes before optional PNG encoding. */
export interface CapturedWatchThumbData {
  readonly target: string
  readonly luma64x36: Uint8Array
  readonly bgra?: Uint8Array
  readonly width?: number
  readonly height?: number
  readonly pngBytes?: Uint8Array
}

interface WatchThumbEntry {
  readonly capturedAt: number
  readonly target: string
  readonly luma64x36: Uint8Array
  readonly width: number
  readonly height: number
  bgra: Uint8Array | undefined
  pngBytes: Uint8Array | undefined
  encoding: Promise<Uint8Array> | undefined
}

/** Publish a new capture before encoding. Late completions can only update their own entry. */
function createWatchThumbCacheState(
  captureRaw: () => CapturedWatchThumbData | null,
  options?: { readonly now?: () => number; readonly ttlMs?: number },
) {
  const now = options?.now ?? Date.now
  const ttlMs = options?.ttlMs ?? 250
  let cached: WatchThumbEntry | undefined
  return (wantFrame: boolean): WatchThumbEntry | undefined => {
    const capturedAt = now()
    if (wantFrame && cached && capturedAt >= cached.capturedAt && capturedAt - cached.capturedAt <= ttlMs
      && (cached.pngBytes?.length || cached.bgra)) return cached
    const raw = captureRaw()
    cached = raw ? {
      capturedAt, target: raw.target, luma64x36: raw.luma64x36,
      width: raw.width ?? 64, height: raw.height ?? 36,
      bgra: raw.pngBytes?.length ? undefined : raw.bgra, pngBytes: raw.pngBytes, encoding: undefined,
    } : undefined
    return cached
  }
}

function thumbnailResult(entry: WatchThumbEntry, wantFrame: boolean): RawWatchThumbnailSample {
  const { target, luma64x36, pngBytes, width, height } = entry
  if (!wantFrame || !pngBytes?.length) return { target, luma64x36 }
  entry.bgra = undefined
  return { target, luma64x36, pngBytes, width, height }
}

/**
 * Wrap a raw watch thumbnail sampler with a short-TTL frame cache so a subsequent
 * `{ includeFrame: true }` follow-up after MAD trigger encodes PNG from cached pixels
 * without performing a second OS/GDI screen capture.
 * @param captureRaw - Raw thumbnail pixel/luma capture callback.
 * @param options - Optional clock function and cache TTL override in milliseconds.
 * @returns Cached thumbnail sampler returning luma and optional PNG bytes.
 */
export function createCachedWatchThumbSampler(
  captureRaw: () => CapturedWatchThumbData | null,
  options?: { readonly now?: () => number; readonly ttlMs?: number },
): (request?: { readonly includeFrame?: boolean }) => RawWatchThumbnailSample | null {
  const select = createWatchThumbCacheState(captureRaw, options)
  return (request) => {
    const wantFrame = request?.includeFrame === true
    const entry = select(wantFrame)
    if (!entry) return null
    if (wantFrame && entry.bgra) entry.pngBytes = encodeBgra32ToPng(entry.bgra, entry.width, entry.height)
    return thumbnailResult(entry, wantFrame)
  }
}

/**
 * Asynchronous variant of {@link createCachedWatchThumbSampler} encoding cached/captured
 * BGRA frames via libuv `deflate` instead of blocking the event loop with `deflateSync`.
 * @param captureRaw - Raw thumbnail pixel/luma capture callback.
 * @param options - Optional clock function and cache TTL override in milliseconds.
 * @returns Asynchronous cached thumbnail sampler returning luma and optional PNG bytes.
 */
export function createCachedWatchThumbSamplerAsync(
  captureRaw: () => CapturedWatchThumbData | null,
  options?: { readonly now?: () => number; readonly ttlMs?: number },
): (request?: { readonly includeFrame?: boolean }) => Promise<RawWatchThumbnailSample | null> {
  const select = createWatchThumbCacheState(captureRaw, options)
  return async (request) => {
    const wantFrame = request?.includeFrame === true
    const entry = select(wantFrame)
    if (!entry) return null
    if (wantFrame && entry.bgra) {
      try {
        entry.encoding ??= encodeBgra32ToPngAsync(entry.bgra, entry.width, entry.height)
        entry.pngBytes = await entry.encoding
      } finally {
        entry.encoding = undefined
      }
    }
    return thumbnailResult(entry, wantFrame)
  }
}

/** GDI only captures a whole display. Each authorized scope has its own frame cache. */
export function createScopedWin32ThumbnailSampler(capture: (all: boolean) => CapturedWatchThumbData | null) {
  const primary = createCachedWatchThumbSamplerAsync(() => capture(false))
  const virtual = createCachedWatchThumbSamplerAsync(() => capture(true))
  return async (request: { readonly target?: string; readonly includeFrame?: boolean }): Promise<RawWatchThumbnailSample | null> => {
    const scope = parseScreenScope(request.target ?? '')
    if (!scope || scope.kind === 'monitor') return null
    return scope.kind === 'all' ? virtual(request) : primary(request)
  }
}
