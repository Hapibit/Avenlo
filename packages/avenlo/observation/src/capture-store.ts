/**
 * Session-scoped screenshot/geometry/UI-tree caches, compact UI tree diff projection,
 * window handle identity derivation, and encoded raster dimension inspection
 * for `@deepseek-ai/dsh-avenlo-observation`.
 */
import { Buffer } from 'node:buffer'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { matchesStableExePath } from './backend.ts'
import {
  readEncodedImageDimensions,
  resolveDisplayedCaptureGeometry,
  resolveResizedAttachmentSize,
  sameCaptureGeometry,
  type CachedLocalOcrSnapshot,
  type EncodedImageDimensions,
} from './capture-geometry-utils.ts'
export {
  readEncodedImageDimensions,
  resolveDisplayedCaptureGeometry,
  resolveResizedAttachmentSize,
  type EncodedImageDimensions,
}
import { pickDefined, setBoundedMapEntry } from './internal-utils.ts'
import { collapseTargetWhitespace, normalizeProcessKey } from './screen-target.ts'
import type { CompactUiTreePayload } from './tools-schemas.ts'
import type {
  CaptureGeometry,
  ObservedWindow,
  StableWindowHandle,
  UiElementNode,
  UiTreeSnapshot,
  WebRtcStreamViewport,
} from './types.ts'

const MAX_SCREENSHOT_CACHE_ENTRIES = 8
const MAX_SCREENSHOT_CACHE_BYTES = 16 * 1024 * 1024
/** Expiration TTL in milliseconds for cached per-session screenshot deduplication frames. */
export const SCREENSHOT_CACHE_TTL_MS = 60_000
const MAX_GEOMETRY_PER_SESSION = 16
const MAX_CACHED_WINDOWS_PER_SESSION = 100

/** Cached raster screenshot entry used for duplicate-frame suppression and R2 preview rendering. */
export interface CachedScreenshotEntry {
  readonly png: Uint8Array
  readonly sha256?: string
  readonly geometry?: CaptureGeometry
  /** Resized attachment pixel dimensions when normalization or preview encoding scaled the model-visible image. */
  readonly attachmentSize?: Pick<ImageAttachmentRef, 'width' | 'height'>
  readonly targetKey?: string
  readonly localOcr?: CachedLocalOcrSnapshot
  readonly fused?: { readonly owner: object; readonly mode: 'cruise' | 'standard' | 'budget'; readonly ref: ImageAttachmentRef }
  readonly somAnnotated?: boolean
  readonly attachmentId?: string
  readonly expiresAt: number
}

/** Session-keyed byte- and entry-bounded LRU cache for screenshot frames. */
class ByteBoundedScreenshotCache {
  private readonly entries = new Map<SessionId, CachedScreenshotEntry>()
  private totalBytes = 0

  /**
   * Read and promote a non-expired cached screenshot for `sessionId`.
   * @param sessionId - Root session identity.
   * @returns Cached entry when present and unexpired, else `undefined`.
   */
  get(sessionId: SessionId): CachedScreenshotEntry | undefined {
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return undefined
    if (Date.now() > entry.expiresAt) {
      this.delete(sessionId)
      return undefined
    }
    this.entries.delete(sessionId)
    this.entries.set(sessionId, entry)
    return entry
  }

  /**
   * Store an isolated copy of `entry` for `sessionId`, evicting oldest entries to satisfy byte and count caps.
   * @param sessionId - Root session identity.
   * @param entry - Screenshot entry to cache.
   */
  set(sessionId: SessionId, entry: CachedScreenshotEntry): void {
    // A verified duplicate already owns its buffer. Refresh metadata without wiping that buffer.
    if (this.entries.get(sessionId)?.png === entry.png) {
      this.entries.set(sessionId, entry)
      return
    }
    this.delete(sessionId)
    const size = entry.png.byteLength
    if (size > MAX_SCREENSHOT_CACHE_BYTES) {
      return
    }
    while (
      (this.entries.size >= MAX_SCREENSHOT_CACHE_ENTRIES || this.totalBytes + size > MAX_SCREENSHOT_CACHE_BYTES)
      && this.entries.size > 0
    ) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.delete(oldestKey)
    }
    const ownedCopy = new Uint8Array(entry.png)
    this.entries.set(sessionId, { ...entry, png: ownedCopy })
    this.totalBytes += size
  }

  /**
   * Remove and zero-wipe the cached screenshot buffer for `sessionId`.
   * @param sessionId - Root session identity.
   */
  delete(sessionId: SessionId): void {
    const existing = this.entries.get(sessionId)
    if (existing === undefined) return
    this.entries.delete(sessionId)
    this.totalBytes = Math.max(0, this.totalBytes - existing.png.byteLength)
    existing.png.fill(0)
  }

  /** Zero-wipe and clear all cached screenshot buffers across every session. */
  clear(): void {
    for (const entry of this.entries.values()) {
      entry.png.fill(0)
    }
    this.entries.clear()
    this.totalBytes = 0
  }
}

