/**
 * Basic replay-aware compaction backend.
 *
 * @module @deepseek-ai/dsh-compaction-basic
 */

import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { CompactionEngine, ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import type { CompactionResult, CompactionTrigger, ManualCompactionOptions } from '@deepseek-ai/dsh-compaction'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { CommandId } from '@deepseek-ai/dsh-commands/brand'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
// Type-only: makes the optional sibling service available to `ctx.get()`.
import type { ToolResultPruner } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import {
  DEFAULT_PROACTIVE_FOLD_CONFIG,
  selectMarathonPrefixFoldRange,
  selectProactiveFoldRange,
  type CompactionFoldMode,
  type ProactiveFoldConfig,
  type ProactiveFoldSelection,
} from './agent-fold.ts'
import {
  resolveCompactSpec,
  resolveConfig,
  resolveTargetPolicy,
  TargetPressureConfigError,
} from './config.ts'
import {
  buildPreCompactionKey,
  computeToolsDigest,
  PreCompactionCache,
} from './precompact.ts'
import {
  assertNoActiveCompaction,
  buildSummarizationInput,
  compactSurfaceRegion,
  selectCompactableRange,
} from './region.ts'
import { summarizeWithLlm } from './summarizer.ts'
import type { SummarizationInput, SummaryResult } from './summarizer.ts'
import type {
  BasicCompactionConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
} from './types.ts'

export {
  DEFAULT_PROGRESSIVE_MASK_RATIO,
} from './config.ts'
export {
  DEFAULT_PRECOMPACT_TTL_MS,
  PreCompactionCache,
  buildPreCompactionKey,
  computeRangeDigest,
  computeToolsDigest,
  preCompactionKeysEqual,
} from './precompact.ts'
export type {
  PreCompactionCacheOptions,
  PreCompactionKey,
} from './precompact.ts'
export {
  extractStructuredAnchors,
  formatStructuredAnchors,
} from './summarizer.ts'
export type {
  StructuredCheckpointAnchors,
} from './summarizer.ts'
export {
  DEFAULT_PROACTIVE_FOLD_CONFIG,
  detectSubtaskSpans,
  selectMarathonPrefixFoldRange,
  selectProactiveFoldRange,
} from './agent-fold.ts'
export type {
  CompactionFoldMode,
  ProactiveFoldConfig,
  ProactiveFoldSelection,
  ResolvedProactiveFoldConfig,
  SelectMarathonFoldOptions,
  SelectProactiveFoldOptions,
  SubtaskSpan,
} from './agent-fold.ts'
export type {
  BasicCompactionConfig,
  CompactionPolicyConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedRetention,
  ResolvedTargetPolicy,
} from './types.ts'

/** Resolve the exact provider/model durably routed for the latest request. */
function routedTarget(
  session: Session,
): Pick<LlmCallConfig, 'provider' | 'model'> | undefined {
  const config = session.requestHeader()?.config
  if (config === undefined || config.provider.length === 0 || config.model.length === 0) {
    return undefined
  }
  return { provider: config.provider, model: config.model }
}

/**
 * Output tokens the routed request reserves, which the provider charges to the
 * same window as the prompt. The effective envelope's own cap wins; otherwise
 * the adapter's per-request default, which the adapter materializes when that
 * envelope omits one. No declared cap means no reservation.
 */
function reservedCompletionTokens(agent: Agent, defaultMaxTokens: number | undefined): number {
  const configured = agent.session.requestHeader()?.config.maxTokens
  return configured ?? defaultMaxTokens ?? 0
}

/** Resolve the conversation target used to select an optional policy override. */
function conversationTarget(
  agent: Agent,
): Pick<LlmCallConfig, 'provider' | 'model'> | undefined {
  const routed = routedTarget(agent.session)
  if (routed !== undefined) return routed
  if (agent.options.provider === undefined || agent.options.provider.length === 0
    || agent.options.model === undefined || agent.options.model.length === 0) return undefined
  return { provider: agent.options.provider, model: agent.options.model }
}

/** Local structural extension for optional M6a Layer-1 pruner capabilities without cross-package build coupling. */
interface OptionalLayer1PruneResult {
  readonly pruned: readonly unknown[]
  readonly charsRemoved?: number
}

interface OptionalLayer1SavingsEstimate {
  readonly totalCharsSaved: number
}

interface Layer1CapablePruner {
  readonly pruneSession: ToolResultPruner['pruneSession']
  readonly pruneAgedToolResults: ToolResultPruner['pruneAgedToolResults']
  readonly deduplicateRepeatedToolResults: ToolResultPruner['deduplicateRepeatedToolResults']
  readonly foldSupersededFileReads: ToolResultPruner['foldSupersededFileReads']
  readonly foldSupersededSearches?: (
    session: Session,
  ) => OptionalLayer1PruneResult | Promise<OptionalLayer1PruneResult>
  readonly estimateLayer1Savings?: (
    session: Session,
  ) => OptionalLayer1SavingsEstimate
}

/** Resolve the canonical `provider/model` route key for pre-compaction matching. */
function resolveTargetKey(agent: Agent): string {
  const target = conversationTarget(agent)
  return target === undefined ? '' : `${target.provider}/${target.model}`
}

const thresholdRatioSchema = z.number()
const headroomTokensSchema = z.number().step(1).min(0)
const retainRatioSchema = z.number()
const retainTokensSchema = z.number().step(1).min(0)
const summarizationProviderSchema = z.string()
const summarizationModelSchema = z.string()
const maxTokensSchema = z.number().step(1).min(1)
const compactionRetriesSchema = z.number().step(1).min(0)
const maxOverflowRetriesSchema = z.number().step(1).min(0)
const progressiveMaskRatioSchema = z.union([z.number(), z.const(false)])
const preCompactRatioSchema = z.union([z.number(), z.const(false)])
const maxThresholdTokensSchema = z.number().step(1).min(1)
const maxReservedCompletionTokensSchema = z.number().step(1).min(0)
const maxProgressiveMaskTokensSchema = z.number().step(1).min(1)
const maxRetainTokensSchema = z.number().step(1).min(1)

const modelPolicy: z<ModelCompactPolicyConfig> = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  thresholdRatio: thresholdRatioSchema,
  headroomTokens: headroomTokensSchema,
  retainRatio: retainRatioSchema,
  retainTokens: retainTokensSchema,
  summarizationProvider: summarizationProviderSchema,
  summarizationModel: summarizationModelSchema,
  maxTokens: maxTokensSchema,
  compactionRetries: compactionRetriesSchema,
  maxOverflowRetries: maxOverflowRetriesSchema,
  progressiveMaskRatio: progressiveMaskRatioSchema,
  preCompactRatio: preCompactRatioSchema,
  maxThresholdTokens: maxThresholdTokensSchema,
  maxReservedCompletionTokens: maxReservedCompletionTokensSchema,
  maxProgressiveMaskTokens: maxProgressiveMaskTokensSchema,
  maxRetainTokens: maxRetainTokensSchema,
})

