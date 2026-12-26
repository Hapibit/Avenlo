/** 单次文档读取的有效性判定，不跨文档保留状态或缓存。 */
import type { MemoryDocument } from './durable.ts'
import type { MemoryId, MemoryRecord } from './types.ts'

/**
 * 判断单条记忆记录在指定时刻 `nowMs` 是否处于双时态有效区间 `[validFrom, validTo)` 内。
 * - `validTo !== undefined && Date.parse(validTo) <= nowMs` 视为已失效；
 * - `validFrom !== undefined && Date.parse(validFrom) > nowMs` 视为尚未生效；
 * - 缺省边界向后兼容 format1/2 旧记录。
 * @param record - 含可选 `validFrom` / `validTo` 字段的记忆记录摘要。
 * @param nowMs - 判定时刻（Unix 毫秒），默认当前系统时间。
 * @returns 记录在 `nowMs` 有效时返回 `true`。
 */
export function isRecordValidAtTime(
  record: Pick<MemoryRecord, 'validFrom' | 'validTo' | 'supersededAt'>,
  nowMs = Date.now(),
): boolean {
  const txEnd = record.supersededAt ?? record.validTo
  if (txEnd !== undefined) {
    const validToMs = Date.parse(txEnd)
    if (Number.isFinite(validToMs) && validToMs <= nowMs) return false
  }
  if (record.validFrom !== undefined) {
    const validFromMs = Date.parse(record.validFrom)
    if (Number.isFinite(validFromMs) && validFromMs > nowMs) return false
  }
  return true
}

const EMPTY_ID_SET: ReadonlySet<MemoryId> = new Set<MemoryId>()

// 每次查询只读取一次来源字段；历史只沿当前版本选择的分支，不反走supersededBy。
function factHistory(document: Pick<MemoryDocument, 'records'>) {
  const records = new Map(document.records.map(row => [row.id, row]))
  const derived = new Map<MemoryId, readonly MemoryId[]>()
  const history = new Map<MemoryId, readonly MemoryId[]>()
  const current = new Map<MemoryId, MemoryId[]>()
  for (const row of document.records) {
    if (row.derivedFrom !== undefined && row.derivedFrom.length > 0) derived.set(row.id, row.derivedFrom)
    if (row.historyFrom !== undefined && row.historyFrom.length > 0) history.set(row.id, row.historyFrom)
    else if (row.replaces !== undefined) history.set(row.id, [row.replaces])
    const family = current.get(row.factId)
    const head = family?.[0]
    const active = head !== undefined && records.get(head)?.status === 'active'
    if (row.status === 'active') {
      if (family !== undefined && active) family.push(row.id)
      else current.set(row.factId, [row.id])
    } else if (!active) current.set(row.factId, [row.id])
  }
  const cache = new Map<MemoryId, ReadonlySet<MemoryId> | undefined>()
  const parents = (id: MemoryId): ReadonlySet<MemoryId> | undefined => {
    if (cache.has(id)) return cache.get(id)
    const directRow = records.get(id)
    if (directRow === undefined) { cache.set(id, undefined); return undefined }
    const directSources = derived.get(id)
    const directAncestors = directRow.approvedBy === 'owner-move' ? undefined : history.get(id)
    if (directSources === undefined && directAncestors === undefined) {
      cache.set(id, EMPTY_ID_SET)
      return EMPTY_ID_SET
    }
    const visited = new Set<MemoryId>(), included = new Set<MemoryId>(), pending = [id]
    const edges = new Map<MemoryId, Set<MemoryId>>()
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      if (visited.has(next)) continue
      const row = records.get(next)
      if (row === undefined) { cache.set(id, undefined); return undefined }
      const sources = derived.get(next) ?? []
      const ancestors = history.get(next) ?? []
      visited.add(next); included.add(row.factId)
      const dependencies = edges.get(row.factId) ?? new Set<MemoryId>()
      for (const parentId of sources) {
        const parent = records.get(parentId)
        if (parent === undefined) { cache.set(id, undefined); return undefined }
        dependencies.add(parent.factId)
      }
      edges.set(row.factId, dependencies)
      // `owner-move` 在迁移/复核时已将当时存活的有效外部父依赖显式物化至自身 derivedFrom，不再回溯已被修剪的归档历史父依赖。
      if (row.approvedBy !== 'owner-move') pending.push(...ancestors)
    }
    // 合入的来源不必另有active行，但内部自环/互相派生仍然无效。
    const checked = new Set<MemoryId>(), visiting = new Set<MemoryId>()
    const acyclic = (root: MemoryId): boolean => {
      if (visiting.has(root)) return false
      if (checked.has(root)) return true
      visiting.add(root)
      for (const parent of edges.get(root) ?? []) if (included.has(parent) && !acyclic(parent)) return false
      visiting.delete(root); checked.add(root)
      return true
    }
    if (![...included].every(acyclic)) { cache.set(id, undefined); return undefined }
    const external = new Set<MemoryId>()
    for (const dependencies of edges.values()) for (const parent of dependencies) if (!included.has(parent)) external.add(parent)
    cache.set(id, external)
    return external
  }
  return { records, derived, current, parents }
}