function stripRedundantElementFields(el: UiElementNode): UiElementNode {
  return {
    id: el.id,
    role: el.role,
    name: el.name,
    ...(el.automationId === undefined ? {} : { automationId: el.automationId }),
    ...(el.patterns === undefined ? {} : { patterns: el.patterns }),
    ...(el.value === undefined ? {} : { value: el.value }),
    bounds: el.bounds,
    ...(el.enabled === false ? { enabled: false } : {}),
    ...(el.isPassword === true ? { isPassword: true } : {}),
    ...(el.elementToken === undefined ? {} : { elementToken: el.elementToken }),
    ...(el.depth === undefined ? {} : { depth: el.depth }),
    ...(el.inWebContent === true ? { inWebContent: true } : {}),
  }
}

function formatCompactUiElementDsl(el: UiElementNode): string {
  const parts: string[] = [
    el.id,
    el.role,
    el.name,
    el.automationId !== undefined ? `#${el.automationId}` : '',
    el.patterns !== undefined && el.patterns.length > 0 ? el.patterns.join(',') : '',
    `${String(el.bounds.x)},${String(el.bounds.y)},${String(el.bounds.w)},${String(el.bounds.h)}`,
    ...(el.depth === undefined ? [] : [`d${String(el.depth)}`]),
    ...(el.inWebContent === true ? ['web'] : []),
    ...(el.enabled === false ? ['DISABLED'] : []),
    ...(el.isPassword === true ? ['PASSWORD'] : []),
    ...(el.value !== undefined && el.isPassword !== true ? [`val=${JSON.stringify(el.value)}`] : []),
  ]
  return parts.join('|')
}

function uiElementMatchKey(el: UiElementNode): string {
  if (el.elementToken !== undefined && el.elementToken.length > 0) {
    return `tok:${el.elementToken}`
  }
  return `geo:${el.role}\0${el.automationId ?? ''}\0${el.bounds.x},${el.bounds.y},${el.bounds.w},${el.bounds.h}`
}

function sameUiElementState(left: UiElementNode, right: UiElementNode): boolean {
  return (
    left.role === right.role
    && left.name === right.name
    && left.automationId === right.automationId
    && left.value === right.value
    && left.enabled === right.enabled
    && left.bounds.x === right.bounds.x
    && left.bounds.y === right.bounds.y
    && left.bounds.w === right.bounds.w
    && left.bounds.h === right.bounds.h
  )
}

/**
 * Project a sanitized {@link UiTreeSnapshot} into either a compact full snapshot or a differential update
 * relative to `priorCached`.
 * @param current - Newly inspected UI Automation snapshot.
 * @param priorCached - Previous cached UI tree entry for the same session, if any.
 * @param targetKey - Normalized target key.
 * @param normalizedUiQuery - Normalized optional `ui_query` filter.
 * @returns Compact or diff {@link CompactUiTreePayload}.
 */
