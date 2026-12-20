/**
 * Configuration vocabulary for the replay-aware basic compaction backend.
 *
 * @module @deepseek-ai/dsh-compaction-basic/types
 */

import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import type { ProactiveFoldConfig, ResolvedProactiveFoldConfig } from './agent-fold.ts'

/** Policy fields shared by the default policy and exact model overrides. */
export interface CompactionPolicyConfig {
  /** Window fraction for pressure; capped at context window minus reserved output and `headroomTokens`. Defaults to `0.8`. */
  thresholdRatio?: number
  /** Additional pressure headroom beyond the routed output reservation. Non-negative integer; defaults to `65536`. */
  headroomTokens?: number
  /** Recent context retained as a fraction of context window minus reserved output tokens. Defaults to `0.16`. */
  retainRatio?: number
  /** Absolute recent-context budget; mutually exclusive with `retainRatio`. */
  retainTokens?: number
  /** Summary provider; set together with `summarizationModel`, or inherit the conversation target. */
  summarizationProvider?: string
  /** Summary model; set together with `summarizationProvider`, or inherit the conversation target. */
  summarizationModel?: string
  /** Provider generation cap for summarization. Defaults to the resolved `headroomTokens`; an explicit cap must be positive. */
  maxTokens?: number
  /** Extra attempts after the first compaction when pressure remains above threshold. Defaults to `1`. */
  compactionRetries?: number
  /** Maximum retries after canonical context overflow; `0` disables recovery. Defaults to `1`. */
  maxOverflowRetries?: number
  /**
   * Pre-threshold context window fraction where 0-LLM progressive observation masking runs on aged tool outputs
   * when `toolResultPruner` is composed. Must be strictly less than `thresholdRatio`; set `0` or `false` to disable.
   * Defaults to `0.55` whenever `thresholdRatio > 0.55`.
   */
  progressiveMaskRatio?: number | false
  /**
   * Fraction of `thresholdTokens` in `(0, 1)` where non-blocking background pre-compaction starts so the summary
   * is ready before the hard pressure threshold is crossed; set `false` (or omit) to disable. Defaults to `false`.
   */
  preCompactRatio?: number | false
  /** Optional hard token ceiling on the Layer-2 compaction trigger threshold. */
  maxThresholdTokens?: number
  /** Optional ceiling on per-request completion-token reservation deducted from input pressure budget. */
  maxReservedCompletionTokens?: number
  /** Optional hard token ceiling on the Layer-1 progressive masking trigger. */
  maxProgressiveMaskTokens?: number
  /** Optional hard token ceiling on the retained unsummarized recent tail. */
  maxRetainTokens?: number
}

/** Exact provider/model override merged over the default compaction policy. */
export interface ModelCompactPolicyConfig extends CompactionPolicyConfig {
  /** Registered provider route to match. */
  provider: string
  /** Exact routed model id to match within `provider`. */
  model: string
}

/** Basic compaction configuration with an optional exact-target policy table. */
export interface BasicCompactionConfig extends CompactionPolicyConfig {
  /** Exact provider/model overrides; duplicate targets fail plugin load. */
  modelPolicies?: ModelCompactPolicyConfig[]
  /** Enable automatic step-boundary pressure and overflow-recovery listeners. Defaults to `true`. */
  auto?: boolean
  /** Optional subtask-granularity proactive folding policy (`AgentFold`). */
  proactiveFold?: ProactiveFoldConfig
}

/** Exactly one validated retention form. */
export type ResolvedRetention =
  | { readonly retainRatio: number; readonly retainTokens?: never }
  | { readonly retainRatio?: never; readonly retainTokens: number }

/** Validated policy fields shared before and after exact-target matching. */
interface ResolvedPolicyFields {
  readonly thresholdRatio: number
  readonly headroomTokens: number
  readonly summarizationProvider: string
  readonly summarizationModel: string
  readonly maxTokens: number
  readonly compactionRetries: number
  readonly maxOverflowRetries: number
  /** Normalized progressive masking ratio (`0` when explicitly disabled; omitted to inherit default `0.55`). */
  readonly progressiveMaskRatio?: number
  /** Configured background pre-compaction fraction of `thresholdTokens` (`false` when explicitly disabled; omitted when off). */
  readonly preCompactRatio?: number | false
  /** Optional hard token ceiling on the Layer-2 compaction trigger threshold. */
  readonly maxThresholdTokens?: number
  /** Optional ceiling on per-request completion-token reservation deducted from input pressure budget. */
  readonly maxReservedCompletionTokens?: number
  /** Optional hard token ceiling on the Layer-1 progressive masking trigger. */
  readonly maxProgressiveMaskTokens?: number
  /** Optional hard token ceiling on the retained unsummarized recent tail. */
  readonly maxRetainTokens?: number
}

/** Validated immutable config whose target-specific defaults remain unresolved. */
export type ResolvedConfig = ResolvedPolicyFields & ResolvedRetention & {
  readonly modelPolicies: readonly Readonly<ModelCompactPolicyConfig>[]
  readonly auto: boolean
  readonly proactiveFold?: ResolvedProactiveFoldConfig
}

/** Fully merged policy for one routed conversation target, before capacity scaling. */
export type ResolvedTargetPolicy = ResolvedPolicyFields & ResolvedRetention & {
  readonly target: Pick<LlmCallConfig, 'provider' | 'model'>
}

/** One routed model's concrete pressure and retention budget. */
export type ResolvedCompactSpec = Omit<ResolvedTargetPolicy, 'retainRatio' | 'retainTokens' | 'headroomTokens'> & {
  /** Adapter-declared full window; token budgets below exclude reserved output tokens. */
  readonly contextWindow: number
  readonly thresholdTokens: number
  /** Token threshold where 0-LLM progressive masking activates (`0` when disabled). */
  readonly progressiveMaskTokens: number
  /** Token threshold where non-blocking background pre-compaction activates (`0` when disabled). */
  readonly preCompactTokens: number
  readonly retainTokens: number
}
