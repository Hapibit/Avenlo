/**
 * MemoHarness (`arXiv:2607.14159`) lightweight feedback-driven retrieval knob calibration:
 * keeps model weights frozen and never mutates code; adapts bounded retrieval thresholds
 * (`lexicalNoiseRatio`, `pprMinScore`, `recommendedLimit`, `listwiseTriggerCount`) from
 * local retrieval outcomes persisted in the rebuildable `memory-index.sqlite` meta table.
 */
import type { MemoryDomain, MemoryId } from './types.ts'

/** Discriminated local retrieval feedback signal observed during memory recall. */
export type RetrievalFeedbackKind =
  | 'hit_helpful'
  | 'miss_followup_search'
  | 'noise_dismissed'
  | 'correction_after_recall'

/** One bounded retrieval feedback event feeding MemoHarness calibration. */
export interface RetrievalFeedbackEvent {
  readonly kind: RetrievalFeedbackKind
  readonly domain?: MemoryDomain
  readonly recordIds?: readonly MemoryId[]
  readonly at?: string
}

/** Calibrated, strictly bounded retrieval control knobs. */
export interface MemoHarnessKnobs {
  /** Minimum ratio relative to top BM25 score kept before noise pruning (`[0.20, 0.48]`, default `0.30`). */
  readonly lexicalNoiseRatio: number
  /** Minimum 2-hop bipartite PPR score threshold (`[0.02, 0.06]`, default `0.03`). */
  readonly pprMinScore: number
  /** Recommended pre-step top-k recall budget (`[3, 5]`, default `5`). */
  readonly recommendedLimit: number
  /** Minimum candidate pool size before invoking optional Listwise reranking (`[2, 5]`, default `2`). */
  readonly listwiseTriggerCount: number
}

/** Cumulative local feedback counters used for bounded calibration transparency. */
export interface MemoHarnessStats {
  readonly helpful: number
  readonly misses: number
  readonly noise: number
  readonly corrections: number
}

/** Serializable MemoHarness state persisted under `meta.memo_harness_state`. */
export interface MemoHarnessState {
  readonly version: 1
  readonly knobs: MemoHarnessKnobs
  readonly stats: MemoHarnessStats
  readonly updatedAt: string
}

/** Default retrieval knobs matching the uncalibrated baseline verbatim. */
export const DEFAULT_MEMO_HARNESS_KNOBS: MemoHarnessKnobs = {
  lexicalNoiseRatio: 0.3,
  pprMinScore: 0.03,
  recommendedLimit: 5,
  listwiseTriggerCount: 2,
}

const MIN_LEXICAL_NOISE_RATIO = 0.2
const MAX_LEXICAL_NOISE_RATIO = 0.48
const MIN_PPR_SCORE = 0.02
const MAX_PPR_SCORE = 0.06
const MIN_RECOMMENDED_LIMIT = 3
const MAX_RECOMMENDED_LIMIT = 5
const MIN_LISTWISE_TRIGGER = 2
const MAX_LISTWISE_TRIGGER = 5

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, value))
}

function nudgeToward(current: number, target: number, step: number): number {
  if (Math.abs(target - current) <= step) return target
  return current < target ? current + step : current - step
}

/**
 * Create a clean default MemoHarness state matching the baseline retrieval thresholds.
 * @param nowIso - Optional ISO timestamp.
 * @returns Initialized MemoHarness state.
 */
export function defaultMemoHarnessState(nowIso = ''): MemoHarnessState {
  return {
    version: 1,
    knobs: { ...DEFAULT_MEMO_HARNESS_KNOBS },
    stats: { helpful: 0, misses: 0, noise: 0, corrections: 0 },
    updatedAt: nowIso,
  }
}

/**
 * Parse and clamp a serialized MemoHarness JSON payload, falling back safely to defaults on corruption.
 * @param rawJson - Optional serialized JSON string from SQLite `meta`.
 * @returns Validated, bounded MemoHarness state.
 */
