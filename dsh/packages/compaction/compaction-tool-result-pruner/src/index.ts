/**
 * Replay-safe, model-free tool-result pruning service.
 *
 * Contract 5 isolation:
 * - {@link ToolResultPruner.pruneContent} is a strictly pure in-memory, ZERO-spill
 *   head/middle/tail transform dedicated to upstream `shorten()` calls (exact 39-char
 *   {@link PRUNE_MARKER} invariant).
 * - {@link ToolResultPruner.pruneSession} and the explicit Layer-1 passes perform
 *   5-tier 0-LLM micro-compaction (SHA-256 deduplication, stale read/search/observation
 *   folding, valid-JSON 6-tier sampling, unresolved-error tail preservation, and
 *   reversible `spillDir` offloading with `NO_SPILL_TOOL_PREFIXES` privacy protection).
 *
 * @module @deepseek-ai/dsh-compaction-tool-result-pruner
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { freezeMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq, ToolResultMessage } from '@deepseek-ai/dsh-session'
// Type-only: the `compaction/*` SessionEventMap merges (the shadow-price event).
import type {} from '@deepseek-ai/dsh-compaction'
// Type-only: the `ctx.tokenMeter` Context merge for the declared injection.
import type {} from '@deepseek-ai/dsh-token-meter'
import {
  codePointLength,
  DEFAULTS,
  isNoSpillToolName,
  PRUNE_MARKER,
  resolveConfig,
  utf16IndexForCodePointOffset,
} from './config.ts'
import { BlockStatsTracker, pruneContentWithBudget } from './json-prune.ts'
import {
  buildErrorResolutionMatcher,
  buildUnresolvedErrorBudget,
  getOrBuildLayer1Snapshot,
  planAgedPruneReplacements,
  planDuplicateReplacements,
  planStaleReadReplacements,
  planSupersededObservationReplacements,
  planSupersededSearchReplacements,
  updateLayer1SnapshotAfterCommit,
  type CachedSurfaceLayer1Snapshot,
  type PlannedBlockReplacement,
  type PlannedTextReplacement,
  type SnapshotCandidate,
} from './layer1-planners.ts'
import { AutoSpillManager } from './spill.ts'
import {
  extractErrorScope,
  getOrResetToolCallIndex,
  populateToolCallIndex,
  type SessionToolCallIndex,
} from './tool-parsers.ts'
import type {
  AgedPruneOptions,
  DuplicatePruneOptions,
  EstimateLayer1SavingsOptions,
  FoldSupersededSearchesOptions,
  Layer1SavingsEstimate,
  PrunedEntry,
  PruneResult,
  ResolvedConfig,
  StaleReadPruneOptions,
  ToolResultPruneConfig,
  ToolResultPruneOutcome,
} from './types.ts'

export { codePointLength, DEFAULTS, PRUNE_MARKER, resolveConfig } from './config.ts'
export type {
  AgedPruneOptions,
  DuplicatePruneOptions,
  EstimateLayer1SavingsOptions,
  FoldSupersededSearchesOptions,
  Layer1SavingsByPass,
  Layer1SavingsEstimate,
  PrunedEntry,
  PruneResult,
  ResolvedAgedPruneOptions,
  ResolvedConfig,
  ResolvedDuplicatePruneOptions,
  ResolvedFoldSupersededSearchesOptions,
  ResolvedStaleReadPruneOptions,
  StaleReadPruneOptions,
  ToolResultPruneConfig,
  ToolResultPruneOutcome,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    toolResultPruner: ToolResultPruner
  }
}

/** Deterministic head/middle/tail and 5-tier Layer-1 pruning for current tool-result surface nodes. */
export class ToolResultPruner extends Service {
  // The token meter prices each shadowed node for its logged shadow-price
  // event, so pruning genuinely requires the pricing capability.
  static inject = ['tokenMeter']

  static Config: z<ToolResultPruneConfig> = z.object({
    thresholdChars: z.number().step(1).min(1).default(DEFAULTS.thresholdChars),
    headChars: z.number().step(1).min(0).default(DEFAULTS.headChars),
    tailChars: z.number().step(1).min(0).default(DEFAULTS.tailChars),
    spillDir: z.string(),
    spillMinChars: z.number().step(1).min(1),
    protectedToolNames: z.union([z.const(undefined), z.array(z.string())]),
  })

