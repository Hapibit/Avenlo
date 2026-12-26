/** 记忆存储的单一核心 SQLite（`avenlo-core.sqlite`）按行增量事务引擎、派生索引同步与跨进程水位线同步。 */

import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { closeStoreBudgetLedger, getOrCreateStoreBudgetLedger } from './budget-ledger.ts'
import type { AvenloCoreDbService } from './core-db.ts'
import {
  cloneWorkingMemoryDocument, cloneWorkingPreferences, cloneWorkingRecent, commitMemoryDocumentDiffInTx,
  commitRecentNotesDiffInTx, loadCoreMemoryStateFromStmt, pruneBoundedAuditTablesInTx, readCoreMemoryWatermarks,
  readMemoryCoreRevsFromStmt, reconcileWorkingRecords, sameMemoryRecordContent, updateMemoryRecordsUsageInTx,
  upsertPreferenceInTx, type LoadedCoreMemoryState,
} from './core-memory-dao.ts'
import type { CueBuffer } from './cues.ts'
import type { MemoryDocument, RecentDocument } from './durable.ts'
import type { ResolvedMemoryEmbedding } from './embedding.ts'
import { defaultScope, visible as inScope } from './evolution.ts'
import { normalizeTopicFilter, pickDefined } from './internal-helpers.ts'
import { computeCardRelativePath } from './memory-cards.ts'
import { appendMemoryOpInTx, readCommitHeadFromStmt, reportMemoryUnexpectedFallback, scopeKeyOf, type MemoryOpEntry } from './ops-log.ts'
import { applySyncedDiskSnapshot, hasStaleDiskWatermarks, type CleanVersionRefreshPayload } from './owner-global-recall.ts'
import type { MemoryPreferencesDocument } from './preferences.ts'
import { closeRuntimeDb, createRuntimeVectorCache, MemoryRuntimeDb } from './runtime-db.ts'
import { SemanticIndex } from './semantic.ts'
import { boundRecentNotes } from './store-context.ts'
import { hasExpiredActiveRecord, isSessionSource } from './store-evolution.ts'
import { applyForgetInDocument, applyRememberInDocument, applyRevertWriteInDocument, filterRecentNotesForForgotten, mergeUsage, settleExpiredRecords } from './store-lifecycle.ts'
import { RECENT_HARD_BYTES, RECENT_HARD_ITEMS, validateProposalWriteInputs, type RememberWriteOptions, type RevisionObserverHub, type WorkspaceLivenessCoordinator } from './store-policy.ts'
import { hasBm25RelevantPreferenceChanges, hasBm25RelevantRecordChanges, MemoryRecallEngine, resolveStoreLimitsAndEmbedding, selectRecallRecordsFromDocument } from './store-recall.ts'
import { computeNextCommitSeq, exportMaterializedCardsBestEffort, hasNonUsageMemoryDocumentChanges, loadStaleDiskSyncSnapshot, MemoryUsageTracker, prepareMutationCommitDelta, purgeMatchingCuesForRecords } from './store-usage.ts'
import { commitMatchedUsageWithPromotion, promoteLegacyMatchedUsageInDocument } from './store-usage-promotion.ts'
import type {
  MemoryCategory, MemoryDomain, MemoryId, MemoryIndexEntry, MemoryLimits, MemoryOwnerPlan, MemoryOwnerResult,
  MemoryPreference, MemoryPreferenceUpdate, MemoryProposal, MemoryRecallOutcome, MemoryRecord,
  MemoryRevertResult, MemoryView, MemoryWriteResult, RecentNote,
} from './types.ts'
import { MemoryV3Companion } from './v3-companion.ts'
import { forgetAffected, memoryValidity } from './validity.ts'
import { checkWriteGateSync, resolveWriteGateFromOptions, type WriteGateSnapshot } from './write-gate.ts'

/** 跨表忘记或撤回事务的准备结果载荷（单事务提交至 `avenlo-core.sqlite`）。 */
export interface DualDocCommitPlan<T> {
  readonly document: MemoryDocument
  readonly recent: RecentDocument
  readonly shouldWriteRecent: boolean
  readonly invalidatedIds: readonly MemoryId[]
  readonly purgeCueRows: readonly MemoryRecord[]
  readonly changedCardIds: ReadonlySet<MemoryId>
  readonly restoredToSync?: readonly MemoryRecord[]
  readonly nextCommitSeq: number
  readonly txId: string
  readonly opEntry: Omit<MemoryOpEntry, 'at'> & { readonly at?: string }
  readonly changeEvent: { readonly kind: 'forget' | 'correct' | 'undo' | 'revert'; readonly affectedIds?: readonly MemoryId[] }
  readonly result: T
  readonly beforeWrite?: () => void
  readonly inTxAfterPrimary?: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => void
  readonly forgottenIdsToTrack?: readonly MemoryId[]
}

const AUDIT_PRUNE_INTERVAL = 256

function sameAuxArray<T>(before: readonly T[], next: readonly T[]): boolean {
  if (before === next) return true
  if (before.length !== next.length) return false
  for (let i = 0; i < before.length; i += 1) {
    if (before[i] !== next[i] && !isDeepStrictEqual(before[i], next[i])) return false
  }
  return true
}

function resolveMutationOp(opOverride: MemoryOpEntry['op'] | undefined, replacedCount: number): MemoryOpEntry['op'] {
  if (opOverride !== undefined) return opOverride
  if (replacedCount > 1) return 'MERGE'
  return replacedCount === 1 ? 'SUPERSEDE' : 'CREATE'
}

/** 管理 `MemoryStore` 的 `avenlo-core.sqlite` 按行增量持久化、派生索引同步及跨进程水位线同步。 */
export class StorePersistenceEngine {
  private pending: Promise<void> = Promise.resolve()
  private usageOverlaySyncedOnce = false
  readonly dbPath: string; readonly cardsExportDir: string; readonly coreDb: AvenloCoreDbService
  readonly maxItems: number; readonly maxBytes: number
  readonly semanticIndex: SemanticIndex; readonly runtimeDb: MemoryRuntimeDb
  readonly usageTracker = new MemoryUsageTracker(); readonly recallEngine = new MemoryRecallEngine()
  readonly instanceId = `inst_${randomUUID().slice(0, 10)}`
  readonly resolveEmbeddingFn: () => ResolvedMemoryEmbedding
  memories: MemoryDocument; recent: RecentDocument; preferences: MemoryPreferencesDocument
  recordById = new Map<MemoryId, MemoryRecord>(); prefByFactId = new Map<string, MemoryPreference>()
  commitSeq = 0; docRev = 0; tombstonesRev = 0; prospectiveRev = 0; sqliteDataVersion = 0; localWriteSeq = 0
  lastMetaCommitSeq = 0; lastModelIndexRevision = ''
  contentGeneration = 0; stableContextGeneration = 0; prefsGeneration = 0
  readonly v3: MemoryV3Companion

  constructor(private readonly deps: {
    readonly dbPath: string
    readonly cardsExportDir: string
    readonly coreDb: AvenloCoreDbService
    readonly memories: MemoryDocument
    readonly recent: RecentDocument
    readonly preferences: MemoryPreferencesDocument
    readonly docRev: number
    readonly commitSeq: number
    readonly limits: MemoryLimits
    readonly resolveEmbedding?: () => ResolvedMemoryEmbedding
    readonly liveness: WorkspaceLivenessCoordinator
    readonly revisionHub: RevisionObserverHub
    readonly cueBuffer?: CueBuffer
    readonly onMemoryChanged?: (detail: {
      readonly kind: 'forget' | 'correct' | 'undo' | 'revert'
      readonly affectedIds?: readonly MemoryId[]
    }) => void
    readonly onMemoryUpdated?: (detail: { readonly kind: 'remember' | 'approve' | 'preference' }) => void
    readonly onCueChanged?: () => void
    readonly getSessionPolicyEpoch?: () => number
  }) {
    this.dbPath = deps.dbPath; this.cardsExportDir = deps.cardsExportDir; this.coreDb = deps.coreDb
    this.memories = deps.memories; this.recent = deps.recent; this.preferences = deps.preferences
    this.docRev = deps.docRev; this.commitSeq = deps.commitSeq
    this.runtimeDb = new MemoryRuntimeDb(deps.dbPath, { coreDb: deps.coreDb })
    this.v3 = new MemoryV3Companion(deps.dbPath, {
      onRevision: () => { this.notifyRevision() }, coreDb: deps.coreDb, runtimeDb: this.runtimeDb, beliefRecorder: this.usageTracker,
    })
    this.semanticIndex = new SemanticIndex(createRuntimeVectorCache(this.runtimeDb))
    for (const row of deps.memories.records) {
      if (row.serialNo !== undefined && row.serialNo > this.commitSeq) this.commitSeq = row.serialNo
    }
    this.setMemories(deps.memories); this.setPreferences(deps.preferences)
    this.recallEngine.hydrateModelIndex(this.runtimeDb); this.usageTracker.hydrateFromRuntimeDb(this.runtimeDb)
    const cfg = resolveStoreLimitsAndEmbedding(deps.limits, RECENT_HARD_ITEMS, RECENT_HARD_BYTES, deps.resolveEmbedding)
    this.maxItems = cfg.maxItems; this.maxBytes = cfg.maxBytes; this.resolveEmbeddingFn = cfg.resolveEmbeddingFn
  }

