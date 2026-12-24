/**
 * Single owner for atomic `(screenshot, geometry, ocr)` frame commits and verified reads
 * in `@deepseek-ai/dsh-avenlo-observation`.
 *
 * All production code outside `capture-store.ts` MUST commit frames via {@link commitAtomicFrame},
 * patch late OCR via {@link attachFrameOcr}, patch SHA-256 digests via {@link patchFrameSha256},
 * and persist zoom preview frames via {@link commitZoomPreviewFrame}.
 * @module @deepseek-ai/dsh-avenlo-observation/src/frame-snapshot
 */
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { sameCaptureGeometry } from './capture-geometry-utils.ts'
import {
  SCREENSHOT_CACHE_TTL_MS,
  type CachedScreenshotEntry,
  type ObservationCaptureStore,
} from './capture-store.ts'
import { normalizeObservationTarget } from './consent.ts'
import { pickDefined } from './internal-utils.ts'
import { parseScreenScope } from './screen-target.ts'
import type { CaptureGeometry } from './types.ts'

/** Default freshness window in milliseconds for reusing a verified standard-resolution frame. */
export const DEFAULT_FRESH_FRAME_AGE_MS = 1_500

/** Verified standard-resolution frame paired with its exact {@link CaptureGeometry} and monotonic timestamp. */
export interface FreshStandardFrame {
  readonly image: ImageAttachmentRef
  readonly geometry: CaptureGeometry
  readonly at: number
}

/** Input payload for committing target geometry and its matching screenshot entry together. */
export interface AtomicFrameCommitInput {
  readonly targetKey: string
  readonly geometry: CaptureGeometry | undefined
  readonly deleteGeometryWhenMissing?: boolean
  readonly png?: Uint8Array | undefined
  readonly previous?: CachedScreenshotEntry | undefined
  readonly sha256?: string | undefined
  readonly localOcr?: CachedScreenshotEntry['localOcr']
  readonly fused?: CachedScreenshotEntry['fused']
  readonly somAnnotated?: boolean | undefined
  readonly attachmentId?: string | undefined
  readonly attachmentSize?: CachedScreenshotEntry['attachmentSize']
  readonly screenshotGeometry?: CaptureGeometry | undefined
  readonly skipScreenshotIfMatched?: boolean
}

const frameTokens = new WeakMap<CachedScreenshotEntry, symbol>()

function stampFrameToken(entry: CachedScreenshotEntry, token: symbol): void {
  frameTokens.set(entry, token)
}

/** Return `true` when `current` belongs to the exact same capture frame as `expected` (surviving `patchFrameSha256`). */
export function isSameFrameEntry(current: CachedScreenshotEntry | undefined, expected: CachedScreenshotEntry): boolean {
  if (current === undefined) return false
  if (current === expected) return true
  const expectedToken = frameTokens.get(expected)
  return expectedToken !== undefined && frameTokens.get(current) === expectedToken
}

function writeLastScreenshotWithToken(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  entry: CachedScreenshotEntry,
  token: symbol,
): void {
  captureStore.setLastScreenshot(sessionId, entry)
  const stored = captureStore.getLastScreenshot(sessionId)
  if (stored !== undefined) stampFrameToken(stored, token)
}

function writeScreenshotEntry(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  png: Uint8Array,
  options: {
    readonly targetKey?: string
    readonly sha256?: string | undefined
    readonly localOcr?: CachedScreenshotEntry['localOcr']
    readonly fused?: CachedScreenshotEntry['fused']
    readonly previous?: CachedScreenshotEntry | undefined
    readonly somAnnotated?: boolean | undefined
    readonly attachmentId?: string | undefined
    readonly attachmentSize?: CachedScreenshotEntry['attachmentSize']
    readonly geometry?: CaptureGeometry | undefined
  },
): void {
  const { previous, ...metadata } = options
  const stillOwned = previous !== undefined && captureStore.getLastScreenshot(sessionId) === previous
  const reused = metadata.attachmentId && previous?.attachmentId === metadata.attachmentId
    ? previous.attachmentSize
    : undefined
  const attachmentSize = metadata.attachmentSize ?? reused
  const sha256 = metadata.sha256 ?? (stillOwned ? previous.sha256 : undefined)
  const nextEntry: CachedScreenshotEntry = {
    png: stillOwned ? previous.png : png,
    ...pickDefined({ ...metadata, attachmentSize, sha256 }),
    expiresAt: Date.now() + SCREENSHOT_CACHE_TTL_MS,
  }
  const prevToken = stillOwned ? frameTokens.get(previous) : undefined
  writeLastScreenshotWithToken(captureStore, sessionId, nextEntry, prevToken ?? Symbol('frame'))
}

/**
 * Atomically commit a target's {@link CaptureGeometry} and optional matching screenshot frame
 * so geometry and raster/OCR metadata can never drift across separate call sites.
 */
