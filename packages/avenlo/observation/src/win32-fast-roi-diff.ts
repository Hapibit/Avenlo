/**
 * Sub-millisecond local 128x128 ROI pixel-diff verifier around interaction point `(x, y)`.
 * Uses native `gdi32.BitBlt` + `GetDIBits` without full-screen downscaling so tiny `12x12`
 * button/checkbox/caret transitions stay crisp and are never diluted in a `64x36` thumbnail.
 * @module @deepseek-ai/dsh-avenlo-observation/src/win32-fast-roi-diff
 */

import {
  ensureWin32PerMonitorDpiAwareness,
  loadWin32KoffiModule,
  type LoadWin32KoffiOptions,
} from './cua-driver-loader.ts'
import { clampInt } from './internal-utils.ts'
import type {
  RoiBounds,
  RoiDiffResult,
  RoiGrayscaleSample,
  VirtualScreenBounds,
} from './types-fast-control.ts'
import { reportObservationUnexpectedFallback } from './ui-tree-utils.ts'

/** Default half-width/half-height in pixels (`64` -> `128x128` ROI square). */
export const DEFAULT_ROI_RADIUS = 64
/** Minimum per-pixel grayscale delta `[1..255]` counted as a changed pixel. */
export const DEFAULT_ROI_PIXEL_DELTA_THRESHOLD = 12
/** Default normalized Mean Absolute Difference `[0..1]` marking a changed ROI. */
export const DEFAULT_ROI_MAD_THRESHOLD = 0.004
/** Default changed-pixel fraction `[0..1]` marking a localized control transition (`12x12` in `128x128` = `0.0088`). */
export const DEFAULT_ROI_CHANGED_RATIO_THRESHOLD = 0.003

const SRCCOPY = 0x00cc0020
const SM_CXSCREEN = 0
const SM_CYSCREEN = 1
const SM_XVIRTUALSCREEN = 76
const SM_YVIRTUALSCREEN = 77
const SM_CXVIRTUALSCREEN = 78
const SM_CYVIRTUALSCREEN = 79

/** Injectable Win32 GDI ROI capture interface enabling offline deterministic verification. */
export interface Win32RoiCaptureFfi {
  readonly getVirtualScreenBounds: () => VirtualScreenBounds
  readonly captureRegionBgra: (bounds: RoiBounds) => Uint8Array | null
}

/** Pixel MAD and changed-pixel fraction metrics returned by {@link computeRoiPixelMad}. */
export interface RoiPixelMadMetrics {
  readonly mad: number
  readonly changedRatio: number
  readonly changedPixels: number
  readonly totalPixels: number
}

/**
 * Clamp a square ROI centered at `(x, y)` with half-extent `radius` strictly inside `virtualBounds`.
 * Handles primary edges and negative multi-monitor coordinates cleanly.
 * @param x - Interaction center X in physical desktop pixels.
 * @param y - Interaction center Y in physical desktop pixels.
 * @param radius - Half-side radius in pixels (e.g. `64` yields `128x128`).
 * @param virtualBounds - Multi-monitor virtual desktop bounding rectangle.
 * @returns Clamped {@link RoiBounds} lying wholly within `virtualBounds`.
 */
export function clampRoiBounds(
  x: number,
  y: number,
  radius: number,
  virtualBounds: VirtualScreenBounds,
): RoiBounds {
  const safeRadius = Number.isFinite(radius) && radius >= 1 ? Math.trunc(radius) : DEFAULT_ROI_RADIUS
  const vWidth = Math.max(1, Math.trunc(virtualBounds.width))
  const vHeight = Math.max(1, Math.trunc(virtualBounds.height))
  const vLeft = Math.trunc(virtualBounds.left)
  const vTop = Math.trunc(virtualBounds.top)
  const targetSide = safeRadius * 2
  const width = Math.min(targetSide, vWidth)
  const height = Math.min(targetSide, vHeight)
  const maxLeft = vLeft + vWidth - width
  const maxTop = vTop + vHeight - height
  const left = clampInt(Math.round(x) - Math.floor(width / 2), vLeft, maxLeft)
  const top = clampInt(Math.round(y) - Math.floor(height / 2), vTop, maxTop)
  return { left, top, width, height }
}

