/**
 * Session-scoped screenshot/geometry/UI-tree caches, compact UI tree diff projection,
 * window handle identity derivation, and encoded raster dimension inspection
 * for `@deepseek-ai/dsh-avenlo-observation`.
 */
import { Buffer } from 'node:buffer'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { matchesStableExePath } from './backend.ts'
import { sameCaptureGeometry, type CachedLocalOcrSnapshot } from './capture-geometry-utils.ts'
import { pickDefined, setBoundedMapEntry } from './internal-utils.ts'
import { collapseTargetWhitespace, normalizeProcessKey } from './screen-target.ts'
import type { CompactUiTreePayload } from './tools-schemas.ts'
import type {
  CaptureGeometry,
  ObservedWindow,
  StableWindowHandle,
  UiElementNode,
  UiTreeSnapshot,
} from './types.ts'

const MAX_SCREENSHOT_CACHE_ENTRIES = 8
const MAX_SCREENSHOT_CACHE_BYTES = 16 * 1024 * 1024
/** Expiration TTL in milliseconds for cached per-session screenshot deduplication frames. */
export const SCREENSHOT_CACHE_TTL_MS = 60_000
const MAX_GEOMETRY_PER_SESSION = 16
const MAX_CACHED_WINDOWS_PER_SESSION = 100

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

/** Cached raster screenshot entry used for duplicate-frame suppression and R2 preview rendering. */
export interface CachedScreenshotEntry {
  readonly png: Uint8Array
  readonly geometry?: CaptureGeometry
  /** Resized attachment pixel dimensions when normalization or preview encoding scaled the model-visible image. */
  readonly attachmentSize?: Pick<ImageAttachmentRef, 'width' | 'height'>
  readonly targetKey?: string
  readonly localOcr?: CachedLocalOcrSnapshot
  readonly fused?: { readonly owner: object; readonly mode: 'cruise' | 'standard'; readonly ref: ImageAttachmentRef }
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

/** Session-scoped cache holding capture geometries, zoom geometries, screenshots, UI trees, and window lists. */
export class ObservationCaptureStore {
  private readonly geometryBySession = new Map<SessionId, Map<string, CachedGeometry>>()
  private readonly zoomGeometryBySession = new Map<SessionId, Map<string, CachedZoomGeometry>>()
  private readonly lastScreenshotBySession = new ByteBoundedScreenshotCache()
  private readonly uiTreeBySession = new Map<SessionId, CachedUiTreeEntry>()
  private readonly lastWindowsBySession = new Map<SessionId, readonly ObservedWindow[]>()
  private readonly perceptionGenBySession = new Map<SessionId, number>()

  /** Monotonic per-session perception generation bumped on geometry/window/screenshot/UI-tree changes. */
  perceptionGeneration(sessionId: SessionId): number { return this.perceptionGenBySession.get(sessionId) ?? 0 }

  bumpPerceptionGeneration(sessionId: SessionId): number {
    const next = (this.perceptionGenBySession.get(sessionId) ?? 0) + 1
    this.perceptionGenBySession.set(sessionId, next)
    return next
  }

  /**
   * Read the cached screenshot {@link CaptureGeometry} for a session and target key.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key.
   * @returns Cached capture geometry or `undefined`.
   */
  getGeometry(sessionId: SessionId, targetKey: string): CaptureGeometry | undefined {
    return currentGeometry(this.geometryBySession.get(sessionId)?.get(targetKey))
  }

  /** Store or update the cached screenshot {@link CaptureGeometry} for a session and target key. */
  setTargetGeometry(sessionId: SessionId, targetKey: string, geometry: CaptureGeometry): void {
    const sessionMap = this.geometryBySession.get(sessionId) ?? new Map<string, CachedGeometry>()
    const prev = currentGeometry(sessionMap.get(targetKey))
    const unchanged = prev !== undefined && sameCaptureGeometry(prev, geometry)
    if (!unchanged) this.clearTargetZoom(sessionId, targetKey)
    const entry: CachedGeometry = { geometry, expiresAt: Date.now() + SCREENSHOT_CACHE_TTL_MS }
    setBoundedMapEntry(sessionMap, targetKey, entry, MAX_GEOMETRY_PER_SESSION)
    this.geometryBySession.set(sessionId, sessionMap)
    if (!unchanged) this.bumpPerceptionGeneration(sessionId)
  }

