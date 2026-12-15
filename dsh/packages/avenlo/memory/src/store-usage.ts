/**
 * Derived retrieval usage overlay, Ebbinghaus decay scoring, dirty usage flushing,
 * MemoHarness retrieval-feedback calibration, post-commit op-log/card maintenance,
 * and cross-process disk watermark synchronization extracted from {@link MemoryStore}.
 * Strictly acyclic: depends only on leaf modules and `store-evolution` / `store-context` / `store-lifecycle`.
 */
import { constants, copyFile, readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { CueBuffer } from './cues.ts'
import {
  computeBeliefRecallMultiplier,
  updateBeliefState,
  type BeliefUpdateOutcome,
} from './belief-engine.ts'
import { parseMemories, parseRecent, readDocument, type MemoryDocument, type RecentDocument } from './durable.ts'
import { contentRevision } from './evolution.ts'
import { computeCardRelativePath, syncMaterializedCards, type WorkspaceAnchorIdentity } from './memory-cards.ts'
import { appendMemoryOpAndHead, readCommitHead, scopeKeyOf, type MemoryCommitHead, type MemoryOpEntry } from './ops-log.ts'
import { emptyPreferences, parsePreferences, type MemoryPreferencesDocument } from './preferences.ts'
import {
  applyRetrievalFeedback,
  AUTO_RECALL_CIRCUIT_BREAK_SCORE,
  computeBayesianReliabilityMultiplier,
  CORE_MEMORY_CIRCUIT_BREAK_SCORE,
  defaultMemoHarnessState,
  parseMemoHarnessState,
  resolveHarnessKnobsForDomain,
  UNADOPTED_UTILITY_FLOOR,
  UTILITY_MAX_SCORE,
  UTILITY_MIN_SCORE,
  type MemoHarnessKnobs,
  type MemoHarnessState,
  type RetrievalFeedbackEvent,
  type RetrievalFeedbackKind,
} from './retrieval-harness.ts'

/** Positive utility delta applied when a turn closes with verified tool execution and adoption. */
export const CAUSAL_VERIFIED_PASS_DELTA = 0.8
/** Negative utility delta applied when a turn suffers causal regression (errors or failed verification streak). */
export const CAUSAL_REGRESSION_DELTA = -0.7

export {
  AUTO_RECALL_CIRCUIT_BREAK_SCORE,
  CORE_MEMORY_CIRCUIT_BREAK_SCORE,
  UNADOPTED_UTILITY_FLOOR,
  UTILITY_MAX_SCORE,
  UTILITY_MIN_SCORE,
}
import type { MemoryRuntimeDb } from './runtime-db.ts'
import type { SemanticIndex } from './semantic.ts'
import { copies } from './store-context.ts'
import { computeEbbinghausScore, isSessionSource } from './store-evolution.ts'
import { newerIsoTimestamp } from './store-lifecycle.ts'
import type {
  MemoryBeliefState,
  MemoryDomain,
  MemoryFlakyProcedureItem,
  MemoryId,
  MemoryRecord,
  MemoryScope,
  RecentNote,
} from './types.ts'
import { memoryValidity } from './validity.ts'

/** In-memory derived retrieval usage & feedback utility snapshot for one memory record. */
interface RetrievalStatSnapshot {
  count: number
  lastRetrievedAt: string
  utilityScore: number
}

/** Snapshot of flushed usage stats used to safely clear dirty IDs without losing concurrent recalls. */
export interface FlushedUsageSnapshot {
  readonly count: number
  readonly lastUsedAt: string
}

/** Prepared flush outcome computed before atomic write of `memories.json`. */
export interface DirtyUsageFlushPlan {
  readonly flushed: number
  readonly flushedSnapshots: Map<MemoryId, FlushedUsageSnapshot>
  readonly pendingIds: MemoryId[]
  readonly presentIds: Set<MemoryId>
}

/**
 * Manages in-memory derived retrieval usage caches, dirty usage flush tracking,
 * Ebbinghaus effective decay scoring, and MemoHarness feedback calibration.
 */
export class MemoryUsageTracker {
  private readonly retrievalStatsCache = new Map<MemoryId, RetrievalStatSnapshot>()
  private readonly beliefOverlayCache = new Map<MemoryId, MemoryBeliefState>()
  private readonly dirtyUsageIds = new Set<MemoryId>()
  private readonly dirtyBeliefIds = new Set<MemoryId>()
  private readonly dirtyUtilityDeltas = new Map<MemoryId, { readonly delta: number; readonly floor: number }>()
  private dirtyMemoHarnessState = false
  private memoHarnessState: MemoHarnessState = defaultMemoHarnessState()

  /**
   * Hydrate retrieval stats, persisted belief states, and MemoHarness state from the SQLite runtime database on store open.
   * @param runtimeDb - SQLite runtime database backing retrieval stats, beliefs, and metadata.
   */
  hydrateFromRuntimeDb(runtimeDb: MemoryRuntimeDb): void {
    this.retrievalStatsCache.clear()
    this.beliefOverlayCache.clear()
    this.dirtyUsageIds.clear()
    this.dirtyBeliefIds.clear()
    this.dirtyUtilityDeltas.clear()
    this.dirtyMemoHarnessState = false
    const hydratedStats = runtimeDb.loadRetrievalStats()
    for (const [cardId, stat] of hydratedStats.entries()) {
      this.retrievalStatsCache.set(cardId, { ...stat })
    }
    const hydratedBeliefs = runtimeDb.loadBeliefStates()
    for (const [cardId, belief] of hydratedBeliefs.entries()) {
      this.beliefOverlayCache.set(cardId, belief)
    }
    this.memoHarnessState = parseMemoHarnessState(runtimeDb.getMetaValue('memo_harness_state'))
  }

  /**
   * Whether any derived retrieval usage counters or failed SQLite belief/feedback writes are pending flush.
   * @returns `true` when dirty usage counters or pending SQLite retries remain unflushed.
   */
  hasDirtyUsage(): boolean {
    return this.dirtyUsageIds.size > 0
      || this.dirtyBeliefIds.size > 0
      || this.dirtyMemoHarnessState
      || this.dirtyUtilityDeltas.size > 0
  }

  /**
   * Return a cloned record overlaid with the newest derived retrieval count and timestamp.
   * @param record - Durable memory record to overlay.
   * @returns Cloned record with overlaid usage counters.
   */
  overlayUsage(record: MemoryRecord): MemoryRecord {
    const stat = this.retrievalStatsCache.get(record.id)
    if (stat === undefined) return { ...record }
    return {
      ...record,
      useCount: Math.max(record.useCount, stat.count),
      lastUsedAt: newerIsoTimestamp(record.lastUsedAt, stat.lastRetrievedAt),
    }
  }

  /**
   * Compute the effective monotonic usage count combining durable record and derived SQLite cache.
   * @param record - Durable memory record.
   * @returns Effective non-decreasing usage count.
   */
  effectiveUseCountOf(record: MemoryRecord): number {
    const stat = this.retrievalStatsCache.get(record.id)
    return stat === undefined ? record.useCount : Math.max(record.useCount, stat.count)
  }

  /**
   * Compute the effective monotonic `lastUsedAt` ISO timestamp for `record`.
   * @param record - Durable memory record.
   * @returns Newest ISO timestamp across durable and cached usage.
   */
  effectiveLastUsedAtOf(record: MemoryRecord): string {
    const stat = this.retrievalStatsCache.get(record.id)
    return stat === undefined ? record.lastUsedAt : newerIsoTimestamp(record.lastUsedAt, stat.lastRetrievedAt)
  }

  /**
   * Return the current bounded cumulative utility score (`0` when absent or non-finite).
   * @param id - Memory record ID.
   * @returns Current utility score.
   */
  utilityScoreOf(id: MemoryId): number {
    const score = this.retrievalStatsCache.get(id)?.utilityScore ?? 0
    return Number.isFinite(score) ? score : 0
  }

  /**
   * Compute the Laplace-smoothed Bayesian reliability multiplier with smooth chronic demotion down to `0.55` at `-5.0`.
   * @param id - Memory record ID.
   * @returns Bounded utility ranking multiplier.
   */
  utilityMultiplierOf(id: MemoryId): number {
    const score = this.utilityScoreOf(id)
    if (score === 0) return 1
    if (score > 0) {
      const clamped = Math.min(UTILITY_MAX_SCORE, score)
      return computeBayesianReliabilityMultiplier({ helpful: clamped * 2, noise: 0, corrections: 0 })
    }
    if (score > -1.5) {
      return computeBayesianReliabilityMultiplier({ helpful: 0, noise: Math.abs(score) * 2, corrections: 0 })
    }
    const clamped = Math.max(UTILITY_MIN_SCORE, score)
    const baseAtThreshold = computeBayesianReliabilityMultiplier({ helpful: 0, noise: 3, corrections: 0 })
    const t = Math.max(0, Math.min(1, (-clamped - 1.5) / 3.5))
    return Math.round((baseAtThreshold - t * (baseAtThreshold - 0.55)) * 10_000) / 10_000
  }

  /**
   * Resolve the effective Hindsight belief state for `record`, preferring runtime Bayesian overlay
   * when updated during this session and falling back to the persisted `record.beliefState`.
   * @param record - Candidate memory record.
   * @returns Effective belief state, or `undefined` when neutral/absent.
   */
  effectiveBeliefOf(record: Pick<MemoryRecord, 'id' | 'beliefState'>): MemoryBeliefState | undefined {
    return this.beliefOverlayCache.get(record.id) ?? record.beliefState
  }

  /**
   * Compute the bounded `[0.65, 1.25]` recall multiplier from a record's effective belief state
   * (returns `1.0` when neutral or absent for zero cold-start regression).
   * @param record - Candidate memory record.
   * @returns Bounded belief recall multiplier.
   */
  beliefMultiplierOf(record: Pick<MemoryRecord, 'id' | 'beliefState'>): number {
    return computeBeliefRecallMultiplier(this.effectiveBeliefOf(record))
  }

  /**
   * Apply a 0-LLM Bayesian belief update (support, refute, or counterexample condition split)
   * into the runtime overlay cache for `id`.
   * @param id - Memory record ID.
   * @param outcome - Bayesian update direction.
   * @param options - Optional base persisted belief, weight, condition clause, and ISO timestamp.
   * @returns Updated immutable belief state.
   */
  recordBeliefUpdate(
    id: MemoryId,
    outcome: BeliefUpdateOutcome,
    options: {
      readonly baseBelief?: MemoryBeliefState | undefined
      readonly weight?: number | undefined
      readonly condition?: string | undefined
      readonly nowIso?: string | undefined
    } = {},
  ): MemoryBeliefState {
    const prev = this.beliefOverlayCache.get(id) ?? options.baseBelief
    const next = updateBeliefState(prev, outcome, {
      ...(options.weight === undefined ? {} : { weight: options.weight }),
      ...(options.condition === undefined ? {} : { condition: options.condition }),
      ...(options.nowIso === undefined ? {} : { nowIso: options.nowIso }),
    })
    this.beliefOverlayCache.set(id, next)
    this.dirtyBeliefIds.add(id)
    return next
  }

  /**
   * Compute the effective Ebbinghaus retention score overlaying cached retrieval stats.
   * @param record - Memory record to score.
   * @param pinned - Whether the record is pinned by owner preference.
   * @param nowMs - Current Unix timestamp in milliseconds.
   * @returns Effective Ebbinghaus retention score.
   */
  effectiveEbbinghausScore(record: MemoryRecord, pinned: boolean, nowMs: number): number {
    const stat = this.retrievalStatsCache.get(record.id)
    if (stat === undefined) {
      return computeEbbinghausScore(record, pinned, nowMs)
    }
    const effectiveCount = Math.max(record.useCount, stat.count)
    const effectiveLastUsedAt = newerIsoTimestamp(record.lastUsedAt, stat.lastRetrievedAt)
    if (effectiveCount === record.useCount && effectiveLastUsedAt === record.lastUsedAt) {
      return computeEbbinghausScore(record, pinned, nowMs)
    }
    return computeEbbinghausScore({
      ...record,
      useCount: effectiveCount,
      lastUsedAt: effectiveLastUsedAt,
    }, pinned, nowMs)
  }

  /**
   * Clear dirty usage flags whose latest in-memory stats did not advance past `flushedSnapshots`.
   * @param flushedSnapshots - Snapshots written to `memories.json`.
   */
  clearFlushedDirtyIds(flushedSnapshots: ReadonlyMap<MemoryId, FlushedUsageSnapshot>): void {
    for (const [id, written] of flushedSnapshots.entries()) {
      const latest = this.retrievalStatsCache.get(id)
      if (
        latest === undefined
        || (latest.count <= written.count
          && newerIsoTimestamp(written.lastUsedAt, latest.lastRetrievedAt) === written.lastUsedAt)
      ) {
        this.dirtyUsageIds.delete(id)
      }
    }
  }

  /**
   * Apply cached derived usage counts and timestamps onto `document.records` in place.
   * @param document - Memory document to update in place.
   * @returns `true` if any record was modified.
   */
  applyDerivedUsageInPlace(document: MemoryDocument): boolean {
    let changed = false
    for (const row of document.records) {
      const stat = this.retrievalStatsCache.get(row.id)
      if (stat === undefined) continue
      const nextCount = Math.max(row.useCount, stat.count)
      const nextUsedAt = newerIsoTimestamp(row.lastUsedAt, stat.lastRetrievedAt)
      if (nextCount !== row.useCount || nextUsedAt !== row.lastUsedAt) {
        row.useCount = nextCount
        row.lastUsedAt = nextUsedAt
        changed = true
      }
    }
    return changed
  }

  /**
   * Record retrieval usage directly into SQLite `retrieval_stats` and in-memory cache
   * without acquiring the `memories.json` write lock.
   * @param runtimeDb - Derived SQLite runtime database.
   * @param matched - Matched records whose usage counters should increment.
   * @param nowIso - ISO timestamp of the retrieval event.
   * @returns Cloned records with updated usage counters.
   */
  recordDerivedUsage(
    runtimeDb: MemoryRuntimeDb,
    matched: readonly MemoryRecord[],
    nowIso: string,
  ): MemoryRecord[] {
    if (matched.length === 0) return []
    const updatedStats = runtimeDb.recordRetrievalStats(
      matched.map(row => ({
        id: row.id,
        baseUseCount: this.effectiveUseCountOf(row),
      })),
      nowIso,
    )
    const out: MemoryRecord[] = []
    for (const row of matched) {
      const prevStat = this.retrievalStatsCache.get(row.id)
      const persisted = updatedStats.get(row.id)
      const nextCount = persisted !== undefined
        ? Math.max(row.useCount, persisted.count)
        : this.effectiveUseCountOf(row) + 1
      const nextLastUsedAt = persisted !== undefined
        ? newerIsoTimestamp(row.lastUsedAt, persisted.lastRetrievedAt)
        : newerIsoTimestamp(this.effectiveLastUsedAtOf(row), nowIso)
      this.retrievalStatsCache.set(row.id, {
        count: nextCount,
        lastRetrievedAt: nextLastUsedAt,
        utilityScore: prevStat?.utilityScore ?? 0,
      })
      this.dirtyUsageIds.add(row.id)
      const cloned = structuredClone(row)
      cloned.useCount = nextCount
      cloned.lastUsedAt = nextLastUsedAt
      out.push(cloned)
    }
    return out
  }

  /**
   * Reconcile cached stats and clear flushed dirty IDs after a locked `mutate()` document write.
   * @param runtimeDb - Derived SQLite runtime database.
   * @param records - Committed document records.
   * @param flushedSnapshots - Flushed usage snapshots captured prior to write.
   */
  syncAfterDocumentWrite(
    runtimeDb: MemoryRuntimeDb,
    records: readonly MemoryRecord[],
    flushedSnapshots: ReadonlyMap<MemoryId, FlushedUsageSnapshot>,
  ): void {
    // Keep derived stats in sync when mutate() itself incremented usage (e.g. duplicate remember) without dropping concurrent recalls.
    for (const row of records) {
      const cachedStat = this.retrievalStatsCache.get(row.id)
      if (cachedStat !== undefined && row.useCount > cachedStat.count) {
        this.retrievalStatsCache.set(row.id, {
          count: row.useCount,
          lastRetrievedAt: newerIsoTimestamp(cachedStat.lastRetrievedAt, row.lastUsedAt),
          utilityScore: cachedStat.utilityScore,
        })
        runtimeDb.recordRetrievalStats([{ id: row.id, baseUseCount: Math.max(0, row.useCount - 1) }], row.lastUsedAt)
      }
    }
    this.clearFlushedDirtyIds(flushedSnapshots)
  }

  /**
   * Sync SQLite and in-memory stats after a locked format-1/expiry matched-usage write.
   * @param runtimeDb - Derived SQLite runtime database.
   * @param matched - Records updated on disk.
   * @param explicitNowIso - Optional explicit retrieval timestamp.
   */
  syncAfterMatchedUsageWrite(
    runtimeDb: MemoryRuntimeDb,
    matched: readonly MemoryRecord[],
    explicitNowIso?: string,
  ): void {
    if (matched.length === 0) return
    const stats = runtimeDb.recordRetrievalStats(
      matched.map(r => ({ id: r.id, baseUseCount: Math.max(0, r.useCount - 1) })),
      explicitNowIso ?? matched[0]?.lastUsedAt,
    )
    for (const row of matched) {
      const persisted = stats.get(row.id)
      const prevStat = this.retrievalStatsCache.get(row.id)
      this.retrievalStatsCache.set(row.id, {
        count: Math.max(row.useCount, persisted?.count ?? row.useCount),
        lastRetrievedAt: newerIsoTimestamp(row.lastUsedAt, persisted?.lastRetrievedAt ?? row.lastUsedAt),
        utilityScore: prevStat?.utilityScore ?? 0,
      })
      this.dirtyUsageIds.delete(row.id)
    }
  }

  /**
   * Merge fresh SQLite stats onto `document` and compute which records need writing during flush.
   * @param document - Loaded `memories.json` document to update.
   * @param runtimeDb - Derived SQLite runtime database.
   * @returns Prepared flush plan with flushed count and snapshot map.
   */
  prepareDirtyUsageFlush(document: MemoryDocument, runtimeDb: MemoryRuntimeDb): DirtyUsageFlushPlan {
    if (this.dirtyMemoHarnessState) {
      if (runtimeDb.setMetaValue('memo_harness_state', JSON.stringify(this.memoHarnessState))) {
        this.dirtyMemoHarnessState = false
      }
    }
    if (this.dirtyUtilityDeltas.size > 0) {
      for (const [id, pending] of [...this.dirtyUtilityDeltas.entries()]) {
        const failBefore = runtimeDb.getPersistenceFailureCount()
        runtimeDb.updateRetrievalUtility([id], pending.delta, pending.floor)
        if (runtimeDb.getPersistenceFailureCount() === failBefore) {
          this.dirtyUtilityDeltas.delete(id)
        }
      }
    }
    if (this.dirtyBeliefIds.size > 0) {
      const beliefEntries: { readonly cardId: MemoryId; readonly belief: MemoryBeliefState }[] = []
      for (const id of this.dirtyBeliefIds) {
        const belief = this.beliefOverlayCache.get(id)
        if (belief !== undefined) beliefEntries.push({ cardId: id, belief })
      }
      if (beliefEntries.length === 0) {
        this.dirtyBeliefIds.clear()
      } else if (runtimeDb.upsertBeliefStatesBatch(beliefEntries)) {
        for (const entry of beliefEntries) {
          this.dirtyBeliefIds.delete(entry.cardId)
        }
      }
    }
    const pendingIds = [...this.dirtyUsageIds]
    const freshStats = runtimeDb.loadRetrievalStats(pendingIds)
    for (const [id, stat] of freshStats.entries()) {
      const cur = this.retrievalStatsCache.get(id)
      this.retrievalStatsCache.set(id, {
        count: Math.max(cur?.count ?? 0, stat.count),
        lastRetrievedAt: cur === undefined ? stat.lastRetrievedAt : newerIsoTimestamp(cur.lastRetrievedAt, stat.lastRetrievedAt),
        utilityScore: stat.utilityScore,
      })
    }
    const flushedSnapshots = new Map<MemoryId, FlushedUsageSnapshot>()
    const presentIds = new Set<MemoryId>()
    let flushed = 0
    for (const row of document.records) {
      presentIds.add(row.id)
      const stat = this.retrievalStatsCache.get(row.id)
      if (stat === undefined) continue
      const nextCount = Math.max(row.useCount, stat.count)
      const nextUsedAt = newerIsoTimestamp(row.lastUsedAt, stat.lastRetrievedAt)
      if (nextCount !== row.useCount || nextUsedAt !== row.lastUsedAt) {
        row.useCount = nextCount
        row.lastUsedAt = nextUsedAt
        flushed += 1
      }
      flushedSnapshots.set(row.id, { count: row.useCount, lastUsedAt: row.lastUsedAt })
    }
    return { flushed, flushedSnapshots, pendingIds, presentIds }
  }

  /**
   * Finalize dirty ID cleanup after a flush plan completes.
   * @param plan - Flush plan returned by {@link prepareDirtyUsageFlush}.
   */
  finishDirtyUsageFlush(plan: DirtyUsageFlushPlan): void {
    // Only clear dirty flags whose latest derived count/timestamp did not advance concurrently during lock/write.
    this.clearFlushedDirtyIds(plan.flushedSnapshots)
    for (const id of plan.pendingIds) {
      if (!plan.presentIds.has(id)) this.dirtyUsageIds.delete(id)
    }
  }

  /**
   * Apply one MemoHarness online feedback signal and update bounded utility scores in SQLite + cache.
   * Protects pinned and `owner-ui` records from `causal_regression` penalties while keeping
   * session-sourced records (including `T0_OWNER`) subject to causal regression attribution.
   * @param runtimeDb - Derived SQLite runtime kernel storing `memo_harness_state` and `retrieval_stats`.
   * @param event - Observed retrieval or causal feedback event.
   * @param options - Optional Plan-mode read-only guard and record metadata lookup for causal protection.
   * @returns Cloned snapshot of the updated MemoHarness calibration state.
   */
  recordRetrievalFeedback(
    runtimeDb: MemoryRuntimeDb,
    event: RetrievalFeedbackEvent,
    options?: {
      readonly readOnly?: boolean
      readonly recordLookup?: (id: MemoryId) => {
        readonly pinned: boolean
        readonly isOwnerUi: boolean
        readonly beliefState?: MemoryBeliefState
      } | undefined
    },
  ): MemoHarnessState {
    if (options?.readOnly === true) {
      return structuredClone(this.memoHarnessState)
    }
    this.memoHarnessState = applyRetrievalFeedback(this.memoHarnessState, event)
    if (runtimeDb.setMetaValue('memo_harness_state', JSON.stringify(this.memoHarnessState))) {
      this.dirtyMemoHarnessState = false
    } else {
      this.dirtyMemoHarnessState = true
    }
    if (event.recordIds !== undefined && event.recordIds.length > 0) {
      const delta = feedbackUtilityDelta(event.kind)
      if (delta !== 0) {
        const floor = event.kind === 'hit_unadopted' ? UNADOPTED_UTILITY_FLOOR : UTILITY_MIN_SCORE
        const uniqueIds = [...new Set(event.recordIds)]
        const targetIds = event.kind === 'hit_unadopted'
          ? uniqueIds.filter(id => this.utilityScoreOf(id) > UNADOPTED_UTILITY_FLOOR)
          : event.kind === 'causal_regression'
            ? uniqueIds.filter((id) => {
              const meta = options?.recordLookup?.(id)
              return meta?.pinned !== true && meta?.isOwnerUi !== true
            })
            : uniqueIds
        if (targetIds.length > 0) {
          const failBefore = runtimeDb.getPersistenceFailureCount()
          runtimeDb.updateRetrievalUtility(targetIds, delta, floor)
          const utilityPersisted = runtimeDb.getPersistenceFailureCount() === failBefore
          const updatedBeliefEntries: { readonly cardId: MemoryId; readonly belief: MemoryBeliefState }[] = []
          for (const id of targetIds) {
            const prev = this.retrievalStatsCache.get(id)
            if (prev !== undefined) {
              const current = Number.isFinite(prev.utilityScore) ? prev.utilityScore : 0
              if (delta < 0 && current <= floor) {
                prev.utilityScore = current
              } else {
                const updated = Math.round((current + delta) * 10_000) / 10_000
                prev.utilityScore = Math.max(floor, Math.min(UTILITY_MAX_SCORE, updated))
              }
            } else {
              const initial = Math.round(delta * 10_000) / 10_000
              this.retrievalStatsCache.set(id, {
                count: 0,
                lastRetrievedAt: '',
                utilityScore: Math.max(floor, Math.min(UTILITY_MAX_SCORE, initial)),
              })
            }
            if (!utilityPersisted) {
              const prevPending = this.dirtyUtilityDeltas.get(id)
              this.dirtyUtilityDeltas.set(id, {
                delta: Math.round(((prevPending?.delta ?? 0) + delta) * 10_000) / 10_000,
                floor: prevPending === undefined ? floor : Math.min(prevPending.floor, floor),
              })
            }
            const meta = options?.recordLookup?.(id)
            if (event.kind === 'causal_verified_pass') {
              const nextBelief = this.recordBeliefUpdate(id, 'support', {
                weight: 1.5,
                ...(meta?.beliefState === undefined ? {} : { baseBelief: meta.beliefState }),
              })
              updatedBeliefEntries.push({ cardId: id, belief: nextBelief })
            } else if (event.kind === 'causal_regression') {
              const nextBelief = this.recordBeliefUpdate(id, 'refute', {
                weight: 1.5,
                ...(meta?.beliefState === undefined ? {} : { baseBelief: meta.beliefState }),
              })
              updatedBeliefEntries.push({ cardId: id, belief: nextBelief })
            }
          }
          if (updatedBeliefEntries.length > 0 && runtimeDb.upsertBeliefStatesBatch(updatedBeliefEntries)) {
            for (const entry of updatedBeliefEntries) {
              this.dirtyBeliefIds.delete(entry.cardId)
            }
          }
        }
      }
    }
    return structuredClone(this.memoHarnessState)
  }

  /**
   * Return a cloned snapshot of the current MemoHarness calibration state.
   * @returns Cloned MemoHarness state.
   */
  getRetrievalHarnessState(): MemoHarnessState {
    return structuredClone(this.memoHarnessState)
  }

  /**
   * Read the current MemoHarness recall threshold knobs (per-domain when calibrated, else global).
   * @param domain - Optional memory domain.
   * @returns Bounded MemoHarness retrieval knobs.
   */
  getHarnessKnobs(domain?: MemoryDomain): MemoHarnessKnobs {
    return resolveHarnessKnobsForDomain(this.memoHarnessState, domain)
  }

  /**
   * List active procedural/pitfall/experience memories whose cumulative utility score
   * dropped below `threshold` due to repeated dismissals or corrections (for Auto-Dream & Health audit).
   * @param records - Memory records to inspect.
   * @param threshold - Maximum utility score included as flaky (default `-1.5`).
   * @returns Bounded list of low-reliability procedural items.
   */
  listLowReliabilityProceduralItems(records: readonly MemoryRecord[], threshold = -1.5): MemoryFlakyProcedureItem[] {
    const PROCEDURAL_KINDS = new Set(['experience', 'pitfall', 'template', 'convention', 'feedback'])
    const flaky: MemoryFlakyProcedureItem[] = []
    for (const row of records) {
      if (row.status !== 'active') continue
      const isProcedural = row.category === 'shared_experience'
        || (row.kind !== undefined && PROCEDURAL_KINDS.has(row.kind))
      if (!isProcedural) continue
      const score = this.retrievalStatsCache.get(row.id)?.utilityScore ?? 0
      if (score <= threshold) {
        const cleanText = row.text.trim().replace(/\s+/gu, ' ')
        const domain: MemoryDomain = row.domain ?? (row.category === 'shared_experience' ? 'project' : 'daily')
        flaky.push({
          id: row.id,
          text: cleanText.length > 140 ? `${cleanText.slice(0, 139)}…` : cleanText,
          domain,
          utilityScore: Math.round(score * 100) / 100,
        })
      }
    }
    flaky.sort((a, b) => a.utilityScore - b.utilityScore || a.id.localeCompare(b.id))
    return flaky.slice(0, 12)
  }

  /**
   * List active procedural/pitfall/experience memory IDs whose cumulative utility score
   * dropped below `threshold` due to repeated dismissals or corrections (for Auto-Dream audit).
   * @param records - Memory records to inspect.
   * @param threshold - Maximum utility score included as flaky (default `-1.5`).
   * @returns Bounded list of low-reliability procedural record IDs.
   */
  listLowReliabilityProceduralIds(records: readonly MemoryRecord[], threshold = -1.5): MemoryId[] {
    return this.listLowReliabilityProceduralItems(records, threshold).map(item => item.id)
  }

  /**
   * Reconcile cached stats and MemoHarness state after syncing newer disk commits.
   * @param runtimeDb - Derived SQLite runtime database.
   * @param memories - Synchronized memory document.
   */
  reconcileFromDisk(runtimeDb: MemoryRuntimeDb, memories: MemoryDocument): void {
    const freshStats = runtimeDb.loadRetrievalStats()
    const freshBeliefs = runtimeDb.loadBeliefStates()
    const activeFreshIds = new Set<MemoryId>()
    const activeAfterSync = memoryValidity(memories)
    for (const row of memories.records) {
      if (activeAfterSync(row.id)) activeFreshIds.add(row.id)
    }
    for (const existingId of [...this.retrievalStatsCache.keys()]) {
      if (!activeFreshIds.has(existingId)) {
        this.retrievalStatsCache.delete(existingId)
        this.dirtyUsageIds.delete(existingId)
        this.dirtyUtilityDeltas.delete(existingId)
      }
    }
    for (const existingBeliefId of [...this.beliefOverlayCache.keys()]) {
      if (!activeFreshIds.has(existingBeliefId)) {
        this.beliefOverlayCache.delete(existingBeliefId)
        this.dirtyBeliefIds.delete(existingBeliefId)
      }
    }
    for (const dirtyBeliefId of [...this.dirtyBeliefIds]) {
      if (!activeFreshIds.has(dirtyBeliefId)) {
        this.dirtyBeliefIds.delete(dirtyBeliefId)
      }
    }
    for (const [cardId, stat] of freshStats.entries()) {
      if (!activeFreshIds.has(cardId)) continue
      const cur = this.retrievalStatsCache.get(cardId)
      this.retrievalStatsCache.set(cardId, {
        count: Math.max(cur?.count ?? 0, stat.count),
        lastRetrievedAt: cur === undefined ? stat.lastRetrievedAt : newerIsoTimestamp(cur.lastRetrievedAt, stat.lastRetrievedAt),
        utilityScore: stat.utilityScore,
      })
    }
    for (const [cardId, belief] of freshBeliefs.entries()) {
      if (!activeFreshIds.has(cardId)) continue
      if (!this.dirtyBeliefIds.has(cardId)) {
        this.beliefOverlayCache.set(cardId, belief)
      }
    }
    this.memoHarnessState = parseMemoHarnessState(runtimeDb.getMetaValue('memo_harness_state'))
  }

  /**
   * Remove purged card IDs from in-memory usage, belief overlay, and dirty tracking caches.
   * @param ids - Purged memory record IDs.
   */
  purgeIds(ids: readonly MemoryId[]): void {
    for (const id of ids) {
      this.retrievalStatsCache.delete(id)
      this.dirtyUsageIds.delete(id)
      this.beliefOverlayCache.delete(id)
      this.dirtyBeliefIds.delete(id)
      this.dirtyUtilityDeltas.delete(id)
    }
  }

  /** Clear all in-memory usage tracking, belief overlay, and dirty retry caches on store close. */
  clear(): void {
    this.retrievalStatsCache.clear()
    this.dirtyUsageIds.clear()
    this.beliefOverlayCache.clear()
    this.dirtyBeliefIds.clear()
    this.dirtyUtilityDeltas.clear()
    this.dirtyMemoHarnessState = false
  }
}

function feedbackUtilityDelta(kind: RetrievalFeedbackKind): number {
  switch (kind) {
    case 'hit_helpful':
      return 0.5
    case 'causal_verified_pass':
      return CAUSAL_VERIFIED_PASS_DELTA
    case 'noise_dismissed':
      return -0.5
    case 'correction_after_recall':
      return -0.3
    case 'hit_unadopted':
      return -0.1
    case 'causal_regression':
      return CAUSAL_REGRESSION_DELTA
    case 'miss_followup_search':
      return 0
  }
}

/**
 * Upgrade a legacy format-1 `memories.json` document to format-2 after creating a verified backup.
 * @param memoryFile - Absolute path to `memories.json`.
 * @param document - Loaded memory document to upgrade in place.
 */
export async function upgradeLegacyMemoryDocument(memoryFile: string, document: MemoryDocument): Promise<void> {
  if (document.format === 1) {
    const backupFile = memoryFile.replace('memories.json', 'memories.format1.backup.json')
    try {
      await copyFile(memoryFile, backupFile, constants.COPYFILE_EXCL)
    } catch (error) {
      if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST')) throw error
      const original = await readFile(memoryFile, 'utf8')
      const backup = await readFile(backupFile, 'utf8')
      if (original !== backup) throw new Error('memory: legacy backup differs; original left unchanged')
    }
    document.format = 2
  }
}

/**
 * Compute the next monotonic commit sequence number from memory records and disk head.
 * @param currentCommitSeq - Current in-memory commit sequence number.
 * @param document - Current memory document.
 * @param diskHead - Optional disk commit-head watermark.
 * @returns Next monotonic commit sequence number.
 */
export function computeNextCommitSeq(
  currentCommitSeq: number,
  document: MemoryDocument,
  diskHead?: MemoryCommitHead,
): number {
  let maxExistingSerial = Math.max(currentCommitSeq, diskHead?.commitSeq ?? 0)
  for (const row of document.records) {
    if (row.serialNo !== undefined && row.serialNo > maxExistingSerial) maxExistingSerial = row.serialNo
  }
  return maxExistingSerial + 1
}

/** Prepared mutation delta produced before writing `memories.json` in `MemoryStore.mutate`. */
export interface PreparedMutationCommitDelta {
  readonly beforeById: Map<MemoryId, MemoryRecord>
  readonly changedRecords: MemoryRecord[]
  readonly newActiveRecords: MemoryRecord[]
  readonly replacedOldIds: MemoryId[]
  readonly derivedIds: MemoryId[]
  readonly nextCommitSeq: number
  readonly txId: string
  readonly flushedSnapshots: Map<MemoryId, FlushedUsageSnapshot>
}

/**
 * Compare two memory records for content-level changes ignoring mutable retrieval counters.
 * @param prev - Previous memory record snapshot.
 * @param next - Candidate next memory record snapshot.
 * @returns `true` when all content, metadata, status, and scheduling fields match.
 */
function sameContentRevision(prev: MemoryRecord, next: MemoryRecord): boolean {
  if (prev === next) return true
  return prev.id === next.id
    && prev.factId === next.factId
    && prev.text === next.text
    && prev.status === next.status
    && prev.category === next.category
    && prev.domain === next.domain
    && prev.kind === next.kind
    && prev.topic === next.topic
    && prev.mastery === next.mastery
    && prev.createdAt === next.createdAt
    && prev.approvedBy === next.approvedBy
    && prev.replaces === next.replaces
    && prev.supersededBy === next.supersededBy
    && prev.invalidatedBy === next.invalidatedBy
    && prev.expiresAt === next.expiresAt
    && prev.validFrom === next.validFrom
    && prev.validTo === next.validTo
    && prev.serialNo === next.serialNo
    && prev.txId === next.txId
    && prev.bodyRef === next.bodyRef
    && prev.contextCondition === next.contextCondition
    && prev.trustTier === next.trustTier
    && prev.transferability === next.transferability
    && prev.artifactRef === next.artifactRef
    && prev.slotKey === next.slotKey
    && (prev.scope === next.scope || isDeepStrictEqual(prev.scope, next.scope))
    && (prev.source === next.source || isDeepStrictEqual(prev.source, next.source))
    && (prev.tags === next.tags || isDeepStrictEqual(prev.tags, next.tags))
    && (prev.globs === next.globs || isDeepStrictEqual(prev.globs, next.globs))
    && (prev.facets === next.facets || isDeepStrictEqual(prev.facets, next.facets))
    && (prev.anchoredPaths === next.anchoredPaths || isDeepStrictEqual(prev.anchoredPaths, next.anchoredPaths))
    && (prev.derivedFrom === next.derivedFrom || isDeepStrictEqual(prev.derivedFrom, next.derivedFrom))
    && (prev.historyFrom === next.historyFrom || isDeepStrictEqual(prev.historyFrom, next.historyFrom))
    && (prev.fsrs === next.fsrs || isDeepStrictEqual(prev.fsrs, next.fsrs))
    && (prev.proceduralSkill === next.proceduralSkill || isDeepStrictEqual(prev.proceduralSkill, next.proceduralSkill))
    && (prev.beliefState === next.beliefState || isDeepStrictEqual(prev.beliefState, next.beliefState))
}

function sameJsonItemArray<T>(prev: readonly T[], next: readonly T[]): boolean {
  if (prev === next) return true
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i] !== next[i] && !isDeepStrictEqual(prev[i], next[i])) return false
  }
  return true
}

