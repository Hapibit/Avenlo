/** 记忆存储的只读查询、总览过滤分页、演化视图、巩固上下文与词法/混合召回排序逻辑。 */
import { isDeepStrictEqual } from 'node:util'
import { createBM25Index, STOP_HAN_CHARS, type WeightedToken } from './bm25.ts'
import { memoryId, type MemoryDocument } from './durable.ts'
import type { ResolvedMemoryEmbedding } from './embedding.ts'
import { contentRevision, needsSensitiveConfirmation, visible as inScope } from './evolution.ts'
import { preferenceScore } from './preferences.ts'
import { closureRootsOf, effectiveRecordDomain } from './store-evolution.ts'
import type {
  MemoryCategory,
  MemoryDraft,
  MemoryEvolutionView,
  MemoryId,
  MemoryOverview,
  MemoryOwnerFilter,
  MemoryOwnerQuery,
  MemoryPreference,
  MemoryProposal,
  MemoryRecallStrategy,
  MemoryRecord,
  MemoryScope,
  MemoryView,
  RecentNote,
} from './types.ts'
import { factDependency, memoryValidity } from './validity.ts'

/** 跨工作区按需检索返回的单条命中结果。 */
export interface CrossWorkspaceRecallHit {
  /** 命中的外部工作区记忆副本。 */
  readonly record: MemoryRecord
  /** 来源工作区标识。 */
  readonly sourceWorkspaceId: string
}

/** 总览响应中的嵌入与召回策略摘要字段集合。 */
export type EmbeddingOverviewFields = Pick<
  MemoryOverview,
  'recallMode' | 'embeddingMode' | 'bailianAuthorized' | 'remoteAuthorized' | 'recallStrategy'
>

/**
 * 校验总览查询对象的关键词长度、来源、类别、历史状态、领域、掌握度与路径过滤值是否合法。
 * @param query - 待校验的原始查询对象。
 * @returns 所有字段类型和枚举值合法时返回 true。
 */
function validSearchQuery(query: unknown): boolean {
  if (query === null || typeof query !== 'object') return false
  const { text, source, category, historyStatus, domain, mastery, filePath } = query as Record<string, unknown>
  return typeof text === 'string' && text.length <= 256 && ['all', 'conversation', 'manual'].some(value => value === source)
    && ['all', 'user_fact', 'ai_background', 'shared_experience'].some(value => value === (category ?? 'all'))
    && ['all', 'active', 'superseded', 'deleted', 'invalidated', 'expired', 'needs_reverify', 'stale_suspect'].some(value => value === (historyStatus ?? 'all'))
    && ['all', 'daily', 'project', 'study'].some(value => value === (domain ?? 'all'))
    && ['all', 'active', 'weak', 'reviewing', 'mastered', 'resolved'].some(value => value === (mastery ?? 'all'))
    && (filePath === undefined || (typeof filePath === 'string' && filePath.length <= 256))
}

/**
 * 校验总览接口的范围过滤、页码及查询参数，并按 owner / session 入口抛出对应精确错误消息。
 * @param filter - 范围种类过滤。
 * @param pages - 待校验的四个页码数组。
 * @param query - 查询与筛选条件。
 * @param mode - 入口类别（`owner` 或 `session`）。
 */
export function validateOverviewParams(
  filter: MemoryOwnerFilter,
  pages: readonly [number, number, number, number],
  query: MemoryOwnerQuery,
  mode: 'owner' | 'session',
): void {
  const validFilter = ['all', 'global', 'workspace', 'session'].includes(filter)
  const validPages = pages.every(p => Number.isSafeInteger(p) && p >= 0)
  if (!validFilter || !validPages) {
    throw new Error(mode === 'owner' ? 'memory: invalid owner page' : 'memory: 页码必须是非负整数且范围过滤有效。')
  }
  if (!validSearchQuery(query)) {
    throw new Error(mode === 'owner' ? 'memory: invalid owner search' : 'memory: invalid session search')
  }
}

/**
 * 计算文档中所有 active 记录未来时间边界（`expiresAt`、`validFrom`、`validTo`）的最早时间戳（用于内存缓存失效边界）。
 * @param document - 当前记忆文档快照。
 * @param now - 当前时间戳（毫秒）。
 * @returns 最早未来到期或生效切换时间戳；无未来时间边界时返回 `Number.POSITIVE_INFINITY`。
 */
export function computeMinExpiresAt(document: MemoryDocument, now: number): number {
  let minBoundary = Number.POSITIVE_INFINITY
  for (const row of document.records) {
    if (row.status !== 'active') continue
    if (row.expiresAt !== undefined) {
      const ts = Date.parse(row.expiresAt)
      if (Number.isFinite(ts) && ts > now && ts < minBoundary) {
        minBoundary = ts
      }
    }
    if (row.validTo !== undefined) {
      const ts = Date.parse(row.validTo)
      if (Number.isFinite(ts) && ts > now && ts < minBoundary) {
        minBoundary = ts
      }
    }
    if (row.validFrom !== undefined) {
      const ts = Date.parse(row.validFrom)
      if (Number.isFinite(ts) && ts > now && ts < minBoundary) {
        minBoundary = ts
      }
    }
  }
  return minBoundary
}

/**
 * 根据实时生效的嵌入路由与召回策略构造总览接口展示的状态字段。
 * @param current - 当前解析得到的嵌入路由配置。
 * @param recallStrategy - 当前生效的召回策略。
 * @returns 总览页面所需的召回模式与授权摘要字段。
 */
