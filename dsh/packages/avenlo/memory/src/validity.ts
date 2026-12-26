/** 单次文档读取的有效性判定，不跨文档保留状态或缓存。 */
import type { MemoryDocument } from './durable.ts'
import type { MemoryId, MemoryRecord } from './types.ts'

/**
 * 判断单条记忆记录在指定时刻 `nowMs` 是否处于事务有效区间 `[validFrom, validTo)` 内。
 * - `validTo !== undefined && Date.parse(validTo) <= nowMs` 视为已失效；
 * - `validFrom !== undefined && Date.parse(validFrom) > nowMs` 视为尚未生效；
 * - 缺省边界向后兼容 format1/2 旧记录；保留纯事务轴判定以兼容 `coexist_evolved` 双活契约。
 * @param record - 含可选 `validFrom` / `validTo` / `supersededAt` 字段的记忆记录摘要。
 * @param nowMs - 判定时刻（Unix 毫秒），默认当前系统时间。
 * @returns 记录在 `nowMs` 事务轴有效时返回 `true`。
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

/** 双时态时间旅行查询条件。 */
export interface BiTemporalQuery {
  /** 现实世界事件发生时刻（验证事件本身在该时间点是否成立）。 */
  readonly eventAt?: string
  /** 系统认知截点（验证系统在该历史时刻是否已写入且尚未被取代）。 */
  readonly asOf?: string
  /** 可选自然语言查询文本；未显式传 `eventAt` 时用于识别历史时间线索（如“去年/之前/last year/back in 2024”）。 */
  readonly queryText?: string
}

/** 双时态有效性评估结果（`isHistorical` 仅用于 `<recalled_memory>` 标注 `[historical]`，严禁改写 `<core_memory>`）。 */
export interface BiTemporalValidityResult {
  /** 记录在当前双时态查询条件下是否有效。 */
  readonly valid: boolean
  /** 记录是否属于已闭合/已取代的历史事实（仅历史查询路径为 `true`）。 */
  readonly isHistorical: boolean
}

/** 双时态校验所需的记忆记录最小字段切片。 */
export type BiTemporalRecordSlice = Pick<
  MemoryRecord,
  'status' | 'createdAt' | 'lastUsedAt' | 'expiresAt' | 'validFrom' | 'validTo' | 'occurredFrom' | 'occurredTo' | 'supersededAt'
>

const HISTORICAL_CUE_ZH_RE = new RegExp([
  '(?:去年|前年|上个?月|上(?:周|星期)|以前|之前|从前|曾经|过去|早些?年|当年|原先|原本|最初|',
  '历史(?:上)?|那时候|那时|前几年|几(?:年|个月|周)前)',
].join(''), 'u')
const HISTORICAL_CUE_EN_RE = new RegExp([
  String.raw`\b(?:last\s+(?:year|month|week|decade|quarter|spring|summer|autumn|fall|winter)|`,
  String.raw`back\s+in\s+(?:19|20)\d{2}|previously|historically|formerly|used\s+to|`,
  String.raw`back\s+then|at\s+that\s+time|in\s+the\s+past|`,
  String.raw`(?:\d+\s+)?(?:years?|months?|weeks?)\s+ago)\b`,
].join(''), 'iu')
const EXPLICIT_YEAR_MENTION_RE = /(?:((?:19|20)\d{2})\s*年|\bin\s+((?:19|20)\d{2})\b)/giu