/**
 * Convert a top-down 32-bit BGRA pixel buffer into an 8-bit grayscale luma array (`ITU-R BT.601`).
 * @param bgra - Row-major BGRA pixel buffer (`>= width * height * 4` bytes).
 * @param width - Region width in pixels.
 * @param height - Region height in pixels.
 * @returns Grayscale luma buffer of length `width * height`.
 */
export function bgraToGrayscaleLuma(bgra: Uint8Array, width: number, height: number): Uint8Array {
  const pixelCount = Math.max(0, Math.trunc(width) * Math.trunc(height))
  const availablePixels = Math.min(pixelCount, Math.floor(bgra.byteLength / 4))
  const luma = new Uint8Array(availablePixels)
  for (let i = 0; i < availablePixels; i += 1) {
    const base = i * 4
    const b = bgra[base] ?? 0
    const g = bgra[base + 1] ?? 0
    const r = bgra[base + 2] ?? 0
    luma[i] = (77 * r + 150 * g + 29 * b) >> 8
  }
  return luma
}

/**
 * Compute normalized Mean Absolute Difference `[0..1]` and changed-pixel ratio `[0..1]`
 * between two equal-length 8-bit grayscale ROI buffers.
 * @param beforeGray - Pre-action grayscale ROI pixel buffer.
 * @param afterGray - Post-action grayscale ROI pixel buffer.
 * @param pixelDiffThreshold - Minimum per-pixel delta `[1..255]` counted as a changed pixel (default `12`).
 * @returns MAD score, changed pixel fraction, changed pixel count, and total pixels.
 */
export function computeRoiPixelMad(
  beforeGray: Uint8Array,
  afterGray: Uint8Array,
  pixelDiffThreshold: number = DEFAULT_ROI_PIXEL_DELTA_THRESHOLD,
): RoiPixelMadMetrics {
  const totalPixels = beforeGray.byteLength
  if (totalPixels === 0 || totalPixels !== afterGray.byteLength) {
    return {
      mad: 1,
      changedRatio: 1,
      changedPixels: Math.max(totalPixels, afterGray.byteLength),
      totalPixels: Math.max(totalPixels, afterGray.byteLength),
    }
  }
  if (beforeGray === afterGray) {
    return { mad: 0, changedRatio: 0, changedPixels: 0, totalPixels }
  }
  const deltaFloor = Number.isFinite(pixelDiffThreshold) && pixelDiffThreshold >= 1
    ? Math.trunc(pixelDiffThreshold)
    : DEFAULT_ROI_PIXEL_DELTA_THRESHOLD
  let diffSum = 0
  let changedPixels = 0
  for (let i = 0; i < totalPixels; i += 1) {
    const left = beforeGray[i] ?? 0
    const right = afterGray[i] ?? 0
    const delta = left >= right ? left - right : right - left
    diffSum += delta
    if (delta >= deltaFloor) {
      changedPixels += 1
    }
  }
  return {
    mad: Number((diffSum / (totalPixels * 255)).toFixed(6)),
    changedRatio: Number((changedPixels / totalPixels).toFixed(6)),
    changedPixels,
    totalPixels,
  }
}

/**
 * Compare pre-action and post-action {@link RoiGrayscaleSample} buffers and emit a structured {@link RoiDiffResult}.
 * @param before - Pre-action ROI grayscale sample.
 * @param after - Post-action ROI grayscale sample.
 * @param options - Optional MAD, pixel-delta, and changed-ratio thresholds.
 * @returns Structured {@link RoiDiffResult}.
 */
export function compareRoiGrayscale(
  before: RoiGrayscaleSample,
  after: RoiGrayscaleSample,
  options: {
    readonly pixelDiffThreshold?: number
    readonly madThreshold?: number
    readonly changedRatioThreshold?: number
  } = {},
): RoiDiffResult {
  const metrics = computeRoiPixelMad(
    before.luma,
    after.luma,
    options.pixelDiffThreshold ?? DEFAULT_ROI_PIXEL_DELTA_THRESHOLD,
  )
  const madThreshold = options.madThreshold ?? DEFAULT_ROI_MAD_THRESHOLD
  const ratioThreshold = options.changedRatioThreshold ?? DEFAULT_ROI_CHANGED_RATIO_THRESHOLD
  return {
    changed: metrics.mad >= madThreshold || metrics.changedRatio >= ratioThreshold,
    mad: metrics.mad,
    changedRatio: metrics.changedRatio,
    roiBounds: after.roiBounds,
    captureMs: after.captureMs,
    fallbackUsed: before.fallbackUsed || after.fallbackUsed,
  }
}

