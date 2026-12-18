/** 记忆存储的串行文件锁事务、原子写盘、op-log/卡片同步、脏用量回写与跨进程水位线同步引擎。 */

import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { DocsDiskStampTracker, normalizeTopicFilter, pickDefined, readFileDiskStamp, writeJsonAtomic } from './internal-helpers.ts'
import { closeStoreBudgetLedger, getOrCreateStoreBudgetLedger } from './budget-ledger.ts'
import { checkWriteGate, resolveWriteGateFromOptions, type WriteGateSnapshot } from './write-gate.ts'
import type { CueBuffer } from './cues.ts'
import { parseMemories, parseRecent, readDocument, type MemoryDocument, type RecentDocument } from './durable.ts'
import type { ResolvedMemoryEmbedding } from './embedding.ts'
import { defaultScope, visible as inScope } from './evolution.ts'
import { emptyPreferences, parsePreferences, type MemoryPreferencesDocument } from './preferences.ts'
import { closeRuntimeDb, createRuntimeVectorCache, MemoryRuntimeDb } from './runtime-db.ts'
import { SemanticIndex } from './semantic.ts'
import { MemoryV3Companion } from './v3-companion.ts'
import { boundRecentNotes } from './store-context.ts'
import { hasExpiredActiveRecord, isSessionSource } from './store-evolution.ts'
import { applyForgetInDocument, applyRememberInDocument, applyRevertWriteInDocument, filterRecentNotesForForgotten, mergeUsage, settleExpiredRecords } from './store-lifecycle.ts'
import { emptyMemories, emptyRecent, lockOptions, RECENT_HARD_BYTES, RECENT_HARD_ITEMS, validateProposalWriteInputs, type RememberWriteOptions, type RevisionObserverHub, type WorkspaceLivenessCoordinator } from './store-policy.ts'
import { hasBm25RelevantPreferenceChanges, hasBm25RelevantRecordChanges, MemoryRecallEngine, resolveStoreLimitsAndEmbedding, selectRecallRecordsFromDocument } from './store-recall.ts'
import { appendOpLogAndSyncCards, computeNextCommitSeq, hasNonUsageMemoryDocumentChanges, loadStaleDiskSyncSnapshot, MemoryUsageTracker, prepareMutationCommitDelta, purgeMatchingCuesForRecords, upgradeLegacyMemoryDocument } from './store-usage.ts'
import { commitMatchedUsageWithPromotion, promoteLegacyMatchedUsageInDocument } from './store-usage-promotion.ts'
import { readCommitHead, reportMemoryUnexpectedFallback, scopeKeyOf, type MemoryOpEntry } from './ops-log.ts'
import type {
  MemoryCategory, MemoryDomain, MemoryId, MemoryIndexEntry, MemoryLimits, MemoryOwnerPlan, MemoryOwnerResult,
  MemoryPreference, MemoryPreferenceUpdate, MemoryProposal, MemoryRecallOutcome, MemoryRecord,
  MemoryRevertResult, MemoryView, MemoryWriteResult, RecentNote,
} from './types.ts'
import { forgetAffected, memoryValidity } from './validity.ts'

/** 跨文件忘记或撤回事务的准备结果载荷。 */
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
  readonly afterPrimaryWrite?: () => Promise<void>
}
interface DocPrefsSnapshot { document: MemoryDocument; preferences: MemoryPreferencesDocument; memStamp: string; prefsStamp: string }

/** 管理 `MemoryStore` 的权威文档状态、并发锁顺序、派生 SQLite/向量索引同步及跨进程磁盘同步。 */
export class StorePersistenceEngine {
  private pending: Promise<void> = Promise.resolve()
  /** `memories.json` 绝对路径。 */
  readonly memoryFile: string
  /** `recent.json` 绝对路径。 */
  readonly recentFile: string
  /** `memory-preferences.json` 绝对路径。 */
  readonly preferencesFile: string
  private readonly docsStamps: DocsDiskStampTracker
  /** 近期要点条目数上限。 */
  readonly maxItems: number
  /** 上下文投影总字节上限。 */
  readonly maxBytes: number
  /** 派生向量语义检索索引。 */
  readonly semanticIndex: SemanticIndex
  /** 派生 SQLite 运行时内核。 */
  readonly runtimeDb: MemoryRuntimeDb
  /** 检索统计与在线效用校准器。 */
  readonly usageTracker = new MemoryUsageTracker()
  /** BM25 与混合召回引擎。 */
  readonly recallEngine = new MemoryRecallEngine()
  /** 当前存储实例标识。 */
  readonly instanceId = `inst_${randomUUID().slice(0, 10)}`
  /** 实时嵌入路由解析器。 */
  readonly resolveEmbeddingFn: () => ResolvedMemoryEmbedding

  /** 当前内存态长期记忆真源快照。 */
  memories: MemoryDocument
  /** 当前内存态近期要点快照。 */
  recent: RecentDocument
  /** 当前内存态排序偏好快照。 */
  preferences: MemoryPreferencesDocument
  /** 按 ID 索引的记忆条目映射。 */
  recordById = new Map<MemoryId, MemoryRecord>()
  /** 按 `factId` 索引的偏好条目映射。 */
  prefByFactId = new Map<string, MemoryPreference>()
  /** 当前单调提交序列号。 */
  commitSeq = 0
  /** SQLite 元表提交序列号水位线。 */
  lastMetaCommitSeq = 0
  /** 模型别名索引修订版本水位线。 */
  lastModelIndexRevision = ''
  /** 检索内容代次计数器。 */
  contentGeneration = 0
  /** 稳定态上下文缓存代次计数器。 */
  stableContextGeneration = 0
  /** 偏好设置代次计数器。 */
  prefsGeneration = 0
  /** Memory 3.0 伴生协调器（情景时间线、墓碑防复活、因果波纹、前瞻触发器）。 */
  readonly v3: MemoryV3Companion

