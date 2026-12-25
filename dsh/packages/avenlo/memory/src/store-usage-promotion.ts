/** 统一封装检索命中用量落盘与短期记忆达到复用阈值后的长期晋升收口。 */

import type { MemoryDocument } from './durable.ts'
import { isAbortError, pickDefined } from './internal-helpers.ts'
import {
  applyShortTermPromotionsInDocument,
  evaluateShortTermPromotion,
  isShortTermEligible,
} from './memory-governance.ts'
import { reportMemoryUnexpectedFallback } from './ops-log.ts'
import type { MemoryRuntimeDb } from './runtime-db.ts'
import { selectMatchedRecordsByIds } from './store-recall.ts'
import type { MemoryUsageTracker } from './store-usage.ts'
import type { MemoryId, MemoryRecord, MemoryView } from './types.ts'

/** 提取本次命中集合中已达复用晋升阈值且仍处于短期工作池的记忆 ID 与复用计数字典。 */
export function collectPromotableUsageEntries(
  records: readonly MemoryRecord[],
  options?: {
    readonly skipShortTermPromotion?: boolean
    readonly utilityScoreOf?: (id: MemoryId) => number
  },
): {
  readonly promotableIds: MemoryId[]
  readonly reuseCountsById: Map<MemoryId, number>
} {
  const promotableIds: MemoryId[] = []
  const reuseCountsById = new Map<MemoryId, number>()
  if (options?.skipShortTermPromotion === true) return { promotableIds, reuseCountsById }
  for (const row of records) {
    if (row.status !== 'active' || row.tier === 'long_term' || !isShortTermEligible(row)) continue
    if (options?.utilityScoreOf !== undefined && options.utilityScoreOf(row.id) < 0) continue
    const effectiveReuse = Math.max(row.reuseCount ?? 0, row.useCount)
    if (!evaluateShortTermPromotion(row, { reuseCount: effectiveReuse }).promoted) continue
    promotableIds.push(row.id)
    reuseCountsById.set(row.id, effectiveReuse)
  }
  return { promotableIds, reuseCountsById }
}

/** 将持久化晋升结果同步回调用方返回值，避免二次累加使用计数。 */
export function syncPromotedRowsInMemory(
  rows: readonly MemoryRecord[],
  promotableIds: readonly MemoryId[],
  reuseCountsById: ReadonlyMap<MemoryId, number>,
): MemoryRecord[] {
  if (promotableIds.length === 0) return [...rows]
  const promotedById = new Map<MemoryId, MemoryRecord>()
  const promotableSet = new Set<MemoryId>(promotableIds)
  for (const row of rows) {
    if (!promotableSet.has(row.id)) continue
    const effectiveReuse = Math.max(reuseCountsById.get(row.id) ?? 0, row.reuseCount ?? 0, row.useCount)
    const promo = evaluateShortTermPromotion(row, { reuseCount: effectiveReuse })
    if (!promo.promoted || promo.patch === undefined) continue
    const fallbackSourceIds = row.sourceIds && row.sourceIds.length > 0 ? [...row.sourceIds] : [row.id]
    promotedById.set(row.id, {
      ...row,
      tier: 'long_term',
      reuseCount: promo.patch.reuseCount ?? effectiveReuse,
      sourceIds: promo.patch.sourceIds ? [...promo.patch.sourceIds] : fallbackSourceIds,
    })
  }
  return rows.map(row => promotedById.get(row.id) ?? row)
}

/**
 * 统一后置收口：先记录派生检索命中计数，再按真实持久化阈值晋升短期记忆为 `long_term` 并保留 `sourceIds` 溯源。
 * 供 `executeRecallDetailed`（词汇/混合直查）与 `store.recordMatchedUsage`（`model-first`/过滤检索与 `pre-step`）共用。
 */
export async function commitMatchedUsageWithPromotion(params: {
  readonly matched: readonly MemoryRecord[]
  readonly nowIso: string
  readonly usageTracker: MemoryUsageTracker
  readonly runtimeDb: MemoryRuntimeDb
  readonly mutate: (change: (doc: MemoryDocument) => number, signal?: AbortSignal) => Promise<number>
  readonly notifyRevision: () => void
  readonly signal?: AbortSignal
  readonly fallbackLabel: string
  readonly skipShortTermPromotion?: boolean
}): Promise<MemoryRecord[]> {
  if (params.matched.length === 0) return []
  const updated = params.usageTracker.recordDerivedUsage(params.runtimeDb, params.matched, params.nowIso)
  const { promotableIds, reuseCountsById } = collectPromotableUsageEntries(updated, {
    ...pickDefined({ skipShortTermPromotion: params.skipShortTermPromotion }),
    utilityScoreOf: id => params.usageTracker.utilityScoreOf(id),
  })
  let finalRows = updated
  if (promotableIds.length > 0) {
    try {
      const promotedIds: MemoryId[] = []
      const promotableSet = new Set(promotableIds)
      await params.mutate(
        (doc) => {
          promotedIds.length = 0
          const promoted = applyShortTermPromotionsInDocument(doc.records, promotableIds, {
            reuseCountsById,
            nowIso: params.nowIso,
            utilityScoreOf: id => params.usageTracker.utilityScoreOf(id),
          })
          for (const row of doc.records) {
            if (promotableSet.has(row.id) && row.tier === 'long_term') promotedIds.push(row.id)
          }
          return promoted
        },
        params.signal,
      )
      finalRows = syncPromotedRowsInMemory(updated, promotedIds, reuseCountsById)
    } catch (error: unknown) {
      if (params.signal?.aborted || isAbortError(error)) throw error
      reportMemoryUnexpectedFallback(params.fallbackLabel, error, 'fs')
    }
  }
  params.notifyRevision()
  return finalRows
}

