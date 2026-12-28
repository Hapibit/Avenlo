/**
 * 同步只读跨进程磁盘水位线检查、真实 BM25+PPR+优先级全局主人记忆召回，
 * 以及桌宠记忆摘要的 QQ 桥接条数均衡选择逻辑。
 * 严格无环：仅依赖底层持久化与类型叶模块，不反向导入 `store.ts` / `store-context.ts` / `store-recall.ts`。
 */
import { isDeepStrictEqual } from 'node:util'
import type { AvenloCoreDbService } from './core-db.ts'
import { readCoreMemoryWatermarks } from './core-memory-dao.ts'
import type { MemoryDocument, RecentDocument } from './durable.ts'
import type { MemoryPreferencesDocument } from './preferences.ts'
import type { MemoryRuntimeDb } from './runtime-db.ts'
import type { MemoryCategory, MemoryId, MemoryPetDigestItem, MemoryRecord, MemoryView } from './types.ts'
import { isRecordValidBiTemporal, type BiTemporalQuery } from './validity.ts'

/** 仅其他领域表推进 `data_version` 时用于刷新本实例探测水位的载荷。 */
export interface CleanVersionRefreshPayload {
  readonly sqliteDataVersion: number
  readonly localWriteSeq: number
  readonly tombstonesRev: number
  readonly prospectiveRev: number
}

/** `StorePersistenceEngine` 跨进程水位线状态快照。 */
export interface DiskSyncWatermarkState {
  readonly coreDb: AvenloCoreDbService
  readonly runtimeDb: MemoryRuntimeDb
  readonly commitSeq: number
  readonly docRev: number
  readonly tombstonesRev?: number
  readonly prospectiveRev?: number
  readonly sqliteDataVersion: number
  readonly localWriteSeq?: number
  readonly lastMetaCommitSeq: number
  readonly lastModelIndexRevision: string
  readonly onCleanVersionRefresh?: (wm: CleanVersionRefreshPayload) => void
}

/** `loadStaleDiskSyncSnapshot` 的最小返回载荷契约。 */
export interface SyncedDiskSnapshotLike {
  readonly synced: boolean
  readonly modelIndexChanged: boolean
  readonly memories?: MemoryDocument
  readonly preferences?: MemoryPreferencesDocument
  readonly recent?: RecentDocument
  readonly commitSeq: number
  readonly docRev: number
  readonly tombstonesRev?: number
  readonly prospectiveRev?: number
  readonly sqliteDataVersion: number
  readonly localWriteSeq?: number
  readonly lastMetaCommitSeq: number
  readonly lastModelIndexRevision: string
}

/**
 * O(1) 检查 `avenlo-core.sqlite` 与派生 `runtimeDb` 的跨进程水位线是否领先当前内存视图：
 * - 若 `PRAGMA data_version` 与进程内 `localWriteSeq` 均未变化，O(1) 快跳免查 `memory_meta`；
 * - 若仅其他领域表（如 `companion_kv` / `pet_leases`）推进 `data_version` 而 Memory 领域水位未变，
 *   直接刷新 `sqliteDataVersion` 并返回 `false`，绝不触发 6 表全量重载或清空 `graphCache`。
 */
export function hasStaleDiskWatermarks(
  state: DiskSyncWatermarkState,
  readOnly: boolean,
): boolean {
  if (state.coreDb.isClosed()) return false
  const known = state.localWriteSeq !== undefined && state.tombstonesRev !== undefined && state.prospectiveRev !== undefined
    ? {
      commitSeq: state.commitSeq,
      docRev: state.docRev,
      tombstonesRev: state.tombstonesRev,
      prospectiveRev: state.prospectiveRev,
      sqliteDataVersion: state.sqliteDataVersion,
      localWriteSeq: state.localWriteSeq,
    }
    : undefined
  const wm = readCoreMemoryWatermarks(state.coreDb, known)
  if (wm.fastSkipped === true) return false
  const dbSeqProbe = state.runtimeDb.tryGetMetaCommitSeq(!readOnly)
  const modelRevProbe = state.runtimeDb.tryGetModelIndexRevision(!readOnly)
  const memoryDomainStale = wm.docRev !== state.docRev
    || wm.commitSeq > state.commitSeq
    || (dbSeqProbe !== undefined && dbSeqProbe > state.lastMetaCommitSeq)
    || (modelRevProbe !== undefined && modelRevProbe !== state.lastModelIndexRevision)
  if (!memoryDomainStale) {
    state.onCleanVersionRefresh?.({
      sqliteDataVersion: wm.sqliteDataVersion,
      localWriteSeq: wm.localWriteSeq,
      tombstonesRev: wm.tombstonesRev,
      prospectiveRev: wm.prospectiveRev,
    })
    return false
  }
  return true
}