/**
 * Compare two durable {@link MemoryDocument} snapshots ignoring mutable record usage fields
 * (`useCount`, `lastUsedAt`) without allocating cloned arrays or objects.
 * @param prev - Previous document snapshot.
 * @param next - Candidate next document snapshot.
 * @returns `true` if format, cautious flag, drafts, approvals, evolutions, or any record content changed.
 */
export function hasNonUsageMemoryDocumentChanges(prev: MemoryDocument, next: MemoryDocument): boolean {
  if (prev === next) return false
  if (
    prev.format !== next.format
    || prev.cautious !== next.cautious
    || prev.records.length !== next.records.length
    || !sameJsonItemArray(prev.drafts, next.drafts)
    || !sameJsonItemArray(prev.approvals, next.approvals)
    || !sameJsonItemArray(prev.evolutions, next.evolutions)
  ) {
    return true
  }
  for (let i = 0; i < prev.records.length; i += 1) {
    const prevRow = prev.records[i]
    const nextRow = next.records[i]
    if (prevRow === undefined || nextRow === undefined || !sameContentRevision(prevRow, nextRow)) {
      return true
    }
  }
  return false
}

/**
 * Assign monotonic serial numbers, transaction IDs, card body references, and stale-suspect flags
 * onto `next`, then overlay in-memory derived usage stats prior to atomic commit.
 * @param params - Pre-commit snapshot, candidate next document, watermarks, and tracker helpers.
 * @returns Prepared mutation commit delta.
 */
