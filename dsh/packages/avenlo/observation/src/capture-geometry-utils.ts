/**
 * Pure geometry equality and OCR coordinate rescaling helpers ensuring raw-PNG OCR boxes
 * remain synchronized with displayed/downscaled attachment geometry across all capture paths.
 * @module @deepseek-ai/dsh-avenlo-observation/src/capture-geometry-utils
 */
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { CaptureGeometry, OcrProvider, OcrTextLine } from './types.ts'

/** Pixel dimensions parsed from an encoded PNG, JPEG, or WebP raster header. */
export interface EncodedImageDimensions {
  readonly width: number
  readonly height: number
}

/**
 * Parse intrinsic pixel dimensions from encoded PNG (IHDR), JPEG (SOF), or WebP (VP8/VP8L/VP8X) headers
 * without decoding full pixel buffers.
 * @param bytes - Encoded image buffer.
 * @returns Positive `{ width, height }` dimensions when the header is recognized, or `undefined`.
 */
export function readEncodedImageDimensions(bytes: Uint8Array): EncodedImageDimensions | undefined {
  if (
    bytes.byteLength >= 24
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const width = view.getUint32(16, false)
    const height = view.getUint32(20, false)
    return width >= 1 && height >= 1 ? { width, height } : undefined
  }

  if (bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let offset = 2
    while (offset + 1 < bytes.byteLength) {
      if (bytes[offset] !== 0xff) {
        offset += 1
        continue
      }
      while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1
      if (offset >= bytes.byteLength) break
      const marker = view.getUint8(offset)
      offset += 1
      if (marker === 0xd9 || marker === 0xda) break
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
      if (offset + 2 > bytes.byteLength) break
      const segLen = view.getUint16(offset, false)
      if (segLen < 2 || offset + segLen > bytes.byteLength) break
      const isSof = (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf)
      if (isSof && segLen >= 7) {
        const height = view.getUint16(offset + 3, false)
        const width = view.getUint16(offset + 5, false)
        return width >= 1 && height >= 1 ? { width, height } : undefined
      }
      offset += segLen
    }
    return undefined
  }

  if (
    bytes.byteLength >= 30
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const chunk = String.fromCharCode(
      view.getUint8(12),
      view.getUint8(13),
      view.getUint8(14),
      view.getUint8(15),
    )
    if (chunk === 'VP8X') {
      const width = 1 + (view.getUint8(24) | (view.getUint8(25) << 8) | (view.getUint8(26) << 16))
      const height = 1 + (view.getUint8(27) | (view.getUint8(28) << 8) | (view.getUint8(29) << 16))
      return width >= 1 && height >= 1 ? { width, height } : undefined
    }
    if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = view.getUint16(26, true) & 0x3fff
      const height = view.getUint16(28, true) & 0x3fff
      return width >= 1 && height >= 1 ? { width, height } : undefined
    }
    if (chunk === 'VP8L' && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true)
      const width = (bits & 0x3fff) + 1
      const height = ((bits >>> 14) & 0x3fff) + 1
      return width >= 1 && height >= 1 ? { width, height } : undefined
    }
  }

  return undefined
}

/**
 * Determine whether the persisted attachment (or re-encoded preview bytes) genuinely downscaled
 * the captured screenshot relative to `baseGeometry`, ignoring arbitrary static stub dimensions.
 * @param baseGeometry - Backend-reported capture geometry for the raw captured frame.
 * @param options - Persisted attachment ref, optional re-encoded preview bytes, and cached resized dimensions.
 * @returns Effective resized `{ width, height }`, or `undefined` when `baseGeometry` already matches the displayed image.
 */
export function resolveResizedAttachmentSize(
  baseGeometry: CaptureGeometry | undefined,
  options: {
    readonly screenshotRef?: ImageAttachmentRef | undefined
    readonly encodedBytes?: Uint8Array | undefined
    readonly reusedAttachmentSize?: Pick<ImageAttachmentRef, 'width' | 'height'> | undefined
  },
): Pick<ImageAttachmentRef, 'width' | 'height'> | undefined {
  const { screenshotRef, encodedBytes, reusedAttachmentSize } = options
  if (
    screenshotRef?.originalDimensions !== undefined
    && Number.isInteger(screenshotRef.width) && screenshotRef.width >= 1
    && Number.isInteger(screenshotRef.height) && screenshotRef.height >= 1
  ) {
    return { width: screenshotRef.width, height: screenshotRef.height }
  }
  if (encodedBytes !== undefined) {
    const encodedDims = readEncodedImageDimensions(encodedBytes)
    if (
      encodedDims !== undefined
      && (
        baseGeometry === undefined
        || encodedDims.width !== baseGeometry.outputWidth
        || encodedDims.height !== baseGeometry.outputHeight
      )
    ) {
      return encodedDims
    }
  }
  return reusedAttachmentSize
}