export function commitAtomicFrame(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  input: AtomicFrameCommitInput,
): void {
  if (input.geometry !== undefined) {
    captureStore.setTargetGeometry(sessionId, input.targetKey, input.geometry)
  } else if (input.deleteGeometryWhenMissing !== false) {
    captureStore.deleteTargetGeometry(sessionId, input.targetKey)
  }
  if (input.png === undefined || input.png.byteLength === 0) return
  if (input.skipScreenshotIfMatched && captureStore.matchScreenshot(sessionId, input.targetKey, input.png)) return
  writeScreenshotEntry(captureStore, sessionId, input.png, {
    previous: input.previous,
    targetKey: input.targetKey,
    sha256: input.sha256,
    localOcr: input.localOcr,
    fused: input.fused,
    somAnnotated: input.somAnnotated,
    attachmentId: input.attachmentId,
    attachmentSize: input.attachmentSize,
    geometry: input.screenshotGeometry ?? input.geometry,
  })
}

/**
 * Store a zoom-crop preview screenshot in the dedicated zoom cache without overwriting
 * the parent target's cached geometry or main full-frame `lastScreenshot`.
 */
export function commitZoomPreviewFrame(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  png: Uint8Array,
  options: {
    readonly attachmentId?: string | undefined
    readonly attachmentSize?: CachedScreenshotEntry['attachmentSize']
    readonly geometry?: CaptureGeometry | undefined
  },
): void {
  if (png.byteLength === 0) return
  captureStore.setLastZoomScreenshot(sessionId, {
    png,
    ...pickDefined({
      attachmentId: options.attachmentId,
      attachmentSize: options.attachmentSize,
      geometry: options.geometry,
    }),
    expiresAt: Date.now() + SCREENSHOT_CACHE_TTL_MS,
  })
}

/**
 * Attach late background OCR results only when `expectedShot` is still the exact active frame.
 * Returns `true` when applied, or `false` when superseded by a newer frame or invalidation.
 */
export function attachFrameOcr(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  expectedShot: CachedScreenshotEntry,
  alignedOcr: NonNullable<CachedScreenshotEntry['localOcr']>,
): boolean {
  const current = captureStore.getLastScreenshot(sessionId)
  if (!isSameFrameEntry(current, expectedShot) || current === undefined) return false
  const nextEntry: CachedScreenshotEntry = {
    ...current,
    localOcr: alignedOcr,
    expiresAt: Date.now() + SCREENSHOT_CACHE_TTL_MS,
  }
  const token = frameTokens.get(current) ?? Symbol('frame')
  writeLastScreenshotWithToken(captureStore, sessionId, nextEntry, token)
  return true
}

/**
 * Cache a computed SHA-256 digest on `expectedShot` only when it is still the exact active frame.
 * Preserves the frame token so in-flight background OCR can still attach to the same capture.
 * Returns `true` when applied, or `false` when superseded.
 */
export function patchFrameSha256(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  expectedShot: CachedScreenshotEntry,
  sha256: string,
): boolean {
  const current = captureStore.getLastScreenshot(sessionId)
  if (!isSameFrameEntry(current, expectedShot) || current === undefined) return false
  const nextEntry: CachedScreenshotEntry = { ...current, sha256 }
  const token = frameTokens.get(current) ?? Symbol('frame')
  writeLastScreenshotWithToken(captureStore, sessionId, nextEntry, token)
  return true
}

/**
 * Return `true` when `captureStore` currently holds a geometry and standard-resolution screenshot
 * entry consistent with `targetKey` and `attachmentId`.
 */
export function hasConsistentFrame(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  targetKey: string,
  attachmentId: string,
): boolean {
  const geometry = captureStore.getGeometry(sessionId, targetKey)
  const lastShot = captureStore.getLastScreenshot(sessionId)
  if (!geometry || !lastShot || lastShot.targetKey !== targetKey) return false
  const ref = lastShot.fused?.ref
  if (!ref || ref.attachmentId !== attachmentId) return false
  if (ref.width !== geometry.outputWidth || ref.height !== geometry.outputHeight) return false
  if (lastShot.geometry !== undefined && !sameCaptureGeometry(lastShot.geometry, geometry)) return false
  return true
}

/**
 * Reuse an already verified standard-resolution cached screenshot when fresher than `maxAgeMs`
 * for the exact authorized target, avoiding a redundant Round-1 capture round-trip (`0 ms`).
 */
export function getFreshStandardFrame(
  captureStore: ObservationCaptureStore,
  sessionId: SessionId,
  rawTarget: string,
  maxAgeMs = DEFAULT_FRESH_FRAME_AGE_MS,
): FreshStandardFrame | undefined {
  const targetKey = normalizeObservationTarget(rawTarget).key
  const isScreen = parseScreenScope(rawTarget) !== undefined
  const geometry = captureStore.getGeometry(sessionId, targetKey)
  const lastShot = captureStore.getLastScreenshot(sessionId)
  if (!geometry || (!isScreen && (!geometry.pid || !geometry.hwnd)) || !lastShot || lastShot.targetKey !== targetKey) {
    return undefined
  }
  if (lastShot.fused?.mode !== 'standard' && lastShot.fused?.mode !== 'budget') return undefined
  const image = lastShot.fused.ref
  if (image.width !== geometry.outputWidth || image.height !== geometry.outputHeight) return undefined
  if (lastShot.geometry !== undefined && !sameCaptureGeometry(lastShot.geometry, geometry)) return undefined
  const age = Date.now() - Date.parse(geometry.capturedAt)
  if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) return undefined
  return { image, geometry, at: performance.now() - age }
}
