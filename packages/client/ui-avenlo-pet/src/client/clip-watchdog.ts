/** Shared non-looping video clip completion watchdog calculations for Electron and Web pet players. */

const DEFAULT_CLIP_WATCHDOG_MS = 25_000
const MIN_CLIP_WATCHDOG_MS = 4_000
const MAX_CLIP_WATCHDOG_MS = 60_000
const NEAR_CLIP_END_TOLERANCE_SEC = 0.35

/** Compute the bounded completion watchdog deadline (ms) for a non-looping video clip. */
export function computeClipWatchdogMs(durationSec: number | undefined): number {
  if (typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0) {
    return Math.max(MIN_CLIP_WATCHDOG_MS, Math.min(MAX_CLIP_WATCHDOG_MS, Math.ceil(durationSec * 1000) + 4_000))
  }
  return DEFAULT_CLIP_WATCHDOG_MS
}

/** Return `true` when a video element is ended or within 0.35s of its finite positive duration. */
export function isNearClipEnd(
  ended: boolean | undefined,
  durationSec: number | undefined,
  currentTimeSec: number | undefined,
): boolean {
  if (ended === true) return true
  return typeof durationSec === 'number'
    && Number.isFinite(durationSec)
    && durationSec > 0
    && typeof currentTimeSec === 'number'
    && Number.isFinite(currentTimeSec)
    && currentTimeSec >= durationSec - NEAR_CLIP_END_TOLERANCE_SEC
}