export function buildCompactUiTreePayload(
  current: UiTreeSnapshot,
  priorCached: CachedUiTreeEntry | undefined,
  targetKey: string,
  normalizedUiQuery: string | undefined,
): CompactUiTreePayload {
  const canDiff =
    priorCached !== undefined
    && priorCached.targetKey === targetKey
    && priorCached.uiQuery === normalizedUiQuery
    && priorCached.windowHandle !== undefined
    && current.windowId !== undefined
    && priorCached.windowHandle.windowId === current.windowId
    && priorCached.windowHandle.pid === current.pid
    && priorCached.elementsById.size > 0
    && current.elements.length > 0

  if (!canDiff) {
    const compacted = current.elements.map(stripRedundantElementFields)
    return {
      ...current,
      snapshotMode: 'full',
      elements: compacted,
      elementsCompact: current.elements.map(formatCompactUiElementDsl),
    }
  }

  const prevByMatchKey = new Map<string, UiElementNode[]>()
  for (const prevEl of priorCached.elementsById.values()) {
    const key = uiElementMatchKey(prevEl)
    const bucket = prevByMatchKey.get(key)
    if (bucket === undefined) {
      prevByMatchKey.set(key, [prevEl])
    } else {
      bucket.push(prevEl)
    }
  }
  const matchedPrevIds = new Set<string>()
  const matchedPrevByIndex = new Map<number, UiElementNode>()

  for (const [idx, el] of current.elements.entries()) {
    const bucket = prevByMatchKey.get(uiElementMatchKey(el))
    if (bucket === undefined) continue
    const prev = bucket.find(candidate => !matchedPrevIds.has(candidate.id))
    if (prev !== undefined) {
      matchedPrevIds.add(prev.id)
      matchedPrevByIndex.set(idx, prev)
    }
  }

  for (const [idx, el] of current.elements.entries()) {
    if (matchedPrevByIndex.has(idx)) continue
    if (el.elementToken !== undefined && el.elementToken.length > 0) continue
    const candidate = priorCached.elementsById.get(el.id)
    if (
      candidate !== undefined
      && !matchedPrevIds.has(candidate.id)
      && (candidate.elementToken === undefined || candidate.elementToken.length === 0)
      && candidate.role === el.role
    ) {
      matchedPrevIds.add(candidate.id)
      matchedPrevByIndex.set(idx, candidate)
    }
  }

  const added: UiElementNode[] = []
  const changed: UiElementNode[] = []
  let unchangedCount = 0

  for (const [idx, el] of current.elements.entries()) {
    const prev = matchedPrevByIndex.get(idx)
    if (prev === undefined) {
      added.push(stripRedundantElementFields(el))
    } else if (sameUiElementState(prev, el)) {
      unchangedCount += 1
    } else {
      changed.push(stripRedundantElementFields(el))
    }
  }
  const removed: string[] = []
  for (const prevId of priorCached.elementsById.keys()) {
    if (!matchedPrevIds.has(prevId)) {
      removed.push(prevId)
    }
  }
  const diffElements = [...added, ...changed]
  return {
    ...current,
    snapshotMode: 'diff',
    unchangedCount,
    added,
    changed,
    removed,
    elements: diffElements,
    elementsCompact: diffElements.map(formatCompactUiElementDsl),
  }
}

/** Session-cached UI Automation tree entry indexed by compact element ID. */
export interface CachedUiTreeEntry {
  readonly targetKey: string
  readonly targetLabel: string
  readonly uiQuery?: string
  readonly windowHandle?: StableWindowHandle
  readonly snapshotId?: string
  readonly windowIdentity?: {
    readonly pid: number
    readonly processName: string
    readonly title: string
  }
  readonly elementsById: ReadonlyMap<string, UiElementNode>
  readonly lastScreenshotGeometry?: CaptureGeometry
  readonly lastOcrText?: string
}

/** Fallback window metadata extracted from `windows` or `activeWindow` when UIA tree fields are incomplete. */
export interface CachedFallbackWindowMeta {
  readonly id: number
  readonly processName: string
  readonly title: string
  readonly windowId?: string
  readonly exePath?: string
  readonly displayId?: string
  readonly isForeground?: boolean
}

/**
 * Derive stable window handle and fallback identity metadata from UIA snapshot fields and window lists.
 * @param uiTreeMeta - Optional UIA snapshot metadata (`pid`, `processName`, `windowTitle`, `windowId`, `snapshotId`).
 * @param fallbackWindow - Optional window descriptor supplementing missing fields.
 * @returns Resolved `windowHandle` and `windowIdentity` structures.
 */
export function buildCachedWindowIdentity(
  uiTreeMeta?: Pick<UiTreeSnapshot, 'pid' | 'processName' | 'windowTitle' | 'windowId' | 'snapshotId'>,
  fallbackWindow?: CachedFallbackWindowMeta,
): {
  readonly windowHandle?: StableWindowHandle
  readonly windowIdentity?: { readonly pid: number; readonly processName: string; readonly title: string }
} {
  const pid = uiTreeMeta !== undefined && uiTreeMeta.pid > 0 ? uiTreeMeta.pid : (fallbackWindow?.id ?? 0)
  const processName = uiTreeMeta !== undefined && uiTreeMeta.processName.length > 0
    ? uiTreeMeta.processName
    : (fallbackWindow?.processName ?? '')
  const title = uiTreeMeta !== undefined && uiTreeMeta.windowTitle.length > 0
    ? uiTreeMeta.windowTitle
    : (fallbackWindow?.title ?? '')
  const resolvedWindowId = uiTreeMeta?.windowId ?? fallbackWindow?.windowId
  const windowHandle: StableWindowHandle | undefined = resolvedWindowId !== undefined && resolvedWindowId.length > 0
    ? {
      windowId: resolvedWindowId,
      pid,
      exePath: fallbackWindow?.exePath ?? processName,
      processName,
      lastTitle: title,
      ...(fallbackWindow?.displayId === undefined ? {} : { displayId: fallbackWindow.displayId }),
      isForeground: fallbackWindow?.isForeground === true,
    }
    : undefined
  const windowIdentity = pid > 0 || title.length > 0 || processName.length > 0
    ? { pid, processName, title }
    : undefined
  return {
    ...(windowHandle === undefined ? {} : { windowHandle }),
    ...(windowIdentity === undefined ? {} : { windowIdentity }),
  }
}

