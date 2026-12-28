/**
 * In-memory LRU vector caches (`queryVectorCache`, `candidateVectorCache`) and local/cloud
 * SemanticIndex recall channel orchestration extracted from {@link MemoryRecallEngine}.
 * Strictly acyclic: never imports `store.ts` or `store-recall.ts`.
 */
import { memoryId, type MemoryDocument } from './durable.ts'
import type { ResolvedMemoryEmbedding } from './embedding.ts'
import { recordVisible } from './evolution.ts'
import { matchesDomainAndTopic, pickDefined, touchLruMap } from './internal-helpers.ts'
import { rerankCandidatesWithMemrl } from './memrl-rerank.ts'
import type { MemoryRuntimeDb } from './runtime-db.ts'
import {
  DEFAULT_SEMANTIC_QUERY_CACHE_MAX_ENTRIES, dotNormalizedFloat32Vectors, normalizeUnitFloat32Vector,
  type SemanticBatchMeta, type SemanticIndex,
} from './semantic.ts'
import { semanticRevision } from './store-lifecycle.ts'
import { fuseCloudAndLexicalRecall } from './store-overview.ts'
import {
  computePartialCloudRrfScores, rerankWithExactTopicAndMemrl, resolveCandidateScopes, toSemanticCandidates,
  type LiveMemoryIndex,
} from './store-recall-bm25.ts'
import type { MemoryUsageTracker } from './store-usage.ts'
import type {
  MemoryDomain, MemoryId, MemoryRecallOutcome, MemoryRecord, MemoryScope, MemoryView,
} from './types.ts'
import { isRecordValidBiTemporal } from './validity.ts'

/** Per-invocation hybrid recall scores and raw channel evidence propagated directly without shared cache keys. */
export interface HybridRecallEvidenceCapture {
  preBeliefScores?: ReadonlyMap<MemoryId, number>
  rawLexicalScores?: ReadonlyMap<MemoryId, number>
  semanticScores?: ReadonlyMap<MemoryId, number>
}

