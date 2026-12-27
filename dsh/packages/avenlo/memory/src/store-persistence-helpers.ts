/** 持久化引擎辅助模块：跨表提交计划类型、增量突变 Delta 计算以及遗忘/撤回提交计划构造。 */
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { isHotMemoryStatus, reconcileWorkingRecords, sameMemoryRecordContent } from './core-memory-dao.ts'
import type { MemoryDocument, RecentDocument } from './durable.ts'
import { pickDefined } from './internal-helpers.ts'
import { computeCardRelativePath } from './memory-cards.ts'
import { scopeKeyOf, type MemoryCommitHead, type MemoryOpEntry } from './ops-log.ts'
import type { MemoryRuntimeDb } from './runtime-db.ts'
import { prepareMutationCommitDelta, type MemoryUsageTracker } from './store-usage.ts'
import type { MemoryId, MemoryRecord, MemoryRevertResult, MemoryScope, MemoryView } from './types.ts'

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

/** 审计表按提交序号触发周期裁剪的步长。 */
export const AUDIT_PRUNE_INTERVAL = 256

/** 浅-深混合比较辅助数组内容是否一致。 */
export function sameAuxArray<T>(before: readonly T[], next: readonly T[]): boolean {
  if (before === next) return true
  if (before.length !== next.length) return false
  for (let i = 0; i < before.length; i += 1) {
    if (before[i] !== next[i] && !isDeepStrictEqual(before[i], next[i])) return false
  }
  return true
}

/** 按覆盖值与被替换记录数量解析 `memory_ops` 操作类型。 */
export function resolveMutationOp(opOverride: MemoryOpEntry['op'] | undefined, replacedCount: number): MemoryOpEntry['op'] {
  if (opOverride !== undefined) return opOverride
  if (replacedCount > 1) return 'MERGE'
  return replacedCount === 1 ? 'SUPERSEDE' : 'CREATE'
}

/** 计算单次 `mutate` 事务内增量提交所需的记录差异、序列号与导出元数据。 */
export function computeMutationCommitDelta(params: {
  readonly beforeDoc: MemoryDocument
  readonly beforeById: ReadonlyMap<MemoryId, MemoryRecord>
  readonly next: MemoryDocument
  readonly diff: ReturnType<typeof reconcileWorkingRecords>
  readonly currentCommitSeq: number
  readonly loadedCommitSeq: number
  readonly diskHead: MemoryCommitHead | undefined
  readonly usageOverlaySyncedOnce: boolean
  readonly runtimeDb: MemoryRuntimeDb
  readonly usageTracker: MemoryUsageTracker
  readonly anchorLabelForScope: (scope: MemoryScope) => string | undefined
}) {
  const {
    beforeDoc, beforeById, next, diff, currentCommitSeq, loadedCommitSeq,
    diskHead, usageOverlaySyncedOnce, runtimeDb, usageTracker, anchorLabelForScope,
  } = params
  const needsGeneralDelta = usageTracker.hasDirtyUsage() || !usageOverlaySyncedOnce || diff.dirtyRecords.some(
    row => !beforeById.has(row.id) && row.status === 'active'
      && (row.replaces !== undefined || (row.historyFrom !== undefined && row.historyFrom.length > 0)),
  )
  if (needsGeneralDelta) {
    next.records = next.records.map(r => (diff.dirtyIds.has(r.id) || !isHotMemoryStatus(r.status) ? r : { ...r }))
    const general = prepareMutationCommitDelta({
      before: { records: beforeDoc.records }, next, currentCommitSeq, diskHead,
      runtimeDb, usageTracker, anchorLabelForScope,
    })
    return {
      ...general,
      finalDiff: reconcileWorkingRecords(beforeDoc.records, next.records, beforeById),
      didSyncUsageOverlay: true,
    }
  }
  let nextCommitSeq = Math.max(currentCommitSeq, loadedCommitSeq, diskHead?.commitSeq ?? 0) + 1
  for (const r of diff.dirtyRecords) {
    if (r.serialNo !== undefined && r.serialNo >= nextCommitSeq) nextCommitSeq = r.serialNo + 1
  }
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
        const anchorLabel = anchorLabelForScope(row.scope)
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
    derivedIds, nextCommitSeq, txId, flushedSnapshots: undefined, didSyncUsageOverlay: false,
  }
}

/** 构造单事务遗忘提交计划。 */
export function buildForgetDualDocCommitPlan<T>(params: {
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
  readonly bumpPolicyEpochInTx: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => void
  readonly recordForgetInTx: (
    db: DatabaseSync, prepare: (sql: string) => StatementSync,
    forgotten: readonly MemoryRecord[], reason: string, resolvedView?: MemoryView,
  ) => void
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
      params.bumpPolicyEpochInTx(db, prepare)
      params.recordForgetInTx(db, prepare, params.forgotten, params.reason, params.resolvedView)
    },
    forgottenIdsToTrack: params.forgotten.map(r => r.id),
  }
}

/** 构造单事务写入撤回提交计划。 */
export function buildRevertDualDocCommitPlan(params: {
  readonly document: MemoryDocument
  readonly recent: RecentDocument
  readonly beforeRecent: RecentDocument
  readonly nextCommitSeqFor: (doc: MemoryDocument) => number
  readonly result: MemoryRevertResult
  readonly invalidatedVectorIds: ReadonlySet<string>
  readonly resolvedView: MemoryView
  readonly bumpPolicyEpochInTx: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => void
  readonly recordForgetInTx: (
    db: DatabaseSync, prepare: (sql: string) => StatementSync,
    forgotten: readonly MemoryRecord[], reason: string, resolvedView?: MemoryView,
  ) => void
}): DualDocCommitPlan<MemoryRevertResult> {
  const {
    document, recent, beforeRecent, nextCommitSeqFor, result,
    invalidatedVectorIds, resolvedView, bumpPolicyEpochInTx, recordForgetInTx,
  } = params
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
  const revertedRows = result.affectedIds.flatMap((rowId) => {
    const r = docRecordById.get(rowId)
    return r === undefined ? [] : [r]
  })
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
      bumpPolicyEpochInTx(db, prepare)
      if (result.kind === 'forget' && revertedRows.length > 0) {
        recordForgetInTx(db, prepare, revertedRows, 'revert-forget', resolvedView)
      }
    },
    ...(result.kind === 'forget' && revertedRows.length > 0 ? { forgottenIdsToTrack: revertedRows.map(r => r.id) } : {}),
  }
}
