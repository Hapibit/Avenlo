/**
 * Replay-safe, model-free tool-result pruning service.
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
import { DEFAULTS, isNoSpillToolName, resolveConfig } from './config.ts'
import { BlockStatsTracker, pruneContentWithBudget } from './json-prune.ts'
import {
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
import { getOrResetToolCallIndex, populateToolCallIndex, type SessionToolCallIndex } from './tool-parsers.ts'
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

export {
  AGED_PRUNE_DEFAULTS,
  AUTO_SPILL_DIR_PREFIX,
  codePointLength,
  DEFAULT_AUTO_SPILL_TTL_MS,
  DEFAULT_PROTECTED_AGED_TOOL_NAMES,
  DEFAULT_SPILL_MIN_CHARS,
  DEFAULTS,
  DUPLICATE_PRUNE_DEFAULTS,
  isNoSpillToolName,
  isProtectedToolName,
  NO_SPILL_TOOL_PREFIXES,
  normalizeSpillDir,
  PRUNE_MARKER,
  resolveAgedPruneOptions,
  resolveConfig,
  resolveDuplicatePruneOptions,
  resolveFoldSupersededSearchesOptions,
  resolveStaleReadPruneOptions,
  SEARCH_FOLD_DEFAULTS,
  STALE_READ_PRUNE_DEFAULTS,
  utf16IndexForCodePointOffset,
} from './config.ts'
export { isSearchFoldOmissionNotice, isStaleReadOmissionNotice, isSupersededObservationNotice } from './notices.ts'
export { sanitizeSpillSegment, sweepStaleAutoSpillDirs } from './spill.ts'
export { isIntactSearchWitness } from './tool-parsers.ts'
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

/** Deterministic head/middle/tail pruning for current tool-result surface nodes. */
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
  private readonly spillManager = new AutoSpillManager()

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
   * Measure text content in Unicode code points; non-text blocks cost zero.
   * @param blocks - tool-result content to measure.
   * @returns total Unicode code points across text blocks.
   */
  measureContent(blocks: readonly ContentBlock[]): number {
    return this.statsTracker.measureContent(blocks)
  }

  /**
   * Replace an over-budget text middle while retaining rich-block order.
   * Text slicing is by Unicode code point, not UTF-16 code unit, so a retained
   * boundary cannot split a surrogate pair. Grapheme clusters may still split.
   * @param blocks - original tool-result content.
   * @returns pruned content, or `null` when the text is within budget.
   */
  pruneContent(blocks: readonly ContentBlock[]): ContentBlock[] | null {
    return pruneContentWithBudget(blocks, this.statsTracker, this.config)
  }

  /**
   * Prune every over-budget tool result from one stable current-surface snapshot.
   * Each replacement preserves the complete event data except for `content`,
   * cites the shadowed node so replay can recover the replacement input, and is
   * immediately preceded by a `compaction/prune` shadow-price event pricing the
   * shadowed node through the injected token meter, so pure consumers can
   * subtract it without per-node state.
   * @param session - session whose current surface is rewritten.
   * @returns landed replacements and aggregate Unicode-code-point savings.
   * @throws when the session rejects a replacement; replacements committed
   * earlier in the pass remain durable.
   */
  pruneSession(session: Session): PruneResult {
    const obsFolded = this.foldSupersededObservationOutputs(session)
    const excludedSeqs = new Set<SessionSeq>(obsFolded.pruned.map(entry => entry.replacementSeq))
    const snapshot = this._getLayer1Snapshot(session)
    const candidates: SnapshotCandidate[] = []
    for (const rec of snapshot.toolResults) {
      if (excludedSeqs.has(rec.seq)) continue
      candidates.push({
        seq: rec.seq,
        event: rec.event,
        ...(rec.derived === undefined ? {} : { derived: rec.derived }),
        ...(rec.toolCall === undefined ? {} : { toolCall: rec.toolCall }),
        charsBefore: rec.stats.chars,
      })
    }
    const rest = this._pruneCandidates(session, candidates, this.config)
    if (obsFolded.pruned.length === 0) return rest
    if (rest.pruned.length === 0) return obsFolded
    return {
      pruned: [...obsFolded.pruned, ...rest.pruned],
      charsRemoved: obsFolded.charsRemoved + rest.charsRemoved,
    }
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
   * unresolved/open aged errors retain the tail-heavy `errorBudget`. Uses the
   * exact same `compaction/prune` shadow-price and `surfaceOp: replace`
   * protocol as {@link pruneSession}, preserving rich non-text blocks and
   * Unicode code-point boundaries.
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
   * current surface. Whenever two or more eligible surface nodes come from the
   * same tool and contain byte-identical concatenated text of at least
   * `minDuplicateChars` Unicode code points, the latest occurrence is retained
   * 100% verbatim while every older identical occurrence is replaced via the
   * replay-safe `compaction/prune` shadow-price + `surfaceOp: replace` protocol
   * whenever the omission notice strictly reduces character count.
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
   * Fold obsolete file reads (including `avenlo_kb_read`) on the current surface
   * when either:
   * 1. A newer intact verbatim read of the same canonical path/resource key
   *    covers the earlier read's entire span/line interval; or
   * 2. A newer successful file mutation (`edit`, `write`, `edit_file`,
   *    `write_file`, `str_replace_editor`, `avenlo_graph_write`,
   *    `avenlo_graph_patch`) of the same canonical path occurred before the
   *    protected recent user turns boundary.
   *
   * Replacements preserve line coordinates `(lines S-E)` when finite and use the
   * replay-safe `compaction/prune` shadow-price + `surfaceOp: replace` protocol
   * whenever strictly shrinking.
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
   * `avenlo_kb_search`, `avenlo_kb_outline`, `avenlo_memory_search`) strictly
   * before `protectRecentUserTurns` when superseded by a newer identical query,
   * a newer `avenlo_kb_outline` for the same `(path, library_id)`, or a later
   * file mutation intersecting the search's scoped `path` or matched file paths.
   * @param session - session whose current surface is inspected and rewritten.
   * @param options - optional overrides for minimum search size and recent-turn protection.
   * @returns promise resolving to landed replacements and aggregate Unicode-code-point savings.
   */
  foldSupersededSearches(
    session: Session,
    options: FoldSupersededSearchesOptions = {},
  ): Promise<ToolResultPruneOutcome> {
    const snapshot = this._getLayer1Snapshot(session)
    const replacements = planSupersededSearchReplacements(snapshot, options)
    return Promise.resolve(this._commitPlannedTextReplacements(session, replacements))
  }

  /**
   * Synchronously estimate total and per-pass Layer-1 Unicode-code-point savings
   * across deduplication, stale-read folding, superseded-search folding, and aged
   * observation masking without mutating `session`. Each surface node is counted
   * at most once via a shared replaced-seq set.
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
    candidates: readonly SnapshotCandidate[],
    budget: ResolvedConfig,
  ): PruneResult {
    const pruned: PrunedEntry[] = []
    let charsRemoved = 0
    const index = getOrResetToolCallIndex(this.toolCallIndex, session)
    populateToolCallIndex(session, index)
    for (const candidate of candidates) {
      const { seq, event } = candidate
      const original = candidate.derived ?? (session.deriveEventMessage(event) as ToolResultMessage)
      const charsBefore = candidate.charsBefore ?? this.measureContent(original.content)
      if (charsBefore <= budget.thresholdChars) continue
      const callId = event.data.message.source.callId
      const toolName = candidate.toolCall?.name ?? index.byCallId.get(callId)?.name
      const spilled = isNoSpillToolName(toolName)
        ? undefined
        : this.spillManager.maybeSpillOriginalContent({
          sessionId: String(session.id),
          seq,
          blocks: original.content,
          totalChars: charsBefore,
          spillDir: budget.spillDir,
          spillMinChars: this.config.spillMinChars,
          toolName: toolName ?? this._resolveToolNameByCallId(session, callId),
        })
      const content = pruneContentWithBudget(original.content, this.statsTracker, budget, spilled?.locatorLine)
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
