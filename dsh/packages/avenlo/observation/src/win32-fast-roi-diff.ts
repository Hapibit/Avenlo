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
/** Maximum thin-axis span (px) treated as a blinking text caret / hairline artifact rather than a UI transition. */
export const MAX_CARET_BLINK_EXTENT_PX = 3
/** Maximum changed-pixel count eligible for thin-axis caret-blink suppression. */
export const MAX_CARET_BLINK_PIXELS = 96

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
  readonly getPrimaryScreenBounds?: () => VirtualScreenBounds
  readonly captureRegionBgra: (bounds: RoiBounds) => Uint8Array | null
  readonly dispose?: () => void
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
  const vWidth = Number.isFinite(virtualBounds.width) ? Math.max(1, Math.trunc(virtualBounds.width)) : 1
  const vHeight = Number.isFinite(virtualBounds.height) ? Math.max(1, Math.trunc(virtualBounds.height)) : 1
  const vLeft = Number.isFinite(virtualBounds.left) ? Math.trunc(virtualBounds.left) : 0
  const vTop = Number.isFinite(virtualBounds.top) ? Math.trunc(virtualBounds.top) : 0
  const targetSide = safeRadius * 2
  const width = Math.min(targetSide, vWidth)
  const height = Math.min(targetSide, vHeight)
  const maxLeft = vLeft + vWidth - width
  const maxTop = vTop + vHeight - height
  const centerX = Number.isFinite(x) ? Math.round(x) : vLeft
  const centerY = Number.isFinite(y) ? Math.round(y) : vTop
  const left = clampInt(centerX - Math.floor(width / 2), vLeft, maxLeft)
  const top = clampInt(centerY - Math.floor(height / 2), vTop, maxTop)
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
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return new Uint8Array(0)
  }
  const pixelCount = Math.trunc(width) * Math.trunc(height)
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