export function buildEmbeddingOverviewFields(
  current: ResolvedMemoryEmbedding,
  recallStrategy: MemoryRecallStrategy,
): EmbeddingOverviewFields {
  if (current.mode === 'lexical') {
    return { recallMode: 'keyword', embeddingMode: 'lexical', recallStrategy }
  }
  if (current.mode === 'bailian') {
    return {
      recallMode: 'hybrid-configured',
      embeddingMode: 'bailian',
      bailianAuthorized: current.hasAnyAuthorizedScope,
      recallStrategy,
    }
  }
  if (current.mode === 'remote') {
    return {
      recallMode: 'hybrid-configured',
      embeddingMode: 'remote',
      remoteAuthorized: current.hasAnyAuthorizedScope,
      recallStrategy,
    }
  }
  return { recallMode: 'hybrid-configured', embeddingMode: 'local', recallStrategy }
}

/**
 * 构建判定单条演化记录是否因后续依赖或守卫变化而禁止直接撤销的谓词函数。
 * @param document - 当前记忆文档快照。
 * @returns 接收演化条目并返回是否被依赖阻塞的只读谓词。
 */
function buildUndoBlockedPredicate(
  document: MemoryDocument,
): (entry: MemoryDocument['evolutions'][number]) => boolean {
  const records = new Map(document.records.map(record => [record.id, record]))
  const active = memoryValidity(document)
  const activeByFact = new Map(document.records.filter(record => active(record.id)).map(record => [record.factId, record.id]))
  return entry => entry.newIds.some(id => !active(id)) || entry.guards.some((guard) => {
    const current = records.get(guard.id)
    const conflicting = activeByFact.get(guard.factId)
    return current === undefined || !isDeepStrictEqual(contentRevision(current), contentRevision(guard))
      || (conflicting !== undefined && !entry.newIds.includes(conflicting))
  })
}

/**
 * 构造在指定会话/工作区视图下可见的完整演化审计列表，剥离不可见私有条目并附加撤销状态。
 * @param document - 当前记忆文档快照。
 * @param resolvedView - 已解析的当前可见会话/工作区视图。
 * @returns 仅含当前可见参与记录的演化视图副本列表。
 */
export function buildVisibleEvolutions(
  document: MemoryDocument,
  resolvedView: MemoryView,
): MemoryEvolutionView[] {
  const recordById = new Map<MemoryId, MemoryRecord>()
  for (const row of document.records) {
    if (!recordById.has(row.id)) recordById.set(row.id, row)
  }
  const undone = new Set(document.evolutions.flatMap(entry => entry.undoOf === undefined ? [] : [entry.undoOf]))
  const visible = (row: MemoryRecord | undefined) => row !== undefined && inScope(row.scope, resolvedView)
  const undoBlocked = buildUndoBlockedPredicate(document)
  return structuredClone(document.evolutions.filter(entry => entry.newIds.length > 0
    ? entry.newIds.some(id => visible(recordById.get(id))) : visible(entry.before[0]))
    .map(entry => ({
      ...entry,
      undone: undone.has(entry.id),
      undoBlocked: undoBlocked(entry),
      before: entry.before.filter(visible),
      guards: entry.guards.filter(visible),
      oldIds: entry.oldIds.filter(id => visible(recordById.get(id))),
      newIds: entry.newIds.filter(id => visible(recordById.get(id))),
    })))
}

/**
 * 列出指定草稿演化目标在当前快照下会连带失效的活跃派生子项（供审批卡片完整展示影响范围）。
 * @param document - 当前记忆文档快照。
 * @param draft - 包含演化目标与冲突对端的草稿摘要。
 * @param resolvedView - 可选的已解析可见视图。
 * @returns 会连带失效的可见活跃派生记录副本列表。
 */
export function findAffectedDerivedForDraft(
  document: MemoryDocument,
  draft: Pick<MemoryDraft, 'replaces' | 'merge' | 'conflictPeerIds'>,
  resolvedView?: MemoryView,
): MemoryRecord[] {
  const roots = closureRootsOf(draft)
  if (roots.length === 0) return []
  const rootSet = new Set<MemoryId>(roots)
  const active = memoryValidity(document)
  const out: MemoryRecord[] = []
  const seen = new Set<MemoryId>()
  for (const rootId of roots) {
    const target = document.records.find(row => row.id === rootId)
    if (target === undefined) continue
    const depends = factDependency(document, target.factId)
    for (const row of document.records) {
      if (rootSet.has(row.id) || seen.has(row.id) || row.factId === target.factId) continue
      if (!active(row.id) || !depends(row.id)) continue
      if (!inScope(row.scope, resolvedView)) continue
      seen.add(row.id)
      out.push(structuredClone(row))
    }
  }
  return out
}

interface OverviewMatchers {
  readonly category: NonNullable<MemoryOwnerQuery['category']>
  readonly historyStatus: NonNullable<MemoryOwnerQuery['historyStatus']>
  readonly domain: NonNullable<MemoryOwnerQuery['domain']>
  readonly mastery: NonNullable<MemoryOwnerQuery['mastery']>
  readonly filePath: string
  readonly terms: readonly string[]
  readonly matchesQuery: (record: MemoryRecord) => boolean
  readonly matchesCategory: (record: { category: MemoryCategory }) => boolean
  readonly matchesDomain: (record: Pick<MemoryProposal, 'domain' | 'text' | 'scope' | 'source'>) => boolean
  readonly matchesMastery: (record: Pick<MemoryProposal, 'mastery'>) => boolean
  readonly matchesFilePath: (record: Pick<MemoryProposal, 'bodyRef' | 'topic'>) => boolean
}

