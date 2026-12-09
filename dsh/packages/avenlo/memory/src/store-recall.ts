/**
 * BM25 LRU view cache, lexical tokenization and model-index cache, live-validity index,
 * hybrid lexical/vector recall channel fusion, matched-usage selection, vector warming,
 * and stable/recalled context caching extracted from {@link MemoryStore}.
 * Strictly acyclic: never imports `store.ts`.
 */
import { isDeepStrictEqual } from 'node:util'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { createBM25ScoredIndex, prepareBM25Tokens, type WeightedToken } from './bm25.ts'
import { memoryId, type MemoryDocument, type RecentDocument } from './durable.ts'
import { embedTextsDetailed, type EmbeddingConfig, type ResolvedMemoryEmbedding } from './embedding.ts'
import { visible as inScope } from './evolution.ts'
import { preferenceScore, type MemoryPreferencesDocument } from './preferences.ts'
import { inferRecallQueryDomain } from './retrieval-harness.ts'
import type { MemoryRuntimeDb } from './runtime-db.ts'
import type { SemanticCandidate, SemanticIndex } from './semantic.ts'
import {
  buildStableContextCacheKey,
  computeStableContextParts,
  rankAndFormatAsyncRecalledContextDetailed,
  renderRelevantContextDetailedFromHits,
  sanitizeRecallQuery,
  type RecalledContextResult,
} from './store-context.ts'
export type { RecalledContextResult } from './store-context.ts'
import { newerIsoTimestamp, semanticRevision } from './store-lifecycle.ts'
import {
  computeMinExpiresAt,
  fuseCloudAndLexicalRecall,
  rankLexicalAndPprSearch,
} from './store-overview.ts'
import type { MemoryUsageTracker } from './store-usage.ts'
import type {
  MemoryCategory,
  MemoryId,
  MemoryIndexEntry,
  MemoryLimits,
  MemoryPreference,
  MemoryRecallOutcome,
  MemoryRecord,
  MemoryScope,
  MemoryView,
} from './types.ts'
import { isRecordValidAtTime, memoryValidity } from './validity.ts'

/**
 * 判断候选记录是否属于程序性技能/经验/避坑条目（启用 MemRL 两阶段 Q-value 重排）。
 * @param record - 待判定的记忆记录摘要。
 * @returns 为 `experience`、`pitfall` 或携带 `proceduralSkill` 时返回 `true`。
 */
export function isProceduralSkillCandidate(
  record: Pick<MemoryRecord, 'kind' | 'proceduralSkill'>,
): boolean {
  return record.kind === 'experience'
    || record.kind === 'pitfall'
    || record.proceduralSkill !== undefined
}

/**
 * 计算程序性候选的 MemRL 第二阶段效用乘子：中性先验 `1.0` 保持 `1.0`（零冷启动回归），
 * 正/负历史效用按有界平方映射放大高成功率与低可靠性技能区分度（`[0.50, 1.90]`）。
 * @param baseUtilityMultiplier - 来自 `MemoryUsageTracker.utilityMultiplierOf` 的贝叶斯效用乘子。
 * @returns 应用于程序性候选的有界第二阶段乘子。
 */
export function computeMemRlProceduralMultiplier(baseUtilityMultiplier: number): number {
  if (!Number.isFinite(baseUtilityMultiplier) || baseUtilityMultiplier === 1) return 1
  const bounded = Math.max(0.72, Math.min(1.38, baseUtilityMultiplier))
  return Math.round(Math.max(0.5, Math.min(1.9, bounded * bounded)) * 10_000) / 10_000
}

/**
 * MemRL 两阶段 Q-value 重排：在第一阶段语义/BM25/PPR 初排候选上，仅对程序性候选
 * （`kind === 'experience' || kind === 'pitfall'` 或含 `proceduralSkill`）融合学习到的
 * 效用值 `utilityMultiplierOf(id)`；所有程序性候选均处于中性先验（`1.0`）时严格保持第一阶段原序。
 * @param candidates - 第一阶段按相关性降序排好的候选列表（可选附带原始初排得分）。
 * @param utilityMultiplierOf - 读取单条记忆贝叶斯效用乘子的回调。
 * @returns 经第二阶段 Q-value 重排后的记忆记录列表。
 */
export function rerankProceduralCandidatesWithQValue(
  candidates: readonly { readonly record: MemoryRecord; readonly baseScore?: number }[],
  utilityMultiplierOf: (id: MemoryId) => number,
): MemoryRecord[] {
  if (candidates.length <= 1) return candidates.map(item => item.record)
  let hasNonNeutralProcedural = false
  const multipliers = candidates.map(({ record }) => {
    if (!isProceduralSkillCandidate(record)) return 1
    const baseUtility = utilityMultiplierOf(record.id)
    if (baseUtility !== 1) hasNonNeutralProcedural = true
    return computeMemRlProceduralMultiplier(baseUtility)
  })
  if (!hasNonNeutralProcedural) return candidates.map(item => item.record)
  const scored = candidates.map((item, idx) => {
    const stage1 = item.baseScore !== undefined && Number.isFinite(item.baseScore) && item.baseScore > 0
      ? item.baseScore
      : 1 / (1 + 0.12 * idx)
    const qMult = multipliers[idx] ?? 1
    return {
      record: item.record,
      idx,
      score: stage1 * qMult,
    }
  })
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx)
  return scored.map(item => item.record)
}

/** 视图级加权 BM25 索引有界 LRU 缓存最大条目数。 */
export const MAX_BM25_CACHE = 16

/** 视图级 BM25 索引缓存的只读命中/重建/失效统计快照。 */
export interface BM25CacheStats {
  readonly entries: number
  readonly hits: number
  readonly builds: number
  readonly invalidations: number
}

/** BM25 索引相关性比较使用的记录字段快照。 */
export type BM25RecordFingerprint = Pick<
  MemoryRecord,
  | 'id'
  | 'factId'
  | 'text'
  | 'topic'
  | 'tags'
  | 'status'
  | 'category'
  | 'domain'
  | 'scope'
  | 'expiresAt'
  | 'derivedFrom'
  | 'historyFrom'
  | 'replaces'
>

/**
 * 提取影响 BM25 词法索引、视图可见性与有效成员集合的记录字段指纹；
 * 刻意排除纯使用频次/最近使用时间（`useCount` / `lastUsedAt`）与 FSRS 复测排程，避免检索记账触发全库重建。
 * @param record - 待计算索引指纹的记忆记录。
 * @returns 仅含 BM25 索引与可见性相关字段的结构快照。
 */
