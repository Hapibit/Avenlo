/**
 * Pure UI element/window target matching, R2 semantic guard classification, and coordinate
 * guard hit-testing helpers extracted from `tools-verify.ts`.
 * @module @deepseek-ai/dsh-avenlo-observation/src/tools-verify-matchers
 */

import type { SessionId } from '@deepseek-ai/dsh-session'
import { filterTargetWindows, mapImageCoordsToScreen, matchesStableExePath } from './backend.ts'
import { classifyObservationRisk } from './consent.ts'
import { pickDefined } from './internal-utils.ts'
import { collapseTargetWhitespace, normalizeProcessKey, parseScreenScope, parseWindowTargetSelector } from './screen-target.ts'
import type { CachedUiTreeEntry, ObservationCaptureStore } from './tools-capture.ts'
import type { RawActionInput } from './tools-schemas.ts'
import type { CaptureGeometry, UiElementNode } from './types.ts'

/** Target window metadata resolved from cached UI tree, window list, or persistent guard boxes. */
export interface ResolvedTargetWindowMeta {
  readonly processName?: string
  readonly windowTitle?: string
  readonly windowId?: string
  readonly pid?: number
  readonly exePath?: string
}

/**
 * Return non-empty string value or `undefined`.
 * @param value - Candidate text value.
 * @returns Non-empty string or `undefined`.
 */
export const nonEmptyGuardText = (value: string | undefined): string | undefined => (
  value !== undefined && value.length > 0 ? value : undefined
)

/**
 * Test whether screen point `(x, y)` lies inside `bounds` (inclusive).
 * @param x - Physical screen X coordinate.
 * @param y - Physical screen Y coordinate.
 * @param bounds - Element bounding rectangle.
 * @returns `true` when `(x, y)` falls inside `bounds`.
 */
export function isPointInsideBounds(
  x: number,
  y: number,
  bounds: UiElementNode['bounds'],
): boolean {
  return x >= bounds.x && x <= bounds.x + bounds.w && y >= bounds.y && y <= bounds.y + bounds.h
}

/**
 * Check whether `el` carries an `R2` high-risk semantic label or `automationId` worth preserving across refreshes.
 * @param el - Candidate UI element node.
 * @returns `true` when `el` classifies as tier `R2`.
 */
export function isR2SemanticElement(el: UiElementNode): boolean {
  if (el.bounds.w <= 0 || el.bounds.h <= 0) return false
  const name = el.name.trim()
  const autoId = el.automationId?.trim() ?? ''
  if (name.length === 0 && autoId.length === 0) return false
  return classifyObservationRisk({
    tier: 'control',
    ...(name.length > 0 ? { elementName: name } : {}),
    ...(autoId.length > 0 ? { automationId: autoId } : {}),
  }).rule.tier === 'R2'
}

/**
 * Build a stable deduplication key for persisted `R2` semantic guard entries.
 * @param el - R2 semantic UI element node.
 * @returns Composite deduplication key covering role, name, automationId, and bounds.
 */
export function r2ElementDedupKey(el: UiElementNode): string {
  return `${el.role}\0${el.name}\0${el.automationId ?? ''}\0${String(el.bounds.x)},${String(el.bounds.y)},${String(el.bounds.w)},${String(el.bounds.h)}`
}

/**
 * Determine whether a cached UI tree or guard entry matches a target key/label across process, PID, title, and monitor selectors.
 * @param cached - Cached UI tree or persistent guard entry.
 * @param targetKey - Normalized target key.
 * @param targetLabel - Optional target label.
 * @returns `true` when `cached` belongs to the requested target.
 */
export function doesCachedEntryMatchTarget(
  cached: CachedUiTreeEntry,
  targetKey: string,
  targetLabel?: string,
): boolean {
  if (cached.targetKey === targetKey) return true
  const rawCandidate = targetLabel?.trim() || (
    targetKey.startsWith('window:') ? targetKey.slice('window:'.length) : targetKey
  )
  const collapsed = collapseTargetWhitespace(rawCandidate)
  if (collapsed.length === 0) return false
  if (parseScreenScope(collapsed) !== undefined) return false

  const handle = cached.windowHandle
  const identity = cached.windowIdentity
  if (handle !== undefined) {
    const syntheticWindow = {
      id: handle.pid,
      title: handle.lastTitle,
      processName: handle.processName,
      exePath: handle.exePath,
      windowId: handle.windowId,
      ...(handle.displayId === undefined ? {} : { displayId: handle.displayId }),
      isForeground: handle.isForeground,
    }
    if (filterTargetWindows([syntheticWindow], collapsed).length > 0) {
      return true
    }
  }

  const selector = parseWindowTargetSelector(collapsed)
  const cachedRawProc = handle?.processName
    || identity?.processName
    || cached.targetLabel.replace(/^process:/iu, '')
  const cachedProcKey = cachedRawProc.length > 0 ? normalizeProcessKey(cachedRawProc) : ''
  const cachedPid = handle?.pid ?? identity?.pid
  const cachedTitle = (handle?.lastTitle ?? identity?.title ?? '').toLowerCase()

  switch (selector.kind) {
    case 'pid':
      return cachedPid !== undefined && cachedPid > 0 && cachedPid === selector.pid
    case 'process': {
      const needleKey = normalizeProcessKey(selector.processName)
      if (
        cachedProcKey.length > 0
        && (cachedProcKey === needleKey || cachedProcKey.includes(needleKey) || needleKey.includes(cachedProcKey))
      ) {
        return true
      }
      return handle !== undefined && matchesStableExePath(handle.exePath, selector.processName)
    }
    case 'title':
      return cachedTitle.length > 0 && cachedTitle.includes(selector.title.toLowerCase())
    case 'monitor':
      return cached.targetKey === selector.key
        || handle?.displayId === String(selector.monitorNumber)
        || handle?.displayId === `screen:${String(selector.monitorNumber)}`
    case 'fallback': {
      const needleKey = normalizeProcessKey(selector.query)
      if (cachedProcKey.length > 0 && (cachedProcKey === needleKey || cachedProcKey.includes(needleKey))) {
        return true
      }
      if (handle !== undefined && matchesStableExePath(handle.exePath, selector.query)) {
        return true
      }
      if (cachedTitle.length > 0 && cachedTitle.includes(selector.query.toLowerCase())) {
        return true
      }
      return cached.targetLabel.toLowerCase() === collapsed.toLowerCase()
    }
  }
}