  constructor(private readonly deps: {
    readonly directory: string
    readonly memories: MemoryDocument
    readonly recent: RecentDocument
    readonly preferences: MemoryPreferencesDocument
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
    this.memoryFile = join(deps.directory, 'memories.json'); this.recentFile = join(deps.directory, 'recent.json')
    this.preferencesFile = join(deps.directory, 'memory-preferences.json')
    this.docsStamps = new DocsDiskStampTracker(this.memoryFile, this.recentFile, this.preferencesFile)
    this.memories = deps.memories; this.recent = deps.recent; this.preferences = deps.preferences
    this.runtimeDb = new MemoryRuntimeDb(deps.directory)
    this.v3 = new MemoryV3Companion(deps.directory, { onRevision: () => { this.notifyRevision() } })
    this.semanticIndex = new SemanticIndex(createRuntimeVectorCache(this.runtimeDb, join(deps.directory, 'memory-vectors.sqlite')))
    for (const row of deps.memories.records) {
      if (row.serialNo !== undefined && row.serialNo > this.commitSeq) this.commitSeq = row.serialNo
    }
    this.setMemories(deps.memories)
    this.setPreferences(deps.preferences)
    this.recallEngine.hydrateModelIndex(this.runtimeDb)
    this.usageTracker.hydrateFromRuntimeDb(this.runtimeDb)
    const runtimeConfig = resolveStoreLimitsAndEmbedding(deps.limits, RECENT_HARD_ITEMS, RECENT_HARD_BYTES, deps.resolveEmbedding)
    this.maxItems = runtimeConfig.maxItems
    this.maxBytes = runtimeConfig.maxBytes
    this.resolveEmbeddingFn = runtimeConfig.resolveEmbeddingFn
    this.recent.notes = this.bounded(this.recent.notes)
  }

  /**
   * 从磁盘提交头及 SQLite 派生库初始化启动水位线。
   * @param headCommitSeq - 可选的磁盘提交头序列号。
   */
  hydrateWatermarks(headCommitSeq?: number): void {
    if (headCommitSeq !== undefined && headCommitSeq > this.commitSeq) {
      this.commitSeq = headCommitSeq
    }
    this.lastMetaCommitSeq = this.runtimeDb.getMetaCommitSeq()
    this.lastModelIndexRevision = this.runtimeDb.getModelIndexRevision()
  }

  /** 启动/重载幂等对账：清理主账本已删除记录在情景库、近期要点与线索缓冲中的孤立残留并补录缺失墓碑。 */
  async reconcileForgottenState(): Promise<void> {
    await this.v3.reconcileForgottenRecords(this.memories.records)
    const forgotten = this.memories.records.filter(r => r.status === 'deleted' || r.status === 'invalidated')
    if (forgotten.length === 0) return
    const affected = new Set<MemoryId>(forgotten.map(r => r.id))
    await withFileLock(this.recentFile, async () => {
      const diskRecent = await readDocument(this.recentFile, parseRecent, emptyRecent)
      const bound = (notes: readonly RecentNote[], mem: MemoryDocument) => this.bounded(notes, mem)
      const nextNotes = filterRecentNotesForForgotten(diskRecent.notes, affected, forgotten, this.memories, bound)
      if (!isDeepStrictEqual(diskRecent.notes, nextNotes)) {
        const nextDoc: RecentDocument = { ...diskRecent, notes: nextNotes }
        await writeJsonAtomic(this.recentFile, nextDoc); this.recent = nextDoc; this.docsStamps.mark('recent')
      }
    }, lockOptions())
    await purgeMatchingCuesForRecords(this.deps.cueBuffer, forgotten)
  }

  /**
   * 替换当前内存记忆真源并重建 ID 索引表。
   * @param next - 新读取或提交的记忆文档。
   */
  setMemories(next: MemoryDocument, stamp?: string): void {
    this.memories = next
    const nextMap = new Map<MemoryId, MemoryRecord>()
    for (const row of next.records) nextMap.set(row.id, row)
    this.recordById = nextMap
    if (stamp !== undefined) this.docsStamps.mark('memory', stamp)
  }

  /**
   * 替换当前内存偏好文档并重建 `factId` 索引表。
   * @param next - 新读取或提交的偏好文档。
   */
  setPreferences(next: MemoryPreferencesDocument, stamp?: string): void {
    this.preferences = next
    if (stamp !== undefined) this.docsStamps.mark('prefs', stamp)
    if (next.items.length === 0) {
      if (this.prefByFactId.size > 0) this.prefByFactId.clear()
      return
    }
    const nextMap = new Map<string, MemoryPreference>()
    for (const item of next.items) nextMap.set(item.factId, item)
    this.prefByFactId = nextMap
  }

  /**
   * 递增修订版本号并通知所有挂起监听者。
   */
  notifyRevision(): void {
    this.deps.revisionHub.notify()
  }

  /**
   * 触发包含 BM25 索引失效在内的全量内容变更通知。
   */
  changed(): void {
    this.recallEngine.onContentChanged(this.memories)
    this.contentGeneration += 1
    this.stableContextGeneration += 1
    this.prefsGeneration += 1
    this.notifyRevision()
  }

  /**
   * 保留 BM25 视图缓存仅刷新修订号（可选失效稳定上下文缓存）。
   * @param invalidateStableContext - 是否递增稳定态上下文代次。
   */
  changedPreservingBm25(invalidateStableContext: boolean): void {
    if (invalidateStableContext) {
      this.stableContextGeneration += 1
    }
    this.notifyRevision()
  }

  /**
   * 通知修订版本号递增并触发线索变更回调。
   */
  notifyCueChanged(): void {
    this.notifyRevision()
    this.deps.onCueChanged?.()
  }

  /**
   * 按产品及实例配置的硬上限裁剪近期要点列表。
   * @param notes - 待裁剪近期要点数组。
   * @param memories - 用于过滤失效引用的记忆文档（默认当前快照）。
   * @returns 满足条数和字节预算的近期要点列表。
   */
  bounded(notes: readonly RecentNote[], memories = this.memories): RecentNote[] {
    return boundRecentNotes(notes, memories, this.maxItems, this.maxBytes)
  }

  /**
   * 将异步写操作串行排入单实例任务队列。
   * @param run - 待串行执行的任务函数。
   * @param signal - 可选取消信号。
   * @returns 任务返回值。
   */
  serialize<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const operation = this.pending.then(() => { signal?.throwIfAborted(); return run() })
    // 尾链只隔离先前失败；原 operation 的拒绝仍返回给调用者。
    this.pending = operation.then(() => {}, () => {})
    return operation
  }

  /** 从派生 SQLite、召回缓存与效用追踪器清理已删除/污染的卡片，并可选推进 SQLite 元水位线。 */
  purgeDerivedCards(ids: readonly MemoryId[], commitSeq?: number): void {
    if (ids.length === 0 && commitSeq === undefined) return
    this.runtimeDb.purgeCards(ids, commitSeq)
    if (ids.length === 0) return
    this.recallEngine.purgeCardIds(ids); this.usageTracker.purgeIds(ids)
    const nextRev = this.runtimeDb.tryGetModelIndexRevision(false)
    if (nextRev !== undefined) this.lastModelIndexRevision = nextRev
  }