interface CachedGeometry {
  readonly geometry: CaptureGeometry
  readonly expiresAt: number
}
interface CachedZoomGeometry extends CachedGeometry {
  readonly zoomId: string
}

function currentGeometry(entry?: CachedGeometry): CaptureGeometry | undefined {
  return entry !== undefined && entry.expiresAt > Date.now() ? entry.geometry : undefined
}

/** Consolidated read-only view of one session's cached perception state. */
export interface SessionPerceptionSnapshot {
  readonly sessionId: SessionId
  readonly perceptionGeneration: number
  readonly geometries: ReadonlyMap<string, CaptureGeometry>
  readonly uiTree?: CachedUiTreeEntry
  readonly windows: readonly ObservedWindow[]
  readonly lastScreenshot?: CachedScreenshotEntry
  readonly lastZoomScreenshot?: CachedScreenshotEntry
  readonly webrtcViewport?: WebRtcStreamViewport
}

interface MutableSessionPerceptionSnapshot {
  perceptionGeneration: number
  readonly geometries: Map<string, CachedGeometry>
  readonly zoomGeometries: Map<string, CachedZoomGeometry>
  uiTree: CachedUiTreeEntry | undefined
  windows: readonly ObservedWindow[]
  webrtcViewport: WebRtcStreamViewport | undefined
}

/** Session-scoped cache holding capture geometries, zoom geometries, screenshots, UI trees, windows, and WebRTC viewport. */
export class ObservationCaptureStore {
  private readonly snapshots = new Map<SessionId, MutableSessionPerceptionSnapshot>()
  private readonly lastScreenshotBySession = new ByteBoundedScreenshotCache()
  private readonly lastZoomScreenshotBySession = new ByteBoundedScreenshotCache()

  private ensureSnapshot(sessionId: SessionId): MutableSessionPerceptionSnapshot {
    let snap = this.snapshots.get(sessionId)
    if (snap === undefined) {
      snap = {
        perceptionGeneration: 0,
        geometries: new Map<string, CachedGeometry>(),
        zoomGeometries: new Map<string, CachedZoomGeometry>(),
        uiTree: undefined,
        windows: [],
        webrtcViewport: undefined,
      }
      this.snapshots.set(sessionId, snap)
    }
    return snap
  }

  /** Return a consolidated read-only {@link SessionPerceptionSnapshot} for `sessionId`. */
  getPerceptionSnapshot(sessionId: SessionId): SessionPerceptionSnapshot | undefined {
    const snap = this.snapshots.get(sessionId)
    const lastScreenshot = this.lastScreenshotBySession.get(sessionId)
    const lastZoomScreenshot = this.lastZoomScreenshotBySession.get(sessionId)
    if (snap === undefined && lastScreenshot === undefined && lastZoomScreenshot === undefined) {
      return undefined
    }
    const geometries = new Map<string, CaptureGeometry>()
    if (snap !== undefined) {
      for (const [k, entry] of snap.geometries.entries()) {
        const valid = currentGeometry(entry)
        if (valid !== undefined) geometries.set(k, valid)
      }
    }
    return {
      sessionId,
      perceptionGeneration: snap?.perceptionGeneration ?? 0,
      geometries,
      windows: snap?.windows ?? [],
      ...pickDefined({
        uiTree: snap?.uiTree,
        lastScreenshot,
        lastZoomScreenshot,
        webrtcViewport: snap?.webrtcViewport,
      }),
    }
  }

  /** Bind or clear the immutable {@link WebRtcStreamViewport} for `sessionId`. */
  setWebRtcViewport(sessionId: SessionId, viewport: WebRtcStreamViewport | null): void {
    if (viewport === null) {
      const existing = this.snapshots.get(sessionId)
      if (existing?.webrtcViewport !== undefined) {
        existing.webrtcViewport = undefined
        this.bumpPerceptionGeneration(sessionId)
      }
      return
    }
    const snap = this.ensureSnapshot(sessionId)
    const prev = snap.webrtcViewport
    const pb = viewport.physicalBounds
    const changed = prev === undefined || prev.displayId !== viewport.displayId || prev.captureEpoch !== viewport.captureEpoch
      || prev.dpiScale !== viewport.dpiScale || prev.physicalBounds.x !== pb.x || prev.physicalBounds.y !== pb.y
      || prev.physicalBounds.width !== pb.width || prev.physicalBounds.height !== pb.height
    snap.webrtcViewport = viewport
    if (changed) this.bumpPerceptionGeneration(sessionId)
  }

