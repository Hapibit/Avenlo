/** DeepSeek 1024-token vision budget helpers (mirrored from `llm-deepseek/src/image-tokens.ts`). */
import { createRequire } from 'node:module'
import { readEncodedImageDimensions } from './capture-geometry-utils.ts'
import { detectImageMediaType, reportObservationUnexpectedFallback } from './ui-tree-utils.ts'

const PATCH_SIZE = 14
const DOWNSAMPLE_RATIO = 3
const MAX_IMAGE_TOKENS = 1024
export const SKYDIVE_CAPTURE_MAX_DIMENSION = 2048
const BUDGET_JPEG_BYTES = 400 * 1024
const BUDGET_JPEG_FALLBACK_BYTES = 600 * 1024
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

/** Unwrap Cordis traceable service proxies so cache ownership compares the real instance. */
export function resolveAttachmentOwner(service: object): object {
  let current: object = service
  for (let depth = 0; depth < 8; depth += 1) {
    const next: unknown = Reflect.get(current, CORDIS_ORIGINAL)
    if (typeof next !== 'object' || next === null || next === current) return current
    current = next
  }
  return current
}

const intDiv = (v: number, d: number) => Math.floor(v / d)
const ceilDiv = (v: number, d: number) => Math.floor((v + d - 1) / d)
const gridTokens = (gh: number, gw: number) => gh * (gw + 1) + 2
const gridCells = (padded: number) => ceilDiv(intDiv(padded, PATCH_SIZE), DOWNSAMPLE_RATIO)

export function fitsDeepSeekBudget(width: number, height: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return false
  const gh = gridCells(ceilDiv(height, PATCH_SIZE) * PATCH_SIZE)
  const gw = gridCells(ceilDiv(width, PATCH_SIZE) * PATCH_SIZE)
  return gridTokens(gh, gw) <= MAX_IMAGE_TOKENS
}

export function budgetFrameDims(srcWidth: number, srcHeight: number): { readonly width: number; readonly height: number } {
  const w = Math.max(1, Math.round(srcWidth))
  const h = Math.max(1, Math.round(srcHeight))
  if (fitsDeepSeekBudget(w, h)) return { width: w, height: h }
  const isLand = w >= h
  const longSrc = isLand ? w : h
  const shortSrc = isLand ? h : w
  let lo = 1
  let hi = Math.min(longSrc, SKYDIVE_CAPTURE_MAX_DIMENSION)
  let bestLong = 1
  let bestShort = 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const shortEdge = Math.max(1, Math.ceil((shortSrc * mid) / longSrc))
    const cw = isLand ? mid : shortEdge
    const ch = isLand ? shortEdge : mid
    if (fitsDeepSeekBudget(cw, ch)) {
      bestLong = mid
      bestShort = shortEdge
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return isLand ? { width: bestLong, height: bestShort } : { width: bestShort, height: bestLong }
}

interface BudgetFrameAttachments {
  readonly imageLimits?: { readonly mediaTypes?: readonly string[] }
  readonly encodePreviewJpeg?: ((data: Uint8Array, maxBytes: number, maxSide?: number) => Promise<Uint8Array | undefined>) | undefined
}

interface SharpPipelineLike {
  metadata(): Promise<{ width?: number; height?: number; orientation?: number; hasAlpha?: boolean }>
  rotate(): SharpPipelineLike
  flatten(opts: { background: { r: number; g: number; b: number } }): SharpPipelineLike
  clone(): SharpPipelineLike
  resize(opts: { width: number; height: number; fit: 'inside'; withoutEnlargement: boolean }): SharpPipelineLike
  jpeg(opts: { quality: number }): { toBuffer(): Promise<Buffer> }
}

type SharpFactory = (input: Uint8Array, options?: { failOn?: 'error'; limitInputPixels?: number | boolean }) => SharpPipelineLike

let cachedSharpFactory: SharpFactory | null | undefined

function loadOptionalSharp(): SharpFactory | null {
  if (cachedSharpFactory !== undefined) return cachedSharpFactory
  try {
    const req = createRequire(import.meta.url)
    const mod: unknown = req('sharp')
    const fn = typeof mod === 'function'
      ? (mod as SharpFactory)
      : (typeof mod === 'object' && mod !== null && 'default' in mod && typeof (mod as { default?: unknown }).default === 'function'
        ? (mod as { default: SharpFactory }).default
        : null)
    cachedSharpFactory = fn
  } catch {
    cachedSharpFactory = null
  }
  return cachedSharpFactory
}

const PREVIEW_JPEG_QUALITIES = [82, 72, 60, 48, 36] as const

/** Local Sharp-backed JPEG preview encoder used when the host AttachmentStore does not expose `encodePreviewJpeg`. */
export async function encodePreviewJpegLocal(
  data: Uint8Array,
  maxBytes: number,
  maxSide?: number,
): Promise<Uint8Array | undefined> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0 || data.byteLength === 0) return undefined
  const sharp = loadOptionalSharp()
  if (sharp === null) return undefined
  try {
    const raster = sharp(data, { failOn: 'error', limitInputPixels: false })
    const meta = await raster.metadata()
    const rawW = meta.width ?? 0
    const rawH = meta.height ?? 0
    if (rawW <= 0 || rawH <= 0) return undefined
    const swapped = meta.orientation !== undefined && meta.orientation >= 5 && meta.orientation <= 8
    const srcWidth = swapped ? rawH : rawW
    const srcHeight = swapped ? rawW : rawH
    const oriented = raster.rotate()
    const base = meta.hasAlpha ? oriented.flatten({ background: { r: 255, g: 255, b: 255 } }) : oriented
    const srcMaxSide = Math.max(srcWidth, srcHeight)
    const explicitSide = maxSide !== undefined && Number.isFinite(maxSide) && maxSide > 0 ? Math.trunc(maxSide) : undefined
    const preferDirectFit = (srcMaxSide > 1920 && maxBytes <= 190 * 1024)
      || maxBytes < 128 * 1024
      || (srcMaxSide > 1280 && maxBytes <= 190 * 1024 && data.byteLength > maxBytes * 3)
    const dims = explicitSide !== undefined ? [explicitSide] : (preferDirectFit ? [896, 854] : [1280, 854])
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
        if (buf.byteLength > 0 && buf.byteLength <= maxBytes) {
          return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
        }
      }
    }
    return undefined
  } catch (error: unknown) {
    reportObservationUnexpectedFallback('frame-budget local sharp jpeg encode', error, 'process')
    return undefined
  }
}