  /** 在版本级因果回滚完成后同步恢复记录并更新 SQLite 元水位线。 */
  syncAfterCausalRollback(contaminatedIds: readonly MemoryId[], restored: readonly MemoryRecord[]): void {
    this.purgeDerivedCards([...contaminatedIds], this.commitSeq)
    if (restored.length > 0) this.runtimeDb.syncRecords(restored, this.commitSeq)
    this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
  }

  /**
   * 批量写入模型展开的双语别名/标签索引并同步更新版本号。
   * @param entries - 待写入的别名索引条目数组。
   */
  applyModelIndexEntries(entries: readonly MemoryIndexEntry[]): void {
    const nextRevision = this.recallEngine.applyModelIndexEntries(this.runtimeDb, this.memories, this.commitSeq, entries)
    if (nextRevision !== undefined) {
      this.lastModelIndexRevision = nextRevision
      this.contentGeneration += 1
    }
  }

  private syncRevisionAfterRead(
    prevMemories: MemoryDocument,
    nextMemories: MemoryDocument,
    prevPreferences: MemoryPreferencesDocument = this.preferences,
    nextPreferences: MemoryPreferencesDocument = this.preferences,
    extraBm25Changed = false,
    onlyWhenNonUsageChanged = false,
  ): void {
    const bm25Changed = extraBm25Changed
      || hasBm25RelevantRecordChanges(prevMemories, nextMemories)
      || hasBm25RelevantPreferenceChanges(prevPreferences, nextPreferences)
    if (bm25Changed) { this.changed(); return }
    const nonUsageChanged = hasNonUsageMemoryDocumentChanges(prevMemories, nextMemories)
    if (!onlyWhenNonUsageChanged || nonUsageChanged) this.changedPreservingBm25(nonUsageChanged)
  }

  private async readMemoryAndPrefs(): Promise<DocPrefsSnapshot> {
    const memStamp = readFileDiskStamp(this.memoryFile)
    const document = await readDocument(this.memoryFile, parseMemories, emptyMemories)
    const prefsStamp = readFileDiskStamp(this.preferencesFile)
    const preferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
    return { document, preferences, memStamp, prefsStamp }
  }
  private async writeUpgradedMemories(document: MemoryDocument, signal?: AbortSignal): Promise<void> {
    await upgradeLegacyMemoryDocument(this.memoryFile, document); signal?.throwIfAborted()
    await writeJsonAtomic(this.memoryFile, parseMemories(document)); this.setMemories(document); this.docsStamps.mark('memory')
  }

  private withLockedMemory<T>(
    signal: AbortSignal | undefined,
    fn: (ctx: {
      readonly prevMemories: MemoryDocument
      readonly prevPreferences: MemoryPreferencesDocument
    }) => Promise<T>,
  ): Promise<T> {
    return this.serialize(
      () => withFileLock(
        this.memoryFile,
        () => fn({ prevMemories: this.memories, prevPreferences: this.preferences }),
        lockOptions(signal),
      ),
      signal,
    )
  }

  private withDualLocked<T>(
    secondFile: string,
    signal: AbortSignal | undefined,
    fn: (ctx: {
      readonly prevMemories: MemoryDocument
      readonly prevPreferences: MemoryPreferencesDocument
    }) => Promise<T>,
  ): Promise<T> {
    return this.withLockedMemory(signal, ctx => withFileLock(secondFile, () => fn(ctx), lockOptions(signal)))
  }

  /** 仅在派生表存在未回写统计时持锁将使用统计批量持久化至 `memories.json`。 */
  async flushDirtyUsageStats(signal?: AbortSignal): Promise<number> {
    if (!this.usageTracker.hasDirtyUsage()) return 0
    return this.withLockedMemory(signal, async ({ prevMemories }) => {
      if (!this.usageTracker.hasDirtyUsage()) return 0
      const document = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      signal?.throwIfAborted()
      const plan = this.usageTracker.prepareDirtyUsageFlush(document, this.runtimeDb)
      if (plan.flushed > 0) {
        await this.writeUpgradedMemories(document, signal)
        if (hasBm25RelevantRecordChanges(prevMemories, document)) {
          this.changed()
        } else if (hasNonUsageMemoryDocumentChanges(prevMemories, document)) {
          this.stableContextGeneration += 1
        }
      }
      this.usageTracker.finishDirtyUsageFlush(plan)
      return plan.flushed
    })
  }

  /** 提交到期记忆结算的 op-log 与明文卡片更新。 */
  async commitExpiredOpLogAndCards(document: MemoryDocument, settled: ReadonlySet<MemoryId>): Promise<void> {
    const settledIds = [...settled]
    const diskHead = await readCommitHead(this.deps.directory)
    const nextCommitSeq = computeNextCommitSeq(this.commitSeq, document, diskHead)
    this.purgeDerivedCards(settledIds, nextCommitSeq)
    let firstSettled: MemoryRecord | undefined
    for (const id of settled) {
      const candidate = this.recordById.get(id)
      if (candidate !== undefined) {
        firstSettled = candidate
        break
      }
    }
    firstSettled ??= document.records.find(r => settled.has(r.id))
    const committedSeq = await appendOpLogAndSyncCards({
      directory: this.deps.directory,
      instanceId: this.instanceId,
      records: document.records,
      changedCardIds: settled,
      workspaceAnchors: this.deps.liveness.workspaceAnchors,
      opEntry: {
        commitSeq: nextCommitSeq,
        txId: `tx_${randomUUID().slice(0, 12)}`,
        op: 'EXPIRE',
        scopeKey: firstSettled ? scopeKeyOf(firstSettled.scope) : 'global',
        recordIds: settledIds,
        replacesVersionIds: [],
        derivedFromVersionIds: [],
        summary: `到期结算 ${String(settled.size)} 条记忆`,
      },
    })
    this.commitSeq = Math.max(this.commitSeq, committedSeq)
    this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
  }

  private syncBm25IfChanged(
    prevMemories: MemoryDocument, nextMemories: MemoryDocument,
    prevPreferences: MemoryPreferencesDocument, nextPreferences: MemoryPreferencesDocument,
  ): void {
    if (hasBm25RelevantRecordChanges(prevMemories, nextMemories) || hasBm25RelevantPreferenceChanges(prevPreferences, nextPreferences)) {
      this.changed()
    }
  }

  private async finalizeExpiredMemoriesWrite(
    document: MemoryDocument, settled: ReadonlySet<MemoryId>, signal?: AbortSignal,
  ): Promise<void> {
    await this.writeUpgradedMemories(document, signal)
    for (const id of settled) this.semanticIndex.invalidate(id)
    if (settled.size > 0) await this.commitExpiredOpLogAndCards(document, settled)
  }