  /** Read the bound immutable {@link WebRtcStreamViewport} for `sessionId`, if any. */
  getWebRtcViewport(sessionId: SessionId): WebRtcStreamViewport | undefined { return this.snapshots.get(sessionId)?.webrtcViewport }

  /** Monotonic per-session perception generation bumped on geometry/window/screenshot/UI-tree/viewport changes. */
  perceptionGeneration(sessionId: SessionId): number { return this.snapshots.get(sessionId)?.perceptionGeneration ?? 0 }

  bumpPerceptionGeneration(sessionId: SessionId): number {
    const snap = this.ensureSnapshot(sessionId)
    snap.perceptionGeneration += 1
    return snap.perceptionGeneration
  }

  /** Read the cached screenshot {@link CaptureGeometry} for a session and target key. */
  getGeometry(sessionId: SessionId, targetKey: string): CaptureGeometry | undefined {
    return currentGeometry(this.snapshots.get(sessionId)?.geometries.get(targetKey))
  }

  /** Store or update the cached screenshot {@link CaptureGeometry} for a session and target key. */
  setTargetGeometry(sessionId: SessionId, targetKey: string, geometry: CaptureGeometry): void {
    const snap = this.ensureSnapshot(sessionId)
    const prev = currentGeometry(snap.geometries.get(targetKey))
    const unchanged = prev !== undefined && sameCaptureGeometry(prev, geometry)
    if (!unchanged) this.clearTargetZoom(sessionId, targetKey)
    setBoundedMapEntry(snap.geometries, targetKey, { geometry, expiresAt: Date.now() + SCREENSHOT_CACHE_TTL_MS }, MAX_GEOMETRY_PER_SESSION)
    if (!unchanged) this.bumpPerceptionGeneration(sessionId)
  }

  /** Remove cached screenshot {@link CaptureGeometry} for one target key within a session. */
  deleteTargetGeometry(sessionId: SessionId, targetKey: string): void {
    this.clearTargetZoom(sessionId, targetKey)
    this.snapshots.get(sessionId)?.geometries.delete(targetKey)
  }

  /** Read only the current crop of this target. Never substitute another crop for an explicit ID. */
  getZoomGeometry(sessionId: SessionId, targetKey: string, zoomId?: string): CaptureGeometry | undefined {
    const entry = this.snapshots.get(sessionId)?.zoomGeometries.get(targetKey)
    return zoomId === undefined || entry?.zoomId === zoomId ? currentGeometry(entry) : undefined
  }

  /** Guard hit-testing only. Input dispatch must additionally verify the target via getZoomGeometry. */
  getZoomGeometryById(sessionId: SessionId, zoomId: string): CaptureGeometry | undefined {
    const entries = this.snapshots.get(sessionId)?.zoomGeometries
    if (entries === undefined) return undefined
    for (const entry of entries.values()) {
      if (entry.zoomId === zoomId) return currentGeometry(entry)
    }
    return undefined
  }

  /** Record zoom geometry under both `targetKey` and explicit `zoomId` for coordinate back-mapping. */
  setZoomGeometries(sessionId: SessionId, targetKey: string, zoomId: string, geometry: CaptureGeometry): void {
    const snap = this.ensureSnapshot(sessionId)
    setBoundedMapEntry(
      snap.zoomGeometries,
      targetKey,
      { geometry, zoomId, expiresAt: Date.now() + SCREENSHOT_CACHE_TTL_MS },
      MAX_GEOMETRY_PER_SESSION,
    )
  }

  /** Invalidate a crop and its explicit ID together when the target frame changes. */
  clearTargetZoom(sessionId: SessionId, targetKey: string): void {
    if (this.snapshots.get(sessionId)?.zoomGeometries.delete(targetKey)) {
      this.lastZoomScreenshotBySession.delete(sessionId)
    }
  }

  /**
   * Read the most recent cached zoom-preview screenshot entry for `sessionId`.
   * @param sessionId - Root session identity.
   * @returns Non-expired cached zoom screenshot entry or `undefined`.
   */
  getLastZoomScreenshot(sessionId: SessionId): CachedScreenshotEntry | undefined {
    return this.lastZoomScreenshotBySession.get(sessionId)
  }

  /**
   * Store the latest zoom-preview screenshot entry without overwriting the main target frame cache.
   * @param sessionId - Root session identity.
   * @param entry - Zoom screenshot buffer and metadata.
   */
  setLastZoomScreenshot(sessionId: SessionId, entry: CachedScreenshotEntry): void {
    this.lastZoomScreenshotBySession.set(sessionId, entry)
  }

