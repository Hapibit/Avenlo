/**
 * Basic replay-aware compaction backend fusing upstream 0.4 compaction with
 * Avenlo's Hybrid Compaction 5 Contracts (KV-Cache conservation, AgentFold,
 * PreCompactionCache, 8-section anchors + independent quotas, and Layer-1 pruner).
 *
 * @module @deepseek-ai/dsh-compaction-basic
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  CompactionEngine,
  ManualCompactionError,
  compactCheckpointSource,
  toolPairingBalancedAfter,
} from '@deepseek-ai/dsh-compaction'
import type { CompactionResult, CompactionTrigger } from '@deepseek-ai/dsh-compaction'
import type { CompactionId } from '@deepseek-ai/dsh-compaction/types'
import type { EpochHeader, Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError, createUserMessage, errorChain } from '@deepseek-ai/dsh-llm'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { Agent, ModelSelection, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
import { estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
// Type-only: makes the optional sibling service available to `ctx.get()`.
import type { ToolResultPruner } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import {
  DEFAULT_PROACTIVE_FOLD_CONFIG,
  detectSubtaskSpans,
  selectMarathonPrefixFoldRange,
  selectProactiveFoldRange,
  type CompactionFoldMode,
  type ProactiveFoldConfig,
  type ProactiveFoldSelection,
} from './agent-fold.ts'
import { answeredRouteProjectionDefinition } from './answered-route.ts'
import type { AnsweredRoute } from './answered-route.ts'
import {
  resolveCompactSpec,
  resolveConfig,
  resolveProactiveFoldThresholdTokens,
  resolveQuoteTokens,
  resolveTargetPolicy,
  TargetPressureConfigError,
} from './config.ts'
import {
  buildPreCompactionKey,
  computeToolsDigest,
  formatAnsweredRouteKey,
  matchPreCompactionPrefixSpan,
  MAX_PRECOMPACT_REFRESH_TOKENS,
  MIN_PRECOMPACT_REFRESH_NODES,
  MIN_PRECOMPACT_REFRESH_TOKENS,
  PRECOMPACT_REFRESH_TOKEN_RATIO,
  PreCompactionCache,
} from './precompact.ts'
import {
  assertNoActiveCompaction,
  buildSummarizationInput,
  captureSurfaceMeasurement,
  compactSurfaceRegion,
  measureAtCurrentRevision,
  selectCompactableRange,
  type CompactionTransactionOptions,
  type MeasuredSurfaceSnapshot,
} from './region.ts'
import { frameSummary, isSummaryInputFailure, isSummarySizeFailure, summarizeWithLlm } from './summarizer.ts'
import type { SummarizationInput, SummaryResult, SummaryRoute } from './summarizer.ts'
import type {
  BasicCompactionConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
} from './types.ts'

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
  BuildPreCompactionKeyParams,
  CachedBareSummary,
  PreCompactionCacheOptions,
  PreCompactionEntrySnapshot,
  PreCompactionKey,
  PreCompactionPrefixMatchCriteria,
} from './precompact.ts'
export type { StructuredCheckpointAnchors } from './summarizer.ts'
export type {
  BasicCompactionConfig,
  CompactionPolicyConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedRetention,
  ResolvedTargetPolicy,
  ToolResultLimits,
} from './types.ts'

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

/** Optional manual compaction parameters (such as focus instruction). */
export interface ManualCompactionOptions {
  /** Optional user-supplied focus directive prioritizing specific context to preserve. */
  readonly focus?: string
}

/** Minimal structural contract for optional `ctx.auxiliaryModel` without cross-package build coupling. */
interface AuxiliaryModelPort {
  resolveForTask?(
    task: {
      readonly id: string
      readonly defaultModel: 'auxiliary'
      readonly defaultEffort: 'lowest'
    },
    primary?: SummaryRoute,
    signal?: AbortSignal,
    options?: {
      readonly allowPrimaryFallback?: boolean
      readonly reserveBudget?: boolean
      readonly estimatedTokens?: number
      readonly creditId?: string
    },
  ): Promise<{ readonly route: SummaryRoute; readonly release?: () => void | Promise<void> }>
  reserveBudget?(
    request: {
      readonly taskId: string
      readonly route: SummaryRoute
      readonly estimatedTokens?: number
      readonly creditId?: string
    },
    signal?: AbortSignal,
  ): Promise<{ readonly allowed: boolean; readonly reason?: string; readonly release?: () => void | Promise<void> }>
}

/** Local structural extension for optional Layer-1 pruner capabilities without cross-package build coupling. */
interface OptionalLayer1PruneResult {
  readonly pruned: readonly unknown[]
  readonly charsRemoved?: number
}

interface OptionalLayer1SavingsEstimate {
  readonly totalCharsSaved: number
}

interface OptionalLayer1SavingsOptions {
  readonly aged?: {
    readonly protectRecentUserTurns?: number
    readonly agedThresholdChars?: number
    readonly agedHeadChars?: number
    readonly agedTailChars?: number
    readonly protectedToolNames?: readonly string[]
  }
}

interface Layer1CapablePruner {
  readonly config?: {
    readonly thresholdChars: number
    readonly headChars: number
    readonly tailChars: number
  }
  readonly pruneSession: ToolResultPruner['pruneSession']
  readonly pruneAgedToolResults?: (session: Session) => OptionalLayer1PruneResult
  readonly deduplicateRepeatedToolResults?: (session: Session) => OptionalLayer1PruneResult
  readonly foldSupersededFileReads?: (session: Session) => OptionalLayer1PruneResult
  readonly foldSupersededSearches?: (
    session: Session,
  ) => OptionalLayer1PruneResult | Promise<OptionalLayer1PruneResult>
  readonly estimateLayer1Savings?: (
    session: Session,
    options?: OptionalLayer1SavingsOptions,
  ) => OptionalLayer1SavingsEstimate
}

/** Sum route-priced tokens across an inclusive node index slice. */
function sumNodeTokens(
  nodes: TokenMeasurement['nodes'],
  fromIdx: number,
  toIdxInclusive: number,
): number {
  let total = 0
  for (let i = fromIdx; i <= toIdxInclusive; i += 1) {
    const node = nodes[i]
    if (node !== undefined) total += node.tokens
  }
  return total
}

/** Minimum checkpoint headroom required before reusing an unmeasured pending prefix span. */
function minPreCompactSafeHeadroom(thresholdTokens: number, cachedRangeTokens: number): number {
  const desired = Math.max(256, Math.floor(thresholdTokens * PRECOMPACT_REFRESH_TOKEN_RATIO))
  return Math.min(Math.floor(cachedRangeTokens / 2), desired)
}

/** Detach a route that names both provider and model; any other value is no route. */
function completeRoute(route: { provider?: string; model?: string } | undefined): SummaryRoute | undefined {
  if (route?.provider === undefined || route.provider.length === 0
    || route.model === undefined || route.model.length === 0) return undefined
  return { provider: route.provider, model: route.model }
}

/**
 * The header a step on a newly selected route will request under, or undefined
 * when the selection keeps the latest durable route. The previous reasoning
 * effort never carries over; a previous output cap carries over only when the
 * caller set it, so the destination adapter materializes its own defaults.
 */