  /** 读取持久与会话策略的组合代次序号。 */
  get policyEpoch(): number { return (this.deps.getSessionPolicyEpoch?.() ?? 0) + this.budgetLedger().getPolicyEpoch() }
  private budgetLedger() { return getOrCreateStoreBudgetLedger(this.deps.directory) }

  /** 持单文件锁原子修改 `memories.json`、增量同步 SQLite/向量缓存、追加 op-log 并刷新明文卡片。 */
  mutate<T>(
    change: (document: MemoryDocument) => T,
    signal?: AbortSignal,
    beforeCommit?: () => void,
    opOverride?: MemoryOpEntry['op'],
    options?: { readonly mutatesRecords?: boolean; readonly writeGate?: WriteGateSnapshot },
  ): Promise<T> {
    return this.withLockedMemory(signal, async ({ prevMemories, prevPreferences }) => {
      const { document: next, preferences: nextPreferences, memStamp, prefsStamp } = await this.readMemoryAndPrefs()
      if (options?.writeGate) await checkWriteGate(options.writeGate, this.deps.directory, this.commitSeq, next, this.policyEpoch)
      signal?.throwIfAborted()
      const mutatesRecords = options?.mutatesRecords !== false
      const beforeFormat = next.format, beforeCautious = next.cautious
      const beforeDrafts = next.drafts.map(d => ({ ...d }))
      const beforeRecords = mutatesRecords ? next.records.map(r => ({ ...r })) : next.records
      const beforeApprovals = [...next.approvals], beforeEvolutions = [...next.evolutions]
      const result = change(next)
      signal?.throwIfAborted()
      const unchanged = next.format === beforeFormat && next.cautious === beforeCautious
        && next.drafts.length === beforeDrafts.length && next.records.length === beforeRecords.length
        && next.approvals.length === beforeApprovals.length && next.evolutions.length === beforeEvolutions.length
        && next.drafts.every((d, idx) => isDeepStrictEqual(d, beforeDrafts[idx]))
        && (mutatesRecords
          ? next.records.every((r, idx) => isDeepStrictEqual(r, beforeRecords[idx]))
          : next.records.every((r, idx) => r === beforeRecords[idx]))
        && next.approvals.every((a, idx) => a === beforeApprovals[idx] || isDeepStrictEqual(a, beforeApprovals[idx]))
        && next.evolutions.every((e, idx) => e === beforeEvolutions[idx] || isDeepStrictEqual(e, beforeEvolutions[idx]))
      if (unchanged) {
        beforeCommit?.()
        this.setMemories(next, memStamp); this.setPreferences(nextPreferences, prefsStamp)
        this.syncBm25IfChanged(prevMemories, next, prevPreferences, nextPreferences)
        return structuredClone(result)
      }
      await upgradeLegacyMemoryDocument(this.memoryFile, next)
      signal?.throwIfAborted()
      beforeCommit?.()
      const diskHead = await readCommitHead(this.deps.directory)
      const delta = prepareMutationCommitDelta({
        before: { records: beforeRecords },
        next,
        currentCommitSeq: this.commitSeq,
        diskHead,
        runtimeDb: this.runtimeDb,
        usageTracker: this.usageTracker,
        anchorLabelForScope: scope => this.deps.liveness.anchorLabelForScope(scope),
      })
      await writeJsonAtomic(this.memoryFile, parseMemories(next))
      this.setMemories(next); this.docsStamps.mark('memory')
      this.usageTracker.syncAfterDocumentWrite(this.runtimeDb, next.records, delta.flushedSnapshots)
      const nextIds = new Set<string>(next.records.map(row => row.id))
      for (const row of delta.changedRecords) this.semanticIndex.invalidate(row.id)
      for (const id of delta.beforeById.keys()) {
        if (!nextIds.has(id)) this.semanticIndex.invalidate(id)
      }
      if (delta.changedRecords.length > 0) {
        const primary = delta.newActiveRecords[0] ?? delta.changedRecords[0]
        const syncDb = (committedSeq: number): void => {
          const prevSeq = this.commitSeq; this.commitSeq = Math.max(this.commitSeq, committedSeq)
          if (!this.runtimeDb.syncRecords(this.runtimeDb.needsRebuild(prevSeq) ? next.records : delta.changedRecords, this.commitSeq)) reportMemoryUnexpectedFallback('store mutate syncRecords failed', this.runtimeDb.getLastPersistenceError()?.message ?? 'syncRecords returned false')
          this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
          this.lastModelIndexRevision = this.runtimeDb.getModelIndexRevision()
        }
        if (primary !== undefined) {
          await appendOpLogAndSyncCards({
            directory: this.deps.directory,
            instanceId: this.instanceId,
            records: next.records,
            changedCardIds: new Set(delta.changedRecords.map(r => r.id)),
            workspaceAnchors: this.deps.liveness.workspaceAnchors,
            beforeSyncCards: syncDb,
            opEntry: {
              commitSeq: delta.nextCommitSeq,
              txId: delta.txId,
              op: opOverride ?? (delta.replacedOldIds.length > 1 ? 'MERGE' : delta.replacedOldIds.length === 1 ? 'SUPERSEDE' : 'CREATE'),
              scopeKey: scopeKeyOf(primary.scope),
              recordIds: delta.changedRecords.map(r => r.id),
              replacesVersionIds: delta.replacedOldIds,
              derivedFromVersionIds: delta.derivedIds,
              summary: primary.text.slice(0, 160),
              ...pickDefined({
                sessionId: isSessionSource(primary.source) ? primary.source.sessionId : undefined,
                slotKey: primary.slotKey,
                trustTier: primary.trustTier,
              }),
            },
          })
        } else {
          syncDb(delta.nextCommitSeq)
        }
      }
      this.setPreferences(nextPreferences, prefsStamp); this.syncRevisionAfterRead(prevMemories, next, prevPreferences, nextPreferences)
      return structuredClone(result)
    })
  }