  /** Resolved and immutable character budgets. */
  readonly config: ResolvedConfig

  private readonly toolCallIndex = new WeakMap<Session, SessionToolCallIndex>()
  private readonly surfaceSnapshotCache = new WeakMap<Session, CachedSurfaceLayer1Snapshot>()
  private readonly statsTracker = new BlockStatsTracker()
  private readonly spillManager = new AutoSpillManager({ writeMode: 'sync' })

  constructor(ctx: Context, config: ToolResultPruneConfig = {}) {
    super(ctx, 'toolResultPruner')
    this.config = resolveConfig(config)
    ctx.effect(() => () => {
      this.dispose()
    })
    ctx.on('session/disposed', (session) => {
      this.spillManager.cleanupSessionSpill(String(session.id))
    })
  }

  /** Release any lazily-created ephemeral auto-spill directory owned by this pruner instance. */
  dispose(): void {
    this.spillManager.dispose()
  }

  /**
   * Wait until all queued asynchronous spill writes (and deferred cleanups) settle.
   * @param sessionId - optional session identifier to narrow the barrier; omit to flush all sessions.
   * @returns promise resolving once matching spill operations have settled.
   */
  async flushPendingSpills(sessionId?: string): Promise<void> {
    await this.spillManager.flush(sessionId)
  }

  /**
   * Measure text content in Unicode code points; non-text blocks cost zero.
   * @param blocks - tool-result content to measure.
   * @returns total Unicode code points across text blocks.
   */
  measureContent(blocks: readonly ContentBlock[]): number {
    return this.statsTracker.measureContent(blocks)
  }

  /**
   * Pure in-memory, ZERO-spill head/middle/tail replacement dedicated to upstream
   * `shorten()` calls. Strictly obeys the 39-character {@link PRUNE_MARKER} budget
   * and never writes to disk or mutates JSON structure.
   * Text slicing is by Unicode code point, not UTF-16 code unit, so a retained
   * boundary cannot split a surrogate pair. Grapheme clusters may still split.
   * @param blocks - original tool-result content.
   * @param limits - the three budgets for this call in place of the configured ones; validated like the plugin configuration.
   * @returns pruned content, or `null` when the text is within budget.
   * @throws when `limits` is not a valid configuration.
   */
  pruneContent(
    blocks: readonly ContentBlock[],
    limits?: { thresholdChars: number; headChars: number; tailChars: number },
  ): ContentBlock[] | null {
    const config = limits === undefined ? this.config : resolveConfig(limits)
    const totalChars = this.measureContent(blocks)
    if (totalChars <= config.thresholdChars) return null

    const removedStart = config.headChars
    const removedEnd = totalChars - config.tailChars
    const pruned: ContentBlock[] = []
    let consumed = 0
    let markerInserted = false

    for (const block of blocks) {
      if (block.type !== 'text') {
        pruned.push(block)
        continue
      }

      const blockLen = codePointLength(block.text)
      const blockStart = consumed
      const blockEnd = blockStart + blockLen
      const headEnd = Math.min(blockLen, Math.max(0, removedStart - blockStart))
      const tailStart = Math.min(blockLen, Math.max(0, removedEnd - blockStart))
      const intersectsRemoved = blockStart < removedEnd && blockEnd > removedStart
      const marker = intersectsRemoved && !markerInserted ? PRUNE_MARKER : ''
      if (marker.length > 0) markerInserted = true
      let headText = ''
      if (headEnd === blockLen) {
        headText = block.text
      } else if (headEnd > 0) {
        headText = block.text.slice(0, utf16IndexForCodePointOffset(block.text, headEnd))
      }
      let tailText = ''
      if (tailStart === 0) {
        tailText = block.text
      } else if (tailStart < blockLen) {
        tailText = block.text.slice(utf16IndexForCodePointOffset(block.text, tailStart))
      }
      const text = headText + marker + tailText
      if (text.length > 0) pruned.push({ ...block, text })
      consumed = blockEnd
    }

    /* v8 ignore next -- totalChars > threshold and valid budgets guarantee a removed text span. */
    if (!markerInserted) {
      throw /* plain-error: internal invariant violation matching upstream pruner check. */ new Error(
        'tool-result prune: failed to locate the removed text span',
      )
    }
    const charsAfter = this.measureContent(pruned)
    /* v8 ignore next -- config validation fixes the emitted head + marker + tail budget. */
    if (charsAfter > config.thresholdChars || charsAfter >= totalChars) {
      throw /* plain-error: internal invariant violation matching upstream pruner check. */ new Error(
        'tool-result prune: replacement must be smaller and within threshold',
      )
    }
    return pruned
  }