/**
 * Compute the canonical {@link CaptureGeometry} shared by target geometry caching,
 * cached screenshot metadata, and model-visible tool payloads.
 * @param baseGeometry - Backend-reported capture geometry for the raw captured frame.
 * @param options - Persisted attachment ref, optional re-encoded preview bytes, and cached resized dimensions.
 * @returns Canonical capture geometry adjusted for verified attachment/preview downscaling, or `undefined`.
 */
export function resolveDisplayedCaptureGeometry(
  baseGeometry: CaptureGeometry | undefined,
  options: {
    readonly screenshotRef?: ImageAttachmentRef | undefined
    readonly encodedBytes?: Uint8Array | undefined
    readonly reusedAttachmentSize?: Pick<ImageAttachmentRef, 'width' | 'height'> | undefined
  },
): CaptureGeometry | undefined {
  if (baseGeometry === undefined) return undefined
  const resized = resolveResizedAttachmentSize(baseGeometry, options)
  return resized === undefined
    ? baseGeometry
    : { ...baseGeometry, outputWidth: resized.width, outputHeight: resized.height }
}

/** Cached local OCR snapshot shape stored alongside a screenshot entry. */
export interface CachedLocalOcrSnapshot {
  readonly provider: OcrProvider
  readonly lines: readonly OcrTextLine[]
  readonly fullText: string
  /** Pixel width of the coordinate space `lines` are currently expressed in. */
  readonly coordinateWidth?: number
  /** Pixel height of the coordinate space `lines` are currently expressed in. */
  readonly coordinateHeight?: number
}

/**
 * Resolve the effective source {@link CaptureGeometry} corresponding to `localOcr.lines`,
 * honoring stamped `(coordinateWidth, coordinateHeight)` so reused/already-rescaled OCR
 * snapshots are never double-rescaled or paired with a mismatched geometry.
 */
export function resolveOcrSourceGeometry(
  localOcr: CachedLocalOcrSnapshot | undefined,
  fallbackGeometry: CaptureGeometry | undefined,
): CaptureGeometry | undefined {
  if (fallbackGeometry === undefined) return undefined
  const cw = localOcr?.coordinateWidth
  const ch = localOcr?.coordinateHeight
  if (
    cw !== undefined
    && ch !== undefined
    && cw > 0
    && ch > 0
    && (cw !== fallbackGeometry.outputWidth || ch !== fallbackGeometry.outputHeight)
  ) {
    return { ...fallbackGeometry, outputWidth: cw, outputHeight: ch }
  }
  return fallbackGeometry
}

/** Compare physical capture bounds and window identity, ignoring output downscaling and `capturedAt`. */
export function samePhysicalCaptureBounds(
  a: CaptureGeometry | undefined,
  b: CaptureGeometry | undefined,
): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return a.captureLeft === b.captureLeft
    && a.captureTop === b.captureTop
    && a.cropWidth === b.cropWidth
    && a.cropHeight === b.cropHeight
    && a.pid === b.pid
    && a.hwnd === b.hwnd
}

/**
 * Compare two {@link CaptureGeometry} records structurally (ignoring transient `capturedAt`),
 * so unchanged LiveVision ticks preserve geometry reference identity and avoid spurious invalidation.
 */
export function sameCaptureGeometry(
  a: CaptureGeometry | undefined,
  b: CaptureGeometry | undefined,
): boolean {
  return samePhysicalCaptureBounds(a, b)
    && a?.outputWidth === b?.outputWidth
    && a?.outputHeight === b?.outputHeight
}

/**
 * Rescale OCR bounding boxes produced on `baseGeometry` (raw captured PNG pixel space)
 * into `displayedGeometry` (downscaled JPEG/attachment pixel space) so security guards,
 * Skydive anchors, and direct-reflex coordinate mappers share one canonical coordinate space.
 */