  /** 从 SQLite 元表初始化启动水位线。 */
  hydrateWatermarks(headCommitSeq?: number): void {
    if (headCommitSeq !== undefined && headCommitSeq > this.commitSeq) this.commitSeq = headCommitSeq
    const wm = readCoreMemoryWatermarks(this.coreDb)
    if (wm.commitSeq > this.commitSeq) this.commitSeq = wm.commitSeq
    this.docRev = Math.max(this.docRev, wm.docRev)
    this.tombstonesRev = wm.tombstonesRev
    this.prospectiveRev = wm.prospectiveRev
    this.sqliteDataVersion = wm.sqliteDataVersion
    this.localWriteSeq = wm.localWriteSeq
    this.lastMetaCommitSeq = this.runtimeDb.getMetaCommitSeq()
    this.lastModelIndexRevision = this.runtimeDb.getModelIndexRevision()
  }
  private refreshDbProbeVersion(): void {
    this.sqliteDataVersion = this.coreDb.getSqliteDataVersion(); this.localWriteSeq = this.coreDb.getLocalWriteSeq()
  }
  readonly onCleanVersionRefresh = (wm: CleanVersionRefreshPayload): void => {
    if (wm.tombstonesRev !== this.tombstonesRev) this.v3.tombstones.invalidateCache()
    this.tombstonesRev = wm.tombstonesRev; this.prospectiveRev = wm.prospectiveRev
    this.sqliteDataVersion = wm.sqliteDataVersion; this.localWriteSeq = wm.localWriteSeq
  }
  /** 启动/重载幂等对账：清理主账本已删除记录在情景库、近期要点与线索缓冲中的孤立残留并补录缺失墓碑（无已删记录时零写盘）。 */
  async reconcileForgottenState(): Promise<void> {
    const forgotten = this.memories.records.filter(r => r.status === 'deleted' || r.status === 'invalidated')
    if (forgotten.length === 0) return
    await this.v3.reconcileForgottenRecords(this.memories.records)
    const affected = new Set<MemoryId>(forgotten.map(r => r.id))
    const bound = (notes: readonly RecentNote[], mem: MemoryDocument) => this.bounded(notes, mem)
    const diskNotes = this.coreDb.withRead((_db, prepare) => loadCoreMemoryStateFromStmt(prepare).recent.notes, this.recent.notes)
    if (!isDeepStrictEqual(diskNotes, filterRecentNotesForForgotten(diskNotes, affected, forgotten, this.memories, bound))) {
      const committed = this.runImmediateTx((_db, prepare) => {
        const fresh = loadCoreMemoryStateFromStmt(prepare)
        const nextNotes = filterRecentNotesForForgotten(fresh.recent.notes, affected, forgotten, fresh.memories, bound)
        if (isDeepStrictEqual(fresh.recent.notes, nextNotes)) return undefined
        const { docRev } = commitRecentNotesDiffInTx(prepare, fresh.recent.notes, nextNotes)
        return { ...fresh, docRev, recent: { format: 1 as const, notes: nextNotes } }
      })
      if (committed !== undefined) {
        const prevMemories = this.memories, prevPreferences = this.preferences
        this.applyCommittedDocs(committed)
        this.syncBm25IfChanged(prevMemories, this.memories, prevPreferences, this.preferences)
      }
    }
    await purgeMatchingCuesForRecords(this.deps.cueBuffer, forgotten)
  }
  /** 替换当前内存记忆真源并重建 ID 索引表。 */
  setMemories(next: MemoryDocument): void {
    this.memories = next
    const nextMap = new Map<MemoryId, MemoryRecord>()
    for (const row of next.records) nextMap.set(row.id, row)
    this.recordById = nextMap
  }
  /** 替换当前内存偏好文档并重建 `factId` 索引表。 */
  setPreferences(next: MemoryPreferencesDocument): void {
    this.preferences = next
    if (next.items.length === 0) {
      if (this.prefByFactId.size > 0) this.prefByFactId.clear()
      return
    }
    const nextMap = new Map<string, MemoryPreference>()
    for (const item of next.items) nextMap.set(item.factId, item)
    this.prefByFactId = nextMap
  }
  /** 递增修订版本号并通知所有挂起监听者。 */
  notifyRevision(): void { this.deps.revisionHub.notify() }
  /** 触发包含 BM25 索引失效在内的全量内容变更通知。 */
  changed(): void {
    this.recallEngine.onContentChanged(this.memories)
    this.contentGeneration += 1
    this.stableContextGeneration += 1
    this.prefsGeneration += 1
    this.notifyRevision()
  }
  /** 保留 BM25 视图缓存仅刷新修订号（可选失效稳定上下文缓存）。 */
  changedPreservingBm25(invalidateStableContext: boolean): void {
    if (invalidateStableContext) this.stableContextGeneration += 1
    this.notifyRevision()
  }
  /** 通知修订版本号递增并触发线索变更回调。 */
  notifyCueChanged(): void { this.notifyRevision(); this.deps.onCueChanged?.() }
  /** 按产品及实例配置的硬上限裁剪近期要点列表。 */
  bounded(notes: readonly RecentNote[], memories = this.memories): RecentNote[] {
    return boundRecentNotes(notes, memories, this.maxItems, this.maxBytes)
  }
  /** 将异步或同步写操作串行排入单实例任务队列。 */
  serialize<T>(run: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    const operation = this.pending.then(() => { signal?.throwIfAborted(); return run() })
    this.pending = operation.then(() => {}, () => {})
    return operation
  }
  /** 从派生 SQLite、召回缓存与效用追踪器清理已删除/污染的卡片，并可选推进 SQLite 元水位线。 */
  purgeDerivedCards(ids: readonly MemoryId[], commitSeq?: number): void {
    if (ids.length === 0 && commitSeq === undefined) return
    this.runtimeDb.purgeCards(ids, commitSeq)
    this.purgeDerivedMemoryCaches(ids)
  }
  private purgeDerivedMemoryCaches(ids: readonly MemoryId[]): void {
    if (ids.length === 0) return
    this.recallEngine.purgeCardIds(ids)
    this.usageTracker.purgeIds(ids)
    const nextRev = this.runtimeDb.tryGetModelIndexRevision(false)
    if (nextRev !== undefined) this.lastModelIndexRevision = nextRev
  }
  private runImmediateTx<T>(fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T): T {
    try { return this.coreDb.withImmediateTx(fn) } catch (error) { this.runtimeDb.invalidateGraphCache(); throw error }
  }
  private applyCommittedDocs(
    state: LoadedCoreMemoryState,
    recordDelta?: { readonly dirtyRecords: readonly MemoryRecord[]; readonly deletedIds: ReadonlySet<MemoryId> },
  ): void {
    this.docRev = state.docRev
    if (recordDelta !== undefined) {
      this.memories = state.memories
      for (const row of recordDelta.dirtyRecords) this.recordById.set(row.id, row)
      for (const id of recordDelta.deletedIds) this.recordById.delete(id)
    } else this.setMemories(state.memories)
    this.setPreferences(state.preferences); this.recent = state.recent
    if (state.commitSeq > this.commitSeq) this.commitSeq = state.commitSeq
    this.refreshDbProbeVersion()
  }
  private applyExpiryPostCommit(expiry: { readonly commitSeq: number; readonly purgedIds: readonly MemoryId[] }): void {
    this.commitSeq = Math.max(this.commitSeq, expiry.commitSeq)
    this.purgeDerivedMemoryCaches(expiry.purgedIds)
    this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
  }
  /** 在版本级因果回滚完成后同步恢复记录并更新 SQLite 元水位线。 */
  syncAfterCausalRollback(contaminatedIds: readonly MemoryId[], restored: readonly MemoryRecord[]): void {
    this.purgeDerivedCards([...contaminatedIds], this.commitSeq)
    if (restored.length > 0) this.runtimeDb.syncRecords(restored, this.commitSeq)
    this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
  }
  /** 批量写入模型展开的双语别名/标签索引并同步更新版本号。 */
  applyModelIndexEntries(entries: readonly MemoryIndexEntry[]): void {
    const nextRevision = this.recallEngine.applyModelIndexEntries(this.runtimeDb, this.memories, this.commitSeq, entries)
    if (nextRevision !== undefined) { this.lastModelIndexRevision = nextRevision; this.contentGeneration += 1 }
  }
  private commitDocDiffInTx(
    prepare: (sql: string) => StatementSync, before: MemoryDocument, next: MemoryDocument,
    beforeById?: ReadonlyMap<MemoryId, MemoryRecord>,
  ): number {
    const diff = reconcileWorkingRecords(before.records, next.records, beforeById)
    return commitMemoryDocumentDiffInTx(prepare, before, next, {
      dirtyRecordIds: diff.dirtyIds, deletedRecordIds: diff.deletedIds, ...pickDefined({ beforeById }),
    }).docRev
  }
  private exportCards(changedCardIds: ReadonlySet<MemoryId>, records: readonly MemoryRecord[] = this.memories.records): Promise<void> {
    return exportMaterializedCardsBestEffort({
      exportDir: this.cardsExportDir, records, changedCardIds, workspaceAnchors: this.deps.liveness.workspaceAnchors,
    })
  }
  private loadCurrentStateInTx(
    prepare: (sql: string) => StatementSync, cloneRecords = true,
  ): LoadedCoreMemoryState & { readonly beforeMemories: MemoryDocument; readonly beforeById: ReadonlyMap<MemoryId, MemoryRecord> } {
    const { docRev: diskDocRev, commitSeq: diskCommitSeq } = readMemoryCoreRevsFromStmt(prepare)
    if (diskDocRev === this.docRev && diskCommitSeq <= this.commitSeq) {
      return {
        beforeMemories: this.memories, beforeById: this.recordById,
        memories: cloneWorkingMemoryDocument(this.memories, cloneRecords),
        recent: cloneWorkingRecent(this.recent), preferences: cloneWorkingPreferences(this.preferences),
        docRev: this.docRev, commitSeq: this.commitSeq,
      }
    }
    const loaded = loadCoreMemoryStateFromStmt(prepare)
    const beforeById = new Map<MemoryId, MemoryRecord>()
    for (const row of loaded.memories.records) beforeById.set(row.id, row)
    return {
      ...loaded, beforeMemories: loaded.memories, beforeById,
      memories: cloneWorkingMemoryDocument(loaded.memories, cloneRecords),
      commitSeq: Math.max(this.commitSeq, loaded.commitSeq),
    }
  }
  private syncRevisionAfterRead(
    prevMemories: MemoryDocument, nextMemories: MemoryDocument,
    prevPreferences: MemoryPreferencesDocument = this.preferences,
    nextPreferences: MemoryPreferencesDocument = this.preferences,
    extraBm25Changed = false, onlyWhenNonUsageChanged = false,
  ): void {
    const bm25Dirty = extraBm25Changed || hasBm25RelevantRecordChanges(prevMemories, nextMemories)
      || hasBm25RelevantPreferenceChanges(prevPreferences, nextPreferences)
    if (bm25Dirty) { this.changed(); return }
    const nonUsageChanged = hasNonUsageMemoryDocumentChanges(prevMemories, nextMemories)
    if (!onlyWhenNonUsageChanged || nonUsageChanged) this.changedPreservingBm25(nonUsageChanged)
  }
  private syncBm25IfChanged(
    prevMemories: MemoryDocument, nextMemories: MemoryDocument,
    prevPreferences: MemoryPreferencesDocument, nextPreferences: MemoryPreferencesDocument,
  ): void {
    const bm25Dirty = hasBm25RelevantRecordChanges(prevMemories, nextMemories)
      || hasBm25RelevantPreferenceChanges(prevPreferences, nextPreferences)
    if (bm25Dirty) this.changed()
  }
  /** 读取持久与会话策略的组合代次序号。 */
  get policyEpoch(): number { return (this.deps.getSessionPolicyEpoch?.() ?? 0) + this.budgetLedger().getPolicyEpoch() }
  private budgetLedger() { return getOrCreateStoreBudgetLedger(this.dbPath) }

