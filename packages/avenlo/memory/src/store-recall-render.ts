/**
 * 稳定上下文（`<recent_memory>` + `<core_memory>`）LRU 缓存、
 * 同步/异步 `<recalled_memory>` 渲染及向量增量预热执行辅助。
 * Strictly acyclic: never imports `store.ts` or `store-recall.ts`.
 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { type AssociativeGraphIndex, hasPriorityConstraintHubQuery, mergeAssociativeScoredHits } from './associative-consolidation.ts'
import { MIN_BM25_SCORE } from './bm25.ts'
import type { BudgetLedger } from './budget-ledger.ts'
import type { TurnCompartment } from './confirmation-policy.ts'
import { memoryId, type MemoryDocument, type RecentDocument } from './durable.ts'
import type { ResolvedMemoryEmbedding } from './embedding.ts'
import { extractEntityKeys } from './fsrs.ts'
import { isAbortError, pickDefined, touchLruMap } from './internal-helpers.ts'
import { rerankCandidatesWithMemrl } from './memrl-rerank.ts'
import type { MemoryPreferencesDocument } from './preferences.ts'
import { inferRecallQueryDomain } from './retrieval-harness.ts'
import type { MemoryRuntimeDb } from './runtime-db.ts'
import type { SemanticIndex } from './semantic.ts'
import type { ActiveSlotProfile } from './slot-firewall.ts'
import {
  buildActiveCoreCandidates, buildCoreSnippets, buildStableContextCacheKey, computeStableContextParts,
  rankAndFormatAsyncRecalledContextDetailed, renderRelevantContextDetailedFromHits, renderStableWithFrozenCoreText,
  sanitizeRecallQuery, type ActiveCoreCandidate, type RecalledContextResult, type StableContextParts,
} from './store-context.ts'
import { isSessionSource } from './store-evolution.ts'
import { semanticRevision } from './store-lifecycle.ts'
import { computeMinExpiresAt } from './store-overview.ts'
import {
  expandRecallQuery, MAX_BILINGUAL_MERGE_HITS, rerankWithExactTopicAndMemrl, resolveCachedDocumentValidity,
  resolveCandidateScopes, toSemanticCandidates, viewCacheKey,
  type BM25CacheEntry, type LiveMemoryIndex,
} from './store-recall-bm25.ts'
import type { HybridRecallEvidenceCapture } from './store-recall-vector-cache.ts'
import type { MemoryUsageTracker } from './store-usage.ts'
import type { MemoryId, MemoryPreference, MemoryRecallOutcome, MemoryRecallStrategy, MemoryRecord, MemoryScope, MemoryView } from './types.ts'

const EMPTY_SEQ_SET: ReadonlySet<number> = new Set()
const LOCAL_PRE_STEP_RECALL_TIMEOUT_MS = 120
const REMOTE_PRE_STEP_RECALL_TIMEOUT_MS = 1500

/** 稳定上下文缓存键与渲染回调参数。 */
export interface StableContextCacheParams {
  readonly memories: MemoryDocument
  readonly recent: RecentDocument
  readonly stableContextGeneration: number
  readonly prefsGeneration: number
  readonly sessionId: SessionId
  readonly visible: ReadonlySet<number>
  readonly resolvedView: MemoryView
  readonly maxBytes: number
  readonly slotProfileKey?: string | undefined
  readonly codeDriftKey?: string | undefined
  readonly renderCore: (budget: number) => { readonly text: string; readonly ids: ReadonlySet<MemoryId> }
  readonly coreExcludeTextsOf?: (core: { readonly text: string; readonly ids: ReadonlySet<MemoryId> }) => ReadonlySet<string> | undefined
  readonly renderRecent: (budget: number, excludeTexts?: ReadonlySet<string>) => string
}

interface StableContextCacheEntry extends StableContextParts {
  readonly stableContextGeneration: number
  readonly prefsGeneration: number
  readonly recentRef: RecentDocument
  readonly minExpiresAt: number
  coreSnippets?: ReadonlyMap<MemoryId, string>
  candidates?: readonly ActiveCoreCandidate[]
}