/**
 * 将已加载的磁盘同步快照应用至内存状态，并在内容确有变化时触发 BM25 或轻量修订通知。
 * 只读模式下若仅其他领域表推进了 SQLite `data_version` 而记忆表零变化，仅刷新水位线并返回 `false`。
 */
export function applySyncedDiskSnapshot(params: {
  readonly outcome: SyncedDiskSnapshotLike
  readonly prevMemories: MemoryDocument
  readonly prevPreferences: MemoryPreferencesDocument
  readonly prevRecent: RecentDocument
  readonly readOnly: boolean
  readonly setMemories: (next: MemoryDocument) => void
  readonly setPreferences: (next: MemoryPreferencesDocument) => void
  readonly setRecent: (next: RecentDocument) => void
  readonly trackForgottenRecords: (records: readonly MemoryRecord[]) => void
  readonly setWatermarks: (wm: {
    readonly commitSeq: number
    readonly docRev: number
    readonly tombstonesRev?: number
    readonly prospectiveRev?: number
    readonly sqliteDataVersion: number
    readonly localWriteSeq?: number
    readonly lastMetaCommitSeq: number
    readonly lastModelIndexRevision: string
  }) => void
  readonly hasBm25RecordChanges: (prev: MemoryDocument, next: MemoryDocument) => boolean
  readonly hasBm25PreferenceChanges: (prev: MemoryPreferencesDocument, next: MemoryPreferencesDocument) => boolean
  readonly hasNonUsageChanges: (prev: MemoryDocument, next: MemoryDocument) => boolean
  readonly onFullChange: () => void
  readonly onPreserveBm25Change: (invalidateStableContext: boolean) => void
}): boolean {
  const { outcome, prevMemories, prevPreferences, prevRecent } = params
  if (!outcome.synced) {
    params.setWatermarks({
      commitSeq: outcome.commitSeq,
      docRev: outcome.docRev,
      ...(outcome.tombstonesRev !== undefined ? { tombstonesRev: outcome.tombstonesRev } : {}),
      ...(outcome.prospectiveRev !== undefined ? { prospectiveRev: outcome.prospectiveRev } : {}),
      sqliteDataVersion: outcome.sqliteDataVersion,
      ...(outcome.localWriteSeq !== undefined ? { localWriteSeq: outcome.localWriteSeq } : {}),
      lastMetaCommitSeq: outcome.lastMetaCommitSeq,
      lastModelIndexRevision: outcome.lastModelIndexRevision,
    })
    return false
  }
  if (outcome.memories !== undefined) {
    params.setMemories(outcome.memories)
    params.trackForgottenRecords(outcome.memories.records)
  }
  if (outcome.preferences !== undefined) params.setPreferences(outcome.preferences)
  if (outcome.recent !== undefined) params.setRecent(outcome.recent)
  params.setWatermarks({
    commitSeq: outcome.commitSeq,
    docRev: outcome.docRev,
    ...(outcome.tombstonesRev !== undefined ? { tombstonesRev: outcome.tombstonesRev } : {}),
    ...(outcome.prospectiveRev !== undefined ? { prospectiveRev: outcome.prospectiveRev } : {}),
    sqliteDataVersion: outcome.sqliteDataVersion,
    ...(outcome.localWriteSeq !== undefined ? { localWriteSeq: outcome.localWriteSeq } : {}),
    lastMetaCommitSeq: outcome.lastMetaCommitSeq,
    lastModelIndexRevision: outcome.lastModelIndexRevision,
  })
  const bm25NeedsInvalidation = outcome.modelIndexChanged
    || (outcome.memories !== undefined && params.hasBm25RecordChanges(prevMemories, outcome.memories))
    || (outcome.preferences !== undefined && params.hasBm25PreferenceChanges(prevPreferences, outcome.preferences))
  if (bm25NeedsInvalidation) {
    params.onFullChange()
    return true
  }
  if (params.readOnly) {
    const memoryChanged = outcome.memories !== undefined && !isDeepStrictEqual(prevMemories, outcome.memories)
    const prefsChanged = outcome.preferences !== undefined && !isDeepStrictEqual(prevPreferences, outcome.preferences)
    const recentChanged = outcome.recent !== undefined && !isDeepStrictEqual(prevRecent, outcome.recent)
    if (!memoryChanged && !prefsChanged && !recentChanged) return false
    const invalidateStable = outcome.memories !== undefined
      ? params.hasNonUsageChanges(prevMemories, outcome.memories) || prefsChanged || recentChanged
      : prefsChanged || recentChanged
    params.onPreserveBm25Change(invalidateStable)
    return true
  }
  params.onPreserveBm25Change(true)
  return true
}