  /** 按 `memoryFile -> recentFile` 严格锁顺序原子更新 `recent.json` 并按预算裁剪。 */
  mutateRecent<T>(change: (document: RecentDocument) => T, signal?: AbortSignal): Promise<T> {
    return this.withDualLocked(this.recentFile, signal, async ({ prevMemories, prevPreferences }) => {
      const { document: memories, preferences, memStamp, prefsStamp } = await this.readMemoryAndPrefs()
      const next = await readDocument(this.recentFile, parseRecent, emptyRecent)
      signal?.throwIfAborted()
      this.setMemories(memories, memStamp)
      this.syncRevisionAfterRead(prevMemories, memories, prevPreferences, prevPreferences, false, true)
      const result = change(next)
      next.notes = this.bounded(next.notes, memories)
      signal?.throwIfAborted()
      await writeJsonAtomic(this.recentFile, next)
      this.recent = next; this.docsStamps.mark('recent'); this.setPreferences(preferences, prefsStamp)
      this.syncRevisionAfterRead(memories, memories, prevPreferences, preferences)
      return structuredClone(result)
    })
  }

  /** 原子切换谨慎模式标记。 */
  setCautious(enabled: boolean, signal?: AbortSignal): Promise<void> {
    return this.withLockedMemory(signal, async ({ prevMemories, prevPreferences }) => {
      const { document: next, preferences: nextPreferences, memStamp, prefsStamp } = await this.readMemoryAndPrefs()
      signal?.throwIfAborted()
      if (next.cautious === enabled) {
        this.setMemories(next, memStamp); this.setPreferences(nextPreferences, prefsStamp)
        this.syncBm25IfChanged(prevMemories, next, prevPreferences, nextPreferences)
        return
      }
      next.cautious = enabled
      await this.writeUpgradedMemories(next, signal)
      this.setPreferences(nextPreferences, prefsStamp); this.syncRevisionAfterRead(prevMemories, next, prevPreferences, nextPreferences)
    })
  }

  /** 持锁结算文档内全部到期记录并提交 op-log/卡片更新。 */
  settleExpirations(verifyScope: () => void, signal?: AbortSignal): Promise<void> {
    verifyScope()
    if (!hasExpiredActiveRecord(this.memories)) return Promise.resolve()
    return this.withLockedMemory(signal, async ({ prevMemories, prevPreferences }) => {
      const { document: next, preferences: nextPreferences, memStamp, prefsStamp } = await this.readMemoryAndPrefs()
      signal?.throwIfAborted(); verifyScope()
      const settled = settleExpiredRecords(next)
      if (settled.size === 0) {
        this.setMemories(next, memStamp); this.setPreferences(nextPreferences, prefsStamp)
        this.syncRevisionAfterRead(prevMemories, next, prevPreferences, nextPreferences, false, true)
        return
      }
      await this.finalizeExpiredMemoriesWrite(next, settled, signal)
      this.setPreferences(nextPreferences, prefsStamp); this.changed()
    })
  }

  /** 在遗留格式或存在待结算到期项时持锁同步 `memories.json` 的检索使用统计。 */
  commitLegacyUsageWrite(
    selectRecords: (document: MemoryDocument) => { readonly matched: MemoryRecord[]; readonly settled: ReadonlySet<MemoryId> },
    signal?: AbortSignal,
    nowIso?: string,
    options?: { readonly skipShortTermPromotion?: boolean },
  ): Promise<MemoryRecord[]> {
    return this.withLockedMemory(signal, async ({ prevMemories, prevPreferences }) => {
      const { document, preferences, memStamp, prefsStamp } = await this.readMemoryAndPrefs()
      const prefsBm25Changed = !isDeepStrictEqual(prevPreferences, preferences)
        && hasBm25RelevantPreferenceChanges(prevPreferences, preferences)
      const applyPrefs = () => { if (!isDeepStrictEqual(prevPreferences, preferences)) this.setPreferences(preferences, prefsStamp); else this.docsStamps.mark('prefs', prefsStamp) }
      signal?.throwIfAborted()
      const { matched, settled } = selectRecords(document)
      if (settled.size === 0 && matched.length === 0) {
        this.setMemories(document, memStamp); applyPrefs()
        this.syncRevisionAfterRead(prevMemories, document, prevPreferences, preferences, prefsBm25Changed, true)
        return []
      }
      const promotedCount = promoteLegacyMatchedUsageInDocument(document, matched, nowIso, {
        ...pickDefined({ skipShortTermPromotion: options?.skipShortTermPromotion }),
        utilityScoreOf: id => this.usageTracker.utilityScoreOf(id),
      })
      this.usageTracker.applyDerivedUsageInPlace(document)
      await this.finalizeExpiredMemoriesWrite(document, settled, signal)
      this.usageTracker.syncAfterMatchedUsageWrite(this.runtimeDb, matched, nowIso)
      const revisionDirty = settled.size > 0 || prefsBm25Changed || promotedCount > 0
      applyPrefs(); this.syncRevisionAfterRead(prevMemories, document, prevPreferences, preferences, revisionDirty)
      return matched.map(row => this.usageTracker.overlayUsage(row))
    })
  }

  /**
   * 按 `memoryFile -> recentFile` 双锁原子执行忘记、撤回写入或 Owner 遗忘计划：
   * 先原子提交权威真源 `memories.json`，再更新 `recent.json`、清理匹配线索并追加 op-log。
   * @param prepare - 持双锁读取最新文档后构造提交计划的回调。
   * @param signal - 排队与取消信号。
   * @returns 提交计划里的返回值克隆体。
   */
  runDualDocCommit<T>(
    prepare: (context: {
      readonly document: MemoryDocument
      readonly recent: RecentDocument
      readonly nextCommitSeqFor: (doc: MemoryDocument) => Promise<number>
    }) => Promise<DualDocCommitPlan<T>>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.withDualLocked(this.recentFile, signal, async () => {
      const document = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      const prefsStamp = readFileDiskStamp(this.preferencesFile)
      const preferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      const recent = await readDocument(this.recentFile, parseRecent, emptyRecent)
      signal?.throwIfAborted()
      const plan = await prepare({
        document,
        recent,
        nextCommitSeqFor: async (doc: MemoryDocument) =>
          computeNextCommitSeq(this.commitSeq, doc, await readCommitHead(this.deps.directory)),
      })
      signal?.throwIfAborted()
      await upgradeLegacyMemoryDocument(this.memoryFile, plan.document)
      signal?.throwIfAborted()
      plan.beforeWrite?.()
      await writeJsonAtomic(this.memoryFile, plan.document)
      this.setMemories(plan.document); this.docsStamps.mark('memory')
      for (const id of plan.invalidatedIds) this.semanticIndex.invalidate(id)
      this.purgeDerivedCards([...plan.invalidatedIds], plan.nextCommitSeq)
      if (plan.restoredToSync !== undefined && plan.restoredToSync.length > 0) {
        this.runtimeDb.syncRecords(plan.restoredToSync, plan.nextCommitSeq)
      }
      try {
        if (plan.shouldWriteRecent) {
          await writeJsonAtomic(this.recentFile, plan.recent)
          this.recent = plan.recent; this.docsStamps.mark('recent')
        }
        await purgeMatchingCuesForRecords(this.deps.cueBuffer, plan.purgeCueRows)
        if (plan.afterPrimaryWrite !== undefined) await plan.afterPrimaryWrite()
        const committedSeq = await appendOpLogAndSyncCards({
          directory: this.deps.directory,
          instanceId: this.instanceId,
          records: plan.document.records,
          changedCardIds: plan.changedCardIds,
          workspaceAnchors: this.deps.liveness.workspaceAnchors,
          opEntry: plan.opEntry,
        })
        this.commitSeq = Math.max(this.commitSeq, committedSeq)
        this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
      } finally {
        this.setPreferences(preferences, prefsStamp); this.changed()
        this.deps.onMemoryChanged?.(plan.changeEvent)
      }
      return structuredClone(plan.result)
    })
  }

