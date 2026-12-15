/**
 * Screen/window capture scoping, screenshot deduplication and attachment persistence,
 * local OCR fusion, UI tree diff compaction, and Zoom geometry caching helpers
 * for `@deepseek-ai/dsh-avenlo-observation`.
 */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { isAttachmentError } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  DEFAULT_STANDARD_SCREENSHOT_DIMENSION,
  filterTargetWindows,
  filterUiTreeByQuery,
  mapImageCoordsToScreen,
  matchesStableExePath,
  MAX_SCREENSHOT_DIMENSION,
  summarizeTargetWindows,
} from './backend.ts'
import type { ExtendedObservationBackend } from './backend.ts'
import { fuseOcrWithUiTree } from './ocr-fusion.ts'
import { collapseTargetWhitespace, normalizeProcessKey, parseScreenScope } from './screen-target.ts'
import type { ObservationStateRegistry } from './state.ts'
import type { CompactUiTreePayload, ScreenshotDetail } from './tools-schemas.ts'
import { ObservationError, toAbortedObservationError } from './types.ts'
import type {
  CaptureGeometry,
  ObservationBackend,
  ObservedWindow,
  OcrProvider,
  OcrTextLine,
  ScreenInspectionResult,
  StableWindowHandle,
  UiElementNode,
  UiTreeSnapshot,
  VisionGrounderProvider,
  VisionGrounderResult,
} from './types.ts'
import {
  assertSignalNotAborted,
  DEFAULT_UI_TREE_SCREENSHOT_DIMENSION,
  detectImageMediaType,
  sanitizeUiTreeSnapshot,
} from './ui-tree-utils.ts'

const MAX_SCREENSHOT_CACHE_ENTRIES = 8
const MAX_SCREENSHOT_CACHE_BYTES = 16 * 1024 * 1024
/** Expiration TTL in milliseconds for cached per-session screenshot deduplication frames. */
const SCREENSHOT_CACHE_TTL_MS = 60_000
const MAX_GEOMETRY_PER_SESSION = 16
const MAX_CACHED_WINDOWS_PER_SESSION = 100

/**
 * Execute an asynchronous task while racing against `signal` abort notifications.
 * @param signal - Cancellation signal aborting the returned promise immediately.
 * @param task - Asynchronous producer to invoke.
 * @returns Resolved task result when settled prior to abort.
 */
export async function runWithAbortSignal<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  if (signal.aborted) {
    throw toAbortedObservationError(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(toAbortedObservationError(signal.reason))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve()
      .then(task)
      .then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          if (settled) return
          settled = true
          if (signal.aborted) {
            reject(toAbortedObservationError(signal.reason))
          } else {
            resolve(value)
          }
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort)
          if (settled) return
          settled = true
          if (signal.aborted) {
            reject(toAbortedObservationError(signal.reason))
          } else {
            reject(error instanceof Error ? error : new Error(String(error)))
          }
        },
      )
  })
}

/**
 * Type guard checking whether `backend` exposes extended worker/UIA methods.
 * @param backend - Active observation backend instance.
 * @returns `true` when any extended capability (`performExtendedAction`, `zoomRegion`, `verifyState`) exists.
 */
export function isExtendedBackend(backend: ObservationBackend): backend is ExtendedObservationBackend {
  return 'performExtendedAction' in backend || 'zoomRegion' in backend || 'verifyState' in backend
}

/**
 * Compute a fast non-cryptographic pre-signature over image dimensions and strided sample bytes.
 * @param bytes - Encoded image payload bytes.
 * @returns Compact signature string used to short-circuit duplicate SHA-256 hashing.
 */
function computeCheapImageSignature(bytes: Uint8Array): string {
  const len = bytes.byteLength
  let w = 0
  let h = 0
  if (len >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    w = (((bytes[16] ?? 0) << 24) | ((bytes[17] ?? 0) << 16) | ((bytes[18] ?? 0) << 8) | (bytes[19] ?? 0)) >>> 0
    h = (((bytes[20] ?? 0) << 24) | ((bytes[21] ?? 0) << 16) | ((bytes[22] ?? 0) << 8) | (bytes[23] ?? 0)) >>> 0
  }
  let hash1 = 0x811c9dc5
  let hash2 = 0x9e3779b1
  const step = Math.max(1, Math.floor(len / 64))
  for (let i = 0, count = 0; i < len && count < 64; i += step, count += 1) {
    hash1 = Math.imul(hash1 ^ (bytes[i] ?? 0), 0x01000193) >>> 0
    const tailIdx = len - 1 - Math.min(len - 1, i)
    hash2 = Math.imul(hash2 ^ (bytes[tailIdx] ?? 0), 0x01000193) >>> 0
  }
  return `${String(len)}:${String(w)}x${String(h)}:${hash1.toString(16)}:${hash2.toString(16)}`
}

