/** 记忆演化视图投影：统一计算撤销阻塞态、可见范围裁剪、跨作用域隐藏引用脱敏及 `after` 填充。 */
import { isDeepStrictEqual } from 'node:util'
import type { MemoryDocument } from './durable.ts'
import { contentRevision, visible as inScope } from './evolution.ts'
import { pickDefined } from './internal-helpers.ts'
import type { MemoryEvolutionView, MemoryId, MemoryRecord, MemoryView } from './types.ts'
import { memoryValidity } from './validity.ts'

/** 构建判定单条演化记录是否因后续依赖或守卫变化而禁止直接撤销的谓词函数。 */
function buildUndoBlockedPredicate(
  document: MemoryDocument,
  precomputedActive?: (id: MemoryId) => boolean,
): (entry: MemoryDocument['evolutions'][number]) => boolean {
  if (document.evolutions.length === 0) return () => false
  const records = new Map(document.records.map(record => [record.id, record]))
  const active = precomputedActive ?? memoryValidity(document)
  const activeByFact = new Map(document.records.filter(record => active(record.id)).map(record => [record.factId, record.id]))
  return entry => (entry.before.length === 0 && entry.newIds.length > 0)
    || entry.newIds.some(id => !active(id))
    || entry.guards.some((guard) => {
      const current = records.get(guard.id)
      const conflicting = activeByFact.get(guard.factId)
      return current === undefined || !isDeepStrictEqual(contentRevision(current), contentRevision(guard))
        || (conflicting !== undefined && !entry.newIds.includes(conflicting))
    })
}

/**
 * 脱敏跨作用域可见记录上的隐藏前驱/后继 ID 引用，防止私有或他会话记录标识经由演化视图（`before`/`guards`/`after`）外泄。
 */
function redactHiddenRecordLinks(
  record: MemoryRecord,
  recordById: ReadonlyMap<MemoryId, MemoryRecord>,
  visibleRow: (row: MemoryRecord | undefined) => row is MemoryRecord,
): MemoryRecord {
  const isHiddenId = (id: MemoryId): boolean => {
    const target = recordById.get(id)
    return target !== undefined && !visibleRow(target)
  }
  const hasHiddenInList = (ids: readonly MemoryId[] | undefined): boolean =>
    ids !== undefined && ids.some(isHiddenId)
  const needsRedact = isHiddenId(record.factId)
    || (record.replaces !== undefined && isHiddenId(record.replaces))
    || (record.supersededBy !== undefined && isHiddenId(record.supersededBy))
    || (record.invalidatedBy !== undefined && isHiddenId(record.invalidatedBy))
    || hasHiddenInList(record.historyFrom)
    || hasHiddenInList(record.merge)
    || hasHiddenInList(record.derivedFrom)
    || hasHiddenInList(record.sourceIds)
    || hasHiddenInList(record.conflictPeerIds)
  if (!needsRedact) return record

  const {
    replaces,
    supersededBy,
    invalidatedBy,
    historyFrom,
    merge,
    derivedFrom,
    sourceIds,
    conflictPeerIds,
    ...rest
  } = record
  const keepId = (id: MemoryId | undefined): MemoryId | undefined =>
    id !== undefined && !isHiddenId(id) ? id : undefined
  const keepIds = (ids: readonly MemoryId[] | undefined): readonly MemoryId[] | undefined => {
    if (ids === undefined) return undefined
    const kept = ids.filter(id => !isHiddenId(id))
    return kept.length > 0 ? kept : undefined
  }
  return {
    ...rest,
    factId: isHiddenId(record.factId) ? record.id : record.factId,
    ...pickDefined({
      replaces: keepId(replaces),
      supersededBy: keepId(supersededBy),
      invalidatedBy: keepId(invalidatedBy),
      historyFrom: keepIds(historyFrom),
      merge: keepIds(merge),
      derivedFrom: keepIds(derivedFrom),
      sourceIds: keepIds(sourceIds),
      conflictPeerIds: keepIds(conflictPeerIds),
    }),
  }
}

/** 构造演化投影视图的参数集合。 */
export interface MapEvolutionViewsParams {
  readonly document: MemoryDocument
  readonly resolvedView?: MemoryView | undefined
  readonly precomputedActive?: ((id: MemoryId) => boolean) | undefined
  readonly overlayUsage?: ((record: MemoryRecord) => MemoryRecord) | undefined
}

/**
 * 统一构造全局或会话作用域下的演化审计投影（含 `undone`、`undoBlocked` 与可见 `after` 记录列表）。
 * 只要文档存在演化条目即构建 `recordById` 索引，确保全局总览与会话视图均正确填充 `after`。
 */
export function mapEvolutionViews(params: MapEvolutionViewsParams): MemoryEvolutionView[] {
  const { document, resolvedView, precomputedActive, overlayUsage } = params
  if (document.evolutions.length === 0) return []

  const recordById = new Map<MemoryId, MemoryRecord>()
  for (const row of document.records) {
    if (!recordById.has(row.id)) recordById.set(row.id, row)
  }
  const undone = new Set<string>()
  for (const entry of document.evolutions) {
    if (entry.undoOf !== undefined) undone.add(entry.undoOf)
  }
  const undoBlocked = buildUndoBlockedPredicate(document, precomputedActive)
  const visibleRow = (row: MemoryRecord | undefined): row is MemoryRecord =>
    row !== undefined && (resolvedView === undefined || inScope(row.scope, resolvedView))
  const resolveAfter = (newIds: readonly MemoryId[]): MemoryRecord[] => {
    const out: MemoryRecord[] = []
    for (const id of newIds) {
      const rec = recordById.get(id)
      if (!visibleRow(rec)) continue
      const withUsage = overlayUsage !== undefined ? overlayUsage(rec) : rec
      out.push(resolvedView === undefined ? withUsage : redactHiddenRecordLinks(withUsage, recordById, visibleRow))
    }
    return out
  }

  if (resolvedView === undefined) {
    return document.evolutions.map(entry => ({
      ...entry,
      undone: undone.has(entry.id),
      undoBlocked: undoBlocked(entry),
      after: resolveAfter(entry.newIds),
    }))
  }

  return document.evolutions
    .filter(entry => entry.newIds.length > 0
      ? entry.newIds.some(id => visibleRow(recordById.get(id)))
      : visibleRow(entry.before[0]))
    .map((entry) => {
      const visibleNewIds = entry.newIds.filter(id => visibleRow(recordById.get(id)))
      return {
        ...entry,
        undone: undone.has(entry.id),
        undoBlocked: undoBlocked(entry),
        before: entry.before.filter(visibleRow).map(row => redactHiddenRecordLinks(row, recordById, visibleRow)),
        guards: entry.guards.filter(visibleRow).map(row => redactHiddenRecordLinks(row, recordById, visibleRow)),
        oldIds: entry.oldIds.filter(id => visibleRow(recordById.get(id))),
        newIds: visibleNewIds,
        after: resolveAfter(visibleNewIds),
      }
    })
}