export function bm25RecordFingerprint(record: MemoryRecord): BM25RecordFingerprint {
  return {
    id: record.id,
    factId: record.factId,
    text: record.text,
    ...(record.topic === undefined ? {} : { topic: record.topic }),
    ...(record.tags === undefined ? {} : { tags: record.tags }),
    status: record.status,
    category: record.category,
    ...(record.domain === undefined ? {} : { domain: record.domain }),
    scope: record.scope,
    ...(record.expiresAt === undefined ? {} : { expiresAt: record.expiresAt }),
    ...(record.derivedFrom === undefined ? {} : { derivedFrom: record.derivedFrom }),
    ...(record.historyFrom === undefined ? {} : { historyFrom: record.historyFrom }),
    ...(record.replaces === undefined ? {} : { replaces: record.replaces }),
  }
}

/**
 * 判断两份记忆文档快照之间是否存在任何需要失效 BM25 索引缓存的记录变更
 * （正文、主题、标签、状态、分类、业务域、作用域、有效期或派生/取代成员关系）。
 * @param before - 变更前的记忆文档快照。
 * @param after - 变更后的记忆文档快照。
 * @returns 若任意记录的内容、可见性或成员集合发生变化则返回 `true`，纯 usage/草稿变更返回 `false`。
 */
export function hasBm25RelevantRecordChanges(
  before: Pick<MemoryDocument, 'records'>,
  after: Pick<MemoryDocument, 'records'>,
): boolean {
  if (before.records.length !== after.records.length) return true
  for (let i = 0; i < before.records.length; i += 1) {
    const prev = before.records[i]
    const next = after.records[i]
    if (prev === undefined || next === undefined) return true
    if (
      prev.id !== next.id
      || prev.factId !== next.factId
      || prev.text !== next.text
      || prev.topic !== next.topic
      || prev.status !== next.status
      || prev.category !== next.category
      || prev.domain !== next.domain
      || prev.expiresAt !== next.expiresAt
      || prev.validFrom !== next.validFrom
      || prev.validTo !== next.validTo
      || prev.replaces !== next.replaces
      || !isDeepStrictEqual(prev.tags, next.tags)
      || !isDeepStrictEqual(prev.scope, next.scope)
      || !isDeepStrictEqual(prev.derivedFrom, next.derivedFrom)
      || !isDeepStrictEqual(prev.historyFrom, next.historyFrom)
      || !isDeepStrictEqual(prev.proceduralSkill, next.proceduralSkill)
    ) {
      return true
    }
  }
  return false
}

/**
 * 判断两份偏好文档之间是否存在影响 BM25 偏好加权（`factId`、`pinned`、`importance`）的实质变化。
 * @param before - 变更前的偏好文档快照。
 * @param after - 变更后的偏好文档快照。
 * @returns 任一条目的置顶或重要度变化时返回 `true`。
 */
export function hasBm25RelevantPreferenceChanges(
  before: MemoryPreferencesDocument,
  after: MemoryPreferencesDocument,
): boolean {
  if (before.items.length !== after.items.length) return true
  for (let i = 0; i < before.items.length; i += 1) {
    const prev = before.items[i]
    const next = after.items[i]
    if (prev === undefined || next === undefined) return true
    if (prev.factId !== next.factId || prev.pinned !== next.pinned || prev.importance !== next.importance) {
      return true
    }
  }
  return false
}

/** Cached scored & unweighted BM25 search entry keyed by `(sessionId, workspaceId, category)`. */
export interface BM25CacheEntry {
  readonly docRef: MemoryDocument
  readonly prefsRef: MemoryPreferencesDocument
  readonly contentGeneration: number
  readonly prefsGeneration: number
  readonly activeCount: number
  readonly minExpiresAt: number
  readonly searchFn: (query: string) => MemoryId[]
  readonly scoredSearchFn: (query: string) => { readonly id: MemoryId; readonly score: number; readonly lexicalScore: number }[]
}

/** Cached live-record index valid until `memories` changes or `minExpiresAt` elapses. */
export interface LiveMemoryIndex {
  readonly byId: ReadonlyMap<MemoryId, MemoryRecord>
  readonly isValid: (id: MemoryId) => boolean
}

/** Result of hybrid lexical + semantic candidate selection before usage recording. */
export interface HybridRecallSelection {
  readonly mode: MemoryRecallOutcome['mode']
  readonly reason?: string
  readonly selectedIds: readonly MemoryId[]
  readonly embedded: number
  readonly missing: number
  readonly complete: boolean
}

/** Validated recent-context limits and fallback embedding route resolver. */
export interface ResolvedStoreRuntimeConfig {
  readonly maxItems: number
  readonly maxBytes: number
  readonly embeddingConfig?: EmbeddingConfig
  readonly resolveEmbeddingFn: () => ResolvedMemoryEmbedding
}

/**
 * Validate `MemoryLimits` recent bounds and optional static embedding settings,
 * returning the active embedding route resolver function.
 */
export function resolveStoreLimitsAndEmbedding(
  limits: MemoryLimits,
  recentHardItems: number,
  recentHardBytes: number,
  resolveEmbedding?: () => ResolvedMemoryEmbedding,
): ResolvedStoreRuntimeConfig {
  const maxItems = limits.maxRecentItems ?? recentHardItems
  const maxBytes = limits.maxRecentBytes ?? recentHardBytes
  if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > recentHardItems) {
    throw new Error('memory: invalid recent item limit')
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 64 || maxBytes > recentHardBytes) {
    throw new Error('memory: invalid recent byte limit')
  }
  let embeddingConfig: EmbeddingConfig | undefined
  if (limits.embedding !== undefined) {
    const dims = limits.embedding.dimensions
    if (dims !== undefined && (!Number.isInteger(dims) || dims < 1 || dims > 8192)) {
      throw new Error('memory: invalid embedding dimensions')
    }
    const baseUrl = limits.embedding.baseUrl?.trim() ?? ''
    const model = limits.embedding.model?.trim() ?? ''
    if (baseUrl !== '' && model !== '') {
      const apiKey = limits.embedding.apiKey?.trim()
      embeddingConfig = {
        baseUrl,
        model,
        ...(apiKey ? { apiKey } : {}),
        ...(dims === undefined ? {} : { dimensions: dims }),
      }
    }
  }
  const fallbackConfig = embeddingConfig
  const resolveEmbeddingFn: () => ResolvedMemoryEmbedding = resolveEmbedding ?? (() => {
    if (fallbackConfig === undefined) return { mode: 'lexical' }
    return {
      mode: 'local',
      fingerprint: `${fallbackConfig.baseUrl}|${fallbackConfig.model}|${fallbackConfig.dimensions ?? 'default'}`,
      embedBatch: async (texts, signal) => {
        const outcome = await embedTextsDetailed(fallbackConfig, texts, signal)
        if (outcome.vectors === null) throw new Error(outcome.reason ?? 'embedding-failed')
        return outcome.vectors
      },
    }
  })
  return {
    maxItems,
    maxBytes,
    ...(embeddingConfig === undefined ? {} : { embeddingConfig }),
    resolveEmbeddingFn,
  }
}

