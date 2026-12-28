/**
 * Timing, natural jitter, hot-chat protection, and flow-compatible micro-pause
 * policy helpers for `ProactiveEngine`.
 */
import { finiteNumber, isRecord, pickDefined } from './shared.ts'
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
const HOT_CHAT_WINDOW_MS = 90_000
/** Lower idle bound (3 seconds) defining active mid-keystroke typing hold-off. */
const MICRO_PAUSE_MIN_IDLE_MS = 3_000
/** Upper idle bound (45 seconds) for presence-dependent moments. */
const MICRO_PAUSE_MAX_IDLE_MS = 45_000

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

/** Optional relationship warmth & recent feedback cadence signal for modulating proactive spacing. */
export interface RelationshipCadenceSignal {
  readonly relationshipScore?: number
  readonly stageIndex?: number
  readonly recentDismissStreak?: number
  readonly recentPositiveCount?: number
}

const MIN_RELATIONSHIP_TIMING_FACTOR = 0.75
const MAX_RELATIONSHIP_TIMING_FACTOR = 2.0

function nonNegInt(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
}

/**
 * Compute a bounded `[0.75, 2.0]` proactive cadence multiplier from companion relationship warmth
 * and recent user feedback streaks. Returns `1.0` when `signal` is undefined or empty.
 * A score-only signal uses the companion stage thresholds. `tacit` and `soulmate` share a multiplier.
 * @param signal - Optional relationship score/stage and recent feedback counters.
 * @returns Bounded cadence multiplier (`< 1` warmer/closer, `> 1` wider/backed-off).
 */
export function computeRelationshipTimingFactor(signal?: RelationshipCadenceSignal): number {
  if (signal === undefined) return 1
  const score = finiteNumber(signal.relationshipScore)
  const stageIndex = finiteNumber(signal.stageIndex)
  const dismissStreak = nonNegInt(signal.recentDismissStreak)
  const positiveCount = nonNegInt(signal.recentPositiveCount)
  if (score === undefined && stageIndex === undefined && dismissStreak === 0 && positiveCount === 0) {
    return 1
  }
  let warmthBase = 1
  if (stageIndex !== undefined) {
    if (stageIndex >= 3 || (score !== undefined && score >= 90)) warmthBase = 0.82
    else if (stageIndex <= 0 || (score !== undefined && score < 20)) warmthBase = 1.15
    else if (stageIndex === 2 || (score !== undefined && score >= 45)) warmthBase = 0.9
    else warmthBase = 1
  } else if (score !== undefined) {
    if (score >= 70) warmthBase = 0.82
    else if (score >= 45) warmthBase = 0.9
    else if (score >= 20) warmthBase = 1
    else warmthBase = 1.15
  }
  const positiveDelta = -0.03 * Math.min(3, positiveCount)
  const dismissDelta = 0.25 * Math.min(4, dismissStreak)
  const raw = warmthBase + positiveDelta + dismissDelta
  const clamped = Math.max(MIN_RELATIONSHIP_TIMING_FACTOR, Math.min(MAX_RELATIONSHIP_TIMING_FACTOR, raw))
  return Math.round(clamped * 1000) / 1000
}

function scaleFiniteDurationMs(baseMs: number, factor: number): number {
  if (!Number.isFinite(baseMs)) return baseMs
  return Math.max(MINUTE_MS, Math.round(baseMs * factor))
}

/**
 * Scale finite proactive cooldown thresholds (`minGapMs`, `kindCooldownMs`, `ambientCheckinIdleMs`)
 * using {@link computeRelationshipTimingFactor} while keeping `Number.POSITIVE_INFINITY` (`focus-silent`)
 * strictly untouched.
 * @param policy - Base vibe policy from {@link VIBE_POLICIES}.
 * @param signal - Optional relationship warmth & feedback cadence signal.
 * @returns Modulated {@link VibePolicy}.
 */
export function scaleVibePolicyByRelationship(
  policy: VibePolicy,
  signal?: RelationshipCadenceSignal,
): VibePolicy {
  const factor = computeRelationshipTimingFactor(signal)
  if (factor === 1) return policy
  return {
    ...policy,
    minGapMs: scaleFiniteDurationMs(policy.minGapMs, factor),
    kindCooldownMs: scaleFiniteDurationMs(policy.kindCooldownMs, factor),
    ambientCheckinIdleMs: scaleFiniteDurationMs(policy.ambientCheckinIdleMs, factor),
  }
}

/**
 * Extract relationship score/stage fields from an unknown `companion.relationshipSummary()` return value
 * and combine them with tracked feedback streaks into a {@link RelationshipCadenceSignal}.
 * @param params - Raw companion summary object and local feedback counters.
 * @returns Non-empty {@link RelationshipCadenceSignal}, or `undefined` when no modulation signal exists.
 */
const CADENCE_STAGE_ID_TO_INDEX: Readonly<Record<string, number>> = {
  acquaintance: 0,
  warming: 1,
  partner: 2,
  tacit: 3,
  soulmate: 4,
}

export function buildRelationshipCadenceSignal(params: {
  readonly summary?: unknown
  readonly recentDismissStreak?: number
  readonly recentPositiveCount?: number
}): RelationshipCadenceSignal | undefined {
  const raw = isRecord(params.summary) ? params.summary : undefined
  const relationshipScore = finiteNumber(raw?.score)
  const rawStageId = typeof raw?.stageId === 'string' ? raw.stageId.trim().toLowerCase() : ''
  const stageIndex = finiteNumber(raw?.stageIndex)
    ?? (Object.hasOwn(CADENCE_STAGE_ID_TO_INDEX, rawStageId) ? CADENCE_STAGE_ID_TO_INDEX[rawStageId] : undefined)
  const dismiss = nonNegInt(params.recentDismissStreak)
  const positive = nonNegInt(params.recentPositiveCount)
  if (relationshipScore === undefined && stageIndex === undefined && dismiss === 0 && positive === 0) {
    return undefined
  }
  return pickDefined({
    relationshipScore,
    stageIndex,
    recentDismissStreak: dismiss > 0 ? dismiss : undefined,
    recentPositiveCount: positive > 0 ? positive : undefined,
  })
}
