/** 单次文档读取的有效性判定，不跨文档保留状态或缓存。 */
import type { MemoryDocument } from './durable.ts'
import type { MemoryId } from './types.ts'

/**
 * 对固定快照生成有效性查询；共享祖先只求值一次，环及失效祖先均返回 false。
 * @param document - 本次同步读取期间不被原地修改的记录快照。
 * @returns 本次快照内复用结果的查询函数；不能跨文档更新沿用。
 */
export function memoryValidity(document: Pick<MemoryDocument, 'records'>): (id: MemoryId) => boolean {
  const records = new Map(document.records.map(item => [item.id, item]))
  const results = new Map<MemoryId, boolean>()
  const visiting = new Set<MemoryId>()
  const active = (id: MemoryId): boolean => {
    const known = results.get(id)
    if (known !== undefined) return known
    if (visiting.has(id)) return false
    const item = records.get(id)
    if (item?.status !== 'active') { results.set(id, false); return false }
    visiting.add(id)
    const valid = (item.derivedFrom ?? []).every(parent => active(parent))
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
 * @returns 判断条目是否属于该根及其派生事实的函数；单次构建为线性遍历。
 */
export function factDependency(document: Pick<MemoryDocument, 'records'>, factId: MemoryId): (id: MemoryId) => boolean {
  const records = new Map(document.records.map(item => [item.id, item]))
  const children = new Map<MemoryId, Set<MemoryId>>()
  for (const item of document.records) {
    for (const parentId of item.derivedFrom ?? []) {
      const parent = records.get(parentId)
      if (parent === undefined) continue
      const descendants = children.get(parent.factId) ?? new Set<MemoryId>()
      descendants.add(item.factId)
      children.set(parent.factId, descendants)
    }
  }
  const affected = new Set<MemoryId>([factId])
  const pending = [factId]
  for (let index = 0; index < pending.length; index++) {
    for (const child of children.get(pending[index]!) ?? []) {
      if (!affected.has(child)) { affected.add(child); pending.push(child) }
    }
  }
  return id => {
    const item = records.get(id)
    return item !== undefined && affected.has(item.factId)
  }
}