function createOverviewMatchers(query: MemoryOwnerQuery): OverviewMatchers {
  const category = query.category ?? 'all'
  const historyStatus = query.historyStatus ?? 'all'
  const domain = query.domain ?? 'all'
  const mastery = query.mastery ?? 'all'
  const filePath = query.filePath?.trim().toLocaleLowerCase() ?? ''
  const terms = query.text.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean)
  const matchesQuery = (record: MemoryRecord): boolean => {
    const manual = record.source.kind === 'owner-ui'
    if ((query.source === 'manual' && !manual) || (query.source === 'conversation' && manual)) return false
    const tagText = record.tags === undefined || record.tags.length === 0 ? '' : record.tags.join(' ')
    const content = `${record.text}\n${record.source.detail}\n${record.topic ?? ''}\n${tagText}`.toLocaleLowerCase()
    return terms.every(term => content.includes(term))
  }
  const matchesCategory = (record: { category: MemoryCategory }): boolean =>
    category === 'all' || record.category === category
  const matchesDomain = (record: Pick<MemoryProposal, 'domain' | 'text' | 'scope' | 'source'>): boolean =>
    domain === 'all' || effectiveRecordDomain(record) === domain
  const matchesMastery = (record: Pick<MemoryProposal, 'mastery'>): boolean =>
    mastery === 'all' || (record.mastery ?? 'active') === mastery
  const matchesFilePath = (record: Pick<MemoryProposal, 'bodyRef' | 'topic'>): boolean =>
    filePath === '' || (record.bodyRef ?? '').toLocaleLowerCase().includes(filePath) || (record.topic ?? '').toLocaleLowerCase().includes(filePath)
  return {
    category,
    historyStatus,
    domain,
    mastery,
    filePath,
    terms,
    matchesQuery,
    matchesCategory,
    matchesDomain,
    matchesMastery,
    matchesFilePath,
  }
}

function clampPage(page: number, totalItems: number, pageSize: number): { readonly page: number; readonly pages: number } {
  const pages = Math.max(1, Math.ceil(totalItems / pageSize))
  return { page: Math.min(page, pages - 1), pages }
}

/**
 * 构建全局管理界面（ownerOverview）的有界筛选与分页只读快照。
 * @param params - 记忆文档、偏好、目录、近期要点、分页筛选参数及使用统计叠加回调。
 * @returns 已克隆隔离的全局管理总览对象。
 */
export function buildOwnerOverview(params: {
  readonly directory: string
  readonly memories: MemoryDocument
  readonly preferences: readonly MemoryPreference[]
  readonly recent: readonly RecentNote[]
  readonly embeddingFields: EmbeddingOverviewFields
  readonly overlayUsage: (record: MemoryRecord) => MemoryRecord
  readonly filter: MemoryOwnerFilter
  readonly pendingPage: number
  readonly approvedPage: number
  readonly historyPage: number
  readonly evolutionPage: number
  readonly query: MemoryOwnerQuery
}): MemoryOverview {
  const {
    directory,
    memories,
    preferences: preferenceItems,
    recent,
    embeddingFields,
    overlayUsage,
    filter,
    query,
  } = params
  validateOverviewParams(
    filter,
    [params.pendingPage, params.approvedPage, params.historyPage, params.evolutionPage],
    query,
    'owner',
  )
  const m = createOverviewMatchers(query)
  const matches = (scope: MemoryScope | undefined) => filter === 'all' || (scope?.kind ?? 'global') === filter
  const active = memoryValidity(memories)
  const pending = memories.drafts.filter(
    r => matches(r.scope) && m.matchesCategory(r) && m.matchesDomain(r) && m.matchesMastery(r) && m.matchesFilePath(r),
  )
  const preferences = new Map(preferenceItems.map(item => [item.factId, item]))
  const approved = memories.records
    .filter(
      r => active(r.id)
        && matches(r.scope)
        && m.matchesCategory(r)
        && m.matchesDomain(r)
        && m.matchesMastery(r)
        && m.matchesFilePath(r)
        && m.matchesQuery(r),
    )
    .reverse()
    .sort((first, second) => preferenceScore(preferences.get(second.factId)) - preferenceScore(preferences.get(first.factId)))
  const history = memories.records
    .filter(
      r => !active(r.id)
        && matches(r.scope)
        && m.matchesCategory(r)
        && m.matchesDomain(r)
        && m.matchesMastery(r)
        && m.matchesFilePath(r)
        && (m.historyStatus === 'all' || r.status === m.historyStatus)
        && m.matchesQuery(r),
    )
    .reverse()
  const undone = new Set(memories.evolutions.flatMap(e => e.undoOf === undefined ? [] : [e.undoOf]))
  const undoBlocked = buildUndoBlockedPredicate(memories)
  const evolutions = memories.evolutions.filter((e) => {
    const records = [...e.before, ...e.guards]
    if (!records.some(r => matches(r.scope))) return false
    if (m.category !== 'all' && !records.some(m.matchesCategory)) return false
    if (m.domain !== 'all' && !records.some(m.matchesDomain)) return false
    if (m.mastery !== 'all' && !records.some(m.matchesMastery)) return false
    if (m.filePath !== '' && !records.some(m.matchesFilePath)) return false
    if (m.terms.length === 0 && query.source === 'all') return true
    return records.some(m.matchesQuery) || m.terms.every(term => e.summary.toLocaleLowerCase().includes(term))
  }).map(e => ({ ...e, undone: undone.has(e.id), undoBlocked: undoBlocked(e) })).reverse()

  const pendingPaging = clampPage(params.pendingPage, pending.length, 8)
  const approvedPaging = clampPage(params.approvedPage, approved.length, 20)
  const historyPaging = clampPage(params.historyPage, history.length, 20)
  const evolutionPaging = clampPage(params.evolutionPage, evolutions.length, 20)
  const pageApproved = approved.slice(approvedPaging.page * 20, approvedPaging.page * 20 + 20).map(overlayUsage)

  return structuredClone({
    storageDir: directory,
    pending: pending.slice(pendingPaging.page * 8, pendingPaging.page * 8 + 8),
    approved: pageApproved,
    ...embeddingFields,
    preferences: preferenceItems.filter(item => pageApproved.some(record => record.factId === item.factId)),
    history: history.slice(historyPaging.page * 20, historyPaging.page * 20 + 20).map(overlayUsage),
    evolutions: evolutions.slice(evolutionPaging.page * 20, evolutionPaging.page * 20 + 20),
    pendingTotal: pending.length,
    approvedTotal: approved.length,
    historyTotal: history.length,
    evolutionTotal: evolutions.length,
    pendingPage: pendingPaging.page,
    approvedPage: approvedPaging.page,
    historyPage: historyPaging.page,
    evolutionPage: evolutionPaging.page,
    pendingPages: pendingPaging.pages,
    approvedPages: approvedPaging.pages,
    historyPages: historyPaging.pages,
    evolutionPages: evolutionPaging.pages,
    recent: [...recent],
    cautious: memories.cautious,
  })
}