  /**
   * 持 `memoryFile -> preferencesFile` 双锁原子更新单条事实的置顶与重要度配置。
   * @param params - 目标条目 ID、更新值、CAS 期望值、信号及可选视图可见性校验。
   * @returns 已落盘的偏好条目副本。
   */
  commitOwnerPreference(params: {
    readonly id: MemoryId
    readonly update: MemoryPreferenceUpdate
    readonly expected: MemoryPreference | null
    readonly signal: AbortSignal
    readonly assertVisible?: (record: MemoryRecord) => void
  }): Promise<MemoryPreference> {
    const { id, update, expected, signal, assertVisible } = params
    return this.withDualLocked(this.preferencesFile, signal, async ({ prevMemories, prevPreferences }) => {
      const memStamp = readFileDiskStamp(this.memoryFile), memories = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      const active = memoryValidity(memories)
      const record = memories.records.find(item => item.id === id && active(item.id))
      if (record === undefined) throw new Error('memory: 事实已失效或不存在。')
      assertVisible?.(record)
      const document = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      const index = document.items.findIndex(item => item.factId === record.factId)
      const current = document.items[index] ?? null
      if (!isDeepStrictEqual(current, expected)) throw new Error('memory: 排序设置已变化，请刷新后重试。')
      const next: MemoryPreference = {
        factId: record.factId,
        pinned: update.pinned ?? current?.pinned ?? false,
        importance: update.importance ?? current?.importance ?? 0,
        updatedAt: new Date().toISOString(),
      }
      const preferenceChanged = (current?.pinned ?? false) !== next.pinned || (current?.importance ?? 0) !== next.importance
      signal.throwIfAborted()
      if (index < 0) document.items.push(next)
      else document.items[index] = next
      await writeJsonAtomic(this.preferencesFile, document)
      this.setPreferences(document); this.docsStamps.mark('prefs'); this.setMemories(memories, memStamp)
      this.syncRevisionAfterRead(prevMemories, memories, prevPreferences, document, preferenceChanged)
      if (preferenceChanged) this.deps.onMemoryUpdated?.({ kind: 'preference' })
      return structuredClone(next)
    })
  }

  /**
   * 跨进程权威水位线检查并在磁盘领先时纳入序列化队列刷新本实例内存视图。
   * @param options - 可选只读控制选项（`readOnly: true` 绝不触盘删除向量缓存）。
   * @returns 若本次从磁盘同步了更新快照则返回 `true`。
   */
  async syncIfStaleOnDisk(options?: { readonly readOnly?: boolean }): Promise<boolean> {
    const readOnly = options?.readOnly === true
    const headProbe = await readCommitHead(this.deps.directory)
    const dbSeqProbe = this.runtimeDb.tryGetMetaCommitSeq(!readOnly)
    const modelRevProbe = this.runtimeDb.tryGetModelIndexRevision(!readOnly)
    if (
      !(headProbe !== undefined && headProbe.commitSeq > this.commitSeq)
      && !(dbSeqProbe !== undefined && dbSeqProbe > this.lastMetaCommitSeq)
      && !(modelRevProbe !== undefined && modelRevProbe !== this.lastModelIndexRevision)
      && !this.docsStamps.hasStale()
    ) {
      return false
    }
    return this.serialize(async () => {
      const freshStamps = this.docsStamps.read()
      const outcome = await loadStaleDiskSyncSnapshot({
        directory: this.deps.directory, memoryFile: this.memoryFile, preferencesFile: this.preferencesFile, recentFile: this.recentFile,
        readOnly, docsStale: this.docsStamps.hasStale(freshStamps), currentMemories: this.memories,
        commitSeq: this.commitSeq, lastMetaCommitSeq: this.lastMetaCommitSeq, lastModelIndexRevision: this.lastModelIndexRevision,
        runtimeDb: this.runtimeDb, semanticIndex: this.semanticIndex, usageTracker: this.usageTracker,
        reloadModelIndex: allowCreate => this.recallEngine.reloadModelIndexFromDb(this.runtimeDb, allowCreate),
        boundNotes: (notes, mem) => this.bounded(notes, mem), emptyMemories, emptyRecent,
      })
      if (!outcome.synced) return false
      if (outcome.memories !== undefined || outcome.preferences !== undefined || outcome.recent !== undefined) {
        this.docsStamps.apply(freshStamps)
      }
      const prevMemories = this.memories
      const prevPreferences = this.preferences
      if (outcome.memories !== undefined) {
        this.setMemories(outcome.memories)
        if (readOnly) this.v3.trackForgottenRecords(outcome.memories.records)
        else await this.v3.reconcileForgottenRecords(outcome.memories.records)
      }
      if (outcome.preferences !== undefined) this.setPreferences(outcome.preferences)
      if (outcome.recent !== undefined) this.recent = outcome.recent
      this.commitSeq = outcome.commitSeq
      this.lastMetaCommitSeq = outcome.lastMetaCommitSeq
      this.lastModelIndexRevision = outcome.lastModelIndexRevision
      const bm25NeedsInvalidation = outcome.modelIndexChanged
        || (outcome.memories !== undefined && hasBm25RelevantRecordChanges(prevMemories, outcome.memories))
        || (outcome.preferences !== undefined && hasBm25RelevantPreferenceChanges(prevPreferences, outcome.preferences))
      if (bm25NeedsInvalidation) {
        this.changed()
      } else {
        this.changedPreservingBm25(true)
      }
      return true
    })
  }

