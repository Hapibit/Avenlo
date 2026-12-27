/**
 * 电脑侧核心记忆遗忘/更正/合并落盘时，在同一 SQLite `BEGIN IMMEDIATE` 事务内
 * 联动清理或更新 `qq_core_memory_bridge` 与 `qq_scoped_memories` 投影行。
 */
import type { StatementSync } from 'node:sqlite'
import { sliceSafeUtf16 } from './internal-helpers.ts'
import type { MemoryId, MemoryRecord } from './types.ts'

const RETIRED_MEMORY_STATUSES: ReadonlySet<MemoryRecord['status']> = new Set([
  'deleted',
  'invalidated',
  'superseded',
  'expired',
])
const QQ_SCOPED_CONTENT_MAX_UTF16 = 2_000

/** 增量联动 QQ 桥接表所需的可选脏记录与显式删除集合。 */
export interface QqBridgeSyncDiffOptions {
  readonly dirtyRecordIds?: ReadonlySet<MemoryId> | undefined
  readonly deletedRecordIds?: ReadonlySet<MemoryId> | undefined
  readonly beforeById?: ReadonlyMap<MemoryId, MemoryRecord> | undefined
}

function resolveEligibleQqReplacement(
  retiredRow: MemoryRecord,
  nextById: ReadonlyMap<MemoryId, MemoryRecord>,
): MemoryRecord | undefined {
  let initialTargetId: MemoryId | undefined
  if (retiredRow.status === 'superseded') initialTargetId = retiredRow.supersededBy
  else if (retiredRow.status === 'invalidated') initialTargetId = retiredRow.invalidatedBy
  if (initialTargetId === undefined || initialTargetId === retiredRow.id) return undefined
  let current = nextById.get(initialTargetId)
  if (current === undefined) return undefined
  if (retiredRow.status === 'invalidated') {
    const isDirect = current.replaces === retiredRow.id
      || current.historyFrom?.includes(retiredRow.id) === true
      || current.factId === retiredRow.factId
    if (!isDirect) return undefined
  }
  const visited = new Set<MemoryId>([retiredRow.id])
  while (current !== undefined && current.status === 'superseded' && current.supersededBy !== undefined) {
    if (visited.has(current.id)) return undefined
    visited.add(current.id)
    current = nextById.get(current.supersededBy)
  }
  if (current === undefined || current.status !== 'active') return undefined
  if (
    current.scope.kind !== 'global'
    || current.category === 'ai_background'
    || current.source.nature === 'fictional'
  ) {
    return undefined
  }
  return current
}

/**
 * 电脑侧遗忘/更正/合并落盘时，在同事务联动清理或更新 `qq_core_memory_bridge` 与 `qq_scoped_memories`；
 * 无表或无退役变化时零开销 no-op。
 * @param prepare - 当前 SQLite 事务内的语句预编译函数。
 * @param beforeRecords - 变更前的记忆记录列表。
 * @param nextRecords - 变更后的记忆记录列表。
 * @param options - 可选显式脏 ID 与显式删除 ID 集合。
 * @returns 本次联动删除与更新的 QQ 桥接行数。
 */