/**
 * Select active, in-scope records matching `selectedIds` in rank order, optionally incrementing
 * `useCount` and `lastUsedAt` in place for format-1/expiry locked commits.
 */
export function selectRecallRecordsFromDocument(params: {
  readonly document: MemoryDocument
  readonly selectedIds: readonly MemoryId[]
  readonly currentView: MemoryView
  readonly category?: MemoryCategory
  readonly limit: number
  readonly updateUsageInPlace: boolean
  readonly usageTracker: MemoryUsageTracker
}): MemoryRecord[] {
  const { document, selectedIds, currentView, category, limit, updateUsageInPlace, usageTracker } = params
  const active = memoryValidity(document)
  const now = updateUsageInPlace ? new Date(Date.now()).toISOString() : undefined
  const records: MemoryRecord[] = []
  for (const id of selectedIds) {
    const row = document.records.find(candidate => candidate.id === id)
    if (row === undefined || !active(row.id) || !inScope(row.scope, currentView)) continue
    if (category !== undefined && row.category !== category) continue
    if (now !== undefined) {
      row.lastUsedAt = newerIsoTimestamp(usageTracker.effectiveLastUsedAtOf(row), now)
      row.useCount = usageTracker.effectiveUseCountOf(row) + 1
      records.push(row)
    } else {
      records.push(usageTracker.overlayUsage(row))
    }
    if (records.length === limit) break
  }
  return records
}

/**
 * Deduplicate and select active, in-scope records for `recordMatchedUsage`, optionally updating
 * usage counts in place when running on a legacy format-1 document.
 */
export function selectMatchedRecordsByIds(params: {
  readonly document: MemoryDocument
  readonly ids: readonly MemoryId[]
  readonly currentView: MemoryView
  readonly updateUsageInPlace: boolean
  readonly nowIso?: string
  readonly usageTracker: MemoryUsageTracker
}): MemoryRecord[] {
  const { document, ids, currentView, updateUsageInPlace, nowIso, usageTracker } = params
  const active = memoryValidity(document)
  const matched: MemoryRecord[] = []
  const seen = new Set<MemoryId>()
  for (const id of ids) {
    if (seen.has(id)) continue
    seen.add(id)
    const row = document.records.find(candidate => candidate.id === id)
    if (row === undefined || !active(row.id) || !inScope(row.scope, currentView)) continue
    if (updateUsageInPlace && nowIso !== undefined) {
      row.lastUsedAt = newerIsoTimestamp(usageTracker.effectiveLastUsedAtOf(row), nowIso)
      row.useCount = usageTracker.effectiveUseCountOf(row) + 1
    }
    matched.push(row)
  }
  return matched
}

/**
 * Encapsulates in-memory retrieval caches (`bm25Cache`, `tokenCache`, `modelIndexCache`,
 * `stableContextCache`, `cachedLiveIndex`) and hybrid lexical/vector recall selection.
 */
export class MemoryRecallEngine {
  private readonly modelIndexCache = new Map<
    string,
    {
      readonly summary: string
      readonly aliases: readonly string[]
      readonly tags: readonly string[]
      readonly enrichedBy: 'heuristic' | 'llm'
      readonly revisionHash: string
    }
  >()
  private readonly tokenCache = new Map<MemoryId, { readonly text: string; readonly tokens: readonly WeightedToken[] }>()
  private readonly bm25Cache = new Map<string, BM25CacheEntry>()
  private bm25CacheHits = 0
  private bm25CacheBuilds = 0
  private bm25CacheInvalidations = 0
  private readonly stableContextCache = new Map<
    string,
    {
      readonly contentGeneration: number
      readonly prefsGeneration: number
      readonly recentRef: RecentDocument
      readonly minExpiresAt: number
      readonly text: string
      readonly coreIds: ReadonlySet<MemoryId>
    }
  >()
  private cachedLiveIndex?: {
    readonly docRef: MemoryDocument
    readonly minExpiresAt: number
    readonly byId: ReadonlyMap<MemoryId, MemoryRecord>
    readonly isValid: (id: MemoryId) => boolean
  }

  /** Hydrate cached model-index aliases/tags from SQLite on store open. */
  hydrateModelIndex(runtimeDb: MemoryRuntimeDb): void {
    const hydratedModelIndex = runtimeDb.loadModelIndexMap()
    for (const [cardId, entry] of hydratedModelIndex.entries()) {
      this.modelIndexCache.set(cardId, entry)
    }
  }

  /** Reload cached model-index entries from SQLite during cross-process disk sync. */
  reloadModelIndexFromDb(runtimeDb: MemoryRuntimeDb, allowCreate: boolean): boolean {
    const loadedModelIndex = runtimeDb.tryLoadModelIndexMap(allowCreate)
    if (loadedModelIndex === undefined) return false
    this.modelIndexCache.clear()
    for (const [cardId, entry] of loadedModelIndex.entries()) {
      this.modelIndexCache.set(cardId, entry)
    }
    return true
  }

  private composedTextFor(item: MemoryRecord): string {
    const modelExtra = this.modelIndexCache.get(item.id)
    return [
      item.text,
      item.topic ?? '',
      item.proceduralSkill?.goal ?? '',
      ...(item.tags ?? []),
      ...(modelExtra?.tags ?? []),
      ...(modelExtra?.aliases ?? []),
    ].filter(Boolean).join(' ')
  }