  /** 仅在派生表存在未回写统计时单事务增量回写受影响记忆行的使用统计至 `avenlo-core.sqlite`。 */
  async flushDirtyUsageStats(signal?: AbortSignal): Promise<number> {
    if (!this.usageTracker.hasDirtyUsage()) return 0
    return this.serialize(() => {
      if (!this.usageTracker.hasDirtyUsage()) return 0
      signal?.throwIfAborted()
      const prevMemories = this.memories, prevPreferences = this.preferences
      const committed = this.runImmediateTx((_db, prepare) => {
        const current = this.loadCurrentStateInTx(prepare, true)
        const beforeUsage = new Map(current.memories.records.map(r => [r.id, `${r.useCount}:${r.lastUsedAt}`] as const))
        const plan = this.usageTracker.prepareDirtyUsageFlush(current.memories, this.runtimeDb, { deferInMemoryCommit: true })
        let nextDocRev: number | undefined
        if (plan.flushed > 0) {
          const updatedIds = new Set<MemoryId>()
          for (const r of current.memories.records) { if (beforeUsage.get(r.id) !== `${r.useCount}:${r.lastUsedAt}`) updatedIds.add(r.id) }
          nextDocRev = updateMemoryRecordsUsageInTx(prepare, current.memories.records, updatedIds)
        }
        return { ...current, plan, nextDocRev }
      })
      if (committed.nextDocRev !== undefined) this.applyCommittedDocs({ ...committed, docRev: committed.nextDocRev })
      this.usageTracker.finishDirtyUsageFlush(committed.plan)
      if (committed.nextDocRev !== undefined) {
        const bm25Dirty = hasBm25RelevantRecordChanges(prevMemories, this.memories)
          || hasBm25RelevantPreferenceChanges(prevPreferences, this.preferences)
        if (bm25Dirty) this.changed()
        else if (hasNonUsageMemoryDocumentChanges(prevMemories, this.memories) || !isDeepStrictEqual(prevPreferences, this.preferences)) {
          this.stableContextGeneration += 1
        }
      }
      return committed.plan.flushed
    }, signal)
  }