export function rescaleOcrLinesToGeometry(
  lines: readonly OcrTextLine[] | undefined,
  baseGeometry: CaptureGeometry | undefined,
  displayedGeometry: CaptureGeometry | undefined,
): readonly OcrTextLine[] | undefined {
  if (lines === undefined || lines.length === 0) return lines
  if (baseGeometry === undefined || displayedGeometry === undefined) return lines
  const baseW = baseGeometry.outputWidth
  const baseH = baseGeometry.outputHeight
  const dispW = displayedGeometry.outputWidth
  const dispH = displayedGeometry.outputHeight
  if (baseW <= 0 || baseH <= 0 || dispW <= 0 || dispH <= 0) return lines
  if (baseW === dispW && baseH === dispH) return lines

  const scaleX = dispW / baseW
  const scaleY = dispH / baseH
  return lines.map((line) => {
    const rawX = Math.max(0, Math.min(baseW, line.bounds.x))
    const rawY = Math.max(0, Math.min(baseH, line.bounds.y))
    const rawRight = Math.max(rawX, Math.min(baseW, line.bounds.x + Math.max(0, line.bounds.w)))
    const rawBottom = Math.max(rawY, Math.min(baseH, line.bounds.y + Math.max(0, line.bounds.h)))
    const x = Math.round(rawX * scaleX)
    const y = Math.round(rawY * scaleY)
    const right = Math.min(dispW, Math.round(rawRight * scaleX))
    const bottom = Math.min(dispH, Math.round(rawBottom * scaleY))
    const w = line.bounds.w > 0 ? Math.max(1, right - x) : 0
    const h = line.bounds.h > 0 ? Math.max(1, bottom - y) : 0
    return {
      ...line,
      bounds: { x, y, w, h },
      center: { x: x + Math.floor(w / 2), y: y + Math.floor(h / 2) },
    }
  })
}

/**
 * Rescale a {@link CachedLocalOcrSnapshot} into `displayedGeometry` when output pixel dimensions changed.
 * Idempotent: stamps `(coordinateWidth, coordinateHeight)` on the returned snapshot so subsequent
 * reuses against raw `baseGeometry` do not double-scale coordinates.
 */
export function rescaleLocalOcrResult<T extends CachedLocalOcrSnapshot>(
  localOcr: T | undefined,
  baseGeometry: CaptureGeometry | undefined,
  displayedGeometry: CaptureGeometry | undefined,
): T | undefined {
  if (localOcr === undefined) return undefined
  const sourceGeometry = resolveOcrSourceGeometry(localOcr, baseGeometry)
  const rescaled = rescaleOcrLinesToGeometry(localOcr.lines, sourceGeometry, displayedGeometry)
  const targetW = displayedGeometry?.outputWidth ?? sourceGeometry?.outputWidth
  const targetH = displayedGeometry?.outputHeight ?? sourceGeometry?.outputHeight
  const alreadyStamped = localOcr.coordinateWidth === targetW && localOcr.coordinateHeight === targetH
  if (rescaled === localOcr.lines && alreadyStamped) return localOcr
  return {
    ...localOcr,
    lines: rescaled ?? localOcr.lines,
    ...(targetW !== undefined && targetW > 0 ? { coordinateWidth: targetW } : {}),
    ...(targetH !== undefined && targetH > 0 ? { coordinateHeight: targetH } : {}),
  }
}

/**
 * Return cached OCR lines only when both `shotGeometry` and any stamped `(coordinateWidth, coordinateHeight)`
 * match `targetGeometry`, preventing cross-resolution OCR coordinate mis-clicks.
 */
export function alignedOcrLinesForGeometry(
  localOcr: CachedLocalOcrSnapshot | undefined,
  shotGeometry: CaptureGeometry | undefined,
  targetGeometry: CaptureGeometry | undefined,
): readonly OcrTextLine[] | undefined {
  if (localOcr === undefined || localOcr.lines.length === 0) return undefined
  if (targetGeometry === undefined) return localOcr.lines
  if (shotGeometry !== undefined && !sameCaptureGeometry(shotGeometry, targetGeometry)) return undefined
  if (
    localOcr.coordinateWidth !== undefined
    && localOcr.coordinateHeight !== undefined
    && (localOcr.coordinateWidth !== targetGeometry.outputWidth || localOcr.coordinateHeight !== targetGeometry.outputHeight)
  ) {
    return undefined
  }
  return localOcr.lines
}

/** Map a normalized `[0..1000]` Skydive grid coordinate to a bounded pixel offset in `[0, size - 1]`. */
export function norm1000ToPixel(value: number, size: number): number {
  if (!Number.isFinite(size) || size <= 0) return 0
  const clamped = Math.min(Math.max(value, 0), 999)
  return Math.floor((clamped * size) / 1000)
}

/** Map a pixel offset back into the canonical `[0..999]` normalized grid using cell-center rounding. */
export function pixelToNorm1000(pixel: number, size: number): number {
  if (!Number.isFinite(size) || size <= 0) return 0
  const clamped = Math.min(Math.max(pixel, 0), size - 1)
  return Math.min(999, Math.max(0, Math.floor(((clamped + 0.5) * 1000) / size)))
}