/** 统一调度 `MemoryStore.recordMatchedUsage` 的 format-2 与 legacy-1 使用统计写回及短期晋升收口。 */
export async function executeStoreRecordMatchedUsage(params: {
  readonly ids: readonly MemoryId[]
  readonly currentView: MemoryView
  readonly document: MemoryDocument
  readonly recordById: ReadonlyMap<MemoryId, MemoryRecord>
  readonly usageTracker: MemoryUsageTracker
  readonly runtimeDb: MemoryRuntimeDb
  readonly mutate: (change: (doc: MemoryDocument) => number, signal?: AbortSignal) => Promise<number>
  readonly commitLegacyUsageWrite: (
    selectRecords: (document: MemoryDocument) => { readonly matched: MemoryRecord[]; readonly settled: ReadonlySet<MemoryId> },
    signal?: AbortSignal,
    nowIso?: string,
    options?: { readonly skipShortTermPromotion?: boolean },
  ) => Promise<MemoryRecord[]>
  readonly notifyRevision: () => void
  readonly signal?: AbortSignal
  readonly skipShortTermPromotion?: boolean
}): Promise<MemoryRecord[]> {
  params.signal?.throwIfAborted()
  if (params.ids.length === 0) return []
  const now = new Date(Date.now()).toISOString()
  if (params.document.format >= 2) {
    const matched = selectMatchedRecordsByIds({
      document: params.document,
      ids: params.ids,
      currentView: params.currentView,
      updateUsageInPlace: false,
      usageTracker: params.usageTracker,
      byId: params.recordById,
    })
    return commitMatchedUsageWithPromotion({
      matched,
      nowIso: now,
      usageTracker: params.usageTracker,
      runtimeDb: params.runtimeDb,
      mutate: params.mutate,
      notifyRevision: params.notifyRevision,
      fallbackLabel: 'recordMatchedUsage auto-promote fallback',
      ...pickDefined({ signal: params.signal, skipShortTermPromotion: params.skipShortTermPromotion }),
    })
  }
  return params.commitLegacyUsageWrite(
    doc => ({
      matched: selectMatchedRecordsByIds({
        document: doc,
        ids: params.ids,
        currentView: params.currentView,
        updateUsageInPlace: true,
        nowIso: now,
        usageTracker: params.usageTracker,
      }),
      settled: new Set(),
    }),
    params.signal,
    now,
    pickDefined({ skipShortTermPromotion: params.skipShortTermPromotion }),
  )
}

/** 在 legacy format-1 或含待结算过期条目的持锁文档写入内直接完成短期记忆晋升。 */
export function promoteLegacyMatchedUsageInDocument(
  document: MemoryDocument,
  matched: readonly MemoryRecord[],
  nowIso?: string,
  options?: {
    readonly skipShortTermPromotion?: boolean
    readonly utilityScoreOf?: (id: MemoryId) => number
  },
): number {
  const { promotableIds, reuseCountsById } = collectPromotableUsageEntries(matched, options)
  if (promotableIds.length === 0) return 0
  return applyShortTermPromotionsInDocument(document.records, promotableIds, {
    reuseCountsById,
    ...pickDefined({ nowIso, utilityScoreOf: options?.utilityScoreOf }),
  })
}

/**
 * 在 `turn/end` 正向检索反馈（`hit_helpful` / `causal_verified_pass`）结算时，
 * 针对已达 `SHORT_TERM_PROMOTION_REUSE_THRESHOLD` 且效用非负的 `short_term` 记录执行持久化晋升为 `long_term`。
 */
export async function executeShortTermPromotionOnFeedback(params: {
  readonly ids: readonly MemoryId[]
  readonly recordById: ReadonlyMap<MemoryId, MemoryRecord>
  readonly usageTracker: MemoryUsageTracker
  readonly mutate: (change: (doc: MemoryDocument) => number, signal?: AbortSignal) => Promise<number>
  readonly notifyRevision: () => void
  readonly signal?: AbortSignal
}): Promise<number> {
  params.signal?.throwIfAborted()
  if (params.ids.length === 0) return 0
  const candidates: MemoryRecord[] = []
  const seen = new Set<MemoryId>()
  for (const id of params.ids) {
    if (seen.has(id)) continue
    seen.add(id)
    const row = params.recordById.get(id)
    if (row !== undefined) candidates.push(params.usageTracker.overlayUsage(row))
  }
  const { promotableIds, reuseCountsById } = collectPromotableUsageEntries(candidates, {
    utilityScoreOf: id => params.usageTracker.utilityScoreOf(id),
  })
  if (promotableIds.length === 0) return 0
  const nowIso = new Date(Date.now()).toISOString()
  const promoted = await params.mutate(
    doc => applyShortTermPromotionsInDocument(doc.records, promotableIds, {
      reuseCountsById,
      nowIso,
      utilityScoreOf: id => params.usageTracker.utilityScoreOf(id),
    }),
    params.signal,
  )
  if (promoted > 0) params.notifyRevision()
  return promoted
}
