/**
 * BM25 LRU view cache, lexical tokenization and model-index cache, live-validity index,
 * hybrid lexical/vector recall channel fusion, matched-usage selection, vector warming,
 * and stable/recalled context caching extracted from {@link MemoryStore}.
 * Strictly acyclic: never imports `store.ts`.
 */
import { isDeepStrictEqual } from 'node:util'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { AssociativeGraphIndex, hasPriorityConstraintHubQuery, mergeAssociativeScoredHits } from './associative-consolidation.ts'
import { createBM25ScoredIndex, MIN_BM25_SCORE, prepareBM25Tokens, type WeightedToken } from './bm25.ts'
import type { BudgetLedger } from './budget-ledger.ts'
import type { TurnCompartment } from './confirmation-policy.ts'
import { memoryId, type MemoryDocument, type RecentDocument } from './durable.ts'
import { embedTextsDetailed, type EmbeddingConfig, type ResolvedMemoryEmbedding } from './embedding.ts'
import { recordVisible } from './evolution.ts'
import { isSessionSource } from './store-evolution.ts'
import { extractEntityKeys } from './fsrs.ts'
import {
  filterLiveModelIndexEntries, isAbortError, matchesDomainAndTopic, normalizeTopicFilter, pickDefined, touchLruMap,
} from './internal-helpers.ts'
import { MEMRL_MAX_MULTIPLIER, MEMRL_MIN_MULTIPLIER, rerankCandidatesWithMemrl } from './memrl-rerank.ts'
import { preferenceScore, type MemoryPreferencesDocument } from './preferences.ts'
import { inferRecallQueryDomain } from './retrieval-harness.ts'
import type { MemoryRuntimeDb } from './runtime-db.ts'
import type { SemanticCandidate, SemanticIndex } from './semantic.ts'
import type { ActiveSlotProfile } from './slot-firewall.ts'
import {
  buildActiveCoreCandidates, buildCoreSnippets, buildStableContextCacheKey, computeStableContextParts,
  rankAndFormatAsyncRecalledContextDetailed, renderRelevantContextDetailedFromHits, renderStableWithFrozenCoreText,
  sanitizeRecallQuery, type ActiveCoreCandidate, type RecalledContextResult, type StableContextParts,
} from './store-context.ts'
export type { RecalledContextResult } from './store-context.ts'
import { newerIsoTimestamp, semanticRevision } from './store-lifecycle.ts'
import { computeMinExpiresAt, fuseCloudAndLexicalRecall, rankLexicalAndPprSearch } from './store-overview.ts'
import type { MemoryUsageTracker } from './store-usage.ts'
import { computeFadeMemTieBreakBonus } from './surprise-fade.ts'
import type {
  MemoryCategory, MemoryDomain, MemoryId, MemoryIndexEntry, MemoryLimits, MemoryPreference, MemoryRecallOutcome,
  MemoryRecord, MemoryScope, MemoryView,
} from './types.ts'
import {
  evaluateBiTemporalValidity, hasHistoricalTimeCue, isRecordValidAtTime, isRecordValidBiTemporal, memoryValidity,
} from './validity.ts'

const EMPTY_SEQ_SET: ReadonlySet<number> = new Set()
const MAX_BILINGUAL_MERGE_HITS = 64

const liveValidityCache = new WeakMap<
  MemoryDocument,
  { readonly recordCount: number; readonly minExpiresAt: number; readonly isValid: (id: MemoryId) => boolean }
>()

function resolveCachedDocumentValidity(document: MemoryDocument, allowCache: boolean): (id: MemoryId) => boolean {
  if (!allowCache) return memoryValidity(document)
  const now = Date.now()
  const cached = liveValidityCache.get(document)
  if (cached !== undefined && cached.recordCount === document.records.length && now < cached.minExpiresAt) return cached.isValid
  const isValid = memoryValidity(document)
  liveValidityCache.set(document, { recordCount: document.records.length, minExpiresAt: computeMinExpiresAt(document, now), isValid })
  return isValid
}

function computeMinViewExpiry(document: MemoryDocument, now: number): number {
  let minBoundary = computeMinExpiresAt(document, now)
  for (const row of document.records) {
    if (row.status !== 'active') continue
    for (const bound of [row.occurredFrom, row.occurredTo]) {
      if (bound === undefined) continue
      const ts = Date.parse(bound)
      if (Number.isFinite(ts) && ts > now && ts < minBoundary) minBoundary = ts
    }
  }
  return minBoundary
}

