/**
 * Hindsight 4th-network 0-LLM Bayesian evolving belief engine.
 *
 * Separates hard world facts from confidence-scored evolving beliefs with
 * supporting/refuting evidence counts and counterexample applicability
 * conditions — preventing single-turn guesses from calcifying into permanent
 * memory pollution while operating in <0.1ms with zero LLM calls.
 *
 * Strictly acyclic leaf module: depends only on `./evolution.ts` and `./types.ts`.
 * @module @deepseek-ai/dsh-avenlo-memory/belief-engine
 */

import { refuseSecrets } from './evolution.ts'
import type { MemoryBeliefState, MemoryKind, MemoryTrustTier } from './types.ts'

/** Neutral Beta prior alpha parameter (`Beta(2, 2)` -> neutral mean `0.50`). */
export const BELIEF_PRIOR_ALPHA = 2

/** Neutral Beta prior beta parameter (`Beta(2, 2)` -> neutral mean `0.50`). */
export const BELIEF_PRIOR_BETA = 2

/** Lower bound for posterior belief confidence. */
export const BELIEF_MIN_CONFIDENCE = 0.05

/** Upper bound for posterior belief confidence. */
export const BELIEF_MAX_CONFIDENCE = 0.99

/** Maximum stored applicability conditions per belief record. */
export const BELIEF_MAX_CONDITIONS = 6

/** Maximum UTF-8 bytes per individual belief condition clause. */
export const BELIEF_MAX_CONDITION_BYTES = 120

/** Refuted-belief reverify threshold: confidence below this with `>= 3` refutations flags re-verification. */
export const BELIEF_REVERIFY_CONFIDENCE_THRESHOLD = 0.28

/**
 * Compute Beta-Binomial posterior confidence in `[0.05, 0.99]` from supporting and refuting evidence.
 * @param supportingEvidence - cumulative non-negative supporting weight.
 * @param refutingEvidence - cumulative non-negative refuting weight.
 * @param priorAlpha - optional Beta prior alpha (default `2`).
 * @param priorBeta - optional Beta prior beta (default `2`).
 * @returns bounded posterior confidence rounded to 4 decimal places.
 */
export function computeBeliefConfidence(
  supportingEvidence: number,
  refutingEvidence: number,
  priorAlpha = BELIEF_PRIOR_ALPHA,
  priorBeta = BELIEF_PRIOR_BETA,
): number {
  const safeSupport = Number.isFinite(supportingEvidence) && supportingEvidence > 0 ? supportingEvidence : 0
  const safeRefute = Number.isFinite(refutingEvidence) && refutingEvidence > 0 ? refutingEvidence : 0
  const alpha = Number.isFinite(priorAlpha) && priorAlpha > 0 ? priorAlpha : BELIEF_PRIOR_ALPHA
  const beta = Number.isFinite(priorBeta) && priorBeta > 0 ? priorBeta : BELIEF_PRIOR_BETA
  const raw = (alpha + safeSupport) / (alpha + beta + safeSupport + safeRefute)
  const clamped = Math.max(BELIEF_MIN_CONFIDENCE, Math.min(BELIEF_MAX_CONFIDENCE, raw))
  return Math.round(clamped * 10_000) / 10_000
}