/**
 * 构建会话记忆簿（sessionOverview）的有界可见范围筛选与分页只读快照。
 * @param params - 记忆文档、偏好、可见视图、近期要点、分页筛选参数及使用统计叠加回调。
 * @returns 仅含当前会话可见范围条目的总览对象。
 */
export function buildSessionOverview(params: {
  readonly memories: MemoryDocument
  readonly preferences: readonly MemoryPreference[]
  readonly recent: readonly RecentNote[]
  readonly embeddingFields: EmbeddingOverviewFields
  readonly overlayUsage: (record: MemoryRecord) => MemoryRecord
  readonly resolvedView: MemoryView
  readonly filter: MemoryOwnerFilter
  readonly pendingPage: number
  readonly approvedPage: number
  readonly historyPage: number
  readonly evolutionPage: number
  readonly query: MemoryOwnerQuery
}): MemoryOverview {
  const {
    memories,
    preferences: preferenceItems,
    recent,
    embeddingFields,
    overlayUsage,
    resolvedView,
    filter,
    query,
  } = params
  const m = createOverviewMatchers(query)
  const matchesScope = (scope: MemoryScope | undefined) => {
    const effectiveScope = scope ?? { kind: 'global' as const }
    return inScope(effectiveScope, resolvedView) && (filter === 'all' || effectiveScope.kind === filter)
  }
  const pending = memories.drafts.filter(
    row => matchesScope(row.scope) && m.matchesCategory(row) && m.matchesDomain(row) && m.matchesMastery(row) && m.matchesFilePath(row),
  )
  const active = memoryValidity(memories)
  const approved = memories.records
    .filter(
      row => active(row.id)
        && matchesScope(row.scope)
        && m.matchesCategory(row)
        && m.matchesDomain(row)
        && m.matchesMastery(row)
        && m.matchesFilePath(row)
        && m.matchesQuery(row),
    )
    .sort((first, second) => second.createdAt.localeCompare(first.createdAt) || first.id.localeCompare(second.id))
  const history = memories.records
    .filter(
      row => inScope(row.scope, resolvedView)
        && !active(row.id)
        && matchesScope(row.scope)
        && m.matchesCategory(row)
        && m.matchesDomain(row)
        && m.matchesMastery(row)
        && m.matchesFilePath(row)
        && (m.historyStatus === 'all' || row.status === m.historyStatus)
        && m.matchesQuery(row),
    )
    .reverse()
  const recordById = new Map(memories.records.map(row => [row.id, row]))
  const undone = new Set(memories.evolutions.flatMap(entry => entry.undoOf === undefined ? [] : [entry.undoOf]))
  const visibleRow = (row: MemoryRecord | undefined) => row !== undefined && inScope(row.scope, resolvedView)
  const undoBlocked = buildUndoBlockedPredicate(memories)
  const evolutions = memories.evolutions
    .filter(entry => entry.newIds.length > 0
      ? entry.newIds.some(id => visibleRow(recordById.get(id)))
      : visibleRow(entry.before[0]))
    .map(entry => ({
      ...entry,
      undone: undone.has(entry.id),
      undoBlocked: undoBlocked(entry),
      before: entry.before.filter(visibleRow),
      guards: entry.guards.filter(visibleRow),
      oldIds: entry.oldIds.filter(id => visibleRow(recordById.get(id))),
      newIds: entry.newIds.filter(id => visibleRow(recordById.get(id))),
    }))
    .reverse()
    .filter((entry) => {
      const rows = [...entry.before, ...entry.guards]
      if (filter !== 'all' && !rows.some(r => matchesScope(r.scope))) return false
      if (m.category !== 'all' && !rows.some(m.matchesCategory)) return false
      if (m.domain !== 'all' && !rows.some(m.matchesDomain)) return false
      if (m.mastery !== 'all' && !rows.some(m.matchesMastery)) return false
      if (m.filePath !== '' && !rows.some(m.matchesFilePath)) return false
      if (m.terms.length === 0 && query.source === 'all') return true
      return rows.some(m.matchesQuery) || m.terms.every(term => entry.summary.toLocaleLowerCase().includes(term))
    })

  const pendingPaging = clampPage(params.pendingPage, pending.length, 8)
  const approvedPaging = clampPage(params.approvedPage, approved.length, 20)
  const historyPaging = clampPage(params.historyPage, history.length, 20)
  const evolutionPaging = clampPage(params.evolutionPage, evolutions.length, 20)
  const pageApproved = approved.slice(approvedPaging.page * 20, (approvedPaging.page + 1) * 20).map(overlayUsage)

  return structuredClone({
    pending: pending.slice(pendingPaging.page * 8, (pendingPaging.page + 1) * 8),
    approved: pageApproved,
    preferences: preferenceItems.filter(item => pageApproved.some(record => record.factId === item.factId)),
    ...embeddingFields,
    pendingTotal: pending.length,
    approvedTotal: approved.length,
    historyTotal: history.length,
    evolutionTotal: evolutions.length,
    pendingPage: pendingPaging.page,
    approvedPage: approvedPaging.page,
    pendingPages: pendingPaging.pages,
    approvedPages: approvedPaging.pages,
    historyPage: historyPaging.page,
    historyPages: historyPaging.pages,
    evolutionPage: evolutionPaging.page,
    evolutionPages: evolutionPaging.pages,
    history: history.slice(historyPaging.page * 20, (historyPaging.page + 1) * 20).map(overlayUsage),
    evolutions: evolutions.slice(evolutionPaging.page * 20, (evolutionPaging.page + 1) * 20),
    recent: [...recent],
    cautious: memories.cautious,
  })
}