interface FrozenStableCacheEntry {
  readonly stableContextGeneration: number
  readonly prefsGeneration: number
  readonly recentRef: RecentDocument
  readonly frozenCoreText: string
  readonly minExpiresAt: number
  readonly text: string
}

interface StableSeqsIndex {
  readonly memoriesRef: MemoryDocument
  readonly stableContextGeneration: number
  readonly recentRef: RecentDocument
  readonly bySession: Map<string, Set<number>>
}

/** 异步 `<recalled_memory>` 渲染共用入参。 */
export interface RenderRecalledAsyncBase {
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
  readonly embeddingMode: ResolvedMemoryEmbedding['mode'] | 'builtin-local'
  readonly recallStrategy?: MemoryRecallStrategy
  readonly preferences: readonly MemoryPreference[]
  readonly usageTracker: MemoryUsageTracker
  readonly recallReadOnly: (cleaned: string, candidateLimit: number, combinedSignal: AbortSignal) => Promise<MemoryRecallOutcome>
}

/** 维护稳定上下文（含冻结核心前缀）与会话引用序号索引的 LRU 缓存容器。 */
export class StableContextRenderCache {
  private readonly stableContextCache = new Map<string, StableContextCacheEntry>()
  private readonly frozenStableContextCache = new Map<string, FrozenStableCacheEntry>()
  private stableReferencedSeqsIndex: StableSeqsIndex | undefined = undefined

  private getReferencedSeqsForSession(
    memories: MemoryDocument, recent: RecentDocument, stableContextGeneration: number, sessionId: SessionId,
  ): ReadonlySet<number> {
    let idx = this.stableReferencedSeqsIndex
    if (
      idx === undefined || idx.memoriesRef !== memories
      || idx.stableContextGeneration !== stableContextGeneration || idx.recentRef !== recent
    ) {
      const bySession = new Map<string, Set<number>>()
      const addSeqs = (sid: string, seqs: readonly number[]): void => {
        if (seqs.length === 0) return
        let set = bySession.get(sid)
        if (set === undefined) {
          set = new Set<number>()
          bySession.set(sid, set)
        }
        for (const seq of seqs) set.add(seq)
      }
      for (const note of recent.notes) addSeqs(note.source.sessionId, note.source.seqs)
      for (const record of memories.records) if (isSessionSource(record.source)) addSeqs(record.source.sessionId, record.source.seqs)
      idx = { memoriesRef: memories, stableContextGeneration, recentRef: recent, bySession }
      this.stableReferencedSeqsIndex = idx
    }
    return idx.bySession.get(sessionId) ?? EMPTY_SEQ_SET
  }

  private getOrComputeStableContextEntry(params: StableContextCacheParams): StableContextCacheEntry {
    const {
      memories, recent, stableContextGeneration, prefsGeneration, sessionId,
      visible, resolvedView, maxBytes, slotProfileKey, codeDriftKey, renderCore, coreExcludeTextsOf, renderRecent,
    } = params
    const referencedSeqs = this.getReferencedSeqsForSession(memories, recent, stableContextGeneration, sessionId)
    const cacheKey = buildStableContextCacheKey({
      notes: recent.notes, records: memories.records, sessionId, resolvedView, visible,
      maxBytes, slotProfileKey, codeDriftKey, referencedSeqs,
    })
    const now = Date.now(), cached = this.stableContextCache.get(cacheKey)
    if (
      cached !== undefined && cached.stableContextGeneration === stableContextGeneration
      && cached.prefsGeneration === prefsGeneration && cached.recentRef === recent && now < cached.minExpiresAt
    ) {
      touchLruMap(this.stableContextCache, cacheKey, cached, 16)
      return cached
    }
    let lastCoreBudget: number | undefined
    let lastCoreResult: { readonly text: string; readonly ids: ReadonlySet<MemoryId> } | undefined
    const memoizedRenderCore = (budget: number) => {
      const clamped = Math.min(budget, 4096)
      if (lastCoreResult !== undefined && lastCoreBudget === clamped) return lastCoreResult
      const res = renderCore(budget)
      lastCoreBudget = clamped
      lastCoreResult = res
      return res
    }
    const parts = computeStableContextParts({
      maxBytes,
      renderCore: memoizedRenderCore,
      renderRecent,
      ...pickDefined({ coreExcludeTextsOf }),
    })
    const entry = {
      stableContextGeneration, prefsGeneration, recentRef: recent, minExpiresAt: computeMinExpiresAt(memories, now),
      text: parts.text, recentText: parts.recentText, coreText: parts.coreText, coreIds: parts.coreIds,
    }
    touchLruMap(this.stableContextCache, cacheKey, entry, 16)
    return entry
  }

