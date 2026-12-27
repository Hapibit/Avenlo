/**
 * BM25 LRU view cache, lexical tokenization and model-index cache, live-validity index,
 * hybrid lexical/vector recall channel fusion, matched-usage selection, vector warming,
 * and stable/recalled context caching extracted from {@link MemoryStore}.
 * Strictly acyclic: never imports `store.ts`.
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { AssociativeGraphIndex, hasPriorityConstraintHubQuery } from './associative-consolidation.ts'
import { createBM25ScoredIndex, prepareBM25Tokens, type WeightedToken } from './bm25.ts'
import type { BudgetLedger } from './budget-ledger.ts'
import type { TurnCompartment } from './confirmation-policy.ts'
import { memoryId, type MemoryDocument } from './durable.ts'
import type { ResolvedMemoryEmbedding } from './embedding.ts'
import { recordVisible } from './evolution.ts'
import { filterLiveModelIndexEntries, matchesDomainAndTopic, normalizeTopicFilter, pickDefined, touchLruMap } from './internal-helpers.ts'
import { rerankCandidatesWithMemrl } from './memrl-rerank.ts'
import { preferenceScore, type MemoryPreferencesDocument } from './preferences.ts'
import type { MemoryRuntimeDb } from './runtime-db.ts'
import type { SemanticIndex } from './semantic.ts'
import type { ActiveSlotProfile } from './slot-firewall.ts'
import type { ActiveCoreCandidate, RecalledContextResult, StableContextParts } from './store-context.ts'
import { semanticRevision } from './store-lifecycle.ts'
import { computeMinExpiresAt, fuseCloudAndLexicalRecall, rankLexicalAndPprSearch } from './store-overview.ts'
import {
  cacheDocumentValidity, computeMinViewExpiry, computePartialCloudRrfScores, expandBilingualRecallQuery, indexRecords,
  MAX_BM25_CACHE, rerankWithExactTopicAndMemrl, resolveCandidateScopes, toSemanticCandidates, viewCacheKey,
  type BM25CacheEntry, type BM25CacheStats, type HybridRecallSelection, type LiveMemoryIndex,
} from './store-recall-bm25.ts'
import {
  executeRenderRecalledContextAsyncDetailed, executeRenderRelevantContextDetailed, executeWarmVectorsAsync,
  StableContextRenderCache, type RenderRecalledAsyncBase, type StableContextCacheParams,
} from './store-recall-render.ts'
import type { MemoryUsageTracker } from './store-usage.ts'
import type {
  MemoryCategory, MemoryDomain, MemoryId, MemoryIndexEntry, MemoryPreference, MemoryRecallOutcome, MemoryRecord,
  MemoryScope, MemoryView,
} from './types.ts'
import {
  evaluateBiTemporalValidity, hasHistoricalTimeCue, isRecordValidAtTime, isRecordValidBiTemporal, memoryValidity,
} from './validity.ts'

export type { RecalledContextResult } from './store-context.ts'
export {
  computeMemRlProceduralMultiplier, hasBm25RelevantPreferenceChanges, hasBm25RelevantRecordChanges,
  MAX_BM25_CACHE, MAX_STAGE1_EXACT_IDENT_BOOST, rerankProceduralCandidatesWithQValue,
  resolveStoreLimitsAndEmbedding, selectMatchedRecordsByIds, selectRecallRecordsFromDocument,
  type BM25CacheEntry, type BM25CacheStats, type HybridRecallSelection, type LiveMemoryIndex,
  type ResolvedStoreRuntimeConfig,
} from './store-recall-bm25.ts'

interface EffectiveViewCacheEntry {
  readonly docRef: MemoryDocument
  readonly builtAt: number
  readonly minExpiresAt: number
  readonly records: MemoryRecord[]
  readonly hasTemporalBounds: boolean
  readonly hasEventTemporalBounds: boolean
  readonly byId: ReadonlyMap<MemoryId, MemoryRecord>
  readonly visibleIdSet: ReadonlySet<string>
  presentRecords?: MemoryRecord[]
  presentById?: ReadonlyMap<MemoryId, MemoryRecord>
  presentVisibleIdSet?: ReadonlySet<string>
}

interface ModelIndexCacheEntry {
  readonly summary: string
  readonly aliases: readonly string[]
  readonly tags: readonly string[]
  readonly enrichedBy: 'heuristic' | 'llm'
  readonly revisionHash: string
}

interface CachedLiveIndexEntry {
  readonly docRef: MemoryDocument
  readonly minExpiresAt: number
  readonly byId: ReadonlyMap<MemoryId, MemoryRecord>
  readonly isValid: (id: MemoryId) => boolean
}

/** Encapsulates in-memory retrieval caches and hybrid lexical/vector recall selection. */
export class MemoryRecallEngine {
  private readonly modelIndexCache = new Map<string, ModelIndexCacheEntry>()
  private readonly tokenCache = new Map<MemoryId, { readonly text: string; readonly tokens: readonly WeightedToken[] }>()
  private readonly bm25Cache = new Map<string, BM25CacheEntry>()
  private bm25CacheHits = 0
  private bm25CacheBuilds = 0
  private bm25CacheInvalidations = 0
  private bm25QueryReuseHits = 0
  private bm25QueryRawExecutions = 0
  private readonly stableRenderCache = new StableContextRenderCache()
  private readonly effectiveViewCache = new Map<string, EffectiveViewCacheEntry>()
  private readonly recentHybridScoreCache = new Map<string, ReadonlyMap<MemoryId, number>>()
  private readonly diverseTokenCache = new WeakMap<MemoryRecord, { readonly text: string; readonly tokens: ReadonlySet<string> }>()
  readonly associativeIndex = new AssociativeGraphIndex()
  private cachedLiveIndex?: CachedLiveIndexEntry
  private cachedPrefsDoc: MemoryPreferencesDocument | undefined = undefined
  private cachedPrefsGen: number | undefined = undefined
  private cachedPrefsMap: ReadonlyMap<string, MemoryPreference> | undefined = undefined