export async function encodeBudgetFrame(
  attachments: BudgetFrameAttachments,
  raw: Uint8Array,
  width?: number,
  height?: number,
  signal?: AbortSignal,
): Promise<{ readonly data: Uint8Array; readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' } | undefined> {
  const detected = detectImageMediaType(raw)
  if (detected !== 'image/png' && detected !== 'image/jpeg' && detected !== 'image/webp') return undefined
  const mediaType: 'image/png' | 'image/jpeg' | 'image/webp' = detected
  const hint = width !== undefined && height !== undefined && Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
    ? { width, height }
    : undefined
  const dims = readEncodedImageDimensions(raw) ?? hint
  const overBudget = dims !== undefined && !fitsDeepSeekBudget(dims.width, dims.height)
  const target = dims !== undefined ? budgetFrameDims(dims.width, dims.height) : undefined
  const maxSide = target !== undefined ? Math.max(target.width, target.height) : undefined
  const needsEncode = overBudget || (mediaType === 'image/png' && raw.byteLength > BUDGET_JPEG_BYTES)
  const jpegAllowed = attachments.imageLimits?.mediaTypes === undefined
    || attachments.imageLimits.mediaTypes.includes('image/jpeg')
  const encoder = 'encodePreviewJpeg' in attachments
    ? attachments.encodePreviewJpeg
    : encodePreviewJpegLocal
  if (!needsEncode || !jpegAllowed || encoder === undefined) {
    return overBudget ? undefined : { data: raw, mediaType }
  }
  const tryBudget = async (maxBytes: number): Promise<Uint8Array | undefined> => {
    if (signal?.aborted) return undefined
    try {
      const jpeg = await encoder(raw, maxBytes, maxSide)
      if (!jpeg || jpeg.byteLength === 0 || jpeg.byteLength > maxBytes || detectImageMediaType(jpeg) !== 'image/jpeg') return undefined
      const outDims = readEncodedImageDimensions(jpeg)
      return outDims !== undefined && !fitsDeepSeekBudget(outDims.width, outDims.height) ? undefined : jpeg
    } catch (error: unknown) { reportObservationUnexpectedFallback('frame-budget jpeg encode', error, 'process'); return undefined }
  }
  const first = await tryBudget(BUDGET_JPEG_BYTES)
  if (first !== undefined) return { data: first, mediaType: 'image/jpeg' }
  if (!overBudget) return { data: raw, mediaType }
  if (signal?.aborted) return undefined
  const second = await tryBudget(BUDGET_JPEG_FALLBACK_BYTES)
  return second !== undefined ? { data: second, mediaType: 'image/jpeg' } : undefined
}