  /**
   * 计算或复用缓存的 `<recent_memory>` + `<core_memory>` 稳定上下文。
   * @param params - 稳定上下文渲染与缓存参数。
   * @returns 拼接文本与核心记忆 ID 集合。
   */
  renderStableContextCached(params: StableContextCacheParams): { readonly text: string; readonly coreIds: ReadonlySet<MemoryId> } {
    if (params.maxBytes <= 0) return { text: '', coreIds: new Set() }
    const entry = this.getOrComputeStableContextEntry(params)
    return { text: entry.text, coreIds: entry.coreIds }
  }

  /**
   * 计算或复用缓存的完整稳定上下文快照（含用于根前缀冻结的 `coreSnippets`）。
   * @param params - 稳定上下文渲染与缓存参数。
   * @returns 含核心片段映射的完整稳定上下文快照。
   */
  renderStableContextSnapshotCached(
    params: StableContextCacheParams,
  ): StableContextParts & { readonly coreSnippets: ReadonlyMap<MemoryId, string> } {
    if (params.maxBytes <= 0) return { text: '', recentText: '', coreText: '', coreIds: new Set(), coreSnippets: new Map() }
    const entry = this.getOrComputeStableContextEntry(params)
    entry.coreSnippets ??= buildCoreSnippets(params.memories.records, entry.coreIds)
    return {
      text: entry.text, recentText: entry.recentText, coreText: entry.coreText,
      coreIds: entry.coreIds, coreSnippets: entry.coreSnippets,
    }
  }

  /**
   * 计算或复用冻结前缀 `<memory_update>` 增量计算所需的活跃核心候选列表。
   * @param params - 稳定上下文渲染与缓存参数。
   * @returns 活跃核心候选数组。
   */
  listActiveCoreCandidatesCached(params: StableContextCacheParams): readonly ActiveCoreCandidate[] {
    if (params.maxBytes <= 0) return []
    const entry = this.getOrComputeStableContextEntry(params)
    entry.candidates ??= buildActiveCoreCandidates(params.memories.records, entry.coreIds)
    return entry.candidates
  }

  /**
   * 计算或复用带冻结 `<core_memory>` 文本的稳定上下文。
   * @param params - 含 `frozenCoreText` 的稳定上下文缓存参数。
   * @returns 渲染后的稳定上下文文本。
   */
  renderStableWithFrozenCoreCached(
    params: Omit<StableContextCacheParams, 'slotProfileKey' | 'codeDriftKey' | 'renderCore'> & {
      readonly frozenCoreText: string
      readonly renderFallbackStable: (budget: number) => string
    },
  ): string {
    const {
      memories, recent, stableContextGeneration, prefsGeneration, sessionId, visible,
      resolvedView, frozenCoreText, maxBytes, renderRecent, renderFallbackStable,
    } = params
    if (maxBytes <= 0) return ''
    const referencedSeqs = this.getReferencedSeqsForSession(memories, recent, stableContextGeneration, sessionId)
    const cacheKey = buildStableContextCacheKey({
      notes: recent.notes, records: memories.records, sessionId, resolvedView, visible, maxBytes, referencedSeqs,
    })
    const now = Date.now()
    const cached = this.frozenStableContextCache.get(cacheKey)
    if (
      cached !== undefined && cached.stableContextGeneration === stableContextGeneration
      && cached.prefsGeneration === prefsGeneration && cached.recentRef === recent
      && cached.frozenCoreText === frozenCoreText && now < cached.minExpiresAt
    ) {
      touchLruMap(this.frozenStableContextCache, cacheKey, cached, 16)
      return cached.text
    }
    const text = renderStableWithFrozenCoreText({
      frozenCoreText, maxBytes, renderRecent, renderFallbackStable,
    })
    touchLruMap(this.frozenStableContextCache, cacheKey, {
      stableContextGeneration, prefsGeneration, recentRef: recent, frozenCoreText,
      minExpiresAt: computeMinExpiresAt(memories, now), text,
    }, 16)
    return text
  }

