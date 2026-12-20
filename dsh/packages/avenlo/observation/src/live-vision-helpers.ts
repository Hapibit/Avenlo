/**
 * Pure adaptive-interval, consent-target matching, and zero-wipe volatile RAM ring helpers
 * extracted from `live-vision-stream.ts` to keep hot-path streaming modular and below line ceilings.
 * @module @deepseek-ai/dsh-avenlo-observation/src/live-vision-helpers
 */

import { Buffer } from 'node:buffer'
import { WATCH_THUMB_BYTES } from './ambient-sense.ts'
import { normalizeObservationTarget } from './consent.ts'
import type { ObservationConsentManager } from './consent.ts'
import { parseScreenScope, parseWindowTargetSelector } from './screen-target.ts'
import type {
  ConsentTier,
  RawWatchThumbnailSample,
  WatchBufferedFrame,
} from './types.ts'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** Active live-vision polling interval in milliseconds when screen content is changing (~3.3 fps). */
export const LIVE_VISION_ACTIVE_INTERVAL_MS = 300

/** Relaxed live-vision polling interval ceiling in milliseconds after consecutive static ticks. */
export const LIVE_VISION_STATIC_INTERVAL_MS = 900

/** Normalized `64x36` luma MAD threshold triggering active-cadence keyframe capture. */
export const LIVE_VISION_MAD_CHANGE_THRESHOLD = 0.035

/** Maximum age in milliseconds before refreshing a volatile RAM keyframe even on a static screen. */
export const LIVE_VISION_KEYFRAME_MAX_AGE_MS = 1_500

/** Capacity of the per-session volatile RAM PNG ring buffer. */
export const LIVE_VISION_RING_CAPACITY = 2

/** Total volatile RAM byte cap per session ring buffer (`16 MiB`). */
export const LIVE_VISION_RING_MAX_BYTES = 16 * 1024 * 1024

/** Hard per-tick capture timeout ceiling in milliseconds (`<= 3000ms`). */
export const LIVE_VISION_TICK_TIMEOUT_MS = 3_000

/** Consecutive static ticks required to reach {@link LIVE_VISION_STATIC_INTERVAL_MS}. */
export const LIVE_VISION_STATIC_STEP_COUNT = 3

/** In-flight coalesced capture state keyed by target selector. */
export interface FrameCapture {
  readonly controller: AbortController
  readonly result: Promise<WatchBufferedFrame | undefined>
  waiters: number
}

/** Per-session live-vision streaming state and volatile RAM ring buffer. */
export interface LiveVisionSessionState {
  readonly captures: Map<string, FrameCapture>
  lifetime: AbortController
  readonly sessionId: SessionId
  active: boolean
  privacyPaused: boolean
  consecutiveStaticTicks: number
  currentIntervalMs: number
  epoch: number
  readonly frames: WatchBufferedFrame[]
  ringBytes: number
  previousThumb: { readonly target: string; readonly luma: Uint8Array } | undefined
  timer: ReturnType<typeof setTimeout> | undefined
  inFlight: AbortController | undefined
}

/**
 * Compute the adaptive live-vision polling delay in milliseconds (`ACTIVE_INTERVAL_MS` <-> `STATIC_INTERVAL_MS`).
 * Snaps immediately to `activeIntervalMs` when `consecutiveStaticTicks <= 0`, and steps smoothly up to
 * `staticIntervalMs` over {@link LIVE_VISION_STATIC_STEP_COUNT} consecutive static ticks.
 * @param activeIntervalMs - Active polling interval in ms (default `300`).
 * @param staticIntervalMs - Static polling ceiling in ms (default `900`).
 * @param consecutiveStaticTicks - Count of consecutive static ticks (`MAD < 0.035`).
 * @returns Effective polling delay in milliseconds.
 */
export function computeLiveVisionIntervalMs(
  activeIntervalMs: number,
  staticIntervalMs: number,
  consecutiveStaticTicks: number,
): number {
  const active = Number.isFinite(activeIntervalMs) && activeIntervalMs > 0
    ? Math.max(1, Math.trunc(activeIntervalMs))
    : LIVE_VISION_ACTIVE_INTERVAL_MS
  const ceiling = Number.isFinite(staticIntervalMs) && staticIntervalMs >= active
    ? Math.trunc(staticIntervalMs)
    : Math.max(active, LIVE_VISION_STATIC_INTERVAL_MS)
  const ticks = Number.isFinite(consecutiveStaticTicks) && consecutiveStaticTicks > 0
    ? Math.trunc(consecutiveStaticTicks)
    : 0
  if (ticks <= 0) return active
  if (ticks >= LIVE_VISION_STATIC_STEP_COUNT) return ceiling
  return Math.round(active + ((ceiling - active) * ticks) / LIVE_VISION_STATIC_STEP_COUNT)
}

function hasTierVisionConsent(
  consent: ObservationConsentManager,
  sessionId: SessionId,
  tier: ConsentTier,
  target: string | undefined,
): boolean {
  const activeTargets = consent.activeTargets(sessionId, tier)
  if (target === undefined) {
    return activeTargets.length > 0
  }
  try {
    const normalized = normalizeObservationTarget(target)
    const screen = parseScreenScope(normalized.label)
    const lookupLabel = screen !== undefined ? screen.label : normalized.label
    if (consent.hasSessionGrant(sessionId, tier, lookupLabel)) {
      return true
    }
    return activeTargets.some(active => normalizeObservationTarget(active).key === normalized.key)
  } catch {
    return false
  }
}