function indexRecords(source: readonly MemoryRecord[], keep: (item: MemoryRecord) => boolean): {
  readonly records: MemoryRecord[]
  readonly byId: ReadonlyMap<MemoryId, MemoryRecord>
  readonly visibleIdSet: ReadonlySet<string>
  readonly dropped: boolean
} {
  const records: MemoryRecord[] = []
  const byId = new Map<MemoryId, MemoryRecord>()
  const visibleIdSet = new Set<string>()
  let dropped = false
  for (const item of source) {
    if (!keep(item)) {
      dropped = true
      continue
    }
    records.push(item)
    byId.set(item.id, item)
    visibleIdSet.add(item.id)
  }
  return { records, byId, visibleIdSet, dropped }
}

const BILINGUAL_RECALL_GLOSSARY: readonly (readonly [RegExp, readonly string[]])[] = [
  [/数据库/u, ['database', 'postgresql', 'sqlite', 'mysql']], [/\b(?:database|postgresql|postgres|sqlite|mysql)\b/iu, ['数据库']],
  [/连接池/u, ['connection', 'pool']], [/\bconnection\s+pool\b/iu, ['连接池']],
  [/超时/u, ['timeout']], [/\btimeout\b/iu, ['超时']],
  [/认证|鉴权|登录/u, ['auth', 'authentication', 'login']], [/\b(?:auth|authentication|login)\b/iu, ['认证', '鉴权']],
  [/令牌|凭证/u, ['token', 'jwt']], [/\b(?:token|jwt)\b/iu, ['令牌', '轮换']],
  [/轮换|刷新/u, ['rotation', 'refresh']], [/\b(?:rotation|refresh)\b/iu, ['轮换']],
  [/分布式锁/u, ['distributed', 'lock', 'redisson']], [/\b(?:distributed\s+lock|redisson)\b/iu, ['分布式锁']],
  [/续期/u, ['watchdog', 'renew', 'lease']], [/\bwatchdog\b/iu, ['续期']],
  [/内存泄漏|内存泄露/u, ['memory', 'leak', 'heap']], [/\bmemory\s+leak\b/iu, ['内存泄漏']],
  [/排查|调试/u, ['debug', 'troubleshoot']], [/\b(?:debug|troubleshoot)\b/iu, ['排查']],
  [/网关/u, ['gateway']], [/\bgateway\b/iu, ['网关']],
  [/熔断器?|降级/u, ['circuit', 'breaker', 'fallback']], [/\b(?:circuit\s+breaker|fallback)\b/iu, ['熔断', '降级']],
  [/限流/u, ['rate', 'limit']], [/\brate[- ]limit\b/iu, ['限流']],
  [/重试/u, ['retry', 'backoff']], [/\bretry\b/iu, ['重试']],
  [/报错|异常|错误/u, ['error', 'exception']], [/\b(?:error|exception)\b/iu, ['报错', '错误']],
  [/构建|打包/u, ['build', 'bundler']], [/\b(?:build|bundler)\b/iu, ['构建', '打包']],
  [/迁移/u, ['migration']], [/\bmigration\b/iu, ['迁移']],
  [/配置/u, ['config', 'configuration']], [/\b(?:config|configuration)\b/iu, ['配置']],
  [/缓存/u, ['cache']], [/\bcache\b/iu, ['缓存']],
  [/并发|协程/u, ['concurrency', 'goroutine']], [/\b(?:concurrency|goroutine)\b/iu, ['并发', '协程']],
  [/死锁/u, ['deadlock']], [/\bdeadlock\b/iu, ['死锁']],
  [/事务/u, ['transaction']], [/\btransaction\b/iu, ['事务']],
  [/端口/u, ['port']], [/\bport\b/iu, ['端口']],
  [/审计/u, ['audit']], [/\baudit\b/iu, ['审计']],
  [/延迟|性能/u, ['latency', 'performance']], [/\b(?:latency|performance)\b/iu, ['延迟', '性能']],
]

const RECALL_EXACT_IDENT_RE = new RegExp([
  String.raw`(?:[A-Z]{2,}[_-][A-Z0-9_-]{1,24}`,
  String.raw`|\bv?\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?\b`,
  String.raw`|[A-Za-z0-9_.-]+\.(?:json|ts|tsx|js|jsx|yml|yaml|toml|md|sql|rs|go|py)`,
  String.raw`|第[一二三四五六七八九十百千万\d]+[章节条款项])`,
].join(''), 'gu')

const FULLWIDTH_OR_COMPAT_RECALL_RE = /[\uFF00-\uFFEF\u3000\u00A0\u2000-\u206F]/u
const HAS_HAN_RECALL_RE = /[\u4E00-\u9FFF]/u
const HAS_ASCII_RECALL_RE = /[A-Za-z]/u