  /** 清空所有稳定上下文及序号索引缓存。 */
  clear(): void {
    this.stableContextCache.clear()
    this.frozenStableContextCache.clear()
    this.stableReferencedSeqsIndex = undefined
  }
}

/**
 * 执行低延迟本地 BM25 + 联想图 + 2-hop PPR `<recalled_memory>` 渲染。
 * @param params - 渲染参数及宿主引擎解析/词法缓存回调。
 * @returns 渲染出的 `<recalled_memory>` 文本及纳入的记录 ID 列表。
 */
export function executeRenderRelevantContextDetailed(params: {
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
  readonly associativeIndex: AssociativeGraphIndex
  readonly resolveEffective: (cleaned: string, nowMs: number) => {
    readonly records: readonly MemoryRecord[]
    readonly byId: ReadonlyMap<MemoryId, MemoryRecord>
    readonly visibleIdSet: ReadonlySet<string>
    readonly bypassViewCache: boolean
  }
  readonly getPreferencesMap: (doc: MemoryPreferencesDocument, gen: number) => ReadonlyMap<string, MemoryPreference>
  readonly getBM25Entry: (
    effective: readonly MemoryRecord[],
    preferences: ReadonlyMap<string, MemoryPreference>,
    nowMs: number,
    bypassViewCache: boolean,
  ) => Pick<BM25CacheEntry, 'searchFn' | 'scoredSearchFn'>
  readonly diverseTokenSetFor: (record: MemoryRecord) => ReadonlySet<string>
}): RecalledContextResult {
  const {
    memories, preferencesDoc, contentGeneration, prefsGeneration, maxBytesCap, sessionId, visible, query,
    resolvedView, excludeIds, maxBytes, limit, excludeTexts, usageTracker, runtimeDb, isCodeDrifted,
    activeSlotProfile, turnCompartment,
  } = params
  const empty: RecalledContextResult = { text: '', ids: [] }
  const cleaned = sanitizeRecallQuery(query)
  if (cleaned.length < 2 || !Number.isInteger(limit) || limit <= 0) return empty
  const defaultBudget = Math.min(maxBytesCap, 2048)
  const budget = maxBytes === undefined ? defaultBudget : Math.min(maxBytes, defaultBudget)
  if (budget <= 0) return empty
  const nowMs = params.nowMs ?? Date.now()
  const resolved = params.resolveEffective(cleaned, nowMs)
  const { records: effective, byId: effectiveById, visibleIdSet } = resolved
  if (effective.length === 0) return empty
  const preferences = params.getPreferencesMap(preferencesDoc, prefsGeneration)
  const { scoredSearchFn } = params.getBM25Entry(effective, preferences, nowMs, resolved.bypassViewCache)
  const primaryHits = scoredSearchFn(cleaned), expandedQuery = expandRecallQuery(cleaned)
  let combinedScoredHits: readonly { readonly id: MemoryId; readonly score: number; readonly lexicalScore: number }[] = primaryHits
  if (expandedQuery !== undefined) {
    const mergedById = new Map<MemoryId, { readonly id: MemoryId; readonly score: number; readonly lexicalScore: number }>()
    for (let i = 0, n = Math.min(primaryHits.length, MAX_BILINGUAL_MERGE_HITS); i < n; i += 1) {
      const hit = primaryHits[i]
      if (hit !== undefined) mergedById.set(hit.id, hit)
    }
    const expandedHits = scoredSearchFn(expandedQuery)
    for (let i = 0, n = Math.min(expandedHits.length, MAX_BILINGUAL_MERGE_HITS); i < n; i += 1) {
      const h = expandedHits[i]
      if (h === undefined) continue
      const scaledScore = h.score * 0.75, scaledLexical = h.lexicalScore * 0.75, prev = mergedById.get(h.id)
      if (prev === undefined || scaledScore > prev.score || scaledLexical > prev.lexicalScore) {
        mergedById.set(h.id, prev === undefined
          ? { id: h.id, score: scaledScore, lexicalScore: scaledLexical }
          : { id: h.id, score: Math.max(prev.score, scaledScore), lexicalScore: Math.max(prev.lexicalScore, scaledLexical) })
      }
    }
    combinedScoredHits = [...mergedById.values()].sort((a, b) => b.score - a.score || b.lexicalScore - a.lexicalScore)
  }
  if (runtimeDb === undefined || hasPriorityConstraintHubQuery(cleaned)) {
    combinedScoredHits = mergeAssociativeScoredHits({
      associativeIndex: params.associativeIndex, records: memories.records, contentGeneration,
      query: cleaned, scoredHits: combinedScoredHits, visibleIds: visibleIdSet,
      recordById: effectiveById, resolvedView, limit, minBm25Score: MIN_BM25_SCORE,
    })
  }
  const { lexicalNoiseRatio, pprMinScore } = usageTracker.getHarnessKnobs(inferRecallQueryDomain(cleaned))
  const queryEntities = turnCompartment !== undefined ? new Set(extractEntityKeys({ text: cleaned })) : undefined
  return renderRelevantContextDetailedFromHits({
    sessionId, visible, effective, preferences, scoredHits: combinedScoredHits,
    expandWithPpr: runtimeDb === undefined
      ? () => new Map()
      : (seedWeights, visibleSet) => runtimeDb.expandWithBipartitePPR(
        seedWeights, visibleSet, cardId => effectiveById.has(memoryId(cardId)),
      ),
    effectiveEbbinghausScore: (record, pinned, ts) => usageTracker.effectiveEbbinghausScore(record, pinned, ts),
    beliefMultiplierOf: (id) => {
      const rec = effectiveById.get(id)
      return rec === undefined ? 1 : usageTracker.beliefMultiplierOf(rec)
    },
    utilityScoreOf: id => usageTracker.utilityScoreOf(id, nowMs),
    lexicalNoiseRatio, pprMinScore, excludeIds, budget, limit, now: nowMs, effectiveById,
    tokenSetOf: record => params.diverseTokenSetFor(record),
    rerankCandidates: candidates => rerankWithExactTopicAndMemrl(
      candidates.map(c => ({ record: c.record, baseScore: c.score })), cleaned, usageTracker, nowMs,
    ),
    ...pickDefined({ excludeTexts, isCodeDrifted, activeSlotProfile, visibleIdSet, turnCompartment, query: cleaned, queryEntities }),
  })
}

