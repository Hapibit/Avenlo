/**
 * Derived retrieval usage overlay, Ebbinghaus decay scoring, dirty usage flushing,
 * MemoHarness retrieval-feedback calibration, post-commit op-log/card maintenance,
 * and cross-process disk watermark synchronization extracted from {@link MemoryStore}.
 * Strictly acyclic: depends only on leaf modules and `store-evolution` / `store-context` / `store-lifecycle`.
 */
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { AvenloCoreDbService } from './core-db.ts'
import { loadCoreMemoryState, readCoreMemoryWatermarks } from './core-memory-dao.ts'
import type { CueBuffer } from './cues.ts'
import {
  computeBeliefRecallMultiplier,
  updateBeliefState,
  type BeliefUpdateOutcome,
} from './belief-engine.ts'
import type { MemoryDocument, RecentDocument } from './durable.ts'
import { contentRevision } from './evolution.ts'
import { newerIsoTimestamp, pickDefined } from './internal-helpers.ts'
import { computeCardRelativePath, syncMaterializedCards, type WorkspaceAnchorIdentity } from './memory-cards.ts'
import { computeDecayedUtilityScore } from './memrl-rerank.ts'
import {
  reportMemoryUnexpectedFallback,
  scopeKeyOf,
  type MemoryCommitHead,
} from './ops-log.ts'
import type { MemoryPreferencesDocument } from './preferences.ts'
import {
  applyRetrievalFeedback, AUTO_RECALL_CIRCUIT_BREAK_SCORE, BLAME_WEIGHT_ADOPTED, BLAME_WEIGHT_INJECTED,
  CAUSAL_GENERIC_PASS_CREDIT, CAUSAL_VERIFIED_PASS_CREDIT, computeBayesianReliabilityMultiplier,
  CORE_MEMORY_CIRCUIT_BREAK_SCORE, defaultMemoHarnessState, parseMemoHarnessState, resolveHarnessKnobsForDomain,
  SILENT_COMPLIANCE_SOFT_FLOOR, UNADOPTED_UTILITY_FLOOR, UTILITY_MAX_SCORE, UTILITY_MIN_SCORE,
  type MemoHarnessKnobs, type MemoHarnessState, type RetrievalFeedbackEvent, type RetrievalFeedbackKind,
} from './retrieval-harness.ts'

/** Positive utility delta applied when a turn closes with verified tool execution and adoption. */
export const CAUSAL_VERIFIED_PASS_DELTA = CAUSAL_VERIFIED_PASS_CREDIT
/** Modest positive utility delta applied for non-verification successful turns (e.g. `read_file`-only). */
export const CAUSAL_GENERIC_PASS_DELTA = CAUSAL_GENERIC_PASS_CREDIT
/** Negative utility delta applied when a turn suffers causal regression (errors or failed verification streak). */
export const CAUSAL_REGRESSION_DELTA = -0.7

export {
  AUTO_RECALL_CIRCUIT_BREAK_SCORE, CORE_MEMORY_CIRCUIT_BREAK_SCORE, SILENT_COMPLIANCE_SOFT_FLOOR,
  UNADOPTED_UTILITY_FLOOR, UTILITY_MAX_SCORE, UTILITY_MIN_SCORE,
}
import type { MemoryRuntimeDb } from './runtime-db.ts'
import type { SemanticIndex } from './semantic.ts'
import { copies } from './store-context.ts'
import { computeEbbinghausScore, isSessionSource } from './store-evolution.ts'
import type {
  MemoryBeliefState,
  MemoryDomain,
  MemoryFlakyProcedureItem,
  MemoryId,
  MemoryRecord,
  MemoryScope,
} from './types.ts'
import { memoryValidity } from './validity.ts'

/** In-memory derived retrieval usage & feedback utility snapshot for one memory record. */
interface RetrievalStatSnapshot {
  count: number
  lastRetrievedAt: string
  utilityScore: number
  lastUtilityUpdateAt?: string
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
  readonly applyPostCommit?: () => void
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
  private usageOverlayRev = 0
  get overlayRevision(): number { return this.usageOverlayRev }
  private mergeStatCache(
    id: MemoryId, count: number, lastRetrievedAt: string, utilityScore?: number, lastUtilityUpdateAt?: string,
  ): void {
    const prev = this.retrievalStatsCache.get(id)
    const nextUtilityAt = lastUtilityUpdateAt ?? prev?.lastUtilityUpdateAt
    this.retrievalStatsCache.set(id, {
      count: Math.max(prev?.count ?? 0, count),
      lastRetrievedAt: prev === undefined ? lastRetrievedAt : newerIsoTimestamp(prev.lastRetrievedAt, lastRetrievedAt),
      utilityScore: utilityScore ?? prev?.utilityScore ?? 0,
      ...pickDefined({ lastUtilityUpdateAt: nextUtilityAt }),
    })
    this.usageOverlayRev += 1
  }