/**
 * 对固定快照生成有效性查询；当前行及其定向历史的外部来源均须有效，环返回false。
 * @param document - 本次同步读取期间不被原地修改的记录快照。
 * @returns 本次快照内复用结果的查询函数；不能跨文档更新沿用。
 */
export function memoryValidity(document: Pick<MemoryDocument, 'records'>): (id: MemoryId) => boolean {
  const { records, derived, current, parents } = factHistory(document)
  const now = Date.now()
  const results = new Map<MemoryId, boolean>()
  const visiting = new Set<MemoryId>()
  const rootResults = new Map<MemoryId, boolean>(), rootVisiting = new Set<MemoryId>()
  const activeRoot = (root: MemoryId): boolean => {
    const known = rootResults.get(root)
    if (known !== undefined) return known
    if (rootVisiting.has(root)) return false
    rootVisiting.add(root)
    const valid = (current.get(root) ?? []).some(id => active(id))
    rootVisiting.delete(root); rootResults.set(root, valid)
    return valid
  }
  const active = (id: MemoryId): boolean => {
    const known = results.get(id)
    if (known !== undefined) return known
    if (visiting.has(id)) return false
    const item = records.get(id)
    if (item?.status !== 'active' || (item.expiresAt !== undefined && Date.parse(item.expiresAt) <= now)) { results.set(id, false); return false }
    visiting.add(id)
    const dependencies = parents(id)
    const ownDerived = derived.get(id)
    const valid = dependencies !== undefined
      && (dependencies.size === 0 || [...dependencies].every(activeRoot))
      && (ownDerived === undefined || ownDerived.every(parent => active(parent)))
    visiting.delete(id)
    results.set(id, valid)
    return valid
  }
  return active
}

/**
 * 以事实身份计算持久派生关系的闭包，与忘记/取代传播使用同一规则。
 * @param document - 当前固定文档，包含各事实的历史版本及显式派生链接。
 * @param factId - 即将停用的事实根。
 * @returns 判断条目是否属于该根及其当前历史分支派生事实的函数。
 */
export function factDependency(document: Pick<MemoryDocument, 'records'>, factId: MemoryId): (id: MemoryId) => boolean {
  const { records, current, parents } = factHistory(document)
  const children = new Map<MemoryId, Set<MemoryId>>()
  for (const [root, versions] of current) {
    for (const id of versions) for (const parent of parents(id) ?? []) {
      const descendants = children.get(parent) ?? new Set<MemoryId>()
      descendants.add(root)
      children.set(parent, descendants)
    }
  }
  const affected = new Set<MemoryId>([factId])
  const pending = [factId]
  for (const root of pending) {
    for (const child of children.get(root) ?? []) {
      if (!affected.has(child)) { affected.add(child); pending.push(child) }
    }
  }
  return (id) => {
    const item = records.get(id)
    return item !== undefined && affected.has(item.factId)
  }
}

/**
 * 追溯一个明确版本的历史来源，不把历史边当作有效依赖。
 * @param document - 包含历史版本的固定文档。
 * @param id - 明确版本身份；undo的分支只追自己的historyFrom。
 * @returns 包含本版本的历史来源身份，环只访问一次，悬空来源拒绝。
 */
export function historySources(document: Pick<MemoryDocument, 'records'>, id: MemoryId): MemoryId[] {
  const records = new Map(document.records.map(row => [row.id, row]))
  const visited = new Set<MemoryId>(), pending = [id]
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    if (visited.has(current)) continue
    const row = records.get(current)
    if (row === undefined) throw new Error('memory: 历史来源缺失，不能确认清理范围。')
    visited.add(current)
    pending.push(...row.historyFrom ?? (row.replaces === undefined ? [] : [row.replaces]))
  }
  return [...visited]
}

/**
 * 忘记明确版本的历史来源及派生，旧合并行不反向绑定undo恢复的独立分支。
 * @param document - 提交前固定长期文档。
 * @param input - 用户明确选择的版本身份。
 * @returns 所有受影响行与应删除的来源事实根。
 */
export function forgetAffected(document: Pick<MemoryDocument, 'records'>, input: readonly MemoryId[]): { ids: Set<MemoryId>; roots: Set<MemoryId> } {
  const records = new Map(document.records.map(row => [row.id, row]))
  const roots = new Set<MemoryId>(), ids = new Set<MemoryId>(), expanded = new Set<MemoryId>(), pending = [...input]
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (expanded.has(id)) continue
    expanded.add(id)
    for (const history of historySources(document, id)) {
      const record = records.get(history)
      if (record === undefined) throw new Error('memory: 历史来源缺失，不能确认清理范围。')
      const root = record.factId
      if (roots.has(root)) continue
      roots.add(root)
      const depends = factDependency(document, root)
      for (const row of document.records) {
        if (!depends(row.id)) continue
        ids.add(row.id)
        // 派生只失效；只有同一来源事实的当前版本继续扩展合并历史。
        if (row.factId === root && row.status === 'active' && !expanded.has(row.id)) pending.push(row.id)
      }
    }
  }
  return { ids, roots }
}
