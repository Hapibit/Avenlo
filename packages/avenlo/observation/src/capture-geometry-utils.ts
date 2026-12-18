/**
 * Pure geometry equality and OCR coordinate rescaling helpers ensuring raw-PNG OCR boxes
 * remain synchronized with displayed/downscaled attachment geometry across all capture paths.
 * @module @deepseek-ai/dsh-avenlo-observation/src/capture-geometry-utils
 */
import type { CaptureGeometry, OcrProvider, OcrTextLine } from './types.ts'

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

/**
 * Compare two {@link CaptureGeometry} records structurally (ignoring transient `capturedAt`),
 * so unchanged LiveVision ticks preserve geometry reference identity and avoid spurious invalidation.
 */
export function sameCaptureGeometry(
  a: CaptureGeometry | undefined,
  b: CaptureGeometry | undefined,
): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return a.captureLeft === b.captureLeft
    && a.captureTop === b.captureTop
    && a.cropWidth === b.cropWidth
    && a.cropHeight === b.cropHeight
    && a.outputWidth === b.outputWidth
    && a.outputHeight === b.outputHeight
    && a.pid === b.pid
    && a.hwnd === b.hwnd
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