/**
 * 异步执行只读混合语义 `<recalled_memory>` 渲染（1.5s 超时并回退词法通道）。
 * @param params - 异步渲染参数与近期混合分数缓存查找回调。
 * @returns 渲染结果（文本与纳入的记忆 ID 列表）。
 */
export async function executeRenderRecalledContextAsyncDetailed(params: RenderRecalledAsyncBase & {
  readonly isCodeDrifted?: ((record: MemoryRecord) => boolean) | undefined
  readonly activeSlotProfile?: ActiveSlotProfile | undefined
  readonly turnCompartment?: TurnCompartment | undefined
  readonly onFallbackError?: ((error: unknown) => void) | undefined
  readonly renderLexicalFallback: (cleaned: string, coreIds: ReadonlySet<MemoryId>) => RecalledContextResult
  readonly getCachedHybridScores: (cacheKey: string) => ReadonlyMap<MemoryId, number> | undefined
  readonly getDirectHybridEvidence?: () => HybridRecallEvidenceCapture | undefined
}): Promise<RecalledContextResult> {
  const {
    sessionId, visible, query, maxBytes, maxBytesCap, limit, signal, excludeTexts, coreIds, embeddingMode,
    preferences, usageTracker, isCodeDrifted, activeSlotProfile, turnCompartment, renderLexicalFallback,
    recallReadOnly,
  } = params
  const empty: RecalledContextResult = { text: '', ids: [] }
  const cleaned = sanitizeRecallQuery(query)
  if (cleaned.length < 2 || !Number.isInteger(limit) || limit <= 0) return empty
  if (embeddingMode === 'lexical') return renderLexicalFallback(cleaned, coreIds)
  const defaultBudget = Math.min(maxBytesCap, 2048)
  const budget = maxBytes === undefined ? defaultBudget : Math.min(maxBytes, defaultBudget)
  if (budget <= 0) return empty
  const domainKnobs = usageTracker.getHarnessKnobs(inferRecallQueryDomain(cleaned))
  const maxHits = Math.min(limit, domainKnobs.recommendedLimit, 5)
  const relativeNoiseRatio = Math.max(0.12, Math.min(0.45, domainKnobs.lexicalNoiseRatio * 0.66))
  const candidateLimit = Math.min(20, Math.max(maxHits * 4, 16))
  const timeoutMs = embeddingMode === 'local' || embeddingMode === 'builtin-local'
    ? LOCAL_PRE_STEP_RECALL_TIMEOUT_MS
    : REMOTE_PRE_STEP_RECALL_TIMEOUT_MS
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const combinedSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
  try {
    const outcome = await recallReadOnly(cleaned, candidateLimit, combinedSignal)
    if (outcome.mode === 'keyword' || outcome.records.length === 0) return renderLexicalFallback(cleaned, coreIds)
    const nowMs = Date.now()
    const recordById = new Map<MemoryId, MemoryRecord>(outcome.records.map(r => [r.id, r]))
    const queryEntities = turnCompartment !== undefined ? new Set(extractEntityKeys({ text: cleaned })) : undefined
    const directEvidence = params.getDirectHybridEvidence?.()
    const directPreBelief = directEvidence?.preBeliefScores
    const hasDirectPreBelief = directPreBelief !== undefined && outcome.records.some(r => directPreBelief.has(r.id))
    const cachedScores = hasDirectPreBelief
      ? directPreBelief
      : params.getCachedHybridScores(`${viewCacheKey(params.view)}\0${cleaned}`)
    const matchedHybridScores = cachedScores !== undefined && outcome.records.some(r => cachedScores.has(r.id))
      ? cachedScores : undefined
    const alreadyMemrlRanked = directPreBelief !== undefined || matchedHybridScores !== undefined
    const rawLexicalScores = directEvidence?.rawLexicalScores
    const semanticScores = directEvidence?.semanticScores
    const formatted = rankAndFormatAsyncRecalledContextDetailed({
      records: outcome.records, preferences, sessionId, visible, coreIds,
      effectiveEbbinghausScore: (record, pinned, ts) => usageTracker.effectiveEbbinghausScore(record, pinned, ts),
      beliefMultiplierOf: (id) => {
        const rec = recordById.get(id)
        return rec === undefined ? 1 : usageTracker.beliefMultiplierOf(rec)
      },
      utilityScoreOf: id => usageTracker.utilityScoreOf(id, nowMs),
      relativeNoiseRatio, maxHits, budget, now: nowMs,
      ...(matchedHybridScores !== undefined ? { recordScores: matchedHybridScores } : {}),
      ...(alreadyMemrlRanked
        ? {}
        : {
          rerankCandidates: candidates => rerankCandidatesWithMemrl(
            candidates.map(c => ({
              record: c.record, baseScore: c.score, utilityScore: usageTracker.utilityScoreOf(c.record.id, nowMs),
            })),
            nowMs,
          ).map(item => ({ record: item.record, score: item.finalScore })),
        }),
      ...pickDefined({
        rawLexicalScores, semanticScores, excludeTexts, isCodeDrifted, activeSlotProfile,
        turnCompartment, query: cleaned, queryEntities,
      }),
    })
    if (formatted.ids.length === 0) return formatted
    if (rawLexicalScores === undefined) {
      const { topRawLexicalScore: _discardRrfLexical, ...withoutRrfLexical } = formatted
      return withoutRrfLexical
    }
    let topRawLexicalScore = 0
    let topSemanticScore: number | undefined
    for (const id of formatted.ids) {
      const lex = rawLexicalScores.get(id)
      if (lex !== undefined && Number.isFinite(lex) && lex > topRawLexicalScore) topRawLexicalScore = lex
      const sem = semanticScores?.get(id)
      if (sem !== undefined && Number.isFinite(sem) && (topSemanticScore === undefined || sem > topSemanticScore)) {
        topSemanticScore = sem
      }
    }
    const { topRawLexicalScore: _prevLex, topSemanticScore: _prevSem, ...baseFormatted } = formatted
    return { ...baseFormatted, topRawLexicalScore, ...pickDefined({ topSemanticScore }) }
  } catch (error: unknown) {
    signal?.throwIfAborted()
    if (!isAbortError(error) || timeoutSignal.aborted) params.onFallbackError?.(error)
    return renderLexicalFallback(cleaned, coreIds)
  }
}