  /**
   * 等待串行事务队列及外部关联异步操作排空。
   * @param extraPromises - 来自线索缓冲和子代理结算器的挂起任务列表。
   */
  async idle(extraPromises: readonly Promise<unknown>[]): Promise<void> {
    await Promise.allSettled([this.pending, ...extraPromises])
  }

  /**
   * 释放内存索引与 SQLite 连接池句柄。
   */
  close(): void {
    closeStoreBudgetLedger(this.deps.directory); this.recallEngine.clearAll(); this.usageTracker.clear(); this.deps.liveness.clear()
    this.semanticIndex.close(); this.runtimeDb.close(); closeRuntimeDb(this.deps.directory); this.v3.close()
  }

  /** 执行 `MemoryStore.remember` 的完整校验、加锁突变提交与通知触发。 */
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
    if (
      options.allowTombstoneResurrection !== true
      && input.source.kind !== 'owner-ui'
      && this.v3.isTombstoned(input.text, scope, {
        sessionId: String(resolvedView.sessionId),
        ...(resolvedView.workspaceId !== undefined ? { workspaceId: String(resolvedView.workspaceId) } : {}),
      })
    ) {
      return Promise.reject(new Error('memory: 该内容命中遗忘墓碑，禁止自动或隐式重建。'))
    }
    const workspaceRoot = this.deps.liveness.resolveRoot(
      scope.kind === 'workspace' ? scope.workspaceId : resolvedView.workspaceId,
    )
    validateProposalWriteInputs({ input, ...pickDefined({ verifiedSourceText: options.verifiedSourceText, workspaceRoot }) })
    if (
      input.expiresAt !== undefined
      && (!Number.isFinite(Date.parse(input.expiresAt)) || new Date(input.expiresAt).toISOString() !== input.expiresAt)
    ) {
      return Promise.reject(new Error('memory: expiresAt must be a strict ISO timestamp'))
    }
    const { outcome, evolved, affectedIds } = await this.mutate((document) => {
      const evolutionsBefore = document.evolutions.length
      const written = applyRememberInDocument({
        document, input, scope, resolvedView: resolveView(resolvedView), options,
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
        const byId = new Map(this.memories.records.map(r => [r.id, r] as const))
        const oldRows = affectedIds.map(id => byId.get(id)).filter((r): r is MemoryRecord => r !== undefined)
        this.v3.onRecordsCommitted([outcome.record], oldRows, this.memories.records.filter(r => r.status === 'active'), resolvedView)
      }
      if (evolved || input.replaces !== undefined || input.merge !== undefined) {
        this.deps.onMemoryChanged?.({ kind: 'correct', ...pickDefined({ affectedIds: affectedIds.length > 0 ? affectedIds : undefined }) })
      } else {
        this.deps.onMemoryUpdated?.({ kind: 'remember' })
      }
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
    const domain = options?.domain
    const topic = normalizeTopicFilter(options?.topic)
    signal?.throwIfAborted()
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('memory: search limit must be 1–20')
    const resolvedView = resolveView(view)
    if (query.trim() === '') {
      return { mode: 'keyword', reason: 'empty-query', records: [], embedded: 0, missing: 0, complete: true }
    }
    const readOnly = options?.readOnly === true
    if (options?.skipSyncProbe !== true) {
      await this.syncIfStaleOnDisk({ readOnly }).catch(() => false)
    }
    if (!readOnly && hasExpiredActiveRecord(this.memories)) {
      await this.settleExpirations(() => { resolveView(resolvedView) }, signal)
    }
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

    const needsLegacyUpgradeOrExpiry = !readOnly && (this.memories.format < 2 || hasExpiredActiveRecord(this.memories))
    let updated: MemoryRecord[]
    if (!needsLegacyUpgradeOrExpiry) {
      const matched = selectRecallRecordsFromDocument({
        document: this.memories, selectedIds: selection.selectedIds, currentView: resolveView(view), limit,
        updateUsageInPlace: false, usageTracker: this.usageTracker, byId: this.recordById, ...pickDefined({ category, domain, topic }),
      })
      if (readOnly || matched.length === 0) {
        updated = matched
      } else {
        updated = await commitMatchedUsageWithPromotion({
          matched, nowIso: new Date(Date.now()).toISOString(), usageTracker: this.usageTracker, runtimeDb: this.runtimeDb,
          mutate: (fn, sig) => this.mutate(fn, sig), notifyRevision: () => { this.notifyRevision() },
          fallbackLabel: 'executeRecallDetailed auto-promote fallback', ...pickDefined({ signal }),
        })
      }
    } else {
      updated = await this.commitLegacyUsageWrite((document) => {
        const settled = settleExpiredRecords(document)
        const matched = selectRecallRecordsFromDocument({
          document, selectedIds: selection.selectedIds, currentView: resolveView(view), limit,
          updateUsageInPlace: true, usageTracker: this.usageTracker, ...pickDefined({ category, domain, topic }),
        })
        return { matched, settled }
      }, signal)
    }

    return {
      mode: selection.mode, ...pickDefined({ reason: selection.reason }), records: updated,
      embedded: selection.embedded, missing: selection.missing, complete: selection.complete,
    }
  }

  /** 原子执行 `revertWrite` 双文件撤回写入。 */
  async executeRevertWrite(id: MemoryId, resolvedView: MemoryView, signal?: AbortSignal): Promise<MemoryRevertResult> {
    const res = await this.runDualDocCommit(async ({ document, recent, nextCommitSeqFor }) => {
      const beforeRecent = structuredClone(recent)
      const { result, invalidatedVectorIds, nextRecentNotes } = applyRevertWriteInDocument({
        document, recentNotes: recent.notes, id, resolvedView, boundNotes: (notes, memories) => this.bounded(notes, memories),
      })
      recent.notes = nextRecentNotes
      const nextCommitSeq = await nextCommitSeqFor(document)
      const txId = `tx_${randomUUID().slice(0, 12)}`
      const docRecordById = new Map(document.records.map(r => [r.id, r]))
      for (const restoredRow of result.restored) {
        const liveRow = docRecordById.get(restoredRow.id)
        if (liveRow !== undefined) {
          liveRow.serialNo = nextCommitSeq; liveRow.txId = txId
          restoredRow.serialNo = nextCommitSeq; restoredRow.txId = txId
        }
      }
      const revertedRows = result.affectedIds.flatMap((id) => { const r = docRecordById.get(id); return r === undefined ? [] : [r] })
      const changedIds = [...result.affectedIds, ...result.restored.map(r => r.id)]
      return {
        document, recent, shouldWriteRecent: !isDeepStrictEqual(beforeRecent, recent),
        invalidatedIds: [...invalidatedVectorIds] as MemoryId[], purgeCueRows: revertedRows,
        changedCardIds: new Set(changedIds), restoredToSync: result.restored, nextCommitSeq, txId,
        opEntry: {
          commitSeq: nextCommitSeq, txId, op: 'REVERT', scopeKey: revertedRows[0] ? scopeKeyOf(revertedRows[0].scope) : 'global',
          recordIds: changedIds, replacesVersionIds: [], derivedFromVersionIds: [], summary: `撤回写入 ${String(result.affectedIds.length)} 条记忆`,
        },
        changeEvent: { kind: 'revert', affectedIds: [...result.affectedIds] }, result, beforeWrite: () => { this.budgetLedger().bumpPolicyEpoch() }, ...(result.kind === 'forget' && revertedRows.length > 0 ? { afterPrimaryWrite: () => this.v3.recordForget(revertedRows, 'revert-forget', resolvedView) } : {}),
      }
    }, signal)
    this.v3.recordEvolutionMutation({ restoredOrAdded: res.restored, retiredIds: res.affectedIds, allActiveRecords: this.memories.records.filter(r => r.status === 'active'), view: resolvedView })
    return res
  }

  private async buildForgetPlan<T>(params: {
    readonly document: MemoryDocument
    readonly recent: RecentDocument
    readonly nextCommitSeqFor: (doc: MemoryDocument) => Promise<number>
    readonly affected: ReadonlySet<MemoryId>
    readonly forgotten: readonly MemoryRecord[]
    readonly summary: string
    readonly result: T
    readonly beforeWrite?: () => void
    readonly afterPrimaryWrite?: () => Promise<void>
  }): Promise<DualDocCommitPlan<T>> {
    const nextCommitSeq = await params.nextCommitSeqFor(params.document), txId = `tx_${randomUUID().slice(0, 12)}`
    return {
      document: params.document, recent: params.recent, shouldWriteRecent: true, invalidatedIds: [...params.affected],
      purgeCueRows: params.forgotten, changedCardIds: params.affected, nextCommitSeq, txId,
      opEntry: { commitSeq: nextCommitSeq, txId, op: 'FORGET', scopeKey: params.forgotten[0] ? scopeKeyOf(params.forgotten[0].scope) : 'global', recordIds: [...params.affected], replacesVersionIds: [], derivedFromVersionIds: [], summary: params.summary },
      changeEvent: { kind: 'forget', affectedIds: [...params.affected] }, result: params.result,
      ...pickDefined({ beforeWrite: params.beforeWrite, afterPrimaryWrite: params.afterPrimaryWrite }),
    }
  }

  async executeForget(params: {
    readonly ids: readonly MemoryId[]
    readonly signal?: AbortSignal
    readonly expected?: readonly MemoryRecord[]
    readonly resolvedView?: MemoryView
  }): Promise<void> {
    await this.runDualDocCommit(async ({ document, recent, nextCommitSeqFor }) => {
      const { affected, forgotten, nextRecentNotes } = applyForgetInDocument({
        document,
        recentNotes: recent.notes,
        ids: params.ids,
        ...pickDefined({ expected: params.expected, resolvedView: params.resolvedView }),
        boundNotes: (notes, memories) => this.bounded(notes, memories),
      })
      recent.notes = nextRecentNotes
      const summary = `忘记 ${String(affected.size)} 条记忆`, beforeWrite = () => { this.budgetLedger().bumpPolicyEpoch() }
      const afterPrimaryWrite = () => this.v3.recordForget(forgotten, 'forget', params.resolvedView)
      return this.buildForgetPlan({
        document, recent, nextCommitSeqFor, affected, forgotten, summary, result: undefined, beforeWrite, afterPrimaryWrite,
      })
    }, params.signal)
  }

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
      ? 'undo' as const
      : plan.next.evolutions.length > plan.expected.evolutions.length ? 'correct' as const : undefined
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
        const newEvos = plan.next.evolutions.slice(plan.expected.evolutions.length)
        const ownerAffectedIds = [...new Set(newEvos.flatMap(evo => evo.oldIds))]
        this.deps.onMemoryChanged?.({
          kind: planEventKind,
          ...pickDefined({ affectedIds: ownerAffectedIds.length > 0 ? ownerAffectedIds : undefined }),
        })
      }
      const isActiveWrite = (plan.commandKind === 'remember' || plan.commandKind === 'changeScope' || plan.commandKind === 'correct')
        && committed.write?.state === 'active'
        && committed.write.duplicate !== true
      if (isActiveWrite || planEventKind !== undefined) {
        const retiredIds = planEventKind !== undefined
          ? plan.next.evolutions.slice(plan.expected.evolutions.length).flatMap(e => e.oldIds)
          : []
        const oldRecords = retiredIds.flatMap((id) => { const r = this.recordById.get(id); return r ? [r] : [] })
        const activeRows = this.memories.records.filter(r => r.status === 'active')
        const restoredOrAdded = committed.restored ?? (committed.write?.record ? [committed.write.record] : [])
        this.v3.recordEvolutionMutation({ restoredOrAdded, oldRecords, retiredIds, allActiveRecords: activeRows })
      }
      if ((plan.commandKind === 'remember' || plan.commandKind === 'changeScope') && committed.write?.state === 'active' && committed.write.duplicate !== true) this.deps.onMemoryUpdated?.({ kind: 'remember' })
      else if (plan.commandKind === 'review' && (committed.decision?.approve.length ?? 0) > 0) this.deps.onMemoryUpdated?.({ kind: 'approve' })
      return committed
    }
    const forgottenIds = plan.result.forgotten
    return this.runDualDocCommit(async ({ document, recent, nextCommitSeqFor }) => {
      check(document)
      const next = mergeUsage(structuredClone(plan.next), document)
      const { ids: affected } = forgetAffected(document, forgottenIds)
      const forgotten = document.records.filter(r => affected.has(r.id))
      recent.notes = filterRecentNotesForForgotten(recent.notes, affected, forgotten, next, (notes, mem) => this.bounded(notes, mem))
      return this.buildForgetPlan({
        document: next, recent, nextCommitSeqFor, affected, forgotten, summary: `全局忘记 ${String(affected.size)} 条记忆`,
        result: plan.result,
        beforeWrite: () => { consume(); this.usageTracker.applyDerivedUsageInPlace(next); this.budgetLedger().bumpPolicyEpoch() },
        afterPrimaryWrite: () => this.v3.recordForget(forgotten, 'owner-forget'),
      })
    }, combinedSignal)
  }
}