/**
 * 按置顶、最近使用与创建时间降序排列当前有效条目并截取前 `limit` 条。
 * @param approvedRecords - 当前可见的有效记录列表。
 * @param preferences - 当前排序偏好列表。
 * @param limit - 最多返回的条数。
 * @returns 排序并切片后的有效记录列表。
 */
export function sortApprovedByPriority(
  approvedRecords: readonly MemoryRecord[],
  preferences: readonly MemoryPreference[],
  limit: number,
): MemoryRecord[] {
  if (limit <= 0) return []
  const prefs = new Map(preferences.map(item => [item.factId, item]))
  return [...approvedRecords]
    .sort((a, b) => {
      const pinDiff = Number(prefs.get(b.factId)?.pinned === true) - Number(prefs.get(a.factId)?.pinned === true)
      if (pinDiff !== 0) return pinDiff
      const usedDiff = b.lastUsedAt.localeCompare(a.lastUsedAt)
      if (usedDiff !== 0) return usedDiff
      return b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)
    })
    .slice(0, limit)
}

/**
 * 组合词面相似的旧记忆（最多 25 条）与置顶/近期优先记忆，生成冲突感知的巩固去重上下文。
 * @param params - 当前有效记忆、偏好、待巩固线索文本、BM25 检索回调与返回条数上限。
 * @returns 相似旧条目优先排列且已去重的记录副本列表。
 */
export function buildConsolidationContext(params: {
  readonly effective: readonly MemoryRecord[]
  readonly preferences: readonly MemoryPreference[]
  readonly cueTexts: readonly string[]
  readonly searchIds: (query: string) => MemoryId[]
  readonly limit: number
}): MemoryRecord[] {
  const { effective, preferences, cueTexts, searchIds, limit } = params
  if (limit <= 0 || effective.length === 0) return []
  const nonEmptyQueries = cueTexts.map(text => text.trim()).filter(text => text.length > 0)
  if (nonEmptyQueries.length === 0) {
    return sortApprovedByPriority(effective, preferences, limit)
  }
  const effectiveById = new Map(effective.map(item => [item.id, item]))
  const similarBudget = Math.min(25, limit)
  const hitCounts = new Map<MemoryId, number>()
  const bestRank = new Map<MemoryId, number>()
  for (const query of nonEmptyQueries) {
    const ranked = searchIds(query).slice(0, 8)
    for (let rank = 0; rank < ranked.length; rank += 1) {
      const id = ranked[rank]
      if (id === undefined || !effectiveById.has(id)) continue
      hitCounts.set(id, (hitCounts.get(id) ?? 0) + 1)
      const prevRank = bestRank.get(id)
      if (prevRank === undefined || rank < prevRank) bestRank.set(id, rank)
    }
  }
  const similar = [...hitCounts.keys()]
    .sort((a, b) => {
      const rankDiff = (bestRank.get(a) ?? Number.MAX_SAFE_INTEGER) - (bestRank.get(b) ?? Number.MAX_SAFE_INTEGER)
      if (rankDiff !== 0) return rankDiff
      const countDiff = (hitCounts.get(b) ?? 0) - (hitCounts.get(a) ?? 0)
      if (countDiff !== 0) return countDiff
      return a.localeCompare(b)
    })
    .slice(0, similarBudget)
    .flatMap((id) => {
      const item = effectiveById.get(id)
      return item === undefined ? [] : [item]
    })
  const seen = new Set(similar.map(item => item.id))
  const prioritized = sortApprovedByPriority(effective, preferences, limit)
  const merged: MemoryRecord[] = [...similar]
  for (const item of prioritized) {
    if (merged.length >= limit) break
    if (seen.has(item.id)) continue
    seen.add(item.id)
    merged.push(item)
  }
  return structuredClone(merged)
}

