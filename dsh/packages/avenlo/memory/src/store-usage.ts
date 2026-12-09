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
import { parseMemories, parseRecent, readDocument, type MemoryDocument, type RecentDocument } from './durable.ts'
import { contentRevision } from './evolution.ts'
import { computeCardRelativePath, syncMaterializedCards, type WorkspaceAnchorIdentity } from './memory-cards.ts'
import { appendMemoryOpAndHead, readCommitHead, scopeKeyOf, type MemoryCommitHead, type MemoryOpEntry } from './ops-log.ts'
import { emptyPreferences, parsePreferences, type MemoryPreferencesDocument } from './preferences.ts'
import {
  applyRetrievalFeedback,
  computeBayesianReliabilityMultiplier,
  defaultMemoHarnessState,
  parseMemoHarnessState,
  resolveHarnessKnobsForDomain,
  type MemoHarnessKnobs,
  type MemoHarnessState,
  type RetrievalFeedbackEvent,
} from './retrieval-harness.ts'
import type { MemoryRuntimeDb } from './runtime-db.ts'
import type { SemanticIndex } from './semantic.ts'
import { copies } from './store-context.ts'
import { computeEbbinghausScore, isSessionSource } from './store-evolution.ts'
import { newerIsoTimestamp } from './store-lifecycle.ts'
import type { MemoryDomain, MemoryFlakyProcedureItem, MemoryId, MemoryRecord, MemoryScope, RecentNote } from './types.ts'
import { memoryValidity } from './validity.ts'

/** In-memory derived retrieval usage & feedback utility snapshot for one memory record. */
export interface RetrievalStatSnapshot {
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
  private readonly dirtyUsageIds = new Set<MemoryId>()
  private memoHarnessState: MemoHarnessState = defaultMemoHarnessState()

  /** Hydrate retrieval stats and MemoHarness state from the SQLite runtime database on store open. */
  hydrateFromRuntimeDb(runtimeDb: MemoryRuntimeDb): void {
    const hydratedStats = runtimeDb.loadRetrievalStats()
    for (const [cardId, stat] of hydratedStats.entries()) {
      this.retrievalStatsCache.set(cardId, { ...stat })
    }
    this.memoHarnessState = parseMemoHarnessState(runtimeDb.getMetaValue('memo_harness_state'))
  }

  /** Whether any derived retrieval usage counters are pending flush to `memories.json`. */
  hasDirtyUsage(): boolean {
    return this.dirtyUsageIds.size > 0
  }

  /** Return a cloned record overlaid with the newest derived retrieval count and timestamp. */
  overlayUsage(record: MemoryRecord): MemoryRecord {
    const cloned = structuredClone(record)
    const stat = this.retrievalStatsCache.get(record.id)
    if (stat !== undefined) {
      cloned.useCount = Math.max(cloned.useCount, stat.count)
      cloned.lastUsedAt = newerIsoTimestamp(cloned.lastUsedAt, stat.lastRetrievedAt)
    }
    return cloned
  }

  /** Compute the effective monotonic usage count combining durable record and derived SQLite cache. */
  effectiveUseCountOf(record: MemoryRecord): number {
    const stat = this.retrievalStatsCache.get(record.id)
    return stat === undefined ? record.useCount : Math.max(record.useCount, stat.count)
  }

  /** Compute the effective monotonic `lastUsedAt` ISO timestamp for `record`. */
  effectiveLastUsedAtOf(record: MemoryRecord): string {
    const stat = this.retrievalStatsCache.get(record.id)
    return stat === undefined ? record.lastUsedAt : newerIsoTimestamp(record.lastUsedAt, stat.lastRetrievedAt)
  }

  /** Compute the Laplace-smoothed Bayesian reliability multiplier (`[0.72, 1.38]`, neutral `1.0`) for one memory record. */
  utilityMultiplierOf(id: MemoryId): number {
    const score = this.retrievalStatsCache.get(id)?.utilityScore ?? 0
    if (score === 0 || !Number.isFinite(score)) return 1
    const clamped = Math.max(-5, Math.min(10, score))
    return clamped > 0
      ? computeBayesianReliabilityMultiplier({ helpful: clamped * 2, noise: 0, corrections: 0 })
      : computeBayesianReliabilityMultiplier({ helpful: 0, noise: Math.abs(clamped) * 2, corrections: 0 })
  }

  /** Compute the effective Ebbinghaus retention score overlaying cached retrieval stats. */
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

  /** Clear dirty usage flags whose latest in-memory stats did not advance past `flushedSnapshots`. */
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

  /** Apply cached derived usage counts and timestamps onto `document.records` in place. */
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

  /** Reconcile cached stats and clear flushed dirty IDs after a locked `mutate()` document write. */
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

  /** Sync SQLite and in-memory stats after a locked format-1/expiry matched-usage write. */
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

