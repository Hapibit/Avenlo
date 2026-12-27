/** Send only newly authorized, recent frames. The voice channel never saves screen attachments. */
import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'

type Frame = { capturedAt: number; target: string; pngBytes: Uint8Array }
type FrameReadOptions = { readonly allowScreenTarget?: boolean }
type Pulse = {
  peekLiveFrame?(id: string, after?: number, options?: FrameReadOptions): Frame | undefined
  isLiveFrameCurrent?(id: string, capturedAt: number, target: string, options?: FrameReadOptions): boolean
}
type Encoder = { encodePreviewJpeg?(bytes: Uint8Array, max: number): Promise<Uint8Array | undefined> }

interface SharpPipelineLike {
  metadata(): Promise<{ width?: number; height?: number; orientation?: number; hasAlpha?: boolean }>
  rotate(): SharpPipelineLike
  flatten(opts: { background: { r: number; g: number; b: number } }): SharpPipelineLike
  clone(): SharpPipelineLike
  resize(opts: { width: number; height: number; fit: 'inside'; withoutEnlargement: boolean }): SharpPipelineLike
  jpeg(opts: { quality: number }): { toBuffer(): Promise<Buffer> }
}

type SharpFactory = (input: Uint8Array, options?: { failOn?: 'error'; limitInputPixels?: number | boolean }) => SharpPipelineLike

const MAX_FRAME_AGE_MS = 2_000
const MAX_JPEG_BYTES = 190 * 1024
const PREVIEW_JPEG_QUALITIES = [82, 72, 60, 48, 36] as const

const DISPLAY_SELECTOR = /^(?:(?:primary|all|entire|full)\s*)?(?:screen|monitor|desktop|display|主屏幕?|屏幕|显示器|桌面|全屏|全部屏幕)(?:$|[\s:#._-]|\d)/iu

const SHARP_WORKSPACE_ANCHORS = [
  '../../../attachment/attachment-local/package.json',
  '../../attachment/attachment-local/package.json',
  '../../../spill/spill-policy/package.json',
  '../../spill/spill-policy/package.json',
] as const

let cachedSharpResult: { readonly factory: SharpFactory | null; readonly reason?: string } | undefined

function extractSharpFactory(mod: unknown): SharpFactory | null {
  if (typeof mod === 'function') return mod as SharpFactory
  if (typeof mod === 'object' && mod !== null && 'default' in mod) {
    const candidate = (mod as { default?: unknown }).default
    if (typeof candidate === 'function') return candidate as SharpFactory
  }
  return null
}

function loadOptionalSharp(): { readonly factory: SharpFactory | null; readonly reason?: string } {
  if (cachedSharpResult !== undefined) return cachedSharpResult
  const anchors: (string | URL)[] = [import.meta.url]
  for (const rel of SHARP_WORKSPACE_ANCHORS) {
    anchors.push(new URL(rel, import.meta.url))
  }
  let lastError: unknown
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor)
      const factory = extractSharpFactory(req('sharp'))
      if (factory !== null) {
        cachedSharpResult = { factory }
        return cachedSharpResult
      }
    } catch (error: unknown) {
      lastError = error
    }
  }
  let reason = 'sharp module not found'
  if (lastError instanceof Error && lastError.message.length > 0) {
    reason = lastError.message
  } else if (typeof lastError === 'string' && lastError.length > 0) {
    reason = lastError
  }
  cachedSharpResult = { factory: null, reason }
  return cachedSharpResult
}

function isJpegHeader(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8
}

function warnRealtimeFrame(ctx: Context | undefined, format: string, ...args: unknown[]): void {
  if (ctx !== undefined && typeof ctx.logger.warn === 'function') {
    ctx.logger.warn(format, ...args)
  }
}

/**
 * Local Sharp-backed JPEG preview encoder used when the host `attachments` service
 * (such as `LocalAttachmentStore`) does not expose `encodePreviewJpeg`.
 * @param bytes - Encoded source raster bytes (PNG/JPEG/WebP).
 * @param maxBytes - Maximum JPEG byte budget.
 * @param ctx - Optional host context for warning diagnostics on invalid/missing image bytes.
 * @returns Bounded JPEG bytes, or `undefined` when encoding fails or cannot fit `maxBytes`.
 */