  /** Remove cached screenshot {@link CaptureGeometry} for one target key within a session. */
  deleteTargetGeometry(sessionId: SessionId, targetKey: string): void {
    this.clearTargetZoom(sessionId, targetKey)
    const sessionMap = this.geometryBySession.get(sessionId)
    if (sessionMap === undefined) return
    sessionMap.delete(targetKey)
    if (sessionMap.size === 0) this.geometryBySession.delete(sessionId)
  }

  /**
   * Read only the current crop of this target. Never substitute another crop for an explicit ID.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key.
   * @param zoomId - Optional handle from the matching zoom result.
   * @returns Zoom capture geometry or `undefined`.
   */
  getZoomGeometry(sessionId: SessionId, targetKey: string, zoomId?: string): CaptureGeometry | undefined {
    const entry = this.zoomGeometryBySession.get(sessionId)?.get(targetKey)
    return zoomId === undefined || entry?.zoomId === zoomId ? currentGeometry(entry) : undefined
  }

  /**
   * Guard hit-testing only. Input dispatch must additionally verify the target via getZoomGeometry.
   * @param sessionId - Root session identity.
   * @param zoomId - Zoom handle returned by `avenlo_observe_zoom`.
   * @returns Zoom capture geometry or `undefined`.
   */
  getZoomGeometryById(sessionId: SessionId, zoomId: string): CaptureGeometry | undefined {
    const entries = this.zoomGeometryBySession.get(sessionId)
    if (entries === undefined) return undefined
    for (const entry of entries.values()) {
      if (entry.zoomId === zoomId) return currentGeometry(entry)
    }
    return undefined
  }

  /**
   * Record zoom geometry under both `targetKey` and explicit `zoomId` for coordinate back-mapping.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key.
   * @param zoomId - Unique zoom identifier.
   * @param geometry - Zoom capture geometry.
   */
  setZoomGeometries(sessionId: SessionId, targetKey: string, zoomId: string, geometry: CaptureGeometry): void {
    const zoomMap = this.zoomGeometryBySession.get(sessionId) ?? new Map<string, CachedZoomGeometry>()
    setBoundedMapEntry(zoomMap, targetKey, { geometry, zoomId, expiresAt: Date.now() + SCREENSHOT_CACHE_TTL_MS }, MAX_GEOMETRY_PER_SESSION)
    this.zoomGeometryBySession.set(sessionId, zoomMap)
  }