  /**
   * Run the full 5-tier 0-LLM micro-compaction pass over one stable current-surface snapshot:
   * 1. SHA-256 lossless deduplication of identical repeated tool results;
   * 2. Stale file-read, superseded search/outline, and RAM-only GUI observation folding;
   * 3. Valid-JSON 6-tier structural sampling for oversized JSON payloads;
   * 4. Unresolved-error tail preservation (`max(threshold, 3072)` / default tail `1536`);
   * 5. Atomic `spillDir` disk offloading with `NO_SPILL_TOOL_PREFIXES` privacy protection.
   *
   * Each replacement cites the shadowed node and is immediately preceded by a
   * `compaction/prune` shadow-price event priced through the injected token meter.
   * @param session - session whose current surface is rewritten.
   * @returns landed replacements and aggregate Unicode-code-point savings.
   * @throws when the session rejects a replacement; replacements committed
   * earlier in the pass remain durable.
   */
  pruneSession(session: Session): PruneResult {
    const deduped = this.deduplicateRepeatedToolResults(session)
    const staleReads = this.foldSupersededFileReads(session)
    const searches = this._foldSupersededSearchesSync(session)
    const obsFolded = this.foldSupersededObservationOutputs(session)

    const excludedSeqs = new Set<SessionSeq>()
    for (const batch of [deduped, staleReads, searches, obsFolded]) {
      for (const entry of batch.pruned) {
        excludedSeqs.add(entry.replacementSeq)
      }
    }

    const snapshot = this._getLayer1Snapshot(session)
    const candidates: SnapshotCandidate[] = []
    for (const rec of snapshot.toolResults) {
      if (excludedSeqs.has(rec.seq)) continue
      candidates.push({
        surfaceIdx: rec.surfaceIdx,
        seq: rec.seq,
        event: rec.event,
        ...(rec.derived === undefined ? {} : { derived: rec.derived }),
        isError: rec.isError,
        ...(rec.toolCall === undefined ? {} : { toolCall: rec.toolCall }),
        charsBefore: rec.stats.chars,
        concatenated: rec.stats.concatenated,
      })
    }
    const budgeted = this._pruneCandidates(session, snapshot, candidates, this.config)

    const allPruned: PrunedEntry[] = [
      ...deduped.pruned,
      ...staleReads.pruned,
      ...searches.pruned,
      ...obsFolded.pruned,
      ...budgeted.pruned,
    ]
    const totalRemoved = deduped.charsRemoved
      + staleReads.charsRemoved
      + searches.charsRemoved
      + obsFolded.charsRemoved
      + budgeted.charsRemoved
    return { pruned: allPruned, charsRemoved: totalRemoved }
  }

  /**
   * Fold superseded `avenlo_observe_screen` and `avenlo_observe_windows` payloads strictly in RAM
   * (zero disk spilling, preserving `NO_SPILL_TOOL_PREFIXES`), retaining only the newest
   * `retainRecent` (default `2`) verbatim observations per target/`windowId`.
   * Non-text blocks (e.g., images managed by `compaction-image-offload`) remain intact.
   * @param session - session whose current surface is inspected and rewritten.
   * @param options - optional count of newest observations to retain verbatim per target.
   * @returns landed replacements in surface order and aggregate Unicode-code-point savings.
   */
  foldSupersededObservationOutputs(
    session: Session,
    options: { readonly retainRecent?: number } = {},
  ): PruneResult {
    const snapshot = this._getLayer1Snapshot(session)
    const replacements = planSupersededObservationReplacements(snapshot, this.statsTracker, options)
    return this._commitPlannedBlockReplacements(session, replacements)
  }

