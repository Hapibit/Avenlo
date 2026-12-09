import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'

/** Character-budget policy for deterministic tool-result pruning. */
export interface ToolResultPruneConfig {
  /** Prune when total text exceeds this many Unicode code points. Defaults to `8192`. */
  thresholdChars?: number
  /** Maximum leading Unicode code points retained. Defaults to `4096`. */
  headChars?: number
  /** Maximum trailing Unicode code points retained. Defaults to `1024`. */
  tailChars?: number
}

/** Validated, detached, deeply immutable pruning configuration. */
export interface ResolvedConfig {
  readonly thresholdChars: number
  readonly headChars: number
  readonly tailChars: number
}

/** Cited source event and size accounting for one landed surface replacement. */
export interface PrunedEntry {
  /** Full-fidelity tool-result event shadowed by the replacement. */
  readonly originalSeq: SessionSeq
  /** Newly appended pruned tool-result event. */
  readonly replacementSeq: SessionSeq
  /** Tool call shared by the original and replacement. */
  readonly callId: ToolCallId
  /** Original text size in Unicode code points. */
  readonly charsBefore: number
  /** Replacement text size in Unicode code points. */
  readonly charsAfter: number
}

/** Aggregate outcome of one stable-surface pruning pass. */
export interface PruneResult {
  /** Replacements in the snapshotted surface order. */
  readonly pruned: readonly PrunedEntry[]
  /** Total Unicode code points removed across replacements. */
  readonly charsRemoved: number
}

/** Options for age-aware progressive observation masking of older tool outputs. */
export interface AgedPruneOptions {
  /** Number of most recent user-initiated turns kept 100% verbatim. Defaults to `2`. */
  readonly protectRecentUserTurns?: number
  /** Mask aged tool outputs whose text exceeds this many Unicode code points. Defaults to `2048`. */
  readonly agedThresholdChars?: number
  /** Maximum leading Unicode code points retained for an aged tool output. Defaults to `768`. */
  readonly agedHeadChars?: number
  /** Maximum trailing Unicode code points retained for an aged tool output. Defaults to `512`. */
  readonly agedTailChars?: number
}

/** Validated, detached, deeply immutable options for aged tool-result masking. */
export interface ResolvedAgedPruneOptions {
  /** Number of most recent user-initiated turns protected from masking. */
  readonly protectRecentUserTurns: number
  /** Aged tool-output text threshold in Unicode code points. */
  readonly agedThresholdChars: number
  /** Maximum leading Unicode code points retained for aged outputs. */
  readonly agedHeadChars: number
  /** Maximum trailing Unicode code points retained for aged outputs. */
  readonly agedTailChars: number
}

/** Options for lossless deduplication of identical repeated tool results. */
export interface DuplicatePruneOptions {
  /** Minimum total Unicode code points required before an older duplicate is replaced. Defaults to `512`. */
  readonly minDuplicateChars?: number
}

/** Validated, detached, deeply immutable options for duplicate tool-result deduplication. */
export interface ResolvedDuplicatePruneOptions {
  /** Minimum total Unicode code points required before an older duplicate is replaced. */
  readonly minDuplicateChars: number
}

/** Options for folding stale file reads superseded by newer covering reads or older mutations. */
export interface StaleReadPruneOptions {
  /** Minimum total Unicode code points required before a stale file read is folded. Defaults to `512`. */
  readonly minStaleReadChars?: number
  /** Number of most recent user-initiated turns whose mutations are protected from folding older reads. Defaults to `1`. */
  readonly protectRecentUserTurns?: number
}

/** Validated, detached, deeply immutable options for stale file-read folding. */
export interface ResolvedStaleReadPruneOptions {
  /** Minimum total Unicode code points required before a stale file read is folded. */
  readonly minStaleReadChars: number
  /** Number of most recent user-initiated turns protected from mutation-triggered folding. */
  readonly protectRecentUserTurns: number
}