let cachedWin32RoiCaptureFfi: Win32RoiCaptureFfi | null | undefined

function isHandleSet(handle: unknown): boolean {
  return handle !== null && handle !== undefined && handle !== 0
}

/**
 * Read the multi-monitor Win32 virtual screen bounds from `user32.GetSystemMetrics`,
 * falling back to primary screen metrics or `1920x1080` when metrics return zero.
 * @param getSystemMetrics - Bound `user32.GetSystemMetrics` function.
 * @returns Normalized {@link VirtualScreenBounds} (`SM_*VIRTUALSCREEN`).
 */
export function readWin32VirtualScreenBounds(
  getSystemMetrics: (metric: number) => unknown,
): VirtualScreenBounds {
  const readMetric = (metric: number): number => {
    const raw = getSystemMetrics(metric)
    return typeof raw === 'number' && Number.isFinite(raw) ? Math.trunc(raw) : 0
  }
  const width = readMetric(SM_CXVIRTUALSCREEN) || readMetric(SM_CXSCREEN) || 1920
  const height = readMetric(SM_CYVIRTUALSCREEN) || readMetric(SM_CYSCREEN) || 1080
  return {
    left: readMetric(SM_XVIRTUALSCREEN),
    top: readMetric(SM_YVIRTUALSCREEN),
    width: Math.max(1, width),
    height: Math.max(1, height),
  }
}

/**
 * Lazily bind `user32.dll` + `gdi32.dll` (`BitBlt` + `GetDIBits`) via optional `koffi@3.1.1`
 * for native 1:1 local ROI pixel capture. Safely returns `null` on non-Windows platforms or when FFI is unavailable.
 * @param options - Optional directory and `directRequire` test seams passed to `loadWin32KoffiModule`.
 * @returns Bound {@link Win32RoiCaptureFfi}, or `null` when unavailable.
 */