  /** Clear BM25 view cache and prune stale token entries after a committed store change. */
  onContentChanged(memories: MemoryDocument): void {
    this.bm25Cache.clear()
    this.bm25CacheInvalidations += 1
    const activeTexts = new Map<MemoryId, string>()
    for (const row of memories.records) {
      if (row.status === 'active') activeTexts.set(row.id, this.composedTextFor(row))
    }
    for (const [id, entry] of this.tokenCache) {
      if (activeTexts.get(id) !== entry.text) this.tokenCache.delete(id)
    }
  }

  /** Return current BM25 cache keys in LRU order for read-only diagnostics and tests. */
  bm25CacheKeys(): readonly string[] {
    return [...this.bm25Cache.keys()]
  }

  /** Return read-only BM25 cache hit/build/invalidation counters for diagnostics and tests. */
  getBM25CacheStats(): BM25CacheStats {
    return {
      entries: this.bm25Cache.size,
      hits: this.bm25CacheHits,
      builds: this.bm25CacheBuilds,
      invalidations: this.bm25CacheInvalidations,
    }
  }

  /** Build or reuse a validity index for `memories` valid until its next record expiry. */
  getLiveIndex(memories: MemoryDocument, now = Date.now()): LiveMemoryIndex {
    const cached = this.cachedLiveIndex
    if (cached !== undefined && cached.docRef === memories && now < cached.minExpiresAt) {
      return cached
    }
    const byId = new Map<MemoryId, MemoryRecord>()
    for (const row of memories.records) {
      byId.set(row.id, row)
    }
    const isValid = memoryValidity(memories)
    const built = {
      docRef: memories,
      minExpiresAt: computeMinExpiresAt(memories, now),
      byId,
      isValid,
    }
    this.cachedLiveIndex = built
    return built
  }

  /** Tokenize one record's text, topic, tags, and model-index aliases with content-keyed caching. */
  tokensFor(item: MemoryRecord): readonly WeightedToken[] {
    const composed = this.composedTextFor(item)
    const cached = this.tokenCache.get(item.id)
    if (cached !== undefined && cached.text === composed) return cached.tokens
    const tokens = prepareBM25Tokens(composed)
    this.tokenCache.set(item.id, { text: composed, tokens })
    return tokens
  }

  /** Build or hit the bounded LRU view-level BM25 search entry. */
  getBM25Entry(params: {
    readonly document: MemoryDocument
    readonly effective: readonly MemoryRecord[]
    readonly preferences: ReadonlyMap<string, MemoryPreference>
    readonly preferencesDoc: MemoryPreferencesDocument
    readonly liveMemories: MemoryDocument
    readonly livePreferences: MemoryPreferencesDocument
    readonly contentGeneration: number
    readonly prefsGeneration: number
    readonly resolvedView?: MemoryView
    readonly category?: MemoryCategory
  }): Pick<BM25CacheEntry, 'searchFn' | 'scoredSearchFn'> {
    const {
      document,
      effective,
      preferences,
      preferencesDoc,
      liveMemories,
      livePreferences,
      contentGeneration,
      prefsGeneration,
      resolvedView,
      category,
    } = params
    const now = Date.now()
    const sameLiveStore = document === liveMemories && preferencesDoc === livePreferences
    const canUseViewCache = resolvedView !== undefined && sameLiveStore
    const cacheKey = resolvedView === undefined
      ? undefined
      : `${resolvedView.sessionId}|${resolvedView.workspaceId ?? ''}|${category ?? '*'}`
    const cached = canUseViewCache && cacheKey !== undefined ? this.bm25Cache.get(cacheKey) : undefined
    if (
      cached !== undefined
      && cacheKey !== undefined
      && (cached.docRef === document || (sameLiveStore && cached.contentGeneration === contentGeneration))
      && (cached.prefsRef === preferencesDoc || (sameLiveStore && cached.prefsGeneration === prefsGeneration))
      && cached.activeCount === effective.length
      && now < cached.minExpiresAt
    ) {
      this.bm25CacheHits += 1
      const refreshed: BM25CacheEntry = cached.docRef === document && cached.prefsRef === preferencesDoc
        ? cached
        : { ...cached, docRef: document, prefsRef: preferencesDoc }
      this.bm25Cache.delete(cacheKey)
      this.bm25Cache.set(cacheKey, refreshed)
      return refreshed
    }
    this.bm25CacheBuilds += 1
    const indexDocs = effective.map(item => ({
      id: item.id,
      content: item.text,
      boost: preferenceScore(preferences.get(item.factId)),
      tokens: this.tokensFor(item),
    }))
    const rawScored = createBM25ScoredIndex(indexDocs)
    const scoredSearchFn = (q: string) =>
      rawScored(q).map(row => ({ id: row.document.id, score: row.score, lexicalScore: row.lexicalScore }))
    const searchFn = (q: string) => scoredSearchFn(q).map(row => row.id)
    const entry: BM25CacheEntry = {
      docRef: document,
      prefsRef: preferencesDoc,
      contentGeneration,
      prefsGeneration,
      activeCount: effective.length,
      minExpiresAt: computeMinExpiresAt(document, now),
      searchFn,
      scoredSearchFn,
    }
    if (canUseViewCache && cacheKey !== undefined) {
      while (this.bm25Cache.size >= MAX_BM25_CACHE) {
        const oldestKey = this.bm25Cache.keys().next().value
        if (oldestKey === undefined) break
        this.bm25Cache.delete(oldestKey)
      }
      this.bm25Cache.set(cacheKey, entry)
    }
    return entry
  }