function sanitizeBeliefCondition(raw: string): string | undefined {
  const collapsed = raw
    .replaceAll(/<\/?[\w:-]+[^>]*>/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim()
  if (collapsed.length < 2) return undefined
  let bounded = collapsed
  while (Buffer.byteLength(bounded, 'utf8') > BELIEF_MAX_CONDITION_BYTES && bounded.length > 1) {
    bounded = bounded.slice(0, -1).trimEnd()
  }
  if (bounded.length < 2) return undefined
  try {
    refuseSecrets(bounded)
  } catch {
    return undefined
  }
  return bounded
}

/**
 * Create an initial trust-calibrated {@link MemoryBeliefState} for newly distilled or inferred memories.
 * - `T0_OWNER` / confirmed `feedback` start higher (`0.7143`, 3 supporting evidence units).
 * - `T2_CONSOLIDATED` / autonomous `pitfall`/`experience` start tentative (`0.60`, 1 supporting unit).
 * - `T3_UNTRUSTED` starts cautious (`0.40`, 1 refuting skepticism unit).
 * @param params - trust tier, kind, optional initial applicability conditions, and ISO timestamp.
 * @returns calibrated initial belief state.
 */
export function createInitialBeliefState(params: {
  readonly trustTier?: MemoryTrustTier | undefined
  readonly kind?: MemoryKind | undefined
  readonly conditions?: readonly string[] | undefined
  readonly nowIso?: string | undefined
} = {}): MemoryBeliefState {
  let supportingEvidence = 1
  let refutingEvidence = 0
  if (params.trustTier === 'T0_OWNER') {
    supportingEvidence = 3
  } else if (params.trustTier === 'T1_CONFIRMED') {
    supportingEvidence = params.kind === 'feedback' || params.kind === 'decision' ? 2.5 : 2
  } else if (params.trustTier === 'T3_UNTRUSTED') {
    supportingEvidence = 0
    refutingEvidence = 1
  }
  const cleanConditions: string[] = []
  const seen = new Set<string>()
  for (const item of params.conditions ?? []) {
    const clean = sanitizeBeliefCondition(item)
    if (clean === undefined || seen.has(clean.toLowerCase())) continue
    seen.add(clean.toLowerCase())
    cleanConditions.push(clean)
    if (cleanConditions.length >= BELIEF_MAX_CONDITIONS) break
  }
  return {
    confidence: computeBeliefConfidence(supportingEvidence, refutingEvidence),
    supportingEvidence,
    refutingEvidence,
    ...(cleanConditions.length > 0 ? { conditions: cleanConditions } : {}),
    ...(params.nowIso !== undefined ? { updatedAt: params.nowIso } : {}),
  }
}

/** Transition kind for updating an evolving belief state. */
export type BeliefUpdateOutcome = 'support' | 'refute' | 'condition_split'

/**
 * Purely evolve a {@link MemoryBeliefState} given a verified supporting turn, a refutation,
 * or a counterexample condition split (refining applicability instead of blindly overwriting).
 * @param prev - prior belief state (defaults to neutral `0.50` prior if omitted).
 * @param outcome - Bayesian update direction (`support`, `refute`, or `condition_split`).
 * @param options - optional evidence weight, counterexample condition text, and ISO timestamp.
 * @returns immutable next {@link MemoryBeliefState}.
 */
export function updateBeliefState(
  prev: MemoryBeliefState | undefined,
  outcome: BeliefUpdateOutcome,
  options: {
    readonly weight?: number | undefined
    readonly condition?: string | undefined
    readonly nowIso?: string | undefined
  } = {},
): MemoryBeliefState {
  const baseSupport = prev?.supportingEvidence ?? 0
  const baseRefute = prev?.refutingEvidence ?? 0
  const rawWeight = options.weight
  const weight = rawWeight !== undefined && Number.isFinite(rawWeight) && rawWeight > 0
    ? Math.min(4, rawWeight)
    : outcome === 'condition_split' ? 0.5 : 1

  const nextSupport = outcome === 'support' ? Math.min(200, baseSupport + weight) : baseSupport
  const nextRefute = outcome === 'refute' || outcome === 'condition_split'
    ? Math.min(200, baseRefute + weight)
    : baseRefute

  const conditions = [...(prev?.conditions ?? [])]
  if (options.condition !== undefined) {
    const clean = sanitizeBeliefCondition(options.condition)
    if (clean !== undefined && !conditions.some(existing => existing.toLowerCase() === clean.toLowerCase())) {
      conditions.push(clean)
      while (conditions.length > BELIEF_MAX_CONDITIONS) conditions.shift()
    }
  }

  return {
    confidence: computeBeliefConfidence(nextSupport, nextRefute),
    supportingEvidence: Math.round(nextSupport * 100) / 100,
    refutingEvidence: Math.round(nextRefute * 100) / 100,
    ...(conditions.length > 0 ? { conditions } : {}),
    ...(options.nowIso !== undefined
      ? { updatedAt: options.nowIso }
      : prev?.updatedAt !== undefined ? { updatedAt: prev.updatedAt } : {}),
  }
}

/**
 * Map a {@link MemoryBeliefState} to a bounded recall ranking multiplier in `[0.65, 1.25]`.
 * Returns neutral `1.0` when `belief` is undefined or sits at neutral `0.50` confidence,
 * guaranteeing zero cold-start regression on records without belief metadata.
 * @param belief - optional belief state for a candidate record.
 * @returns bounded multiplier applied during recall scoring.
 */
export function computeBeliefRecallMultiplier(belief: MemoryBeliefState | undefined): number {
  if (belief === undefined || !Number.isFinite(belief.confidence)) return 1
  const c = Math.max(BELIEF_MIN_CONFIDENCE, Math.min(BELIEF_MAX_CONFIDENCE, belief.confidence))
  if (Math.abs(c - 0.5) < 0.005) return 1
  if (c > 0.5) {
    const t = (c - 0.5) / (BELIEF_MAX_CONFIDENCE - 0.5)
    return Math.round((1 + t * 0.25) * 10_000) / 10_000
  }
  const t = (0.5 - c) / (0.5 - BELIEF_MIN_CONFIDENCE)
  return Math.round((1 - t * 0.35) * 10_000) / 10_000
}

/**
 * Determine whether a belief has accumulated sufficient refuting evidence to warrant re-verification.
 * @param belief - optional belief state.
 * @returns `true` when confidence dropped below `0.28` with at least 3 refuting observations.
 */
export function isRefutedBeliefNeedingReverify(belief: MemoryBeliefState | undefined): boolean {
  if (belief === undefined) return false
  return belief.confidence < BELIEF_REVERIFY_CONFIDENCE_THRESHOLD && belief.refutingEvidence >= 3
}

/**
 * Format a compact human/model cue summarizing belief confidence and applicability conditions.
 * @param belief - optional belief state.
 * @returns concise cue string, or `undefined` when no belief state is present.
 */
export function formatBeliefConditionCue(belief: MemoryBeliefState | undefined): string | undefined {
  if (belief === undefined) return undefined
  const pct = Math.round(belief.confidence * 100)
  const condPart = belief.conditions !== undefined && belief.conditions.length > 0
    ? `; conditions: ${belief.conditions.join(' | ')}`
    : ''
  return `[belief confidence=${pct}% (+${belief.supportingEvidence}/-${belief.refutingEvidence})${condPart}]`
}