  /**
   * Progressively mask oversized tool results older than the most recent
   * `protectRecentUserTurns` user turns using tighter aged character budgets,
   * while keeping recent working context 100% verbatim. Aged errors whose
   * canonical `(toolName, target)` or scoped check target is resolved by a later
   * non-error execution on the surface use the compact `normalBudget`, while
   * unresolved/open aged errors retain the tail-heavy `errorBudget` (`max(aged, 3072)`
   * / default tail `1536`).
   * @param session - session whose aged tool-result surface nodes are rewritten.
   * @param options - optional overrides for recent-turn protection and aged budgets.
   * @returns landed replacements and aggregate Unicode-code-point savings.
   */
  pruneAgedToolResults(session: Session, options: AgedPruneOptions = {}): PruneResult {
    const snapshot = this._getLayer1Snapshot(session)
    const replacements = planAgedPruneReplacements({
      sessionId: String(session.id),
      snapshot,
      options,
      prunerConfig: this.config,
      statsTracker: this.statsTracker,
      spillManager: this.spillManager,
      resolveToolNameByCallId: callId => this._resolveToolNameByCallId(session, callId),
    })
    return this._commitPlannedBlockReplacements(session, replacements)
  }

  /**
   * Losslessly deduplicate identical text-only non-error tool results on the
   * current surface via SHA-256 content hashing.
   * @param session - session whose current surface is inspected and rewritten.
   * @param options - optional overrides for the minimum duplicate code-point threshold.
   * @returns landed replacements in surface order and aggregate Unicode-code-point savings.
   */
  deduplicateRepeatedToolResults(
    session: Session,
    options: DuplicatePruneOptions = {},
  ): PruneResult {
    const snapshot = this._getLayer1Snapshot(session)
    const replacements = planDuplicateReplacements(snapshot, this.statsTracker, options)
    return this._commitPlannedTextReplacements(session, replacements)
  }

  /**
   * Fold obsolete file reads (including `avenlo_kb_read`) superseded by newer covering
   * reads or earlier file mutations.
   * @param session - session whose current surface is inspected and rewritten.
   * @param options - optional overrides for minimum read size and recent-turn protection.
   * @returns landed replacements in surface order and aggregate Unicode-code-point savings.
   */
  foldSupersededFileReads(
    session: Session,
    options: StaleReadPruneOptions = {},
  ): PruneResult {
    const snapshot = this._getLayer1Snapshot(session)
    const replacements = planStaleReadReplacements(snapshot, options)
    return this._commitPlannedTextReplacements(session, replacements)
  }

  /**
   * Fold obsolete search and outline tool outputs (`grep`, `glob`,
   * `avenlo_kb_search`, `avenlo_kb_outline`, `avenlo_memory_search`).
   * @param session - session whose current surface is inspected and rewritten.
   * @param options - optional overrides for minimum search size and recent-turn protection.
   * @returns promise resolving to landed replacements and aggregate Unicode-code-point savings.
   */
  foldSupersededSearches(
    session: Session,
    options: FoldSupersededSearchesOptions = {},
  ): Promise<ToolResultPruneOutcome> {
    return Promise.resolve(this._foldSupersededSearchesSync(session, options))
  }