  /** Execute lexical + 2-hop bipartite PPR search over active records in `document`. */
  findRecords(params: {
    readonly document: MemoryDocument
    readonly query: string
    readonly category: MemoryCategory | undefined
    readonly limit: number
    readonly resolvedView?: MemoryView
    readonly preferencesDoc: MemoryPreferencesDocument
    readonly liveMemories: MemoryDocument
    readonly livePreferences: MemoryPreferencesDocument
    readonly contentGeneration: number
    readonly prefsGeneration: number
    readonly usageTracker: MemoryUsageTracker
    readonly runtimeDb: MemoryRuntimeDb
  }): MemoryRecord[] {
    const {
      document,
      query,
      category,
      limit,
      resolvedView,
      preferencesDoc,
      liveMemories,
      livePreferences,
      contentGeneration,
      prefsGeneration,
      usageTracker,
      runtimeDb,
    } = params
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
      throw new Error('memory: search limit must be 1–20')
    }
    const nowMs = Date.now()
    const active = memoryValidity(document)
    const effective = document.records.filter(
      item => active(item.id)
        && isRecordValidAtTime(item, nowMs)
        && inScope(item.scope, resolvedView)
        && (category === undefined || item.category === category),
    )
    const effectiveById = new Map<string, MemoryRecord>(effective.map(item => [item.id, item]))
    const preferences = new Map(preferencesDoc.items.map(item => [item.factId, item]))
    const stage1PoolLimit = Math.min(20, Math.max(limit * 2, limit))
    const stage1 = rankLexicalAndPprSearch({
      effective,
      preferences,
      query,
      limit: stage1PoolLimit,
      ...(resolvedView === undefined ? {} : { resolvedView }),
      effectiveUseCountOf: item => usageTracker.effectiveUseCountOf(item),
      effectiveLastUsedAtOf: item => usageTracker.effectiveLastUsedAtOf(item),
      overlayUsage: item => usageTracker.overlayUsage(item),
      getSearchIds: () => this.getBM25Entry({
        document,
        effective,
        preferences,
        preferencesDoc,
        liveMemories,
        livePreferences,
        contentGeneration,
        prefsGeneration,
        ...(resolvedView === undefined ? {} : { resolvedView }),
        ...(category === undefined ? {} : { category }),
      }).searchFn,
      expandWithPpr: (seedWeights, visibleSet) => runtimeDb.expandWithBipartitePPR(
        seedWeights,
        visibleSet,
        cardId => {
          const rec = effectiveById.get(cardId)
          return rec !== undefined && isRecordValidAtTime(rec, nowMs)
        },
      ),
    })
    return rerankProceduralCandidatesWithQValue(
      stage1.map(record => ({ record })),
      id => usageTracker.utilityMultiplierOf(id),
    ).slice(0, limit)
  }

  /**
   * Perform lock-free lexical + local/cloud SemanticIndex candidate recall and channel fusion
   * for `MemoryStore.recallDetailed`.
   */
  async selectHybridRecallCandidates(params: {
    readonly snapshotDoc: MemoryDocument
    readonly snapshotPrefs: MemoryPreferencesDocument
    readonly query: string
    readonly resolvedView: MemoryView
    readonly category?: MemoryCategory
    readonly limit: number
    readonly readOnly: boolean
    readonly signal?: AbortSignal
    readonly resolvedEmbedding: ResolvedMemoryEmbedding
    readonly semanticIndex: SemanticIndex
    readonly usageTracker: MemoryUsageTracker
    readonly runtimeDb: MemoryRuntimeDb
    readonly liveMemories: () => MemoryDocument
    readonly livePreferences: () => MemoryPreferencesDocument
    readonly contentGeneration: () => number
    readonly prefsGeneration: () => number
    readonly getLiveRecord: (id: MemoryId, view: MemoryView) => MemoryRecord | undefined
  }): Promise<HybridRecallSelection> {
    const {
      snapshotDoc,
      snapshotPrefs,
      query,
      resolvedView,
      category,
      limit,
      readOnly,
      signal,
      resolvedEmbedding,
      semanticIndex,
      usageTracker,
      runtimeDb,
      liveMemories,
      livePreferences,
      contentGeneration,
      prefsGeneration,
      getLiveRecord,
    } = params

    const nowMs = Date.now()
    const activeAtRead = memoryValidity(snapshotDoc)
    const visibleCandidates = snapshotDoc.records.filter(
      item => activeAtRead(item.id)
        && isRecordValidAtTime(item, nowMs)
        && inScope(item.scope, resolvedView)
        && (category === undefined || item.category === category),
    )
    const visibleById = new Map<MemoryId, MemoryRecord>(visibleCandidates.map(item => [item.id, item]))
    const recencyOrdered = visibleCandidates
      .map((item, idx) => ({ item, idx }))
      .sort((a, b) => {
        const usedDiff = usageTracker.effectiveLastUsedAtOf(b.item).localeCompare(usageTracker.effectiveLastUsedAtOf(a.item))
        if (usedDiff !== 0) return usedDiff
        const createdDiff = b.item.createdAt.localeCompare(a.item.createdAt)
        return createdDiff !== 0 ? createdDiff : b.idx - a.idx
      })
      .map(entry => entry.item)

    const lexicalPoolLimit = Math.min(20, Math.max(limit, 10))
    const lexicalHits = this.findRecords({
      document: snapshotDoc,
      query,
      category,
      limit: lexicalPoolLimit,
      resolvedView,
      preferencesDoc: snapshotPrefs,
      liveMemories: liveMemories(),
      livePreferences: livePreferences(),
      contentGeneration: contentGeneration(),
      prefsGeneration: prefsGeneration(),
      usageTracker,
      runtimeDb,
    })

    let mode: MemoryRecallOutcome['mode'] = 'keyword'
    let reason: string | undefined = 'embedding-unconfigured'
    let selectedIds: MemoryId[] = lexicalHits.slice(0, limit).map(row => row.id)
    let embedded = 0
    let missing = visibleCandidates.length
    let complete = visibleCandidates.length === 0

    if (resolvedEmbedding.mode === 'local') {
      const candidates: SemanticCandidate[] = recencyOrdered.map(item => ({
        id: item.id,
        revision: semanticRevision(item),
        text: item.text,
      }))
      const semanticSignal = signal ?? new AbortController().signal
      const semantic = await semanticIndex.recall(candidates, query, {
        fingerprint: resolvedEmbedding.fingerprint,
        embedBatch: resolvedEmbedding.embedBatch,
        limit,
        keywordIds: lexicalHits.map(row => row.id),
        signal: semanticSignal,
        readOnly,
        isCurrent: (id, revision) => {
          const { byId, isValid } = this.getLiveIndex(liveMemories())
          const targetId = memoryId(id)
          const current = byId.get(targetId)
          return current !== undefined
            && isValid(targetId)
            && inScope(current.scope, resolvedView)
            && semanticRevision(current) === revision
        },
      })
      mode = semantic.mode
      reason = semantic.reason
      selectedIds = semantic.ids.map(id => memoryId(id))
      embedded = semantic.embedded
      missing = semantic.missing
      complete = semantic.complete
    } else if (resolvedEmbedding.mode === 'bailian' || resolvedEmbedding.mode === 'remote') {
      const cloudRecords = recencyOrdered.filter(item => resolvedEmbedding.isScopeAuthorized(item.scope))
      if (cloudRecords.length === 0) {
        mode = 'keyword'
        reason = visibleCandidates.length === 0 ? 'no-candidates' : 'cloud-scope-unauthorized'
        selectedIds = lexicalHits.slice(0, limit).map(row => row.id)
        embedded = 0
        missing = visibleCandidates.length
        complete = visibleCandidates.length === 0
      } else {
        const cloudCandidates: SemanticCandidate[] = cloudRecords.map(item => ({
          id: item.id,
          revision: semanticRevision(item),
          text: item.text,
        }))
        const cloudScopes = cloudRecords.map(item => item.scope)
        const scopeById = new Map<string, MemoryScope>(cloudRecords.map(item => [item.id, item.scope]))
        const cloudIdSet = new Set<string>(cloudRecords.map(item => item.id))
        const semanticSignal = signal ?? new AbortController().signal
        const semanticLimit = cloudRecords.length < visibleCandidates.length
          ? Math.min(20, Math.max(limit, 10))
          : limit
        const semantic = await semanticIndex.recall(cloudCandidates, query, {
          fingerprint: resolvedEmbedding.fingerprint,
          embedBatch: (texts, abortSignal, meta) => {
            if (meta?.purpose === 'query') {
              return resolvedEmbedding.embedBatch(texts, cloudScopes, 'query', abortSignal)
            }
            const batchScopes = meta?.candidateIds?.map(id => scopeById.get(id))
            const resolvedScopes = batchScopes !== undefined && batchScopes.every((scope): scope is MemoryScope => scope !== undefined)
              ? batchScopes
              : []
            return resolvedEmbedding.embedBatch(texts, resolvedScopes, 'candidates', abortSignal)
          },
          limit: semanticLimit,
          keywordIds: lexicalHits.filter(row => cloudIdSet.has(row.id)).map(row => row.id),
          signal: semanticSignal,
          readOnly,
          includeVectorIds: true,
          isCurrent: (id, revision) => {
            const current = getLiveRecord(memoryId(id), resolvedView)
            return current !== undefined
              && resolvedEmbedding.isScopeAuthorized(current.scope)
              && semanticRevision(current) === revision
          },
        })
        if (semantic.mode === 'keyword') {
          mode = 'keyword'
          reason = semantic.reason
          selectedIds = lexicalHits.slice(0, limit).map(row => row.id)
          embedded = semantic.embedded
          missing = visibleCandidates.length - semantic.embedded
          complete = visibleCandidates.length === 0
        } else if (cloudRecords.length === visibleCandidates.length) {
          mode = semantic.mode
          reason = semantic.reason
          selectedIds = semantic.ids.map(id => memoryId(id))
          embedded = semantic.embedded
          missing = semantic.missing
          complete = semantic.complete
        } else {
          selectedIds = fuseCloudAndLexicalRecall({
            lexicalHitIds: lexicalHits.map(row => row.id),
            pureVectorIds: semantic.vectorIds ?? semantic.ids,
            cloudIdSet,
            limit,
          })
          mode = 'hybrid-partial'
          reason = undefined
          embedded = semantic.embedded
          missing = visibleCandidates.length - semantic.embedded
          complete = false
        }
      }
    }

    const stage2Input = selectedIds.flatMap((id) => {
      const rec = visibleById.get(id)
      return rec === undefined ? [] : [{ record: rec }]
    })
    const rerankedSelectedIds = stage2Input.length > 1
      ? rerankProceduralCandidatesWithQValue(
        stage2Input,
        id => usageTracker.utilityMultiplierOf(id),
      ).slice(0, limit).map(rec => rec.id)
      : selectedIds

    return {
      mode,
      ...(reason === undefined ? {} : { reason }),
      selectedIds: rerankedSelectedIds,
      embedded,
      missing,
      complete,
    }
  }

  /** Render low-latency local BM25 + PPR `<recalled_memory>` context and included IDs for one user turn. */
  renderRelevantContextDetailed(params: {
    readonly memories: MemoryDocument
    readonly preferencesDoc: MemoryPreferencesDocument
    readonly contentGeneration: number
    readonly prefsGeneration: number
    readonly maxBytesCap: number
    readonly sessionId: SessionId
    readonly visible: ReadonlySet<number>
    readonly query: string
    readonly resolvedView: MemoryView
    readonly excludeIds: ReadonlySet<MemoryId>
    readonly maxBytes?: number
    readonly limit: number
    readonly excludeTexts?: ReadonlySet<string>
    readonly usageTracker: MemoryUsageTracker
    readonly runtimeDb: MemoryRuntimeDb
  }): RecalledContextResult {
    const {
      memories,
      preferencesDoc,
      contentGeneration,
      prefsGeneration,
      maxBytesCap,
      sessionId,
      visible,
      query,
      resolvedView,
      excludeIds,
      maxBytes,
      limit,
      excludeTexts,
      usageTracker,
      runtimeDb,
    } = params
    const empty: RecalledContextResult = { text: '', ids: [] }
    const cleaned = sanitizeRecallQuery(query)
    if (cleaned.length < 2 || !Number.isInteger(limit) || limit <= 0) return empty

    const defaultBudget = Math.min(maxBytesCap, 2048)
    const budget = maxBytes === undefined ? defaultBudget : Math.min(maxBytes, defaultBudget)
    if (budget <= 0) return empty

    const nowMs = Date.now()
    const active = memoryValidity(memories)
    const effective = memories.records.filter(
      item => active(item.id) && isRecordValidAtTime(item, nowMs) && inScope(item.scope, resolvedView),
    )
    if (effective.length === 0) return empty
    const effectiveById = new Map<string, MemoryRecord>(effective.map(item => [item.id, item]))

    const preferences = new Map(preferencesDoc.items.map(item => [item.factId, item]))
    const { scoredSearchFn } = this.getBM25Entry({
      document: memories,
      effective,
      preferences,
      preferencesDoc,
      liveMemories: memories,
      livePreferences: preferencesDoc,
      contentGeneration,
      prefsGeneration,
      resolvedView,
    })
    const queryDomain = inferRecallQueryDomain(cleaned)
    const { lexicalNoiseRatio, pprMinScore } = usageTracker.getHarnessKnobs(queryDomain)
    return renderRelevantContextDetailedFromHits({
      sessionId,
      visible,
      effective,
      preferences,
      scoredHits: scoredSearchFn(cleaned),
      expandWithPpr: (seedWeights, visibleSet) => runtimeDb.expandWithBipartitePPR(
        seedWeights,
        visibleSet,
        cardId => {
          const rec = effectiveById.get(cardId)
          return rec !== undefined && isRecordValidAtTime(rec, nowMs)
        },
      ),
      effectiveEbbinghausScore: (record, pinned, nowMsArg) => usageTracker.effectiveEbbinghausScore(record, pinned, nowMsArg),
      utilityMultiplierOf: (id) => {
        const base = usageTracker.utilityMultiplierOf(id)
        const rec = effectiveById.get(id)
        return rec !== undefined && isProceduralSkillCandidate(rec)
          ? computeMemRlProceduralMultiplier(base)
          : base
      },
      lexicalNoiseRatio,
      pprMinScore,
      excludeIds,
      ...(excludeTexts === undefined ? {} : { excludeTexts }),
      budget,
      limit,
      now: nowMs,
    })
  }

  /** Render low-latency local BM25 + PPR `<recalled_memory>` context for one user turn. */
  renderRelevantContext(params: Parameters<MemoryRecallEngine['renderRelevantContextDetailed']>[0]): string {
    return this.renderRelevantContextDetailed(params).text
  }

  /** Compute or serve cached stable `<recent_memory>` + `<core_memory>` context parts. */
  renderStableContextCached(params: {
    readonly memories: MemoryDocument
    readonly recent: RecentDocument
    readonly contentGeneration: number
    readonly prefsGeneration: number
    readonly sessionId: SessionId
    readonly visible: ReadonlySet<number>
    readonly resolvedView: MemoryView
    readonly maxBytes: number
    readonly renderCore: (budget: number) => { readonly text: string; readonly ids: ReadonlySet<MemoryId> }
    readonly renderRecent: (budget: number) => string
  }): { readonly text: string; readonly coreIds: ReadonlySet<MemoryId> } {
    const {
      memories,
      recent,
      contentGeneration,
      prefsGeneration,
      sessionId,
      visible,
      resolvedView,
      maxBytes,
      renderCore,
      renderRecent,
    } = params
    if (maxBytes <= 0) return { text: '', coreIds: new Set() }
    const cacheKey = buildStableContextCacheKey({
      notes: recent.notes,
      records: memories.records,
      sessionId,
      resolvedView,
      visible,
      maxBytes,
    })
    const now = Date.now()
    const cached = this.stableContextCache.get(cacheKey)
    if (
      cached !== undefined
      && cached.contentGeneration === contentGeneration
      && cached.prefsGeneration === prefsGeneration
      && cached.recentRef === recent
      && now < cached.minExpiresAt
    ) {
      this.stableContextCache.delete(cacheKey)
      this.stableContextCache.set(cacheKey, cached)
      return { text: cached.text, coreIds: cached.coreIds }
    }
    const parts = computeStableContextParts({ maxBytes, renderCore, renderRecent })
    while (this.stableContextCache.size >= 16) {
      const oldest = this.stableContextCache.keys().next().value
      if (oldest === undefined) break
      this.stableContextCache.delete(oldest)
    }
    this.stableContextCache.set(cacheKey, {
      contentGeneration,
      prefsGeneration,
      recentRef: recent,
      minExpiresAt: computeMinExpiresAt(memories, now),
      text: parts.text,
      coreIds: parts.coreIds,
    })
    return { text: parts.text, coreIds: parts.coreIds }
  }

  /**
   * Asynchronously render per-turn `<recalled_memory>` and included record IDs using read-only
   * hybrid semantic recall under a 1.5s timeout budget, falling back cleanly to local BM25.
   */
  async renderRecalledContextAsyncDetailed(params: {
    readonly sessionId: SessionId
    readonly visible: ReadonlySet<number>
    readonly query: string
    readonly view: MemoryView
    readonly maxBytes?: number
    readonly maxBytesCap: number
    readonly limit: number
    readonly signal?: AbortSignal
    readonly excludeTexts?: ReadonlySet<string>
    readonly coreIds: ReadonlySet<MemoryId>
    readonly embeddingMode: ResolvedMemoryEmbedding['mode']
    readonly preferences: readonly MemoryPreference[]
    readonly usageTracker: MemoryUsageTracker
    readonly renderLexicalFallback: (cleaned: string, coreIds: ReadonlySet<MemoryId>) => RecalledContextResult
    readonly recallReadOnly: (cleaned: string, candidateLimit: number, combinedSignal: AbortSignal) => Promise<MemoryRecallOutcome>
  }): Promise<RecalledContextResult> {
    const {
      sessionId,
      visible,
      query,
      maxBytes,
      maxBytesCap,
      limit,
      signal,
      excludeTexts,
      coreIds,
      embeddingMode,
      preferences,
      usageTracker,
      renderLexicalFallback,
      recallReadOnly,
    } = params
    const empty: RecalledContextResult = { text: '', ids: [] }
    const cleaned = sanitizeRecallQuery(query)
    if (cleaned.length < 2 || !Number.isInteger(limit) || limit <= 0) return empty
    if (embeddingMode === 'lexical') {
      return renderLexicalFallback(cleaned, coreIds)
    }
    const defaultBudget = Math.min(maxBytesCap, 2048)
    const budget = maxBytes === undefined ? defaultBudget : Math.min(maxBytes, defaultBudget)
    if (budget <= 0) return empty
    const queryDomain = inferRecallQueryDomain(cleaned)
    const domainKnobs = usageTracker.getHarnessKnobs(queryDomain)
    const maxHits = Math.min(limit, domainKnobs.recommendedLimit, 5)
    const relativeNoiseRatio = Math.max(0.12, Math.min(0.45, domainKnobs.lexicalNoiseRatio * 0.66))
    const candidateLimit = Math.min(20, Math.max(maxHits * 4, 16))
    const timeoutSignal = AbortSignal.timeout(1500)
    const combinedSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
    try {
      const outcome = await recallReadOnly(cleaned, candidateLimit, combinedSignal)
      if (outcome.mode === 'keyword' || outcome.records.length === 0) {
        return renderLexicalFallback(cleaned, coreIds)
      }
      const recordById = new Map<MemoryId, MemoryRecord>(outcome.records.map(r => [r.id, r]))
      return rankAndFormatAsyncRecalledContextDetailed({
        records: outcome.records,
        preferences,
        sessionId,
        visible,
        coreIds,
        ...(excludeTexts === undefined ? {} : { excludeTexts }),
        utilityMultiplierOf: (id) => {
          const base = usageTracker.utilityMultiplierOf(id)
          const rec = recordById.get(id)
          return rec !== undefined && isProceduralSkillCandidate(rec)
            ? computeMemRlProceduralMultiplier(base)
            : base
        },
        relativeNoiseRatio,
        maxHits,
        budget,
      })
    } catch {
      signal?.throwIfAborted()
      return renderLexicalFallback(cleaned, coreIds)
    }
  }

  /**
   * Asynchronously render per-turn `<recalled_memory>` using read-only hybrid semantic recall
   * under a 1.5s timeout budget, falling back cleanly to local BM25.
   */
  async renderRecalledContextAsync(params: {
    readonly sessionId: SessionId
    readonly visible: ReadonlySet<number>
    readonly query: string
    readonly view: MemoryView
    readonly maxBytes?: number
    readonly maxBytesCap: number
    readonly limit: number
    readonly signal?: AbortSignal
    readonly excludeTexts?: ReadonlySet<string>
    readonly coreIds: ReadonlySet<MemoryId>
    readonly embeddingMode: ResolvedMemoryEmbedding['mode']
    readonly preferences: readonly MemoryPreference[]
    readonly usageTracker: MemoryUsageTracker
    readonly renderLexicalFallback: (cleaned: string, coreIds: ReadonlySet<MemoryId>) => string
    readonly recallReadOnly: (cleaned: string, candidateLimit: number, combinedSignal: AbortSignal) => Promise<MemoryRecallOutcome>
  }): Promise<string> {
    const {
      maxBytes,
      signal,
      excludeTexts,
      renderLexicalFallback,
      ...rest
    } = params
    const result = await this.renderRecalledContextAsyncDetailed({
      ...rest,
      ...(maxBytes === undefined ? {} : { maxBytes }),
      ...(signal === undefined ? {} : { signal }),
      ...(excludeTexts === undefined ? {} : { excludeTexts }),
      renderLexicalFallback: (cleaned, coreIds) => ({
        text: renderLexicalFallback(cleaned, coreIds),
        ids: [],
      }),
    })
    return result.text
  }

  /** Incrementally warm vector embeddings for active, authorized, unmastered records. */
  async warmVectorsAsync(params: {
    readonly resolved: ResolvedMemoryEmbedding
    readonly memories: () => MemoryDocument
    readonly semanticIndex: SemanticIndex
    readonly usageTracker: MemoryUsageTracker
    readonly signal?: AbortSignal
    readonly maxCards: number
  }): Promise<{ readonly warmed: number; readonly skipped: boolean }> {
    const { resolved, memories, semanticIndex, usageTracker, signal, maxCards } = params
    if (resolved.mode === 'lexical') return { warmed: 0, skipped: true }
    const snapshot = memories()
    const active = memoryValidity(snapshot)
    const now = Date.now()
    const eligible = snapshot.records
      .filter(row =>
        active(row.id)
        && row.mastery !== 'mastered'
        && row.mastery !== 'resolved'
        && (row.expiresAt === undefined || Date.parse(row.expiresAt) > now)
        && (resolved.mode === 'local' || resolved.isScopeAuthorized(row.scope)),
      )
      .sort(
        (a, b) =>
          usageTracker.effectiveLastUsedAtOf(b).localeCompare(usageTracker.effectiveLastUsedAtOf(a))
          || b.createdAt.localeCompare(a.createdAt),
      )
    if (eligible.length === 0) return { warmed: 0, skipped: true }

    const candidates: SemanticCandidate[] = eligible.map(item => ({
      id: item.id,
      revision: semanticRevision(item),
      text: item.text,
    }))
    const scopeById = new Map<string, MemoryScope>(eligible.map(item => [item.id, item.scope]))
    const effectiveSignal = signal ?? new AbortController().signal
    const warmed = await semanticIndex.warm(candidates, {
      fingerprint: resolved.fingerprint,
      embedBatch: resolved.mode === 'local'
        ? resolved.embedBatch
        : (texts, abortSignal, meta) => {
          const batchScopes = meta?.candidateIds?.map(id => scopeById.get(id))
          const resolvedScopes = batchScopes !== undefined && batchScopes.every((s): s is MemoryScope => s !== undefined)
            ? batchScopes
            : []
          return resolved.embedBatch(texts, resolvedScopes, 'candidates', abortSignal)
        },
      signal: effectiveSignal,
      maxNewEmbeddings: maxCards,
      isCurrent: (id, revision) => {
        const { byId, isValid } = this.getLiveIndex(memories())
        const targetId = memoryId(id)
        const current = byId.get(targetId)
        return current !== undefined
          && isValid(targetId)
          && semanticRevision(current) === revision
          && (resolved.mode === 'local' || resolved.isScopeAuthorized(current.scope))
      },
    })
    return { warmed, skipped: false }
  }

  /** Save model-enriched bilingual aliases/tags, sync PPR entity edges, and clear BM25 cache. */
  applyModelIndexEntries(
    runtimeDb: MemoryRuntimeDb,
    memories: MemoryDocument,
    commitSeq: number,
    entries: readonly MemoryIndexEntry[],
  ): string | undefined {
    if (entries.length === 0) return undefined
    runtimeDb.saveModelIndexEntries(entries)
    const entryIds = new Set<string>()
    for (const entry of entries) {
      entryIds.add(entry.id)
      this.modelIndexCache.set(entry.id, {
        summary: entry.summary ?? '',
        aliases: entry.aliases,
        tags: entry.tags,
        enrichedBy: entry.enrichedBy,
        revisionHash: entry.revisionHash,
      })
      this.tokenCache.delete(entry.id)
    }
    const active = memoryValidity(memories)
    const enrichedRecords = memories.records.filter(r => entryIds.has(r.id) && active(r.id))
    if (enrichedRecords.length > 0) {
      runtimeDb.syncRecords(enrichedRecords, commitSeq > 0 ? commitSeq : undefined)
    }
    const nextRevision = runtimeDb.getModelIndexRevision()
    runtimeDb.invalidateGraphCache()
    this.bm25Cache.clear()
    this.bm25CacheInvalidations += 1
    return nextRevision
  }

  /** Remove purged card IDs from model-index and lexical token caches. */
  purgeCardIds(ids: readonly MemoryId[]): void {
    for (const id of ids) {
      this.modelIndexCache.delete(id)
      this.tokenCache.delete(id)
    }
  }

  /** Clear all recall caches on store close. */
  clearAll(): void {
    this.bm25Cache.clear()
    this.stableContextCache.clear()
    this.tokenCache.clear()
  }
}