  /** 在单次 `BEGIN IMMEDIATE` 事务内按行增量修改核心表、同步派生表并记录 `memory_ops`。 */
  mutate<T>(
    change: (document: MemoryDocument) => T, signal?: AbortSignal, beforeCommit?: () => void,
    opOverride?: MemoryOpEntry['op'], options?: { readonly mutatesRecords?: boolean; readonly writeGate?: WriteGateSnapshot },
  ): Promise<T> {
    return this.serialize(async () => {
      signal?.throwIfAborted()
      const prevMemories = this.memories, prevPreferences = this.preferences, mutatesRecords = options?.mutatesRecords !== false
      const outcome = this.runImmediateTx((db, prepare) => {
        const current = this.loadCurrentStateInTx(prepare, mutatesRecords)
        const { beforeMemories: beforeDoc, beforeById, memories: next, preferences: nextPreferences, recent: nextRecent } = current
        const diskHead = readCommitHeadFromStmt(prepare)
        if (options?.writeGate) checkWriteGateSync(options.writeGate, diskHead?.commitSeq ?? 0, this.commitSeq, next, this.policyEpoch)
        signal?.throwIfAborted()
        const result = change(next)
        signal?.throwIfAborted()
        const diff = reconcileWorkingRecords(beforeDoc.records, next.records, beforeById)
        const unchanged = !diff.changed && next.format === beforeDoc.format && next.cautious === beforeDoc.cautious
          && sameAuxArray(beforeDoc.drafts, next.drafts) && sameAuxArray(beforeDoc.approvals, next.approvals)
          && sameAuxArray(beforeDoc.evolutions, next.evolutions)
        if (unchanged) {
          beforeCommit?.()
          return {
            ...current, result: structuredClone(result), unchanged: true, memories: next, preferences: nextPreferences,
            recent: nextRecent, commitSeq: Math.max(this.commitSeq, current.commitSeq), syncedDerived: false,
            invalidatedSemanticIds: [] as MemoryId[], exportPayload: undefined, flushedSnapshots: undefined,
            usageSyncRecords: [] as MemoryRecord[], recordDelta: undefined,
          }
        }
        beforeCommit?.()
        const needsGeneralDelta = this.usageTracker.hasDirtyUsage() || !this.usageOverlaySyncedOnce || diff.dirtyRecords.some(
          row => !beforeById.has(row.id) && row.status === 'active'
            && (row.replaces !== undefined || (row.historyFrom !== undefined && row.historyFrom.length > 0)),
        )
        const computeDelta = () => {
          if (needsGeneralDelta) {
            next.records = next.records.map(r => (diff.dirtyIds.has(r.id) ? r : { ...r }))
            const general = prepareMutationCommitDelta({
              before: { records: beforeDoc.records }, next, currentCommitSeq: this.commitSeq, diskHead,
              runtimeDb: this.runtimeDb, usageTracker: this.usageTracker,
              anchorLabelForScope: scope => this.deps.liveness.anchorLabelForScope(scope),
            })
            this.usageOverlaySyncedOnce = true
            return { ...general, finalDiff: reconcileWorkingRecords(beforeDoc.records, next.records, beforeById) }
          }
          let nextCommitSeq = Math.max(this.commitSeq, current.commitSeq, diskHead?.commitSeq ?? 0) + 1
          for (const r of diff.dirtyRecords) { if (r.serialNo !== undefined && r.serialNo >= nextCommitSeq) nextCommitSeq = r.serialNo + 1 }
          const txId = `tx_${randomUUID().slice(0, 12)}`
          const changedRecords: MemoryRecord[] = [], newActiveRecords: MemoryRecord[] = [], derivedIds: MemoryId[] = []
          let activeCount = 0
          for (const r of next.records) { if (r.status === 'active' && ++activeCount > 500) break }
          const useTwoLevelBucket = activeCount > 500
          for (const row of diff.dirtyRecords) {
            const prev = beforeById.get(row.id)
            if (prev !== undefined && sameMemoryRecordContent(prev, row)) continue
            if (prev === undefined) {
              row.serialNo = nextCommitSeq
              row.txId = txId
              if (row.status === 'active') {
                if (row.validFrom === undefined) row.validFrom = row.createdAt
                const anchorLabel = this.deps.liveness.anchorLabelForScope(row.scope)
                if (anchorLabel !== undefined || useTwoLevelBucket) {
                  row.bodyRef = computeCardRelativePath(row, { ...pickDefined({ workspaceAnchorLabel: anchorLabel }), useTwoLevelBucket })
                }
              }
              newActiveRecords.push(row)
              for (const dep of row.derivedFrom ?? []) derivedIds.push(dep)
            }
            changedRecords.push(row)
          }
          return {
            finalDiff: diff, changedRecords, newActiveRecords, replacedOldIds: [] as MemoryId[],
            derivedIds, nextCommitSeq, txId, flushedSnapshots: undefined,
          }
        }
        const {
          finalDiff, changedRecords, newActiveRecords, replacedOldIds, derivedIds, nextCommitSeq, txId, flushedSnapshots,
        } = computeDelta()
        const nextDocRev = commitMemoryDocumentDiffInTx(prepare, beforeDoc, next, {
          dirtyRecordIds: finalDiff.dirtyIds, deletedRecordIds: finalDiff.deletedIds, ...pickDefined({ beforeById }),
        }).docRev
        const toInvalidate: MemoryId[] = [...changedRecords.map(r => r.id), ...finalDiff.deletedIds]
        let committedCommitSeq = this.commitSeq, syncedDerived = false
        let exportPayload: { readonly records: readonly MemoryRecord[]; readonly changedIds: ReadonlySet<MemoryId> } | undefined
        if (changedRecords.length > 0) {
          const primary = newActiveRecords[0] ?? changedRecords[0]
          let committedSeq = nextCommitSeq
          if (primary !== undefined) {
            committedSeq = appendMemoryOpInTx(db, prepare, {
              commitSeq: nextCommitSeq, txId, at: new Date().toISOString(),
              op: resolveMutationOp(opOverride, replacedOldIds.length),
              scopeKey: scopeKeyOf(primary.scope), recordIds: changedRecords.map(r => r.id),
              replacesVersionIds: replacedOldIds, derivedFromVersionIds: derivedIds,
              summary: primary.text.length > 160 ? primary.text.slice(0, 160).replace(/[\uD800-\uDBFF]$/u, '') : primary.text,
              ...pickDefined({
                sessionId: isSessionSource(primary.source) ? primary.source.sessionId : undefined,
                slotKey: primary.slotKey, trustTier: primary.trustTier,
              }),
            }, this.instanceId).commitSeq
          }
          if (committedSeq % AUDIT_PRUNE_INTERVAL === 0) pruneBoundedAuditTablesInTx(prepare)
          committedCommitSeq = Math.max(this.commitSeq, committedSeq)
          const recordsToSync = this.runtimeDb.needsRebuild(this.commitSeq) ? next.records : changedRecords
          if (!this.runtimeDb.syncRecords(recordsToSync, committedCommitSeq)) {
            reportMemoryUnexpectedFallback('store mutate syncRecords failed', this.runtimeDb.getLastPersistenceError()?.message ?? 'syncRecords returned false')
          }
          syncedDerived = true
          exportPayload = { records: next.records, changedIds: new Set(changedRecords.map(r => r.id)) }
        }
        return {
          ...current, result: structuredClone(result), unchanged: false, memories: next, preferences: nextPreferences,
          recent: nextRecent, docRev: nextDocRev, commitSeq: Math.max(committedCommitSeq, current.commitSeq), syncedDerived,
          invalidatedSemanticIds: toInvalidate, exportPayload, flushedSnapshots, usageSyncRecords: finalDiff.dirtyRecords,
          recordDelta: beforeDoc === this.memories ? { dirtyRecords: finalDiff.dirtyRecords, deletedIds: finalDiff.deletedIds } : undefined,
        }
      })
      this.applyCommittedDocs(outcome, outcome.recordDelta)
      if (outcome.syncedDerived) {
        this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
        this.lastModelIndexRevision = this.runtimeDb.getModelIndexRevision()
      }
      if (outcome.flushedSnapshots !== undefined || outcome.usageSyncRecords.length > 0) {
        this.usageTracker.syncAfterDocumentWrite(this.runtimeDb, outcome.usageSyncRecords, outcome.flushedSnapshots ?? new Map())
      }
      this.refreshDbProbeVersion()
      for (const id of outcome.invalidatedSemanticIds) this.semanticIndex.invalidate(id)
      if (outcome.unchanged) {
        this.syncBm25IfChanged(prevMemories, outcome.memories, prevPreferences, outcome.preferences)
        return outcome.result
      }
      if (outcome.exportPayload !== undefined) await this.exportCards(outcome.exportPayload.changedIds, outcome.exportPayload.records)
      this.syncRevisionAfterRead(prevMemories, outcome.memories, prevPreferences, outcome.preferences)
      this.coreDb.notifyDomainChanged('memory', { commitSeq: this.commitSeq, originInstanceId: this.instanceId })
      return outcome.result
    }, signal)
  }