/** Apply belief-multiplier reranking while preserving each item's pre-belief score. */
export function applyBeliefMultiplierRerank(
  items: readonly { readonly record: MemoryRecord; readonly score: number }[],
  usageTracker: MemoryUsageTracker,
): { readonly record: MemoryRecord; readonly score: number; readonly preBeliefScore: number }[] {
  return items
    .map((item, idx) => ({
      record: item.record,
      preBeliefScore: item.score,
      idx,
      score: Math.round(item.score * usageTracker.beliefMultiplierOf(item.record) * 1_000_000) / 1_000_000,
    }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .map(({ record, score, preBeliefScore }) => ({ record, score, preBeliefScore }))
}

/** Run stage-2 MemRL + belief reranking over hybrid channel candidates and extract final/pre-belief score maps. */
export function finalizeHybridStage2Rerank(params: {
  readonly mode: MemoryRecallOutcome['mode']
  readonly selectedIds: readonly MemoryId[]
  readonly visibleById: ReadonlyMap<MemoryId, MemoryRecord>
  readonly hybridScoreById?: ReadonlyMap<MemoryId, number>
  readonly lexicalScoreById: ReadonlyMap<MemoryId, number>
  readonly query: string
  readonly limit: number
  readonly nowMs: number
  readonly usageTracker: MemoryUsageTracker
}): {
  readonly selectedIds: readonly MemoryId[]
  readonly finalScores: ReadonlyMap<MemoryId, number>
  readonly preBeliefScores: ReadonlyMap<MemoryId, number>
} {
  const { mode, selectedIds, visibleById, hybridScoreById, lexicalScoreById, query, limit, nowMs, usageTracker } = params
  const stage2Input = selectedIds.flatMap((id) => {
    const record = visibleById.get(id)
    if (record === undefined) return []
    const baseScore = hybridScoreById?.get(id) ?? lexicalScoreById.get(id) ?? 0.01
    return [{ record, baseScore, utilityScore: usageTracker.utilityScoreOf(record.id, nowMs) }]
  })
  const memrlRanked = mode === 'keyword'
    ? rerankWithExactTopicAndMemrl(stage2Input, query, usageTracker, nowMs)
    : rerankCandidatesWithMemrl(stage2Input, nowMs).map(item => ({ record: item.record, score: item.finalScore }))
  const reranked = applyBeliefMultiplierRerank(memrlRanked, usageTracker).slice(0, limit)
  return {
    selectedIds: reranked.length > 0 ? reranked.map(item => item.record.id) : selectedIds,
    finalScores: new Map<MemoryId, number>(reranked.map(item => [item.record.id, item.score])),
    preBeliefScores: new Map<MemoryId, number>(reranked.map(item => [item.record.id, item.preBeliefScore])),
  }
}

/** Bounded LRU caches of unit-normalized query and candidate vectors for cosine similarity scoring. */
export class RecallVectorCache {
  private readonly candidateVectorCache = new Map<string, Float32Array>()
  private readonly queryVectorCache = new Map<string, Float32Array>()

  /** Record unit-normalized query or candidate vectors produced during an `embedBatch` invocation. */
  recordEmbeddedVectors(
    fingerprint: string,
    texts: readonly string[],
    vectors: readonly number[][],
    meta: SemanticBatchMeta | undefined,
    revisionById?: ReadonlyMap<string, string>,
  ): void {
    if (meta?.purpose === 'query') {
      const firstText = texts[0]?.trim()
      const firstVec = vectors[0]
      const unit = firstText && firstVec !== undefined ? normalizeUnitFloat32Vector(firstVec) : undefined
      if (firstText && unit !== undefined) {
        touchLruMap(this.queryVectorCache, `${fingerprint}\0${firstText}`, unit, DEFAULT_SEMANTIC_QUERY_CACHE_MAX_ENTRIES)
      }
      return
    }
    const candidateIds = meta?.candidateIds
    if (candidateIds === undefined) return
    for (let i = 0; i < candidateIds.length; i += 1) {
      const id = candidateIds[i]
      const vec = vectors[i]
      const rev = id === undefined ? undefined : revisionById?.get(id)
      const unit = rev !== undefined && vec !== undefined ? normalizeUnitFloat32Vector(vec) : undefined
      if (id !== undefined && rev !== undefined && unit !== undefined) {
        touchLruMap(this.candidateVectorCache, `${fingerprint}\0${id}\0${rev}`, unit, 512)
      }
    }
  }

  /** Compute raw cosine similarities between the cached query vector and the requested candidate IDs. */
  computeSemanticScoresForIds(
    fingerprint: string,
    query: string,
    ids: readonly MemoryId[],
    visibleById: ReadonlyMap<MemoryId, MemoryRecord>,
    runtimeDb: MemoryRuntimeDb | undefined,
  ): ReadonlyMap<MemoryId, number> | undefined {
    const queryKey = `${fingerprint}\0${query.trim()}`
    const queryUnit = this.queryVectorCache.get(queryKey)
    if (queryUnit === undefined) return undefined
    touchLruMap(this.queryVectorCache, queryKey, queryUnit, DEFAULT_SEMANTIC_QUERY_CACHE_MAX_ENTRIES)
    if (ids.length === 0) return undefined
    const missingKeys: { readonly id: string; readonly revision: string }[] = []
    const revById = new Map<MemoryId, string>()
    for (const id of ids) {
      const record = visibleById.get(id)
      if (record === undefined) continue
      const rev = semanticRevision(record)
      revById.set(id, rev)
      if (!this.candidateVectorCache.has(`${fingerprint}\0${id}\0${rev}`)) {
        missingKeys.push({ id, revision: rev })
      }
    }
    if (missingKeys.length > 0 && runtimeDb !== undefined && !runtimeDb.isClosed()) {
      const loaded = runtimeDb.loadVectorsBatch(missingKeys, fingerprint)
      for (const { id, revision } of missingKeys) {
        const vec = loaded.get(id)
        const unit = vec === undefined ? undefined : normalizeUnitFloat32Vector(vec)
        if (unit !== undefined) {
          touchLruMap(this.candidateVectorCache, `${fingerprint}\0${id}\0${revision}`, unit, 512)
        }
      }
    }
    const scores = new Map<MemoryId, number>()
    for (const id of ids) {
      const rev = revById.get(id)
      const candUnit = rev === undefined ? undefined : this.candidateVectorCache.get(`${fingerprint}\0${id}\0${rev}`)
      if (candUnit === undefined || candUnit.length !== queryUnit.length) continue
      const cos = dotNormalizedFloat32Vectors(queryUnit, candUnit)
      if (Number.isFinite(cos)) scores.set(id, cos)
    }
    return scores.size > 0 ? scores : undefined
  }

  /** Evict cached candidate vectors for purged card IDs. */
  purgeCardIds(idSet: ReadonlySet<string>): void {
    for (const key of [...this.candidateVectorCache.keys()]) {
      const cardId = key.split('\0')[1]
      if (cardId !== undefined && idSet.has(cardId)) {
        this.candidateVectorCache.delete(key)
      }
    }
  }

  /** Clear all cached query and candidate vectors. */
  clear(): void {
    this.candidateVectorCache.clear()
    this.queryVectorCache.clear()
  }
}

/** Result returned by local or cloud semantic channel fusion prior to stage-2 MemRL/belief reranking. */
export interface SemanticChannelRecallResult {
  readonly mode: MemoryRecallOutcome['mode']
  readonly reason?: string
  readonly selectedIds: MemoryId[]
  readonly hybridScoreById?: ReadonlyMap<MemoryId, number>
  readonly embedded: number
  readonly missing: number
  readonly complete: boolean
}

function orderCandidatesByRecency(
  visibleCandidates: readonly MemoryRecord[],
  usageTracker: MemoryUsageTracker,
): MemoryRecord[] {
  return visibleCandidates
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const uA = usageTracker.effectiveLastUsedAtOf(a.item)
      const uB = usageTracker.effectiveLastUsedAtOf(b.item)
      if (uB !== uA) return uB > uA ? 1 : -1
      if (b.item.createdAt !== a.item.createdAt) return b.item.createdAt > a.item.createdAt ? 1 : -1
      return b.idx - a.idx
    })
    .map(entry => entry.item)
}