/**
 * Check whether `sessionId` currently holds active live-vision consent (either Tier-1 `observe` or
 * Tier-2 `control`) for `target`, strictly preserving target isolation across windows and displays.
 * @param consent - Per-session two-tier consent manager.
 * @param sessionId - Root session identifier.
 * @param target - Optional specific target selector; when omitted, checks whether any observe/control consent is active.
 * @returns `true` when live vision is authorized for the requested scope.
 */
export function hasSessionVisionConsent(
  consent: ObservationConsentManager,
  sessionId: SessionId,
  target?: string,
): boolean {
  return (
    hasTierVisionConsent(consent, sessionId, 'observe', target)
    || hasTierVisionConsent(consent, sessionId, 'control', target)
  )
}

/** Check whether a target selector addresses a specific window rather than a screen/monitor scope. */
export function isWindowTarget(target: string): boolean {
  try {
    return parseScreenScope(target) === undefined && parseWindowTargetSelector(target).kind !== 'monitor'
  } catch {
    return false
  }
}

/**
 * Prefer a specifically authorized window to a screen. Screen fallbacks are local only.
 * @param consent - Per-session two-tier consent manager.
 * @param sessionId - Root session identifier.
 * @returns Prioritized consented target label, or `undefined` when the session holds no active consent.
 */
export function resolveSessionVisionTarget(
  consent: Pick<ObservationConsentManager, 'activeTargets'>,
  sessionId: SessionId,
): string | undefined {
  const controlTargets = consent.activeTargets(sessionId, 'control')
  const observeTargets = consent.activeTargets(sessionId, 'observe')
  return controlTargets.findLast(isWindowTarget) ?? observeTargets.findLast(isWindowTarget)
    ?? controlTargets[0] ?? observeTargets[0]
}

/** Compare two target selectors after canonical target normalization. */
export function targetsMatch(frameTarget: string, requestedTarget: string): boolean {
  if (frameTarget === requestedTarget) return true
  try {
    return normalizeObservationTarget(frameTarget).key === normalizeObservationTarget(requestedTarget).key
  } catch {
    return false
  }
}

/** Return an isolated copy of a buffered frame so external callers cannot mutate ring memory. */
export function copyWatchFrame(frame: WatchBufferedFrame): WatchBufferedFrame {
  return { ...frame, pngBytes: frame.pngBytes.slice() }
}

/** Fast byte-for-byte equality check backed by native `Buffer.compare`. */
export function arePngBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left === right || (left.byteLength === right.byteLength && Buffer.compare(left, right) === 0)
}

/** Zero-wipe all buffered PNGs, luma thumbnails, and abort in-flight capture controllers for a session. */
export function wipeLiveVisionStateBuffers(state: LiveVisionSessionState): void {
  state.epoch += 1
  state.lifetime.abort()
  state.lifetime = new AbortController()
  for (const capture of state.captures.values()) capture.controller.abort()
  state.captures.clear()
  for (const frame of state.frames) {
    frame.pngBytes.fill(0)
  }
  state.frames.length = 0
  state.ringBytes = 0
  if (state.previousThumb !== undefined) {
    state.previousThumb.luma.fill(0)
    state.previousThumb = undefined
  }
}

/**
 * Push a frame into the bounded volatile RAM ring, evicting and zero-wiping older buffers
 * only once no remaining ring entry aliases the evicted backing buffer.
 */
export function pushWatchFrameToRing(
  state: LiveVisionSessionState,
  frame: WatchBufferedFrame,
  maxRingBytes: number,
): boolean {
  if (frame.pngBytes.byteLength > maxRingBytes) {
    if (!state.frames.some(existing => existing.pngBytes === frame.pngBytes)) {
      frame.pngBytes.fill(0)
    }
    return false
  }
  while (
    state.frames.length > 0
    && (state.frames.length >= LIVE_VISION_RING_CAPACITY || state.ringBytes + frame.pngBytes.byteLength > maxRingBytes)
  ) {
    const evicted = state.frames.shift()
    if (evicted !== undefined) {
      state.ringBytes = Math.max(0, state.ringBytes - evicted.pngBytes.byteLength)
      const stillReferenced = evicted.pngBytes === frame.pngBytes
        || state.frames.some(remaining => remaining.pngBytes === evicted.pngBytes)
      if (!stillReferenced) {
        evicted.pngBytes.fill(0)
      }
    }
  }
  state.frames.push(frame)
  state.ringBytes += frame.pngBytes.byteLength
  return true
}

/** Keep a private `64x36` luma buffer, avoiding per-tick allocation for a stable target. */
export function retainSessionLuma(state: LiveVisionSessionState, sample: RawWatchThumbnailSample): void {
  if (sample.luma64x36.byteLength !== WATCH_THUMB_BYTES) return
  if (state.previousThumb?.target === sample.target) {
    state.previousThumb.luma.set(sample.luma64x36)
  } else {
    state.previousThumb?.luma.fill(0)
    state.previousThumb = { target: sample.target, luma: new Uint8Array(sample.luma64x36) }
  }
}