  private recordExpiryOpInTx(
    db: DatabaseSync, prepare: (sql: string) => StatementSync, doc: MemoryDocument, settled: ReadonlySet<MemoryId>,
  ): { readonly commitSeq: number; readonly purgedIds: readonly MemoryId[] } {
    const nextCommitSeq = computeNextCommitSeq(this.commitSeq, doc, readCommitHeadFromStmt(prepare))
    const ids = [...settled]
    const firstSettled = doc.records.find(r => settled.has(r.id))
    const head = appendMemoryOpInTx(db, prepare, {
      commitSeq: nextCommitSeq, txId: `tx_${randomUUID().slice(0, 12)}`, at: new Date().toISOString(), op: 'EXPIRE',
      scopeKey: firstSettled ? scopeKeyOf(firstSettled.scope) : 'global', recordIds: ids,
      replacesVersionIds: [], derivedFromVersionIds: [], summary: `到期结算 ${String(settled.size)} 条记忆`,
    }, this.instanceId)
    const committedSeq = Math.max(this.commitSeq, head.commitSeq)
    this.runtimeDb.purgeCards(ids, committedSeq)
    return { commitSeq: committedSeq, purgedIds: ids }
  }
  /** 在单事务内按行增量更新 `memory_recent_notes` 并按预算裁剪。 */
  mutateRecent<T>(change: (document: RecentDocument) => T, signal?: AbortSignal): Promise<T> {
    return this.serialize(() => {
      signal?.throwIfAborted()
      const prevMemories = this.memories, prevPreferences = this.preferences
      const committed = this.runImmediateTx((_db, prepare) => {
        const current = this.loadCurrentStateInTx(prepare, false)
        const beforeNotes = cloneWorkingRecent(current.recent).notes
        const next = current.recent
        const value = change(next)
        next.notes = this.bounded(next.notes, current.memories)
        signal?.throwIfAborted()
        const { docRev } = commitRecentNotesDiffInTx(prepare, beforeNotes, next.notes)
        return { ...current, value: structuredClone(value), docRev, recent: next }
      })
      this.applyCommittedDocs(committed)
      this.syncRevisionAfterRead(prevMemories, this.memories, prevPreferences, this.preferences)
      return committed.value
    }, signal)
  }
  /** 单事务切换谨慎模式标记。 */
  setCautious(enabled: boolean, signal?: AbortSignal): Promise<void> {
    return this.serialize(() => {
      signal?.throwIfAborted()
      const prevMemories = this.memories, prevPreferences = this.preferences
      const committed = this.runImmediateTx((_db, prepare) => {
        const current = this.loadCurrentStateInTx(prepare, false)
        if (current.memories.cautious === enabled) return { ...current, mutated: false }
        current.memories.cautious = enabled
        const { docRev } = commitMemoryDocumentDiffInTx(prepare, current.beforeMemories, current.memories, { dirtyRecordIds: new Set() })
        return { ...current, mutated: true, docRev }
      })
      this.applyCommittedDocs(committed)
      if (!committed.mutated) { this.syncBm25IfChanged(prevMemories, this.memories, prevPreferences, this.preferences); return }
      this.syncRevisionAfterRead(prevMemories, this.memories, prevPreferences, this.preferences)
    }, signal)
  }
  /** 单事务结算文档内全部到期记录并提交 `memory_ops` 与只读卡片导出。 */
  settleExpirations(verifyScope: () => void, signal?: AbortSignal): Promise<void> {
    verifyScope()
    if (!hasExpiredActiveRecord(this.memories)) return Promise.resolve()
    return this.serialize(async () => {
      signal?.throwIfAborted()
      verifyScope()
      const prevMemories = this.memories, prevPreferences = this.preferences
      const committed = this.runImmediateTx((db, prepare) => {
        const current = this.loadCurrentStateInTx(prepare, true)
        const settled = settleExpiredRecords(current.memories)
        if (settled.size === 0) return { ...current, settled, expiry: undefined }
        const docRev = this.commitDocDiffInTx(prepare, current.beforeMemories, current.memories, current.beforeById)
        const expiry = this.recordExpiryOpInTx(db, prepare, current.memories, settled)
        return { ...current, settled, docRev, commitSeq: Math.max(current.commitSeq, expiry.commitSeq), expiry }
      })
      this.applyCommittedDocs(committed)
      if (committed.expiry !== undefined) this.applyExpiryPostCommit(committed.expiry)
      if (committed.settled.size === 0) {
        this.syncRevisionAfterRead(prevMemories, this.memories, prevPreferences, this.preferences, false, true); return
      }
      for (const id of committed.settled) this.semanticIndex.invalidate(id)
      await this.exportCards(committed.settled)
      this.changed()
    }, signal)
  }
  /** 在存在待结算到期项时单事务同步检索使用统计与到期结算。 */
  commitLegacyUsageWrite(
    selectRecords: (document: MemoryDocument) => { readonly matched: MemoryRecord[]; readonly settled: ReadonlySet<MemoryId> },
    signal?: AbortSignal,
    nowIso?: string,
    options?: { readonly skipShortTermPromotion?: boolean },
  ): Promise<MemoryRecord[]> {
    return this.serialize(async () => {
      signal?.throwIfAborted()
      const prevMemories = this.memories, prevPreferences = this.preferences
      const committed = this.runImmediateTx((db, prepare) => {
        const current = this.loadCurrentStateInTx(prepare, true)
        const { matched, settled } = selectRecords(current.memories)
        if (settled.size === 0 && matched.length === 0) {
          return { ...current, settledIds: settled, promotedCount: 0, matched, activeMatched: matched, expiry: undefined }
        }
        const activeMatched = matched.filter(r => r.status === 'active')
        const promoted = promoteLegacyMatchedUsageInDocument(current.memories, activeMatched, nowIso, {
          ...pickDefined({ skipShortTermPromotion: options?.skipShortTermPromotion }),
          utilityScoreOf: id => this.usageTracker.utilityScoreOf(id),
        })
        this.usageTracker.applyDerivedUsageInPlace(current.memories)
        const docRev = this.commitDocDiffInTx(prepare, current.beforeMemories, current.memories, current.beforeById)
        const expiry = settled.size > 0 ? this.recordExpiryOpInTx(db, prepare, current.memories, settled) : undefined
        return {
          ...current, settledIds: settled, promotedCount: promoted, matched, activeMatched, docRev,
          commitSeq: Math.max(current.commitSeq, expiry?.commitSeq ?? 0), expiry,
        }
      })
      this.applyCommittedDocs(committed)
      if (committed.expiry !== undefined) this.applyExpiryPostCommit(committed.expiry)
      this.usageTracker.syncAfterMatchedUsageWrite(this.runtimeDb, committed.activeMatched, nowIso)
      const matchedOut = committed.matched.map(row => row.status === 'active' ? this.usageTracker.overlayUsage(row) : { ...row })
      this.refreshDbProbeVersion()
      for (const id of committed.settledIds) this.semanticIndex.invalidate(id)
      if (committed.settledIds.size > 0) await this.exportCards(committed.settledIds)
      const prefsBm25Changed = !isDeepStrictEqual(prevPreferences, this.preferences)
        && hasBm25RelevantPreferenceChanges(prevPreferences, this.preferences)
      const revisionDirty = committed.settledIds.size > 0 || prefsBm25Changed || committed.promotedCount > 0
      const onlyNonUsage = matchedOut.length === 0 && committed.settledIds.size === 0
      this.syncRevisionAfterRead(prevMemories, this.memories, prevPreferences, this.preferences, revisionDirty, onlyNonUsage)
      return matchedOut
    }, signal)
  }
  /** 在单次 `BEGIN IMMEDIATE` 事务中原子执行忘记、撤回写入或 Owner 遗忘计划（零跨文件撕裂风险）。 */
  runDualDocCommit<T>(
    preparePlan: (context: {
      readonly document: MemoryDocument
      readonly recent: RecentDocument
      readonly nextCommitSeqFor: (doc: MemoryDocument) => number
    }) => DualDocCommitPlan<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.serialize(async () => {
      signal?.throwIfAborted()
      const committed = this.runImmediateTx((db, prepare) => {
        const current = this.loadCurrentStateInTx(prepare, true)
        const beforeRecentNotes = cloneWorkingRecent(current.recent).notes
        const plan = preparePlan({
          document: current.memories, recent: current.recent,
          nextCommitSeqFor: (doc: MemoryDocument) => computeNextCommitSeq(this.commitSeq, doc, readCommitHeadFromStmt(prepare)),
        })
        signal?.throwIfAborted()
        plan.beforeWrite?.()
        const memRev = this.commitDocDiffInTx(prepare, current.beforeMemories, plan.document, current.beforeById)
        const latestRev = plan.shouldWriteRecent
          ? commitRecentNotesDiffInTx(prepare, beforeRecentNotes, plan.recent.notes).docRev : memRev
        plan.inTxAfterPrimary?.(db, prepare)
        const head = appendMemoryOpInTx(db, prepare, { ...plan.opEntry, at: plan.opEntry.at ?? new Date().toISOString() }, this.instanceId)
        if (head.commitSeq % AUDIT_PRUNE_INTERVAL === 0) pruneBoundedAuditTablesInTx(prepare)
        const nextCommitSeq = Math.max(this.commitSeq, head.commitSeq)
        this.runtimeDb.purgeCards([...plan.invalidatedIds], nextCommitSeq)
        const restored = plan.restoredToSync
        if (restored !== undefined && restored.length > 0) this.runtimeDb.syncRecords(restored, nextCommitSeq)
        return {
          ...current, plan, docRev: latestRev, commitSeq: Math.max(nextCommitSeq, current.commitSeq),
          memories: plan.document, recent: plan.recent,
        }
      })

      this.applyCommittedDocs(committed)
      this.purgeDerivedMemoryCaches(committed.plan.invalidatedIds)
      if (committed.plan.forgottenIdsToTrack !== undefined && committed.plan.forgottenIdsToTrack.length > 0) {
        this.v3.applyForgetPostCommit(committed.plan.forgottenIdsToTrack)
      }
      this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
      for (const id of committed.plan.invalidatedIds) this.semanticIndex.invalidate(id)
      try {
        await purgeMatchingCuesForRecords(this.deps.cueBuffer, committed.plan.purgeCueRows)
        await this.exportCards(committed.plan.changedCardIds, committed.plan.document.records)
      } finally {
        this.changed()
        this.deps.onMemoryChanged?.(committed.plan.changeEvent)
        this.coreDb.notifyDomainChanged('memory', { kind: committed.plan.changeEvent.kind, commitSeq: this.commitSeq, originInstanceId: this.instanceId })
      }
      return structuredClone(committed.plan.result)
    }, signal)
  }

