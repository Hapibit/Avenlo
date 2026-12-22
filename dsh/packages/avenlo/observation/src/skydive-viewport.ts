/**
 * Immutable WebRTC stream viewport ownership (`WebRtcStreamViewport`), `[0..1000]` physical
 * projection helpers, cross-display mismatch gating, and millisecond point-level security probe contracts.
 * @module @deepseek-ai/dsh-avenlo-observation/src/skydive-viewport
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { norm1000ToPixel } from './capture-geometry-utils.ts'
import type { ObservationCaptureStore } from './capture-store.ts'
import type {
  CaptureGeometry,
  FastMousePoint,
  PointSecurityProbeRequest,
  PointSecurityProbeResult,
  WebRtcEncodedContentRect,
  WebRtcStreamViewport,
} from './types.ts'

export type {
  PointSecurityProbeRequest,
  PointSecurityProbeResult,
  WebRtcEncodedContentRect,
  WebRtcStreamViewport,
}

/** Physical bounding rectangle used to project WebRTC `[0..1000]` normalized coordinates. */
export interface PhysicalProjectionBounds {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

/** Convert an immutable {@link WebRtcStreamViewport} into physical projection bounds. */
export function viewportToProjectionBounds(viewport: WebRtcStreamViewport): PhysicalProjectionBounds {
  return {
    left: Math.trunc(viewport.physicalBounds.x),
    top: Math.trunc(viewport.physicalBounds.y),
    width: Math.max(1, Math.trunc(viewport.physicalBounds.width)),
    height: Math.max(1, Math.trunc(viewport.physicalBounds.height)),
  }
}

/** Build a synthetic {@link CaptureGeometry} aligned strictly to `viewport.physicalBounds`. */
export function viewportToCaptureGeometry(viewport: WebRtcStreamViewport): CaptureGeometry {
  const bounds = viewportToProjectionBounds(viewport)
  return {
    captureLeft: bounds.left,
    captureTop: bounds.top,
    cropWidth: bounds.width,
    cropHeight: bounds.height,
    outputWidth: bounds.width,
    outputHeight: bounds.height,
    capturedAt: new Date().toISOString(),
  }
}

function rectsIntersect(a: PhysicalProjectionBounds, b: PhysicalProjectionBounds): boolean {
  return a.left < b.left + b.width
    && a.left + a.width > b.left
    && a.top < b.top + b.height
    && a.top + a.height > b.top
}

function classifyDisplayIdNamespace(id: string): 'numeric' | 'indexed' | 'win32_device' | 'other' {
  if (/^\d+$/u.test(id)) return 'numeric'
  if (/^(?:screen|monitor):\d+$/iu.test(id)) return 'indexed'
  if (/^\\\\\.\\display\d+$/iu.test(id)) return 'win32_device'
  return 'other'
}

function pointInsideRect(x: number, y: number, rect: PhysicalProjectionBounds): boolean {
  return x >= rect.left && x < rect.left + rect.width && y >= rect.top && y < rect.top + rect.height
}

/**
 * Detect whether the active target window resides on a different physical display than the
 * immutable {@link WebRtcStreamViewport} currently streamed to the multimodal model.
 */
export function isCrossDisplayViewportMismatch(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  viewport: WebRtcStreamViewport,
  targetGeometry: CaptureGeometry | undefined,
): boolean {
  const vpRect = viewportToProjectionBounds(viewport)
  const fgWin = captureStore.getLastWindows(sessionId).find(w => w.isForeground === true)
  // Foreground window physical center is immune to 8px DWM shadow overhang and displayId namespace drift.
  if (fgWin?.bounds !== undefined && fgWin.bounds.width > 0 && fgWin.bounds.height > 0) {
    const cx = fgWin.bounds.x + fgWin.bounds.width / 2
    const cy = fgWin.bounds.y + fgWin.bounds.height / 2
    if (!pointInsideRect(cx, cy, vpRect)) return true
  }
  const vpDisplayId = viewport.displayId.trim()
  const fgDisplayId = fgWin?.displayId?.trim()
  if (
    vpDisplayId.length > 0
    && fgDisplayId !== undefined
    && fgDisplayId.length > 0
    && vpDisplayId.toLowerCase() !== fgDisplayId.toLowerCase()
  ) {
    const vpNs = classifyDisplayIdNamespace(vpDisplayId)
    const fgNs = classifyDisplayIdNamespace(fgDisplayId)
    // Only compare display IDs belonging to the same namespace (never fail Electron numeric ID vs 'primary'/'screen:1').
    if (vpNs !== 'other' && vpNs === fgNs) return true
  }
  if (targetGeometry !== undefined && targetGeometry.cropWidth > 0 && targetGeometry.cropHeight > 0) {
    const targetRect: PhysicalProjectionBounds = {
      left: targetGeometry.captureLeft,
      top: targetGeometry.captureTop,
      width: targetGeometry.cropWidth,
      height: targetGeometry.cropHeight,
    }
    if (!rectsIntersect(vpRect, targetRect)) return true
  }
  return false
}

/** Resolve projection bounds prioritizing an immutable bound {@link WebRtcStreamViewport}. */
export function resolveViewportProjectionBounds(
  geometry: CaptureGeometry | undefined,
  getScreenBounds: ((target: string) => PhysicalProjectionBounds | undefined) | undefined,
  target: string,
  viewport?: WebRtcStreamViewport,
): PhysicalProjectionBounds {
  if (viewport !== undefined && viewport.physicalBounds.width > 0 && viewport.physicalBounds.height > 0) {
    return viewportToProjectionBounds(viewport)
  }
  if (geometry !== undefined && geometry.cropWidth > 0 && geometry.cropHeight > 0) {
    return {
      left: geometry.captureLeft,
      top: geometry.captureTop,
      width: geometry.cropWidth,
      height: geometry.cropHeight,
    }
  }
  const custom = getScreenBounds?.(target)
  if (
    custom !== undefined
    && Number.isFinite(custom.left)
    && Number.isFinite(custom.top)
    && Number.isFinite(custom.width) && custom.width > 0
    && Number.isFinite(custom.height) && custom.height > 0
  ) {
    return {
      left: Math.trunc(custom.left),
      top: Math.trunc(custom.top),
      width: Math.trunc(custom.width),
      height: Math.trunc(custom.height),
    }
  }
  return { left: 0, top: 0, width: 1920, height: 1080 }
}

const ASPECT_PADDING_EPSILON = 0.01

/**
 * Compute the normalized `[0..1]` active desktop content rectangle inside an encoded WebRTC frame.
 * Eliminates pillarbox/letterbox edge coordinate drift when a 16:10 display (e.g. `2560x1600`)
 * is encoded inside a 16:9 frame (`1280x720`).
 */
export function computeEncodedContentRect(
  physicalWidth: number,
  physicalHeight: number,
  encodedWidth: number,
  encodedHeight: number,
): WebRtcEncodedContentRect {
  if (
    !Number.isFinite(physicalWidth) || physicalWidth <= 0
    || !Number.isFinite(physicalHeight) || physicalHeight <= 0
    || !Number.isFinite(encodedWidth) || encodedWidth <= 0
    || !Number.isFinite(encodedHeight) || encodedHeight <= 0
  ) {
    return { left: 0, top: 0, width: 1, height: 1 }
  }
  const physAspect = physicalWidth / physicalHeight
  const encAspect = encodedWidth / encodedHeight
  if (Math.abs(physAspect - encAspect) / Math.max(physAspect, encAspect) <= ASPECT_PADDING_EPSILON) {
    return { left: 0, top: 0, width: 1, height: 1 }
  }
  if (encAspect > physAspect) {
    // Pillarboxed (black bars left & right, e.g. 16:10 desktop inside 16:9 frame).
    const width = physAspect / encAspect
    return { left: (1 - width) / 2, top: 0, width, height: 1 }
  }
  // Letterboxed (black bars top & bottom, e.g. 21:9 desktop inside 16:9 frame).
  const height = encAspect / physAspect
  return { left: 0, top: (1 - height) / 2, width: 1, height }
}

function resolveEffectiveContentRect(viewport: WebRtcStreamViewport | undefined): WebRtcEncodedContentRect | undefined {
  if (viewport === undefined) return undefined
  const explicit = viewport.encodedContentRect
  if (
    explicit !== undefined
    && Number.isFinite(explicit.left) && explicit.left >= 0 && explicit.left < 1
    && Number.isFinite(explicit.top) && explicit.top >= 0 && explicit.top < 1
    && typeof explicit.width === 'number' && Number.isFinite(explicit.width) && explicit.width > 0 && explicit.width <= 1
    && typeof explicit.height === 'number' && Number.isFinite(explicit.height) && explicit.height > 0 && explicit.height <= 1
    && explicit.left + explicit.width <= 1.0001
    && explicit.top + explicit.height <= 1.0001
  ) {
    return explicit
  }
  if (viewport.encodedFrameSize !== undefined) {
    return computeEncodedContentRect(
      viewport.physicalBounds.width,
      viewport.physicalBounds.height,
      viewport.encodedFrameSize.width,
      viewport.encodedFrameSize.height,
    )
  }
  return undefined
}

/**
 * Un-pad model-reported `[0..1000]` coordinates from an aspect-padded WebRTC video frame
 * back to the full `[0..1000]` active desktop coordinate grid.
 */
export function unpadViewportNormCoord(
  normX: number,
  normY: number,
  viewport: WebRtcStreamViewport | undefined,
): { readonly x: number; readonly y: number } {
  const rect = resolveEffectiveContentRect(viewport)
  if (rect === undefined || (rect.left === 0 && rect.top === 0 && rect.width === 1 && rect.height === 1)) {
    return { x: normX, y: normY }
  }
  const uX = Math.min(1, Math.max(0, (normX / 1000 - rect.left) / rect.width))
  const uY = Math.min(1, Math.max(0, (normY / 1000 - rect.top) / rect.height))
  return { x: uX * 1000, y: uY * 1000 }
}

/** Project a model `[0..1000]` coordinate through {@link unpadViewportNormCoord} onto physical desktop pixels. */
export function projectViewportNormPoint(
  normX: number,
  normY: number,
  geometry: CaptureGeometry | undefined,
  getScreenBounds: ((target: string) => PhysicalProjectionBounds | undefined) | undefined,
  target: string,
  viewport?: WebRtcStreamViewport,
): FastMousePoint {
  const bounds = resolveViewportProjectionBounds(geometry, getScreenBounds, target, viewport)
  const unpadded = unpadViewportNormCoord(normX, normY, viewport)
  return {
    x: bounds.left + norm1000ToPixel(unpadded.x, bounds.width),
    y: bounds.top + norm1000ToPixel(unpadded.y, bounds.height),
  }
}