export function prepareMutationCommitDelta(params: {
  readonly before: Pick<MemoryDocument, 'records'>
  readonly next: MemoryDocument
  readonly currentCommitSeq: number
  readonly diskHead: MemoryCommitHead | undefined
  readonly runtimeDb: MemoryRuntimeDb
  readonly usageTracker: MemoryUsageTracker
  readonly anchorLabelForScope: (scope: MemoryScope) => string | undefined
}): PreparedMutationCommitDelta {
  const { before, next, currentCommitSeq, diskHead, runtimeDb, usageTracker, anchorLabelForScope } = params
  const beforeById = new Map<MemoryId, MemoryRecord>()
  for (const row of before.records) beforeById.set(row.id, row)
  const changedRecords: MemoryRecord[] = []
  const changedIdSet = new Set<MemoryId>()
  const markChanged = (row: MemoryRecord): void => {
    if (!changedIdSet.has(row.id)) {
      changedIdSet.add(row.id)
      changedRecords.push(row)
    }
  }
  const newActiveRecords: MemoryRecord[] = []
  const replacedOldIds: MemoryId[] = []
  const derivedIds: MemoryId[] = []
  const nextCommitSeq = computeNextCommitSeq(currentCommitSeq, next, diskHead)
  const txId = `tx_${randomUUID().slice(0, 12)}`
  let activeCount = 0
  for (const r of next.records) {
    if (r.status === 'active') activeCount += 1
  }
  const useTwoLevelBucket = activeCount > 500

  for (const row of next.records) {
    const prev = beforeById.get(row.id)
    if (prev === undefined || !sameContentRevision(prev, row)) {
      if (prev === undefined) {
        row.serialNo = nextCommitSeq
        row.txId = txId
        if (row.status === 'active') {
          if (row.validFrom === undefined) {
            row.validFrom = row.createdAt
          }
          const anchorLabel = anchorLabelForScope(row.scope)
          if (anchorLabel !== undefined || useTwoLevelBucket) {
            row.bodyRef = computeCardRelativePath(row, {
              ...(anchorLabel === undefined ? {} : { workspaceAnchorLabel: anchorLabel }),
              useTwoLevelBucket,
            })
          }
        }
        newActiveRecords.push(row)
        if (row.replaces !== undefined) replacedOldIds.push(row.replaces)
        else if (row.historyFrom !== undefined && row.historyFrom.length > 0) replacedOldIds.push(...row.historyFrom)
        for (const dep of row.derivedFrom ?? []) derivedIds.push(dep)
      }
      markChanged(row)
    }
  }

  // 槽位/事实取代时补齐旧记录 `validTo`（ISO UTC），并通过 2-hop 因果闭包将同作用域受影响活跃卡标为 `stale_suspect`
  const recordById = new Map(next.records.map(row => [row.id, row]))
  const fallbackNowIso = new Date(Date.now()).toISOString()
  for (const created of newActiveRecords) {
    if (created.status !== 'active') continue
    const replacedTargets = new Set<MemoryId>()
    if (created.replaces !== undefined) replacedTargets.add(created.replaces)
    for (const prevId of created.historyFrom ?? []) replacedTargets.add(prevId)
    for (const oldId of replacedTargets) {
      const oldReplaced = recordById.get(oldId)
      if (oldReplaced === undefined) continue
      if (oldReplaced.status !== 'active' && oldReplaced.validTo === undefined) {
        oldReplaced.validTo = created.createdAt || fallbackNowIso
        markChanged(oldReplaced)
      }
      const suspects = runtimeDb.findTwoHopStaleSuspectCardIds(
        scopeKeyOf(created.scope),
        oldReplaced,
        created,
        next.records,
      )
      for (const suspectId of suspects) {
        const suspectRow = recordById.get(suspectId)
        if (
          suspectRow !== undefined
          && suspectRow.status === 'active'
          && (suspectRow.kind === 'pitfall' || suspectRow.kind === 'convention' || suspectRow.kind === 'experience')
        ) {
          suspectRow.status = 'stale_suspect'
          markChanged(suspectRow)
        }
      }
    }
  }

  usageTracker.applyDerivedUsageInPlace(next)
  const flushedSnapshots = new Map<MemoryId, FlushedUsageSnapshot>()
  for (const row of next.records) {
    flushedSnapshots.set(row.id, { count: row.useCount, lastUsedAt: row.lastUsedAt })
  }
  return {
    beforeById,
    changedRecords,
    newActiveRecords,
    replacedOldIds,
    derivedIds,
    nextCommitSeq,
    txId,
    flushedSnapshots,
  }
}