/** 构建有界的查询侧中英文技术同义扩展（最多追加 8 个未出现过的跨语言检索词）。 */
function expandBilingualRecallQuery(query: string): string | undefined {
  const norm = (FULLWIDTH_OR_COMPAT_RECALL_RE.test(query) ? query.normalize('NFKC') : query).trim()
  if (norm.length === 0) return undefined
  const hasCjk = HAS_HAN_RECALL_RE.test(norm), hasAscii = HAS_ASCII_RECALL_RE.test(norm)
  if (!hasCjk && !hasAscii) return undefined
  const lower = norm.toLocaleLowerCase(), added: string[] = [], seen = new Set<string>()
  for (const [idx, [pattern, expansions]] of BILINGUAL_RECALL_GLOSSARY.entries()) {
    if (((idx & 1) === 0 ? !hasCjk : !hasAscii) || !pattern.test(norm)) continue
    for (const token of expansions) {
      const tl = token.toLocaleLowerCase()
      if (seen.has(tl) || lower.includes(tl)) continue
      seen.add(tl)
      added.push(token)
      if (added.length >= 8) return `${norm} ${added.join(' ')}`
    }
  }
  return added.length === 0 ? undefined : `${norm} ${added.join(' ')}`
}

/** Stage-1 精确标识符词法重排加分上限，确保精确符号仅打破近似并列而不碾压高置信语义首项。 */
export const MAX_STAGE1_EXACT_IDENT_BOOST = 0.35

function rerankWithExactTopicAndMemrl(
  candidates: readonly { readonly record: MemoryRecord; readonly baseScore: number }[],
  query: string, usageTracker: MemoryUsageTracker, nowMs: number,
): { readonly record: MemoryRecord; readonly score: number }[] {
  if (candidates.length <= 1) return candidates.map(item => ({ record: item.record, score: item.baseScore }))
  const normQuery = query.normalize('NFKC')
  const exactIdents = [...new Set((normQuery.match(RECALL_EXACT_IDENT_RE) ?? []).map(s => s.toLowerCase()))]
  const exactIdentSet = new Set(exactIdents)
  const queryTerms = normQuery.toLocaleLowerCase().split(/\s+/u).filter(t => t.length >= 2 && !exactIdentSet.has(t))
  const identRegexes = exactIdents.map(ident => ({
    ident,
    re: /^[a-z0-9_.-]+$/u.test(ident)
      ? new RegExp(`(?<![a-z0-9_-])${ident.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![a-z0-9_-])`, 'iu')
      : undefined,
  }))
  const denom = Math.max(1, identRegexes.length)
  const perText = MAX_STAGE1_EXACT_IDENT_BOOST / denom, perMeta = (MAX_STAGE1_EXACT_IDENT_BOOST * 0.8) / denom
  let topBase = 0
  for (const item of candidates) if (item.baseScore > topBase) topBase = item.baseScore
  const scale = topBase > 0 ? topBase : 1, hasSignals = identRegexes.length > 0 || queryTerms.length > 0
  const stage1 = candidates.map((item) => {
    let boost = 0
    if (hasSignals) {
      const textLower = item.record.text.normalize('NFKC').toLocaleLowerCase()
      const metaLower = [item.record.topic ?? '', ...(item.record.tags ?? [])].join(' ').normalize('NFKC').toLocaleLowerCase()
      let exactBoost = 0, topicBoost = 0
      for (const { ident, re } of identRegexes) {
        if (re !== undefined ? re.test(textLower) : textLower.includes(ident)) exactBoost += perText
        else if (metaLower.length > 0 && (re !== undefined ? re.test(metaLower) : metaLower.includes(ident))) exactBoost += perMeta
      }
      if (metaLower.length > 0) for (const term of queryTerms) if (metaLower.includes(term)) topicBoost += 0.25
      boost = scale * (Math.min(MAX_STAGE1_EXACT_IDENT_BOOST, exactBoost) + topicBoost)
    }
    return { record: item.record, baseScore: item.baseScore + boost, utilityScore: usageTracker.utilityScoreOf(item.record.id, nowMs) }
  })
  return rerankCandidatesWithMemrl(stage1, nowMs).map(item => ({ record: item.record, score: item.finalScore }))
}

/** 判断候选记录是否属于程序性技能/经验/避坑条目。 */
export function isProceduralSkillCandidate(record: Pick<MemoryRecord, 'kind' | 'proceduralSkill'>): boolean {
  return record.kind === 'experience' || record.kind === 'pitfall' || record.proceduralSkill !== undefined
}