/** Execute local or cloud `SemanticIndex` recall with live-index historical `isCurrent` validation. */
export async function executeSemanticChannelRecall(params: {
  readonly query: string
  readonly resolvedView: MemoryView
  readonly domain?: MemoryDomain
  readonly topicFilter?: string
  readonly limit: number
  readonly readOnly: boolean
  readonly signal?: AbortSignal
  readonly resolvedEmbedding: Exclude<ResolvedMemoryEmbedding, { readonly mode: 'lexical' }>
  readonly semanticIndex: SemanticIndex
  readonly usageTracker: MemoryUsageTracker
  readonly vectorCache: RecallVectorCache
  readonly visibleCandidates: readonly MemoryRecord[]
  readonly lexicalHits: readonly MemoryRecord[]
  readonly historicalIds?: ReadonlySet<MemoryId>
  readonly nowIso: string
  readonly liveMemories: () => MemoryDocument
  readonly getLiveIndex: (doc: MemoryDocument) => LiveMemoryIndex
  readonly getLiveRecord: (id: MemoryId, view: MemoryView) => MemoryRecord | undefined
}): Promise<SemanticChannelRecallResult> {
  const {
    query, resolvedView, domain, topicFilter, limit, readOnly, signal, resolvedEmbedding, semanticIndex,
    usageTracker, vectorCache, visibleCandidates, lexicalHits, historicalIds, nowIso,
    liveMemories, getLiveIndex, getLiveRecord,
  } = params
  const visibleRevisionById = new Map<string, string>(
    visibleCandidates.map(item => [item.id, semanticRevision(item)]),
  )
  const semanticSignal = signal ?? new AbortController().signal

  if (resolvedEmbedding.mode === 'local') {
    const semantic = await semanticIndex.recall(
      toSemanticCandidates(orderCandidatesByRecency(visibleCandidates, usageTracker)),
      query,
      {
        fingerprint: resolvedEmbedding.fingerprint,
        embedBatch: async (texts, abortSignal, meta) => {
          const vectors = await resolvedEmbedding.embedBatch(texts, abortSignal)
          vectorCache.recordEmbeddedVectors(resolvedEmbedding.fingerprint, texts, vectors, meta, visibleRevisionById)
          return vectors
        },
        limit,
        keywordIds: lexicalHits.map(row => row.id),
        signal: semanticSignal,
        readOnly,
        includeScores: true,
        isCurrent: (id, revision) => {
          const { byId, isValid } = getLiveIndex(liveMemories())
          const targetId = memoryId(id)
          const current = byId.get(targetId)
          const statusAllowed = current !== undefined
            && (isValid(targetId) || (historicalIds?.has(targetId) === true && current.status === 'superseded'))
          return statusAllowed
            && recordVisible(current, resolvedView)
            && matchesDomainAndTopic(current, domain, topicFilter)
            && isRecordValidBiTemporal(current, { queryText: query }, nowIso)
            && semanticRevision(current) === revision
        },
      },
    )
    const hybridScoreById = semantic.mode !== 'keyword' && semantic.scores !== undefined
      ? new Map(Object.entries(semantic.scores).map(([id, score]) => [memoryId(id), score]))
      : undefined
    return {
      mode: semantic.mode,
      ...pickDefined({ reason: semantic.reason, hybridScoreById }),
      selectedIds: semantic.ids.map(id => memoryId(id)),
      embedded: semantic.embedded,
      missing: semantic.missing,
      complete: semantic.complete,
    }
  }

  const cloudRecords = orderCandidatesByRecency(visibleCandidates, usageTracker)
    .filter(item => resolvedEmbedding.isScopeAuthorized(item.scope))
  if (cloudRecords.length === 0) {
    return {
      mode: 'keyword',
      reason: visibleCandidates.length === 0 ? 'no-candidates' : 'cloud-scope-unauthorized',
      selectedIds: lexicalHits.slice(0, limit).map(row => row.id),
      embedded: 0,
      missing: visibleCandidates.length,
      complete: visibleCandidates.length === 0,
    }
  }

  const cloudScopes = cloudRecords.map(item => item.scope)
  const scopeById = new Map<string, MemoryScope>(cloudRecords.map(item => [item.id, item.scope]))
  const cloudIdSet = new Set<string>(cloudRecords.map(item => item.id))
  const semanticLimit = cloudRecords.length < visibleCandidates.length ? Math.min(20, Math.max(limit, 10)) : limit
  const semantic = await semanticIndex.recall(toSemanticCandidates(cloudRecords), query, {
    fingerprint: resolvedEmbedding.fingerprint,
    embedBatch: async (texts, abortSignal, meta) => {
      const vectors = await resolvedEmbedding.embedBatch(
        texts,
        meta?.purpose === 'query' ? cloudScopes : resolveCandidateScopes(scopeById, meta?.candidateIds),
        meta?.purpose === 'query' ? 'query' : 'candidates',
        abortSignal,
      )
      vectorCache.recordEmbeddedVectors(resolvedEmbedding.fingerprint, texts, vectors, meta, visibleRevisionById)
      return vectors
    },
    limit: semanticLimit,
    keywordIds: lexicalHits.filter(row => cloudIdSet.has(row.id)).map(row => row.id),
    signal: semanticSignal,
    readOnly,
    includeVectorIds: true,
    includeScores: true,
    isCurrent: (id, revision) => {
      const targetId = memoryId(id)
      let current = getLiveRecord(targetId, resolvedView)
      if (current === undefined && historicalIds?.has(targetId) === true) {
        const live = getLiveIndex(liveMemories()).byId.get(targetId)
        if (live !== undefined && live.status === 'superseded' && recordVisible(live, resolvedView)) {
          current = live
        }
      }
      return current !== undefined
        && resolvedEmbedding.isScopeAuthorized(current.scope)
        && matchesDomainAndTopic(current, domain, topicFilter)
        && isRecordValidBiTemporal(current, { queryText: query }, nowIso)
        && semanticRevision(current) === revision
    },
  })

  if (semantic.mode === 'keyword') {
    return {
      mode: 'keyword',
      ...pickDefined({ reason: semantic.reason }),
      selectedIds: lexicalHits.slice(0, limit).map(row => row.id),
      embedded: semantic.embedded,
      missing: visibleCandidates.length - semantic.embedded,
      complete: visibleCandidates.length === 0,
    }
  }
  if (cloudRecords.length === visibleCandidates.length) {
    const hybridScoreById = semantic.scores !== undefined
      ? new Map(Object.entries(semantic.scores).map(([id, score]) => [memoryId(id), score]))
      : undefined
    return {
      mode: semantic.mode,
      ...pickDefined({ reason: semantic.reason, hybridScoreById }),
      selectedIds: semantic.ids.map(id => memoryId(id)),
      embedded: semantic.embedded,
      missing: semantic.missing,
      complete: semantic.complete,
    }
  }
  const lexicalHitIds = lexicalHits.map(row => row.id)
  const pureVectorIds = semantic.vectorIds ?? semantic.ids
  const selectedIds = fuseCloudAndLexicalRecall({ lexicalHitIds, pureVectorIds, cloudIdSet, limit })
  return {
    mode: 'hybrid-partial',
    selectedIds,
    hybridScoreById: computePartialCloudRrfScores(selectedIds, lexicalHitIds, pureVectorIds, cloudIdSet),
    embedded: semantic.embedded,
    missing: visibleCandidates.length - semantic.embedded,
    complete: false,
  }
}