  /** Hydrate retrieval stats, persisted belief states, and MemoHarness state from SQLite on store open. */
  hydrateFromRuntimeDb(runtimeDb: MemoryRuntimeDb): void {
    this.clear()
    for (const [cardId, stat] of runtimeDb.loadRetrievalStats().entries()) this.retrievalStatsCache.set(cardId, { ...stat })
    for (const [cardId, belief] of runtimeDb.loadBeliefStates().entries()) this.beliefOverlayCache.set(cardId, belief)
    this.memoHarnessState = parseMemoHarnessState(runtimeDb.getMetaValue('memo_harness_state'))
    this.usageOverlayRev += 1
  }
  /** Whether any derived retrieval usage counters or failed SQLite belief/feedback writes are pending flush. */
  hasDirtyUsage(): boolean {
    return this.dirtyUsageIds.size > 0 || this.dirtyBeliefIds.size > 0
      || this.dirtyMemoHarnessState || this.dirtyUtilityDeltas.size > 0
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
   * Returns the exact stored accounting score when `nowMs` is omitted, or applies 30-day
   * exponential half-life decay when `nowMs` is explicitly supplied for ranking/evaluation.
   * @param id - Memory record ID.
   * @param nowMs - Optional current Unix timestamp in milliseconds for decayed ranking evaluation.
   * @returns Current accounting or decayed utility score.
   */
  utilityScoreOf(id: MemoryId, nowMs?: number): number {
    const stat = this.retrievalStatsCache.get(id)
    if (stat === undefined || !Number.isFinite(stat.utilityScore)) return 0
    if (nowMs === undefined) return stat.utilityScore
    const decayTs = stat.lastUtilityUpdateAt ?? (stat.lastRetrievedAt.length > 0 ? stat.lastRetrievedAt : undefined)
    if (decayTs === undefined) return stat.utilityScore
    return computeDecayedUtilityScore(stat.utilityScore, decayTs, nowMs)
  }

  /**
   * Compute the Laplace-smoothed Bayesian reliability multiplier with 30-day exponential utility
   * decay and smooth chronic demotion down to `0.55` at `-5.0`.
   * @param id - Memory record ID.
   * @param nowMs - Current Unix timestamp in milliseconds for utility decay (defaults to `Date.now()`).
   * @returns Bounded utility ranking multiplier.
   */
  utilityMultiplierOf(id: MemoryId, nowMs: number = Date.now()): number {
    const score = this.utilityScoreOf(id, nowMs)
    if (score === 0) return 1
    if (score > 0) {
      const cap = Math.min(UTILITY_MAX_SCORE, score)
      return computeBayesianReliabilityMultiplier({ helpful: cap * 2, noise: 0, corrections: 0 })
    }
    if (score > -1.5) return computeBayesianReliabilityMultiplier({ helpful: 0, noise: Math.abs(score) * 2, corrections: 0 })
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
    const next = updateBeliefState(prev, outcome, pickDefined({
      weight: options.weight, condition: options.condition, nowIso: options.nowIso,
    }))
    this.beliefOverlayCache.set(id, next)
    this.dirtyBeliefIds.add(id)
    this.usageOverlayRev += 1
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
    if (stat === undefined) return computeEbbinghausScore(record, pinned, nowMs)
    const effectiveCount = Math.max(record.useCount, stat.count)
    const effectiveLastUsedAt = newerIsoTimestamp(record.lastUsedAt, stat.lastRetrievedAt)
    if (effectiveCount === record.useCount && effectiveLastUsedAt === record.lastUsedAt) {
      return computeEbbinghausScore(record, pinned, nowMs)
    }
    return computeEbbinghausScore({ ...record, useCount: effectiveCount, lastUsedAt: effectiveLastUsedAt }, pinned, nowMs)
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
   * without acquiring the `memories.json` write lock (never mutates non-active historical records).
   * @param runtimeDb - Derived SQLite runtime database.
   * @param matched - Matched records whose active usage counters should increment.
   * @param nowIso - ISO timestamp of the retrieval event.
   * @returns Cloned records with updated usage counters for active rows and untouched clones for historical rows.
   */
  recordDerivedUsage(
    runtimeDb: MemoryRuntimeDb,
    matched: readonly MemoryRecord[],
    nowIso: string,
  ): MemoryRecord[] {
    if (matched.length === 0) return []
    const activeMatched = matched.filter(row => row.status === 'active')
    const updatedStats: ReturnType<MemoryRuntimeDb['recordRetrievalStats']> = activeMatched.length > 0
      ? runtimeDb.recordRetrievalStats(
        activeMatched.map(row => ({ id: row.id, baseUseCount: this.effectiveUseCountOf(row) })),
        nowIso,
      )
      : new Map<MemoryId, { readonly count: number; readonly lastRetrievedAt: string }>()
    const out: MemoryRecord[] = []
    for (const row of matched) {
      const cloned = structuredClone(row)
      if (row.status !== 'active') {
        out.push(cloned)
        continue
      }
      const persisted = updatedStats.get(row.id)
      const nextCount = persisted !== undefined ? Math.max(row.useCount, persisted.count) : this.effectiveUseCountOf(row) + 1
      const nextLastUsedAt = persisted !== undefined
        ? newerIsoTimestamp(row.lastUsedAt, persisted.lastRetrievedAt)
        : newerIsoTimestamp(this.effectiveLastUsedAtOf(row), nowIso)
      this.mergeStatCache(row.id, nextCount, nextLastUsedAt)
      this.dirtyUsageIds.add(row.id)
      cloned.useCount = nextCount
      cloned.lastUsedAt = nextLastUsedAt
      out.push(cloned)
    }
    return out
  }

  /** Reconcile cached stats and clear flushed dirty IDs after a locked `mutate()` document write. */
  syncAfterDocumentWrite(
    runtimeDb: MemoryRuntimeDb, records: readonly MemoryRecord[], flushedSnapshots: ReadonlyMap<MemoryId, FlushedUsageSnapshot>,
  ): void {
    for (const row of records) {
      const cachedStat = this.retrievalStatsCache.get(row.id)
      if (cachedStat !== undefined && row.useCount > cachedStat.count) {
        this.mergeStatCache(row.id, row.useCount, row.lastUsedAt, cachedStat.utilityScore)
        runtimeDb.recordRetrievalStats([{ id: row.id, baseUseCount: Math.max(0, row.useCount - 1) }], row.lastUsedAt)
      }
    }
    this.clearFlushedDirtyIds(flushedSnapshots)
  }

  /** Sync SQLite and in-memory stats after a locked format-1/expiry matched-usage write. */
  syncAfterMatchedUsageWrite(runtimeDb: MemoryRuntimeDb, matched: readonly MemoryRecord[], explicitNowIso?: string): void {
    const activeMatched = matched.filter(r => r.status === 'active')
    if (activeMatched.length === 0) return
    const stats = runtimeDb.recordRetrievalStats(
      activeMatched.map(r => ({ id: r.id, baseUseCount: Math.max(0, r.useCount - 1) })),
      explicitNowIso ?? activeMatched[0]?.lastUsedAt,
    )
    for (const row of activeMatched) {
      const persisted = stats.get(row.id)
      this.mergeStatCache(row.id, Math.max(row.useCount, persisted?.count ?? row.useCount), persisted?.lastRetrievedAt ?? row.lastUsedAt)
      this.dirtyUsageIds.delete(row.id)
    }
  }

  /** Merge fresh SQLite stats onto `document` and compute which records need writing during flush. */
  prepareDirtyUsageFlush(
    document: MemoryDocument, runtimeDb: MemoryRuntimeDb, options?: { readonly deferInMemoryCommit?: boolean },
  ): DirtyUsageFlushPlan {
    const defer = options?.deferInMemoryCommit === true
    const postCommit: (() => void)[] = []
    const commit = (fn: () => void): void => { if (defer) postCommit.push(fn); else fn() }
    if (this.dirtyMemoHarnessState && runtimeDb.setMetaValue('memo_harness_state', JSON.stringify(this.memoHarnessState))) {
      commit(() => { this.dirtyMemoHarnessState = false })
    }
    const clearedUtilityIds = new Set<MemoryId>()
    for (const [id, pending] of [...this.dirtyUtilityDeltas.entries()]) {
      if (runtimeDb.updateRetrievalUtility([id], pending.delta, pending.floor) === 'ok') {
        clearedUtilityIds.add(id)
        commit(() => { this.dirtyUtilityDeltas.delete(id) })
      }
    }
    if (this.dirtyBeliefIds.size > 0) {
      const beliefEntries: { readonly cardId: MemoryId; readonly belief: MemoryBeliefState }[] = []
      const missingIds: MemoryId[] = []
      for (const id of this.dirtyBeliefIds) {
        const belief = this.beliefOverlayCache.get(id)
        if (belief !== undefined) beliefEntries.push({ cardId: id, belief })
        else missingIds.push(id)
      }
      if (missingIds.length > 0) commit(() => { for (const id of missingIds) this.dirtyBeliefIds.delete(id) })
      if (beliefEntries.length > 0 && runtimeDb.upsertBeliefStatesBatch(beliefEntries)) {
        commit(() => { for (const entry of beliefEntries) this.dirtyBeliefIds.delete(entry.cardId) })
      }
    }
    const pendingIds = [...this.dirtyUsageIds]
    const diskStats = new Map<MemoryId, RetrievalStatSnapshot>()
    for (const [id, stat] of runtimeDb.loadRetrievalStats(pendingIds).entries()) {
      const score = clearedUtilityIds.has(id)
        ? (Number.isFinite(stat.utilityScore) ? stat.utilityScore : 0)
        : this.effectiveDiskUtilityScore(id, stat.utilityScore)
      diskStats.set(id, { count: stat.count, lastRetrievedAt: stat.lastRetrievedAt, utilityScore: score })
      commit(() => { this.mergeStatCache(id, stat.count, stat.lastRetrievedAt, score) })
    }
    const flushedSnapshots = new Map<MemoryId, FlushedUsageSnapshot>(), presentIds = new Set<MemoryId>()
    let flushed = 0
    for (const row of document.records) {
      presentIds.add(row.id)
      const cached = this.retrievalStatsCache.get(row.id), disk = diskStats.get(row.id)
      if (cached === undefined && disk === undefined) continue
      const statCount = Math.max(cached?.count ?? 0, disk?.count ?? 0)
      const statUsedAt = cached === undefined ? (disk?.lastRetrievedAt ?? '')
        : disk === undefined ? cached.lastRetrievedAt : newerIsoTimestamp(cached.lastRetrievedAt, disk.lastRetrievedAt)
      const nextCount = Math.max(row.useCount, statCount), nextUsedAt = newerIsoTimestamp(row.lastUsedAt, statUsedAt)
      if (nextCount !== row.useCount || nextUsedAt !== row.lastUsedAt) {
        row.useCount = nextCount; row.lastUsedAt = nextUsedAt; flushed += 1
      }
      flushedSnapshots.set(row.id, { count: row.useCount, lastUsedAt: row.lastUsedAt })
    }
    return {
      flushed, flushedSnapshots, pendingIds, presentIds,
      ...(defer ? { applyPostCommit: () => { for (const fn of postCommit) fn() } } : {}),
    }
  }

  /**
   * Finalize dirty ID cleanup after a flush plan completes.
   * @param plan - Flush plan returned by {@link prepareDirtyUsageFlush}.
   */
  finishDirtyUsageFlush(plan: DirtyUsageFlushPlan): void {
    plan.applyPostCommit?.()
    // Only clear dirty flags whose latest derived count/timestamp did not advance concurrently during lock/write.
    this.clearFlushedDirtyIds(plan.flushedSnapshots)
    for (const id of plan.pendingIds) {
      if (!plan.presentIds.has(id)) this.dirtyUsageIds.delete(id)
    }
  }

  /** Apply one MemoHarness online feedback signal and update bounded utility/belief state. */
  recordRetrievalFeedback(
    runtimeDb: MemoryRuntimeDb,
    event: RetrievalFeedbackEvent,
    options?: {
      readonly readOnly?: boolean
      readonly recordLookup?: (id: MemoryId) => {
        readonly pinned: boolean
        readonly isOwnerUi: boolean
        readonly exemptFromUnadoptedDecay?: boolean
        readonly beliefState?: MemoryBeliefState
      } | undefined
    },
  ): MemoHarnessState {
    if (options?.readOnly === true) return structuredClone(this.memoHarnessState)
    const isUnadopted = event.kind === 'hit_unadopted'
    const allUnadoptedExempt = isUnadopted && (event.recordIds?.length ?? 0) > 0
      && (event.recordIds ?? []).every(id => options?.recordLookup?.(id)?.exemptFromUnadoptedDecay === true)
    if (!allUnadoptedExempt) this.memoHarnessState = applyRetrievalFeedback(this.memoHarnessState, event)
    this.dirtyMemoHarnessState = !runtimeDb.setMetaValue('memo_harness_state', JSON.stringify(this.memoHarnessState))
    const baseDelta = feedbackUtilityDelta(event.kind)
    const adoptedSet = event.adoptedRecordIds !== undefined ? new Set(event.adoptedRecordIds) : undefined
    const skipNonSubstantiveHelpfulUtility = event.kind === 'hit_helpful' && adoptedSet !== undefined && adoptedSet.size === 0
    if (event.recordIds !== undefined && event.recordIds.length > 0 && baseDelta !== 0 && !skipNonSubstantiveHelpfulUtility) {
      const updates: { readonly id: MemoryId; readonly delta: number; readonly floor: number; readonly weight: number }[] = []
      for (const id of new Set(event.recordIds)) {
        const meta = options?.recordLookup?.(id)
        if (event.kind === 'causal_regression' && (meta?.pinned === true || meta?.isOwnerUi === true)) continue
        let floor = UTILITY_MIN_SCORE
        if (isUnadopted) floor = meta?.exemptFromUnadoptedDecay === true ? SILENT_COMPLIANCE_SOFT_FLOOR : UNADOPTED_UTILITY_FLOOR
        if (isUnadopted && this.utilityScoreOf(id) <= floor) continue
        let weight = 1
        const explicitWeight = event.recordWeights?.[id]
        if (explicitWeight !== undefined && Number.isFinite(explicitWeight)) {
          weight = Math.max(0, Math.min(1, explicitWeight))
        } else if (event.kind === 'causal_regression' && adoptedSet !== undefined) {
          weight = adoptedSet.has(id) ? BLAME_WEIGHT_ADOPTED : BLAME_WEIGHT_INJECTED
        }
        const delta = Math.round(baseDelta * weight * 10_000) / 10_000
        if (delta !== 0) updates.push({ id, delta, floor, weight })
      }
      if (updates.length > 0) {
        const grouped = new Map<string, { readonly delta: number; readonly floor: number; readonly ids: MemoryId[] }>()
        for (const item of updates) {
          const gKey = `${item.delta}:${item.floor}`
          let group = grouped.get(gKey)
          if (group === undefined) { group = { delta: item.delta, floor: item.floor, ids: [] }; grouped.set(gKey, group) }
          group.ids.push(item.id)
        }
        const persistedGroups = new Set<string>()
        for (const [gKey, group] of grouped.entries()) {
          if (runtimeDb.updateRetrievalUtility(group.ids, group.delta, group.floor) === 'ok') persistedGroups.add(gKey)
        }
        const updatedBeliefEntries: { readonly cardId: MemoryId; readonly belief: MemoryBeliefState }[] = []
        let beliefDirection: 'support' | 'refute' | undefined
        if (event.kind === 'causal_verified_pass') beliefDirection = 'support'
        else if (event.kind === 'causal_regression') beliefDirection = 'refute'
        const updateTs = event.at ?? new Date().toISOString()
        for (const item of updates) {
          const prev = this.retrievalStatsCache.get(item.id)
          const prevScore = prev !== undefined && Number.isFinite(prev.utilityScore) ? prev.utilityScore : 0
          const nextScore = item.delta < 0 && prevScore <= item.floor
            ? prevScore
            : Math.max(item.floor, Math.min(UTILITY_MAX_SCORE, Math.round((prevScore + item.delta) * 10_000) / 10_000))
          if (prev !== undefined) { prev.utilityScore = nextScore; prev.lastUtilityUpdateAt = updateTs }
          else this.retrievalStatsCache.set(item.id, { count: 0, lastRetrievedAt: '', utilityScore: nextScore, lastUtilityUpdateAt: updateTs })
          this.usageOverlayRev += 1
          if (!persistedGroups.has(`${item.delta}:${item.floor}`)) {
            const prevPending = this.dirtyUtilityDeltas.get(item.id)
            this.dirtyUtilityDeltas.set(item.id, {
              delta: Math.round(((prevPending?.delta ?? 0) + item.delta) * 10_000) / 10_000,
              floor: prevPending === undefined ? item.floor : Math.min(prevPending.floor, item.floor),
            })
          }
          if (beliefDirection !== undefined) {
            const meta = options?.recordLookup?.(item.id)
            const nextBelief = this.recordBeliefUpdate(item.id, beliefDirection, {
              weight: Math.round(1.5 * item.weight * 10_000) / 10_000, ...pickDefined({ baseBelief: meta?.beliefState }),
            })
            updatedBeliefEntries.push({ cardId: item.id, belief: nextBelief })
          }
        }
        if (updatedBeliefEntries.length > 0 && runtimeDb.upsertBeliefStatesBatch(updatedBeliefEntries)) {
          for (const entry of updatedBeliefEntries) this.dirtyBeliefIds.delete(entry.cardId)
        }
      }
    }
    return structuredClone(this.memoHarnessState)
  }

  /** Return a cloned snapshot of the current MemoHarness calibration state. */
  getRetrievalHarnessState(): MemoHarnessState { return structuredClone(this.memoHarnessState) }
  /** Read the current MemoHarness recall threshold knobs (per-domain when calibrated, else global). */
  getHarnessKnobs(domain?: MemoryDomain): MemoHarnessKnobs { return resolveHarnessKnobsForDomain(this.memoHarnessState, domain) }

  /** List active procedural/pitfall/experience memories whose cumulative utility dropped below `threshold`. */
  listLowReliabilityProceduralItems(records: readonly MemoryRecord[], threshold = -1.5): MemoryFlakyProcedureItem[] {
    const PROCEDURAL_KINDS = new Set(['experience', 'pitfall', 'template', 'convention', 'feedback'])
    const flaky: MemoryFlakyProcedureItem[] = []
    for (const row of records) {
      if (row.status !== 'active') continue
      if (row.category !== 'shared_experience' && (row.kind === undefined || !PROCEDURAL_KINDS.has(row.kind))) continue
      const score = this.retrievalStatsCache.get(row.id)?.utilityScore ?? 0
      if (score <= threshold) {
        const cleanText = row.text.trim().replace(/\s+/gu, ' ')
        flaky.push({
          id: row.id,
          text: cleanText.length > 140 ? `${cleanText.slice(0, 139)}…` : cleanText,
          domain: row.domain ?? (row.category === 'shared_experience' ? 'project' : 'daily'),
          utilityScore: Math.round(score * 100) / 100,
        })
      }
    }
    flaky.sort((a, b) => a.utilityScore - b.utilityScore || a.id.localeCompare(b.id))
    return flaky.slice(0, 12)
  }

  /** List low-reliability procedural record IDs for Auto-Dream audit. */
  listLowReliabilityProceduralIds(records: readonly MemoryRecord[], threshold = -1.5): MemoryId[] {
    return this.listLowReliabilityProceduralItems(records, threshold).map(item => item.id)
  }

  private effectiveDiskUtilityScore(id: MemoryId, diskScore: number): number {
    const base = Number.isFinite(diskScore) ? diskScore : 0
    const pending = this.dirtyUtilityDeltas.get(id)
    if (pending === undefined) return base
    if (pending.delta < 0 && base <= pending.floor) return base
    return Math.max(pending.floor, Math.min(UTILITY_MAX_SCORE, Math.round((base + pending.delta) * 10_000) / 10_000))
  }

  /** Reconcile cached stats and MemoHarness state after syncing newer disk commits. */
  reconcileFromDisk(runtimeDb: MemoryRuntimeDb, memories: MemoryDocument): void {
    const freshStats = runtimeDb.loadRetrievalStats(), freshBeliefs = runtimeDb.loadBeliefStates()
    const activeAfterSync = memoryValidity(memories)
    const activeFreshIds = new Set(memories.records.filter(r => activeAfterSync(r.id)).map(r => r.id))
    for (const id of [...this.retrievalStatsCache.keys()]) {
      if (activeFreshIds.has(id)) continue
      this.retrievalStatsCache.delete(id); this.dirtyUsageIds.delete(id); this.dirtyUtilityDeltas.delete(id)
      this.usageOverlayRev += 1
    }
    for (const id of [...this.beliefOverlayCache.keys(), ...this.dirtyBeliefIds]) {
      if (activeFreshIds.has(id)) continue
      if (this.beliefOverlayCache.delete(id)) this.usageOverlayRev += 1
      this.dirtyBeliefIds.delete(id)
    }
    for (const [cardId, stat] of freshStats.entries()) {
      if (activeFreshIds.has(cardId)) {
        this.mergeStatCache(cardId, stat.count, stat.lastRetrievedAt, this.effectiveDiskUtilityScore(cardId, stat.utilityScore))
      }
    }
    for (const [cardId, belief] of freshBeliefs.entries()) {
      if (activeFreshIds.has(cardId) && !this.dirtyBeliefIds.has(cardId)) {
        this.beliefOverlayCache.set(cardId, belief)
        this.usageOverlayRev += 1
      }
    }
    if (!this.dirtyMemoHarnessState) this.memoHarnessState = parseMemoHarnessState(runtimeDb.getMetaValue('memo_harness_state'))
  }

  /** Remove purged card IDs from in-memory usage, belief overlay, and dirty tracking caches. */
  purgeIds(ids: readonly MemoryId[]): void {
    for (const id of ids) {
      const removedStat = this.retrievalStatsCache.delete(id)
      const removedBelief = this.beliefOverlayCache.delete(id)
      this.dirtyUsageIds.delete(id); this.dirtyBeliefIds.delete(id); this.dirtyUtilityDeltas.delete(id)
      if (removedStat || removedBelief) this.usageOverlayRev += 1
    }
  }

  /** Clear all in-memory usage tracking, belief overlay, and dirty retry caches on store close. */
  clear(): void {
    const hadEntries = this.retrievalStatsCache.size > 0 || this.beliefOverlayCache.size > 0
    this.retrievalStatsCache.clear(); this.dirtyUsageIds.clear()
    this.beliefOverlayCache.clear(); this.dirtyBeliefIds.clear(); this.dirtyUtilityDeltas.clear()
    this.dirtyMemoHarnessState = false
    if (hadEntries) this.usageOverlayRev += 1
  }
}

function feedbackUtilityDelta(kind: RetrievalFeedbackKind): number {
  switch (kind) {
    case 'hit_helpful': return 0.5
    case 'causal_verified_pass': return CAUSAL_VERIFIED_PASS_DELTA
    case 'causal_generic_pass': return CAUSAL_GENERIC_PASS_DELTA
    case 'noise_dismissed': return -0.5
    case 'correction_after_recall': return -0.3
    case 'hit_unadopted': return -0.1
    case 'causal_regression': return CAUSAL_REGRESSION_DELTA
    case 'miss_followup_search': return 0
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

/** 穷举覆盖 `MemoryRecord` 除用量字段外的所有内容键；新增字段若漏配将直接编译报错。 */
const CONTENT_KEY_MODES = {
  id: 'scalar', factId: 'scalar', text: 'scalar', status: 'scalar', category: 'scalar', domain: 'scalar', kind: 'scalar', topic: 'scalar', mastery: 'scalar', createdAt: 'scalar', approvedBy: 'scalar', replaces: 'scalar', supersededBy: 'scalar', invalidatedBy: 'scalar', expiresAt: 'scalar', validFrom: 'scalar', validTo: 'scalar', serialNo: 'scalar', txId: 'scalar', bodyRef: 'scalar', bodySha256: 'scalar', contextCondition: 'scalar', trustTier: 'scalar', tier: 'scalar', transferability: 'scalar', artifactRef: 'scalar', slotKey: 'scalar', scene: 'scalar', occurredFrom: 'scalar', occurredTo: 'scalar', reusableKind: 'scalar', reuseCount: 'scalar', valueScore: 'scalar', conflictGroupId: 'scalar', evolutionIntent: 'scalar', draftReason: 'scalar', effectClosureHash: 'scalar', supersededAt: 'scalar',
  scope: 'deep', source: 'deep', sourceIds: 'deep', tags: 'deep', globs: 'deep', facets: 'deep', anchoredPaths: 'deep', derivedFrom: 'deep', historyFrom: 'deep', merge: 'deep', conflictPeerIds: 'deep', fsrs: 'deep', proceduralSkill: 'deep', beliefState: 'deep',
} as const satisfies Record<Exclude<keyof MemoryRecord, 'useCount' | 'lastUsedAt'>, 'scalar' | 'deep'>
const CONTENT_SCALAR_KEYS = (Object.keys(CONTENT_KEY_MODES) as (keyof typeof CONTENT_KEY_MODES)[]).filter(k => CONTENT_KEY_MODES[k] === 'scalar')
const CONTENT_DEEP_KEYS = (Object.keys(CONTENT_KEY_MODES) as (keyof typeof CONTENT_KEY_MODES)[]).filter(k => CONTENT_KEY_MODES[k] === 'deep')

function sameContentRevision(prev: MemoryRecord, next: MemoryRecord): boolean {
  if (prev === next) return true
  for (const k of CONTENT_SCALAR_KEYS) if (prev[k] !== next[k]) return false
  for (const k of CONTENT_DEEP_KEYS) if (prev[k] !== next[k] && !isDeepStrictEqual(prev[k], next[k])) return false
  return true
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
    prev.format !== next.format || prev.cautious !== next.cautious || prev.records.length !== next.records.length
    || !sameJsonItemArray(prev.drafts, next.drafts) || !sameJsonItemArray(prev.approvals, next.approvals)
    || !sameJsonItemArray(prev.evolutions, next.evolutions)
  ) return true
  for (let i = 0; i < prev.records.length; i += 1) {
    const prevRow = prev.records[i]
    const nextRow = next.records[i]
    if (prevRow === undefined || nextRow === undefined || !sameContentRevision(prevRow, nextRow)) return true
  }
  return false
}

/** Compute non-usage commit deltas (`serialNo`, `txId`, `validFrom`, `bodyRef`, `stale_suspect`) before atomic commit. */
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
  const beforeById = new Map<MemoryId, MemoryRecord>(before.records.map(row => [row.id, row]))
  const changedRecords: MemoryRecord[] = []
  const changedIdSet = new Set<MemoryId>()
  const markChanged = (row: MemoryRecord): void => {
    if (!changedIdSet.has(row.id)) { changedIdSet.add(row.id); changedRecords.push(row) }
  }
  const newActiveRecords: MemoryRecord[] = []
  const replacedOldIds: MemoryId[] = []
  const derivedIds: MemoryId[] = []
  const nextCommitSeq = computeNextCommitSeq(currentCommitSeq, next, diskHead)
  const txId = `tx_${randomUUID().slice(0, 12)}`
  let activeCount = 0
  for (const r of next.records) if (r.status === 'active') activeCount += 1
  const useTwoLevelBucket = activeCount > 500
  for (const row of next.records) {
    const prev = beforeById.get(row.id)
    if (prev !== undefined && sameContentRevision(prev, row)) continue
    if (prev === undefined) {
      row.serialNo = nextCommitSeq; row.txId = txId
      if (row.status === 'active') {
        if (row.validFrom === undefined) row.validFrom = row.createdAt
        const anchorLabel = anchorLabelForScope(row.scope)
        if (anchorLabel !== undefined || useTwoLevelBucket) {
          row.bodyRef = computeCardRelativePath(row, { ...pickDefined({ workspaceAnchorLabel: anchorLabel }), useTwoLevelBucket })
        }
      }
      newActiveRecords.push(row)
      if (row.replaces !== undefined) replacedOldIds.push(row.replaces)
      else if (row.historyFrom !== undefined && row.historyFrom.length > 0) replacedOldIds.push(...row.historyFrom)
      for (const dep of row.derivedFrom ?? []) derivedIds.push(dep)
    }
    markChanged(row)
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
  return { beforeById, changedRecords, newActiveRecords, replacedOldIds, derivedIds, nextCommitSeq, txId, flushedSnapshots }
}

/**
 * Export read-only materialized markdown cards after a committed SQLite transaction.
 * Failure never affects the authoritative `avenlo-core.sqlite` commit.
 */
export async function exportMaterializedCardsBestEffort(params: {
  readonly exportDir: string
  readonly records: readonly MemoryRecord[]
  readonly changedCardIds: ReadonlySet<MemoryId>
  readonly workspaceAnchors: ReadonlyMap<string, WorkspaceAnchorIdentity>
}): Promise<void> {
  if (params.changedCardIds.size === 0) return
  await syncMaterializedCards(params.exportDir, params.records, params.changedCardIds, params.workspaceAnchors).catch((error: unknown) => {
    reportMemoryUnexpectedFallback('exportMaterializedCardsBestEffort fallback', error, 'fs')
  })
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
  } catch (error) {
    // 权威主档已落盘，后置线索清理失败不得掩盖已完成提交。
    reportMemoryUnexpectedFallback('purgeMatchingCuesForRecords post-commit cleanup', error, 'fs')
  }
}

/** Result returned by {@link loadStaleDiskSyncSnapshot} when external SQLite commits advanced. */
export interface DiskSyncOutcome {
  readonly synced: boolean
  readonly modelIndexChanged: boolean
  readonly memories?: MemoryDocument
  readonly preferences?: MemoryPreferencesDocument
  readonly recent?: RecentDocument
  readonly commitSeq: number
  readonly docRev: number
  readonly tombstonesRev: number
  readonly prospectiveRev: number
  readonly sqliteDataVersion: number
  readonly localWriteSeq: number
  readonly lastMetaCommitSeq: number
  readonly lastModelIndexRevision: string
}

/** Reload `avenlo-core.sqlite` memory tables only on Memory watermark advance; skip unrelated `data_version` bumps. */
export function loadStaleDiskSyncSnapshot(params: {
  readonly coreDb: AvenloCoreDbService
  readonly readOnly: boolean
  readonly currentMemories: MemoryDocument
  readonly commitSeq: number
  readonly docRev: number
  readonly tombstonesRev?: number
  readonly prospectiveRev?: number
  readonly sqliteDataVersion: number
  readonly localWriteSeq?: number
  readonly lastMetaCommitSeq: number
  readonly lastModelIndexRevision: string
  readonly runtimeDb: MemoryRuntimeDb
  readonly semanticIndex: SemanticIndex
  readonly usageTracker: MemoryUsageTracker
  readonly reloadModelIndex: (allowCreate: boolean) => boolean
}): DiskSyncOutcome {
  const { coreDb, readOnly, currentMemories, runtimeDb, semanticIndex, usageTracker, reloadModelIndex } = params
  let { commitSeq, docRev, sqliteDataVersion, lastMetaCommitSeq, lastModelIndexRevision } = params
  let tombstonesRev = params.tombstonesRev ?? 0
  let prospectiveRev = params.prospectiveRev ?? 0
  let localWriteSeq = params.localWriteSeq ?? 0
  const known = params.localWriteSeq !== undefined && params.tombstonesRev !== undefined && params.prospectiveRev !== undefined
    ? { commitSeq, docRev, tombstonesRev, prospectiveRev, sqliteDataVersion, localWriteSeq } : undefined
  const noopOutcome = (): DiskSyncOutcome => ({
    synced: false, modelIndexChanged: false, commitSeq, docRev, tombstonesRev, prospectiveRev,
    sqliteDataVersion, localWriteSeq, lastMetaCommitSeq, lastModelIndexRevision,
  })
  const wm = readCoreMemoryWatermarks(coreDb, known)
  if (wm.fastSkipped === true) return noopOutcome()
  sqliteDataVersion = wm.sqliteDataVersion; localWriteSeq = wm.localWriteSeq
  tombstonesRev = wm.tombstonesRev; prospectiveRev = wm.prospectiveRev
  const dbCommitSeq = runtimeDb.tryGetMetaCommitSeq(!readOnly)
  const modelIndexRev = runtimeDb.tryGetModelIndexRevision(!readOnly)
  const headAdvanced = wm.commitSeq > commitSeq
  const docRevAdvanced = wm.docRev !== docRev
  const dbAdvanced = dbCommitSeq !== undefined && dbCommitSeq > lastMetaCommitSeq
  const modelIndexChanged = modelIndexRev !== undefined && modelIndexRev !== lastModelIndexRevision
  if (!headAdvanced && !docRevAdvanced && !dbAdvanced && !modelIndexChanged) return noopOutcome()

  let nextMemories = currentMemories
  let nextPreferences: MemoryPreferencesDocument | undefined
  let nextRecent: RecentDocument | undefined
  if (headAdvanced || docRevAdvanced || dbAdvanced) {
    const loaded = loadCoreMemoryState(coreDb, { allowRecovery: !readOnly })
    const diskSeq = Math.max(loaded.commitSeq, wm.commitSeq, dbCommitSeq ?? 0)
    const prevById = new Map(currentMemories.records.map(r => [r.id, contentRevision(r)]))
    nextMemories = loaded.memories
    nextPreferences = loaded.preferences
    nextRecent = loaded.recent
    commitSeq = Math.max(commitSeq, diskSeq)
    docRev = loaded.docRev
    const freshIds = new Set<string>(loaded.memories.records.map(r => r.id))
    for (const row of loaded.memories.records) {
      const prev = prevById.get(row.id)
      if (prev === undefined || !isDeepStrictEqual(prev, contentRevision(row))) semanticIndex.invalidate(row.id, { memoryOnly: readOnly })
    }
    for (const prevId of prevById.keys()) { if (!freshIds.has(prevId)) semanticIndex.invalidate(prevId, { memoryOnly: readOnly }) }
    if (dbCommitSeq !== undefined) lastMetaCommitSeq = Math.max(lastMetaCommitSeq, dbCommitSeq)
  }

  if (reloadModelIndex(!readOnly) && modelIndexRev !== undefined) lastModelIndexRevision = modelIndexRev
  usageTracker.reconcileFromDisk(runtimeDb, nextMemories)
  runtimeDb.invalidateGraphCache()
  const changedMem = nextMemories === currentMemories ? undefined : nextMemories
  return {
    synced: true, modelIndexChanged,
    ...pickDefined({ memories: changedMem, preferences: nextPreferences, recent: nextRecent }),
    commitSeq, docRev, tombstonesRev, prospectiveRev, sqliteDataVersion, localWriteSeq, lastMetaCommitSeq, lastModelIndexRevision,
  }
}