/** 将效用乘子钳制至单阶段 MemRL 有界区间 `[MEMRL_MIN_MULTIPLIER, MEMRL_MAX_MULTIPLIER]`（不进行二次平方）。 */
export function computeMemRlProceduralMultiplier(baseUtilityMultiplier: number): number {
  if (!Number.isFinite(baseUtilityMultiplier) || baseUtilityMultiplier === 1) return 1
  return Math.round(Math.max(MEMRL_MIN_MULTIPLIER, Math.min(MEMRL_MAX_MULTIPLIER, baseUtilityMultiplier)) * 10_000) / 10_000
}

/** 使用预计算的效用乘子直接与 `baseScore` 相乘执行单阶段保分重排（缺省 `baseScore` 默认为 `1`）。 */
export function rerankProceduralCandidatesWithQValue(
  candidates: readonly { readonly record: MemoryRecord; readonly baseScore?: number }[],
  utilityMultiplierOf: (id: MemoryId) => number,
): MemoryRecord[] {
  if (candidates.length <= 1) return candidates.map(item => item.record)
  return candidates
    .map((item, idx) => {
      const baseScore = item.baseScore === undefined
        ? 1
        : (Number.isFinite(item.baseScore) && item.baseScore > 0 ? item.baseScore : 0)
      const mult = computeMemRlProceduralMultiplier(utilityMultiplierOf(item.record.id))
      return { record: item.record, finalScore: Math.round(baseScore * mult * 1_000_000) / 1_000_000, idx }
    })
    .sort((a, b) => b.finalScore - a.finalScore || a.idx - b.idx)
    .map(entry => entry.record)
}

/** 视图级加权 BM25 索引有界 LRU 缓存最大条目数。 */
export const MAX_BM25_CACHE = 16

/** BM25 索引相关性比较使用的状态统计。 */
export interface BM25CacheStats { readonly entries: number; readonly hits: number; readonly builds: number; readonly invalidations: number }

/** 判断两份记忆文档快照之间是否存在任何需要失效 BM25 索引缓存的记录变更（纯 usage/草稿变更返回 `false`）。 */
export function hasBm25RelevantRecordChanges(
  before: Pick<MemoryDocument, 'records'>, after: Pick<MemoryDocument, 'records'>,
): boolean {
  if (before.records.length !== after.records.length) return true
  for (let i = 0; i < before.records.length; i += 1) {
    const prev = before.records[i], next = after.records[i]
    if (prev === undefined || next === undefined) return true
    if (
      prev.id !== next.id || prev.factId !== next.factId || prev.text !== next.text || prev.topic !== next.topic
      || prev.status !== next.status || prev.category !== next.category || prev.domain !== next.domain
      || prev.expiresAt !== next.expiresAt || prev.validFrom !== next.validFrom || prev.validTo !== next.validTo
      || prev.occurredFrom !== next.occurredFrom || prev.occurredTo !== next.occurredTo || prev.replaces !== next.replaces
      || (prev.tags !== next.tags && !isDeepStrictEqual(prev.tags, next.tags))
      || (prev.anchoredPaths !== next.anchoredPaths && !isDeepStrictEqual(prev.anchoredPaths, next.anchoredPaths))
      || (prev.scope !== next.scope && !isDeepStrictEqual(prev.scope, next.scope))
      || (prev.derivedFrom !== next.derivedFrom && !isDeepStrictEqual(prev.derivedFrom, next.derivedFrom))
      || (prev.historyFrom !== next.historyFrom && !isDeepStrictEqual(prev.historyFrom, next.historyFrom))
      || (prev.proceduralSkill !== next.proceduralSkill && !isDeepStrictEqual(prev.proceduralSkill, next.proceduralSkill))
    ) return true
  }
  return false
}