const proactiveFoldSchema: z<ProactiveFoldConfig> = z.object({
  enabled: z.boolean(),
  triggerRatio: z.number(),
  minSpanTokens: z.number().step(1).min(1),
  minToolCalls: z.number().step(1).min(0),
  retainRecentSubtasks: z.number().step(1).min(1),
})

/** Options for explicit subtask-granularity folding via {@link BasicCompactionEngine.foldCompletedSubtask}. */
export interface FoldCompletedSubtaskOptions {
  /** Override folding granularity (`'granular'` or `'deep'`); auto-selected when omitted. */
  readonly mode?: CompactionFoldMode
  /** Minimum route-priced tokens for a completed span to qualify. */
  readonly minSpanTokens?: number
  /** Minimum tool calls for single-span granular folding. */
  readonly minToolCalls?: number
  /** Number of most recent subtask spans kept verbatim (at least `1`). */
  readonly retainRecentSubtasks?: number
  /** Recent verbatim tail token budget (defaults to `0` so `retainRecentSubtasks` governs explicit folds). */
  readonly retainTokens?: number
  /** Optional initiating command id when running on an idle session. */
  readonly sourceCommandId?: CommandId
}

/**
 * Dependency-light compaction backend using `ctx.tokenMeter` for pressure,
 * retention, cited source events, and summary-convergence pricing.
 *
 * `summarize()` is the sole subclass customization hook; the replay and durable
 * mutation strategy stays fixed so every pricing decision uses the singleton
 * token meter.
 */