export function syncQqBridgeForMemoryChangesInTx(
  prepare: (sql: string) => StatementSync,
  beforeRecords: readonly MemoryRecord[],
  nextRecords: readonly MemoryRecord[],
  options?: QqBridgeSyncDiffOptions,
): { readonly deletedCount: number; readonly updatedCount: number } {
  const retiredRows: MemoryRecord[] = []
  const removedIds: MemoryId[] = []
  let nextById: Map<MemoryId, MemoryRecord> | undefined
  if (options?.dirtyRecordIds !== undefined) {
    let beforeLookup = options.beforeById
    const getBefore = (id: MemoryId): MemoryRecord | undefined => {
      if (beforeLookup === undefined) {
        const built = new Map<MemoryId, MemoryRecord>()
        for (const row of beforeRecords) built.set(row.id, row)
        beforeLookup = built
      }
      return beforeLookup.get(id)
    }
    if (options.dirtyRecordIds.size > 0) {
      for (const row of nextRecords) {
        if (!options.dirtyRecordIds.has(row.id) || !RETIRED_MEMORY_STATUSES.has(row.status)) continue
        const prev = getBefore(row.id)
        if (prev !== undefined && prev.status !== row.status) retiredRows.push(row)
      }
    }
    if (options.deletedRecordIds !== undefined) {
      for (const id of options.deletedRecordIds) removedIds.push(id)
    }
  } else {
    const sharedLen = Math.min(beforeRecords.length, nextRecords.length)
    let hasUnmatchedBefore = beforeRecords.length > sharedLen
    for (let i = 0; i < sharedLen && !hasUnmatchedBefore; i += 1) {
      if (beforeRecords[i] !== nextRecords[i]) hasUnmatchedBefore = true
    }
    if (!hasUnmatchedBefore) return { deletedCount: 0, updatedCount: 0 }
    const beforeById = new Map<MemoryId, MemoryRecord>()
    for (const row of beforeRecords) beforeById.set(row.id, row)
    nextById = new Map<MemoryId, MemoryRecord>()
    for (const row of nextRecords) nextById.set(row.id, row)
    for (const row of nextRecords) {
      if (!RETIRED_MEMORY_STATUSES.has(row.status)) continue
      const prev = beforeById.get(row.id)
      if (prev !== undefined && prev.status !== row.status) retiredRows.push(row)
    }
    for (const prev of beforeRecords) {
      if (!nextById.has(prev.id)) removedIds.push(prev.id)
    }
  }
  if (retiredRows.length === 0 && removedIds.length === 0) return { deletedCount: 0, updatedCount: 0 }
  if (nextById === undefined) {
    nextById = new Map<MemoryId, MemoryRecord>()
    for (const row of nextRecords) nextById.set(row.id, row)
  }
  const qqTableSql = "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN "
    + "('qq_core_memory_bridge', 'qq_scoped_memories', 'qq_persona_evidence_links')"
  const qqTableRows = prepare(qqTableSql).all() as { name?: string }[]
  const qqTables = new Set(qqTableRows.map(r => r.name).filter((n): n is string => typeof n === 'string'))
  if (!qqTables.has('qq_core_memory_bridge') || !qqTables.has('qq_scoped_memories')) {
    return { deletedCount: 0, updatedCount: 0 }
  }
  const selectBridge = prepare('SELECT qq_memory_id FROM qq_core_memory_bridge WHERE core_memory_id = ?')
  const deleteBridge = prepare('DELETE FROM qq_core_memory_bridge WHERE qq_memory_id = ?')
  const deleteScoped = prepare('DELETE FROM qq_scoped_memories WHERE id = ?')
  const deleteEvidence = qqTables.has('qq_persona_evidence_links')
    ? prepare('DELETE FROM qq_persona_evidence_links WHERE memory_id = ?')
    : undefined
  const updateScoped = prepare('UPDATE qq_scoped_memories SET content = ? WHERE id = ?')
  const updateBridge = prepare('UPDATE qq_core_memory_bridge SET core_memory_id = ? WHERE qq_memory_id = ?')
  let deletedCount = 0
  let updatedCount = 0
  const removeQqRow = (qqMemoryId: number): void => {
    deleteEvidence?.run(qqMemoryId)
    deleteScoped.run(qqMemoryId)
    deleteBridge.run(qqMemoryId)
    deletedCount += 1
  }
  for (const retired of retiredRows) {
    const bridge = selectBridge.get(retired.id) as { qq_memory_id?: number } | undefined
    if (bridge === undefined || typeof bridge.qq_memory_id !== 'number') continue
    const qqMemoryId = bridge.qq_memory_id
    const replacement = resolveEligibleQqReplacement(retired, nextById)
    if (replacement === undefined) {
      removeQqRow(qqMemoryId)
      continue
    }
    const nextContent = sliceSafeUtf16(replacement.text.trim(), QQ_SCOPED_CONTENT_MAX_UTF16).trim()
    if (nextContent.length === 0) {
      removeQqRow(qqMemoryId)
      continue
    }
    const existingReplacementBridge = selectBridge.get(replacement.id) as { qq_memory_id?: number } | undefined
    if (existingReplacementBridge !== undefined && typeof existingReplacementBridge.qq_memory_id === 'number') {
      if (existingReplacementBridge.qq_memory_id !== qqMemoryId) {
        updateScoped.run(nextContent, existingReplacementBridge.qq_memory_id)
        removeQqRow(qqMemoryId)
      } else {
        updateScoped.run(nextContent, qqMemoryId)
      }
      updatedCount += 1
    } else {
      updateScoped.run(nextContent, qqMemoryId)
      updateBridge.run(replacement.id, qqMemoryId)
      updatedCount += 1
    }
  }
  for (const removedId of removedIds) {
    const bridge = selectBridge.get(removedId) as { qq_memory_id?: number } | undefined
    if (bridge !== undefined && typeof bridge.qq_memory_id === 'number') removeQqRow(bridge.qq_memory_id)
  }
  return { deletedCount, updatedCount }
}