  /**
   * Synchronously estimate total and per-pass Layer-1 Unicode-code-point savings
   * without mutating `session`.
   * @param session - session whose current surface is inspected read-only.
   * @param options - optional per-pass overrides matching the mutating passes.
   * @returns deduplicated total savings, distinct candidate count, and per-pass breakdown.
   */
  estimateLayer1Savings(
    session: Session,
    options: EstimateLayer1SavingsOptions = {},
  ): Layer1SavingsEstimate {
    const snapshot = this._getLayer1Snapshot(session)
    const seenReplacedSeqs = new Set<SessionSeq>()

    let dedupChars = 0
    for (const entry of planDuplicateReplacements(snapshot, this.statsTracker, options.duplicate)) {
      if (seenReplacedSeqs.has(entry.seq)) continue
      seenReplacedSeqs.add(entry.seq)
      dedupChars += entry.charsBefore - entry.charsAfter
    }

    let staleReadChars = 0
    for (const entry of planStaleReadReplacements(snapshot, options.staleRead, seenReplacedSeqs)) {
      if (seenReplacedSeqs.has(entry.seq)) continue
      seenReplacedSeqs.add(entry.seq)
      staleReadChars += entry.charsBefore - entry.charsAfter
    }

    let searchChars = 0
    for (const entry of planSupersededSearchReplacements(snapshot, options.search, seenReplacedSeqs)) {
      if (seenReplacedSeqs.has(entry.seq)) continue
      seenReplacedSeqs.add(entry.seq)
      searchChars += entry.charsBefore - entry.charsAfter
    }

    let agedMaskChars = 0
    for (const entry of planAgedPruneReplacements({
      sessionId: String(session.id),
      snapshot,
      ...(options.aged === undefined ? {} : { options: options.aged }),
      prunerConfig: this.config,
      statsTracker: this.statsTracker,
      spillManager: this.spillManager,
      resolveToolNameByCallId: callId => this._resolveToolNameByCallId(session, callId),
      excludedSeqs: seenReplacedSeqs,
      dryRun: true,
    })) {
      if (seenReplacedSeqs.has(entry.seq)) continue
      seenReplacedSeqs.add(entry.seq)
      agedMaskChars += entry.charsBefore - entry.charsAfter
    }

    return {
      totalCharsSaved: dedupChars + staleReadChars + searchChars + agedMaskChars,
      candidateSeqs: seenReplacedSeqs.size,
      byPass: {
        dedupChars,
        staleReadChars,
        searchChars,
        agedMaskChars,
      },
    }
  }

  private _foldSupersededSearchesSync(
    session: Session,
    options: FoldSupersededSearchesOptions = {},
  ): PruneResult {
    const snapshot = this._getLayer1Snapshot(session)
    const replacements = planSupersededSearchReplacements(snapshot, options)
    return this._commitPlannedTextReplacements(session, replacements)
  }

  private _getLayer1Snapshot(session: Session): CachedSurfaceLayer1Snapshot {
    return getOrBuildLayer1Snapshot({
      session,
      surfaceSnapshotCache: this.surfaceSnapshotCache,
      toolCallIndexCache: this.toolCallIndex,
      statsTracker: this.statsTracker,
    })
  }

  private _resolveToolNameByCallId(session: Session, callId: ToolResultMessage['source']['callId']): string | undefined {
    const index = getOrResetToolCallIndex(this.toolCallIndex, session)
    populateToolCallIndex(session, index)
    return index.byCallId.get(callId)?.name
  }

  private _commitPlannedTextReplacements(
    session: Session,
    replacements: readonly PlannedTextReplacement[],
  ): PruneResult {
    if (replacements.length === 0) return { pruned: [], charsRemoved: 0 }
    const pruned: PrunedEntry[] = []
    let charsRemoved = 0
    for (const item of replacements) {
      const entry = this._commitReplacement(
        session,
        item.seq,
        item.event,
        item.original,
        [{ type: 'text', text: item.noticeText }],
        item.charsBefore,
        item.charsAfter,
      )
      pruned.push(entry)
      charsRemoved += item.charsBefore - item.charsAfter
    }
    return { pruned, charsRemoved }
  }

  private _commitPlannedBlockReplacements(
    session: Session,
    replacements: readonly PlannedBlockReplacement[],
  ): PruneResult {
    if (replacements.length === 0) return { pruned: [], charsRemoved: 0 }
    const pruned: PrunedEntry[] = []
    let charsRemoved = 0
    for (const item of replacements) {
      const entry = this._commitReplacement(
        session,
        item.seq,
        item.event,
        item.original,
        item.content,
        item.charsBefore,
        item.charsAfter,
        item.spillPath,
      )
      pruned.push(entry)
      charsRemoved += item.charsBefore - item.charsAfter
    }
    return { pruned, charsRemoved }
  }