export class BasicCompactionEngine extends CompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions']

  static Config: z<BasicCompactionConfig> = z.object({
    thresholdRatio: thresholdRatioSchema,
    headroomTokens: headroomTokensSchema,
    retainRatio: retainRatioSchema,
    retainTokens: retainTokensSchema,
    summarizationProvider: summarizationProviderSchema,
    summarizationModel: summarizationModelSchema,
    maxTokens: maxTokensSchema,
    compactionRetries: compactionRetriesSchema,
    maxOverflowRetries: maxOverflowRetriesSchema,
    progressiveMaskRatio: progressiveMaskRatioSchema,
    preCompactRatio: preCompactRatioSchema,
    maxThresholdTokens: maxThresholdTokensSchema,
    maxReservedCompletionTokens: maxReservedCompletionTokensSchema,
    maxProgressiveMaskTokens: maxProgressiveMaskTokensSchema,
    maxRetainTokens: maxRetainTokensSchema,
    modelPolicies: z.array(modelPolicy),
    auto: z.boolean(),
    proactiveFold: proactiveFoldSchema,
  })

  /** Resolved and validated compaction configuration. */
  readonly config: ResolvedConfig

  private readonly warnedPressureConfigTargets = new Set<string>()
  private readonly overflowRetries = new WeakMap<Agent, number>()
  private readonly overflowAgents = new WeakMap<Session, Agent>()
  private readonly skippedProactiveSpans = new WeakMap<Session, Set<string>>()
  private readonly preCompactionCache = new PreCompactionCache()

  constructor(ctx: Context, config: BasicCompactionConfig = {}) {
    super(ctx)
    this.config = resolveConfig(config)
    this._registerPreCompactionLifecycle()
    if (this.config.auto) this._registerAutomaticCompaction()
  }

  /**
   * Wire deterministic abort and invalidation of background pre-compaction work
   * on plugin teardown, session/agent disposal, surface replacements, route
   * changes, and superseded idle transitions.
   */
  private _registerPreCompactionLifecycle(): void {
    const { ctx } = this
    ctx.effect(() => () => {
      this.preCompactionCache.dispose()
    }, 'compaction-basic: pre-compaction cache')
    ctx.on('session/disposed', (session) => {
      this.preCompactionCache.invalidate(session)
    })
    ctx.on('agent/disposed', ({ agent }) => {
      this.preCompactionCache.invalidate(agent.session)
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') {
        this.preCompactionCache.invalidateIfSuperseded(agent.session, resolveTargetKey(agent))
      }
    })
    ctx.on('session/event', (session, event) => {
      const key = this.preCompactionCache.peekKey(session)
      if (key === undefined) return
      if (session.surface.replaceGeneration !== key.replaceGeneration) {
        this.preCompactionCache.invalidate(session)
        return
      }
      const eventType: string = event.type
      if (eventType === 'image/offload') {
        this.preCompactionCache.invalidateIfSuperseded(session)
        return
      }
      if (event.type === 'request/header') {
        const target = routedTarget(session)
        const nextTargetKey = target === undefined ? '' : `${target.provider}/${target.model}`
        if (nextTargetKey !== key.targetKey || computeToolsDigest(session) !== key.toolsDigest) {
          this.preCompactionCache.invalidate(session)
        }
      }
    })
  }

  /**
   * Register automatic between-step pressure and model-request overflow
   * recovery. `compactIfNeeded` stays dynamically dispatched so subclass
   * overrides are honored at event time.
   */
  private _registerAutomaticCompaction(): void {
    const { ctx } = this
    const logResult = (result: CompactionResult, trigger: string): void => {
      ctx.logger.info(
        `compaction (${trigger}): shadowed ${result.shadowedSeqs.length} surface nodes `
        + `(seqs ${result.shadowedRange.start}-${result.shadowedRange.end}, `
        + `~${result.shadowedTokenCount} tokens)`,
      )
    }

    ctx.on('agent/pre-step', async (
      { agent, signal },
      next,
    ): Promise<PreStepDecision> => {
      if (!signal.aborted) {
        try {
          const result = await this.compactIfNeeded(agent, 'pressure', signal)
          if (result !== null) logResult(result, 'step pressure')
        } catch (error: unknown) {
          if (error instanceof TargetPressureConfigError) {
            if (this.warnedPressureConfigTargets.has(error.targetKey)) return next()
            this.warnedPressureConfigTargets.add(error.targetKey)
          }
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`step compaction failed: ${message}; continuing the turn`)
        }
      }
      return next()
    })

    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this.overflowRetries.delete(agent)
    })

    // A successful response starts a fresh overflow-recovery sequence even
    // when tool calls continue the same turn into another request.
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'assistant/message') return
      const agent = this.overflowAgents.get(session)
      if (agent !== undefined) this.overflowRetries.delete(agent)
    })

    ctx.on('agent/request-error', async (
      { agent, failure, signal },
      next,
    ) => {
      if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next()
      this.overflowAgents.set(agent.session, agent)
      const target = routedTarget(agent.session)
      if (target === undefined) return next()
      const policy = resolveTargetPolicy(this.config, target)
      const retries = this.overflowRetries.get(agent) ?? 0
      if (retries >= policy.maxOverflowRetries) return next()

      const generation = agent.session.surface.replaceGeneration
      let result: CompactionResult | null
      try {
        result = await this.compactIfNeeded(agent, 'context-overflow', signal)
      } catch (recoveryError: unknown) {
        const message = recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
        // A model-free prune can land before later summary work fails. That
        // durable reduction is sufficient retry proof; do not discard it just
        // because the optional second phase threw. Cancellation still wins.
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while recovery is awaited.
        if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
          ctx.logger.warn(
            `context-overflow compaction failed after durable surface progress: ${message}; `
            + 'retrying from the replacement surface',
          )
          this.overflowRetries.set(agent, retries + 1)
          return { kind: 'retry' }
        }
        ctx.logger.warn(
          // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while recovery is awaited.
          `context-overflow compaction failed: ${message}; ${signal.aborted
            ? 'cancellation prevents retry'
            : 'preserving the original request error'}`,
        )
        return next()
      }
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while compaction is awaited.
      if (signal.aborted
        || agent.session.surface.replaceGeneration <= generation) return next()
      if (result !== null) logResult(result, 'context overflow recovery')
      this.overflowRetries.set(agent, retries + 1)
      return { kind: 'retry' }
    })
  }

  /**
   * Synchronously resolve the active compaction threshold budget (`thresholdTokens`) for `agent`
   * using its routed model policy and cached `requestContext().contextWindow` without issuing LLM calls.
   * Returns `undefined` when route or context capacity is unavailable or invalid.
   * @param agent - Agent whose active compaction budget is queried.
   * @returns Active compaction threshold token count, or `undefined` when unavailable.
   */
  resolveActivePressureBudgetTokens(agent: Agent): number | undefined {
    const contextWindow = agent.session.requestContext()?.contextWindow
    if (contextWindow === undefined || !Number.isInteger(contextWindow) || contextWindow <= 0) {
      return undefined
    }
    const target = conversationTarget(agent)
    if (target === undefined) return undefined
    try {
      const policy = resolveTargetPolicy(this.config, target)
      const spec = resolveCompactSpec(policy, contextWindow, reservedCompletionTokens(agent, undefined))
      return spec.thresholdTokens > 0 ? spec.thresholdTokens : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Summarize the replayed conversation region through a direct one-shot
   * `ctx.llm.stream()` call whose prefix reuses the conversation's own system
   * prompt, tools, and messages so the provider's KV cache is not invalidated.
   * Override this sole hook for a template or remote summarizer.
   * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
   * @param agent - supplies routed-model history, fallback model, and session id.
   * @param signal - optional cancellation forwarded to the adapter.
   * @param spanTokens - optional route-priced token count across the shadowed non-system span.
   * @returns safe text summary blocks and the exact auxiliary call envelope and output.
   */
  protected async summarize(
    input: SummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
    spanTokens?: number,
  ): Promise<SummaryResult> {
    const target = conversationTarget(agent)
    const config = target === undefined
      ? this.config
      : resolveTargetPolicy(this.config, target)
    return summarizeWithLlm(this.ctx, config, input, agent, signal, spanTokens)
  }

  /**
   * Compact for replayed step-boundary pressure or one provider-confirmed context
   * overflow. Both triggers price the latest durable routed request envelope;
   * overflow bypasses the normal threshold and retained-tail policy so it can
   * force one useful balanced reduction.
   * @param agent - agent whose latest durable routed request is measured.
   * @param trigger - normal step-boundary pressure or context-overflow recovery.
   * @param signal - live turn cancellation signal forwarded to summarization.
   * @returns the latest summary compaction result, or `null` when no summary ran.
   */
  override async compactIfNeeded(
    agent: Agent,
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    const target = routedTarget(agent.session)
    if (target === undefined) return null
    const policy = resolveTargetPolicy(this.config, target)
    const meter = this.ctx.tokenMeter
    let measurement = meter.measure(agent.session)
    switch (trigger) {
      case 'context-overflow':
        break
      case 'pressure':
        break
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        assertNever(trigger, 'compaction trigger')
    }

    // Pruning is optional so compaction-basic remains independently composable.
    // Overflow always qualifies; pressure first resolves the routed model's
    // capacity and checks its target-specific threshold.
    const prune: Layer1CapablePruner | undefined = this.ctx.get('toolResultPruner')

    if (trigger === 'context-overflow') {
      if (prune !== undefined) {
        const deduped = this._deduplicateToolResults(prune, agent.session, 'before context-overflow recovery')
        const folded = this._foldSupersededFileReads(prune, agent.session, 'before context-overflow recovery')
        const foldedSearches = await this._foldSupersededSearches(
          prune,
          agent.session,
          'before context-overflow recovery',
        )
        const pruned = prune.pruneSession(agent.session).pruned.length > 0
        if (deduped || folded || foldedSearches || pruned) {
          measurement = meter.measure(agent.session)
        }
        if (pruned) {
          this.preCompactionCache.invalidateIfSuperseded(agent.session)
        }
      }
      const range = selectCompactableRange(agent.session, measurement, 0)
      if (range === null) return null
      return this.compactRegion(range.start, range.end, agent, signal)
    }

    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    assertNoActiveCompaction(agent.session, 'automatic pressure compaction')
    const targetKey = `${target.provider}/${target.model}`
    if (info.context === undefined) {
      throw new TargetPressureConfigError(
        targetKey,
        `compaction-basic: no context capacity for ${targetKey}; `
        + 'configure contextWindow on that adapter model',
      )
    }
    const spec = resolveCompactSpec(
      policy,
      info.context.contextWindow,
      reservedCompletionTokens(agent, info.defaultMaxTokens),
    )
    if (measurement.totalTokens < spec.thresholdTokens) {
      const proactive = this.config.proactiveFold
      const proactiveThreshold = proactive !== undefined && proactive.enabled
        ? Math.floor(spec.thresholdTokens * proactive.triggerRatio)
        : undefined
      const atOrAboveProactive = proactiveThreshold !== undefined && measurement.totalTokens >= proactiveThreshold

      let ranDedupInPass = false
      let ranFoldReadsInPass = false
      let ranFoldSearchesInPass = false

      // Pre-threshold 0-LLM progressive observation masking: below proactiveThreshold,
      // apply a bounded KV-cache hysteresis ROI floor and yield to any live
      // PreCompactionCache entry unless savings push safely back below the pre-compact
      // floor, avoiding gratuitous contentGeneration bumps (`startsSeries=true`) and
      // background cache invalidation; at/above proactiveThreshold, run Layer-1 before Layer-2.
      if (
        prune !== undefined
        && spec.progressiveMaskTokens > 0
        && measurement.totalTokens >= spec.progressiveMaskTokens
      ) {
        const minReclaimableChars = Math.min(
          65_536,
          Math.max(1_024, Math.floor(spec.progressiveMaskTokens * 0.16 * 4)),
        )
        const inPreCompactBand = spec.preCompactTokens > 0
          && (this.preCompactionCache.has(agent.session) || measurement.totalTokens >= spec.preCompactTokens)
        const estimatedSavings = atOrAboveProactive ? undefined : prune.estimateLayer1Savings?.(agent.session)
        const approxSavedTokens = estimatedSavings === undefined
          ? 0
          : Math.ceil(estimatedSavings.totalCharsSaved / 3)
        const preCompactFloor = spec.preCompactTokens > 0
          ? Math.floor(spec.preCompactTokens * 0.9)
          : 0
        const yieldsToWarmPreCompaction = inPreCompactBand
          && !atOrAboveProactive
          && estimatedSavings !== undefined
          && measurement.totalTokens - approxSavedTokens >= preCompactFloor

        if (
          !yieldsToWarmPreCompaction
          && (estimatedSavings === undefined || estimatedSavings.totalCharsSaved >= minReclaimableChars)
        ) {
          ranDedupInPass = true
          if (this._deduplicateToolResults(
            prune,
            agent.session,
            'below full compaction threshold',
            targetKey,
          )) {
            measurement = meter.measure(agent.session)
          }
          if (measurement.totalTokens >= spec.progressiveMaskTokens) {
            ranFoldReadsInPass = true
            if (this._foldSupersededFileReads(
              prune,
              agent.session,
              'below full compaction threshold',
              targetKey,
            )) {
              measurement = meter.measure(agent.session)
            }
          }
          if (measurement.totalTokens >= spec.progressiveMaskTokens) {
            ranFoldSearchesInPass = true
            if (await this._foldSupersededSearches(
              prune,
              agent.session,
              'below full compaction threshold',
              targetKey,
            )) {
              measurement = meter.measure(agent.session)
            }
          }
          if (measurement.totalTokens >= spec.progressiveMaskTokens) {
            const masked = prune.pruneAgedToolResults(agent.session)
            if (masked.pruned.length > 0) {
              this.ctx.logger.info(
                `progressive masking: pruned ${masked.pruned.length} aged tool result(s) `
                + `(-${masked.charsRemoved} chars) below full compaction threshold`,
              )
              measurement = meter.measure(agent.session)
              this.preCompactionCache.invalidateIfSuperseded(agent.session, targetKey)
            }
          }
        }
      }
      if (proactive !== undefined && proactive.enabled && proactiveThreshold !== undefined) {
        let eligibleForProactive = measurement.totalTokens >= proactiveThreshold
        const pickProactiveSelection = (): ProactiveFoldSelection | null => (
          selectProactiveFoldRange(agent.session, measurement, {
            // AgentFold protects active recent context by subtask boundary (`retainRecentSubtasks`)
            // so a short new user turn can immediately fold the heavy completed subtask before it.
            retainTokens: 0,
            minSpanTokens: proactive.minSpanTokens,
            minToolCalls: proactive.minToolCalls,
            retainRecentSubtasks: proactive.retainRecentSubtasks,
          }) ?? selectMarathonPrefixFoldRange(agent.session, measurement, {
            retainTokens: 0,
            minSpanTokens: proactive.minSpanTokens,
            minBatches: 6,
            retainRecentSteps: 3,
          })
        )
        // Run zero-cost deduplication, stale-read folding, and superseded-search folding
        // once (skipping passes already run above) before checking proactive AgentFold.
        if (eligibleForProactive && prune !== undefined) {
          if (!ranDedupInPass && this._deduplicateToolResults(
            prune,
            agent.session,
            'before proactive subtask fold',
            targetKey,
          )) {
            measurement = meter.measure(agent.session)
            eligibleForProactive = measurement.totalTokens >= proactiveThreshold
          }
          if (
            eligibleForProactive
            && !ranFoldReadsInPass
            && this._foldSupersededFileReads(
              prune,
              agent.session,
              'before proactive subtask fold',
              targetKey,
            )
          ) {
            measurement = meter.measure(agent.session)
            eligibleForProactive = measurement.totalTokens >= proactiveThreshold
          }
          if (
            eligibleForProactive
            && !ranFoldSearchesInPass
            && await this._foldSupersededSearches(
              prune,
              agent.session,
              'before proactive subtask fold',
              targetKey,
            )
          ) {
            measurement = meter.measure(agent.session)
            eligibleForProactive = measurement.totalTokens >= proactiveThreshold
          }
        }
        if (eligibleForProactive) {
          let selection = pickProactiveSelection()
          if (selection !== null && prune !== undefined) {
            const prePruneSkipKey = `${selection.start}:${selection.end}:${agent.session.surface.replaceGeneration}:${agent.session.surface.contentGeneration}`
            if (this.skippedProactiveSpans.get(agent.session)?.has(prePruneSkipKey) !== true) {
              if (prune.pruneSession(agent.session).pruned.length > 0) {
                measurement = meter.measure(agent.session)
                this.preCompactionCache.invalidateIfSuperseded(agent.session, targetKey)
                eligibleForProactive = measurement.totalTokens >= proactiveThreshold
                selection = eligibleForProactive ? pickProactiveSelection() : null
              }
            }
          }
          if (eligibleForProactive && selection !== null) {
            const skipKey = `${selection.start}:${selection.end}:${agent.session.surface.replaceGeneration}:${agent.session.surface.contentGeneration}`
            const skipped = this.skippedProactiveSpans.get(agent.session)
            if (skipped?.has(skipKey) !== true) {
              try {
                const folded = await compactSurfaceRegion(
                  this.regionDependencies(),
                  agent.session,
                  selection.start,
                  selection.end,
                  agent,
                  { owner: 'current-turn', stability: 'whole-surface', foldMode: selection.mode },
                  signal,
                )
                this.skippedProactiveSpans.delete(agent.session)
                measurement = meter.measure(agent.session)
                this._maybeStartPreCompaction(agent, measurement, spec, targetKey, signal)
                return folded
              } catch (proactiveError: unknown) {
                if (signal.aborted) throw proactiveError
                const bucket = skipped ?? new Set<string>()
                bucket.add(skipKey)
                this.skippedProactiveSpans.set(agent.session, bucket)
                const reason = proactiveError instanceof Error ? proactiveError.message : String(proactiveError)
                this.ctx.logger.warn(`proactive subtask fold skipped below threshold: ${reason}`)
              }
            }
          }
        }
      }
      this._maybeStartPreCompaction(agent, measurement, spec, targetKey, signal)
      return null
    }

    // Once pressure qualifies, land the model-free deduplication, stale
    // file-read folding, superseded search folding, and pruning passes before
    // choosing a summary range, then remeasure through the singleton replay fold.
    if (prune !== undefined) {
      if (this._deduplicateToolResults(prune, agent.session, 'before compaction', targetKey)) {
        measurement = meter.measure(agent.session)
      }
      if (
        measurement.totalTokens >= spec.thresholdTokens
        && this._foldSupersededFileReads(prune, agent.session, 'before compaction', targetKey)
      ) {
        measurement = meter.measure(agent.session)
      }
      if (
        measurement.totalTokens >= spec.thresholdTokens
        && await this._foldSupersededSearches(prune, agent.session, 'before compaction', targetKey)
      ) {
        measurement = meter.measure(agent.session)
      }
      if (
        measurement.totalTokens >= spec.thresholdTokens
        && prune.pruneSession(agent.session).pruned.length > 0
      ) {
        measurement = meter.measure(agent.session)
        this.preCompactionCache.invalidateIfSuperseded(agent.session, targetKey)
      }
    }
    if (measurement.totalTokens < spec.thresholdTokens) return null

    let result: CompactionResult | null = null
    for (let attempt = 0; attempt <= spec.compactionRetries; attempt += 1) {
      const range = selectCompactableRange(agent.session, measurement, spec.retainTokens)
      if (range === null) {
        /* v8 ignore else -- concrete replacement preserves a compactable checkpoint; subclass hooks cannot mutate it. */
        if (result === null) return null
        /* v8 ignore next -- paired with the defensive post-success branch above. */
        break
      }
      result = await this.compactRegion(range.start, range.end, agent, signal)
      measurement = meter.measure(agent.session)
      if (measurement.totalTokens < spec.thresholdTokens) return result
    }

    throw new Error(
      `compaction still above threshold after ${spec.compactionRetries + 1} compaction attempts `
      + `(${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
    )
  }

  /**
   * Compact one inclusive positional range from the agent-owned surface using
   * the effective token meter for all retention and shrink pricing.
   * @param start - inclusive first surface-node seq.
   * @param end - inclusive last surface-node seq.
   * @param agent - owner of the target session, used by the summarizer.
   * @param signal - optional summarization cancellation signal.
   * @returns the successful durable compaction result.
   */
  override async compactRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    return compactSurfaceRegion(
      this.regionDependencies(),
      agent.session,
      start,
      end,
      agent,
      { owner: 'current-turn', stability: 'whole-surface' },
      signal,
    )
  }

  /**
   * Force one useful idle-session compaction below the pressure threshold, and
   * resolve only after its standalone marker pair is durably checkpointed.
   * @param agent - idle agent whose next-turn admission this call reserves.
   * @param signal - cancellation scoped to this compaction request.
   * @param sourceCommandId - initiating command identity for presentation correlation.
   * @returns the committed result, or `null` when no safe useful range exists.
   */
  override compactNow(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
    options?: ManualCompactionOptions,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    const focusInstruction = options?.focus?.trim()
    try {
      return agent.runMaintenance(async (agentSignal) => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          const range = selectCompactableRange(
            agent.session,
            this.ctx.tokenMeter.measure(agent.session),
            0,
          )
          if (range === null) return null
          return await compactSurfaceRegion(
            this.regionDependencies(),
            agent.session,
            range.start,
            range.end,
            agent,
            {
              owner: null,
              stability: 'selected-span',
              ...sourceCommandId === undefined ? {} : { sourceCommandId },
              ...focusInstruction !== undefined && focusInstruction.length > 0 ? { focusInstruction } : {},
              flush: async () => {
                await this.ctx.sessions.flush(agent.session)
              },
            },
            operationSignal,
          )
        } catch (error: unknown) {
          if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
            throw new ManualCompactionError(
              'cancelled',
              'manual compaction was cancelled',
              { cause: error },
            )
          }
          operationSignal.throwIfAborted()
          throw error
        }
      })
    } catch (error: unknown) {
      throw new ManualCompactionError(
        'busy',
        'manual compaction requires an idle agent with no waking queued work',
        { cause: error },
      )
    }
  }

  /**
   * Proactively fold one completed heavy subtask span (`granular`) or consolidate earlier
   * completed subtasks (`deep`) using AgentFold boundary selection, working both inside an
   * open turn and on an idle session.
   * @param agent - Target agent whose surface is inspected and folded.
   * @param signal - Cancellation signal forwarded to summarization.
   * @param options - Optional thresholds, mode override, and command id.
   * @returns Committed compaction result, or `null` when no eligible completed subtask exists.
   */
  async foldCompletedSubtask(
    agent: Agent,
    signal: AbortSignal,
    options: FoldCompletedSubtaskOptions = {},
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    const base = this.config.proactiveFold ?? DEFAULT_PROACTIVE_FOLD_CONFIG
    const selectFromCurrent = (): ProactiveFoldSelection | null => selectProactiveFoldRange(
      agent.session,
      this.ctx.tokenMeter.measure(agent.session),
      {
        retainTokens: options.retainTokens ?? 0,
        minSpanTokens: options.minSpanTokens ?? base.minSpanTokens,
        minToolCalls: options.minToolCalls ?? base.minToolCalls,
        retainRecentSubtasks: options.retainRecentSubtasks ?? base.retainRecentSubtasks,
        ...options.mode === undefined ? {} : { preferredMode: options.mode },
      },
    )

    if (agent.status === 'idle') {
      let running: Promise<CompactionResult | null>
      try {
        running = agent.runMaintenance(async (agentSignal) => {
          const operationSignal = AbortSignal.any([agentSignal, signal])
          try {
            operationSignal.throwIfAborted()
            const selection = selectFromCurrent()
            if (selection === null) return null
            return await compactSurfaceRegion(
              this.regionDependencies(),
              agent.session,
              selection.start,
              selection.end,
              agent,
              {
                owner: null,
                stability: 'selected-span',
                foldMode: selection.mode,
                ...options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId },
                flush: async () => {
                  await this.ctx.sessions.flush(agent.session)
                },
              },
              operationSignal,
            )
          } catch (error: unknown) {
            if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
              throw new ManualCompactionError(
                'cancelled',
                'subtask compaction was cancelled',
                { cause: error },
              )
            }
            operationSignal.throwIfAborted()
            throw error
          }
        })
      } catch (error: unknown) {
        throw new ManualCompactionError(
          'busy',
          'idle subtask folding requires an idle agent with no waking queued work',
          { cause: error },
        )
      }
      return await running
    }

    const selection = selectFromCurrent()
    if (selection === null) return null
    return compactSurfaceRegion(
      this.regionDependencies(),
      agent.session,
      selection.start,
      selection.end,
      agent,
      { owner: 'current-turn', stability: 'whole-surface', foldMode: selection.mode },
      signal,
    )
  }

  /** Run 0-LLM lossless duplicate tool-result deduplication and invalidate stale pre-compaction on shrink. */
  private _deduplicateToolResults(
    prune: Layer1CapablePruner,
    session: Session,
    phase: string,
    targetKey?: string,
  ): boolean {
    const deduped = prune.deduplicateRepeatedToolResults(session)
    if (deduped.pruned.length === 0) return false
    this.ctx.logger.info(
      `duplicate tool-result deduplication: replaced ${deduped.pruned.length} duplicate tool result(s) `
      + `(-${deduped.charsRemoved} chars) ${phase}`,
    )
    this.preCompactionCache.invalidateIfSuperseded(session, targetKey)
    return true
  }

  /** Run 0-LLM stale file-read folding and invalidate stale pre-compaction on shrink. */
  private _foldSupersededFileReads(
    prune: Layer1CapablePruner,
    session: Session,
    phase: string,
    targetKey?: string,
  ): boolean {
    const folded = prune.foldSupersededFileReads(session)
    if (folded.pruned.length === 0) return false
    this.ctx.logger.info(
      `stale file-read folding: replaced ${folded.pruned.length} stale read(s) `
      + `(-${folded.charsRemoved} chars) ${phase}`,
    )
    this.preCompactionCache.invalidateIfSuperseded(session, targetKey)
    return true
  }

  /** Run 0-LLM superseded search/outline folding and invalidate stale pre-compaction on shrink. */
  private async _foldSupersededSearches(
    prune: Layer1CapablePruner,
    session: Session,
    phase: string,
    targetKey?: string,
  ): Promise<boolean> {
    if (prune.foldSupersededSearches === undefined) return false
    const folded = await prune.foldSupersededSearches(session)
    if (folded.pruned.length === 0) return false
    const charsDetail = folded.charsRemoved === undefined ? '' : ` (-${folded.charsRemoved} chars)`
    this.ctx.logger.info(
      `superseded search folding: replaced ${folded.pruned.length} obsolete search result(s)`
      + `${charsDetail} ${phase}`,
    )
    this.preCompactionCache.invalidateIfSuperseded(session, targetKey)
    return true
  }

  /**
   * Launch non-blocking background pre-compaction when pressure crosses
   * `spec.preCompactTokens` below `spec.thresholdTokens`, without awaiting its
   * completion so the active turn experiences zero stall.
   */
  private _maybeStartPreCompaction(
    agent: Agent,
    measurement: TokenMeasurement,
    spec: ResolvedCompactSpec,
    targetKey: string,
    signal: AbortSignal,
  ): void {
    this.preCompactionCache.invalidateIfSuperseded(agent.session, targetKey)
    if (signal.aborted || spec.preCompactTokens <= 0 || measurement.totalTokens < spec.preCompactTokens) {
      return
    }
    const range = selectCompactableRange(agent.session, measurement, spec.retainTokens)
    if (range === null) return

    const nodes = agent.session.surface.nodes
    const startIdx = nodes.indexOf(range.start)
    const endIdx = nodes.indexOf(range.end)
    if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) return
    const shadowedSeqs = nodes.slice(startIdx, endIdx + 1)

    const key = buildPreCompactionKey(agent.session, range.start, range.end, shadowedSeqs, targetKey, 'deep')
    if (this.preCompactionCache.hasMatching(agent.session, key)) return

    let spanTokens = 0
    for (let idx = startIdx; idx <= endIdx; idx += 1) {
      const node = measurement.nodes[idx]
      if (node !== undefined) {
        if (idx === 0) {
          // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
          const headEvent = agent.session.eventAt(node.seq)
          if (headEvent?.type === 'system/message') continue
        }
        spanTokens += node.tokens
      }
    }
    const input = buildSummarizationInput(agent.session, shadowedSeqs)
    this.preCompactionCache.start(
      agent.session,
      key,
      bgSignal => this.summarize(input, agent, bgSignal, spanTokens),
      (error) => {
        const reason = error instanceof Error ? error.message : String(error)
        this.ctx.logger.warn(`background pre-compaction failed: ${reason}`)
      },
    )
  }

  /** Bind the effective token meter and dynamically dispatched summarizer hook. */
  private regionDependencies(): Parameters<typeof compactSurfaceRegion>[0] {
    return {
      meter: this.ctx.tokenMeter,
      summarize: (input, owner, abort, spanTokens) => this.summarize(input, owner, abort, spanTokens),
      recover: (error, agent, sourceEventSeqs, signal) => this.ctx.waterfall('compaction/summary-error', {
        session: agent.session,
        sourceEventSeqs,
        error,
        ...signal === undefined ? {} : { signal },
      }, () => false),
      consumePreCompaction: (session, selection, owner, foldMode, abort) => {
        if (foldMode === 'granular') {
          return Promise.resolve(null)
        }
        const key = buildPreCompactionKey(
          session,
          selection.start,
          selection.end,
          selection.shadowedSeqs,
          resolveTargetKey(owner),
          foldMode ?? 'deep',
        )
        return this.preCompactionCache.consume(session, key, abort)
      },
    }
  }
}

export default BasicCompactionEngine
