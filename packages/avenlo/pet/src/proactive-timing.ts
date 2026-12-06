/**
 * Timing, natural jitter, hot-chat protection, and flow-compatible micro-pause
 * policy helpers for `ProactiveEngine`.
 */
import type { PetVibePreset } from './types.ts'

/** Milliseconds in one minute (`60_000`). */
export const MINUTE_MS = 60_000
/** Milliseconds in one hour (`3_600_000`). */
export const HOUR_MS = 60 * MINUTE_MS
/** Inactivity threshold (3 hours) before a gentle neglect poke is eligible. */
export const NEGLECTED_THRESHOLD_MS = 3 * HOUR_MS
/** Continuous late-night focus duration (40 minutes) before sleep nudges engage. */
export const LATE_NIGHT_GRIND_MS = 40 * MINUTE_MS
/** Post-interaction hot-chat window (90 seconds) suppressing unsolicited daytime check-ins. */
export const HOT_CHAT_WINDOW_MS = 90_000
/** Lower idle bound (3 seconds) defining active mid-keystroke typing hold-off. */
export const MICRO_PAUSE_MIN_IDLE_MS = 3_000
/** Upper idle bound (45 seconds) for presence-dependent moments. */
export const MICRO_PAUSE_MAX_IDLE_MS = 45_000

/** Cooldown and cadence thresholds associated with one `PetVibePreset`. */
export interface VibePolicy {
  readonly minGapMs: number
  readonly maxTierAPerDay: number
  readonly maxTierBPerDay: number
  /** Healthy daily ambient cap passed to host `AttentionGate` (focus-silent=0, quiet=4, normal=8, chatty=12). */
  readonly healthyDailyCap: number
  readonly kindCooldownMs: number
  readonly ambientCheckinIdleMs: number
}

/** Built-in proactive cadence policies indexed by `PetVibePreset`. */
export const VIBE_POLICIES: Readonly<Record<PetVibePreset, VibePolicy>> = {
  'focus-silent': {
    minGapMs: Number.POSITIVE_INFINITY,
    maxTierAPerDay: 0,
    maxTierBPerDay: 0,
    healthyDailyCap: 0,
    kindCooldownMs: Number.POSITIVE_INFINITY,
    ambientCheckinIdleMs: Number.POSITIVE_INFINITY,
  },
  'quiet-companion': {
    minGapMs: 30 * MINUTE_MS,
    maxTierAPerDay: Number.POSITIVE_INFINITY,
    maxTierBPerDay: Number.POSITIVE_INFINITY,
    healthyDailyCap: 4,
    kindCooldownMs: 2 * HOUR_MS,
    ambientCheckinIdleMs: 90 * MINUTE_MS,
  },
  'normal-buddy': {
    minGapMs: 12 * MINUTE_MS,
    maxTierAPerDay: Number.POSITIVE_INFINITY,
    maxTierBPerDay: Number.POSITIVE_INFINITY,
    healthyDailyCap: 8,
    kindCooldownMs: 45 * MINUTE_MS,
    ambientCheckinIdleMs: 30 * MINUTE_MS,
  },
  'chatty-clingy': {
    minGapMs: 5 * MINUTE_MS,
    maxTierAPerDay: Number.POSITIVE_INFINITY,
    maxTierBPerDay: Number.POSITIVE_INFINITY,
    healthyDailyCap: 12,
    kindCooldownMs: 20 * MINUTE_MS,
    ambientCheckinIdleMs: 10 * MINUTE_MS,
  },
}

/** Minimal desktop pulse timing slice consulted by micro-pause hold-off checks. */
export interface ProactivePulseTimingInput {
  readonly enabled: boolean
  readonly paused: boolean
  readonly idleMs: number
  readonly category: string
}

const SOFT_HOLD_OFF_MOMENTS = new Set([
  'ambient-checkin',
  'schedule-shift',
  'focus-to-video',
  'ide-terminal-stuck',
])

const PRESENCE_BOUND_MOMENTS = new Set([
  'focus-to-video',
  'ide-terminal-stuck',
])

/**
 * Apply +/-25% natural timing jitter so proactive triggers feel human rather than cron-like.
 * @param baseMs - Nominal interval in milliseconds.
 * @param rng - Random number generator returning `[0, 1)` (defaults to `Math.random`).
 * @returns Jittered interval in milliseconds (at least `MINUTE_MS` when finite).
 */
export function applyNaturalJitter(baseMs: number, rng: () => number = Math.random): number {
  if (!Number.isFinite(baseMs)) return baseMs
  const sample = rng()
  const unit = Number.isFinite(sample) ? Math.max(0, Math.min(1, sample)) : 0.5
  const factor = 0.75 + unit * 0.5
  return Math.max(MINUTE_MS, Math.round(baseMs * factor))
}

/**
 * Suppress unsolicited daytime check-ins while user is actively chatting within the 90s hot window.
 * @param nowMs - Current Unix timestamp in milliseconds.
 * @param lastUserInteractionAt - Timestamp of the most recent direct user interaction.
 * @returns `true` if `nowMs` falls within `HOT_CHAT_WINDOW_MS` of `lastUserInteractionAt`.
 */
export function isInHotChatWindow(nowMs: number, lastUserInteractionAt: number): boolean {
  const elapsed = Math.max(0, nowMs - lastUserInteractionAt)
  return elapsed < HOT_CHAT_WINDOW_MS
}

/**
 * Flow-compatible micro-pause gate:
 * defers soft interruptions when user is mid-keystroke (`idleMs < 3s`) without burning cooldown,
 * or when a moment relies on the user sitting right at the screen (`idleMs > 45s`).
 * Urgent late-night health nudges and AFK welcome-back are intentionally exempt.
 * @param moment - Proactive trigger moment identifier.
 * @param pulse - Optional current desktop pulse timing slice.
 * @returns `true` when the interruption should be held off.
 */
export function shouldHoldOffForActiveTyping(
  moment: string,
  pulse: ProactivePulseTimingInput | undefined,
): boolean {
  if (pulse === undefined || !pulse.enabled || !SOFT_HOLD_OFF_MOMENTS.has(moment)) {
    return false
  }
  const idleMs = Number.isFinite(pulse.idleMs) ? Math.max(0, pulse.idleMs) : 0
  if (idleMs < MICRO_PAUSE_MIN_IDLE_MS) return true
  if (PRESENCE_BOUND_MOMENTS.has(moment) && idleMs > MICRO_PAUSE_MAX_IDLE_MS) return true
  return false
}