/** `avenloMemoryDigest.recallOwnerGlobal` 的可选过滤选项。 */
export interface OwnerGlobalRecallOptions {
  readonly excludeIds?: readonly string[]
  readonly excludeQqBridged?: boolean
}

/** `avenloMemoryDigest.recallOwnerGlobal` 返回的精简全局主人记忆命中项。 */
export interface OwnerGlobalRecallItem {
  readonly id: string
  readonly category: string
  readonly text: string
}

/** `recallOwnerGlobalMemories` 依赖的最小只读存储契约。 */
export interface OwnerGlobalRecallStore {
  syncIfStaleOnDiskSyncReadOnly(): boolean
  search(query: string, category?: MemoryCategory, limit?: number, view?: MemoryView): MemoryRecord[]
  listApprovedByPriority(view?: MemoryView, limit?: number): MemoryRecord[]
}

/** 跨端 `'memory'` 领域同步时的变更事件类型。 */
export type MemoryDomainChangeKind = 'forget' | 'correct' | 'undo' | 'revert'
/** 跨端 `'memory'` 领域同步时的更新事件类型。 */
export type MemoryDomainUpdateKind = 'remember' | 'approve' | 'preference'

const EXPLICIT_CHANGE_KINDS = new Set<string>(['forget', 'correct', 'undo', 'revert', 'delete', 'invalidate', 'rebind'])
const EXPLICIT_UPDATE_KINDS = new Set<string>(['remember', 'approve', 'preference'])
const CHANGE_SOURCE_RE = /(?:rebind|delete|forget|invalidate|remove)/iu

function parseDetailAffectedIds(raw: unknown): readonly MemoryId[] {
  if (!Array.isArray(raw)) return []
  const out: MemoryId[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim().length > 0) out.push(item.trim() as MemoryId)
  }
  return out
}

function resolveDomainChangeKind(
  detailKind: string | undefined,
  detailSource: string | undefined,
  hasAddedOrUpdated: boolean,
): MemoryDomainChangeKind {
  if (detailKind === 'forget' || detailKind === 'correct' || detailKind === 'undo' || detailKind === 'revert') {
    return detailKind
  }
  if (detailKind === 'delete' || detailKind === 'invalidate' || detailKind === 'rebind') return 'forget'
  if (detailSource !== undefined && CHANGE_SOURCE_RE.test(detailSource)) return 'forget'
  return hasAddedOrUpdated ? 'correct' : 'forget'
}