/**
 * Append a best-effort op-log/commit-head entry and synchronize materialized markdown cards
 * after an authoritative `memories.json` write.
 * @param params - Directory, instance ID, records, changed card IDs, anchors, and op entry.
 * @returns Committed sequence number.
 */
export async function appendOpLogAndSyncCards(params: {
  readonly directory: string
  readonly instanceId: string
  readonly records: readonly MemoryRecord[]
  readonly changedCardIds: ReadonlySet<MemoryId>
  readonly workspaceAnchors: ReadonlyMap<string, WorkspaceAnchorIdentity>
  readonly opEntry: Omit<MemoryOpEntry, 'at'> & { readonly at?: string }
  readonly beforeSyncCards?: (committedSeq: number) => void
}): Promise<number> {
  const { directory, instanceId, records, changedCardIds, workspaceAnchors, opEntry, beforeSyncCards } = params
  const head = await appendMemoryOpAndHead(directory, {
    ...opEntry,
    at: opEntry.at ?? new Date().toISOString(),
  }, instanceId).catch(() => undefined)
  const committedSeq = head?.commitSeq ?? opEntry.commitSeq
  beforeSyncCards?.(committedSeq)
  await syncMaterializedCards(directory, records, changedCardIds, workspaceAnchors).catch(() => {})
  return committedSeq
}