/**
 * Resolve all candidate physical screen coordinates corresponding to a raw action's `(x, y)` for guard hit-testing.
 * @param captureStore - Session capture cache store.
 * @param sessionId - Root session identity.
 * @param raw - Raw action parameters.
 * @param cached - Cached UI tree or guard entry providing fallback screenshot geometry.
 * @param targetKey - Normalized target key.
 * @returns Candidate physical screen coordinates to test against guarded element bounding boxes.
 */
export function resolvePasswordGuardScreenPoints(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  raw: RawActionInput,
  cached: CachedUiTreeEntry,
  targetKey: string,
): readonly { readonly x: number; readonly y: number }[] {
  const rawPairs: Array<{ readonly x: number; readonly y: number }> = []
  if (typeof raw.x === 'number' && Number.isFinite(raw.x) && typeof raw.y === 'number' && Number.isFinite(raw.y)) {
    rawPairs.push({ x: raw.x, y: raw.y })
  }
  const rawToX = typeof raw.toX === 'number' ? raw.toX : raw.to_x
  const rawToY = typeof raw.toY === 'number' ? raw.toY : raw.to_y
  if (typeof rawToX === 'number' && Number.isFinite(rawToX) && typeof rawToY === 'number' && Number.isFinite(rawToY)) {
    rawPairs.push({ x: rawToX, y: rawToY })
  }
  if (rawPairs.length === 0) return []
  const points: Array<{ readonly x: number; readonly y: number }> = []
  const rawSpace = (raw.coordinate_space ?? raw.coordinateSpace)?.trim().toLowerCase()
  const fromZoom = raw.from_zoom === true || raw.fromZoom === true
  const zoomId = (raw.zoom_id ?? raw.zoomId)?.trim()
  const hasZoom = fromZoom || (zoomId !== undefined && zoomId.length > 0)

  const zoomGeometries: CaptureGeometry[] = []
  if (zoomId !== undefined && zoomId.length > 0) {
    const byId = captureStore.getZoomGeometryById(sessionId, zoomId)
    if (byId !== undefined) zoomGeometries.push(byId)
  }
  const zoomForCached = captureStore.getZoomGeometry(sessionId, cached.targetKey)
  if (zoomForCached !== undefined) zoomGeometries.push(zoomForCached)
  if (targetKey !== cached.targetKey) {
    const zoomForTarget = captureStore.getZoomGeometry(sessionId, targetKey)
    if (zoomForTarget !== undefined) zoomGeometries.push(zoomForTarget)
  }

  const screenshotGeometries: CaptureGeometry[] = []
  const geomForCached = captureStore.getGeometry(sessionId, cached.targetKey)
  if (geomForCached !== undefined) screenshotGeometries.push(geomForCached)
  if (targetKey !== cached.targetKey) {
    const geomForTarget = captureStore.getGeometry(sessionId, targetKey)
    if (geomForTarget !== undefined) screenshotGeometries.push(geomForTarget)
  }
  if (cached.lastScreenshotGeometry !== undefined) {
    screenshotGeometries.push(cached.lastScreenshotGeometry)
  }

  for (const pair of rawPairs) {
    if (hasZoom) {
      const candidates = zoomGeometries.length > 0 ? zoomGeometries : screenshotGeometries
      for (const geometry of candidates) {
        points.push(mapImageCoordsToScreen(pair.x, pair.y, geometry))
      }
      if (rawSpace !== 'image' && zoomGeometries.length === 0) {
        points.push({ x: pair.x, y: pair.y }, { x: Math.round(pair.x), y: Math.round(pair.y) })
      }
    } else if (rawSpace === 'image') {
      for (const geometry of screenshotGeometries) {
        points.push(mapImageCoordsToScreen(pair.x, pair.y, geometry))
      }
    } else {
      points.push({ x: pair.x, y: pair.y }, { x: Math.round(pair.x), y: Math.round(pair.y) })
    }
  }

  return points
}

/**
 * Extract normalized target window identity metadata from a cached UI tree or guard entry.
 * @param entry - Cached UI tree or persistent guard entry.
 * @returns Extracted window metadata.
 */
export function extractWindowMetaFromCachedEntry(entry: CachedUiTreeEntry): ResolvedTargetWindowMeta {
  const processName = nonEmptyGuardText(entry.windowHandle?.processName || entry.windowIdentity?.processName)
  const windowTitle = nonEmptyGuardText(entry.windowHandle?.lastTitle || entry.windowIdentity?.title)
  const rawPid = entry.windowHandle?.pid ?? entry.windowIdentity?.pid
  const pid = rawPid !== undefined && rawPid > 0 ? rawPid : undefined
  return pickDefined({
    processName,
    windowTitle,
    windowId: entry.windowHandle?.windowId,
    pid,
    exePath: nonEmptyGuardText(entry.windowHandle?.exePath),
  })
}