/**
 * 订阅核心库 `'memory'` 领域变更事件，在磁盘水位线领先或跨端显式声明删除/变更时同步只读重载、
 * 刷新摘要并补发 `avenlo/memory-updated` / `avenlo/memory-changed` 事件；通过 `instanceId` 与重入锁杜绝自触发递归。
 */
export function attachMemoryDomainSync(params: {
  readonly coreDb: AvenloCoreDbService
  readonly store: Pick<OwnerGlobalRecallStore, 'syncIfStaleOnDiskSyncReadOnly'> & {
    listApproved?: () => MemoryRecord[]
  }
  readonly signal: AbortSignal
  readonly instanceId?: string
  readonly onSynced: () => void
  readonly onMemoryChanged?: (detail: {
    readonly kind: MemoryDomainChangeKind
    readonly affectedIds?: readonly MemoryId[]
  }) => void
  readonly onMemoryUpdated?: (detail: { readonly kind: MemoryDomainUpdateKind }) => void
}): () => void {
  if (params.signal.aborted) return () => {}
  let handling = false
  const unsub = params.coreDb.subscribeDomainChanged((event) => {
    if (event.domain !== 'memory' || params.signal.aborted || handling) return
    const detail = event.detail
    if (
      params.instanceId !== undefined
      && typeof detail?.['originInstanceId'] === 'string'
      && detail['originInstanceId'] === params.instanceId
    ) {
      return
    }
    handling = true
    try {
      const detailKind = typeof detail?.['kind'] === 'string' ? detail['kind'] : undefined
      const detailSource = typeof detail?.['source'] === 'string' ? detail['source'] : undefined
      const detailAffectedIds = parseDetailAffectedIds(detail?.['affectedIds'])
      const detailIndicatesChange = (detailKind !== undefined && EXPLICIT_CHANGE_KINDS.has(detailKind))
        || (detailSource !== undefined && CHANGE_SOURCE_RE.test(detailSource))
      const detailIndicatesUpdate = detailKind !== undefined && EXPLICIT_UPDATE_KINDS.has(detailKind)

      const prevApproved = params.store.listApproved?.()
      const synced = params.store.syncIfStaleOnDiskSyncReadOnly()
      if (!synced && !detailIndicatesChange) return

      const retiredIds: MemoryId[] = []
      let addedOrUpdated = false
      if (synced && prevApproved !== undefined && params.store.listApproved !== undefined) {
        const nextApproved = params.store.listApproved()
        const prevById = new Map<MemoryId, string>(prevApproved.map(row => [row.id, row.text] as const))
        const nextById = new Map<MemoryId, string>(nextApproved.map(row => [row.id, row.text] as const))
        for (const prevId of prevById.keys()) {
          if (!nextById.has(prevId)) retiredIds.push(prevId)
        }
        for (const [nextId, nextText] of nextById.entries()) {
          const prevText = prevById.get(nextId)
          if (prevText === undefined || prevText !== nextText) {
            addedOrUpdated = true
            break
          }
        }
      }

      params.onSynced()
      const shouldEmitChanged = retiredIds.length > 0 || detailIndicatesChange
      const shouldEmitUpdated = addedOrUpdated
        || detailIndicatesUpdate
        || (synced && !shouldEmitChanged)
      if (shouldEmitChanged) {
        const affectedIds = retiredIds.length > 0 ? retiredIds : detailAffectedIds
        const kind = resolveDomainChangeKind(detailKind, detailSource, addedOrUpdated)
        params.onMemoryChanged?.(affectedIds.length > 0 ? { kind, affectedIds } : { kind })
      }
      if (shouldEmitUpdated) {
        const kind: MemoryDomainUpdateKind = detailKind === 'approve' || detailKind === 'preference'
          ? detailKind
          : 'remember'
        params.onMemoryUpdated?.({ kind })
      }
    } finally {
      handling = false
    }
  })
  params.signal.addEventListener('abort', unsub, { once: true })
  return unsub
}