  /** 单事务原子更新单条事实的置顶与重要度配置（CAS 校验）。 */
  commitOwnerPreference(params: {
    readonly id: MemoryId
    readonly update: MemoryPreferenceUpdate
    readonly expected: MemoryPreference | null
    readonly signal: AbortSignal
    readonly assertVisible?: (record: MemoryRecord) => void
  }): Promise<MemoryPreference> {
    const { id, update, expected, signal, assertVisible } = params
    return this.serialize(() => {
      signal.throwIfAborted()
      const prevMemories = this.memories, prevPreferences = this.preferences
      const committed = this.runImmediateTx((_db, prepare) => {
        const current = this.loadCurrentStateInTx(prepare, false)
        const active = memoryValidity(current.memories)
        const record = current.memories.records.find(item => item.id === id && active(item.id))
        if (record === undefined) throw new Error('memory: 事实已失效或不存在。')
        assertVisible?.(record)
        const prefsDoc = current.preferences, index = prefsDoc.items.findIndex(item => item.factId === record.factId)
        const existing = prefsDoc.items[index] ?? null
        if (!isDeepStrictEqual(existing, expected)) throw new Error('memory: 排序设置已变化，请刷新后重试。')
        const nextPref: MemoryPreference = {
          factId: record.factId, pinned: update.pinned ?? existing?.pinned ?? false,
          importance: update.importance ?? existing?.importance ?? 0, updatedAt: new Date().toISOString(),
        }
        const changed = (existing?.pinned ?? false) !== nextPref.pinned || (existing?.importance ?? 0) !== nextPref.importance
        signal.throwIfAborted()
        if (index < 0) prefsDoc.items.push(nextPref); else prefsDoc.items[index] = nextPref
        const docRev = upsertPreferenceInTx(prepare, nextPref)
        return { ...current, next: nextPref, preferenceChanged: changed, docRev, preferences: prefsDoc }
      })
      this.applyCommittedDocs(committed)
      this.syncRevisionAfterRead(prevMemories, this.memories, prevPreferences, this.preferences, committed.preferenceChanged)
      if (committed.preferenceChanged) {
        this.deps.onMemoryUpdated?.({ kind: 'preference' })
        this.coreDb.notifyDomainChanged('memory', { kind: 'preference', originInstanceId: this.instanceId })
      }
      return structuredClone(committed.next)
    }, signal)
  }

  private loadStaleSnapshot(readOnly: boolean) {
    return loadStaleDiskSyncSnapshot({
      coreDb: this.coreDb, readOnly, currentMemories: this.memories, commitSeq: this.commitSeq, docRev: this.docRev,
      tombstonesRev: this.tombstonesRev, prospectiveRev: this.prospectiveRev, sqliteDataVersion: this.sqliteDataVersion,
      localWriteSeq: this.localWriteSeq, lastMetaCommitSeq: this.lastMetaCommitSeq, lastModelIndexRevision: this.lastModelIndexRevision,
      runtimeDb: this.runtimeDb, semanticIndex: this.semanticIndex, usageTracker: this.usageTracker,
      reloadModelIndex: allowCreate => this.recallEngine.reloadModelIndexFromDb(this.runtimeDb, allowCreate),
    })
  }
  private applyDiskSync(outcome: ReturnType<StorePersistenceEngine['loadStaleSnapshot']>, readOnly: boolean): boolean {
    const synced = applySyncedDiskSnapshot({
      outcome, prevMemories: this.memories, prevPreferences: this.preferences, prevRecent: this.recent, readOnly,
      setMemories: (next) => { this.setMemories(next) }, setPreferences: (next) => { this.setPreferences(next) },
      setRecent: (next) => { this.recent = next }, trackForgottenRecords: (records) => { this.v3.trackForgottenRecords(records) },
      setWatermarks: (wm) => {
        if (wm.tombstonesRev !== undefined && wm.tombstonesRev !== this.tombstonesRev) this.v3.tombstones.invalidateCache()
        this.commitSeq = wm.commitSeq; this.docRev = wm.docRev; this.sqliteDataVersion = wm.sqliteDataVersion
        if (wm.tombstonesRev !== undefined) this.tombstonesRev = wm.tombstonesRev
        if (wm.prospectiveRev !== undefined) this.prospectiveRev = wm.prospectiveRev
        if (wm.localWriteSeq !== undefined) this.localWriteSeq = wm.localWriteSeq
        this.lastMetaCommitSeq = wm.lastMetaCommitSeq; this.lastModelIndexRevision = wm.lastModelIndexRevision
      },
      hasBm25RecordChanges: hasBm25RelevantRecordChanges, hasBm25PreferenceChanges: hasBm25RelevantPreferenceChanges,
      hasNonUsageChanges: hasNonUsageMemoryDocumentChanges,
      onFullChange: () => { this.changed() }, onPreserveBm25Change: (inv) => { this.changedPreservingBm25(inv) },
    })
    if (synced) this.usageOverlaySyncedOnce = false
    return synced
  }
  /** 同步只读跨进程水位线检查与刷新（无变更时 O(1) 返回 `false`，供领域广播与同步读取入口调用）。 */
  syncIfStaleOnDiskSyncReadOnly(): boolean {
    return hasStaleDiskWatermarks(this, true) ? this.applyDiskSync(this.loadStaleSnapshot(true), true) : false
  }
  /** 跨进程权威水位线检查并在 `avenlo-core.sqlite` 领先时纳入序列化队列刷新本实例内存视图。 */
  async syncIfStaleOnDisk(options?: { readonly readOnly?: boolean }): Promise<boolean> {
    const readOnly = options?.readOnly === true
    if (!hasStaleDiskWatermarks(this, readOnly)) return false
    return this.serialize(async () => {
      const outcome = this.loadStaleSnapshot(readOnly), synced = this.applyDiskSync(outcome, readOnly)
      if (!synced) return false
      if (!readOnly && outcome.memories !== undefined) await this.v3.reconcileForgottenRecords(outcome.memories.records)
      return synced
    })
  }
  /** 等待串行事务队列及外部关联异步操作排空。 */
  async idle(extraPromises: readonly Promise<unknown>[]): Promise<void> {
    await Promise.allSettled([this.pending, ...extraPromises])
  }
  /** 释放内存索引与共享 SQLite 连接池句柄。 */
  close(): void {
    closeStoreBudgetLedger(this.dbPath)
    this.recallEngine.clearAll()
    this.usageTracker.clear()
    this.deps.liveness.clear()
    this.semanticIndex.close()
    this.runtimeDb.close()
    this.v3.close()
    closeRuntimeDb(this.dbPath)
  }