const OVERVIEW_STOP_EN = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'to', 'of', 'in', 'on', 'for', 'with', 'at', 'by', 'from', 'as',
  'it', 'its', 'this', 'that', 'these', 'those', 'my', 'your', 'our',
  'we', 'me', 'you', 'what', 'how', 'why', 'when', 'where', 'which', 'who',
  'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will',
  'have', 'has', 'had', 'and', 'or', 'but', 'if', 'then', 'about', 'into',
])

const OVERVIEW_EXACT_IDENT_RE = new RegExp([
  String.raw`(?:[a-z]{2,}[_-][a-z0-9_-]{1,24}`,
  String.raw`|\bv?\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?\b`,
  String.raw`|[a-z0-9_.-]+\.(?:json|ts|tsx|js|jsx|yml|yaml|toml|md|sql|rs|go|py)`,
  String.raw`|第[一二三四五六七八九十百千万\d]+[章节条款项])`,
].join(''), 'iu')

function escapeOverviewRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function isPureHanStopword(term: string): boolean {
  const chars = Array.from(term)
  return chars.length > 0 && chars.every(ch => STOP_HAN_CHARS.has(ch))
}

function extractOverviewQueryTerms(query: string): {
  readonly terms: readonly string[]
  readonly exactPhrase: string
} {
  const normalized = query.normalize('NFKC').toLocaleLowerCase().trim()
  if (normalized.length === 0) return { terms: [], exactPhrase: '' }
  const rawParts = normalized
    .split(/\s+/u)
    .map(part => part.replace(/^[《「『【"'`()（）[\]]+|[》」』】"'`()（）[\],，。；;！!？?]+$/gu, ''))
    .filter(Boolean)
  const filtered: string[] = []
  const seen = new Set<string>()
  for (const part of rawParts) {
    if (OVERVIEW_STOP_EN.has(part) || isPureHanStopword(part)) continue
    if (!seen.has(part)) {
      seen.add(part)
      filtered.push(part)
    }
  }
  const effectiveTerms = filtered.length > 0 ? filtered : rawParts.filter((t, i) => rawParts.indexOf(t) === i)
  return {
    terms: effectiveTerms,
    exactPhrase: normalized.replace(/^[《「『【"'`]+|[》」』】"'`]+$/gu, '').trim(),
  }
}

/**
 * 执行本地词法检索排序：结合词边界多字段匹配（`text`/`topic`/`tags`）、BM25 排序与 2-hop 二分图 PPR 补齐，
 * 避免停用词/子串误撞与早退短路。
 * @param params - 文档快照、可见记录、偏好、查询参数及 BM25/PPR/统计回调。
 * @returns 按综合相关度排序并叠加使用统计的记忆副本列表。
 */
export function rankLexicalAndPprSearch(params: {
  readonly effective: readonly MemoryRecord[]
  readonly preferences: ReadonlyMap<string, MemoryPreference>
  readonly query: string
  readonly limit: number
  readonly poolLimit?: number | undefined
  readonly expandedQuery?: string | undefined
  readonly resolvedView?: MemoryView | undefined
  readonly effectiveUseCountOf: (record: MemoryRecord) => number
  readonly effectiveLastUsedAtOf: (record: MemoryRecord) => string
  readonly overlayUsage: (record: MemoryRecord) => MemoryRecord
  readonly getSearchIds: () => (query: string) => MemoryId[]
  readonly getScoredSearch?: () => (query: string) => readonly {
    readonly id: MemoryId
    readonly score: number
    readonly lexicalScore: number
  }[]
  readonly expandWithPpr: (seedWeights: ReadonlyMap<string, number>, visibleSet: ReadonlySet<string>) => ReadonlyMap<string, number>
  readonly now?: number | undefined
}): MemoryRecord[] {
  const {
    effective,
    preferences,
    query,
    limit,
    poolLimit,
    expandedQuery,
    resolvedView,
    effectiveUseCountOf,
    effectiveLastUsedAtOf,
    overlayUsage,
    getSearchIds,
    getScoredSearch,
    expandWithPpr,
    now = Date.now(),
  } = params
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('memory: search limit must be 1–20')
  if (poolLimit !== undefined && (!Number.isInteger(poolLimit) || poolLimit < 1 || poolLimit > 200)) {
    throw new Error('memory: search poolLimit must be 1–200')
  }
  const returnLimit = Math.min(200, Math.max(limit, poolLimit ?? limit))
  const { terms, exactPhrase } = extractOverviewQueryTerms(query)
  if (terms.length === 0 && (expandedQuery === undefined || expandedQuery.trim().length === 0)) return []

  const scopeWeight = (item: MemoryRecord): number => {
    let bonus = 0
    if (resolvedView?.workspaceId !== undefined && item.scope.kind === 'workspace' && item.scope.workspaceId === resolvedView.workspaceId) {
      bonus += 0.08
    } else if (resolvedView !== undefined && item.scope.kind === 'session' && item.scope.sessionId === resolvedView.sessionId) {
      bonus += 0.05
    }
    if (item.kind === 'feedback') bonus += 0.2
    if (item.mastery === 'mastered' || item.mastery === 'resolved') bonus -= 0.4
    return bonus
  }
  const usage = (item: MemoryRecord) => preferenceScore(preferences.get(item.factId)) * 0.45
    + Math.min(0.25, Math.log1p(effectiveUseCountOf(item)) * 0.08)
    + 0.15 / (1 + Math.max(0, now - Date.parse(effectiveLastUsedAtOf(item))) / 86_400_000)
    + scopeWeight(item)

  const compiledTerms = terms.map((term) => {
    const isAscii = /^[\x20-\x7e]+$/u.test(term)
    const isExactIdent = OVERVIEW_EXACT_IDENT_RE.test(term) || (isAscii && /[._-]/u.test(term))
    const boundaryRe = isAscii
      ? new RegExp(`(?<![a-z0-9_-])${escapeOverviewRegex(term)}(?![a-z0-9_-])`, 'iu')
      : undefined
    return { term, isAscii, isExactIdent, boundaryRe }
  })
  const phraseIsAscii = /^[\x20-\x7e]+$/u.test(exactPhrase)
  const phraseBoundaryRe = exactPhrase.length >= 3 && phraseIsAscii
    ? new RegExp(`(?<![a-z0-9_-])${escapeOverviewRegex(exactPhrase)}(?![a-z0-9_-])`, 'iu')
    : undefined

  const bm25ScoreById = new Map<MemoryId, number>()
  if (getScoredSearch !== undefined) {
    const scoredSearch = getScoredSearch()
    const primaryHits = scoredSearch(query)
    for (const hit of primaryHits) {
      const scaled = Math.min(3.0, hit.lexicalScore * 0.25)
      if (scaled > (bm25ScoreById.get(hit.id) ?? 0)) {
        bm25ScoreById.set(hit.id, scaled)
      }
    }
    if (expandedQuery !== undefined && expandedQuery !== query) {
      for (const hit of scoredSearch(expandedQuery)) {
        const scaled = Math.min(2.6, hit.lexicalScore * 0.20)
        if (scaled > (bm25ScoreById.get(hit.id) ?? 0)) {
          bm25ScoreById.set(hit.id, scaled)
        }
      }
    }
  } else {
    const searchIds = getSearchIds()
    const primaryBm25Ids = searchIds(query)
    for (let rank = 0; rank < primaryBm25Ids.length; rank += 1) {
      const id = primaryBm25Ids[rank]
      if (id !== undefined && !bm25ScoreById.has(id)) {
        bm25ScoreById.set(id, 1.25 / (rank + 1))
      }
    }
    if (expandedQuery !== undefined && expandedQuery !== query) {
      const expandedBm25Ids = searchIds(expandedQuery)
      for (let rank = 0; rank < expandedBm25Ids.length; rank += 1) {
        const id = expandedBm25Ids[rank]
        if (id !== undefined) {
          const prev = bm25ScoreById.get(id) ?? 0
          const next = 0.85 / (rank + 1)
          if (next > prev) bm25ScoreById.set(id, next)
        }
      }
    }
  }

  const scoredRows: { readonly item: MemoryRecord; readonly relevance: number; readonly usageScore: number }[] = []
  const denom = Math.max(1, compiledTerms.length)
  for (const item of effective) {
    const textLower = item.text.normalize('NFKC').toLocaleLowerCase()
    const metaRaw = [item.topic ?? '', ...(item.tags ?? []), item.proceduralSkill?.goal ?? ''].filter(Boolean).join(' ')
    const metaLower = metaRaw.length > 0 ? metaRaw.normalize('NFKC').toLocaleLowerCase() : ''
    let termScore = 0
    for (const compiled of compiledTerms) {
      const { term, isAscii, isExactIdent, boundaryRe } = compiled
      if (isAscii && boundaryRe !== undefined) {
        if (boundaryRe.test(textLower)) {
          termScore += isExactIdent ? 1.8 : 1.0
        } else if (metaLower.length > 0 && boundaryRe.test(metaLower)) {
          termScore += isExactIdent ? 1.5 : 0.9
        } else if (term.length >= 6 && !isExactIdent && (textLower.includes(term) || metaLower.includes(term))) {
          termScore += 0.55
        }
      } else {
        if (textLower.includes(term)) {
          termScore += isExactIdent ? 1.8 : (term.length >= 2 ? 1.2 : 1.0)
        } else if (metaLower.length > 0 && metaLower.includes(term)) {
          termScore += isExactIdent ? 1.5 : 0.95
        }
      }
    }
    let phraseBonus = 0
    if (exactPhrase.length >= 3 && compiledTerms.length > 1) {
      if (phraseBoundaryRe !== undefined) {
        if (phraseBoundaryRe.test(textLower) || (metaLower.length > 0 && phraseBoundaryRe.test(metaLower))) {
          phraseBonus = 0.75
        }
      } else if (textLower.includes(exactPhrase) || (metaLower.length > 0 && metaLower.includes(exactPhrase))) {
        phraseBonus = 0.75
      }
    }
    const directScore = termScore / denom + phraseBonus
    const bm25Score = bm25ScoreById.get(item.id) ?? 0
    if (directScore <= 0 && bm25Score <= 0) continue
    const relevance = Math.round((directScore + bm25Score) * 1_000_000) / 1_000_000
    scoredRows.push({
      item,
      relevance,
      usageScore: usage(item),
    })
  }

  scoredRows.sort(
    (a, b) => (b.relevance + b.usageScore * 0.25) - (a.relevance + a.usageScore * 0.25)
      || b.usageScore - a.usageScore
      || b.item.createdAt.localeCompare(a.item.createdAt)
      || a.item.id.localeCompare(b.item.id),
  )

  const combined: MemoryRecord[] = scoredRows.slice(0, returnLimit).map(row => row.item)
  if (combined.length > 0 && combined.length < returnLimit) {
    const effectiveById = new Map(effective.map(item => [item.id, item]))
    const seedWeights = new Map<string, number>()
    for (const [idx, item] of combined.slice(0, 5).entries()) {
      seedWeights.set(item.id, 1 / (idx + 1))
    }
    const visibleSet = new Set<string>(effective.map(item => item.id))
    const pprScores = expandWithPpr(seedWeights, visibleSet)
    const combinedIds = new Set(combined.map(item => item.id))
    const expanded = [...pprScores.entries()]
      .filter(([id, score]) => !combinedIds.has(id as MemoryId) && score >= 0.0075)
      .sort((a, b) => b[1] - a[1])
      .flatMap(([id]) => {
        const item = effectiveById.get(id as MemoryId)
        return item === undefined ? [] : [item]
      })
    combined.push(...expanded)
  }
  return combined.slice(0, returnLimit).map(overlayUsage)
}

/**
 * 对部分云端授权场景下的词法通道与纯向量通道执行双变量严格单调 RRF 融合排序。
 * @param params - 词法命中列表、纯向量命中 ID 列表、云端授权 ID 集合与结果上限。
 * @returns 融合排序后的记忆 ID 列表。
 */
export function fuseCloudAndLexicalRecall(params: {
  readonly lexicalHitIds: readonly MemoryId[]
  readonly pureVectorIds: readonly string[]
  readonly cloudIdSet: ReadonlySet<string>
  readonly limit: number
}): MemoryId[] {
  const { lexicalHitIds, pureVectorIds, cloudIdSet, limit } = params
  // 双变量严格单调融合：f(lex, vec) = max(0.985*lex, 0.984*vec) + 0.015*min(lex, vec)，
  // 既保证任意通道排名提升严格增分（双通道 > 单通道），又保持非云端词法 Rank-0 > 云端 (lex=1, vec=0) > 云端单通道 > 非云端词法 Rank-1。
  const lexScoreMap = new Map<MemoryId, number>()
  lexicalHitIds.forEach((id, rank) => {
    lexScoreMap.set(id, 1 / (60 + rank + 1))
  })
  const vecScoreMap = new Map<MemoryId, number>()
  pureVectorIds.forEach((rawId, rank) => {
    vecScoreMap.set(memoryId(rawId), 1 / (60 + rank + 1))
  })
  const rrfScores = new Map<MemoryId, number>()
  const allIds = new Set<MemoryId>([...lexScoreMap.keys(), ...vecScoreMap.keys()])
  for (const id of allIds) {
    const lexScore = lexScoreMap.get(id) ?? 0
    const vecScore = vecScoreMap.get(id) ?? 0
    const score = !cloudIdSet.has(id)
      ? lexScore
      : Math.max(0.985 * lexScore, 0.984 * vecScore) + 0.015 * Math.min(lexScore, vecScore)
    if (score > 0) rrfScores.set(id, score)
  }
  return [...rrfScores.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([id]) => id)
    .slice(0, limit)
}

/**
 * 显式按需跨工作区只读检索：仅筛选其他工作区的非私密、非不可信活跃条目并按可迁移加权 BM25 排序。
 * @param params - 记忆文档、查询词、已解析当前视图、分词回调与条数上限。
 * @returns 带来源工作区标识的命中副本列表。
 */
export function rankCrossWorkspaceRecords(params: {
  readonly memories: MemoryDocument
  readonly query: string
  readonly resolvedView: MemoryView
  readonly tokensFor: (item: MemoryRecord) => readonly WeightedToken[]
  readonly limit: number
}): CrossWorkspaceRecallHit[] {
  const { memories, query, resolvedView, tokensFor, limit } = params
  const trimmed = query.trim()
  if (trimmed.length === 0) return []
  const active = memoryValidity(memories)
  const foreign = memories.records.filter(row =>
    active(row.id)
    && row.scope.kind === 'workspace'
    && row.scope.workspaceId !== resolvedView.workspaceId
    && row.mastery !== 'mastered'
    && row.mastery !== 'resolved'
    && row.trustTier !== 'T3_UNTRUSTED'
    && !needsSensitiveConfirmation(row.text, row.source.detail),
  )
  if (foreign.length === 0) return []
  const bm25 = createBM25Index(foreign.map(item => ({
    id: item.id,
    content: item.text,
    boost: item.transferability === 'portable' ? 1.2 : 1.0,
    tokens: tokensFor(item),
  })))
  const byId = new Map(foreign.map(item => [item.id, item]))
  const out: CrossWorkspaceRecallHit[] = []
  for (const hit of bm25(trimmed).slice(0, Math.max(1, Math.min(20, limit)))) {
    const row = byId.get(hit.id)
    if (row !== undefined && row.scope.kind === 'workspace') {
      out.push({ record: structuredClone(row), sourceWorkspaceId: row.scope.workspaceId })
    }
  }
  return out
}
