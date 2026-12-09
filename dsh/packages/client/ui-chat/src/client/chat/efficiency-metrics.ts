/**
 * Pure KV-Cache tier classification and session efficiency calculations shared
 * by the composer UsagePill dialog and per-turn TurnUsagePanel.
 */

import type { SessionEfficiencyProjection } from '@deepseek-ai/dsh-session-stats/client'

/** Semantic visual tier for the KV-Cache progress bar and headline reading. */
export type CacheHitTier = 'high' | 'warming' | 'cold'

/** Derived session efficiency summary rendered in the UsagePill disclosure panel. */
export interface SessionEfficiencySummary {
  /** Semantic color tier derived from `cacheReadTokens / promptTokens`. */
  readonly cacheTier: CacheHitTier
  /**
   * Honest estimate of prompt-side input cost saved via prompt caching,
   * assuming standard 0.1x cache-read pricing (90% discount on cached input
   * tokens). Null when no positive savings exist.
   */
  readonly estimatedInputSavedPercent: number | null
  /** Cumulative heuristic tokens shadowed by pruning + summary compaction. */
  readonly contextTrimmedTokens: number
  /** Combined count of pruning + summary compaction operations. */
  readonly contextTrimmedOps: number
  /** Cumulative input-image occurrences offloaded to durable placeholders. */
  readonly offloadedImages: number
  /** Deferred tools (`deferLoading: true`) in the latest request header. */
  readonly deferredTools: number
  /** Total tools advertised in the latest request header. */
  readonly totalTools: number
  /** True when at least one real optimization figure is active and worth displaying. */
  readonly hasEfficiencyRows: boolean
}

const CACHE_READ_DISCOUNT_FACTOR = 0.9
const MAX_ESTIMATED_SAVINGS_PERCENT = 90
const HIGH_CACHE_HIT_THRESHOLD = 0.7

/**
 * Classify a cache-read ratio into a visual health tier.
 * @param cacheReadTokens - prompt tokens served from cache.
 * @param promptTokens - total billed prompt-side input tokens.
 * @returns `'high'` (>= 70%), `'warming'` (> 0%), or `'cold'` (0%).
 */
export function resolveCacheHitTier(cacheReadTokens: number, promptTokens: number): CacheHitTier {
  if (!Number.isFinite(cacheReadTokens) || !Number.isFinite(promptTokens) || promptTokens <= 0 || cacheReadTokens <= 0) {
    return 'cold'
  }
  return cacheReadTokens / promptTokens >= HIGH_CACHE_HIT_THRESHOLD ? 'high' : 'warming'
}

/**
 * Estimate percentage of prompt-side input cost avoided through prompt cache
 * reads under standard 90%-discount cache-read pricing.
 * @param cacheReadTokens - prompt tokens served from cache.
 * @param promptTokens - total billed prompt-side input tokens.
 * @returns integer percent in `[1, 90]`, or `null` when savings round to 0.
 */
export function estimatedCacheInputSavingsPercent(
  cacheReadTokens: number,
  promptTokens: number,
): number | null {
  if (!Number.isFinite(cacheReadTokens) || !Number.isFinite(promptTokens) || promptTokens <= 0 || cacheReadTokens <= 0) {
    return null
  }
  const clampedReads = Math.min(cacheReadTokens, promptTokens)
  const percent = Math.min(
    MAX_ESTIMATED_SAVINGS_PERCENT,
    Math.round((clampedReads * CACHE_READ_DISCOUNT_FACTOR / promptTokens) * 100),
  )
  return percent > 0 ? percent : null
}

/**
 * Fold provider token buckets and the optional whole-log `sessionEfficiency`
 * projection into display-ready efficiency readings.
 * @param efficiency - whole-log `sessionEfficiency` projection, if served.
 * @param cacheReadTokens - prompt tokens served from cache.
 * @param promptTokens - total billed prompt-side input tokens.
 * @returns derived summary with zero-value visibility gating.
 */
export function computeSessionEfficiencySummary(
  efficiency: SessionEfficiencyProjection | undefined,
  cacheReadTokens: number,
  promptTokens: number,
): SessionEfficiencySummary {
  const cacheTier = resolveCacheHitTier(cacheReadTokens, promptTokens)
  const estimatedInputSavedPercent = estimatedCacheInputSavingsPercent(cacheReadTokens, promptTokens)
  const contextTrimmedTokens = (efficiency?.prunedTokens ?? 0) + (efficiency?.compactedTokens ?? 0)
  const contextTrimmedOps = (efficiency?.prunedCount ?? 0) + (efficiency?.compactionCount ?? 0)
  const offloadedImages = efficiency?.offloadedImages ?? 0
  const deferredTools = efficiency?.deferredTools ?? 0
  const totalTools = efficiency?.totalTools ?? 0
  const hasEfficiencyRows = estimatedInputSavedPercent !== null
    || contextTrimmedTokens > 0
    || offloadedImages > 0
    || deferredTools > 0

  return {
    cacheTier,
    estimatedInputSavedPercent,
    contextTrimmedTokens,
    contextTrimmedOps,
    offloadedImages,
    deferredTools,
    totalTools,
    hasEfficiencyRows,
  }
}