  private getPreferencesMap(doc: MemoryPreferencesDocument, gen: number): ReadonlyMap<string, MemoryPreference> {
    if (this.cachedPrefsMap !== undefined && this.cachedPrefsDoc === doc && this.cachedPrefsGen === gen) return this.cachedPrefsMap
    const map = new Map<string, MemoryPreference>()
    for (const item of doc.items) map.set(item.factId, item)
    this.cachedPrefsDoc = doc; this.cachedPrefsGen = gen; this.cachedPrefsMap = map
    return map
  }

  /** Hydrate cached model-index aliases/tags from SQLite on store open. */
  hydrateModelIndex(runtimeDb: MemoryRuntimeDb): void {
    for (const [cardId, entry] of runtimeDb.loadModelIndexMap().entries()) this.modelIndexCache.set(cardId, entry)
  }

  /** Reload cached model-index entries from SQLite during cross-process disk sync. */
  reloadModelIndexFromDb(runtimeDb: MemoryRuntimeDb, allowCreate: boolean): boolean {
    const loadedModelIndex = runtimeDb.tryLoadModelIndexMap(allowCreate)
    if (loadedModelIndex === undefined) return false
    this.modelIndexCache.clear()
    for (const [cardId, entry] of loadedModelIndex.entries()) this.modelIndexCache.set(cardId, entry)
    return true
  }

  private composedTextFor(item: MemoryRecord): string {
    const modelExtra = this.modelIndexCache.get(item.id)
    return [
      item.text, item.topic ?? '', item.proceduralSkill?.goal ?? '',
      ...(item.tags ?? []), ...(modelExtra?.tags ?? []), ...(modelExtra?.aliases ?? []),
    ].filter(Boolean).join(' ')
  }

  /** Clear BM25 view cache and prune stale token entries after a committed store change. */
  onContentChanged(memories: MemoryDocument): void {
    this.bm25Cache.clear()
    this.effectiveViewCache.clear()
    this.recentHybridScoreCache.clear()
    this.bm25CacheInvalidations += 1
    const activeTexts = new Map<MemoryId, string>()
    for (const row of memories.records) if (row.status === 'active') activeTexts.set(row.id, this.composedTextFor(row))
    for (const [id, entry] of this.tokenCache) if (activeTexts.get(id) !== entry.text) this.tokenCache.delete(id)
  }

  bm25CacheKeys(): readonly string[] { return [...this.bm25Cache.keys()] }
  getBM25CacheStats(): BM25CacheStats {
    const { size: entries } = this.bm25Cache
    return { entries, hits: this.bm25CacheHits, builds: this.bm25CacheBuilds, invalidations: this.bm25CacheInvalidations }
  }
  getBM25QueryReuseStats(): { readonly hits: number; readonly rawExecutions: number } {
    return { hits: this.bm25QueryReuseHits, rawExecutions: this.bm25QueryRawExecutions }
  }

  /** Build or reuse a validity index for `memories` valid until its next record expiry. */
  getLiveIndex(memories: MemoryDocument, now = Date.now()): LiveMemoryIndex {
    const cached = this.cachedLiveIndex
    if (cached !== undefined && cached.docRef === memories && now < cached.minExpiresAt) return cached
    const byId = new Map(memories.records.map(row => [row.id, row]))
    const minExpiresAt = computeMinExpiresAt(memories, now)
    const isValid = memoryValidity(memories)
    cacheDocumentValidity(memories, minExpiresAt, isValid)
    const built = { docRef: memories, minExpiresAt, byId, isValid }
    this.cachedLiveIndex = built
    return built
  }

  private getEffectiveViewCacheEntry(memories: MemoryDocument, resolvedView: MemoryView, now = Date.now()): EffectiveViewCacheEntry {
    const viewKey = viewCacheKey(resolvedView)
    const cached = this.effectiveViewCache.get(viewKey)
    if (cached !== undefined && cached.docRef === memories && now >= cached.builtAt && now < cached.minExpiresAt) {
      touchLruMap(this.effectiveViewCache, viewKey, cached, 16)
      return cached
    }
    const { isValid } = this.getLiveIndex(memories, now)
    let hasTemporalBounds = false, hasEventTemporalBounds = false
    const indexed = indexRecords(memories.records, (record) => {
      if (!isValid(record.id) || !isRecordValidAtTime(record, now) || !recordVisible(record, resolvedView)) return false
      if (record.validTo !== undefined || (record.validFrom !== undefined && Date.parse(record.validFrom) > now)) hasTemporalBounds = true
      if (record.occurredFrom !== undefined || record.occurredTo !== undefined) hasEventTemporalBounds = true
      return true
    })
    const built: EffectiveViewCacheEntry = {
      docRef: memories, builtAt: now, minExpiresAt: computeMinViewExpiry(memories, now),
      records: indexed.records, hasTemporalBounds, hasEventTemporalBounds, byId: indexed.byId, visibleIdSet: indexed.visibleIdSet,
    }
    touchLruMap(this.effectiveViewCache, viewKey, built, 16)
    return built
  }