  /**
   * Read the most recent cached screenshot entry for `sessionId`.
   * @param sessionId - Root session identity.
   * @returns Non-expired cached screenshot entry or `undefined`.
   */
  getLastScreenshot(sessionId: SessionId): CachedScreenshotEntry | undefined {
    return this.lastScreenshotBySession.get(sessionId)
  }

  /**
   * Match freshly captured bytes in native code, scoped to this session and target.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key.
   * @param bytes - Freshly captured raster buffer bytes.
   * @returns Matching cached screenshot entry when byte-identical, or `undefined`.
   */
  matchScreenshot(sessionId: SessionId, targetKey: string, bytes?: Uint8Array): CachedScreenshotEntry | undefined {
    if (!bytes || bytes.byteLength < 33) return
    const previous = this.getLastScreenshot(sessionId)
    if (previous?.targetKey !== targetKey || previous.png.byteLength !== bytes.byteLength) return
    return Buffer.compare(previous.png, bytes) === 0 ? previous : undefined
  }

  /**
   * Store the latest screenshot entry for `sessionId` inside the byte-bounded cache.
   * Bumps `perceptionGeneration` whenever the underlying screenshot bytes changed.
   * @param sessionId - Root session identity.
   * @param entry - Screenshot buffer and metadata.
   */
  setLastScreenshot(sessionId: SessionId, entry: CachedScreenshotEntry): void {
    const prev = this.lastScreenshotBySession.get(sessionId)
    const bytesChanged = prev !== undefined
      && prev.png !== entry.png
      && (prev.png.byteLength !== entry.png.byteLength || Buffer.compare(prev.png, entry.png) !== 0)
    this.lastScreenshotBySession.set(sessionId, entry)
    if (bytesChanged) this.bumpPerceptionGeneration(sessionId)
  }

  /**
   * Drop cached local OCR metadata for `sessionId` after a state-mutating input action while keeping the raw PNG
   * frame intact for subsequent `R2` risk highlight previews.
   * Replaces entry identity unconditionally so in-flight background OCR cannot attach stale pre-action results.
   * @param sessionId - Root session identity.
   */
  invalidateSessionScreenshotOcr(sessionId: SessionId): void {
    const existing = this.lastScreenshotBySession.get(sessionId)
    if (!existing) return
    const { localOcr: _dropped, fused: _droppedFused, ...withoutOcr } = existing
    this.lastScreenshotBySession.set(sessionId, withoutOcr)
  }

  /**
   * Clear cached geometries and screenshot frames for one session (or one normalized target key).
   * @param sessionId - Root session identity.
   * @param targetKey - Optional normalized target key; when omitted, clears the entire session.
   */
  clearSessionGeometry(sessionId: SessionId, targetKey?: string): void {
    if (targetKey === undefined) {
      const snap = this.snapshots.get(sessionId)
      if (snap !== undefined) {
        snap.geometries.clear()
        snap.zoomGeometries.clear()
      }
      this.lastScreenshotBySession.delete(sessionId); this.lastZoomScreenshotBySession.delete(sessionId)
      this.bumpPerceptionGeneration(sessionId); return
    }
    this.deleteTargetGeometry(sessionId, targetKey)
    this.bumpPerceptionGeneration(sessionId)
  }

  /** Clear all cached capture geometries, zoom geometries, and screenshots across all sessions. */
  clearAllGeometry(): void {
    for (const snap of this.snapshots.values()) {
      snap.geometries.clear()
      snap.zoomGeometries.clear()
      snap.perceptionGeneration += 1
    }
    this.lastScreenshotBySession.clear(); this.lastZoomScreenshotBySession.clear()
  }

  /**
   * Read the cached {@link CachedUiTreeEntry} for `sessionId`.
   * @param sessionId - Root session identity.
   * @returns Cached UI tree entry or `undefined`.
   */
  getUiTree(sessionId: SessionId): CachedUiTreeEntry | undefined {
    return this.snapshots.get(sessionId)?.uiTree
  }

  /**
   * Read one cached {@link UiElementNode} by compact element ID for `sessionId`.
   * @param sessionId - Root session identity.
   * @param elementId - Compact UIA element ID (`'e1'`, `'e2'`, ...).
   * @returns Cached element descriptor or `undefined`.
   */
  getUiElement(sessionId: SessionId, elementId: string): UiElementNode | undefined {
    return this.snapshots.get(sessionId)?.uiTree?.elementsById.get(elementId.trim())
  }