function switchedHeader(previous: EpochHeader | undefined, selection: Readonly<ModelSelection>): EpochHeader | undefined {
  if (previous === undefined || completeRoute(previous.config) === undefined) return undefined
  if (previous.config.provider === selection.provider && previous.config.model === selection.model) return undefined
  const config: LlmCallConfig = { ...previous.config, ...selection }
  if (selection.reasoningEffort === undefined) delete config.reasoningEffort
  if (previous.adapterDefaults?.maxTokens === true) delete config.maxTokens
  const header: EpochHeader = { ...previous, config }
  delete header.adapterDefaults
  return header
}

/** Resolve the exact provider/model durably routed for the latest request. */
function routedTarget(session: Session): SummaryRoute | undefined {
  return completeRoute(session.requestHeader()?.config)
}

/**
 * Output tokens the routed request reserves, which the provider charges to the
 * same window as the prompt. The effective envelope's own cap wins; otherwise
 * the adapter's per-request default, which the adapter materializes when that
 * envelope omits one. No declared cap means no reservation.
 */
function reservedCompletionTokens(header: EpochHeader, defaultMaxTokens: number | undefined): number {
  return header.config.maxTokens ?? defaultMaxTokens ?? 0
}

/**
 * Resolve the route that summarizes the conversation and selects its policy
 * override. The route that last answered already accepted this history; the
 * latest header may name a route whose only request overflowed.
 * @param agent - supplies the latest header and the live fallback options.
 * @param answered - route recorded on the latest assistant message; `null` before the first one.
 * @returns the first complete route among `answered`, the latest header, and the agent options.
 */
function conversationTarget(
  agent: Agent,
  answered: AnsweredRoute,
): SummaryRoute | undefined {
  return completeRoute(answered ?? undefined) ?? routedTarget(agent.session) ?? completeRoute(agent.options)
}

/** Resolve the canonical `provider/model` route key for pre-compaction matching. */
function resolveTargetKey(agent: Agent, answered: AnsweredRoute): string {
  const target = conversationTarget(agent, answered)
  return target === undefined ? '' : `${target.provider}/${target.model}`
}

/** Schemas of the policy fields shared by the default policy and exact model overrides. */
const policySchemas = {
  thresholdRatio: z.number(),
  headroomTokens: z.number().step(1).min(0),
  retainTail: z.boolean(),
  retainRatio: z.number(),
  retainTokens: z.number().step(1).min(0),
  quoteRatio: z.number(),
  quoteTokens: z.number().step(1).min(0),
  quoteBeforeSummary: z.boolean(),
  includeFailedToolCalls: z.boolean(),
  summarizationProvider: z.string(),
  summarizationModel: z.string(),
  maxTokens: z.number().step(1).min(1),
  minSummaryTokens: z.number().step(1).min(1),
  maxSummaryOmissions: z.number().step(1).min(0),
  summaryToolResultLimits: z.object({
    thresholdChars: z.number().step(1).min(1),
    headChars: z.number().step(1).min(0),
    tailChars: z.number().step(1).min(0),
  }),
  maxPressureFailures: z.number().step(1).min(1),
  maxOverflowRetries: z.number().step(1).min(0),
  progressiveMaskRatio: z.union([z.number(), z.const(false)]),
  preCompactRatio: z.union([z.number(), z.const(false)]),
  maxThresholdTokens: z.number().step(1).min(1),
  maxReservedCompletionTokens: z.number().step(1).min(0),
  maxProgressiveMaskTokens: z.number().step(1).min(1),
  maxRetainTokens: z.number().step(1).min(1),
}

const modelPolicy: z<ModelCompactPolicyConfig> = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  ...policySchemas,
})

const proactiveFoldSchema: z<ProactiveFoldConfig> = z.object({
  enabled: z.boolean(),
  triggerRatio: z.number(),
  minSpanTokens: z.number().step(1).min(1),
  minToolCalls: z.number().step(1).min(0),
  retainRecentSubtasks: z.number().step(1).min(1),
})

/**
 * Dependency-light compaction backend using `ctx.tokenMeter` for pressure,
 * recent-dialogue budgets, cited source events, and summary-convergence pricing.
 *
 * `summarize()` is the sole subclass customization hook; the replay and durable
 * mutation strategy stays fixed so every pricing decision uses the singleton
 * token meter.
 */