  private _pruneCandidates(
    session: Session,
    snapshot: CachedSurfaceLayer1Snapshot,
    candidates: readonly SnapshotCandidate[],
    budget: ResolvedConfig,
  ): PruneResult {
    const pruned: PrunedEntry[] = []
    let charsRemoved = 0
    const index = getOrResetToolCallIndex(this.toolCallIndex, session)
    populateToolCallIndex(session, index)

    let minErrorIdx = Number.POSITIVE_INFINITY
    for (const candidate of candidates) {
      if (candidate.isError && candidate.surfaceIdx < minErrorIdx) {
        minErrorIdx = candidate.surfaceIdx
      }
    }
    const isErrorResolved = Number.isFinite(minErrorIdx) && budget.thresholdChars >= 1024
      ? buildErrorResolutionMatcher(snapshot, minErrorIdx)
      : undefined
    const errorBudget = isErrorResolved === undefined
      ? budget
      : buildUnresolvedErrorBudget(budget, 1)

    for (const candidate of candidates) {
      const { seq, event } = candidate
      const original = candidate.derived ?? (session.deriveEventMessage(event) as ToolResultMessage)
      const charsBefore = candidate.charsBefore ?? this.measureContent(original.content)

      let effectiveBudget = budget
      if (candidate.isError && isErrorResolved !== undefined) {
        const errScope = candidate.toolCall !== undefined
          ? extractErrorScope(
            candidate.toolCall.name,
            event.data.meta,
            candidate.concatenated,
            candidate.toolCall.args,
          )
          : undefined
        const resolved = errScope !== undefined && isErrorResolved(candidate.surfaceIdx, errScope)
        effectiveBudget = resolved ? budget : errorBudget
      }

      if (charsBefore <= effectiveBudget.thresholdChars) continue
      const callId = event.data.message.source.callId
      const toolName = candidate.toolCall?.name
        ?? index.byCallId.get(callId)?.name
        ?? this._resolveToolNameByCallId(session, callId)
      const spilled = isNoSpillToolName(toolName)
        ? undefined
        : this.spillManager.maybeSpillOriginalContent({
          sessionId: String(session.id),
          seq,
          blocks: original.content,
          totalChars: charsBefore,
          spillDir: effectiveBudget.spillDir,
          spillMinChars: this.config.spillMinChars,
          toolName,
        })
      const content = pruneContentWithBudget(original.content, this.statsTracker, effectiveBudget, spilled?.locatorLine)
      if (content === null) continue
      const charsAfter = this.measureContent(content)
      pruned.push(this._commitReplacement(
        session,
        seq,
        event,
        original,
        content,
        charsBefore,
        charsAfter,
        spilled?.path,
      ))
      charsRemoved += charsBefore - charsAfter
    }
    return { pruned, charsRemoved }
  }

  private _commitReplacement(
    session: Session,
    seq: SessionSeq,
    event: SessionEvent<'tool/result'>,
    original: ToolResultMessage,
    content: ContentBlock[],
    charsBefore: number,
    charsAfter: number,
    spillPath?: string,
  ): PrunedEntry {
    const message = freezeMessage<ToolResultMessage>({
      ...original,
      content,
    })
    // Shadow-price protocol: the metering event and its replacement are
    // appended synchronously adjacent, so pure consumers subtract the
    // shadowed node's heuristic price without retaining per-node state.
    session.append('compaction/prune', {
      shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq],
      shadowedTokenCount: this.ctx.tokenMeter.estimateMessage(original),
    })
    const replacement = session.append('tool/result', {
      ...event.data,
      message,
    }, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    })
    updateLayer1SnapshotAfterCommit({
      session,
      oldSeq: seq,
      replacement,
      message,
      charsBefore,
      charsAfter,
      surfaceSnapshotCache: this.surfaceSnapshotCache,
      statsTracker: this.statsTracker,
    })
    return {
      originalSeq: seq,
      replacementSeq: replacement.seq,
      callId: event.data.message.source.callId,
      charsBefore,
      charsAfter,
      ...(spillPath === undefined ? {} : { spillPath }),
    }
  }
}

export default ToolResultPruner