function isEligibleOwnerGlobalRecord(record: MemoryRecord, query: BiTemporalQuery, nowIso: string): boolean {
  return record.scope.kind === 'global'
    && record.category !== 'ai_background'
    && record.source.nature !== 'fictional'
    && isRecordValidBiTemporal(record, query, nowIso)
}

function extractOwnerRecallQueryTerms(query: string): readonly string[] {
  const normalized = query.normalize('NFKC').toLocaleLowerCase()
  const terms = new Set<string>()
  for (const token of normalized.split(/[^a-z0-9_]+/u)) {
    const clean = token.trim()
    if (clean.length >= 2) terms.add(clean)
  }
  const hanRuns = normalized.match(/[\u4e00-\u9fff]{2,}/gu) ?? []
  for (const run of hanRuns) {
    if (run.length <= 4) terms.add(run)
    for (let i = 0; i < run.length - 1; i += 1) terms.add(run.slice(i, i + 2))
  }
  return [...terms].slice(0, 24)
}

function scoreFallbackQueryMatch(record: MemoryRecord, terms: readonly string[]): number {
  if (terms.length === 0) return 0
  const haystack = `${record.text} ${record.topic ?? ''} ${(record.tags ?? []).join(' ')}`.normalize('NFKC').toLocaleLowerCase()
  let score = 0
  for (const term of terms) {
    if (haystack.includes(term)) score += term.length >= 3 ? 2 : 1
  }
  return score
}

/**
 * 基于真实 BM25 + PPR + 优先级降序召回主人全局记忆：
 * - 严格先执行同步只读跨进程磁盘新鲜度同步；
 * - 严格限定 `scope.kind === 'global'`、非 `ai_background`、非 `fictional` 且通过双时态有效性校验（无历史线索时屏蔽已闭合历史事实）；
 * - 支持在截断 `limit` 之前过滤 `excludeIds` 与 `excludeQqBridged`，避免 QQ 桥接记忆挤占桌面记忆配额；
 * - 查询为空或命中不足 `limit` 时按优先级补足并按 `id` 去重。
 * @param store - 只读记忆存储契约。
 * @param query - 自然语言查询文本（含历史线索时允许命中历史事实）。
 * @param limit - 最多返回的全局记忆条数（默认 6，钳制于 1–20）。
 * @param options - 可选过滤参数（排除 ID 与 QQ 桥接记录）。
 * @returns 去重且符合双时态有效性的精简主人全局记忆列表。
 */
export function recallOwnerGlobalMemories(
  store: OwnerGlobalRecallStore,
  query: string,
  limit?: number,
  options?: OwnerGlobalRecallOptions,
): readonly OwnerGlobalRecallItem[] {
  const cap = limit !== undefined && Number.isFinite(limit)
    ? Math.min(20, Math.max(1, Math.trunc(limit)))
    : 6
  store.syncIfStaleOnDiskSyncReadOnly()
  const nowIso = new Date().toISOString()
  const trimmed = typeof query === 'string' ? query.trim() : ''
  const biTemporalQuery: BiTemporalQuery = trimmed.length > 0 ? { queryText: trimmed } : {}
  const excludeIdSet = options?.excludeIds !== undefined && options.excludeIds.length > 0
    ? new Set(options.excludeIds)
    : undefined
  const excludeQqBridged = options?.excludeQqBridged === true
  const hasExclusions = excludeQqBridged || excludeIdSet !== undefined
  const out: OwnerGlobalRecallItem[] = []
  const seen = new Set<string>()
  const isIncluded = (record: MemoryRecord): boolean => {
    const id = String(record.id)
    if (seen.has(id) || !isEligibleOwnerGlobalRecord(record, biTemporalQuery, nowIso)) return false
    if (excludeIdSet?.has(id) === true) return false
    if (excludeQqBridged && isQqBridgedMemoryRecord(record)) return false
    return true
  }
  const pushEligible = (record: MemoryRecord): void => {
    if (out.length >= cap || !isIncluded(record)) return
    const id = String(record.id)
    seen.add(id)
    out.push({ id, category: record.category, text: record.text })
  }
  if (trimmed.length > 0) {
    const searchLimit = hasExclusions ? 20 : Math.min(20, cap * 4)
    for (const record of store.search(trimmed, undefined, searchLimit, undefined)) {
      pushEligible(record)
      if (out.length >= cap) return out
    }
  }
  if (out.length < cap) {
    const priorityLimit = hasExclusions ? Number.MAX_SAFE_INTEGER : cap * 4
    const prioritized = store.listApprovedByPriority(undefined, priorityLimit)
    if (trimmed.length > 0 && hasExclusions) {
      const terms = extractOwnerRecallQueryTerms(trimmed)
      if (terms.length > 0) {
        const matched: { readonly record: MemoryRecord; readonly score: number; readonly rank: number }[] = []
        for (let rank = 0; rank < prioritized.length; rank += 1) {
          const record = prioritized[rank]
          if (record === undefined || !isIncluded(record)) continue
          const score = scoreFallbackQueryMatch(record, terms)
          if (score > 0) matched.push({ record, score, rank })
        }
        matched.sort((a, b) => b.score - a.score || a.rank - b.rank)
        for (const hit of matched) {
          pushEligible(hit.record)
          if (out.length >= cap) return out
        }
      }
    }
    for (const record of prioritized) {
      pushEligible(record)
      if (out.length >= cap) break
    }
  }
  return out
}