  /** 执行 `MemoryStore.remember` 的完整校验、单事务按行增量提交与通知触发。 */
  async executeRemember(params: {
    readonly input: MemoryProposal
    readonly resolvedView: MemoryView
    readonly resolveView: (view: MemoryView) => MemoryView
    readonly signal?: AbortSignal
    readonly options: RememberWriteOptions
  }): Promise<MemoryWriteResult> {
    const { input, resolvedView, resolveView, signal, options } = params
    const scope = input.scope ?? defaultScope(input.text, resolvedView, input.expiresAt)
    if (!inScope(scope, resolvedView)) return Promise.reject(new Error('memory: scope 不属于当前可见会话/工作区。'))
    const checkTombstone = (targetView: MemoryView): void => {
      if (
        options.allowTombstoneResurrection !== true && input.source.kind !== 'owner-ui'
        && this.v3.isTombstoned(input.text, scope, {
          sessionId: String(targetView.sessionId),
          ...(targetView.workspaceId !== undefined ? { workspaceId: String(targetView.workspaceId) } : {}),
        })
      ) throw new Error('memory: 该内容命中遗忘墓碑，禁止自动或隐式重建。')
    }
    checkTombstone(resolvedView)
    const workspaceRoot = this.deps.liveness.resolveRoot(scope.kind === 'workspace' ? scope.workspaceId : resolvedView.workspaceId)
    validateProposalWriteInputs({ input, ...pickDefined({ verifiedSourceText: options.verifiedSourceText, workspaceRoot }) })
    if (
      input.expiresAt !== undefined
      && (!Number.isFinite(Date.parse(input.expiresAt)) || new Date(input.expiresAt).toISOString() !== input.expiresAt)
    ) return Promise.reject(new Error('memory: expiresAt must be a strict ISO timestamp'))
    const { outcome, evolved, affectedIds } = await this.mutate((document) => {
      const liveView = resolveView(resolvedView)
      checkTombstone(liveView)
      const evolutionsBefore = document.evolutions.length
      const written = applyRememberInDocument({
        document, input, scope, resolvedView: liveView, options,
        effectiveUseCountOf: row => this.usageTracker.effectiveUseCountOf(row),
        effectiveLastUsedAtOf: row => this.usageTracker.effectiveLastUsedAtOf(row),
        checkSlotOscillation: (sk, slk, n, p) => this.runtimeDb.recordSlotTransitionAndCheckOscillation(sk, slk, n, p),
        ...pickDefined({ workspaceRoot }),
      })
      const addedEvos = document.evolutions.slice(evolutionsBefore)
      const changedIds = new Set<MemoryId>(addedEvos.flatMap(evo => evo.oldIds))
      if (input.replaces !== undefined) changedIds.add(input.replaces)
      for (const mergeId of input.merge ?? []) changedIds.add(mergeId)
      return { outcome: written, evolved: addedEvos.length > 0, affectedIds: [...changedIds] }
    }, signal, options.beforeCommit, undefined, pickDefined({ writeGate: resolveWriteGateFromOptions(options) }))
    if (outcome.state === 'active' && outcome.duplicate !== true) {
      if (outcome.record !== undefined) {
        const oldRows = affectedIds.length === 0
          ? [] : affectedIds.map(id => this.recordById.get(id)).filter((r): r is MemoryRecord => r !== undefined)
        this.v3.onRecordsCommitted([outcome.record], oldRows, this.memories.records.filter(r => r.status === 'active'), resolvedView)
      }
      if (evolved || input.replaces !== undefined || input.merge !== undefined) {
        this.deps.onMemoryChanged?.({ kind: 'correct', ...pickDefined({ affectedIds: affectedIds.length > 0 ? affectedIds : undefined }) })
      } else this.deps.onMemoryUpdated?.({ kind: 'remember' })
    }
    return outcome
  }

  /** 锁外完成词法与混合语义候选排序，仅在必要时更新检索使用统计并返回完整结果。 */
  async executeRecallDetailed(params: {
    readonly query: string
    readonly view: MemoryView
    readonly resolveView: (view: MemoryView) => MemoryView
    readonly getLiveRecord: (id: MemoryId, targetView?: MemoryView) => MemoryRecord | undefined
    readonly category?: MemoryCategory
    readonly limit: number
    readonly signal?: AbortSignal
    readonly options?: { readOnly?: boolean; skipSyncProbe?: boolean; domain?: MemoryDomain; topic?: string }
  }): Promise<MemoryRecallOutcome> {
    const { query, view, resolveView, getLiveRecord, category, limit, signal, options } = params
    const domain = options?.domain, topic = normalizeTopicFilter(options?.topic)
    signal?.throwIfAborted()
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('memory: search limit must be 1–20')
    const resolvedView = resolveView(view)
    if (query.trim() === '') return { mode: 'keyword', reason: 'empty-query', records: [], embedded: 0, missing: 0, complete: true }
    const readOnly = options?.readOnly === true
    if (options?.skipSyncProbe !== true) {
      try { await this.syncIfStaleOnDisk({ readOnly }) }
      catch (syncError) { reportMemoryUnexpectedFallback('executeRecallDetailed syncIfStaleOnDisk fallback', syncError) }
    }
    if (!readOnly && hasExpiredActiveRecord(this.memories)) await this.settleExpirations(() => { resolveView(resolvedView) }, signal)
    const selection = await this.recallEngine.selectHybridRecallCandidates({
      snapshotDoc: this.memories, snapshotPrefs: this.preferences, query, resolvedView, limit, readOnly,
      resolvedEmbedding: this.resolveEmbeddingFn(), semanticIndex: this.semanticIndex,
      usageTracker: this.usageTracker, runtimeDb: this.runtimeDb,
      liveMemories: () => this.memories, livePreferences: () => this.preferences,
      contentGeneration: () => this.contentGeneration, prefsGeneration: () => this.prefsGeneration,
      getLiveRecord, ...pickDefined({ category, domain, topic, signal }),
    })
    if (selection.selectedIds.length === 0) {
      return {
        mode: selection.mode, ...pickDefined({ reason: selection.reason }), records: [],
        embedded: selection.embedded, missing: selection.missing, complete: selection.complete,
      }
    }
    const needsExpiry = !readOnly && hasExpiredActiveRecord(this.memories)
    let updated: MemoryRecord[]
    if (!needsExpiry) {
      const matched = selectRecallRecordsFromDocument({
        document: this.memories, selectedIds: selection.selectedIds, currentView: resolveView(view), limit,
        updateUsageInPlace: false, usageTracker: this.usageTracker, byId: this.recordById,
        ...pickDefined({ category, domain, topic, historicalIds: selection.historicalIds }),
      })
      const activeMatched = readOnly ? [] : matched.filter(r => r.status === 'active')
      if (activeMatched.length === 0) updated = matched
      else {
        const activeUpdated = await commitMatchedUsageWithPromotion({
          matched: activeMatched, nowIso: new Date(Date.now()).toISOString(), usageTracker: this.usageTracker, runtimeDb: this.runtimeDb,
          mutate: (fn, sig) => this.mutate(fn, sig), notifyRevision: () => { this.notifyRevision() },
          fallbackLabel: 'executeRecallDetailed auto-promote fallback', ...pickDefined({ signal }),
        })
        const updatedById = new Map(activeUpdated.map(r => [r.id, r]))
        updated = matched.map(r => updatedById.get(r.id) ?? r)
      }
    } else {
      updated = await this.commitLegacyUsageWrite((document) => {
        const settled = settleExpiredRecords(document)
        const matched = selectRecallRecordsFromDocument({
          document, selectedIds: selection.selectedIds, currentView: resolveView(view), limit,
          updateUsageInPlace: true, usageTracker: this.usageTracker,
          ...pickDefined({ category, domain, topic, historicalIds: selection.historicalIds }),
        })
        return { matched, settled }
      }, signal)
    }
    return {
      mode: selection.mode, ...pickDefined({ reason: selection.reason }), records: updated,
      embedded: selection.embedded, missing: selection.missing, complete: selection.complete,
    }
  }