  /** Build or reuse filtered active records, ID map, and PPR visibility set for `resolvedView`. */
  getEffectiveViewSnapshot(
    memories: MemoryDocument, resolvedView: MemoryView, now = Date.now(),
  ): {
    readonly records: MemoryRecord[]
    readonly hasTemporalBounds: boolean
    readonly byId: ReadonlyMap<MemoryId, MemoryRecord>
    readonly visibleIdSet: ReadonlySet<string>
  } { return this.getEffectiveViewCacheEntry(memories, resolvedView, now) }

  private resolveRecallEffectiveSet(params: {
    readonly document: MemoryDocument
    readonly query: string
    readonly resolvedView?: MemoryView
    readonly category?: MemoryCategory
    readonly domain?: MemoryDomain
    readonly topicFilter?: string
    readonly nowMs: number
    readonly passedEffective?: readonly MemoryRecord[]
    readonly passedById?: ReadonlyMap<MemoryId, MemoryRecord>
    readonly passedVisibleIds?: ReadonlySet<string>
  }): {
    readonly records: readonly MemoryRecord[]
    readonly byId: ReadonlyMap<MemoryId, MemoryRecord>
    readonly visibleIdSet: ReadonlySet<string>
    readonly historicalIds?: ReadonlySet<MemoryId>
    readonly bypassViewCache: boolean
    readonly nowIso: string
  } {
    const { document, query, resolvedView, category, domain, topicFilter, nowMs } = params
    const nowIso = new Date(nowMs).toISOString()
    const hasSubsetFilter = domain !== undefined || topicFilter !== undefined
    if (hasHistoricalTimeCue(query, nowIso)) {
      const { isValid } = this.getLiveIndex(document, nowMs)
      const historicalIds = new Set<MemoryId>()
      const indexed = indexRecords(document.records, (item) => {
        if ((!isValid(item.id) && item.status !== 'superseded') || !recordVisible(item, resolvedView)) return false
        if ((category !== undefined && item.category !== category) || !matchesDomainAndTopic(item, domain, topicFilter)) return false
        const evalRes = evaluateBiTemporalValidity(item, { queryText: query }, nowIso)
        if (evalRes.valid && evalRes.isHistorical) historicalIds.add(item.id)
        return evalRes.valid
      })
      return {
        records: indexed.records, byId: indexed.byId, visibleIdSet: indexed.visibleIdSet, bypassViewCache: true, nowIso,
        ...pickDefined({ historicalIds: historicalIds.size > 0 ? historicalIds : undefined }),
      }
    }
    const snap = resolvedView !== undefined ? this.getEffectiveViewCacheEntry(document, resolvedView, nowMs) : undefined
    const useCachedSnap = snap !== undefined && !hasSubsetFilter && category === undefined
      && (params.passedEffective === undefined || params.passedEffective === snap.records)
    if (useCachedSnap) {
      if (!snap.hasTemporalBounds && !snap.hasEventTemporalBounds) {
        return { records: snap.records, byId: snap.byId, visibleIdSet: snap.visibleIdSet, bypassViewCache: false, nowIso }
      }
      if (!snap.hasTemporalBounds && snap.presentRecords && snap.presentById && snap.presentVisibleIdSet) {
        return {
          records: snap.presentRecords, byId: snap.presentById, visibleIdSet: snap.presentVisibleIdSet,
          bypassViewCache: false, nowIso,
        }
      }
      const indexed = indexRecords(snap.records, item => isRecordValidBiTemporal(item, {}, nowIso))
      if (!snap.hasTemporalBounds) {
        snap.presentRecords = indexed.records; snap.presentById = indexed.byId; snap.presentVisibleIdSet = indexed.visibleIdSet
      }
      return { records: indexed.records, byId: indexed.byId, visibleIdSet: indexed.visibleIdSet, bypassViewCache: false, nowIso }
    }
    const source = params.passedEffective ?? snap?.records
    if (source !== undefined) {
      const indexed = indexRecords(source, item =>
        (category === undefined || item.category === category)
        && matchesDomainAndTopic(item, domain, topicFilter)
        && isRecordValidBiTemporal(item, {}, nowIso))
      if (!indexed.dropped && params.passedById !== undefined && params.passedVisibleIds !== undefined) {
        return { records: source, byId: params.passedById, visibleIdSet: params.passedVisibleIds, bypassViewCache: hasSubsetFilter, nowIso }
      }
      return { records: indexed.records, byId: indexed.byId, visibleIdSet: indexed.visibleIdSet, bypassViewCache: hasSubsetFilter, nowIso }
    }
    const { isValid } = this.getLiveIndex(document, nowMs)
    const indexed = indexRecords(document.records, item =>
      isValid(item.id) && recordVisible(item, resolvedView)
      && (category === undefined || item.category === category)
      && matchesDomainAndTopic(item, domain, topicFilter)
      && isRecordValidBiTemporal(item, {}, nowIso))
    return { records: indexed.records, byId: indexed.byId, visibleIdSet: indexed.visibleIdSet, bypassViewCache: hasSubsetFilter, nowIso }
  }