/**
 * Best-effort purge of matching unconsolidated cues after authoritative forget/revert commit.
 * @param cueBuffer - Optional cue buffer instance.
 * @param records - Forgotten or reverted records.
 */
export async function purgeMatchingCuesForRecords(
  cueBuffer: CueBuffer | undefined,
  records: readonly MemoryRecord[],
): Promise<void> {
  if (records.length === 0 || cueBuffer === undefined) return
  try {
    await cueBuffer.purgeMatching(
      cue => records.some(
        row => (isSessionSource(row.source)
          && row.source.sessionId === cue.sessionId
          && row.source.seqs.includes(cue.seq))
          || copies(cue.snippet, row.text),
      ),
      undefined,
    )
  } catch {
    // 权威主档已落盘，后置线索清理失败不得掩盖已完成提交。
  }
}

/** Result returned by {@link loadStaleDiskSyncSnapshot} when external disk commits advanced. */
export interface DiskSyncOutcome {
  readonly synced: boolean
  readonly modelIndexChanged: boolean
  readonly memories?: MemoryDocument
  readonly preferences?: MemoryPreferencesDocument
  readonly recent?: RecentDocument
  readonly commitSeq: number
  readonly lastMetaCommitSeq: number
  readonly lastModelIndexRevision: string
}

