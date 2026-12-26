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
  /**
   * Optional directory for reversible spill-to-disk offloading of pruned oversized outputs.
   * Pass `'auto'` to use a deterministic system-temp spill directory; omit to disable disk spilling.
   */
  spillDir?: string
  /**
   * Minimum original text size (Unicode code points) required before spilling full output to disk.
   * Defaults to `4096` when `spillDir` is configured.
   */
  spillMinChars?: number
  /**
   * Tool names or trailing-`*` prefixes (e.g. `'avenlo_memory_*'`) exempt from aged observation masking.
   * Defaults to {@link DEFAULT_PROTECTED_AGED_TOOL_NAMES} when omitted.
   */
  protectedToolNames?: string[] | undefined
}

/** Validated, detached, deeply immutable pruning configuration. */
export interface ResolvedConfig {
  readonly thresholdChars: number
  readonly headChars: number
  readonly tailChars: number
  readonly spillDir?: string
  readonly spillMinChars?: number
  readonly protectedToolNames?: readonly string[]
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
  /** Absolute path to the spilled full output file when reversible disk offloading occurred. */
  readonly spillPath?: string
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
  /** Optional override for tool names / trailing-`*` prefixes exempt from aged masking. */
  readonly protectedToolNames?: readonly string[]
  /** Optional override directory (`'auto'` or absolute path) for reversible disk spilling during aged masking. */
  readonly spillDir?: string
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
  /** Optional override list of protected tool names/prefixes. */
  readonly protectedToolNames?: readonly string[]
  /** Optional override spill directory for aged masking. */
  readonly spillDir?: string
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

/** Canonical outcome returned by every Layer-1 tool-result pruning pass. */
export type ToolResultPruneOutcome = PruneResult

/** Options for folding superseded or stale search/outline tool results. */
export interface FoldSupersededSearchesOptions {
  /** Minimum total Unicode code points required before a search output is folded. Defaults to `512`. */
  readonly minSearchChars?: number
  /** Number of most recent user-initiated turns protected from search folding. Defaults to `2`. */
  readonly protectRecentUserTurns?: number
}

/** Validated, detached, deeply immutable options for superseded search folding. */
export interface ResolvedFoldSupersededSearchesOptions {
  /** Minimum total Unicode code points required before a search output is folded. */
  readonly minSearchChars: number
  /** Number of most recent user-initiated turns protected from search folding. */
  readonly protectRecentUserTurns: number
}

/** Options for zero-mutation estimation of reclaimable Layer-1 tool-result character savings. */
export interface EstimateLayer1SavingsOptions {
  /** Optional overrides for lossless duplicate tool-result deduplication. */
  readonly duplicate?: DuplicatePruneOptions
  /** Optional overrides for stale file-read folding. */
  readonly staleRead?: StaleReadPruneOptions
  /** Optional overrides for superseded search/outline folding. */
  readonly search?: FoldSupersededSearchesOptions
  /** Optional overrides for aged tool-result observation masking. */
  readonly aged?: AgedPruneOptions
}

/** Breakdown of estimated non-overlapping Layer-1 character savings by pass. */
export interface Layer1SavingsByPass {
  /** Unicode code points reclaimable by duplicate tool-result deduplication. */
  readonly dedupChars: number
  /** Unicode code points reclaimable by stale file-read folding. */
  readonly staleReadChars: number
  /** Unicode code points reclaimable by superseded search/outline folding. */
  readonly searchChars: number
  /** Unicode code points reclaimable by aged tool-result observation masking. */
  readonly agedMaskChars: number
}

/** Zero-mutation estimate of total and per-pass Layer-1 tool-result savings. */
export interface Layer1SavingsEstimate {
  /** Total deduplicated Unicode code points reclaimable across all Layer-1 passes. */
  readonly totalCharsSaved: number
  /** Number of distinct surface `tool/result` nodes eligible for replacement. */
  readonly candidateSeqs: number
  /** Per-pass breakdown of non-overlapping character savings. */
  readonly byPass: Layer1SavingsByPass
}