  /**
   * Delete cached UI tree index for `sessionId`.
   * @param sessionId - Root session identity.
   */
  deleteUiTree(sessionId: SessionId, bumpPerception = true): void {
    const snap = this.snapshots.get(sessionId)
    if (snap !== undefined && snap.uiTree !== undefined) {
      snap.uiTree = undefined
      if (bumpPerception) this.bumpPerceptionGeneration(sessionId)
    }
  }

  /** Clear cached UI tree indices across all sessions. */
  clearAllUiTree(): void {
    for (const snap of this.snapshots.values()) {
      if (snap.uiTree !== undefined) {
        snap.uiTree = undefined
        snap.perceptionGeneration += 1
      }
    }
  }

  /**
   * Replace the cached UI tree index for `sessionId` and return the created entry for guard indexing.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key.
   * @param targetLabel - Normalized target label.
   * @param uiTree - Sanitized UI Automation snapshot.
   * @param fallbackWindow - Optional window metadata supplementing missing UIA window fields.
   * @param extra - Optional query, geometry, and OCR text metadata.
   * @returns Stored {@link CachedUiTreeEntry}, or `undefined` if `uiTree.elements` is empty.
   */
  setSessionUiTree(
    sessionId: SessionId,
    targetKey: string,
    targetLabel: string,
    uiTree: UiTreeSnapshot,
    fallbackWindow?: CachedFallbackWindowMeta,
    extra?: {
      readonly uiQuery?: string
      readonly lastScreenshotGeometry?: CaptureGeometry
      readonly lastOcrText?: string
      readonly bumpPerception?: boolean
    },
  ): CachedUiTreeEntry | undefined {
    const snap = this.ensureSnapshot(sessionId)
    const prev = snap.uiTree
    const shouldBump = extra?.bumpPerception ?? true
    if (uiTree.elements.length === 0) {
      if (snap.uiTree !== undefined) {
        snap.uiTree = undefined
        if (shouldBump) this.bumpPerceptionGeneration(sessionId)
      }
      return undefined
    }
    const elementsById = new Map<string, UiElementNode>()
    for (const el of uiTree.elements) {
      elementsById.set(el.id, el)
    }
    const { windowHandle, windowIdentity } = buildCachedWindowIdentity(uiTree, fallbackWindow)
    const entry: CachedUiTreeEntry = {
      targetKey,
      targetLabel,
      elementsById,
      ...pickDefined({
        uiQuery: extra?.uiQuery,
        windowHandle,
        snapshotId: uiTree.snapshotId,
        windowIdentity,
        lastScreenshotGeometry: extra?.lastScreenshotGeometry,
        lastOcrText: extra?.lastOcrText,
      }),
    }
    snap.uiTree = entry
    const unchanged = prev !== undefined
      && prev.targetKey === targetKey
      && prev.windowHandle?.windowId === windowHandle?.windowId
      && prev.windowHandle?.pid === windowHandle?.pid
      && prev.elementsById.size === elementsById.size
      && [...elementsById.entries()].every(([id, el]) => {
        const prior = prev.elementsById.get(id)
        return prior !== undefined && sameUiElementState(prior, el)
      })
    if (!unchanged && shouldBump) this.bumpPerceptionGeneration(sessionId)
    return entry
  }

  /**
   * Read the cached visible window list for `sessionId`.
   * @param sessionId - Root session identity.
   * @returns Cached visible windows array.
   */
  getLastWindows(sessionId: SessionId): readonly ObservedWindow[] {
    return this.snapshots.get(sessionId)?.windows ?? []
  }

  /**
   * Replace cached visible windows for `sessionId` (clearing when empty).
   * @param sessionId - Root session identity.
   * @param windows - Freshly enumerated visible windows.
   */
  setLastWindows(sessionId: SessionId, windows: readonly ObservedWindow[]): void {
    const existing = this.snapshots.get(sessionId)
    if (windows.length === 0) {
      if (existing !== undefined) existing.windows = []
      return
    }
    this.ensureSnapshot(sessionId).windows = windows.slice(0, MAX_CACHED_WINDOWS_PER_SESSION)
  }