export function loadWin32RoiCaptureFfi(options: LoadWin32KoffiOptions = {}): Win32RoiCaptureFfi | null {
  const useCache = options.directRequire === undefined && options.startDir === undefined
  if (useCache && cachedWin32RoiCaptureFfi !== undefined) {
    return cachedWin32RoiCaptureFfi
  }
  if (process.platform !== 'win32') {
    if (useCache) cachedWin32RoiCaptureFfi = null
    return null
  }
  try {
    const koffi = loadWin32KoffiModule(options)
    if (koffi === null) {
      if (useCache) cachedWin32RoiCaptureFfi = null
      return null
    }
    const user32 = koffi.load('user32.dll')
    ensureWin32PerMonitorDpiAwareness(user32, { bypassCache: !useCache })
    const gdi32 = koffi.load('gdi32.dll')
    const getSystemMetrics = user32.func('GetSystemMetrics', 'int', ['int'])
    const getDC = user32.func('GetDC', 'void*', ['void*'])
    const releaseDC = user32.func('ReleaseDC', 'int', ['void*', 'void*'])
    const createCompatibleDC = gdi32.func('CreateCompatibleDC', 'void*', ['void*'])
    const deleteDC = gdi32.func('DeleteDC', 'int', ['void*'])
    const createCompatibleBitmap = gdi32.func('CreateCompatibleBitmap', 'void*', ['void*', 'int', 'int'])
    const selectObject = gdi32.func('SelectObject', 'void*', ['void*', 'void*'])
    const deleteObject = gdi32.func('DeleteObject', 'int', ['void*'])
    const bitBlt = gdi32.func(
      'BitBlt',
      'int',
      ['void*', 'int', 'int', 'int', 'int', 'void*', 'int', 'int', 'uint32'],
    )
    const getDIBits = gdi32.func(
      'GetDIBits',
      'int',
      ['void*', 'void*', 'uint32', 'uint32', '_Out_ uint8*', '_Inout_ uint8*', 'uint32'],
    )

    const bound: Win32RoiCaptureFfi = {
      getVirtualScreenBounds: () => readWin32VirtualScreenBounds(getSystemMetrics),
      captureRegionBgra: (bounds) => {
        const screenDc = getDC(null)
        if (!isHandleSet(screenDc)) return null
        const memDc = createCompatibleDC(screenDc)
        const bmp = isHandleSet(memDc) ? createCompatibleBitmap(screenDc, bounds.width, bounds.height) : null
        try {
          if (!isHandleSet(memDc) || !isHandleSet(bmp)) return null
          const oldBmp = selectObject(memDc, bmp)
          const bltRaw = bitBlt(
            memDc,
            0,
            0,
            bounds.width,
            bounds.height,
            screenDc,
            bounds.left,
            bounds.top,
            SRCCOPY,
          )
          selectObject(memDc, oldBmp)
          const bltOk = typeof bltRaw === 'number' ? bltRaw !== 0 : Boolean(bltRaw)
          if (!bltOk) return null

          const bmi = Buffer.alloc(40)
          bmi.writeUInt32LE(40, 0)
          bmi.writeInt32LE(bounds.width, 4)
          bmi.writeInt32LE(-bounds.height, 8)
          bmi.writeUInt16LE(1, 12)
          bmi.writeUInt16LE(32, 14)
          bmi.writeUInt32LE(0, 16)

          const bgra = new Uint8Array(bounds.width * bounds.height * 4)
          const linesRaw = getDIBits(memDc, bmp, 0, bounds.height, bgra, bmi, 0)
          const lines = typeof linesRaw === 'number' ? Math.trunc(linesRaw) : 0
          return lines === bounds.height ? bgra : null
        } finally {
          if (isHandleSet(bmp)) deleteObject(bmp)
          if (isHandleSet(memDc)) deleteDC(memDc)
          releaseDC(null, screenDc)
        }
      },
    }
    if (useCache) cachedWin32RoiCaptureFfi = bound
    return bound
  } catch (error: unknown) {
    reportObservationUnexpectedFallback('win32 fast ROI koffi binding', error, 'module')
    if (useCache) cachedWin32RoiCaptureFfi = null
    return null
  }
}

/**
 * Capture a native 1:1 local grayscale ROI crop centered at `(x, y)` with half-extent `radius`
 * (default `64` -> `128x128`). Returns `undefined` when unavailable so callers fall back cleanly.
 * @param x - Physical desktop X coordinate.
 * @param y - Physical desktop Y coordinate.
 * @param options - Optional ROI half-extent (`radius`), injectable `Win32RoiCaptureFfi`, and timer.
 * @returns Captured {@link RoiGrayscaleSample}, or `undefined` when capture is unavailable or fails.
 */
export function captureRoiGrayscale(
  x: number,
  y: number,
  options: {
    readonly radius?: number
    readonly ffi?: Win32RoiCaptureFfi | null
    readonly nowMs?: () => number
  } = {},
): RoiGrayscaleSample | undefined {
  const ffi = options.ffi !== undefined ? options.ffi : loadWin32RoiCaptureFfi()
  if (ffi === null) return undefined
  const nowMs = options.nowMs ?? (() => performance.now())
  const startedAt = nowMs()
  const virtualBounds = ffi.getVirtualScreenBounds()
  const roiBounds = clampRoiBounds(x, y, options.radius ?? DEFAULT_ROI_RADIUS, virtualBounds)
  const bgra = ffi.captureRegionBgra(roiBounds)
  if (bgra === null || bgra.byteLength < roiBounds.width * roiBounds.height * 4) {
    return undefined
  }
  const luma = bgraToGrayscaleLuma(bgra, roiBounds.width, roiBounds.height)
  const captureMs = Math.max(0, Number((nowMs() - startedAt).toFixed(3)))
  return {
    roiBounds,
    luma,
    captureMs,
    fallbackUsed: false,
  }
}