function parseBiTemporalIsoMs(value?: string): number | undefined {
  if (value === undefined || value.trim().length === 0) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * 检测自然语言查询是否包含中英文历史时间线索（如 `去年`/`之前`/`以前`/`last year`/`back in 2024`/`previously`/`historically`/`formerly`），
 * 对现在时查询保持零误触发。
 * @param query - 待检测的自然语言查询文本。
 * @param nowIso - 可选当前参照时间（ISO UTC），用于判断显式年份是否为过去年份。
 * @returns 含历史时间意图时返回 `true`。
 */
export function hasHistoricalTimeCue(query?: string, nowIso?: string): boolean {
  if (query === undefined) return false
  const trimmed = query.normalize('NFKC').trim()
  if (trimmed.length === 0) return false
  if (HISTORICAL_CUE_ZH_RE.test(trimmed) || HISTORICAL_CUE_EN_RE.test(trimmed)) return true
  const nowMs = parseBiTemporalIsoMs(nowIso) ?? Date.now()
  const currentYear = new Date(nowMs).getUTCFullYear()
  EXPLICIT_YEAR_MENTION_RE.lastIndex = 0
  for (const match of trimmed.matchAll(EXPLICIT_YEAR_MENTION_RE)) {
    const yearStr = match[1] ?? match[2]
    if (yearStr === undefined) continue
    const year = Number(yearStr)
    if (Number.isFinite(year) && year < currentYear) return true
  }
  return false
}

/**
 * 统一评估单条记忆在双时态（事务轴 `[validFrom, validTo)` × 事件轴 `[occurredFrom, occurredTo)`）下的有效性及历史标记。
 * - 默认无 `eventAt` 且无历史时间线索时，同时强制事务轴与事件轴校验，屏蔽已闭合历史幽灵事实（`occurredTo <= nowIso`）。
 * - 显式传入 `eventAt` 或检测到历史时间线索时，允许命中历史事实并返回 `isHistorical: true` 供 `<recalled_memory>` 标注 `[historical]`。
 * @param record - 记忆记录双时态时间字段切片。
 * @param query - 双时态查询对象或原始查询文本。
 * @param nowIso - 可选当前参照时间（ISO UTC），默认当前系统时间。
 * @returns `{ valid, isHistorical }` 双时态判定结果。
 */
export function evaluateBiTemporalValidity(
  record: BiTemporalRecordSlice,
  query: BiTemporalQuery | string = {},
  nowIso?: string,
): BiTemporalValidityResult {
  const normalizedQuery: BiTemporalQuery = typeof query === 'string' ? { queryText: query } : query
  const hasEventAt = normalizedQuery.eventAt !== undefined
  const hasAsOf = normalizedQuery.asOf !== undefined
  const eventMs = hasEventAt ? parseBiTemporalIsoMs(normalizedQuery.eventAt) : undefined
  const asOfMs = hasAsOf ? parseBiTemporalIsoMs(normalizedQuery.asOf) : undefined
  if (hasEventAt && eventMs === undefined) return { valid: false, isHistorical: false }
  if (hasAsOf && asOfMs === undefined) return { valid: false, isHistorical: false }

  const nowMs = parseBiTemporalIsoMs(nowIso) ?? Date.now()
  const historicalCue = !hasEventAt && hasHistoricalTimeCue(normalizedQuery.queryText, nowIso)
  const ingestMs = parseBiTemporalIsoMs(record.createdAt) ?? 0
  let txEndMs = parseBiTemporalIsoMs(record.supersededAt)
  if (txEndMs === undefined && record.status !== 'active') {
    const fallbackEnd = record.status === 'deleted' || record.status === 'invalidated' ? record.lastUsedAt : undefined
    txEndMs = parseBiTemporalIsoMs(record.validTo) ?? parseBiTemporalIsoMs(fallbackEnd)
  }

  if (asOfMs !== undefined) {
    if (asOfMs < ingestMs) return { valid: false, isHistorical: false }
    if (txEndMs !== undefined && asOfMs >= txEndMs) return { valid: false, isHistorical: false }
  } else {
    if (record.status === 'deleted' || record.status === 'invalidated') return { valid: false, isHistorical: false }
    if (!hasEventAt && !historicalCue && record.status !== 'active') return { valid: false, isHistorical: false }
  }

  const evStartMs = parseBiTemporalIsoMs(record.occurredFrom) ?? parseBiTemporalIsoMs(record.validFrom) ?? ingestMs
  const evEndMs = parseBiTemporalIsoMs(record.occurredTo)
    ?? parseBiTemporalIsoMs(record.validTo)
    ?? parseBiTemporalIsoMs(record.expiresAt)
    ?? (record.status === 'superseded' ? parseBiTemporalIsoMs(record.supersededAt) : undefined)

  if (hasEventAt && eventMs !== undefined) {
    if (eventMs < evStartMs) return { valid: false, isHistorical: false }
    if (evEndMs !== undefined && eventMs >= evEndMs) return { valid: false, isHistorical: false }
    const isHistorical = record.status === 'superseded' || (evEndMs !== undefined && evEndMs <= nowMs)
    return { valid: true, isHistorical }
  }

  if (historicalCue) {
    const checkNowMs = asOfMs ?? nowMs
    const occurredStartMs = parseBiTemporalIsoMs(record.occurredFrom)
    const validStartMs = parseBiTemporalIsoMs(record.validFrom)
    if (occurredStartMs !== undefined && checkNowMs < occurredStartMs) return { valid: false, isHistorical: false }
    if (validStartMs !== undefined && checkNowMs < validStartMs) return { valid: false, isHistorical: false }
    const closedEventEndMs = parseBiTemporalIsoMs(record.occurredTo) ?? parseBiTemporalIsoMs(record.validTo)
    const isClosedHistorical = record.status === 'superseded'
      || (closedEventEndMs !== undefined && closedEventEndMs <= checkNowMs)
    if (isClosedHistorical) return { valid: true, isHistorical: true }
    const expiresMs = parseBiTemporalIsoMs(record.expiresAt)
    if (expiresMs !== undefined && checkNowMs >= expiresMs) return { valid: false, isHistorical: false }
    return { valid: true, isHistorical: false }
  }

  const checkMs = asOfMs ?? nowMs
  const validStartMs = parseBiTemporalIsoMs(record.validFrom)
  const validEndMs = parseBiTemporalIsoMs(record.validTo)
  const occurredStartMs = parseBiTemporalIsoMs(record.occurredFrom)
  const occurredEndMs = parseBiTemporalIsoMs(record.occurredTo)
  const expiresMs = parseBiTemporalIsoMs(record.expiresAt)

  if (validStartMs !== undefined && checkMs < validStartMs) return { valid: false, isHistorical: false }
  if (validEndMs !== undefined && checkMs >= validEndMs) return { valid: false, isHistorical: false }
  if (occurredStartMs !== undefined && checkMs < occurredStartMs) return { valid: false, isHistorical: false }
  if (occurredEndMs !== undefined && checkMs >= occurredEndMs) return { valid: false, isHistorical: false }
  if (expiresMs !== undefined && checkMs >= expiresMs) return { valid: false, isHistorical: false }
  if (!hasAsOf) {
    const supMs = parseBiTemporalIsoMs(record.supersededAt)
    if (supMs !== undefined && checkMs >= supMs) return { valid: false, isHistorical: false }
  }
  return { valid: true, isHistorical: false }
}

/**
 * 判断一条记忆在双时态（事务轴 × 事件轴）坐标系下是否成立；默认同时校验 `[validFrom, validTo)` 与 `[occurredFrom, occurredTo)`。
 * @param record - 记忆记录双时态时间字段切片。
 * @param query - 双时态查询对象或原始查询文本。
 * @param nowIso - 可选当前参照时间（ISO UTC），默认当前系统时间。
 * @returns 记录在当前双时态查询条件下有效时返回 `true`。
 */
export function isRecordValidBiTemporal(
  record: BiTemporalRecordSlice,
  query: BiTemporalQuery | string = {},
  nowIso?: string,
): boolean {
  return evaluateBiTemporalValidity(record, query, nowIso).valid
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