export async function encodePreviewJpegLocal(
  bytes: Uint8Array,
  maxBytes: number,
  ctx?: Context,
): Promise<Uint8Array | undefined> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0 || !(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    warnRealtimeFrame(ctx, '[avenlo-voice] realtime screen frame dropped: empty or invalid image payload')
    return undefined
  }
  const loaded = loadOptionalSharp()
  if (loaded.factory === null) {
    warnRealtimeFrame(ctx, '[avenlo-voice] realtime screen frame skipped: local sharp JPEG encoder unavailable (%s)', loaded.reason ?? 'unknown')
    return undefined
  }
  try {
    const raster = loaded.factory(bytes, { failOn: 'error', limitInputPixels: false })
    const meta = await raster.metadata()
    const rawW = meta.width ?? 0
    const rawH = meta.height ?? 0
    if (rawW <= 0 || rawH <= 0) {
      warnRealtimeFrame(ctx, '[avenlo-voice] realtime screen frame dropped: decoded image has invalid dimensions (%dx%d)', rawW, rawH)
      return undefined
    }
    const swapped = meta.orientation !== undefined && meta.orientation >= 5 && meta.orientation <= 8
    const srcWidth = swapped ? rawH : rawW
    const srcHeight = swapped ? rawW : rawH
    const oriented = raster.rotate()
    const base = meta.hasAlpha ? oriented.flatten({ background: { r: 255, g: 255, b: 255 } }) : oriented
    const srcMaxSide = Math.max(srcWidth, srcHeight)
    const preferDirectFit = (srcMaxSide > 1920 && maxBytes <= 190 * 1024)
      || maxBytes < 128 * 1024
      || (srcMaxSide > 1280 && maxBytes <= 190 * 1024 && bytes.byteLength > maxBytes * 3)
    const dims = preferDirectFit ? [896, 854] : [1280, 854]
    let triedUnscaled = false
    for (const dim of dims) {
      const fits = srcWidth <= dim && srcHeight <= dim
      if (fits && triedUnscaled) continue
      if (fits) triedUnscaled = true
      const scaled = fits
        ? base.clone()
        : base.clone().resize({ width: dim, height: dim, fit: 'inside', withoutEnlargement: true })
      for (const quality of PREVIEW_JPEG_QUALITIES) {
        const buf = await scaled.clone().jpeg({ quality }).toBuffer()
        if (buf.byteLength > 0 && buf.byteLength <= maxBytes && isJpegHeader(buf)) {
          return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
        }
      }
    }
    warnRealtimeFrame(ctx, '[avenlo-voice] realtime screen frame dropped: JPEG preview exceeded %d byte budget', maxBytes)
    return undefined
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    warnRealtimeFrame(ctx, '[avenlo-voice] realtime screen frame dropped: local JPEG encode failed (%s)', message)
    return undefined
  }
}

/** A declined or malformed display selector must not expand a window-sharing grant. */
function isWindowLabel(target: string): boolean {
  if (typeof target !== 'string') return false
  const label = target.normalize('NFKC').trim()
  return label.length > 0 && !DISPLAY_SELECTOR.test(label)
}

function isAllowedFrameTarget(target: string, allowScreenTarget: boolean): boolean {
  if (typeof target !== 'string') return false
  return allowScreenTarget ? target.normalize('NFKC').trim().length > 0 : isWindowLabel(target)
}

export interface RealtimeFrame {
  readonly data: Uint8Array
  /** Recheck permission, target and frame freshness immediately before the socket write. */
  current(): boolean
}

/** Scope frame selection to this live call and discard frames captured before opt-in. */
export function createRealtimeFrameReader(
  ctx: Context,
  sessionId: string,
  signal: AbortSignal,
  options?: FrameReadOptions,
) {
  const allowScreenTarget = options?.allowScreenTarget === true
  const frameReadOptions = allowScreenTarget ? { allowScreenTarget: true } : undefined
  const stopped = (): boolean => signal.aborted
  let last = Date.now()
  return async (): Promise<RealtimeFrame | undefined> => {
    if (stopped()) return
    const pulse = ctx.get('avenloDesktopPulse') as Pulse | undefined
    const encoder = ctx.get('attachments') as Encoder | undefined
    const frame = frameReadOptions === undefined
      ? pulse?.peekLiveFrame?.(sessionId, last)
      : pulse?.peekLiveFrame?.(sessionId, last, frameReadOptions)
    if (!frame || !isAllowedFrameTarget(frame.target, allowScreenTarget) || frame.capturedAt <= last) return
    const { capturedAt, target } = frame
    const fresh = (): boolean => {
      const age = Date.now() - capturedAt
      return age >= 0 && age < MAX_FRAME_AGE_MS
    }
    if (!fresh()) return
    last = capturedAt
    const data = typeof encoder?.encodePreviewJpeg === 'function'
      ? await encoder.encodePreviewJpeg(frame.pngBytes, MAX_JPEG_BYTES)
      : await encodePreviewJpegLocal(frame.pngBytes, MAX_JPEG_BYTES, ctx)
    if (!data?.length || data.length > MAX_JPEG_BYTES || stopped()) return
    return { data, current() {
      if (signal.aborted || !fresh() || !isAllowedFrameTarget(target, allowScreenTarget)) return false
      const currentPulse = ctx.get('avenloDesktopPulse') as Pulse | undefined
      if (currentPulse?.isLiveFrameCurrent) {
        return frameReadOptions === undefined
          ? currentPulse.isLiveFrameCurrent(sessionId, capturedAt, target)
          : currentPulse.isLiveFrameCurrent(sessionId, capturedAt, target, frameReadOptions)
      }
      const latest = frameReadOptions === undefined
        ? currentPulse?.peekLiveFrame?.(sessionId)
        : currentPulse?.peekLiveFrame?.(sessionId, undefined, frameReadOptions)
      return latest?.capturedAt === capturedAt && latest.target === target
    } }
  }
}