  /**
   * Invalidate a crop and its explicit ID together when the target frame changes.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key.
   */
  clearTargetZoom(sessionId: SessionId, targetKey: string): void {
    const zoomMap = this.zoomGeometryBySession.get(sessionId)
    if (zoomMap?.delete(targetKey) && zoomMap.size === 0) this.zoomGeometryBySession.delete(sessionId)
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
   * @param sessionId - Root session identity.
   * @param entry - Screenshot buffer and metadata.
   */
  setLastScreenshot(sessionId: SessionId, entry: CachedScreenshotEntry): void {
    this.lastScreenshotBySession.set(sessionId, entry)
  }

  /**
   * Drop cached local OCR metadata for `sessionId` after a state-mutating input action while keeping the raw PNG
   * frame intact for subsequent `R2` risk highlight previews.
   * @param sessionId - Root session identity.
   */
  invalidateSessionScreenshotOcr(sessionId: SessionId): void {
    const existing = this.lastScreenshotBySession.get(sessionId)
    // Invalidate the entry identity even when recognition is still running.
    if (!existing || (!existing.localOcr && !existing.fused)) return
    const { localOcr: _dropped, ...withoutOcr } = existing
    this.lastScreenshotBySession.set(sessionId, withoutOcr)
  }

  /**
   * Clear cached geometries and screenshot frames for one session (or one normalized target key).
   * @param sessionId - Root session identity.
   * @param targetKey - Optional normalized target key; when omitted, clears the entire session.
   */
  clearSessionGeometry(sessionId: SessionId, targetKey?: string): void {
    if (targetKey === undefined) {
      this.geometryBySession.delete(sessionId); this.zoomGeometryBySession.delete(sessionId)
      this.lastScreenshotBySession.delete(sessionId); this.bumpPerceptionGeneration(sessionId); return
    }
    this.deleteTargetGeometry(sessionId, targetKey)
    this.bumpPerceptionGeneration(sessionId)
  }

  /** Clear all cached capture geometries, zoom geometries, and screenshots across all sessions. */
  clearAllGeometry(): void {
    this.geometryBySession.clear(); this.zoomGeometryBySession.clear(); this.lastScreenshotBySession.clear()
    for (const sid of this.perceptionGenBySession.keys()) this.bumpPerceptionGeneration(sid)
  }

  /**
   * Read the cached {@link CachedUiTreeEntry} for `sessionId`.
   * @param sessionId - Root session identity.
   * @returns Cached UI tree entry or `undefined`.
   */
  getUiTree(sessionId: SessionId): CachedUiTreeEntry | undefined {
    return this.uiTreeBySession.get(sessionId)
  }

  /**
   * Read one cached {@link UiElementNode} by compact element ID for `sessionId`.
   * @param sessionId - Root session identity.
   * @param elementId - Compact UIA element ID (`'e1'`, `'e2'`, ...).
   * @returns Cached element descriptor or `undefined`.
   */
  getUiElement(sessionId: SessionId, elementId: string): UiElementNode | undefined {
    return this.uiTreeBySession.get(sessionId)?.elementsById.get(elementId.trim())
  }

  /**
   * Delete cached UI tree index for `sessionId`.
   * @param sessionId - Root session identity.
   */
  deleteUiTree(sessionId: SessionId): void {
    this.uiTreeBySession.delete(sessionId)
  }

  /** Clear cached UI tree indices across all sessions. */
  clearAllUiTree(): void {
    this.uiTreeBySession.clear()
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
    },
  ): CachedUiTreeEntry | undefined {
    if (uiTree.elements.length === 0) {
      this.uiTreeBySession.delete(sessionId)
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
    this.uiTreeBySession.set(sessionId, entry)
    return entry
  }

  /**
   * Read the cached visible window list for `sessionId`.
   * @param sessionId - Root session identity.
   * @returns Cached visible windows array.
   */
  getLastWindows(sessionId: SessionId): readonly ObservedWindow[] {
    return this.lastWindowsBySession.get(sessionId) ?? []
  }

  /**
   * Replace cached visible windows for `sessionId` (clearing when empty).
   * @param sessionId - Root session identity.
   * @param windows - Freshly enumerated visible windows.
   */
  setLastWindows(sessionId: SessionId, windows: readonly ObservedWindow[]): void {
    if (windows.length === 0) {
      this.lastWindowsBySession.delete(sessionId)
      return
    }
    this.lastWindowsBySession.set(sessionId, windows.slice(0, MAX_CACHED_WINDOWS_PER_SESSION))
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

    const hasNewForeground = incoming.some(w => w.isForeground === true)
    const existing = this.lastWindowsBySession.get(sessionId) ?? []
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
    this.lastWindowsBySession.set(sessionId, next)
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
    this.lastWindowsBySession.delete(sessionId)
  }

  /** Clear cached visible windows across all sessions. */
  clearAllLastWindows(): void {
    this.lastWindowsBySession.clear()
  }

  /**
   * Invalidate cached UI tree if the backing window disappeared or changed identity across `observeWindows`.
   * Preserves `snapshot_id`/`element_token` when {@link StableWindowHandle} still matches despite title updates.
   * @param sessionId - Root session identity.
   * @param windows - Latest visible windows list.
   */
  invalidateTreeFromWindows(sessionId: SessionId, windows: readonly ObservedWindow[]): void {
    const cachedTree = this.uiTreeBySession.get(sessionId)
    if (cachedTree === undefined) return
    if (cachedTree.windowHandle !== undefined) {
      const expectedHandle = cachedTree.windowHandle
      const handleMatched = windows.find(
        win =>
          win.windowId === expectedHandle.windowId
          && win.id === expectedHandle.pid
          && matchesStableExePath(win.exePath, expectedHandle.exePath, win.processName),
      )
      if (handleMatched === undefined) {
        this.uiTreeBySession.delete(sessionId)
      }
      return
    }
    if (cachedTree.windowIdentity !== undefined && cachedTree.windowIdentity.pid > 0) {
      const matchedWin = windows.find(win => win.id === cachedTree.windowIdentity?.pid)
      if (
        matchedWin === undefined
        || collapseTargetWhitespace(matchedWin.title) !== collapseTargetWhitespace(cachedTree.windowIdentity.title)
      ) {
        this.uiTreeBySession.delete(sessionId)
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
    const cached = this.uiTreeBySession.get(sessionId)
    if (cached === undefined) return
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
      this.uiTreeBySession.delete(sessionId)
    }
  }
}
