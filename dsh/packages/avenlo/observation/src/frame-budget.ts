/** DeepSeek 1024-token vision budget helpers (mirrored from `llm-deepseek/src/image-tokens.ts`). */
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
  for (let longEdge = Math.min(longSrc, SKYDIVE_CAPTURE_MAX_DIMENSION); longEdge >= 1; longEdge -= 1) {
    const shortEdge = Math.max(1, Math.ceil((shortSrc * longEdge) / longSrc))
    const cw = isLand ? longEdge : shortEdge
    const ch = isLand ? shortEdge : longEdge
    if (fitsDeepSeekBudget(cw, ch)) return { width: cw, height: ch }
  }
  return { width: 1, height: 1 }
}

interface BudgetFrameAttachments {
  readonly imageLimits?: { readonly mediaTypes?: readonly string[] }
  readonly encodePreviewJpeg?: (data: Uint8Array, maxBytes: number, maxSide?: number) => Promise<Uint8Array | undefined>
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
  if (!needsEncode || !jpegAllowed || attachments.encodePreviewJpeg === undefined) {
    return overBudget ? undefined : { data: raw, mediaType }
  }
  const tryBudget = async (maxBytes: number): Promise<Uint8Array | undefined> => {
    if (signal?.aborted) return undefined
    try {
      const jpeg = await attachments.encodePreviewJpeg?.(raw, maxBytes, maxSide)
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