export function parseMemoHarnessState(rawJson: string | undefined): MemoHarnessState {
  if (rawJson === undefined || rawJson.trim().length === 0) {
    return defaultMemoHarnessState()
  }
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (typeof parsed !== 'object' || parsed === null) return defaultMemoHarnessState()
    const doc = parsed as {
      readonly version?: unknown
      readonly knobs?: unknown
      readonly stats?: unknown
      readonly updatedAt?: unknown
    }
    if (doc.version !== 1) return defaultMemoHarnessState()
    const rawKnobs: Record<string, unknown> = typeof doc.knobs === 'object' && doc.knobs !== null && !Array.isArray(doc.knobs)
      ? doc.knobs as Record<string, unknown>
      : {}
    const rawStats: Record<string, unknown> = typeof doc.stats === 'object' && doc.stats !== null && !Array.isArray(doc.stats)
      ? doc.stats as Record<string, unknown>
      : {}
    const readNum = (obj: Record<string, unknown>, key: string, fallback: number): number => {
      const value = obj[key]
      return typeof value === 'number' && Number.isFinite(value) ? value : fallback
    }
    const readInt = (obj: Record<string, unknown>, key: string, fallback: number): number => {
      const value = readNum(obj, key, fallback)
      return Math.max(0, Math.trunc(value))
    }
    return {
      version: 1,
      knobs: {
        lexicalNoiseRatio: round4(clamp(
          readNum(rawKnobs, 'lexicalNoiseRatio', DEFAULT_MEMO_HARNESS_KNOBS.lexicalNoiseRatio),
          MIN_LEXICAL_NOISE_RATIO,
          MAX_LEXICAL_NOISE_RATIO,
        )),
        pprMinScore: round4(clamp(
          readNum(rawKnobs, 'pprMinScore', DEFAULT_MEMO_HARNESS_KNOBS.pprMinScore),
          MIN_PPR_SCORE,
          MAX_PPR_SCORE,
        )),
        recommendedLimit: Math.trunc(clamp(
          readNum(rawKnobs, 'recommendedLimit', DEFAULT_MEMO_HARNESS_KNOBS.recommendedLimit),
          MIN_RECOMMENDED_LIMIT,
          MAX_RECOMMENDED_LIMIT,
        )),
        listwiseTriggerCount: Math.trunc(clamp(
          readNum(rawKnobs, 'listwiseTriggerCount', DEFAULT_MEMO_HARNESS_KNOBS.listwiseTriggerCount),
          MIN_LISTWISE_TRIGGER,
          MAX_LISTWISE_TRIGGER,
        )),
      },
      stats: {
        helpful: readInt(rawStats, 'helpful', 0),
        misses: readInt(rawStats, 'misses', 0),
        noise: readInt(rawStats, 'noise', 0),
        corrections: readInt(rawStats, 'corrections', 0),
      },
      updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : '',
    }
  } catch {
    return defaultMemoHarnessState()
  }
}

/**
 * Deterministically update bounded retrieval knobs from one observed local feedback signal.
 * @param state - Current MemoHarness state.
 * @param event - Observed local retrieval feedback event.
 * @returns Updated MemoHarness state.
 */
export function applyRetrievalFeedback(
  state: MemoHarnessState,
  event: RetrievalFeedbackEvent,
): MemoHarnessState {
  const nowIso = event.at ?? new Date().toISOString()
  let { lexicalNoiseRatio, pprMinScore, recommendedLimit, listwiseTriggerCount } = state.knobs
  let { helpful, misses, noise, corrections } = state.stats

  switch (event.kind) {
    case 'miss_followup_search': {
      misses += 1
      lexicalNoiseRatio = round4(clamp(lexicalNoiseRatio - 0.025, MIN_LEXICAL_NOISE_RATIO, MAX_LEXICAL_NOISE_RATIO))
      pprMinScore = round4(clamp(pprMinScore - 0.003, MIN_PPR_SCORE, MAX_PPR_SCORE))
      recommendedLimit = Math.min(MAX_RECOMMENDED_LIMIT, recommendedLimit + 1)
      break
    }
    case 'noise_dismissed': {
      noise += 1
      lexicalNoiseRatio = round4(clamp(lexicalNoiseRatio + 0.03, MIN_LEXICAL_NOISE_RATIO, MAX_LEXICAL_NOISE_RATIO))
      pprMinScore = round4(clamp(pprMinScore + 0.005, MIN_PPR_SCORE, MAX_PPR_SCORE))
      if (noise >= helpful + 3) {
        recommendedLimit = Math.max(MIN_RECOMMENDED_LIMIT, recommendedLimit - 1)
      }
      if (noise >= misses + 3) {
        listwiseTriggerCount = Math.min(MAX_LISTWISE_TRIGGER, listwiseTriggerCount + 1)
      }
      break
    }
    case 'correction_after_recall': {
      corrections += 1
      lexicalNoiseRatio = round4(clamp(lexicalNoiseRatio + 0.02, MIN_LEXICAL_NOISE_RATIO, MAX_LEXICAL_NOISE_RATIO))
      pprMinScore = round4(clamp(pprMinScore + 0.004, MIN_PPR_SCORE, MAX_PPR_SCORE))
      listwiseTriggerCount = Math.max(MIN_LISTWISE_TRIGGER, listwiseTriggerCount - 1)
      break
    }
    case 'hit_helpful': {
      helpful += 1
      lexicalNoiseRatio = round4(nudgeToward(lexicalNoiseRatio, DEFAULT_MEMO_HARNESS_KNOBS.lexicalNoiseRatio, 0.01))
      pprMinScore = round4(nudgeToward(pprMinScore, DEFAULT_MEMO_HARNESS_KNOBS.pprMinScore, 0.002))
      if (recommendedLimit < MAX_RECOMMENDED_LIMIT && helpful > noise) {
        recommendedLimit += 1
      }
      break
    }
  }

  return {
    version: 1,
    knobs: {
      lexicalNoiseRatio,
      pprMinScore,
      recommendedLimit,
      listwiseTriggerCount,
    },
    stats: {
      helpful,
      misses,
      noise,
      corrections,
    },
    updatedAt: nowIso,
  }
}