/** 判断两份偏好文档之间是否存在影响 BM25 偏好加权（`factId`、`pinned`、`importance`）的实质变化。 */
export function hasBm25RelevantPreferenceChanges(
  before: MemoryPreferencesDocument, after: MemoryPreferencesDocument,
): boolean {
  if (before.items.length !== after.items.length) return true
  for (let i = 0; i < before.items.length; i += 1) {
    const prev = before.items[i], next = after.items[i]
    if (prev === undefined || next === undefined) return true
    if (prev.factId !== next.factId || prev.pinned !== next.pinned || prev.importance !== next.importance) return true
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
  readonly scores?: ReadonlyMap<MemoryId, number>
  readonly historicalIds?: ReadonlySet<MemoryId>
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

interface StableContextCacheParams {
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
  readonly renderRecent: (budget: number) => string
}

interface StableContextCacheEntry extends StableContextParts {
  readonly stableContextGeneration: number
  readonly prefsGeneration: number
  readonly recentRef: RecentDocument
  readonly minExpiresAt: number
  coreSnippets?: ReadonlyMap<MemoryId, string>
  candidates?: readonly ActiveCoreCandidate[]
}

function viewCacheKey(resolvedView: MemoryView, categoryTag?: string): string {
  const lens = resolvedView.lens !== undefined && resolvedView.lens !== 'full' ? `|lens:${resolvedView.lens}` : ''
  const muted = resolvedView.mutedIds !== undefined && resolvedView.mutedIds.size > 0
    ? `|muted:${[...resolvedView.mutedIds].sort().join(',')}` : ''
  return `${resolvedView.sessionId}|${resolvedView.workspaceId ?? ''}${categoryTag === undefined ? '' : `|${categoryTag}`}${lens}${muted}`
}

function resolveCandidateScopes(scopeById: ReadonlyMap<string, MemoryScope>, candidateIds?: readonly string[]): MemoryScope[] {
  const batchScopes = candidateIds?.map(id => scopeById.get(id))
  return batchScopes !== undefined && batchScopes.every((s): s is MemoryScope => s !== undefined) ? batchScopes : []
}

function computePartialCloudRrfScores(
  selectedIds: readonly MemoryId[],
  lexicalHitIds: readonly MemoryId[],
  pureVectorIds: readonly string[],
  cloudIdSet: ReadonlySet<string>,
): Map<MemoryId, number> {
  const lexRank = new Map(lexicalHitIds.map((id, rank) => [id, 1 / (61 + rank)]))
  const vecRank = new Map(pureVectorIds.map((rawId, rank) => [memoryId(rawId), 1 / (61 + rank)]))
  const out = new Map<MemoryId, number>()
  for (const id of selectedIds) {
    const lex = lexRank.get(id) ?? 0
    const vec = vecRank.get(id) ?? 0
    const score = !cloudIdSet.has(id) ? lex : Math.max(0.985 * lex, 0.984 * vec) + 0.015 * Math.min(lex, vec)
    if (score > 0) out.set(id, score)
  }
  return out
}

/** Validate `MemoryLimits` recent bounds and optional static embedding settings. */
export function resolveStoreLimitsAndEmbedding(
  limits: MemoryLimits, recentHardItems: number, recentHardBytes: number,
  resolveEmbedding?: () => ResolvedMemoryEmbedding,
): ResolvedStoreRuntimeConfig {
  const maxItems = limits.maxRecentItems ?? recentHardItems
  const maxBytes = limits.maxRecentBytes ?? recentHardBytes
  if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > recentHardItems) throw new Error('memory: invalid recent item limit')
  if (!Number.isInteger(maxBytes) || maxBytes < 64 || maxBytes > recentHardBytes) throw new Error('memory: invalid recent byte limit')
  let embeddingConfig: EmbeddingConfig | undefined
  if (limits.embedding !== undefined) {
    const dims = limits.embedding.dimensions
    if (dims !== undefined && (!Number.isInteger(dims) || dims < 1 || dims > 8192)) throw new Error('memory: invalid embedding dimensions')
    const baseUrl = limits.embedding.baseUrl?.trim() ?? '', model = limits.embedding.model?.trim() ?? ''
    if (baseUrl !== '' && model !== '') {
      const apiKey = limits.embedding.apiKey?.trim()
      embeddingConfig = { baseUrl, model, ...pickDefined({ apiKey: apiKey || undefined, dimensions: dims }) }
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
  return { maxItems, maxBytes, ...pickDefined({ embeddingConfig }), resolveEmbeddingFn }
}

/** Select active (or allowed historical `superseded`) in-scope records in rank order without mutating non-active usage. */
export function selectRecallRecordsFromDocument(params: {
  readonly document: MemoryDocument
  readonly selectedIds: readonly MemoryId[]
  readonly currentView: MemoryView
  readonly category?: MemoryCategory
  readonly domain?: MemoryDomain
  readonly topic?: string
  readonly limit: number
  readonly updateUsageInPlace: boolean
  readonly usageTracker: MemoryUsageTracker
  readonly byId?: ReadonlyMap<MemoryId, MemoryRecord>
  readonly historicalIds?: ReadonlySet<MemoryId>
}): MemoryRecord[] {
  const { document, selectedIds, currentView, category, domain, topic, limit, updateUsageInPlace, usageTracker, historicalIds } = params
  const topicFilter = normalizeTopicFilter(topic)
  const byId = params.byId ?? new Map(document.records.map(candidate => [candidate.id, candidate]))
  const active = resolveCachedDocumentValidity(document, !updateUsageInPlace && params.byId !== undefined)
  const now = updateUsageInPlace ? new Date(Date.now()).toISOString() : undefined
  const records: MemoryRecord[] = []
  for (const id of selectedIds) {
    const row = byId.get(id)
    if (row === undefined || !recordVisible(row, currentView)) continue
    const allowHistorical = row.status === 'superseded' && historicalIds?.has(row.id) === true
    if (!active(row.id) && !allowHistorical) continue
    if ((category !== undefined && row.category !== category) || !matchesDomainAndTopic(row, domain, topicFilter)) continue
    if (row.status !== 'active') records.push(structuredClone(row))
    else if (now !== undefined) {
      row.lastUsedAt = newerIsoTimestamp(usageTracker.effectiveLastUsedAtOf(row), now)
      row.useCount = usageTracker.effectiveUseCountOf(row) + 1
      records.push(row)
    } else records.push(usageTracker.overlayUsage(row))
    if (records.length === limit) break
  }
  return records
}

/** Deduplicate and select active, in-scope records for `recordMatchedUsage`. */
export function selectMatchedRecordsByIds(params: {
  readonly document: MemoryDocument
  readonly ids: readonly MemoryId[]
  readonly currentView: MemoryView
  readonly updateUsageInPlace: boolean
  readonly nowIso?: string
  readonly usageTracker: MemoryUsageTracker
  readonly byId?: ReadonlyMap<MemoryId, MemoryRecord>
}): MemoryRecord[] {
  const { document, ids, currentView, updateUsageInPlace, nowIso, usageTracker } = params
  const byId = params.byId ?? new Map(document.records.map(candidate => [candidate.id, candidate]))
  const active = resolveCachedDocumentValidity(document, !updateUsageInPlace && params.byId !== undefined)
  const matched: MemoryRecord[] = [], seen = new Set<MemoryId>()
  for (const id of ids) {
    if (seen.has(id)) continue
    seen.add(id)
    const row = byId.get(id)
    if (row === undefined || !active(row.id) || !recordVisible(row, currentView)) continue
    if (updateUsageInPlace && nowIso !== undefined) {
      row.lastUsedAt = newerIsoTimestamp(usageTracker.effectiveLastUsedAtOf(row), nowIso)
      row.useCount = usageTracker.effectiveUseCountOf(row) + 1
    }
    matched.push(row)
  }
  return matched
}

interface RenderRecalledAsyncBase {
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
  readonly recallReadOnly: (cleaned: string, candidateLimit: number, combinedSignal: AbortSignal) => Promise<MemoryRecallOutcome>
}

function toSemanticCandidates(records: readonly MemoryRecord[]): SemanticCandidate[] {
  return records.map(item => ({ id: item.id, revision: semanticRevision(item), text: item.text }))
}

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
  private readonly stableContextCache = new Map<string, StableContextCacheEntry>()
  private readonly frozenStableContextCache = new Map<string, FrozenStableCacheEntry>()
  private readonly effectiveViewCache = new Map<string, EffectiveViewCacheEntry>()
  private readonly recentHybridScoreCache = new Map<string, ReadonlyMap<MemoryId, number>>()
  private readonly diverseTokenCache = new WeakMap<MemoryRecord, { readonly text: string; readonly tokens: ReadonlySet<string> }>()
  readonly associativeIndex = new AssociativeGraphIndex()
  private cachedLiveIndex?: CachedLiveIndexEntry
  private cachedPrefsDoc: MemoryPreferencesDocument | undefined = undefined
  private cachedPrefsGen: number | undefined = undefined
  private cachedPrefsMap: ReadonlyMap<string, MemoryPreference> | undefined = undefined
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
    liveValidityCache.set(memories, { recordCount: memories.records.length, minExpiresAt, isValid })
    const built = { docRef: memories, minExpiresAt, byId, isValid }
    this.cachedLiveIndex = built
    return built
  }

  private getEffectiveViewCacheEntry(
    memories: MemoryDocument, resolvedView: MemoryView, now = Date.now(),
  ): EffectiveViewCacheEntry {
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
        snap.presentRecords = indexed.records
        snap.presentById = indexed.byId
        snap.presentVisibleIdSet = indexed.visibleIdSet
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
            && isRecordValidBiTemporal(current, { queryText: query }, eff.nowIso)
            && semanticRevision(current) === revision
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
              && isRecordValidBiTemporal(current, { queryText: query }, eff.nowIso)
              && semanticRevision(current) === revision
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
    const resolved = this.resolveRecallEffectiveSet({
      document: memories, query: cleaned, resolvedView, nowMs,
      ...pickDefined({ passedEffective: params.effective, passedById: params.effectiveById, passedVisibleIds: params.visibleIdSet }),
    })
    const { records: effective, byId: effectiveById, visibleIdSet } = resolved
    if (effective.length === 0) return empty
    const preferences = this.getPreferencesMap(preferencesDoc, prefsGeneration)
    const { scoredSearchFn } = this.getBM25Entry({
      document: memories, effective, preferences, preferencesDoc,
      liveMemories: memories, livePreferences: preferencesDoc,
      contentGeneration, prefsGeneration, resolvedView, nowMs,
      ...pickDefined({ bypassViewCache: resolved.bypassViewCache ? true : undefined }),
    })
    const primaryHits = scoredSearchFn(cleaned), expandedQuery = expandBilingualRecallQuery(cleaned)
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
        associativeIndex: this.associativeIndex, records: memories.records, contentGeneration,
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
      effectiveEbbinghausScore: (record, pinned, ts) =>
        usageTracker.effectiveEbbinghausScore(record, pinned, ts) * (1 + computeFadeMemTieBreakBonus({ ...record, pinned }, ts)),
      utilityMultiplierOf: (id) => {
        const rec = effectiveById.get(id)
        return rec === undefined ? 1 : usageTracker.beliefMultiplierOf(rec)
      },
      utilityScoreOf: id => usageTracker.utilityScoreOf(id, nowMs),
      lexicalNoiseRatio, pprMinScore, excludeIds, budget, limit, now: nowMs, effectiveById,
      tokenSetOf: record => this.diverseTokenSetFor(record),
      rerankCandidates: candidates => rerankWithExactTopicAndMemrl(
        candidates.map(c => ({ record: c.record, baseScore: c.score })), cleaned, usageTracker, nowMs,
      ),
      ...pickDefined({ excludeTexts, isCodeDrifted, activeSlotProfile, visibleIdSet, turnCompartment, query: cleaned, queryEntities }),
    })
  }

  /** Render low-latency local BM25 + PPR `<recalled_memory>` context for one user turn. */
  renderRelevantContext(params: Parameters<MemoryRecallEngine['renderRelevantContextDetailed']>[0]): string {
    return this.renderRelevantContextDetailed(params).text
  }

  private getOrComputeStableContextEntry(params: StableContextCacheParams): StableContextCacheEntry {
    const {
      memories, recent, stableContextGeneration, prefsGeneration, sessionId,
      visible, resolvedView, maxBytes, slotProfileKey, codeDriftKey, renderCore, renderRecent,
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
    let lastCoreBudget: number | undefined, lastCoreResult: { readonly text: string; readonly ids: ReadonlySet<MemoryId> } | undefined
    const memoizedRenderCore = (budget: number) => {
      const clamped = Math.min(budget, 4096)
      if (lastCoreResult !== undefined && lastCoreBudget === clamped) return lastCoreResult
      const res = renderCore(budget); lastCoreBudget = clamped; lastCoreResult = res; return res
    }
    const parts = computeStableContextParts({ maxBytes, renderCore: memoizedRenderCore, renderRecent })
    const entry = {
      stableContextGeneration, prefsGeneration, recentRef: recent, minExpiresAt: computeMinExpiresAt(memories, now),
      text: parts.text, recentText: parts.recentText, coreText: parts.coreText, coreIds: parts.coreIds,
    }
    touchLruMap(this.stableContextCache, cacheKey, entry, 16)
    return entry
  }

  /** Compute or serve cached stable `<recent_memory>` + `<core_memory>` context parts. */
  renderStableContextCached(params: StableContextCacheParams): { readonly text: string; readonly coreIds: ReadonlySet<MemoryId> } {
    if (params.maxBytes <= 0) return { text: '', coreIds: new Set() }
    const entry = this.getOrComputeStableContextEntry(params)
    return { text: entry.text, coreIds: entry.coreIds }
  }

  /** Compute or serve cached stable context snapshot including core text and snippets for root KV-cache freeze. */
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

  /** Compute or serve cached active core candidates for frozen-prefix `<memory_update>` deltas. */
  listActiveCoreCandidatesCached(params: StableContextCacheParams): readonly ActiveCoreCandidate[] {
    if (params.maxBytes <= 0) return []
    const entry = this.getOrComputeStableContextEntry(params)
    entry.candidates ??= buildActiveCoreCandidates(params.memories.records, entry.coreIds)
    return entry.candidates
  }

  /** Compute or serve cached frozen-core stable context (`<recent_memory>` + frozen `<core_memory>`). */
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
    if (maxBytes <= 0 || resolvedView.lens === 'incognito') return ''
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
      frozenCoreText, maxBytes, lens: resolvedView.lens, renderRecent, renderFallbackStable,
    })
    touchLruMap(this.frozenStableContextCache, cacheKey, {
      stableContextGeneration, prefsGeneration, recentRef: recent, frozenCoreText,
      minExpiresAt: computeMinExpiresAt(memories, now), text,
    }, 16)
    return text
  }

  /** Asynchronously render per-turn `<recalled_memory>` and included record IDs (1.5s timeout, BM25 fallback). */
  async renderRecalledContextAsyncDetailed(params: RenderRecalledAsyncBase & {
    readonly isCodeDrifted?: ((record: MemoryRecord) => boolean) | undefined
    readonly activeSlotProfile?: ActiveSlotProfile | undefined
    readonly turnCompartment?: TurnCompartment | undefined
    readonly onFallbackError?: ((error: unknown) => void) | undefined
    readonly renderLexicalFallback: (cleaned: string, coreIds: ReadonlySet<MemoryId>) => RecalledContextResult
  }): Promise<RecalledContextResult> {
    const {
      sessionId, visible, query, maxBytes, maxBytesCap, limit, signal, excludeTexts, coreIds, embeddingMode,
      preferences, usageTracker, isCodeDrifted, activeSlotProfile, turnCompartment, renderLexicalFallback, recallReadOnly,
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
    const timeoutSignal = AbortSignal.timeout(1500)
    const combinedSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
    try {
      const outcome = await recallReadOnly(cleaned, candidateLimit, combinedSignal)
      if (outcome.mode === 'keyword' || outcome.records.length === 0) return renderLexicalFallback(cleaned, coreIds)
      const nowMs = Date.now()
      const recordById = new Map<MemoryId, MemoryRecord>(outcome.records.map(r => [r.id, r]))
      const queryEntities = turnCompartment !== undefined ? new Set(extractEntityKeys({ text: cleaned })) : undefined
      const cachedScores = this.recentHybridScoreCache.get(`${viewCacheKey(params.view)}\0${cleaned}`)
      const matchedHybridScores = cachedScores !== undefined && outcome.records.every(r => cachedScores.has(r.id))
        ? cachedScores : undefined
      return rankAndFormatAsyncRecalledContextDetailed({
        records: outcome.records, preferences, sessionId, visible, coreIds,
        effectiveEbbinghausScore: (record, pinned, ts) =>
          usageTracker.effectiveEbbinghausScore(record, pinned, ts) * (1 + computeFadeMemTieBreakBonus({ ...record, pinned }, ts)),
        utilityMultiplierOf: (id) => {
          const rec = recordById.get(id)
          return rec === undefined ? 1 : usageTracker.beliefMultiplierOf(rec)
        },
        utilityScoreOf: id => usageTracker.utilityScoreOf(id, nowMs),
        relativeNoiseRatio, maxHits, budget, now: nowMs,
        ...(matchedHybridScores !== undefined
          ? { recordScores: matchedHybridScores }
          : {
            rerankCandidates: candidates => rerankCandidatesWithMemrl(
              candidates.map(c => ({
                record: c.record, baseScore: c.score, utilityScore: usageTracker.utilityScoreOf(c.record.id, nowMs),
              })),
              nowMs,
            ).map(item => ({ record: item.record, score: item.finalScore })),
          }),
        ...pickDefined({ excludeTexts, isCodeDrifted, activeSlotProfile, turnCompartment, query: cleaned, queryEntities }),
      })
    } catch (error: unknown) {
      signal?.throwIfAborted()
      if (!isAbortError(error) || timeoutSignal.aborted) params.onFallbackError?.(error)
      return renderLexicalFallback(cleaned, coreIds)
    }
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
  async warmVectorsAsync(params: {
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
        const { byId, isValid } = this.getLiveIndex(memories())
        const targetId = memoryId(id)
        const current = byId.get(targetId)
        return current !== undefined && isValid(targetId) && semanticRevision(current) === revision
          && (resolved.mode === 'local' || resolved.isScopeAuthorized(current.scope))
      },
    })
    return { warmed, skipped: false }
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
    this.stableContextCache.clear()
    this.frozenStableContextCache.clear()
    this.recentHybridScoreCache.clear()
    this.tokenCache.clear()
    this.associativeIndex.clear()
    this.stableReferencedSeqsIndex = undefined
  }
}
