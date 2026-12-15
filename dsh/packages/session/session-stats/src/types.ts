/**
 * Pure types of the session-stats domain: the ONE home of the `sessionStats`
 * projection-key declaration, free of this package's host-side value imports
 * (cordis context, zod, the llm chunk predicate). Two namespace projections
 * serve it — `./types` for host consumers, `./client` for client aggregates —
 * with zero content duplication.
 *
 * @module @deepseek-ai/dsh-session-stats/types
 */

// Marks this file a module so the declaration below AUGMENTS the projection
// table instead of declaring an ambient module.
export {}

/**
 * Whole-log conversation figures, independent of how much history a client
 * has paged in. Counts and wall times all fold from the complete durable log;
 * every field is 0 until its first contributing event lands. Field names
 * mirror the client window fold so an assembly without this unit can fall
 * back to it wholesale.
 */
export interface SessionStatsProjection {
  /** Distinct turns carrying at least one closed step (`step/end`); rejected or empty turns are uncounted. */
  turns: number
  /** Closed steps (`step/end` events) — completed, failed, and cancelled steps alike. */
  steps: number
  /** Summed model wall time (`step/start` → `assistant/message`) over steps that assembled a message. */
  llmMs: number
  /** Summed tool wall time over `tool/call` → `tool/result` pairs matched by callId. */
  toolMs: number
  /** Summed first-token latency (`step/start` → first non-empty delta chunk) over `ttftSteps`. */
  ttftMs: number
  /** Steps carrying a recorded first token. */
  ttftSteps: number
  /** Summed decode wall time (first token → `assistant/message`) over steps that also report output tokens. */
  decodeMs: number
  /** Summed provider output tokens over the same decode-timed steps. */
  decodeTokens: number
}

/**
 * Whole-log harness efficiency and context-savings figures folded from the
 * durable session log. Counts stay monotonic across paging and compaction,
 * while tool deferral combines the latest `request/header` snapshot with
 * policy-deferred counts from `avenlo/tool-deferral`.
 */
export interface SessionEfficiencyProjection {
  /** Cumulative heuristic tokens shadowed by model-free tool-result pruning and deduplication (`compaction/prune`). */
  prunedTokens: number
  /** Number of model-free `compaction/prune` replacements landed in this session. */
  prunedCount: number
  /** Cumulative heuristic tokens shadowed by summary compactions (`compaction/summary`). */
  compactedTokens: number
  /** Number of summary compactions (`compaction/summary`) landed in this session. */
  compactionCount: number
  /** Cumulative input-image occurrences offloaded to durable placeholders (`image/offload`). */
  offloadedImages: number
  /** Deferred tools (`deferLoading: true`) advertised in the latest `request/header` snapshot plus policy-deferred tools. */
  deferredTools: number
  /** Total tools advertised in the latest `request/header` snapshot plus policy-deferred tools. */
  totalTools: number
}

/**
 * Host fold state for `sessionEfficiency`, extending the 7-field wire view
 * with the latest `request/header` and `avenlo/tool-deferral` components so
 * header updates and policy-deferral events compose cleanly in any order
 * without overwriting or double-counting.
 */
export interface SessionEfficiencyState extends SessionEfficiencyProjection {
  /** Deferred tools (`deferLoading: true`) declared in the latest `request/header` snapshot. */
  readonly headerDeferredTools?: number
  /** Total tools declared in the latest `request/header` snapshot. */
  readonly headerTotalTools?: number
  /** Policy-deferred tool count reported by the latest `avenlo/tool-deferral` event. */
  readonly policyDeferredTools?: number
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Whole-log turn/step counts and wall times; see {@link SessionStatsProjection}. */
    sessionStats: SessionStatsProjection
    /** Whole-log harness efficiency and savings counters; see {@link SessionEfficiencyProjection}. */
    sessionEfficiency: SessionEfficiencyProjection
  }
}