/**
 * Insert or refresh a bounded LRU {@link CaptureGeometry} entry in `map`.
 * @param map - Target- or zoom-keyed geometry map.
 * @param key - Normalized target or zoom identifier.
 * @param geometry - Capture geometry to store.
 */
function setBoundedGeometryEntry(
  map: Map<string, CaptureGeometry>,
  key: string,
  geometry: CaptureGeometry,
): void {
  if (map.has(key)) map.delete(key)
  map.set(key, geometry)
  while (map.size > MAX_GEOMETRY_PER_SESSION) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/**
 * Convert an OCR text line into a synthetic {@link UiElementNode} for guard and fusion indexing.
 * @param line - Recognized OCR text line with bounding box and center coordinates.
 * @returns Synthetic read-only `text` element node.
 */
export function ocrLineToUiElement(line: OcrTextLine): UiElementNode {
  return {
    id: line.id,
    role: 'text',
    name: line.text,
    bounds: line.bounds,
    center: line.center,
    enabled: true,
  }
}

/** Cached raster screenshot entry used for duplicate-frame suppression and R2 preview rendering. */
export interface CachedScreenshotEntry {
  readonly png: Uint8Array
  readonly geometry?: CaptureGeometry
  readonly cheapSignature: string
  sha256?: string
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

/** Session-scoped cache holding capture geometries, zoom geometries, screenshots, UI trees, and window lists. */
export class ObservationCaptureStore {
  private readonly geometryBySession = new Map<SessionId, Map<string, CaptureGeometry>>()
  private readonly zoomGeometryBySession = new Map<SessionId, Map<string, CaptureGeometry>>()
  private readonly zoomGeometryByIdBySession = new Map<SessionId, Map<string, CaptureGeometry>>()
  private readonly lastScreenshotBySession = new ByteBoundedScreenshotCache()
  private readonly uiTreeBySession = new Map<SessionId, CachedUiTreeEntry>()
  private readonly lastWindowsBySession = new Map<SessionId, readonly ObservedWindow[]>()

  /**
   * Read the cached screenshot {@link CaptureGeometry} for a session and target key.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key.
   * @returns Cached capture geometry or `undefined`.
   */
  getGeometry(sessionId: SessionId, targetKey: string): CaptureGeometry | undefined {
    return this.geometryBySession.get(sessionId)?.get(targetKey)
  }

  /**
   * Store or update the cached screenshot {@link CaptureGeometry} for a session and target key.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key.
   * @param geometry - Capture geometry to retain.
   */
  setTargetGeometry(sessionId: SessionId, targetKey: string, geometry: CaptureGeometry): void {
    const sessionMap = this.geometryBySession.get(sessionId) ?? new Map<string, CaptureGeometry>()
    setBoundedGeometryEntry(sessionMap, targetKey, geometry)
    this.geometryBySession.set(sessionId, sessionMap)
  }

  /**
   * Remove cached screenshot {@link CaptureGeometry} for one target key within a session.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key.
   */
  deleteTargetGeometry(sessionId: SessionId, targetKey: string): void {
    const sessionMap = this.geometryBySession.get(sessionId)
    if (sessionMap === undefined) return
    sessionMap.delete(targetKey)
    if (sessionMap.size === 0) {
      this.geometryBySession.delete(sessionId)
    }
  }

  /**
   * Read cached zoom geometry for a session and target key.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key.
   * @returns Zoom capture geometry or `undefined`.
   */
  getZoomGeometry(sessionId: SessionId, targetKey: string): CaptureGeometry | undefined {
    return this.zoomGeometryBySession.get(sessionId)?.get(targetKey)
  }

  /**
   * Read cached zoom geometry by explicit `zoomId`.
   * @param sessionId - Root session identity.
   * @param zoomId - Zoom handle returned by `avenlo_observe_zoom`.
   * @returns Zoom capture geometry or `undefined`.
   */
  getZoomGeometryById(sessionId: SessionId, zoomId: string): CaptureGeometry | undefined {
    return this.zoomGeometryByIdBySession.get(sessionId)?.get(zoomId)
  }

  /**
   * Record zoom geometry under both `targetKey` and explicit `zoomId` for coordinate back-mapping.
   * @param sessionId - Root session identity.
   * @param targetKey - Normalized target key.
   * @param zoomId - Unique zoom identifier.
   * @param geometry - Zoom capture geometry.
   */
  setZoomGeometries(sessionId: SessionId, targetKey: string, zoomId: string, geometry: CaptureGeometry): void {
    const zoomMap = this.zoomGeometryBySession.get(sessionId) ?? new Map<string, CaptureGeometry>()
    setBoundedGeometryEntry(zoomMap, targetKey, geometry)
    this.zoomGeometryBySession.set(sessionId, zoomMap)
    const zoomByIdMap = this.zoomGeometryByIdBySession.get(sessionId) ?? new Map<string, CaptureGeometry>()
    setBoundedGeometryEntry(zoomByIdMap, zoomId, geometry)
    this.zoomGeometryByIdBySession.set(sessionId, zoomByIdMap)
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
   * Store the latest screenshot entry for `sessionId` inside the byte-bounded cache.
   * @param sessionId - Root session identity.
   * @param entry - Screenshot buffer and metadata.
   */
  setLastScreenshot(sessionId: SessionId, entry: CachedScreenshotEntry): void {
    this.lastScreenshotBySession.set(sessionId, entry)
  }

  /**
   * Clear cached geometries and screenshot frames for one session (or one normalized target key).
   * @param sessionId - Root session identity.
   * @param targetKey - Optional normalized target key; when omitted, clears the entire session.
   */
  clearSessionGeometry(sessionId: SessionId, targetKey?: string): void {
    if (targetKey === undefined) {
      this.geometryBySession.delete(sessionId)
      this.zoomGeometryBySession.delete(sessionId)
      this.zoomGeometryByIdBySession.delete(sessionId)
      this.lastScreenshotBySession.delete(sessionId)
      return
    }
    this.deleteTargetGeometry(sessionId, targetKey)
    const zoomMap = this.zoomGeometryBySession.get(sessionId)
    if (zoomMap !== undefined) {
      zoomMap.delete(targetKey)
      if (zoomMap.size === 0) {
        this.zoomGeometryBySession.delete(sessionId)
      }
    }
  }

  /** Clear all cached capture geometries, zoom geometries, and screenshots across all sessions. */
  clearAllGeometry(): void {
    this.geometryBySession.clear()
    this.zoomGeometryBySession.clear()
    this.zoomGeometryByIdBySession.clear()
    this.lastScreenshotBySession.clear()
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
      ...(extra?.uiQuery === undefined ? {} : { uiQuery: extra.uiQuery }),
      ...(windowHandle === undefined ? {} : { windowHandle }),
      ...(uiTree.snapshotId === undefined ? {} : { snapshotId: uiTree.snapshotId }),
      ...(windowIdentity === undefined ? {} : { windowIdentity }),
      elementsById,
      ...(extra?.lastScreenshotGeometry === undefined ? {} : { lastScreenshotGeometry: extra.lastScreenshotGeometry }),
      ...(extra?.lastOcrText === undefined ? {} : { lastOcrText: extra.lastOcrText }),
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
    if (next.length > MAX_CACHED_WINDOWS_PER_SESSION) {
      next.splice(0, next.length - MAX_CACHED_WINDOWS_PER_SESSION)
    }
    this.lastWindowsBySession.set(sessionId, next)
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

/**
 * Determine whether the active session's resolved LLM model accepts image input modalities.
 * @param ctx - Host Cordis context providing `llm` resolution.
 * @param agent - Owning live root Agent.
 * @param signal - Cancellation signal.
 * @returns `true` when the active model declares `'image'` in `inputModalities`.
 */
export async function isModelImageCapable(ctx: Context, agent: Agent, signal: AbortSignal): Promise<boolean> {
  const routed = agent.session.requestHeader()?.config
  const provider = routed?.provider ?? agent.options.provider
  const model = routed?.model ?? agent.options.model
  const llm = ctx.get('llm')
  if (provider === undefined || provider.length === 0 || model === undefined || model.length === 0 || llm === undefined) {
    return false
  }
  try {
    const info = await runWithAbortSignal(
      signal,
      () => llm.resolveModelInfo(provider, model, signal),
    )
    return info.inputModalities?.includes('image') === true
  } catch {
    assertSignalNotAborted(signal)
    return false
  }
}

/**
 * Validate image limits and persist a captured raster buffer via `ctx.attachments` while checking session generation.
 * @param ctx - Host Cordis context providing `attachments`.
 * @param states - Session state registry guarding against mid-flight revocation.
 * @param pngBytes - Raw PNG/WebP/JPEG buffer bytes.
 * @param sessionId - Owning root session identifier.
 * @param expectedGeneration - Captured `states.generation(sessionId)` prior to I/O.
 * @param signal - Cancellation signal.
 * @returns Either `{ ref }` on success or `{ omittedReason }` when limits/availability prevent attachment storage.
 */
async function tryPersistScreenshot(
  ctx: Context,
  states: ObservationStateRegistry,
  pngBytes: Uint8Array,
  sessionId: SessionId,
  expectedGeneration: number,
  signal: AbortSignal,
): Promise<{ readonly ref?: ImageAttachmentRef; readonly omittedReason?: string }> {
  assertSignalNotAborted(signal)
  if (states.generation(sessionId) !== expectedGeneration) {
    throw new ObservationError('OBSERVE_DENIED', 'observation: 会话观察授权已在读取期间撤销或清空，已丢弃过期快照')
  }
  const attachments = ctx.get('attachments')
  if (attachments === undefined) {
    return { omittedReason: 'attachments_unavailable' }
  }
  if (pngBytes.byteLength === 0) {
    return { omittedReason: 'empty_screenshot' }
  }
  const { maxImageBytes, maxMessageImageBytes, maxImagesPerMessage, mediaTypes } = attachments.imageLimits
  if (maxImagesPerMessage < 1) {
    return { omittedReason: 'screenshot_exceeds_max_images_per_message' }
  }
  const detectedType = detectImageMediaType(pngBytes) ?? 'image/png'
  if (!mediaTypes.includes(detectedType)) {
    return { omittedReason: 'unsupported_image_media_type' }
  }
  if (pngBytes.byteLength > maxImageBytes) {
    return { omittedReason: 'screenshot_exceeds_max_image_bytes' }
  }
  if (pngBytes.byteLength > maxMessageImageBytes) {
    return { omittedReason: 'screenshot_exceeds_max_message_image_bytes' }
  }
  const ext = detectedType === 'image/webp' ? 'webp' : (detectedType === 'image/jpeg' ? 'jpg' : 'png')
  try {
    const ref = await runWithAbortSignal(
      signal,
      () => attachments.saveImage({
        data: pngBytes,
        mediaType: detectedType,
        name: `avenlo-observation.${ext}`,
      }),
    )
    assertSignalNotAborted(signal)
    if (states.generation(sessionId) !== expectedGeneration) {
      throw new ObservationError('OBSERVE_DENIED', 'observation: 会话观察授权已在读取期间撤销或清空，已丢弃过期快照')
    }
    return { ref }
  } catch (error: unknown) {
    assertSignalNotAborted(signal)
    if (isAttachmentError(error)) {
      return { omittedReason: `attachment_error:${error.code}` }
    }
    throw error
  }
}

/**
 * Compute screenshot capture flags, resolution ceiling, and SoM annotation eligibility for `observeScreenWithAttachment`.
 * @param includeScreenshot - Caller-requested screenshot flag.
 * @param imageCapable - Whether the active model accepts image inputs.
 * @param hasOcrProvider - Whether a local OCR provider is mounted.
 * @param includeUiTree - Caller-requested UI tree flag.
 * @param detail - Optional screenshot detail tier (`'standard'` or `'high'`).
 * @param annotateSom - Caller-requested Set-of-Mark annotation flag.
 * @returns Effective backend request flags and max dimension.
 */
export function resolveScreenshotCaptureConfig(
  includeScreenshot: boolean | undefined,
  imageCapable: boolean,
  hasOcrProvider: boolean,
  includeUiTree: boolean | undefined,
  detail: ScreenshotDetail | undefined,
  annotateSom: boolean | undefined,
): {
  readonly requestScreenshot: boolean | undefined
  readonly maxDimension: number | undefined
  readonly shouldRequestSom: boolean
} {
  // Capture PNG in RAM for local OCR even when !imageCapable, without persisting attachments or sending images to text-only models.
  const requestScreenshot = includeScreenshot === false
    ? false
    : (imageCapable ? includeScreenshot : (hasOcrProvider ? true : false))
  const maxDimension = requestScreenshot === false
    ? undefined
    : (detail === 'high'
      ? MAX_SCREENSHOT_DIMENSION
      : (includeUiTree === true ? DEFAULT_UI_TREE_SCREENSHOT_DIMENSION : DEFAULT_STANDARD_SCREENSHOT_DIMENSION))
  const shouldRequestSom = annotateSom === true
    && imageCapable
    && requestScreenshot !== false
    && includeUiTree === true
  return { requestScreenshot, maxDimension, shouldRequestSom }
}

/** Result produced by {@link scopeScreenInspection}. */
export interface ScopedScreenInspection {
  readonly scopedWindows?: readonly ObservedWindow[]
  readonly scopedActiveWindow?: ObservedWindow
  readonly scopedElementsSummary?: string
  readonly scopedUiTree?: UiTreeSnapshot
  readonly sanitizedTree?: UiTreeSnapshot
  readonly targetMismatch: boolean
}

/**
 * Enforce target scope isolation on raw backend inspection windows, summary text, and UI Automation trees.
 * @param options - Consented target label, UI tree request options, and raw backend inspection payload.
 * @returns Scoped windows, summary, sanitized/filtered UI tree, and mismatch flag.
 */
export function scopeScreenInspection(options: {
  readonly targetLabel: string
  readonly includeUiTree: boolean | undefined
  readonly normalizedUiQuery: string | undefined
  readonly inspection: ScreenInspectionResult
}): ScopedScreenInspection {
  const { targetLabel, includeUiTree, normalizedUiQuery, inspection } = options
  const isScreenScope = parseScreenScope(targetLabel) !== undefined
  const reportedTarget = inspection.target.trim().toLowerCase()
  if (isScreenScope && (targetLabel !== 'screen' || reportedTarget.startsWith('screen:')) && reportedTarget !== targetLabel) {
    throw new ObservationError('BACKEND_FAILED', 'observation: 后端返回的屏幕范围与已授权范围不一致')
  }
  const scopedWindows = isScreenScope || inspection.windows === undefined
    ? inspection.windows
    : filterTargetWindows(inspection.windows, targetLabel)
  const scopedActiveWindow = isScreenScope
    ? inspection.activeWindow
    : (
      inspection.activeWindow !== undefined
      && filterTargetWindows([inspection.activeWindow], targetLabel).length > 0
    )
      ? inspection.activeWindow
      : scopedWindows?.[0]

  let scopedElementsSummary = inspection.elementsSummary
  if (!isScreenScope && inspection.windows !== undefined && scopedElementsSummary !== undefined) {
    const excludedWindows = inspection.windows.filter(
      win => filterTargetWindows([win], targetLabel).length === 0,
    )
    if (excludedWindows.some(win => win.title.length > 0 && scopedElementsSummary?.includes(win.title) === true)) {
      scopedElementsSummary = summarizeTargetWindows(scopedWindows ?? [], targetLabel)
    }
  }

  let scopedUiTree: UiTreeSnapshot | undefined
  let sanitizedTree: UiTreeSnapshot | undefined
  let targetMismatch = false
  if (inspection.uiTree !== undefined && includeUiTree !== false) {
    sanitizedTree = sanitizeUiTreeSnapshot(inspection.uiTree)
    if (
      !isScreenScope
      && (sanitizedTree.windowTitle.length > 0 || sanitizedTree.processName.length > 0 || sanitizedTree.pid > 0)
      && filterTargetWindows(
        [{ id: sanitizedTree.pid, processName: sanitizedTree.processName, title: sanitizedTree.windowTitle || targetLabel }],
        targetLabel,
      ).length === 0
    ) {
      targetMismatch = true
      scopedUiTree = {
        windowTitle: '',
        processName: '',
        pid: 0,
        coordinateSpace: 'screen',
        truncated: false,
        visitedCount: 0,
        elapsedMs: sanitizedTree.elapsedMs,
        elements: [],
        omittedReason: 'target_mismatch',
      }
    } else {
      scopedUiTree = normalizedUiQuery === undefined
        ? sanitizedTree
        : filterUiTreeByQuery(sanitizedTree, normalizedUiQuery)
    }
  }

  return {
    ...(scopedWindows === undefined ? {} : { scopedWindows }),
    ...(scopedActiveWindow === undefined ? {} : { scopedActiveWindow }),
    ...(scopedElementsSummary === undefined ? {} : { scopedElementsSummary }),
    ...(scopedUiTree === undefined ? {} : { scopedUiTree }),
    ...(sanitizedTree === undefined ? {} : { sanitizedTree }),
    targetMismatch,
  }
}

/**
 * Run RAM-only local OCR recognition and fuse recognized lines into the scoped UI tree when `!imageCapable`.
 * @param options - Scoped screen inspection state, optional OCR/grounder providers, and cancellation signal.
 * @returns Updated `scopedUiTree`, OCR lines, full OCR text, and optional capability boundary notice.
 */
export async function applyLocalOcrAndFusion(options: {
  readonly imageCapable: boolean
  readonly targetLabel: string
  readonly includeUiTree: boolean | undefined
  readonly inspection: ScreenInspectionResult
  readonly scopedActiveWindow: ObservedWindow | undefined
  readonly scopedUiTree: UiTreeSnapshot | undefined
  readonly ocrProvider: OcrProvider | undefined
  readonly grounderProvider: VisionGrounderProvider | undefined
  readonly signal: AbortSignal
}): Promise<{
  readonly scopedUiTree?: UiTreeSnapshot
  readonly ocrLines?: readonly OcrTextLine[]
  readonly ocrFullText?: string
  readonly capabilityNotice?: 'text_only_uia_ocr_boundary'
}> {
  const {
    imageCapable,
    targetLabel,
    includeUiTree,
    inspection,
    scopedActiveWindow,
    ocrProvider,
    grounderProvider,
    signal,
  } = options
  let scopedUiTree = options.scopedUiTree
  let ocrLines: readonly OcrTextLine[] | undefined = inspection.ocrLines
  let ocrFullText: string | undefined
  let capabilityNotice: 'text_only_uia_ocr_boundary' | undefined = inspection.capabilityNotice

  if (!imageCapable && ocrProvider !== undefined && inspection.screenshotPng !== undefined && inspection.screenshotPng.byteLength > 0) {
    try {
      const ocrResult = await ocrProvider.recognizePng(inspection.screenshotPng, signal)
      if (ocrResult.ok) {
        ocrLines = ocrResult.lines
        ocrFullText = ocrResult.fullText
      }
    } catch (ocrError: unknown) {
      assertSignalNotAborted(signal)
      void ocrError
    }
  }

  if (!imageCapable) {
    const viewportWidth = inspection.screenshotWidth ?? inspection.captureGeometry?.outputWidth
    const viewportHeight = inspection.screenshotHeight ?? inspection.captureGeometry?.outputHeight
    const fusion = fuseOcrWithUiTree({
      uiElements: scopedUiTree?.elements ?? [],
      ocrLines: ocrLines ?? [],
      imageCapable: false,
      groundingEndpointConfigured: grounderProvider?.isConfigured() ?? false,
      ...(viewportWidth !== undefined && viewportHeight !== undefined
        ? { viewportBounds: { w: viewportWidth, h: viewportHeight } }
        : {}),
    })
    if (ocrLines !== undefined || fusion.ocrLines.length > 0) {
      ocrLines = fusion.ocrLines
      ocrFullText = fusion.ocrLines.map(line => line.text).join('\n')
    }
    if (fusion.syntheticNodes.length > 0) {
      if (scopedUiTree !== undefined) {
        scopedUiTree = {
          ...scopedUiTree,
          elements: fusion.fusedElements,
        }
      } else if (includeUiTree === true) {
        scopedUiTree = {
          windowTitle: scopedActiveWindow?.title ?? targetLabel,
          processName: scopedActiveWindow?.processName ?? '',
          pid: scopedActiveWindow?.id ?? 0,
          ...(scopedActiveWindow?.windowId === undefined ? {} : { windowId: scopedActiveWindow.windowId }),
          coordinateSpace: 'screen',
          truncated: false,
          visitedCount: fusion.syntheticNodes.length,
          elapsedMs: 0,
          elements: fusion.syntheticNodes,
        }
      }
    }
    if (capabilityNotice === undefined && fusion.capabilityNotice !== undefined) {
      capabilityNotice = fusion.capabilityNotice
    }
  }

  return {
    ...(scopedUiTree === undefined ? {} : { scopedUiTree }),
    ...(ocrLines === undefined ? {} : { ocrLines }),
    ...(ocrFullText === undefined ? {} : { ocrFullText }),
    ...(capabilityNotice === undefined ? {} : { capabilityNotice }),
  }
}

/**
 * Deduplicate identical frames via pre-signature + SHA-256, persist new screenshots to attachment storage,
 * and refresh `captureStore` screenshot and target geometry caches.
 * @param options - Capture store, attachment context, inspection frame, and cache flags.
 * @returns Persisted attachment metadata, deduplication flags, and active `CaptureGeometry`.
 */
export async function dedupAndPersistScreenshot(options: {
  readonly ctx: Context
  readonly states: ObservationStateRegistry
  readonly captureStore: ObservationCaptureStore
  readonly sessionId: SessionId
  readonly targetKey: string
  readonly expectedGeneration: number
  readonly includeScreenshot: boolean | undefined
  readonly imageCapable: boolean
  readonly persistScreenshot: boolean
  readonly somAnnotatedActive: boolean
  readonly inspection: ScreenInspectionResult
  readonly signal: AbortSignal
}): Promise<{
  readonly screenshotRef?: ImageAttachmentRef
  readonly screenshotOmittedReason?: string
  readonly screenshotUnchanged: boolean
  readonly reusedAttachmentId?: string
  readonly activeGeometry?: CaptureGeometry
}> {
  const {
    ctx,
    states,
    captureStore,
    sessionId,
    targetKey,
    expectedGeneration,
    includeScreenshot,
    imageCapable,
    persistScreenshot,
    somAnnotatedActive,
    inspection,
    signal,
  } = options

  let screenshotRef: ImageAttachmentRef | undefined
  let screenshotOmittedReason: string | undefined
  let screenshotUnchanged = false
  let reusedAttachmentId: string | undefined

  if (inspection.screenshotPng !== undefined && inspection.screenshotPng.byteLength > 0) {
    const prevShot = captureStore.getLastScreenshot(sessionId)
    const cheapSignature = computeCheapImageSignature(inspection.screenshotPng)
    const canCheckDuplicate =
      persistScreenshot
      && includeScreenshot !== false
      && imageCapable
      && inspection.screenshotPng.byteLength >= 33
      && prevShot !== undefined
      && prevShot.attachmentId !== undefined
      && Boolean(prevShot.somAnnotated) === somAnnotatedActive
      && prevShot.png.byteLength === inspection.screenshotPng.byteLength
      && prevShot.cheapSignature === cheapSignature

    let frameSha256: string | undefined
    let isDuplicateFrame = false
    if (canCheckDuplicate) {
      const prevSha = prevShot.sha256 ?? createHash('sha256').update(prevShot.png).digest('hex')
      prevShot.sha256 = prevSha
      frameSha256 = createHash('sha256').update(inspection.screenshotPng).digest('hex')
      isDuplicateFrame = prevSha === frameSha256
    }

    if (isDuplicateFrame && prevShot?.attachmentId !== undefined) {
      screenshotUnchanged = true
      reusedAttachmentId = prevShot.attachmentId
      captureStore.setLastScreenshot(sessionId, {
        png: inspection.screenshotPng,
        cheapSignature,
        ...(frameSha256 === undefined ? {} : { sha256: frameSha256 }),
        somAnnotated: somAnnotatedActive,
        attachmentId: reusedAttachmentId,
        expiresAt: Date.now() + SCREENSHOT_CACHE_TTL_MS,
        ...(inspection.captureGeometry === undefined ? {} : { geometry: inspection.captureGeometry }),
      })
    } else {
      if (includeScreenshot !== false) {
        if (!imageCapable) {
          screenshotOmittedReason = 'model_not_image_capable'
        } else if (persistScreenshot) {
          const outcome = await tryPersistScreenshot(
            ctx,
            states,
            inspection.screenshotPng,
            sessionId,
            expectedGeneration,
            signal,
          )
          screenshotRef = outcome.ref
          screenshotOmittedReason = outcome.omittedReason
        }
      }
      captureStore.setLastScreenshot(sessionId, {
        png: inspection.screenshotPng,
        cheapSignature,
        ...(frameSha256 === undefined ? {} : { sha256: frameSha256 }),
        somAnnotated: somAnnotatedActive,
        ...(screenshotRef === undefined ? {} : { attachmentId: screenshotRef.attachmentId }),
        expiresAt: Date.now() + SCREENSHOT_CACHE_TTL_MS,
        ...(inspection.captureGeometry === undefined ? {} : { geometry: inspection.captureGeometry }),
      })
    }
  }

  let activeGeometry: CaptureGeometry | undefined
  if (includeScreenshot === false) {
    captureStore.deleteTargetGeometry(sessionId, targetKey)
  } else if (
    inspection.captureGeometry !== undefined
    && (screenshotRef !== undefined || screenshotUnchanged || !persistScreenshot || inspection.screenshotPng === undefined)
    && screenshotOmittedReason === undefined
  ) {
    activeGeometry = inspection.captureGeometry
    captureStore.setTargetGeometry(sessionId, targetKey, activeGeometry)
  } else {
    captureStore.deleteTargetGeometry(sessionId, targetKey)
  }

  return {
    ...(screenshotRef === undefined ? {} : { screenshotRef }),
    ...(screenshotOmittedReason === undefined ? {} : { screenshotOmittedReason }),
    screenshotUnchanged,
    ...(reusedAttachmentId === undefined ? {} : { reusedAttachmentId }),
    ...(activeGeometry === undefined ? {} : { activeGeometry }),
  }
}

/**
 * Resolve source coordinates and base {@link CaptureGeometry} for `zoomRegion`, mapping nested `from_zoom` rectangles
 * back into the parent screenshot coordinate space when available.
 * @param captureStore - Session capture cache store.
 * @param sessionId - Root session identity.
 * @param targetKey - Normalized target key.
 * @param input - Caller zoom coordinates and `fromZoom` flag.
 * @returns Resolved `x1`, `y1`, `x2`, `y2`, and optional `sourceGeometry`.
 */
export function resolveZoomSourceCoords(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  targetKey: string,
  input: {
    readonly x1: number
    readonly y1: number
    readonly x2: number
    readonly y2: number
    readonly fromZoom?: boolean
  },
): {
  readonly x1: number
  readonly y1: number
  readonly x2: number
  readonly y2: number
  readonly sourceGeometry?: CaptureGeometry
} {
  const prevZoomGeom = input.fromZoom === true
    ? captureStore.getZoomGeometry(sessionId, targetKey)
    : undefined
  const screenGeom = captureStore.getGeometry(sessionId, targetKey)
  let reqX1 = input.x1
  let reqY1 = input.y1
  let reqX2 = input.x2
  let reqY2 = input.y2
  let sourceGeometry = screenGeom
  if (prevZoomGeom !== undefined) {
    if (screenGeom !== undefined && screenGeom.cropWidth >= 1 && screenGeom.cropHeight >= 1) {
      const p1 = mapImageCoordsToScreen(input.x1, input.y1, prevZoomGeom)
      const p2 = mapImageCoordsToScreen(input.x2, input.y2, prevZoomGeom)
      const invScaleX = screenGeom.outputWidth / screenGeom.cropWidth
      const invScaleY = screenGeom.outputHeight / screenGeom.cropHeight
      reqX1 = Math.max(0, Math.min(screenGeom.outputWidth, (p1.x - screenGeom.captureLeft) * invScaleX))
      reqY1 = Math.max(0, Math.min(screenGeom.outputHeight, (p1.y - screenGeom.captureTop) * invScaleY))
      reqX2 = Math.max(0, Math.min(screenGeom.outputWidth, (p2.x - screenGeom.captureLeft) * invScaleX))
      reqY2 = Math.max(0, Math.min(screenGeom.outputHeight, (p2.y - screenGeom.captureTop) * invScaleY))
      sourceGeometry = screenGeom
    } else {
      sourceGeometry = prevZoomGeom
    }
  }
  return {
    x1: reqX1,
    y1: reqY1,
    x2: reqX2,
    y2: reqY2,
    ...(sourceGeometry === undefined ? {} : { sourceGeometry }),
  }
}

/**
 * Process a cropped zoom PNG through optional Vision Grounder, attachment persistence (or local OCR fallback),
 * and update the session screenshot cache.
 * @param options - Context, agent, caches, optional grounder/OCR providers, and zoom crop outputs.
 * @returns Optional persisted screenshot reference, OCR lines, and Vision Grounder result.
 */
export async function processZoomMedia(options: {
  readonly ctx: Context
  readonly agent: Agent
  readonly states: ObservationStateRegistry
  readonly captureStore: ObservationCaptureStore
  readonly sessionId: SessionId
  readonly expectedGeneration: number
  readonly input: {
    readonly x1: number
    readonly y1: number
    readonly x2: number
    readonly y2: number
    readonly description?: string
    readonly query?: string
    readonly persistScreenshot?: boolean
  }
  readonly screenshotPng: Uint8Array | undefined
  readonly captureGeometry: CaptureGeometry | undefined
  readonly grounderProvider: VisionGrounderProvider | undefined
  readonly ocrProvider: OcrProvider | undefined
  readonly signal: AbortSignal
}): Promise<{
  readonly screenshotRef?: ImageAttachmentRef
  readonly ocrLines?: readonly OcrTextLine[]
  readonly grounded?: VisionGrounderResult
}> {
  const {
    ctx,
    agent,
    states,
    captureStore,
    sessionId,
    expectedGeneration,
    input,
    screenshotPng,
    captureGeometry,
    grounderProvider,
    ocrProvider,
    signal,
  } = options

  let screenshotRef: ImageAttachmentRef | undefined
  let ocrLines: readonly OcrTextLine[] | undefined
  let grounded: VisionGrounderResult | undefined
  const groundingInstruction = (input.description ?? input.query)?.trim()

  if (screenshotPng !== undefined && screenshotPng.byteLength > 0) {
    if (groundingInstruction !== undefined && groundingInstruction.length > 0 && grounderProvider?.isConfigured() === true) {
      grounded = await grounderProvider.locate(
        {
          pngBytes: screenshotPng,
          instruction: groundingInstruction,
          fromZoom: {
            x: input.x1,
            y: input.y1,
            w: Math.max(1, input.x2 - input.x1),
            h: Math.max(1, input.y2 - input.y1),
          },
        },
        signal,
      )
    }
    const groundedConfident = grounded?.ok === true && (grounded.confidence ?? 1) >= 0.8
    const imageCapable = await isModelImageCapable(ctx, agent, signal)
    if (imageCapable) {
      if (input.persistScreenshot !== false && !groundedConfident) {
        const outcome = await tryPersistScreenshot(
          ctx,
          states,
          screenshotPng,
          sessionId,
          expectedGeneration,
          signal,
        )
        screenshotRef = outcome.ref
      }
    } else if (ocrProvider !== undefined) {
      const ocrOut = await ocrProvider.recognizePng(screenshotPng, signal).catch(() => undefined)
      if (ocrOut?.ok) ocrLines = ocrOut.lines
    }
    captureStore.setLastScreenshot(sessionId, {
      png: screenshotPng,
      cheapSignature: computeCheapImageSignature(screenshotPng),
      ...(screenshotRef === undefined ? {} : { attachmentId: screenshotRef.attachmentId }),
      expiresAt: Date.now() + SCREENSHOT_CACHE_TTL_MS,
      ...(captureGeometry === undefined ? {} : { geometry: captureGeometry }),
    })
  }

  return {
    ...(screenshotRef === undefined ? {} : { screenshotRef }),
    ...(ocrLines === undefined ? {} : { ocrLines }),
    ...(grounded === undefined ? {} : { grounded }),
  }
}