  private diverseTokenSetFor(record: MemoryRecord): ReadonlySet<string> {
    const cached = this.diverseTokenCache.get(record)
    if (cached !== undefined && cached.text === record.text) return cached.tokens
    const tokens = new Set(prepareBM25Tokens(record.text).map(tok => tok.term))
    this.diverseTokenCache.set(record, { text: record.text, tokens })
    return tokens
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
    readonly bypassViewCache?: boolean
    readonly nowMs?: number
  }): Pick<BM25CacheEntry, 'searchFn' | 'scoredSearchFn'> {
    const {
      document, effective, preferences, preferencesDoc, liveMemories, livePreferences,
      contentGeneration, prefsGeneration, resolvedView, category, bypassViewCache,
    } = params
    const now = params.nowMs ?? Date.now()
    const sameLiveStore = document === liveMemories && preferencesDoc === livePreferences
    const canUseViewCache = resolvedView !== undefined && sameLiveStore && bypassViewCache !== true
    const cacheKey = resolvedView === undefined ? undefined : viewCacheKey(resolvedView, category ?? '*')
    const cached = canUseViewCache && cacheKey !== undefined ? this.bm25Cache.get(cacheKey) : undefined
    if (
      cached !== undefined && cacheKey !== undefined
      && (cached.docRef === document || (sameLiveStore && cached.contentGeneration === contentGeneration))
      && (cached.prefsRef === preferencesDoc || (sameLiveStore && cached.prefsGeneration === prefsGeneration))
      && cached.activeCount === effective.length && now < cached.minExpiresAt
    ) {
      this.bm25CacheHits += 1
      const refreshed: BM25CacheEntry = cached.docRef === document && cached.prefsRef === preferencesDoc
        ? cached : { ...cached, docRef: document, prefsRef: preferencesDoc }
      touchLruMap(this.bm25Cache, cacheKey, refreshed, MAX_BM25_CACHE)
      return refreshed
    }
    this.bm25CacheBuilds += 1
    const rawScored = createBM25ScoredIndex(effective.map(item => ({
      id: item.id, content: item.text, boost: preferenceScore(preferences.get(item.factId)), tokens: this.tokensFor(item),
    })))
    const queryHitsMemo = new Map<string, { readonly id: MemoryId; readonly score: number; readonly lexicalScore: number }[]>()
    const scoredSearchFn = (q: string) => {
      const cachedHits = queryHitsMemo.get(q)
      if (cachedHits !== undefined) {
        this.bm25QueryReuseHits += 1
        touchLruMap(queryHitsMemo, q, cachedHits, 128)
        return cachedHits
      }
      this.bm25QueryRawExecutions += 1
      const computed = rawScored(q).map(row => ({ id: row.document.id, score: row.score, lexicalScore: row.lexicalScore }))
      touchLruMap(queryHitsMemo, q, computed, 128)
      return computed
    }
    const entry: BM25CacheEntry = {
      docRef: document, prefsRef: preferencesDoc, contentGeneration, prefsGeneration, activeCount: effective.length,
      minExpiresAt: computeMinViewExpiry(document, now), searchFn: q => scoredSearchFn(q).map(row => row.id), scoredSearchFn,
    }
    if (canUseViewCache && cacheKey !== undefined) touchLruMap(this.bm25Cache, cacheKey, entry, MAX_BM25_CACHE)
    return entry
  }

  private findStage1ScoredRecords(
    params: Parameters<MemoryRecallEngine['findRecords']>[0],
    nowMs: number,
  ): { readonly record: MemoryRecord; readonly baseScore: number }[] {
    const {
      document, query, category, limit, poolLimit, resolvedView, preferencesDoc,
      liveMemories, livePreferences, contentGeneration, prefsGeneration, usageTracker, runtimeDb,
    } = params
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('memory: search limit must be 1–20')
    if (poolLimit !== undefined && (!Number.isInteger(poolLimit) || poolLimit < 1 || poolLimit > 200)) {
      throw new Error('memory: search poolLimit must be 1–200')
    }
    const returnLimit = poolLimit ?? limit
    const resolved = params.biTemporalResolved === true && params.effective !== undefined && params.effectiveById !== undefined
      ? { records: params.effective, byId: params.effectiveById, bypassViewCache: params.bypassViewCache === true }
      : this.resolveRecallEffectiveSet({
        document, query, nowMs,
        ...pickDefined({ resolvedView, category, passedEffective: params.effective, passedById: params.effectiveById }),
      })
    const { records: effective, byId: effectiveById } = resolved
    const preferences = this.getPreferencesMap(preferencesDoc, prefsGeneration)
    const stage1PoolLimit = Math.min(200, Math.max(returnLimit * 2, 40))
    const expandedQuery = expandBilingualRecallQuery(query)
    const bm25Args = {
      document, effective, preferences, preferencesDoc, liveMemories, livePreferences, contentGeneration, prefsGeneration, nowMs,
      ...pickDefined({ resolvedView, category, bypassViewCache: params.bypassViewCache === true || resolved.bypassViewCache }),
    }
    const getBm25 = () => this.getBM25Entry(bm25Args)
    const bm25ScoreById = new Map<MemoryId, number>()
    const pprScoreById = new Map<MemoryId, number>()
    const assocScoreById = new Map<MemoryId, number>()
    const recordMax = (map: Map<MemoryId, number>, id: MemoryId, score: number): void => {
      if (Number.isFinite(score) && score > (map.get(id) ?? 0)) map.set(id, score)
    }
    const trackedScoredSearch = (q: string) => {
      const hits = getBm25().scoredSearchFn(q)
      const weight = expandedQuery !== undefined && q === expandedQuery && q !== query ? 0.75 : 1
      for (const hit of hits) recordMax(bm25ScoreById, hit.id, (hit.lexicalScore > 0 ? hit.lexicalScore : hit.score) * weight)
      return hits
    }
    const useAssociativeFallback = runtimeDb === undefined || hasPriorityConstraintHubQuery(query)
    if (useAssociativeFallback) this.associativeIndex.ensureBuilt(document.records, contentGeneration)
    const stage1Raw = rankLexicalAndPprSearch({
      effective, preferences, query, limit, poolLimit: stage1PoolLimit, ...pickDefined({ expandedQuery, resolvedView }),
      effectiveUseCountOf: item => usageTracker.effectiveUseCountOf(item),
      effectiveLastUsedAtOf: item => usageTracker.effectiveLastUsedAtOf(item),
      overlayUsage: item => usageTracker.overlayUsage(item),
      getSearchIds: () => getBm25().searchFn,
      getScoredSearch: () => trackedScoredSearch,
      getNormalizedLower: item => ({
        textLower: this.associativeIndex.getLowerText(item),
        metaLower: this.associativeIndex.getMetaLower(item),
      }),
      ...(useAssociativeFallback
        ? {
          associativeExpand: (q: string, seeds: readonly MemoryId[], visibleIds: ReadonlySet<MemoryId>) => {
            const hits = this.associativeIndex.spreadActivation({
              query: q, seedIds: seeds, visibleIds, ...pickDefined({ resolvedView }), limit: Math.max(4, limit),
            })
            for (const h of hits) recordMax(assocScoreById, h.recordId, h.score)
            return hits
          },
        }
        : {}),
      expandWithPpr: runtimeDb === undefined
        ? () => new Map()
        : (seedWeights, visibleSet) => {
          const expanded = runtimeDb.expandWithBipartitePPR(
            seedWeights, visibleSet, cardId => effectiveById.has(memoryId(cardId)),
          )
          for (const [cardId, score] of expanded.entries()) recordMax(pprScoreById, memoryId(cardId), score)
          return expanded
        },
    })
    let minBm25 = Number.POSITIVE_INFINITY
    for (const rec of stage1Raw) {
      const s = bm25ScoreById.get(rec.id)
      if (s !== undefined && s > 0 && s < minBm25) minBm25 = s
    }
    const fallbackCap = Number.isFinite(minBm25) ? Math.min(0.45, minBm25 * 0.5) : 0.45
    const scoreOf = (record: MemoryRecord): number => {
      const bm25 = bm25ScoreById.get(record.id)
      if (bm25 !== undefined && bm25 > 0) return bm25
      const secondary = pprScoreById.get(record.id) ?? assocScoreById.get(record.id)
      return secondary !== undefined && secondary > 0 ? Math.min(fallbackCap, secondary) : Math.min(fallbackCap, 0.25)
    }
    return stage1Raw.map((record, idx) => {
      let baseScore = scoreOf(record)
      if (idx < limit && idx + 1 < stage1Raw.length && !bm25ScoreById.has(record.id) && assocScoreById.has(record.id)) {
        const nextRow = stage1Raw[idx + 1]
        const nextScore = nextRow === undefined ? 0 : scoreOf(nextRow)
        if (nextScore > baseScore) baseScore = nextScore * 1.001
      }
      return { record, baseScore }
    })
  }

  /** Execute lexical + 2-hop bipartite PPR search over active records in `document` with single-pass MemRL. */
  findRecords(params: {
    readonly document: MemoryDocument
    readonly query: string
    readonly category: MemoryCategory | undefined
    readonly limit: number
    readonly poolLimit?: number
    readonly resolvedView?: MemoryView
    readonly preferencesDoc: MemoryPreferencesDocument
    readonly liveMemories: MemoryDocument
    readonly livePreferences: MemoryPreferencesDocument
    readonly contentGeneration: number
    readonly prefsGeneration: number
    readonly usageTracker: MemoryUsageTracker
    readonly runtimeDb?: MemoryRuntimeDb
    readonly effective?: readonly MemoryRecord[]
    readonly effectiveById?: ReadonlyMap<MemoryId, MemoryRecord>
    readonly bypassViewCache?: boolean
    readonly biTemporalResolved?: boolean
    readonly nowMs?: number
  }): MemoryRecord[] {
    const nowMs = params.nowMs ?? Date.now()
    const returnLimit = params.poolLimit ?? params.limit
    const stage1Scored = this.findStage1ScoredRecords(params, nowMs)
    return rerankWithExactTopicAndMemrl(stage1Scored, params.query, params.usageTracker, nowMs)
      .slice(0, returnLimit).map(item => item.record)
  }

  /** Perform lock-free lexical + local/cloud SemanticIndex candidate recall and channel fusion. */
  async selectHybridRecallCandidates(params: {
    readonly snapshotDoc: MemoryDocument
    readonly snapshotPrefs: MemoryPreferencesDocument
    readonly query: string
    readonly resolvedView: MemoryView
    readonly category?: MemoryCategory
    readonly domain?: MemoryDomain
    readonly topic?: string
    readonly limit: number
    readonly readOnly: boolean
    readonly signal?: AbortSignal
    readonly resolvedEmbedding: ResolvedMemoryEmbedding
    readonly semanticIndex: SemanticIndex
    readonly usageTracker: MemoryUsageTracker
    readonly runtimeDb?: MemoryRuntimeDb
    readonly liveMemories: () => MemoryDocument
    readonly livePreferences: () => MemoryPreferencesDocument
    readonly contentGeneration: () => number
    readonly prefsGeneration: () => number
    readonly getLiveRecord: (id: MemoryId, view: MemoryView) => MemoryRecord | undefined
  }): Promise<HybridRecallSelection> {
    const {
      snapshotDoc, snapshotPrefs, query, resolvedView, category, domain, topic, limit, readOnly, signal, resolvedEmbedding,
      semanticIndex, usageTracker, runtimeDb, liveMemories, livePreferences, contentGeneration, prefsGeneration, getLiveRecord,
    } = params
    const nowMs = Date.now()
    const topicFilter = normalizeTopicFilter(topic)
    const eff = this.resolveRecallEffectiveSet({
      document: snapshotDoc, query, resolvedView, nowMs, ...pickDefined({ category, domain, topicFilter }),
    })
    const { records: visibleCandidates, byId: visibleById } = eff
    const filterHistorical = (ids: readonly MemoryId[]): ReadonlySet<MemoryId> | undefined => {
      if (eff.historicalIds === undefined) return undefined
      const subset = new Set<MemoryId>()
      for (const id of ids) if (eff.historicalIds.has(id)) subset.add(id)
      return subset.size > 0 ? subset : undefined
    }
    const lexicalPoolLimit = Math.min(200, Math.max(40, limit * 4))
    const lexicalStage1 = this.findStage1ScoredRecords({
      document: snapshotDoc, query, category, limit, poolLimit: lexicalPoolLimit, resolvedView, preferencesDoc: snapshotPrefs,
      liveMemories: liveMemories(), livePreferences: livePreferences(), contentGeneration: contentGeneration(),
      prefsGeneration: prefsGeneration(), usageTracker, effective: visibleCandidates, effectiveById: visibleById,
      bypassViewCache: eff.bypassViewCache, biTemporalResolved: true, nowMs, ...pickDefined({ runtimeDb }),
    }, nowMs)
    const lexicalHits = lexicalStage1.map(item => item.record)
    const lexicalScoreById = new Map<MemoryId, number>(lexicalStage1.map(item => [item.record.id, item.baseScore]))
    const hybridCacheKey = `${viewCacheKey(resolvedView)}\0${query}`
    if (resolvedEmbedding.mode === 'lexical') {
      const reranked = rerankWithExactTopicAndMemrl(lexicalStage1, query, usageTracker, nowMs).slice(0, limit)
      const topIds = reranked.map(item => item.record.id)
      const finalScores = new Map<MemoryId, number>(reranked.map(item => [item.record.id, item.score]))
      touchLruMap(this.recentHybridScoreCache, hybridCacheKey, finalScores, 32)
      return {
        mode: 'keyword', reason: 'embedding-unconfigured', selectedIds: topIds, scores: finalScores,
        ...pickDefined({ historicalIds: filterHistorical(topIds) }),
        embedded: 0, missing: visibleCandidates.length, complete: visibleCandidates.length === 0,
      }
    }
    const getRecencyOrdered = () => visibleCandidates.map((item, idx) => ({ item, idx })).sort((a, b) => {
      const uA = usageTracker.effectiveLastUsedAtOf(a.item), uB = usageTracker.effectiveLastUsedAtOf(b.item)
      if (uB !== uA) return uB > uA ? 1 : -1
      if (b.item.createdAt !== a.item.createdAt) return b.item.createdAt > a.item.createdAt ? 1 : -1
      return b.idx - a.idx
    }).map(e => e.item)

    let mode: MemoryRecallOutcome['mode'] = 'keyword', reason: string | undefined = 'embedding-unconfigured'
    let selectedIds: MemoryId[] = lexicalHits.slice(0, limit).map(row => row.id)
    let hybridScoreById: ReadonlyMap<MemoryId, number> | undefined
    let embedded = 0, missing = visibleCandidates.length, complete = visibleCandidates.length === 0
    const semanticSignal = signal ?? new AbortController().signal

    if (resolvedEmbedding.mode === 'local') {
      const semantic = await semanticIndex.recall(toSemanticCandidates(getRecencyOrdered()), query, {
        fingerprint: resolvedEmbedding.fingerprint, embedBatch: resolvedEmbedding.embedBatch, limit,
        keywordIds: lexicalHits.map(row => row.id), signal: semanticSignal, readOnly, includeScores: true,
        isCurrent: (id, revision) => {
          const { byId, isValid } = this.getLiveIndex(liveMemories())
          const targetId = memoryId(id)
          const current = byId.get(targetId)
          return current !== undefined && (isValid(targetId) || eff.historicalIds?.has(targetId) === true)
            && recordVisible(current, resolvedView) && matchesDomainAndTopic(current, domain, topicFilter)
            && isRecordValidBiTemporal(current, { queryText: query }, eff.nowIso) && semanticRevision(current) === revision
        },
      })
      ;({ mode, reason, embedded, missing, complete } = semantic)
      selectedIds = semantic.ids.map(id => memoryId(id))
      if (semantic.mode !== 'keyword' && semantic.scores !== undefined) {
        hybridScoreById = new Map(Object.entries(semantic.scores).map(([id, score]) => [memoryId(id), score]))
      }
    } else {
      const cloudRecords = getRecencyOrdered().filter(item => resolvedEmbedding.isScopeAuthorized(item.scope))
      if (cloudRecords.length === 0) {
        reason = visibleCandidates.length === 0 ? 'no-candidates' : 'cloud-scope-unauthorized'
      } else {
        const cloudScopes = cloudRecords.map(item => item.scope)
        const scopeById = new Map<string, MemoryScope>(cloudRecords.map(item => [item.id, item.scope]))
        const cloudIdSet = new Set<string>(cloudRecords.map(item => item.id))
        const semanticLimit = cloudRecords.length < visibleCandidates.length ? Math.min(20, Math.max(limit, 10)) : limit
        const semantic = await semanticIndex.recall(toSemanticCandidates(cloudRecords), query, {
          fingerprint: resolvedEmbedding.fingerprint,
          embedBatch: (texts, abortSignal, meta) => resolvedEmbedding.embedBatch(
            texts,
            meta?.purpose === 'query' ? cloudScopes : resolveCandidateScopes(scopeById, meta?.candidateIds),
            meta?.purpose === 'query' ? 'query' : 'candidates',
            abortSignal,
          ),
          limit: semanticLimit,
          keywordIds: lexicalHits.filter(row => cloudIdSet.has(row.id)).map(row => row.id),
          signal: semanticSignal, readOnly, includeVectorIds: true, includeScores: true,
          isCurrent: (id, revision) => {
            const targetId = memoryId(id)
            const current = getLiveRecord(targetId, resolvedView)
              ?? (eff.historicalIds?.has(targetId) === true ? visibleById.get(targetId) : undefined)
            return current !== undefined && resolvedEmbedding.isScopeAuthorized(current.scope)
              && matchesDomainAndTopic(current, domain, topicFilter)
              && isRecordValidBiTemporal(current, { queryText: query }, eff.nowIso) && semanticRevision(current) === revision
          },
        })
        if (semantic.mode === 'keyword') {
          mode = 'keyword'; reason = semantic.reason; embedded = semantic.embedded
          missing = visibleCandidates.length - semantic.embedded; complete = visibleCandidates.length === 0
        } else if (cloudRecords.length === visibleCandidates.length) {
          ;({ mode, reason, embedded, missing, complete } = semantic)
          selectedIds = semantic.ids.map(id => memoryId(id))
          if (semantic.scores !== undefined) {
            hybridScoreById = new Map(Object.entries(semantic.scores).map(([id, score]) => [memoryId(id), score]))
          }
        } else {
          const lexicalHitIds = lexicalHits.map(row => row.id)
          const pureVectorIds = semantic.vectorIds ?? semantic.ids
          selectedIds = fuseCloudAndLexicalRecall({ lexicalHitIds, pureVectorIds, cloudIdSet, limit })
          hybridScoreById = computePartialCloudRrfScores(selectedIds, lexicalHitIds, pureVectorIds, cloudIdSet)
          mode = 'hybrid-partial'; reason = undefined; embedded = semantic.embedded
          missing = visibleCandidates.length - semantic.embedded; complete = false
        }
      }
    }

    const stage2Input = selectedIds.flatMap((id) => {
      const record = visibleById.get(id)
      if (record === undefined) return []
      const baseScore = hybridScoreById?.get(id) ?? lexicalScoreById.get(id) ?? 0.01
      return [{ record, baseScore, utilityScore: usageTracker.utilityScoreOf(record.id, nowMs) }]
    })
    const reranked = mode === 'keyword'
      ? rerankWithExactTopicAndMemrl(stage2Input, query, usageTracker, nowMs).slice(0, limit)
      : rerankCandidatesWithMemrl(stage2Input, nowMs).slice(0, limit).map(item => ({ record: item.record, score: item.finalScore }))
    const rerankedSelectedIds = reranked.length > 0 ? reranked.map(item => item.record.id) : selectedIds
    const finalScores = new Map<MemoryId, number>(reranked.map(item => [item.record.id, item.score]))
    touchLruMap(this.recentHybridScoreCache, hybridCacheKey, finalScores, 32)
    return {
      mode, ...pickDefined({ reason, historicalIds: filterHistorical(rerankedSelectedIds) }),
      selectedIds: rerankedSelectedIds, scores: finalScores, embedded, missing, complete,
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
    readonly runtimeDb?: MemoryRuntimeDb
    readonly isCodeDrifted?: ((record: MemoryRecord) => boolean) | undefined
    readonly activeSlotProfile?: ActiveSlotProfile | undefined
    readonly turnCompartment?: TurnCompartment | undefined
    readonly effective?: readonly MemoryRecord[] | undefined
    readonly effectiveById?: ReadonlyMap<MemoryId, MemoryRecord> | undefined
    readonly visibleIdSet?: ReadonlySet<string> | undefined
    readonly nowMs?: number | undefined
  }): RecalledContextResult {
    return executeRenderRelevantContextDetailed({
      ...params,
      associativeIndex: this.associativeIndex,
      resolveEffective: (cleaned, nowMs) => this.resolveRecallEffectiveSet({
        document: params.memories, query: cleaned, resolvedView: params.resolvedView, nowMs,
        ...pickDefined({ passedEffective: params.effective, passedById: params.effectiveById, passedVisibleIds: params.visibleIdSet }),
      }),
      getPreferencesMap: (doc, gen) => this.getPreferencesMap(doc, gen),
      getBM25Entry: (effective, preferences, nowMs, bypassViewCache) => this.getBM25Entry({
        document: params.memories, effective, preferences, preferencesDoc: params.preferencesDoc,
        liveMemories: params.memories, livePreferences: params.preferencesDoc,
        contentGeneration: params.contentGeneration, prefsGeneration: params.prefsGeneration,
        resolvedView: params.resolvedView, nowMs, ...pickDefined({ bypassViewCache: bypassViewCache ? true : undefined }),
      }),
      diverseTokenSetFor: record => this.diverseTokenSetFor(record),
    })
  }

  /** Render low-latency local BM25 + PPR `<recalled_memory>` context for one user turn. */
  renderRelevantContext(params: Parameters<MemoryRecallEngine['renderRelevantContextDetailed']>[0]): string {
    return this.renderRelevantContextDetailed(params).text
  }

  /** Compute or serve cached stable `<recent_memory>` + `<core_memory>` context parts. */
  renderStableContextCached(params: StableContextCacheParams): { readonly text: string; readonly coreIds: ReadonlySet<MemoryId> } {
    return this.stableRenderCache.renderStableContextCached(params)
  }

  /** Compute or serve cached stable context snapshot including core text and snippets for root KV-cache freeze. */
  renderStableContextSnapshotCached(
    params: StableContextCacheParams,
  ): StableContextParts & { readonly coreSnippets: ReadonlyMap<MemoryId, string> } {
    return this.stableRenderCache.renderStableContextSnapshotCached(params)
  }

  /** Compute or serve cached active core candidates for frozen-prefix `<memory_update>` deltas. */
  listActiveCoreCandidatesCached(params: StableContextCacheParams): readonly ActiveCoreCandidate[] {
    return this.stableRenderCache.listActiveCoreCandidatesCached(params)
  }

  /** Compute or serve cached frozen-core stable context (`<recent_memory>` + frozen `<core_memory>`). */
  renderStableWithFrozenCoreCached(
    params: Omit<StableContextCacheParams, 'slotProfileKey' | 'codeDriftKey' | 'renderCore'> & {
      readonly frozenCoreText: string
      readonly renderFallbackStable: (budget: number) => string
    },
  ): string {
    return this.stableRenderCache.renderStableWithFrozenCoreCached(params)
  }

  /** Asynchronously render per-turn `<recalled_memory>` and included record IDs (1.5s timeout, BM25 fallback). */
  renderRecalledContextAsyncDetailed(params: RenderRecalledAsyncBase & {
    readonly isCodeDrifted?: ((record: MemoryRecord) => boolean) | undefined
    readonly activeSlotProfile?: ActiveSlotProfile | undefined
    readonly turnCompartment?: TurnCompartment | undefined
    readonly onFallbackError?: ((error: unknown) => void) | undefined
    readonly renderLexicalFallback: (cleaned: string, coreIds: ReadonlySet<MemoryId>) => RecalledContextResult
  }): Promise<RecalledContextResult> {
    return executeRenderRecalledContextAsyncDetailed({
      ...params,
      getCachedHybridScores: key => this.recentHybridScoreCache.get(key),
    })
  }

  /** Asynchronously render per-turn `<recalled_memory>` using read-only hybrid semantic recall (1.5s timeout, BM25 fallback). */
  async renderRecalledContextAsync(params: RenderRecalledAsyncBase & {
    readonly renderLexicalFallback: (cleaned: string, coreIds: ReadonlySet<MemoryId>) => string
  }): Promise<string> {
    const { maxBytes, signal, excludeTexts, renderLexicalFallback, ...rest } = params
    const result = await this.renderRecalledContextAsyncDetailed({
      ...rest, ...pickDefined({ maxBytes, signal, excludeTexts }),
      renderLexicalFallback: (cleaned, coreIds) => ({ text: renderLexicalFallback(cleaned, coreIds), ids: [] }),
    })
    return result.text
  }

  /** Incrementally warm vector embeddings for active, authorized, unmastered records. */
  warmVectorsAsync(params: {
    readonly resolved: ResolvedMemoryEmbedding
    readonly memories: () => MemoryDocument
    readonly semanticIndex: SemanticIndex
    readonly usageTracker: MemoryUsageTracker
    readonly signal?: AbortSignal
    readonly maxCards: number
    readonly isCloudProvider?: boolean
    readonly budgetLedger?: BudgetLedger
    readonly budgetWindow?: string
    readonly reserveBudget?: (estimatedTokens: number, batchSize: number) => boolean
  }): Promise<{ readonly warmed: number; readonly skipped: boolean }> {
    return executeWarmVectorsAsync({ ...params, getLiveIndex: doc => this.getLiveIndex(doc) })
  }

  /** Save model-enriched bilingual aliases/tags, sync PPR entity edges, and clear BM25 cache. */
  applyModelIndexEntries(
    runtimeDb: MemoryRuntimeDb, memories: MemoryDocument, commitSeq: number, entries: readonly MemoryIndexEntry[],
  ): string | undefined {
    if (entries.length === 0) return undefined
    const { liveEntries, enrichedRecords } = filterLiveModelIndexEntries(memories.records, memoryValidity(memories), entries)
    if (liveEntries.length === 0) return undefined
    runtimeDb.saveModelIndexEntries(liveEntries)
    for (const entry of liveEntries) {
      this.modelIndexCache.set(entry.id, {
        summary: entry.summary ?? '', aliases: entry.aliases, tags: entry.tags,
        enrichedBy: entry.enrichedBy, revisionHash: entry.revisionHash,
      })
      this.tokenCache.delete(entry.id)
    }
    if (enrichedRecords.length > 0) runtimeDb.syncRecords(enrichedRecords, commitSeq > 0 ? commitSeq : undefined)
    const nextRevision = runtimeDb.getModelIndexRevision()
    this.bm25Cache.clear(); this.bm25CacheInvalidations += 1
    return nextRevision
  }

  /** Remove purged card IDs from model-index and lexical token caches. */
  purgeCardIds(ids: readonly MemoryId[]): void {
    for (const id of ids) { this.modelIndexCache.delete(id); this.tokenCache.delete(id) }
  }

  /** Clear all recall caches on store close. */
  clearAll(): void {
    this.bm25Cache.clear()
    this.stableRenderCache.clear()
    this.recentHybridScoreCache.clear()
    this.tokenCache.clear()
    this.associativeIndex.clear()
  }
}