/**
 * Reload durable JSON documents and SQLite derived tables inside the store serialization queue
 * whenever cross-process `commit-head.json`, `meta.commit_seq`, or `model_index` watermarks advance.
 * @param params - File paths, current watermarks, and store caches.
 * @returns Disk synchronization outcome with any reloaded documents.
 */
export async function loadStaleDiskSyncSnapshot(params: {
  readonly directory: string
  readonly memoryFile: string
  readonly preferencesFile: string
  readonly recentFile: string
  readonly readOnly: boolean
  readonly currentMemories: MemoryDocument
  readonly commitSeq: number
  readonly lastMetaCommitSeq: number
  readonly lastModelIndexRevision: string
  readonly runtimeDb: MemoryRuntimeDb
  readonly semanticIndex: SemanticIndex
  readonly usageTracker: MemoryUsageTracker
  readonly reloadModelIndex: (allowCreate: boolean) => boolean
  readonly boundNotes: (notes: readonly RecentNote[], memories: MemoryDocument) => RecentNote[]
  readonly emptyMemories: () => MemoryDocument
  readonly emptyRecent: () => RecentDocument
}): Promise<DiskSyncOutcome> {
  const {
    directory,
    memoryFile,
    preferencesFile,
    recentFile,
    readOnly,
    currentMemories,
    runtimeDb,
    semanticIndex,
    usageTracker,
    reloadModelIndex,
    boundNotes,
    emptyMemories,
    emptyRecent,
  } = params
  let { commitSeq, lastMetaCommitSeq, lastModelIndexRevision } = params

  const head = await readCommitHead(directory)
  const dbCommitSeq = runtimeDb.tryGetMetaCommitSeq(!readOnly)
  const modelIndexRev = runtimeDb.tryGetModelIndexRevision(!readOnly)
  const headAdvanced = head !== undefined && head.commitSeq > commitSeq
  const dbAdvanced = dbCommitSeq !== undefined && dbCommitSeq > lastMetaCommitSeq
  const modelIndexChanged = modelIndexRev !== undefined && modelIndexRev !== lastModelIndexRevision
  if (!headAdvanced && !dbAdvanced && !modelIndexChanged) {
    return { synced: false, modelIndexChanged: false, commitSeq, lastMetaCommitSeq, lastModelIndexRevision }
  }

  let nextMemories = currentMemories
  let nextPreferences: MemoryPreferencesDocument | undefined
  let nextRecent: RecentDocument | undefined

  if (headAdvanced || dbAdvanced) {
    const freshMemories = await readDocument(memoryFile, parseMemories, emptyMemories)
    const freshPrefs = await readDocument(preferencesFile, parsePreferences, emptyPreferences)
    const freshRecent = await readDocument(recentFile, parseRecent, emptyRecent)
    const diskSeq = Math.max(head?.commitSeq ?? 0, dbCommitSeq ?? 0)
    if (diskSeq < commitSeq) {
      return { synced: false, modelIndexChanged: false, commitSeq, lastMetaCommitSeq, lastModelIndexRevision }
    }
    const prevById = new Map(currentMemories.records.map(r => [r.id, contentRevision(r)]))
    nextMemories = freshMemories
    nextPreferences = freshPrefs
    nextRecent = { ...freshRecent, notes: boundNotes(freshRecent.notes, freshMemories) }
    commitSeq = Math.max(commitSeq, diskSeq)
    const freshIds = new Set<string>(freshMemories.records.map(r => r.id))
    for (const row of freshMemories.records) {
      const prev = prevById.get(row.id)
      if (prev === undefined || !isDeepStrictEqual(prev, contentRevision(row))) {
        semanticIndex.invalidate(row.id, { memoryOnly: readOnly })
      }
    }
    for (const prevId of prevById.keys()) {
      if (!freshIds.has(prevId)) semanticIndex.invalidate(prevId, { memoryOnly: readOnly })
    }
    if (dbCommitSeq !== undefined) {
      lastMetaCommitSeq = Math.max(lastMetaCommitSeq, dbCommitSeq)
    }
  }

  if (reloadModelIndex(!readOnly) && modelIndexRev !== undefined) {
    lastModelIndexRevision = modelIndexRev
  }
  usageTracker.reconcileFromDisk(runtimeDb, nextMemories)
  runtimeDb.invalidateGraphCache()

  return {
    synced: true,
    modelIndexChanged,
    ...(nextMemories === currentMemories ? {} : { memories: nextMemories }),
    ...(nextPreferences === undefined ? {} : { preferences: nextPreferences }),
    ...(nextRecent === undefined ? {} : { recent: nextRecent }),
    commitSeq,
    lastMetaCommitSeq,
    lastModelIndexRevision,
  }
}