export class BasicCompactionEngine extends CompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections']

  static Config: z<BasicCompactionConfig> = z.object({
    ...policySchemas,
    modelPolicies: z.array(modelPolicy),
    auto: z.boolean(),
    proactiveFold: proactiveFoldSchema,
  })

  /** Resolved and validated compaction configuration. */
  readonly config: ResolvedConfig

  private readonly warnedPressureConfigTargets = new Set<string>()
  private readonly overflowRetries = new WeakMap<Agent, number>()
  private readonly overflowAgents = new WeakMap<Session, Agent>()
  /** Consecutive failed step-boundary compactions per agent, counted for one routed provider/model. */
  private readonly pressureFailures = new WeakMap<Agent, { target: string; count: number }>()
  private readonly skippedProactiveSpans = new WeakMap<Session, Set<string>>()
  /** One-shot revision-stamped measurement from a lowered-cap cut check to its `beforeResend` recovery. */
  private readonly pendingCutMeasurements = new WeakMap<Session, MeasuredSurfaceSnapshot>()
  private readonly preCompactionCache = new PreCompactionCache()
  private readonly preCompactAuxRoutes = new WeakMap<Session, string>()
  /** Registered at construction; `summarize()` awaits it, so no read precedes readiness. */
  private readonly answeredRoute: Promise<ProjectionHandle<AnsweredRoute>>

  constructor(ctx: Context, config: BasicCompactionConfig = {}) {
    super(ctx)
    this.config = resolveConfig(config)
    this.answeredRoute = this.ctx.sessionProjections.register(answeredRouteProjectionDefinition)
    this._registerPreCompactionLifecycle()
    if (this.config.auto) this._registerAutomaticCompaction()
  }

  /** Fail plugin activation when the answered-route projection cannot register. */
  protected async [Service.init](): Promise<void> {
    await this.answeredRoute
  }

  /**
   * Wire deterministic abort and invalidation of background pre-compaction work
   * on plugin teardown, session/agent disposal, surface replacements, route
   * changes, answered-route changes, and superseded idle transitions.
   */
  private _registerPreCompactionLifecycle(): void {
    const { ctx } = this
    ctx.effect(() => () => {
      this.preCompactionCache.dispose()
    }, 'compaction-basic: pre-compaction cache')
    ctx.on('session/disposed', (session) => {
      this.pendingCutMeasurements.delete(session)
      this.preCompactAuxRoutes.delete(session)
      this.preCompactionCache.invalidate(session)
    })
    ctx.on('agent/disposed', ({ agent }) => {
      this.pendingCutMeasurements.delete(agent.session)
      this.preCompactAuxRoutes.delete(agent.session)
      this.preCompactionCache.invalidate(agent.session)
    })
    ;(ctx as { on(event: string, listener: () => void): () => void }).on('auxiliary-model/changed', () => {
      this.preCompactionCache.invalidateAll()
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') {
        void this.answeredRoute.then((handle) => {
          const answered = handle.stateOf(agent.session)
          this.preCompactionCache.invalidateIfSuperseded(
            agent.session,
            resolveTargetKey(agent, answered),
            answered,
          )
        }).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          this.ctx.logger.warn(`pre-compaction idle invalidation failed: ${message}`)
        })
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
      if (event.type === 'assistant/message') {
        const { provider, model } = event.data.message.source
        if (`${provider}/${model}` !== key.answeredRouteKey) {
          this.preCompactionCache.invalidate(session)
        }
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
   * Register between-step pressure, model-switch pressure, and request-overflow
   * recovery. Pressure and overflow dispatch through `compactIfNeeded`; a model
   * switch prices the step's selected route at pre-step, before the claimed
   * input is committed to the step. All summaries use `summarize`.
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
      { agent, signal, modelSelection },
      next,
    ): Promise<PreStepDecision> => {
      if (signal.aborted) return next()
      const switched = switchedHeader(agent.session.requestHeader(), modelSelection)
      if (switched !== undefined) {
        // The step's route is fixed here, and the claimed input is still
        // recoverable: a failure returns it to the queue instead of losing it
        // behind `step/start`. The previous route summarizes the history.
        try {
          const result = await this.compactPressure(agent, switched, signal, true)
          if (result !== null) logResult(result, 'model switch')
        } catch (error: unknown) {
          signal.throwIfAborted()
          const message = error instanceof Error ? error.message : String(error)
          throw new LlmError(
            `Cannot switch to ${modelSelection.provider}/${modelSelection.model}: context compaction failed: ${message}. `
            + 'The previous request model is preserved; retry or select a model with a larger context window.',
            'MODEL_SWITCH_COMPACTION_FAILED',
            { cause: error },
          )
        }
        return next()
      }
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

    ctx.on('agent/request-finish', async (
      { agent, reason, signal },
      next,
    ) => {
      // LlmRuntime lowers a request's output cap to the room its input leaves and reports that cap
      // on a reply cut there; the reply is sent again.
      const cut = reason.kind === 'max-tokens' && reason.maxTokens !== undefined
      const overflowed = (reason.kind === 'error' || reason.kind === 'aborted')
        && reason.failure.code === CONTEXT_WINDOW_EXCEEDED_CODE
      if ((!cut && !overflowed) || signal.aborted) return next()
      this.overflowAgents.set(agent.session, agent)
      const target = routedTarget(agent.session)
      if (target === undefined) return next()
      const policy = resolveTargetPolicy(this.config, target)
      const retries = this.overflowRetries.get(agent) ?? 0
      if (retries >= policy.maxOverflowRetries) return next()

      // Resolves whether the compaction replaced the surface the retry is built from.
      const recover = async (): Promise<boolean> => {
        const generation = agent.session.surface.replaceGeneration
        let result: CompactionResult | null
        try {
          result = await this.compactIfNeeded(agent, 'context-overflow', signal)
        } catch (recoveryError: unknown) {
          const message = recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
          // A model-free prune can land before later summary work fails. That
          // durable reduction is sufficient retry proof; do not discard it just
          // because the optional second phase threw. Cancellation still wins.
          if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
            ctx.logger.warn(
              `context-overflow compaction failed after durable surface progress: ${message}; `
              + 'retrying from the replacement surface',
            )
            return true
          }
          const unrecovered = cut ? 'sending the request again unchanged' : 'preserving the original request error'
          ctx.logger.warn(
            `context-overflow compaction failed: ${message}; ${signal.aborted
              ? 'cancellation prevents retry'
              : unrecovered}`,
          )
          return false
        }
        if (signal.aborted || agent.session.surface.replaceGeneration <= generation) return false
        if (result !== null) logResult(result, 'context overflow recovery')
        return true
      }

      if (cut) {
        const measured = captureSurfaceMeasurement(agent.session, this.ctx.tokenMeter.measure(agent.session))
        if (selectCompactableRange(agent.session, measured.measurement, 0, false) === null) {
          return next()
        }
        this.pendingCutMeasurements.set(agent.session, measured)
        // A reply cut at a lowered output cap is sent again once, whether or not the compaction succeeds.
        this.overflowRetries.set(agent, retries + 1)
        return { kind: 'retry', beforeResend: async () => { await recover() } }
      }
      if (!await recover()) return next()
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
    const header = agent.session.requestHeader()
    const target = routedTarget(agent.session) ?? completeRoute(agent.options)
    if (target === undefined) return undefined
    try {
      const policy = resolveTargetPolicy(this.config, target)
      const reserved = header === undefined ? 0 : reservedCompletionTokens(header, undefined)
      const spec = resolveCompactSpec(policy, contextWindow, reserved)
      return spec.thresholdTokens > 0 ? spec.thresholdTokens : undefined
    } catch (error: unknown) {
      if (error instanceof TargetPressureConfigError) return undefined
      throw error
    }
  }

  /**
   * Summarize the replayed conversation region through a direct one-shot
   * `ctx.llm.stream()` call whose prefix reuses the conversation's own system
   * prompt, tools, and messages so the provider's KV cache is not invalidated.
   * Without a configured summary target the call goes to the route recorded
   * on the latest assistant message, then the latest request header, then the
   * agent options. When that route fails for a reason other than the request's
   * input or cancellation, the call is repeated once on the model currently
   * selected for the next request, under that model's policy.
   * Override this sole hook for a template or remote summarizer.
   * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
   * @param agent - supplies the session history, fallback model, and session id.
   * @param signal - optional cancellation forwarded to the adapter.
   * @returns safe text summary blocks and the exact auxiliary call envelope and output.
   */
  protected async summarize(
    input: SummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<SummaryResult> {
    const target = conversationTarget(agent, (await this.answeredRoute).stateOf(agent.session))
    const config = target === undefined
      ? this.config
      : resolveTargetPolicy(this.config, target)
    try {
      return await summarizeWithLlm(this.ctx, config, input, agent, target, signal)
    } catch (error: unknown) {
      if (signal?.aborted === true || target === undefined
        || config.summarizationProvider.length > 0 || isSummaryInputFailure(error)) throw error
      const selected = completeRoute(agent.model.current())
      if (selected === undefined
        || (selected.provider === target.provider && selected.model === target.model)) throw error
      this.ctx.logger.warn(
        `compaction summary on ${target.provider}/${target.model} failed: ${errorChain(error)}; `
        + `retrying on the selected model ${selected.provider}/${selected.model}`,
      )
      return summarizeWithLlm(this.ctx, resolveTargetPolicy(this.config, selected), input, agent, selected, signal)
    }
  }

  /**
   * Compact for replayed step-boundary pressure or one provider-confirmed context
   * overflow. Both triggers price the latest durable routed request envelope;
   * overflow bypasses the normal threshold so it can force one useful balanced
   * reduction. Either way the answered history becomes one checkpoint. Pressure
   * leaves tool results no assistant message has followed after the checkpoint;
   * overflow recovery replaces them too.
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
    const header = agent.session.requestHeader()
    if (header === undefined || routedTarget(agent.session) === undefined) return null
    switch (trigger) {
      case 'pressure':
        return this.compactStepPressure(agent, header, signal)
      case 'context-overflow': {
        const prune: Layer1CapablePruner | undefined = this.ctx.get('toolResultPruner')
        if (prune !== undefined) {
          const outcome = prune.pruneSession(agent.session)
          if (outcome.pruned.length > 0) {
            this.preCompactionCache.invalidateIfSuperseded(agent.session)
          }
        }
        const pendingCut = this.pendingCutMeasurements.get(agent.session)
        this.pendingCutMeasurements.delete(agent.session)
        const measured = measureAtCurrentRevision(this.ctx.tokenMeter, agent.session, pendingCut)
        const range = selectCompactableRange(agent.session, measured.measurement, 0, false)
        if (range === null) return null
        return this.compactRange(
          range.start,
          range.end,
          agent,
          {
            owner: 'current-turn',
            stability: 'whole-surface',
            ...this.routedBudgets(agent.session),
            initialMeasurement: measured,
          },
          signal,
        )
      }
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        assertNever(trigger, 'compaction trigger')
    }
  }

  /**
   * Step-boundary pressure on the routed model. After `maxPressureFailures`
   * consecutive failures, or one failure because the summary request does not
   * fit the context window, only the model-free pass runs, until a compaction
   * commits or the route changes. A failed attempt counts even when its own
   * compaction committed.
   */
  private async compactStepPressure(
    agent: Agent,
    header: EpochHeader,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    const target = `${header.config.provider}/${header.config.model}`
    const recorded = this.pressureFailures.get(agent)
    const failures = recorded?.target === target ? recorded.count : 0
    const maxFailures = resolveTargetPolicy(this.config, header.config).maxPressureFailures
    try {
      return await this.compactPressure(agent, header, signal, false, failures >= maxFailures)
    } catch (error: unknown) {
      if (!(error instanceof TargetPressureConfigError) && !signal.aborted) {
        const tooLarge = isSummarySizeFailure(error)
        const count = tooLarge ? maxFailures : failures + 1
        this.pressureFailures.set(agent, { target, count })
        if (count >= maxFailures) {
          this.ctx.logger.warn(
            `step compaction is paused ${tooLarge
              ? 'because the summary request does not fit the context window'
              : `after ${count} consecutive failures`} `
            + 'until a compaction succeeds or the model changes',
          )
        }
      }
      throw error
    }
  }

  /**
   * Price the proposed header; switch checks require history below its
   * threshold, and a paused step stops after the model-free pass.
   */
  private async compactPressure(
    agent: Agent,
    header: EpochHeader,
    signal: AbortSignal,
    requireBelowThreshold: boolean,
    summaryPaused = false,
  ): Promise<CompactionResult | null> {
    const target = header.config
    const policy = resolveTargetPolicy(this.config, target)
    const meter = this.ctx.tokenMeter
    let measured = captureSurfaceMeasurement(agent.session, meter.measure(agent.session, header), header)
    const refreshMeasurement = (): TokenMeasurement => {
      measured = measureAtCurrentRevision(meter, agent.session, measured, header)
      return measured.measurement
    }
    const prune: Layer1CapablePruner | undefined = this.ctx.get('toolResultPruner')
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
      reservedCompletionTokens(header, info.defaultMaxTokens),
    )

    const answered = (await this.answeredRoute).stateOf(agent.session)
    const summaryTargetKey = resolveTargetKey(agent, answered)

    if (measured.measurement.totalTokens < spec.thresholdTokens) {
      if (requireBelowThreshold || summaryPaused) return null
      const proactive = this.config.proactiveFold
      const proactiveThreshold = resolveProactiveFoldThresholdTokens(spec.thresholdTokens, proactive)

      let ranDedupInPass = false
      let ranFoldReadsInPass = false
      let ranFoldSearchesInPass = false

      // Pre-threshold 0-LLM progressive observation masking with KV-cache hysteresis.
      if (
        prune !== undefined
        && spec.progressiveMaskTokens > 0
        && measured.measurement.totalTokens >= spec.progressiveMaskTokens
      ) {
        const minReclaimableChars = Math.min(
          65_536,
          Math.max(1_024, Math.floor(spec.progressiveMaskTokens * 0.16 * 4)),
        )
        const inPreCompactBand = spec.preCompactTokens > 0
          && (this.preCompactionCache.has(agent.session) || measured.measurement.totalTokens >= spec.preCompactTokens)
        const estimatedSavings = prune.estimateLayer1Savings?.(agent.session)
        const approxSavedTokens = estimatedSavings === undefined
          ? 0
          : Math.ceil(estimatedSavings.totalCharsSaved / 3)
        const preCompactFloor = spec.preCompactTokens > 0
          ? Math.floor(spec.preCompactTokens * 0.9)
          : 0
        const yieldsToWarmPreCompaction = inPreCompactBand
          && estimatedSavings !== undefined
          && measured.measurement.totalTokens - approxSavedTokens >= preCompactFloor

        if (
          !yieldsToWarmPreCompaction
          && (estimatedSavings === undefined || estimatedSavings.totalCharsSaved >= minReclaimableChars)
        ) {
          ranDedupInPass = true
          if (this._deduplicateToolResults(prune, agent.session, 'below full compaction threshold', summaryTargetKey, answered)) {
            refreshMeasurement()
          }
          if (measured.measurement.totalTokens >= spec.progressiveMaskTokens) {
            ranFoldReadsInPass = true
            if (this._foldSupersededFileReads(prune, agent.session, 'below full compaction threshold', summaryTargetKey, answered)) {
              refreshMeasurement()
            }
          }
          if (measured.measurement.totalTokens >= spec.progressiveMaskTokens) {
            ranFoldSearchesInPass = true
            if (await this._foldSupersededSearches(prune, agent.session, 'below full compaction threshold', summaryTargetKey, answered)) {
              refreshMeasurement()
            }
          }
          if (measured.measurement.totalTokens >= spec.progressiveMaskTokens && prune.pruneAgedToolResults !== undefined) {
            const masked = prune.pruneAgedToolResults(agent.session)
            if (masked.pruned.length > 0) {
              const charsDetail = masked.charsRemoved === undefined ? '' : ` (-${masked.charsRemoved} chars)`
              this.ctx.logger.info(
                `progressive masking: pruned ${masked.pruned.length} aged tool result(s)`
                + `${charsDetail} below full compaction threshold`,
              )
              refreshMeasurement()
              this.preCompactionCache.invalidateIfSuperseded(agent.session, summaryTargetKey, answered)
            }
          }
        }
      }

      // Contract 2 — AgentFold proactive subtask folding below hard threshold (quoteTokens = 0 mutex).
      if (proactive !== undefined && proactive.enabled && proactiveThreshold !== undefined) {
        let eligibleForProactive = measured.measurement.totalTokens >= proactiveThreshold
        const pickProactiveSelection = (): ProactiveFoldSelection | null => {
          const spans = detectSubtaskSpans(agent.session, measured.measurement)
          return selectProactiveFoldRange(agent.session, measured.measurement, {
            retainTokens: 0,
            minSpanTokens: proactive.minSpanTokens,
            minToolCalls: proactive.minToolCalls,
            retainRecentSubtasks: proactive.retainRecentSubtasks,
            spans,
          }) ?? selectMarathonPrefixFoldRange(agent.session, measured.measurement, {
            retainTokens: 0,
            minSpanTokens: proactive.minSpanTokens,
            minBatches: 6,
            retainRecentSteps: 3,
            spans,
          })
        }

        if (eligibleForProactive) {
          let selection = pickProactiveSelection()
          if (selection !== null && prune !== undefined) {
            const prePruneSkipKey = `${selection.start}:${selection.end}:${agent.session.surface.replaceGeneration}:${agent.session.surface.contentGeneration}`
            if (
              this.skippedProactiveSpans.get(agent.session)?.has(prePruneSkipKey) !== true
              && this._shouldRunLayer1PruneBeforeSummary(
                prune,
                agent.session,
                measured.measurement.totalTokens,
                proactiveThreshold,
                spec.preCompactTokens,
              )
            ) {
              if (!ranDedupInPass && this._deduplicateToolResults(prune, agent.session, 'before proactive subtask fold', summaryTargetKey, answered)) {
                eligibleForProactive = refreshMeasurement().totalTokens >= proactiveThreshold
              }
              if (eligibleForProactive && !ranFoldReadsInPass
                && this._foldSupersededFileReads(prune, agent.session, 'before proactive subtask fold', summaryTargetKey, answered)) {
                eligibleForProactive = refreshMeasurement().totalTokens >= proactiveThreshold
              }
              if (eligibleForProactive && !ranFoldSearchesInPass
                && await this._foldSupersededSearches(prune, agent.session, 'before proactive subtask fold', summaryTargetKey, answered)) {
                eligibleForProactive = refreshMeasurement().totalTokens >= proactiveThreshold
              }
              if (
                eligibleForProactive
                && this._shouldRunLayer1PruneBeforeSummary(
                  prune,
                  agent.session,
                  measured.measurement.totalTokens,
                  proactiveThreshold,
                  spec.preCompactTokens,
                )
                && prune.pruneSession(agent.session).pruned.length > 0
              ) {
                const updated = refreshMeasurement()
                this.preCompactionCache.invalidateIfSuperseded(agent.session, summaryTargetKey, answered)
                eligibleForProactive = updated.totalTokens >= proactiveThreshold
              }
              selection = eligibleForProactive ? pickProactiveSelection() : null
            }
          }
          if (eligibleForProactive && selection !== null) {
            const skipKey = `${selection.start}:${selection.end}:${agent.session.surface.replaceGeneration}:${agent.session.surface.contentGeneration}`
            const skipped = this.skippedProactiveSpans.get(agent.session)
            if (skipped?.has(skipKey) !== true) {
              try {
                const folded = await this.compactRange(
                  selection.start,
                  selection.end,
                  agent,
                  {
                    owner: 'current-turn',
                    stability: 'whole-surface',
                    foldMode: selection.mode,
                    // Contract 2 mutex: quoteTokens = 0 when AgentFold folding is active.
                    quoteTokens: 0,
                    quoteBeforeSummary: spec.quoteBeforeSummary,
                    includeFailedToolCalls: spec.includeFailedToolCalls,
                    maxSummaryOmissions: spec.maxSummaryOmissions,
                    toolResultLimits: spec.summaryToolResultLimits,
                    ...(header === agent.session.requestHeader() ? { initialMeasurement: measured } : {}),
                  },
                  signal,
                )
                this.skippedProactiveSpans.delete(agent.session)
                if (!signal.aborted && spec.preCompactTokens > 0) {
                  await this._maybeStartPreCompaction(agent, refreshMeasurement(), spec, policy, answered, signal)
                } else {
                  this.preCompactionCache.invalidateIfSuperseded(agent.session, summaryTargetKey, answered)
                }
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

      await this._maybeStartPreCompaction(agent, measured.measurement, spec, policy, answered, signal)
      return null
    }

    // Only run Layer-1 in-place pruning when summary is paused OR read-only estimation
    // predicts pruning alone can drop below threshold (avoiding an LLM summary). When
    // summarization is unavoidable, skip in-place rewrites so the verbatim prefix hits
    // provider KV-Cache (Contract 1) and PreCompactionCache (Contract 3).
    let ranPruneAtThreshold = false
    if (
      prune !== undefined
      && (
        summaryPaused
        || this._shouldRunLayer1PruneBeforeSummary(
          prune,
          agent.session,
          measured.measurement.totalTokens,
          spec.thresholdTokens,
          spec.preCompactTokens,
        )
      )
    ) {
      ranPruneAtThreshold = true
      const outcome = prune.pruneSession(agent.session)
      if (outcome.pruned.length > 0) {
        this.preCompactionCache.invalidateIfSuperseded(agent.session, summaryTargetKey, answered)
      }
      refreshMeasurement()
    }
    if (measured.measurement.totalTokens < spec.thresholdTokens) return null
    if (summaryPaused) return null

    let range = selectCompactableRange(agent.session, measured.measurement, spec.retainTokens, true)
    // Last-resort tail rescue: if the uncompactable remainder alone already meets or
    // exceeds thresholdTokens (e.g. an oversized unread tool result after range.end),
    // no summary of `range` could converge below threshold without pruning first.
    if (
      !ranPruneAtThreshold
      && prune !== undefined
      && (range === null || measured.measurement.totalTokens - range.tokens >= spec.thresholdTokens)
    ) {
      const outcome = prune.pruneSession(agent.session)
      if (outcome.pruned.length > 0) {
        this.preCompactionCache.invalidateIfSuperseded(agent.session, summaryTargetKey, answered)
        refreshMeasurement()
        if (measured.measurement.totalTokens < spec.thresholdTokens) return null
        range = selectCompactableRange(agent.session, measured.measurement, spec.retainTokens, true)
      }
    }
    if (range === null) {
      if (!requireBelowThreshold) return null
      throw /* plain-error: Both callers report any failure by its message; the model-switch caller supplies the code. */ new Error(
        'no safe compaction range can reduce context below threshold '
        + `(${measured.measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
      )
    }
    const effectiveRange = this._resolveReusablePreCompactionRange(
      agent,
      measured.measurement,
      range,
      spec,
      summaryTargetKey,
      answered,
    )
    const result = await this.compactRange(
      effectiveRange.start,
      effectiveRange.end,
      agent,
      {
        owner: 'current-turn',
        stability: 'whole-surface',
        quoteTokens: spec.quoteTokens,
        quoteBeforeSummary: spec.quoteBeforeSummary,
        includeFailedToolCalls: spec.includeFailedToolCalls,
        checkpointLimitTokens: spec.thresholdTokens - (measured.measurement.totalTokens - effectiveRange.tokens),
        maxSummaryOmissions: spec.maxSummaryOmissions,
        toolResultLimits: spec.summaryToolResultLimits,
      },
      signal,
    )
    const afterCommit = refreshMeasurement()
    if (afterCommit.totalTokens < spec.thresholdTokens) return result

    throw /* plain-error: Both callers report any failure by its message; the model-switch caller supplies the code. */ new Error(
      'compaction still above threshold '
      + `(${afterCommit.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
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
    return this.compactRange(
      start,
      end,
      agent,
      {
        owner: 'current-turn',
        stability: 'whole-surface',
        ...this.routedBudgets(agent.session),
      },
      signal,
    )
  }

  /** Run one region transaction; a committed checkpoint ends a pause of step-boundary summaries. */
  private async compactRange(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    options: CompactionTransactionOptions,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    const result = await compactSurfaceRegion(
      this.regionDependencies(), agent.session, start, end, agent, options, signal,
    )
    this.pressureFailures.delete(agent)
    return result
  }

  /**
   * Force one useful idle-session compaction below the pressure threshold, and
   * resolve only after its standalone marker pair is durably checkpointed. Tool
   * results no assistant message has followed stay after the checkpoint.
   * @param agent - idle agent whose next-turn admission this call reserves.
   * @param signal - cancellation scoped to this compaction request.
   * @param sourceCommandId - initiating command identity for presentation correlation.
   * @param options - optional manual compaction focus directive.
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
          const measured = captureSurfaceMeasurement(agent.session, this.ctx.tokenMeter.measure(agent.session))
          const range = selectCompactableRange(
            agent.session,
            measured.measurement,
            0,
            true,
          )
          if (range === null) {
            assertNoActiveCompaction(agent.session, 'manual compaction')
            return null
          }
          return await this.compactRange(
            range.start,
            range.end,
            agent,
            {
              owner: null,
              stability: 'selected-span',
              ...this.routedBudgets(agent.session),
              ...sourceCommandId === undefined ? {} : { sourceCommandId },
              ...(focusInstruction !== undefined && focusInstruction.length > 0 ? { focusInstruction } : {}),
              initialMeasurement: measured,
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
   * completed subtasks (`deep`) using AgentFold boundary selection (Contract 2).
   * Always supplies all 5 upstream transaction options with `quoteTokens = 0` mutex enforced.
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
    const selectFromCurrent = (): {
      readonly selection: ProactiveFoldSelection
      readonly measured: MeasuredSurfaceSnapshot
    } | null => {
      const measured = captureSurfaceMeasurement(agent.session, this.ctx.tokenMeter.measure(agent.session))
      const selection = selectProactiveFoldRange(
        agent.session,
        measured.measurement,
        {
          retainTokens: options.retainTokens ?? 0,
          minSpanTokens: options.minSpanTokens ?? base.minSpanTokens,
          minToolCalls: options.minToolCalls ?? base.minToolCalls,
          retainRecentSubtasks: options.retainRecentSubtasks ?? base.retainRecentSubtasks,
          ...options.mode === undefined ? {} : { preferredMode: options.mode },
        },
      )
      return selection === null ? null : { selection, measured }
    }

    if (agent.status === 'idle') {
      let running: Promise<CompactionResult | null>
      try {
        running = agent.runMaintenance(async (agentSignal) => {
          const operationSignal = AbortSignal.any([agentSignal, signal])
          try {
            operationSignal.throwIfAborted()
            const picked = selectFromCurrent()
            if (picked === null) return null
            return await this.compactRange(
              picked.selection.start,
              picked.selection.end,
              agent,
              {
                owner: null,
                stability: 'selected-span',
                ...this.routedBudgets(agent.session),
                // Contract 2 mutex: quoteTokens = 0 when AgentFold folding is active.
                quoteTokens: 0,
                foldMode: picked.selection.mode,
                initialMeasurement: picked.measured,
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

    const picked = selectFromCurrent()
    if (picked === null) return null
    return this.compactRange(
      picked.selection.start,
      picked.selection.end,
      agent,
      {
        owner: 'current-turn',
        stability: 'whole-surface',
        ...this.routedBudgets(agent.session),
        // Contract 2 mutex: quoteTokens = 0 when AgentFold folding is active.
        quoteTokens: 0,
        foldMode: picked.selection.mode,
        initialMeasurement: picked.measured,
      },
      signal,
    )
  }

  /** Run 0-LLM lossless duplicate tool-result deduplication and invalidate stale pre-compaction on shrink. */
  private _deduplicateToolResults(
    prune: Layer1CapablePruner,
    session: Session,
    phase: string,
    targetKey?: string,
    answered?: AnsweredRoute,
  ): boolean {
    if (prune.deduplicateRepeatedToolResults === undefined) return false
    const deduped = prune.deduplicateRepeatedToolResults(session)
    if (deduped.pruned.length === 0) return false
    const charsDetail = deduped.charsRemoved === undefined ? '' : ` (-${deduped.charsRemoved} chars)`
    this.ctx.logger.info(
      `duplicate tool-result deduplication: replaced ${deduped.pruned.length} duplicate tool result(s)`
      + `${charsDetail} ${phase}`,
    )
    this.preCompactionCache.invalidateIfSuperseded(session, targetKey, answered)
    return true
  }

  /** Run 0-LLM stale file-read folding and invalidate stale pre-compaction on shrink. */
  private _foldSupersededFileReads(
    prune: Layer1CapablePruner,
    session: Session,
    phase: string,
    targetKey?: string,
    answered?: AnsweredRoute,
  ): boolean {
    if (prune.foldSupersededFileReads === undefined) return false
    const folded = prune.foldSupersededFileReads(session)
    if (folded.pruned.length === 0) return false
    const charsDetail = folded.charsRemoved === undefined ? '' : ` (-${folded.charsRemoved} chars)`
    this.ctx.logger.info(
      `stale file-read folding: replaced ${folded.pruned.length} stale read(s)`
      + `${charsDetail} ${phase}`,
    )
    this.preCompactionCache.invalidateIfSuperseded(session, targetKey, answered)
    return true
  }

  /** Run 0-LLM superseded search/outline folding and invalidate stale pre-compaction on shrink. */
  private async _foldSupersededSearches(
    prune: Layer1CapablePruner,
    session: Session,
    phase: string,
    targetKey?: string,
    answered?: AnsweredRoute,
  ): Promise<boolean> {
    if (prune.foldSupersededSearches === undefined) return false
    const folded = await prune.foldSupersededSearches(session)
    if (folded.pruned.length === 0) return false
    const charsDetail = folded.charsRemoved === undefined ? '' : ` (-${folded.charsRemoved} chars)`
    this.ctx.logger.info(
      `superseded search folding: replaced ${folded.pruned.length} obsolete search result(s)`
      + `${charsDetail} ${phase}`,
    )
    this.preCompactionCache.invalidateIfSuperseded(session, targetKey, answered)
    return true
  }

  /**
   * Read-only gate deciding whether running Layer-1 `pruneSession()` before an
   * impending LLM summary can clear `targetThresholdTokens` (avoiding the summary).
   * Returning `false` skips in-place prefix mutation so provider KV-Cache and
   * `PreCompactionCache` stay 100% intact.
   */
  private _shouldRunLayer1PruneBeforeSummary(
    prune: Layer1CapablePruner,
    session: Session,
    currentTotalTokens: number,
    targetThresholdTokens: number,
    preCompactTokens: number,
  ): boolean {
    if (prune.estimateLayer1Savings === undefined) return true
    const estimate = prune.config !== undefined
      ? prune.estimateLayer1Savings(session, {
        aged: {
          protectRecentUserTurns: 0,
          agedThresholdChars: prune.config.thresholdChars,
          agedHeadChars: prune.config.headChars,
          agedTailChars: prune.config.tailChars,
          protectedToolNames: [],
        },
      })
      : prune.estimateLayer1Savings(session)
    if (estimate.totalCharsSaved <= 0) return false
    const conservativeSavedTokens = Math.floor(estimate.totalCharsSaved / 4)
    const projectedTokens = currentTotalTokens - conservativeSavedTokens
    if (projectedTokens >= targetThresholdTokens) return false
    if (preCompactTokens > 0 && this.preCompactionCache.has(session)) {
      const preCompactFloor = Math.floor(preCompactTokens * 0.9)
      return projectedTokens < preCompactFloor
    }
    return true
  }

  /**
   * When a valid `PreCompactionCache` entry covers a contiguous balanced prefix
   * `[range.start, cachedEnd]` of `range` and leaves enough budget to land below
   * `spec.thresholdTokens`, narrow the compaction span to `[range.start, cachedEnd]`
   * so the cached summary is reused with zero extra LLM calls and trailing delta
   * messages `(cachedEnd, range.end]` remain verbatim.
   */
  private _resolveReusablePreCompactionRange(
    agent: Agent,
    measurement: TokenMeasurement,
    range: { start: SessionSeq; end: SessionSeq; tokens: number },
    spec: ResolvedCompactSpec,
    summaryTargetKey: string,
    answered: AnsweredRoute,
  ): { start: SessionSeq; end: SessionSeq; tokens: number } {
    this.preCompactionCache.invalidateIfSuperseded(agent.session, summaryTargetKey, answered)
    const entry = this.preCompactionCache.inspect(agent.session)
    if (entry === undefined) return range

    const target = conversationTarget(agent, answered)
    const policy = target === undefined ? this.config : resolveTargetPolicy(this.config, target)
    const activeAuxRouteKey = policy.summarizationProvider.length > 0 && policy.summarizationModel.length > 0
      ? `${policy.summarizationProvider}/${policy.summarizationModel}`
      : (this.preCompactAuxRoutes.get(agent.session) ?? '')
    const match = matchPreCompactionPrefixSpan(
      agent.session.surface.nodes,
      entry.key,
      range.end,
      {
        start: range.start,
        replaceGeneration: agent.session.surface.replaceGeneration,
        targetKey: summaryTargetKey,
        auxRouteKey: activeAuxRouteKey,
        answeredRouteKey: formatAnsweredRouteKey(answered),
        toolsDigest: computeToolsDigest(agent.session),
        omittedSeqsKey: '',
        toolResultLimitsKey: 'none',
        quoteTokens: spec.quoteTokens,
        foldMode: 'deep',
        focusInstruction: '',
      },
    )
    if (match === null) return range
    if (match.cachedEndIdx === match.targetEndIdx) return range
    if (!toolPairingBalancedAfter(agent.session, entry.key.end)) return range

    const cachedTokens = sumNodeTokens(measurement.nodes, match.startIdx, match.cachedEndIdx)
    if (cachedTokens <= 0) return range
    const remainingTokens = measurement.totalTokens - cachedTokens
    const cachedCheckpointLimitTokens = spec.thresholdTokens - remainingTokens
    if (cachedCheckpointLimitTokens <= 0) return range

    if (entry.status === 'ready' && entry.result !== undefined) {
      const summaryOnly = createUserMessage({
        content: frameSummary(
          [{ type: 'text', text: entry.result.summaryText }],
          undefined,
          spec,
        ),
        source: compactCheckpointSource(brandString<CompactionId>('precompact-budget-check')),
      })
      const summaryOnlyTokens = this.ctx.tokenMeter.estimateMessage(summaryOnly)
      if (summaryOnlyTokens >= cachedTokens || summaryOnlyTokens >= cachedCheckpointLimitTokens) {
        return range
      }
      return { start: range.start, end: entry.key.end, tokens: cachedTokens }
    }

    const minHeadroom = minPreCompactSafeHeadroom(spec.thresholdTokens, cachedTokens)
    if (cachedCheckpointLimitTokens <= minHeadroom) return range
    return { start: range.start, end: entry.key.end, tokens: cachedTokens }
  }

  /**
   * Launch non-blocking background pre-compaction when pressure crosses
   * `spec.preCompactTokens` below `spec.thresholdTokens`, strictly routed via
   * `ctx.auxiliaryModel` (`allowPrimaryFallback: false`) or explicit
   * `summarizationProvider`/`summarizationModel`. Never silently burns the primary model.
   */
  private async _maybeStartPreCompaction(
    agent: Agent,
    measurement: TokenMeasurement,
    spec: ResolvedCompactSpec,
    policy: Pick<
      ResolvedConfig,
      'summarizationProvider' | 'summarizationModel' | 'maxTokens' | 'minSummaryTokens'
    >,
    answered: AnsweredRoute,
    signal: AbortSignal,
  ): Promise<void> {
    const summaryTargetKey = resolveTargetKey(agent, answered)
    this.preCompactionCache.invalidateIfSuperseded(agent.session, summaryTargetKey, answered)
    if (signal.aborted || spec.preCompactTokens <= 0 || measurement.totalTokens < spec.preCompactTokens) {
      return
    }
    const range = selectCompactableRange(agent.session, measurement, spec.retainTokens, true)
    if (range === null) return

    const nodes = agent.session.surface.nodes
    const startIdx = nodes.indexOf(range.start)
    const endIdx = nodes.indexOf(range.end)
    if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) return

    const toolsTokens = estimateToolsTokens(agent.session.requestHeader())
    const headNode = measurement.nodes[0]
    let headTokens = 0
    if (headNode !== undefined) {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const headEvent = agent.session.eventAt(headNode.seq)
      if (headEvent?.type === 'system/message') headTokens = headNode.tokens
    }
    const inputScale = Math.max(1, measurement.totalTokens / Math.max(1, toolsTokens + measurement.surfaceTokens))
    const estimatedInputTokens = Math.ceil(inputScale * (toolsTokens + headTokens + range.tokens))

    const isAborted = (): boolean => signal.aborted
    const auxService = (this.ctx as { get(name: string): unknown }).get('auxiliaryModel') as AuxiliaryModelPort | undefined
    let auxTarget: SummaryRoute
    if (policy.summarizationProvider.length > 0 && policy.summarizationModel.length > 0) {
      auxTarget = { provider: policy.summarizationProvider, model: policy.summarizationModel }
    } else {
      if (auxService?.resolveForTask === undefined) {
        this.preCompactAuxRoutes.delete(agent.session)
        this.preCompactionCache.invalidate(agent.session)
        this.ctx.logger.debug('background pre-compaction skipped: auxiliaryModel service unavailable (refusing primary fallback)')
        return
      }
      try {
        const selected = await auxService.resolveForTask(
          { id: 'compaction-precompact', defaultModel: 'auxiliary', defaultEffort: 'lowest' },
          conversationTarget(agent, answered),
          signal,
          {
            allowPrimaryFallback: false,
            reserveBudget: false,
          },
        )
        auxTarget = selected.route
      } catch (error: unknown) {
        if (isAborted()) return
        const reason = error instanceof Error ? error.message : String(error)
        this.preCompactAuxRoutes.delete(agent.session)
        this.preCompactionCache.invalidate(agent.session)
        this.ctx.logger.info(`background pre-compaction skipped: ${reason}`)
        return
      }
    }

    if (isAborted()) return
    const auxRouteKey = `${auxTarget.provider}/${auxTarget.model}`
    let auxInfo: Awaited<ReturnType<Context['llm']['resolveModelInfo']>>
    try {
      auxInfo = await this.ctx.llm.resolveModelInfo(auxTarget.provider, auxTarget.model, signal)
    } catch (error: unknown) {
      if (isAborted()) return
      const reason = error instanceof Error ? error.message : String(error)
      this.preCompactAuxRoutes.delete(agent.session)
      this.preCompactionCache.invalidate(agent.session)
      this.ctx.logger.warn(`background pre-compaction skipped: resolveModelInfo failed for ${auxRouteKey}: ${reason}`)
      return
    }
    if (isAborted()) return
    if (auxInfo.context !== undefined && estimatedInputTokens + policy.minSummaryTokens > auxInfo.context.contextWindow) {
      this.preCompactAuxRoutes.delete(agent.session)
      this.preCompactionCache.invalidate(agent.session)
      this.ctx.logger.info(
        `background pre-compaction skipped: estimated input (${estimatedInputTokens} tokens) exceeds `
        + `auxiliary window (${auxInfo.context.contextWindow}) for ${auxRouteKey}`,
      )
      return
    }

    const toolsDigest = computeToolsDigest(agent.session)
    const existing = this.preCompactionCache.inspect(agent.session)
    if (existing !== undefined) {
      const match = matchPreCompactionPrefixSpan(
        nodes,
        existing.key,
        range.end,
        {
          start: range.start,
          replaceGeneration: agent.session.surface.replaceGeneration,
          targetKey: summaryTargetKey,
          auxRouteKey,
          answeredRouteKey: formatAnsweredRouteKey(answered),
          toolsDigest,
          omittedSeqsKey: '',
          toolResultLimitsKey: 'none',
          quoteTokens: spec.quoteTokens,
          foldMode: 'deep',
          focusInstruction: '',
        },
      )
      if (match !== null) {
        if (match.cachedEndIdx === match.targetEndIdx) return
        if (existing.status === 'pending') return
        const deltaNodes = match.targetEndIdx - match.cachedEndIdx
        const deltaTokens = sumNodeTokens(measurement.nodes, match.cachedEndIdx + 1, match.targetEndIdx)
        const cachedTokens = Math.max(0, range.tokens - deltaTokens)
        const projectedLimit = spec.thresholdTokens - (measurement.totalTokens - cachedTokens)
        const minSafeHeadroom = minPreCompactSafeHeadroom(spec.thresholdTokens, cachedTokens)
        const prefixStillSafe = cachedTokens > 0 && projectedLimit > minSafeHeadroom
        const minRefreshTokens = Math.min(
          MAX_PRECOMPACT_REFRESH_TOKENS,
          Math.max(
            MIN_PRECOMPACT_REFRESH_TOKENS,
            Math.floor(spec.thresholdTokens * PRECOMPACT_REFRESH_TOKEN_RATIO),
          ),
        )
        if (
          prefixStillSafe
          && (deltaNodes < MIN_PRECOMPACT_REFRESH_NODES || deltaTokens < minRefreshTokens)
        ) {
          return
        }
      }
    }

    const shadowedSeqs = nodes.slice(startIdx, endIdx + 1)

    const key = buildPreCompactionKey({
      session: agent.session,
      start: range.start,
      end: range.end,
      shadowedSeqs,
      targetKey: summaryTargetKey,
      auxRouteKey,
      answeredRoute: answered,
      omittedSeqs: [],
      toolResultLimits: undefined,
      quoteTokens: spec.quoteTokens,
      foldMode: 'deep',
      focusInstruction: '',
    })
    if (this.preCompactionCache.hasMatching(agent.session, key)) return

    const replay = buildSummarizationInput(agent.session, shadowedSeqs)
    const input: SummarizationInput = {
      ...replay,
      inputTokens: estimatedInputTokens,
    }

    let releaseBudget: (() => void | Promise<void>) | undefined
    let budgetReleased = false
    const releaseOnce = (): void => {
      if (budgetReleased || releaseBudget === undefined) return
      budgetReleased = true
      try {
        void Promise.resolve(releaseBudget()).catch((error: unknown) => {
          const reason = error instanceof Error ? error.message : String(error)
          this.ctx.logger.warn(`background pre-compaction budget release failed: ${reason}`)
        })
      } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error)
        this.ctx.logger.warn(`background pre-compaction budget release failed: ${reason}`)
      }
    }

    if (auxService?.reserveBudget !== undefined) {
      const creditId = `precompact:${String(agent.session.id)}:${String(range.start)}:${String(range.end)}:${String(agent.session.surface.replaceGeneration)}`
      try {
        const reservation = await auxService.reserveBudget(
          {
            taskId: 'compaction-precompact',
            route: auxTarget,
            estimatedTokens: estimatedInputTokens,
            creditId,
          },
          signal,
        )
        releaseBudget = reservation.release
        if (isAborted()) {
          if (reservation.allowed) releaseOnce()
          return
        }
        if (!reservation.allowed) {
          const reason = reservation.reason ?? 'auxiliary model budget exhausted'
          this.ctx.logger.info(`background pre-compaction skipped: ${reason}`)
          return
        }
      } catch (error: unknown) {
        if (isAborted()) return
        const reason = error instanceof Error ? error.message : String(error)
        this.ctx.logger.info(`background pre-compaction skipped: ${reason}`)
        return
      }
    }

    this.preCompactAuxRoutes.set(agent.session, auxRouteKey)
    const auxPolicy = {
      ...policy,
      summarizationProvider: auxTarget.provider,
      summarizationModel: auxTarget.model,
    }
    const launched = this.preCompactionCache.start(
      agent.session,
      key,
      (bgSignal) => {
        if (bgSignal.aborted) {
          releaseOnce()
          const abortReason: unknown = bgSignal.reason
          const error = abortReason instanceof Error
            ? abortReason
            : new Error('pre-compaction aborted before dispatch')
          return Promise.reject(error)
        }
        return summarizeWithLlm(this.ctx, auxPolicy, input, agent, auxTarget, bgSignal)
      },
      (error) => {
        const reason = error instanceof Error ? error.message : String(error)
        this.ctx.logger.warn(`background pre-compaction failed: ${reason}`)
      },
    )
    if (!launched) releaseOnce()
  }

  /** Recent-dialogue settings and summary retry limits under the latest routed request's policy and context window. */
  private routedBudgets(session: Session): Pick<
    CompactionTransactionOptions,
    'quoteTokens' | 'quoteBeforeSummary' | 'includeFailedToolCalls' | 'maxSummaryOmissions' | 'toolResultLimits'
  > {
    const target = routedTarget(session)
    const policy = target === undefined ? this.config : resolveTargetPolicy(this.config, target)
    return {
      quoteTokens: resolveQuoteTokens(policy, session.requestContext()?.contextWindow),
      quoteBeforeSummary: policy.quoteBeforeSummary,
      includeFailedToolCalls: policy.includeFailedToolCalls,
      maxSummaryOmissions: policy.maxSummaryOmissions,
      toolResultLimits: policy.summaryToolResultLimits,
    }
  }

  /** Bind the effective token meter and dynamically dispatched summarizer hook. */
  private regionDependencies(): Parameters<typeof compactSurfaceRegion>[0] {
    return {
      meter: this.ctx.tokenMeter,
      fileText: ref => this.ctx.llm.fileRequestText(ref),
      summarize: (input, owner, abort) => this.summarize(input, owner, abort),
      recover: (error, agent, sourceEventSeqs, signal) => this.ctx.waterfall('compaction/summary-error', {
        session: agent.session,
        sourceEventSeqs,
        error,
        ...signal === undefined ? {} : { signal },
      }, () => false),
      shorten: (content, limits) => this.ctx.get('toolResultPruner')?.pruneContent(content, limits) ?? null,
      consumePreCompaction: async (session, lookup, owner, abort) => {
        if (lookup.foldMode === 'granular') return null
        const answered = (await this.answeredRoute).stateOf(session)
        const target = conversationTarget(owner, answered)
        const policy = target === undefined ? this.config : resolveTargetPolicy(this.config, target)
        const auxRouteKey = policy.summarizationProvider.length > 0 && policy.summarizationModel.length > 0
          ? `${policy.summarizationProvider}/${policy.summarizationModel}`
          : (this.preCompactAuxRoutes.get(session) ?? '')
        const key = buildPreCompactionKey({
          session,
          start: lookup.start,
          end: lookup.end,
          shadowedSeqs: lookup.shadowedSeqs,
          targetKey: resolveTargetKey(owner, answered),
          auxRouteKey,
          answeredRoute: answered,
          omittedSeqs: lookup.omittedSeqs,
          toolResultLimits: lookup.toolResultLimits,
          quoteTokens: lookup.quoteTokens,
          foldMode: lookup.foldMode ?? 'deep',
          focusInstruction: lookup.focusInstruction ?? '',
        })
        return this.preCompactionCache.consume(session, key, abort)
      },
    }
  }
}

export default BasicCompactionEngine