function isCaretBlinkArtifact(
  beforeGray: Uint8Array,
  afterGray: Uint8Array,
  width: number,
  height: number,
  deltaFloor: number,
  changedPixels: number,
): boolean {
  if (changedPixels <= 0 || changedPixels > MAX_CARET_BLINK_PIXELS) return false
  if (width <= 0 || height <= 0 || width * height !== beforeGray.byteLength || beforeGray.byteLength !== afterGray.byteLength) {
    return false
  }
  let minX = width
  let maxX = -1
  let minY = height
  let maxY = -1
  for (let i = 0; i < beforeGray.byteLength; i += 1) {
    const left = beforeGray[i] ?? 0
    const right = afterGray[i] ?? 0
    const delta = left >= right ? left - right : right - left
    if (delta < deltaFloor) continue
    const x = i % width
    const y = Math.floor(i / width)
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  if (maxX < minX || maxY < minY) return false
  const bboxW = maxX - minX + 1
  const bboxH = maxY - minY + 1
  return (bboxW <= MAX_CARET_BLINK_EXTENT_PX && bboxH <= 32)
    || (bboxH <= MAX_CARET_BLINK_EXTENT_PX && bboxW <= 16)
}

/**
 * Compare pre-action and post-action {@link RoiGrayscaleSample} buffers and emit a structured {@link RoiDiffResult}.
 * Suppresses tiny `<= 3px` cursor/caret blink artifacts while preserving real localized control transitions.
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
  const deltaThreshold = options.pixelDiffThreshold ?? DEFAULT_ROI_PIXEL_DELTA_THRESHOLD
  const metrics = computeRoiPixelMad(
    before.luma,
    after.luma,
    deltaThreshold,
  )
  const madThreshold = options.madThreshold ?? DEFAULT_ROI_MAD_THRESHOLD
  const ratioThreshold = options.changedRatioThreshold ?? DEFAULT_ROI_CHANGED_RATIO_THRESHOLD
  const rawChanged = metrics.mad >= madThreshold || metrics.changedRatio >= ratioThreshold
  const caretBlink = rawChanged && isCaretBlinkArtifact(
    before.luma,
    after.luma,
    after.roiBounds.width,
    after.roiBounds.height,
    deltaThreshold,
    metrics.changedPixels,
  )
  return {
    changed: rawChanged && !caretBlink,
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
  const readExtent = (metric: number): number => {
    const val = readMetric(metric)
    return val > 0 ? val : 0
  }
  const width = readExtent(SM_CXVIRTUALSCREEN) || readExtent(SM_CXSCREEN) || 1920
  const height = readExtent(SM_CYVIRTUALSCREEN) || readExtent(SM_CYSCREEN) || 1080
  return {
    left: readMetric(SM_XVIRTUALSCREEN),
    top: readMetric(SM_YVIRTUALSCREEN),
    width,
    height,
  }
}

/**
 * Read the primary Win32 display bounds (`SM_CXSCREEN` / `SM_CYSCREEN`) from `user32.GetSystemMetrics`,
 * falling back to virtual screen metrics or `1920x1080` when unavailable.
 */
export function readWin32PrimaryScreenBounds(
  getSystemMetrics: (metric: number) => unknown,
): VirtualScreenBounds {
  const readExtent = (metric: number): number => {
    const raw = getSystemMetrics(metric)
    const val = typeof raw === 'number' && Number.isFinite(raw) ? Math.trunc(raw) : 0
    return val > 0 ? val : 0
  }
  const width = readExtent(SM_CXSCREEN) || readExtent(SM_CXVIRTUALSCREEN) || 1920
  const height = readExtent(SM_CYSCREEN) || readExtent(SM_CYVIRTUALSCREEN) || 1080
  return {
    left: 0,
    top: 0,
    width,
    height,
  }
}

/**
 * Query live Win32 primary or multi-monitor virtual screen bounds without static `1920x1080` drift,
 * falling back to `1920x1080` only on non-Windows platforms or when Koffi FFI is unavailable.
 */
export function resolveWin32FallbackScreenBounds(options: {
  readonly allMonitors?: boolean
  readonly platform?: NodeJS.Platform
} = {}): VirtualScreenBounds {
  if ((options.platform ?? process.platform) === 'win32') {
    const ffi = loadWin32RoiCaptureFfi()
    if (ffi !== null) {
      const bounds = options.allMonitors === true
        ? ffi.getVirtualScreenBounds()
        : (ffi.getPrimaryScreenBounds?.() ?? ffi.getVirtualScreenBounds())
      if (bounds.width > 0 && bounds.height > 0) return bounds
    }
  }
  return { left: 0, top: 0, width: 1920, height: 1080 }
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

    const bmi = Buffer.alloc(40)
    const scratch: { memDc: unknown; bmp: unknown; width: number; height: number } = {
      memDc: null,
      bmp: null,
      width: 0,
      height: 0,
    }
    const disposeScratch = (): void => {
      const bmp = scratch.bmp
      const memDc = scratch.memDc
      scratch.bmp = null
      scratch.memDc = null
      scratch.width = 0
      scratch.height = 0
      if (isHandleSet(bmp)) deleteObject(bmp)
      if (isHandleSet(memDc)) deleteDC(memDc)
    }
    if (useCache) process.once('exit', disposeScratch)

    const bound: Win32RoiCaptureFfi = {
      getVirtualScreenBounds: () => readWin32VirtualScreenBounds(getSystemMetrics),
      getPrimaryScreenBounds: () => readWin32PrimaryScreenBounds(getSystemMetrics),
      captureRegionBgra: (bounds) => {
        const screenDc = getDC(null)
        if (!isHandleSet(screenDc)) return null
        let oldBmp: unknown = null
        let bmpSelected = false
        let failed = false
        const restoreSelected = (): boolean => {
          if (!bmpSelected) return true
          bmpSelected = false
          if (isHandleSet(scratch.memDc) && isHandleSet(oldBmp)) {
            try { selectObject(scratch.memDc, oldBmp) } catch { failed = true; return false }
          }
          return true
        }
        try {
          if (
            !isHandleSet(scratch.memDc)
            || !isHandleSet(scratch.bmp)
            || scratch.width !== bounds.width
            || scratch.height !== bounds.height
          ) {
            disposeScratch()
            scratch.memDc = createCompatibleDC(screenDc)
            scratch.bmp = isHandleSet(scratch.memDc) ? createCompatibleBitmap(screenDc, bounds.width, bounds.height) : null
            if (!isHandleSet(scratch.memDc) || !isHandleSet(scratch.bmp)) {
              failed = true
              return null
            }
            scratch.width = bounds.width
            scratch.height = bounds.height
            bmi.fill(0)
            bmi.writeUInt32LE(40, 0)
            bmi.writeInt32LE(bounds.width, 4)
            bmi.writeInt32LE(-bounds.height, 8)
            bmi.writeUInt16LE(1, 12)
            bmi.writeUInt16LE(32, 14)
            bmi.writeUInt32LE(0, 16)
          }
          oldBmp = selectObject(scratch.memDc, scratch.bmp)
          bmpSelected = true
          const bltRaw = bitBlt(
            scratch.memDc,
            0,
            0,
            bounds.width,
            bounds.height,
            screenDc,
            bounds.left,
            bounds.top,
            SRCCOPY,
          )
          const restored = restoreSelected()
          const bltOk = typeof bltRaw === 'number' ? bltRaw !== 0 : Boolean(bltRaw)
          if (!bltOk || !restored) {
            failed = true
            return null
          }

          const bgra = new Uint8Array(bounds.width * bounds.height * 4)
          const linesRaw = getDIBits(scratch.memDc, scratch.bmp, 0, bounds.height, bgra, bmi, 0)
          const lines = typeof linesRaw === 'number' ? Math.trunc(linesRaw) : 0
          if (lines !== bounds.height) {
            failed = true
            return null
          }
          return bgra
        } catch (error: unknown) {
          failed = true
          throw error
        } finally {
          restoreSelected()
          if (failed) disposeScratch()
          releaseDC(null, screenDc)
        }
      },
      dispose: disposeScratch,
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