/**
 * 为当前活跃、已授权且未掌握的记忆条目增量预热向量嵌入缓存。
 * @param params - 嵌入路由、记忆读取器、语义索引、预算账本与实时有效性查询回调。
 * @returns 本轮预热条数与是否跳过标记。
 */
export async function executeWarmVectorsAsync(params: {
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
  readonly getLiveIndex: (doc: MemoryDocument) => LiveMemoryIndex
}): Promise<{ readonly warmed: number; readonly skipped: boolean }> {
  const { resolved, memories, semanticIndex, usageTracker, signal, maxCards } = params
  if (resolved.mode === 'lexical') return { warmed: 0, skipped: true }
  const snapshot = memories(), active = resolveCachedDocumentValidity(snapshot, true), now = Date.now()
  const eligible = snapshot.records
    .filter(row =>
      active(row.id) && row.mastery !== 'mastered' && row.mastery !== 'resolved'
      && (row.expiresAt === undefined || Date.parse(row.expiresAt) > now)
      && (resolved.mode === 'local' || resolved.isScopeAuthorized(row.scope)),
    )
    .sort((a, b) =>
      usageTracker.effectiveLastUsedAtOf(b).localeCompare(usageTracker.effectiveLastUsedAtOf(a))
      || b.createdAt.localeCompare(a.createdAt))
  if (eligible.length === 0) return { warmed: 0, skipped: true }
  const scopeById = new Map<string, MemoryScope>(eligible.map(item => [item.id, item.scope]))
  const isCloudProvider = params.isCloudProvider ?? (resolved.mode !== 'local')
  const warmed = await semanticIndex.warm(toSemanticCandidates(eligible), {
    fingerprint: resolved.fingerprint,
    embedBatch: resolved.mode === 'local'
      ? resolved.embedBatch
      : (texts, abortSignal, meta) => resolved.embedBatch(
        texts, resolveCandidateScopes(scopeById, meta?.candidateIds), 'candidates', abortSignal,
      ),
    signal: signal ?? new AbortController().signal, maxNewEmbeddings: maxCards, isCloudProvider,
    ...pickDefined({ budgetLedger: params.budgetLedger, budgetWindow: params.budgetWindow, reserveBudget: params.reserveBudget }),
    isCurrent: (id, revision) => {
      const { byId, isValid } = params.getLiveIndex(memories())
      const targetId = memoryId(id)
      const current = byId.get(targetId)
      return current !== undefined && isValid(targetId) && semanticRevision(current) === revision
        && (resolved.mode === 'local' || resolved.isScopeAuthorized(current.scope))
    },
  })
  return { warmed, skipped: false }
}