  /** 单事务原子执行 `revertWrite` 撤回写入。 */
  async executeRevertWrite(id: MemoryId, resolvedView: MemoryView, signal?: AbortSignal): Promise<MemoryRevertResult> {
    const res = await this.runDualDocCommit(({ document, recent, nextCommitSeqFor }) => {
      const beforeRecent = cloneWorkingRecent(recent)
      const { result, invalidatedVectorIds, nextRecentNotes } = applyRevertWriteInDocument({
        document, recentNotes: recent.notes, id, resolvedView, boundNotes: (notes, memories) => this.bounded(notes, memories),
      })
      recent.notes = nextRecentNotes
      const nextCommitSeq = nextCommitSeqFor(document)
      const txId = `tx_${randomUUID().slice(0, 12)}`
      const docRecordById = new Map(document.records.map(r => [r.id, r]))
      for (const restoredRow of result.restored) {
        const liveRow = docRecordById.get(restoredRow.id)
        if (liveRow !== undefined) {
          liveRow.serialNo = nextCommitSeq; liveRow.txId = txId
          restoredRow.serialNo = nextCommitSeq; restoredRow.txId = txId
        }
      }
      const revertedRows = result.affectedIds.flatMap((rowId) => { const r = docRecordById.get(rowId); return r === undefined ? [] : [r] })
      const changedIds = [...result.affectedIds, ...result.restored.map(r => r.id)]
      return {
        document, recent, shouldWriteRecent: !isDeepStrictEqual(beforeRecent, recent),
        invalidatedIds: [...invalidatedVectorIds] as MemoryId[], purgeCueRows: revertedRows,
        changedCardIds: new Set(changedIds), restoredToSync: result.restored, nextCommitSeq, txId,
        opEntry: {
          commitSeq: nextCommitSeq, txId, op: 'REVERT', scopeKey: revertedRows[0] ? scopeKeyOf(revertedRows[0].scope) : 'global',
          recordIds: changedIds, replacesVersionIds: [], derivedFromVersionIds: [], summary: `撤回写入 ${String(result.affectedIds.length)} 条记忆`,
        },
        changeEvent: { kind: 'revert', affectedIds: [...result.affectedIds] }, result,
        inTxAfterPrimary: (db, prepare) => {
          this.budgetLedger().bumpPolicyEpochInTx(db, prepare)
          if (result.kind === 'forget' && revertedRows.length > 0) {
            this.v3.recordForgetInTx(db, prepare, revertedRows, 'revert-forget', resolvedView)
          }
        },
        ...(result.kind === 'forget' && revertedRows.length > 0 ? { forgottenIdsToTrack: revertedRows.map(r => r.id) } : {}),
      }
    }, signal)
    this.v3.recordEvolutionMutation({ restoredOrAdded: res.restored, retiredIds: res.affectedIds, allActiveRecords: this.memories.records.filter(r => r.status === 'active'), view: resolvedView })
    return res
  }

  private buildForgetPlan<T>(params: {
    readonly document: MemoryDocument
    readonly recent: RecentDocument
    readonly nextCommitSeqFor: (doc: MemoryDocument) => number
    readonly affected: ReadonlySet<MemoryId>
    readonly forgotten: readonly MemoryRecord[]
    readonly summary: string
    readonly result: T
    readonly reason: string
    readonly resolvedView?: MemoryView
    readonly beforeWrite?: () => void
  }): DualDocCommitPlan<T> {
    const nextCommitSeq = params.nextCommitSeqFor(params.document), txId = `tx_${randomUUID().slice(0, 12)}`
    return {
      document: params.document, recent: params.recent, shouldWriteRecent: true, invalidatedIds: [...params.affected],
      purgeCueRows: params.forgotten, changedCardIds: params.affected, nextCommitSeq, txId,
      opEntry: {
        commitSeq: nextCommitSeq, txId, op: 'FORGET',
        scopeKey: params.forgotten[0] ? scopeKeyOf(params.forgotten[0].scope) : 'global',
        recordIds: [...params.affected], replacesVersionIds: [], derivedFromVersionIds: [], summary: params.summary,
      },
      changeEvent: { kind: 'forget', affectedIds: [...params.affected] }, result: params.result,
      ...pickDefined({ beforeWrite: params.beforeWrite }),
      inTxAfterPrimary: (db, prepare) => {
        this.budgetLedger().bumpPolicyEpochInTx(db, prepare)
        this.v3.recordForgetInTx(db, prepare, params.forgotten, params.reason, params.resolvedView)
      },
      forgottenIdsToTrack: params.forgotten.map(r => r.id),
    }
  }

  /** 执行单事务忘记流程并联动清理墓碑、情景事件与卡片导出。 */
  async executeForget(params: {
    readonly ids: readonly MemoryId[]
    readonly signal?: AbortSignal
    readonly expected?: readonly MemoryRecord[]
    readonly resolvedView?: MemoryView
  }): Promise<void> {
    await this.runDualDocCommit(({ document, recent, nextCommitSeqFor }) => {
      const { affected, forgotten, nextRecentNotes } = applyForgetInDocument({
        document, recentNotes: recent.notes, ids: params.ids,
        ...pickDefined({ expected: params.expected, resolvedView: params.resolvedView }),
        boundNotes: (notes, memories) => this.bounded(notes, memories),
      })
      recent.notes = nextRecentNotes
      return this.buildForgetPlan({
        document, recent, nextCommitSeqFor, affected, forgotten,
        summary: `忘记 ${String(affected.size)} 条记忆`, result: undefined, reason: 'forget',
        ...pickDefined({ resolvedView: params.resolvedView }),
      })
    }, params.signal)
  }

  /** 执行 Owner 预览计划的原子提交与衍生视图通知。 */
  async executeOwnerCommit(params: {
    readonly plan: {
      readonly commandKind: MemoryOwnerPlan['command']['kind']
      readonly expected: MemoryDocument
      readonly next: MemoryDocument
      readonly result: MemoryOwnerResult
    }
    readonly combinedSignal: AbortSignal
    readonly consume: () => void
    readonly check: (document: MemoryDocument) => void
  }): Promise<MemoryOwnerResult> {
    const { plan, combinedSignal, consume, check } = params
    const planEventKind = plan.result.restored !== undefined
      ? 'undo' as const : plan.next.evolutions.length > plan.expected.evolutions.length ? 'correct' as const : undefined
    if (plan.result.forgotten === undefined) {
      const committed = await this.mutate((document) => {
        check(document)
        const next = mergeUsage(structuredClone(plan.next), document)
        this.usageTracker.applyDerivedUsageInPlace(next); Object.assign(document, next)
        const result = structuredClone(plan.result)
        if (result.write?.record !== undefined) {
          const merged = next.records.find(row => row.id === result.write?.record?.id)
          if (merged !== undefined) result.write.record = this.usageTracker.overlayUsage(merged)
        }
        return result
      }, combinedSignal, consume)
      if (planEventKind !== undefined) {
        const ownerAffectedIds = [...new Set(plan.next.evolutions.slice(plan.expected.evolutions.length).flatMap(e => e.oldIds))]
        this.deps.onMemoryChanged?.({
          kind: planEventKind, ...pickDefined({ affectedIds: ownerAffectedIds.length > 0 ? ownerAffectedIds : undefined }),
        })
      }
      const isActiveWrite = (plan.commandKind === 'remember' || plan.commandKind === 'changeScope' || plan.commandKind === 'correct')
        && committed.write?.state === 'active' && committed.write.duplicate !== true
      if (isActiveWrite || planEventKind !== undefined) {
        const retiredIds = planEventKind !== undefined
          ? plan.next.evolutions.slice(plan.expected.evolutions.length).flatMap(e => e.oldIds) : []
        const oldRecords = retiredIds.flatMap((id) => { const r = this.recordById.get(id); return r ? [r] : [] })
        const restoredOrAdded = committed.restored ?? (committed.write?.record ? [committed.write.record] : [])
        this.v3.recordEvolutionMutation({
          restoredOrAdded, oldRecords, retiredIds, allActiveRecords: this.memories.records.filter(r => r.status === 'active'),
        })
      }
      if ((plan.commandKind === 'remember' || plan.commandKind === 'changeScope') && committed.write?.state === 'active' && committed.write.duplicate !== true) this.deps.onMemoryUpdated?.({ kind: 'remember' })
      else if (plan.commandKind === 'review' && (committed.decision?.approve.length ?? 0) > 0) this.deps.onMemoryUpdated?.({ kind: 'approve' })
      return committed
    }
    const forgottenIds = plan.result.forgotten
    return this.runDualDocCommit(({ document, recent, nextCommitSeqFor }) => {
      check(document)
      const next = mergeUsage(structuredClone(plan.next), document)
      const { ids: affected } = forgetAffected(document, forgottenIds)
      const forgotten = document.records.filter(r => affected.has(r.id))
      recent.notes = filterRecentNotesForForgotten(recent.notes, affected, forgotten, next, (notes, mem) => this.bounded(notes, mem))
      return this.buildForgetPlan({
        document: next, recent, nextCommitSeqFor, affected, forgotten,
        summary: `全局忘记 ${String(affected.size)} 条记忆`, result: plan.result, reason: 'owner-forget',
        beforeWrite: () => { consume(); this.usageTracker.applyDerivedUsageInPlace(next) },
      })
    }, combinedSignal)
  }
}