  /**
   * Merge newly observed windows and active window metadata into the cached window list for `sessionId`.
   * @param sessionId - Root session identity.
   * @param windows - Optional enumerated window list.
   * @param activeWindow - Optional foreground window descriptor.
   */
  mergeLastWindows(
    sessionId: SessionId,
    windows: readonly ObservedWindow[] | undefined,
    activeWindow: ObservedWindow | undefined,
  ): void {
    const incoming: ObservedWindow[] = []
    if (windows !== undefined) incoming.push(...windows)
    if (activeWindow !== undefined) incoming.push(activeWindow)
    if (incoming.length === 0) return

    const snap = this.ensureSnapshot(sessionId)
    const hasNewForeground = incoming.some(w => w.isForeground === true)
    const existing = snap.windows
    const next: ObservedWindow[] = existing.map(win =>
      hasNewForeground && win.isForeground === true ? { ...win, isForeground: false } : win,
    )

    for (const win of incoming) {
      const idx = next.findIndex((item) => {
        if (win.windowId !== undefined && item.windowId !== undefined) {
          return item.windowId === win.windowId && item.id === win.id
        }
        return item.id === win.id && normalizeProcessKey(item.processName) === normalizeProcessKey(win.processName)
      })
      if (idx >= 0) {
        next[idx] = win
      } else {
        next.push(win)
      }
    }
    const prevFg = existing.find(w => w.isForeground === true)
    const nextFg = next.find(w => w.isForeground === true)
    if (next.length > MAX_CACHED_WINDOWS_PER_SESSION) next.splice(0, next.length - MAX_CACHED_WINDOWS_PER_SESSION)
    snap.windows = next
    if (
      prevFg?.id !== nextFg?.id
      || prevFg?.windowId !== nextFg?.windowId
      || prevFg?.exePath !== nextFg?.exePath
      || prevFg?.processName !== nextFg?.processName
    ) {
      this.bumpPerceptionGeneration(sessionId)
    }
  }

  /**
   * Clear cached visible windows for `sessionId`.
   * @param sessionId - Root session identity.
   */
  clearSessionLastWindows(sessionId: SessionId): void {
    const snap = this.snapshots.get(sessionId)
    if (snap !== undefined) snap.windows = []
  }

  /** Clear cached visible windows across all sessions. */
  clearAllLastWindows(): void {
    for (const snap of this.snapshots.values()) snap.windows = []
  }

  /**
   * Invalidate cached UI tree if the backing window disappeared or changed identity across `observeWindows`.
   * Preserves `snapshot_id`/`element_token` when {@link StableWindowHandle} still matches despite title updates.
   * @param sessionId - Root session identity.
   * @param windows - Latest visible windows list.
   */
  invalidateTreeFromWindows(sessionId: SessionId, windows: readonly ObservedWindow[]): void {
    const snap = this.snapshots.get(sessionId)
    const cachedTree = snap?.uiTree
    if (snap === undefined || cachedTree === undefined) return
    if (cachedTree.windowHandle !== undefined) {
      const expectedHandle = cachedTree.windowHandle
      const handleMatched = windows.find(
        win =>
          win.windowId === expectedHandle.windowId
          && win.id === expectedHandle.pid
          && matchesStableExePath(win.exePath, expectedHandle.exePath, win.processName),
      )
      if (handleMatched === undefined) {
        snap.uiTree = undefined
        this.bumpPerceptionGeneration(sessionId)
      }
      return
    }
    if (cachedTree.windowIdentity !== undefined && cachedTree.windowIdentity.pid > 0) {
      const matchedWin = windows.find(win => win.id === cachedTree.windowIdentity?.pid)
      if (
        matchedWin === undefined
        || collapseTargetWhitespace(matchedWin.title) !== collapseTargetWhitespace(cachedTree.windowIdentity.title)
      ) {
        snap.uiTree = undefined
        this.bumpPerceptionGeneration(sessionId)
      }
    }
  }

  /**
   * Invalidate cached UI tree when a screenshot-only screen observation switched away from the cached target window.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key of the current observation.
   * @param scopedActiveWindow - Active window detected during the current observation.
   */
  invalidateTreeOnScreenMismatch(
    sessionId: SessionId,
    targetKey: string,
    scopedActiveWindow: ObservedWindow | undefined,
  ): void {
    const snap = this.snapshots.get(sessionId)
    const cached = snap?.uiTree
    if (snap === undefined || cached === undefined) return
    let windowChanged = cached.targetKey !== targetKey
    if (!windowChanged && scopedActiveWindow !== undefined) {
      if (cached.windowHandle !== undefined && scopedActiveWindow.windowId !== undefined) {
        windowChanged = scopedActiveWindow.windowId !== cached.windowHandle.windowId
          || scopedActiveWindow.id !== cached.windowHandle.pid
          || !matchesStableExePath(scopedActiveWindow.exePath, cached.windowHandle.exePath, scopedActiveWindow.processName)
      } else if (cached.windowIdentity !== undefined) {
        windowChanged = (cached.windowIdentity.pid > 0 && scopedActiveWindow.id !== cached.windowIdentity.pid)
          || collapseTargetWhitespace(scopedActiveWindow.title) !== collapseTargetWhitespace(cached.windowIdentity.title)
      }
    }
    if (windowChanged) {
      snap.uiTree = undefined
      this.bumpPerceptionGeneration(sessionId)
    }
  }
}