  /** Merge fresh SQLite stats onto `document` and compute which records need writing during flush. */
  prepareDirtyUsageFlush(document: MemoryDocument, runtimeDb: MemoryRuntimeDb): DirtyUsageFlushPlan {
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

  /** Finalize dirty ID cleanup after a flush plan completes. */
  finishDirtyUsageFlush(plan: DirtyUsageFlushPlan): void {
    // Only clear dirty flags whose latest derived count/timestamp did not advance concurrently during lock/write.
    this.clearFlushedDirtyIds(plan.flushedSnapshots)
    for (const id of plan.pendingIds) {
      if (!plan.presentIds.has(id)) this.dirtyUsageIds.delete(id)
    }
  }

  /** Apply one MemoHarness online feedback signal and update bounded utility scores in SQLite + cache. */
  recordRetrievalFeedback(
    runtimeDb: MemoryRuntimeDb,
    event: RetrievalFeedbackEvent,
    options?: { readonly readOnly?: boolean },
  ): MemoHarnessState {
    if (options?.readOnly === true) {
      return structuredClone(this.memoHarnessState)
    }
    this.memoHarnessState = applyRetrievalFeedback(this.memoHarnessState, event)
    runtimeDb.setMetaValue('memo_harness_state', JSON.stringify(this.memoHarnessState))
    if (event.recordIds !== undefined && event.recordIds.length > 0) {
      const delta = event.kind === 'hit_helpful'
        ? 0.5
        : event.kind === 'noise_dismissed'
          ? -0.5
          : event.kind === 'correction_after_recall'
            ? -0.3
            : event.kind === 'hit_unadopted'
              ? -0.1
              : 0
      if (delta !== 0) {
        const targetIds = event.kind === 'hit_unadopted'
          ? event.recordIds.filter(id => (this.retrievalStatsCache.get(id)?.utilityScore ?? 0) > 0)
          : event.recordIds
        if (targetIds.length > 0) {
          runtimeDb.updateRetrievalUtility(targetIds, delta)
          for (const id of targetIds) {
            const prev = this.retrievalStatsCache.get(id)
            if (prev !== undefined) {
              prev.utilityScore = Math.max(-5, Math.min(10, prev.utilityScore + delta))
            } else {
              this.retrievalStatsCache.set(id, {
                count: 0,
                lastRetrievedAt: '',
                utilityScore: Math.max(-5, Math.min(10, delta)),
              })
            }
          }
        }
      }
    }
    return structuredClone(this.memoHarnessState)
  }

  /** Return a cloned snapshot of the current MemoHarness calibration state. */
  getRetrievalHarnessState(): MemoHarnessState {
    return structuredClone(this.memoHarnessState)
  }

  /** Read the current MemoHarness recall threshold knobs (per-domain when calibrated, else global). */
  getHarnessKnobs(domain?: MemoryDomain): MemoHarnessKnobs {
    return resolveHarnessKnobsForDomain(this.memoHarnessState, domain)
  }

  /**
   * List active procedural/pitfall/experience memories whose cumulative utility score
   * dropped below `threshold` due to repeated dismissals or corrections (for Auto-Dream & Health audit).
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
   */
  listLowReliabilityProceduralIds(records: readonly MemoryRecord[], threshold = -1.5): MemoryId[] {
    return this.listLowReliabilityProceduralItems(records, threshold).map(item => item.id)
  }

  /** Reconcile cached stats and MemoHarness state after syncing newer disk commits. */
  reconcileFromDisk(runtimeDb: MemoryRuntimeDb, memories: MemoryDocument): void {
    const freshStats = runtimeDb.loadRetrievalStats()
    const activeFreshIds = new Set<MemoryId>()
    const activeAfterSync = memoryValidity(memories)
    for (const row of memories.records) {
      if (activeAfterSync(row.id)) activeFreshIds.add(row.id)
    }
    for (const existingId of [...this.retrievalStatsCache.keys()]) {
      if (!activeFreshIds.has(existingId)) {
        this.retrievalStatsCache.delete(existingId)
        this.dirtyUsageIds.delete(existingId)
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
    this.memoHarnessState = parseMemoHarnessState(runtimeDb.getMetaValue('memo_harness_state'))
  }

  /** Remove purged card IDs from in-memory usage and dirty tracking caches. */
  purgeIds(ids: readonly MemoryId[]): void {
    for (const id of ids) {
      this.retrievalStatsCache.delete(id)
      this.dirtyUsageIds.delete(id)
    }
  }

  /** Clear all in-memory usage tracking caches on store close. */
  clear(): void {
    this.retrievalStatsCache.clear()
    this.dirtyUsageIds.clear()
  }
}

/** Upgrade a legacy format-1 `memories.json` document to format-2 after creating a verified backup. */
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

/** Compute the next monotonic commit sequence number from memory records and disk head. */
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
  readonly beforeById: Map<MemoryId, ReturnType<typeof contentRevision>>
  readonly changedRecords: MemoryRecord[]
  readonly newActiveRecords: MemoryRecord[]
  readonly replacedOldIds: MemoryId[]
  readonly derivedIds: MemoryId[]
  readonly nextCommitSeq: number
  readonly txId: string
  readonly flushedSnapshots: Map<MemoryId, FlushedUsageSnapshot>
}

/**
 * Assign monotonic serial numbers, transaction IDs, card body references, and stale-suspect flags
 * onto `next`, then overlay in-memory derived usage stats prior to atomic commit.
 */
export function prepareMutationCommitDelta(params: {
  readonly before: MemoryDocument
  readonly next: MemoryDocument
  readonly currentCommitSeq: number
  readonly diskHead: MemoryCommitHead | undefined
  readonly runtimeDb: MemoryRuntimeDb
  readonly usageTracker: MemoryUsageTracker
  readonly anchorLabelForScope: (scope: MemoryScope) => string | undefined
}): PreparedMutationCommitDelta {
  const { before, next, currentCommitSeq, diskHead, runtimeDb, usageTracker, anchorLabelForScope } = params
  const beforeById = new Map(before.records.map(row => [row.id, contentRevision(row)]))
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
  const activeCount = next.records.filter(r => r.status === 'active').length
  const useTwoLevelBucket = activeCount > 500

  for (const row of next.records) {
    const prev = beforeById.get(row.id)
    if (prev === undefined || !isDeepStrictEqual(prev, contentRevision(row))) {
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

/** Best-effort purge of matching unconsolidated cues after authoritative forget/revert commit. */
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