/** 带综合评分与 QQ 桥接标记的桌宠记忆摘要候选项。 */
export interface PetDigestScoredCandidate {
  readonly item: MemoryPetDigestItem
  readonly score: number
  readonly isQqBridged?: boolean
}

/** 判定记忆记录是否来自 `avenlo-qq` 主人私聊桥接写入。 */
export function isQqBridgedMemoryRecord(row: Pick<MemoryRecord, 'id' | 'tags'>): boolean {
  return row.id.startsWith('qq-owner:') || row.tags?.includes('qq_owner_dm') === true
}

/**
 * 在保留综合评分排序的前提下均衡选择桌宠摘要项：
 * 取消 `maxItems = 3` 时 QQ 仅 1 条的死锁上限，在存在非 QQ 桌面/Honeycomb 候选时
 * 将 QQ 桥接条数封顶在 `Math.min(maxItems - 1, Math.max(2, Math.ceil(maxItems * 2 / 3)))`（至少保留 1 席桌面记忆）；
 * 若非 QQ 候选不足，则允许 QQ 候选按分值顺序回填剩余槽位至 `maxItems`。
 */
export function selectBalancedPetDigestItems(
  candidates: readonly PetDigestScoredCandidate[],
  maxItems: number,
): readonly MemoryPetDigestItem[] {
  if (candidates.length === 0 || maxItems <= 0) return []
  const sorted = [...candidates].sort(
    (a, b) => b.score - a.score || b.item.updatedAt.localeCompare(a.item.updatedAt),
  )
  const maxQqItems = maxItems <= 1 ? maxItems : Math.min(maxItems - 1, Math.max(2, Math.ceil((maxItems * 2) / 3)))
  const selected: { readonly rank: number; readonly item: MemoryPetDigestItem }[] = []
  const deferredQq: { readonly rank: number; readonly item: MemoryPetDigestItem }[] = []
  let qqCount = 0
  for (let rank = 0; rank < sorted.length; rank += 1) {
    const entry = sorted[rank]
    if (entry === undefined) continue
    if (entry.isQqBridged === true) {
      if (qqCount < maxQqItems) {
        qqCount += 1
        selected.push({ rank, item: entry.item })
      } else {
        deferredQq.push({ rank, item: entry.item })
      }
    } else {
      selected.push({ rank, item: entry.item })
    }
    if (selected.length >= maxItems) break
  }
  if (selected.length < maxItems && deferredQq.length > 0) {
    for (const entry of deferredQq) {
      selected.push(entry)
      if (selected.length >= maxItems) break
    }
    selected.sort((a, b) => a.rank - b.rank)
  }
  return selected.map(entry => entry.item)
}
