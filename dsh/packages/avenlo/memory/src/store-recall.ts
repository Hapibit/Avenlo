/**
 * BM25 LRU view cache, lexical tokenization and model-index cache, live-validity index,
 * hybrid lexical/vector recall channel fusion, matched-usage selection, vector warming,
 * and stable/recalled context caching extracted from {@link MemoryStore}.
 * Strictly acyclic: never imports `store.ts`.
 */
import { isDeepStrictEqual } from 'node:util'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { createBM25ScoredIndex, prepareBM25Tokens, type WeightedToken } from './bm25.ts'
import type { TurnCompartment } from './confirmation-policy.ts'
import { memoryId, type MemoryDocument, type RecentDocument } from './durable.ts'
import { embedTextsDetailed, type EmbeddingConfig, type ResolvedMemoryEmbedding } from './embedding.ts'
import { recordVisible } from './evolution.ts'
import { isSessionSource } from './store-evolution.ts'
import { extractEntityKeys } from './fsrs.ts'
import { preferenceScore, type MemoryPreferencesDocument } from './preferences.ts'
import { inferRecallQueryDomain } from './retrieval-harness.ts'
import type { MemoryRuntimeDb } from './runtime-db.ts'
import type { SemanticCandidate, SemanticIndex } from './semantic.ts'
import type { ActiveSlotProfile } from './slot-firewall.ts'
import {
  buildActiveCoreCandidates,
  buildCoreSnippets,
  buildStableContextCacheKey,
  computeStableContextParts,
  rankAndFormatAsyncRecalledContextDetailed,
  renderRelevantContextDetailedFromHits,
  renderStableWithFrozenCoreText,
  sanitizeRecallQuery,
  type ActiveCoreCandidate,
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

const EMPTY_SEQ_SET: ReadonlySet<number> = new Set()

const BILINGUAL_RECALL_GLOSSARY: readonly (readonly [RegExp, readonly string[]])[] = [
  [/数据库/u, ['database', 'postgresql', 'sqlite', 'mysql']],
  [/\b(?:database|postgresql|postgres|sqlite|mysql)\b/iu, ['数据库']],
  [/连接池/u, ['connection', 'pool']],
  [/\bconnection\s+pool\b/iu, ['连接池']],
  [/超时/u, ['timeout']],
  [/\btimeout\b/iu, ['超时']],
  [/认证|鉴权|登录/u, ['auth', 'authentication', 'login']],
  [/\b(?:auth|authentication|login)\b/iu, ['认证', '鉴权']],
  [/令牌|凭证/u, ['token', 'jwt']],
  [/\b(?:token|jwt)\b/iu, ['令牌', '轮换']],
  [/轮换|刷新/u, ['rotation', 'refresh']],
  [/\b(?:rotation|refresh)\b/iu, ['轮换']],
  [/分布式锁/u, ['distributed', 'lock', 'redisson']],
  [/\b(?:distributed\s+lock|redisson)\b/iu, ['分布式锁']],
  [/续期/u, ['watchdog', 'renew', 'lease']],
  [/\bwatchdog\b/iu, ['续期']],
  [/内存泄漏|内存泄露/u, ['memory', 'leak', 'heap']],
  [/\bmemory\s+leak\b/iu, ['内存泄漏']],
  [/排查|调试/u, ['debug', 'troubleshoot']],
  [/\b(?:debug|troubleshoot)\b/iu, ['排查']],
  [/网关/u, ['gateway']],
  [/\bgateway\b/iu, ['网关']],
  [/熔断器?|降级/u, ['circuit', 'breaker', 'fallback']],
  [/\b(?:circuit\s+breaker|fallback)\b/iu, ['熔断', '降级']],
  [/限流/u, ['rate', 'limit']],
  [/\brate[- ]limit\b/iu, ['限流']],
  [/重试/u, ['retry', 'backoff']],
  [/\bretry\b/iu, ['重试']],
  [/报错|异常|错误/u, ['error', 'exception']],
  [/\b(?:error|exception)\b/iu, ['报错', '错误']],
  [/构建|打包/u, ['build', 'bundler']],
  [/\b(?:build|bundler)\b/iu, ['构建', '打包']],
  [/迁移/u, ['migration']],
  [/\bmigration\b/iu, ['迁移']],
  [/配置/u, ['config', 'configuration']],
  [/\b(?:config|configuration)\b/iu, ['配置']],
  [/缓存/u, ['cache']],
  [/\bcache\b/iu, ['缓存']],
  [/并发|协程/u, ['concurrency', 'goroutine']],
  [/\b(?:concurrency|goroutine)\b/iu, ['并发', '协程']],
  [/死锁/u, ['deadlock']],
  [/\bdeadlock\b/iu, ['死锁']],
  [/事务/u, ['transaction']],
  [/\btransaction\b/iu, ['事务']],
  [/端口/u, ['port']],
  [/\bport\b/iu, ['端口']],
  [/审计/u, ['audit']],
  [/\baudit\b/iu, ['审计']],
  [/延迟|性能/u, ['latency', 'performance']],
  [/\b(?:latency|performance)\b/iu, ['延迟', '性能']],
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

/**
 * 构建有界的查询侧中英文技术同义扩展（最多追加 8 个未出现过的跨语言检索词）。
 */
function expandBilingualRecallQuery(query: string): string | undefined {
  const norm = (FULLWIDTH_OR_COMPAT_RECALL_RE.test(query) ? query.normalize('NFKC') : query).trim()
  if (norm.length === 0) return undefined
  const hasCjk = HAS_HAN_RECALL_RE.test(norm)
  const hasAscii = HAS_ASCII_RECALL_RE.test(norm)
  if (!hasCjk && !hasAscii) return undefined
  const lower = norm.toLocaleLowerCase()
  const added: string[] = []
  const seen = new Set<string>()
  for (const [idx, [pattern, expansions]] of BILINGUAL_RECALL_GLOSSARY.entries()) {
    const isZhRule = (idx & 1) === 0
    if (isZhRule ? !hasCjk : !hasAscii) continue
    if (!pattern.test(norm)) continue
    for (const token of expansions) {
      const tl = token.toLocaleLowerCase()
      if (seen.has(tl) || lower.includes(tl)) continue
      seen.add(tl)
      added.push(token)
      if (added.length >= 8) break
    }
    if (added.length >= 8) break
  }
  return added.length === 0 ? undefined : `${norm} ${added.join(' ')}`
}

function rerankStage1WithExactAndTopicSignals(
  records: readonly MemoryRecord[],
  query: string,
): MemoryRecord[] {
  if (records.length <= 1) return [...records]
  const normQuery = query.normalize('NFKC')
  const exactIdents = [...new Set((normQuery.match(RECALL_EXACT_IDENT_RE) ?? []).map(s => s.toLowerCase()))]
  const queryTerms = normQuery.toLocaleLowerCase().split(/\s+/u).filter(t => t.length >= 2)
  if (exactIdents.length === 0 && queryTerms.length === 0) return [...records]
  const escapeRe = (raw: string) => raw.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const identRegexes = exactIdents.map(ident => ({
    ident,
    re: /^[a-z0-9_.-]+$/u.test(ident)
      ? new RegExp(`(?<![a-z0-9_-])${escapeRe(ident)}(?![a-z0-9_-])`, 'iu')
      : undefined,
  }))
  const scored = records.map((record, idx) => {
    const textLower = record.text.normalize('NFKC').toLocaleLowerCase()
    const metaLower = [record.topic ?? '', ...(record.tags ?? [])].join(' ').normalize('NFKC').toLocaleLowerCase()
    let boost = 0
    for (const { ident, re } of identRegexes) {
      if (re !== undefined) {
        if (re.test(textLower)) boost += 2.0
        else if (metaLower.length > 0 && re.test(metaLower)) boost += 1.6
      } else {
        if (textLower.includes(ident)) boost += 2.0
        else if (metaLower.length > 0 && metaLower.includes(ident)) boost += 1.6
      }
    }
    if (metaLower.length > 0) {
      for (const term of queryTerms) {
        if (metaLower.includes(term)) boost += 0.25
      }
    }
    const baseScore = 1 / (1 + 0.1 * idx)
    return { record, idx, score: baseScore + boost }
  })
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx)
  return scored.map(row => row.record)
}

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
  const multipliers: number[] = []
  for (const { record } of candidates) {
    if (!isProceduralSkillCandidate(record)) {
      multipliers.push(1)
      continue
    }
    const baseUtility = utilityMultiplierOf(record.id)
    if (baseUtility !== 1) hasNonNeutralProcedural = true
    multipliers.push(computeMemRlProceduralMultiplier(baseUtility))
  }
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

/** BM25 索引相关性比较使用的状态统计。 */
export interface BM25CacheStats {
  readonly entries: number
  readonly hits: number
  readonly builds: number
  readonly invalidations: number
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
      || (prev.tags !== next.tags && !isDeepStrictEqual(prev.tags, next.tags))
      || (prev.anchoredPaths !== next.anchoredPaths && !isDeepStrictEqual(prev.anchoredPaths, next.anchoredPaths))
      || (prev.scope !== next.scope && !isDeepStrictEqual(prev.scope, next.scope))
      || (prev.derivedFrom !== next.derivedFrom && !isDeepStrictEqual(prev.derivedFrom, next.derivedFrom))
      || (prev.historyFrom !== next.historyFrom && !isDeepStrictEqual(prev.historyFrom, next.historyFrom))
      || (prev.proceduralSkill !== next.proceduralSkill && !isDeepStrictEqual(prev.proceduralSkill, next.proceduralSkill))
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
 * @param limits - Caller-configured item/byte caps and optional static embedding configuration.
 * @param recentHardItems - Hard ceiling enforced on `limits.maxRecentItems`.
 * @param recentHardBytes - Hard ceiling enforced on `limits.maxRecentBytes`.
 * @param resolveEmbedding - Optional dynamic embedding resolver injected by host runtime.
 * @returns Normalized limits, optional static embedding config, and runtime resolver callback.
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
 * @param params - Source document, ranked record IDs, active view, limit, and usage tracker options.
 * @returns Filtered memory records in `selectedIds` order with usage overlay or in-place updates.
 */
export function selectRecallRecordsFromDocument(params: {
  readonly document: MemoryDocument
  readonly selectedIds: readonly MemoryId[]
  readonly currentView: MemoryView
  readonly category?: MemoryCategory
  readonly limit: number
  readonly updateUsageInPlace: boolean
  readonly usageTracker: MemoryUsageTracker
  readonly byId?: ReadonlyMap<MemoryId, MemoryRecord>
}): MemoryRecord[] {
  const { document, selectedIds, currentView, category, limit, updateUsageInPlace, usageTracker } = params
  const byId = params.byId ?? new Map(document.records.map(candidate => [candidate.id, candidate]))
  const active = memoryValidity(document)
  const now = updateUsageInPlace ? new Date(Date.now()).toISOString() : undefined
  const records: MemoryRecord[] = []
  for (const id of selectedIds) {
    const row = byId.get(id)
    if (row === undefined || !active(row.id) || !recordVisible(row, currentView)) continue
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
 * @param params - Source document, matched record IDs, view scope, timestamp, and usage tracker.
 * @returns Deduplicated matching active records in scope.
 */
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
  const active = memoryValidity(document)
  const matched: MemoryRecord[] = []
  const seen = new Set<MemoryId>()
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
  private bm25QueryReuseHits = 0
  private bm25QueryRawExecutions = 0
  private readonly stableContextCache = new Map<
    string,
    {
      readonly stableContextGeneration: number
      readonly prefsGeneration: number
      readonly recentRef: RecentDocument
      readonly minExpiresAt: number
      readonly text: string
      readonly recentText: string
      readonly coreText: string
      readonly coreIds: ReadonlySet<MemoryId>
      coreSnippets?: ReadonlyMap<MemoryId, string>
      candidates?: readonly ActiveCoreCandidate[]
    }
  >()
  private readonly frozenStableContextCache = new Map<
    string,
    {
      readonly stableContextGeneration: number
      readonly prefsGeneration: number
      readonly recentRef: RecentDocument
      readonly frozenCoreText: string
      readonly minExpiresAt: number
      readonly text: string
    }
  >()
  private readonly effectiveViewCache = new Map<
    string,
    {
      readonly docRef: MemoryDocument
      readonly minExpiresAt: number
      readonly records: MemoryRecord[]
      readonly hasTemporalBounds: boolean
      readonly byId: ReadonlyMap<MemoryId, MemoryRecord>
      readonly visibleIdSet: ReadonlySet<string>
    }
  >()
  private readonly diverseTokenCache = new WeakMap<
    MemoryRecord,
    { readonly text: string; readonly tokens: ReadonlySet<string> }
  >()
  private cachedLiveIndex?: {
    readonly docRef: MemoryDocument
    readonly minExpiresAt: number
    readonly byId: ReadonlyMap<MemoryId, MemoryRecord>
    readonly isValid: (id: MemoryId) => boolean
  }
  private cachedPrefsDoc: MemoryPreferencesDocument | undefined = undefined
  private cachedPrefsGen: number | undefined = undefined
  private cachedPrefsMap: ReadonlyMap<string, MemoryPreference> | undefined = undefined
  private stableReferencedSeqsIndex: {
    readonly memoriesRef: MemoryDocument
    readonly stableContextGeneration: number
    readonly recentRef: RecentDocument
    readonly bySession: Map<string, Set<number>>
  } | undefined = undefined

  private getReferencedSeqsForSession(
    memories: MemoryDocument,
    recent: RecentDocument,
    stableContextGeneration: number,
    sessionId: SessionId,
  ): ReadonlySet<number> {
    let idx = this.stableReferencedSeqsIndex
    if (
      idx === undefined
      || idx.memoriesRef !== memories
      || idx.stableContextGeneration !== stableContextGeneration
      || idx.recentRef !== recent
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
      for (const note of recent.notes) {
        addSeqs(note.source.sessionId, note.source.seqs)
      }
      for (const record of memories.records) {
        if (isSessionSource(record.source)) {
          addSeqs(record.source.sessionId, record.source.seqs)
        }
      }
      idx = { memoriesRef: memories, stableContextGeneration, recentRef: recent, bySession }
      this.stableReferencedSeqsIndex = idx
    }
    return idx.bySession.get(sessionId) ?? EMPTY_SEQ_SET
  }

  private getPreferencesMap(
    preferencesDoc: MemoryPreferencesDocument,
    prefsGeneration: number,
  ): ReadonlyMap<string, MemoryPreference> {
    if (
      this.cachedPrefsMap !== undefined
      && this.cachedPrefsDoc === preferencesDoc
      && this.cachedPrefsGen === prefsGeneration
    ) {
      return this.cachedPrefsMap
    }
    const map = new Map<string, MemoryPreference>()
    for (const item of preferencesDoc.items) {
      map.set(item.factId, item)
    }
    this.cachedPrefsDoc = preferencesDoc
    this.cachedPrefsGen = prefsGeneration
    this.cachedPrefsMap = map
    return map
  }

  /**
   * Hydrate cached model-index aliases/tags from SQLite on store open.
   * @param runtimeDb - SQLite runtime sidecar database for the memory store.
   */
  hydrateModelIndex(runtimeDb: MemoryRuntimeDb): void {
    const hydratedModelIndex = runtimeDb.loadModelIndexMap()
    for (const [cardId, entry] of hydratedModelIndex.entries()) {
      this.modelIndexCache.set(cardId, entry)
    }
  }

  /**
   * Reload cached model-index entries from SQLite during cross-process disk sync.
   * @param runtimeDb - SQLite runtime sidecar database to reload from.
   * @param allowCreate - Whether missing sidecar database tables may be initialized on read.
   * @returns `true` when model-index entries were reloaded successfully; otherwise `false`.
   */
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

  /**
   * Clear BM25 view cache and prune stale token entries after a committed store change.
   * @param memories - Latest committed memory document snapshot.
   */
  onContentChanged(memories: MemoryDocument): void {
    this.bm25Cache.clear()
    this.effectiveViewCache.clear()
    this.bm25CacheInvalidations += 1
    const activeTexts = new Map<MemoryId, string>()
    for (const row of memories.records) {
      if (row.status === 'active') activeTexts.set(row.id, this.composedTextFor(row))
    }
    for (const [id, entry] of this.tokenCache) {
      if (activeTexts.get(id) !== entry.text) this.tokenCache.delete(id)
    }
  }

  /**
   * Return current BM25 cache keys in LRU order for read-only diagnostics and tests.
   * @returns Ordered list of active BM25 cache keys from oldest to most recently used.
   */
  bm25CacheKeys(): readonly string[] {
    return [...this.bm25Cache.keys()]
  }

  /**
   * Return read-only BM25 cache hit/build/invalidation counters for diagnostics and tests.
   * @returns Snapshot of BM25 cache entry count, hits, builds, and invalidations.
   */
  getBM25CacheStats(): BM25CacheStats {
    return {
      entries: this.bm25Cache.size,
      hits: this.bm25CacheHits,
      builds: this.bm25CacheBuilds,
      invalidations: this.bm25CacheInvalidations,
    }
  }

  /**
   * Return read-only per-query BM25 scored-hit reuse vs raw scoring execution counts for diagnostics and tests.
   * @returns Counts of cached query reuses and raw scoring evaluations.
   */
  getBM25QueryReuseStats(): { readonly hits: number; readonly rawExecutions: number } {
    return {
      hits: this.bm25QueryReuseHits,
      rawExecutions: this.bm25QueryRawExecutions,
    }
  }

  /**
   * Build or reuse a validity index for `memories` valid until its next record expiry.
   * @param memories - Memory document snapshot to index.
   * @param now - Reference epoch milliseconds for expiry bounds checking.
   * @returns Cached or newly built live validity and record lookup index.
   */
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

  /**
   * Build or reuse filtered active records, ID map, and PPR visibility set for `resolvedView`.
   * @param memories - Memory document snapshot.
   * @param resolvedView - Effective session/workspace view and visibility lens.
   * @param now - Reference epoch milliseconds for expiry filtering.
   * @returns Visible active records, temporal flag, ID map, and visible ID set.
   */
  getEffectiveViewSnapshot(
    memories: MemoryDocument,
    resolvedView: MemoryView,
    now = Date.now(),
  ): {
    readonly records: MemoryRecord[]
    readonly hasTemporalBounds: boolean
    readonly byId: ReadonlyMap<MemoryId, MemoryRecord>
    readonly visibleIdSet: ReadonlySet<string>
  } {
    const policyKey = `${resolvedView.lens !== undefined && resolvedView.lens !== 'full' ? `|lens:${resolvedView.lens}` : ''}${resolvedView.mutedIds !== undefined && resolvedView.mutedIds.size > 0 ? `|muted:${[...resolvedView.mutedIds].sort().join(',')}` : ''}`
    const viewKey = `${resolvedView.sessionId}|${resolvedView.workspaceId ?? ''}${policyKey}`
    const cached = this.effectiveViewCache.get(viewKey)
    if (cached !== undefined && cached.docRef === memories && now < cached.minExpiresAt) {
      this.effectiveViewCache.delete(viewKey)
      this.effectiveViewCache.set(viewKey, cached)
      return cached
    }
    const { isValid } = this.getLiveIndex(memories, now)
    const records: MemoryRecord[] = []
    const byId = new Map<MemoryId, MemoryRecord>()
    const visibleIdSet = new Set<string>()
    let hasTemporalBounds = false
    for (const record of memories.records) {
      if (!isValid(record.id) || !recordVisible(record, resolvedView)) continue
      if (record.validFrom !== undefined || record.validTo !== undefined) {
        hasTemporalBounds = true
      }
      records.push(record)
      byId.set(record.id, record)
      visibleIdSet.add(record.id)
    }
    while (this.effectiveViewCache.size >= 16) {
      const oldest = this.effectiveViewCache.keys().next().value
      if (oldest === undefined) break
      this.effectiveViewCache.delete(oldest)
    }
    const built = {
      docRef: memories,
      minExpiresAt: computeMinExpiresAt(memories, now),
      records,
      hasTemporalBounds,
      byId,
      visibleIdSet,
    }
    this.effectiveViewCache.set(viewKey, built)
    return built
  }

  private diverseTokenSetFor(record: MemoryRecord): ReadonlySet<string> {
    const cached = this.diverseTokenCache.get(record)
    if (cached !== undefined && cached.text === record.text) return cached.tokens
    const tokens = new Set(prepareBM25Tokens(record.text).map(tok => tok.term))
    this.diverseTokenCache.set(record, { text: record.text, tokens })
    return tokens
  }

  /**
   * Tokenize one record's text, topic, tags, and model-index aliases with content-keyed caching.
   * @param item - Memory record to tokenize.
   * @returns Weighted lexical tokens derived from record fields and model aliases.
   */
  tokensFor(item: MemoryRecord): readonly WeightedToken[] {
    const composed = this.composedTextFor(item)
    const cached = this.tokenCache.get(item.id)
    if (cached !== undefined && cached.text === composed) return cached.tokens
    const tokens = prepareBM25Tokens(composed)
    this.tokenCache.set(item.id, { text: composed, tokens })
    return tokens
  }

  /**
   * Build or hit the bounded LRU view-level BM25 search entry.
   * @param params - Document snapshot, effective records, preferences, generations, and view filter.
   * @returns Cached binary and scored BM25 search functions for the active view.
   */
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
    readonly nowMs?: number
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
    const now = params.nowMs ?? Date.now()
    const sameLiveStore = document === liveMemories && preferencesDoc === livePreferences
    const canUseViewCache = resolvedView !== undefined && sameLiveStore
    const policyKey = resolvedView === undefined
      ? ''
      : `${resolvedView.lens !== undefined && resolvedView.lens !== 'full' ? `|lens:${resolvedView.lens}` : ''}${resolvedView.mutedIds !== undefined && resolvedView.mutedIds.size > 0 ? `|muted:${[...resolvedView.mutedIds].sort().join(',')}` : ''}`
    const cacheKey = resolvedView === undefined
      ? undefined
      : `${resolvedView.sessionId}|${resolvedView.workspaceId ?? ''}|${category ?? '*'}${policyKey}`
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
    const queryHitsMemo = new Map<string, { readonly id: MemoryId; readonly score: number; readonly lexicalScore: number }[]>()
    const scoredSearchFn = (q: string) => {
      const cachedHits = queryHitsMemo.get(q)
      if (cachedHits !== undefined) {
        this.bm25QueryReuseHits += 1
        queryHitsMemo.delete(q)
        queryHitsMemo.set(q, cachedHits)
        return cachedHits
      }
      this.bm25QueryRawExecutions += 1
      const computed = rawScored(q).map(row => ({ id: row.document.id, score: row.score, lexicalScore: row.lexicalScore }))
      if (queryHitsMemo.size >= 128) {
        const oldestQuery = queryHitsMemo.keys().next().value
        if (oldestQuery !== undefined) queryHitsMemo.delete(oldestQuery)
      }
      queryHitsMemo.set(q, computed)
      return computed
    }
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

  /**
   * Execute lexical + 2-hop bipartite PPR search over active records in `document`.
   * @param params - Document snapshot, search query, limits, view filter, and runtime collaborators.
   * @returns Top-ranked active memory records in scope up to the requested limit.
   */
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
    readonly runtimeDb: MemoryRuntimeDb
    readonly effective?: readonly MemoryRecord[]
    readonly nowMs?: number
  }): MemoryRecord[] {
    const {
      document,
      query,
      category,
      limit,
      poolLimit,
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
    if (poolLimit !== undefined && (!Number.isInteger(poolLimit) || poolLimit < 1 || poolLimit > 200)) {
      throw new Error('memory: search poolLimit must be 1–200')
    }
    const returnLimit = poolLimit ?? limit
    const nowMs = params.nowMs ?? Date.now()
    const effective = params.effective ?? (() => {
      const { isValid } = this.getLiveIndex(document, nowMs)
      return document.records.filter(
        item => isValid(item.id)
          && isRecordValidAtTime(item, nowMs)
          && recordVisible(item, resolvedView)
          && (category === undefined || item.category === category),
      )
    })()
    const effectiveById = new Map<string, MemoryRecord>()
    for (const item of effective) effectiveById.set(item.id, item)
    const preferences = this.getPreferencesMap(preferencesDoc, prefsGeneration)
    const stage1PoolLimit = Math.min(200, Math.max(returnLimit * 2, 40))
    const expandedQuery = expandBilingualRecallQuery(query)
    const stage1Raw = rankLexicalAndPprSearch({
      effective,
      preferences,
      query,
      limit,
      poolLimit: stage1PoolLimit,
      ...(expandedQuery === undefined ? {} : { expandedQuery }),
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
        nowMs,
      }).searchFn,
      getScoredSearch: () => this.getBM25Entry({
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
        nowMs,
      }).scoredSearchFn,
      expandWithPpr: (seedWeights, visibleSet) => runtimeDb.expandWithBipartitePPR(
        seedWeights,
        visibleSet,
        (cardId) => {
          const rec = effectiveById.get(cardId)
          return rec !== undefined && isRecordValidAtTime(rec, nowMs)
        },
      ),
    })
    const stage1 = rerankStage1WithExactAndTopicSignals(stage1Raw, query)
    return rerankProceduralCandidatesWithQValue(
      stage1.map(record => ({ record })),
      id => usageTracker.utilityMultiplierOf(id),
    ).slice(0, returnLimit)
  }

  /**
   * Perform lock-free lexical + local/cloud SemanticIndex candidate recall and channel fusion
   * for `MemoryStore.recallDetailed`.
   * @param params - Snapshot getters, query, view, embedding resolver, semantic index, and runtime DB.
   * @returns Fused candidate IDs, execution flags, and diagnostics for downstream scoring.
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
    const { isValid: activeAtRead } = this.getLiveIndex(snapshotDoc, nowMs)
    const visibleCandidates = snapshotDoc.records.filter(
      item => activeAtRead(item.id)
        && isRecordValidAtTime(item, nowMs)
        && recordVisible(item, resolvedView)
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

    const lexicalPoolLimit = Math.min(200, Math.max(40, limit * 4))
    const lexicalHits = this.findRecords({
      document: snapshotDoc,
      query,
      category,
      limit,
      poolLimit: lexicalPoolLimit,
      resolvedView,
      preferencesDoc: snapshotPrefs,
      liveMemories: liveMemories(),
      livePreferences: livePreferences(),
      contentGeneration: contentGeneration(),
      prefsGeneration: prefsGeneration(),
      usageTracker,
      runtimeDb,
      effective: visibleCandidates,
      nowMs,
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
            && recordVisible(current, resolvedView)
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

  /**
   * Render low-latency local BM25 + PPR `<recalled_memory>` context and included IDs for one user turn.
   * @param params - Recall documents, view, query, budget, liveness/firewall/compartment filters, and runtime trackers.
   * @returns Formatted `<recalled_memory>` block and included record IDs.
   */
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
    readonly isCodeDrifted?: ((record: MemoryRecord) => boolean) | undefined
    readonly activeSlotProfile?: ActiveSlotProfile | undefined
    readonly turnCompartment?: TurnCompartment | undefined
    readonly effective?: readonly MemoryRecord[] | undefined
    readonly effectiveById?: ReadonlyMap<MemoryId, MemoryRecord> | undefined
    readonly visibleIdSet?: ReadonlySet<string> | undefined
    readonly nowMs?: number | undefined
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
      isCodeDrifted,
      activeSlotProfile,
      turnCompartment,
    } = params
    const empty: RecalledContextResult = { text: '', ids: [] }
    const cleaned = sanitizeRecallQuery(query)
    if (cleaned.length < 2 || !Number.isInteger(limit) || limit <= 0) return empty

    const defaultBudget = Math.min(maxBytesCap, 2048)
    const budget = maxBytes === undefined ? defaultBudget : Math.min(maxBytes, defaultBudget)
    if (budget <= 0) return empty

    const nowMs = params.nowMs ?? Date.now()
    let effective = params.effective
    let effectiveById = params.effectiveById
    let visibleIdSet = params.visibleIdSet
    if (effective === undefined) {
      const snapshot = this.getEffectiveViewSnapshot(memories, resolvedView, nowMs)
      if (!snapshot.hasTemporalBounds) {
        effective = snapshot.records
        effectiveById ??= snapshot.byId
        visibleIdSet ??= snapshot.visibleIdSet
      } else {
        effective = snapshot.records.filter(item => isRecordValidAtTime(item, nowMs))
      }
    }
    if (effective.length === 0) return empty
    if (effectiveById === undefined) {
      const builtById = new Map<MemoryId, MemoryRecord>()
      for (const item of effective) builtById.set(item.id, item)
      effectiveById = builtById
    }

    const preferences = this.getPreferencesMap(preferencesDoc, prefsGeneration)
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
      nowMs,
    })
    const primaryHits = scoredSearchFn(cleaned)
    const expandedQuery = expandBilingualRecallQuery(cleaned)
    let combinedScoredHits = primaryHits
    if (expandedQuery !== undefined) {
      const seenHitIds = new Set(primaryHits.map(h => h.id))
      const extraHits = scoredSearchFn(expandedQuery)
        .filter(h => !seenHitIds.has(h.id))
        .map(h => ({ id: h.id, score: h.score * 0.75, lexicalScore: h.lexicalScore * 0.75 }))
      if (extraHits.length > 0) {
        combinedScoredHits = [...primaryHits, ...extraHits]
      }
    }
    const queryDomain = inferRecallQueryDomain(cleaned)
    const { lexicalNoiseRatio, pprMinScore } = usageTracker.getHarnessKnobs(queryDomain)
    const queryEntities = turnCompartment !== undefined ? new Set(extractEntityKeys({ text: cleaned })) : undefined
    return renderRelevantContextDetailedFromHits({
      sessionId,
      visible,
      effective,
      preferences,
      scoredHits: combinedScoredHits,
      expandWithPpr: (seedWeights, visibleSet) => runtimeDb.expandWithBipartitePPR(
        seedWeights,
        visibleSet,
        (cardId) => {
          const rec = effectiveById.get(memoryId(cardId))
          return rec !== undefined && isRecordValidAtTime(rec, nowMs)
        },
      ),
      effectiveEbbinghausScore: (record, pinned, nowMsArg) => usageTracker.effectiveEbbinghausScore(record, pinned, nowMsArg),
      utilityMultiplierOf: (id) => {
        const base = usageTracker.utilityMultiplierOf(id)
        const rec = effectiveById.get(id)
        const stage = rec !== undefined && isProceduralSkillCandidate(rec)
          ? computeMemRlProceduralMultiplier(base)
          : base
        return rec === undefined ? stage : stage * usageTracker.beliefMultiplierOf(rec)
      },
      utilityScoreOf: id => usageTracker.utilityScoreOf(id),
      lexicalNoiseRatio,
      pprMinScore,
      excludeIds,
      ...(excludeTexts === undefined ? {} : { excludeTexts }),
      budget,
      limit,
      now: nowMs,
      ...(isCodeDrifted === undefined ? {} : { isCodeDrifted }),
      ...(activeSlotProfile === undefined ? {} : { activeSlotProfile }),
      ...(turnCompartment === undefined ? {} : { turnCompartment, query: cleaned, queryEntities }),
      effectiveById,
      ...(visibleIdSet === undefined ? {} : { visibleIdSet }),
      tokenSetOf: record => this.diverseTokenSetFor(record),
    })
  }

  /**
   * Render low-latency local BM25 + PPR `<recalled_memory>` context for one user turn.
   * @param params - Same recall parameters accepted by {@link MemoryRecallEngine.renderRelevantContextDetailed}.
   * @returns Formatted `<recalled_memory>` block or `''`.
   */
  renderRelevantContext(params: Parameters<MemoryRecallEngine['renderRelevantContextDetailed']>[0]): string {
    return this.renderRelevantContextDetailed(params).text
  }

  private getOrComputeStableContextEntry(params: {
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
  }): {
    readonly stableContextGeneration: number
    readonly prefsGeneration: number
    readonly recentRef: RecentDocument
    readonly minExpiresAt: number
    readonly text: string
    readonly recentText: string
    readonly coreText: string
    readonly coreIds: ReadonlySet<MemoryId>
    coreSnippets?: ReadonlyMap<MemoryId, string>
    candidates?: readonly ActiveCoreCandidate[]
  } {
    const {
      memories,
      recent,
      stableContextGeneration,
      prefsGeneration,
      sessionId,
      visible,
      resolvedView,
      maxBytes,
      slotProfileKey,
      codeDriftKey,
      renderCore,
      renderRecent,
    } = params
    const referencedSeqs = this.getReferencedSeqsForSession(memories, recent, stableContextGeneration, sessionId)
    const cacheKey = buildStableContextCacheKey({
      notes: recent.notes,
      records: memories.records,
      sessionId,
      resolvedView,
      visible,
      maxBytes,
      slotProfileKey,
      codeDriftKey,
      referencedSeqs,
    })
    const now = Date.now()
    const cached = this.stableContextCache.get(cacheKey)
    if (
      cached !== undefined
      && cached.stableContextGeneration === stableContextGeneration
      && cached.prefsGeneration === prefsGeneration
      && cached.recentRef === recent
      && now < cached.minExpiresAt
    ) {
      this.stableContextCache.delete(cacheKey)
      this.stableContextCache.set(cacheKey, cached)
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
    const parts = computeStableContextParts({ maxBytes, renderCore: memoizedRenderCore, renderRecent })
    while (this.stableContextCache.size >= 16) {
      const oldest = this.stableContextCache.keys().next().value
      if (oldest === undefined) break
      this.stableContextCache.delete(oldest)
    }
    const entry = {
      stableContextGeneration,
      prefsGeneration,
      recentRef: recent,
      minExpiresAt: computeMinExpiresAt(memories, now),
      text: parts.text,
      recentText: parts.recentText,
      coreText: parts.coreText,
      coreIds: parts.coreIds,
    }
    this.stableContextCache.set(cacheKey, entry)
    return entry
  }

  /**
   * Compute or serve cached stable `<recent_memory>` + `<core_memory>` context parts.
   * @param params - Stable context generation keys, view, budget, slot/drift cache keys, and core/recent renderers.
   * @returns Cached or computed stable text and injected core IDs.
   */
  renderStableContextCached(params: {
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
  }): { readonly text: string; readonly coreIds: ReadonlySet<MemoryId> } {
    if (params.maxBytes <= 0) return { text: '', coreIds: new Set() }
    const entry = this.getOrComputeStableContextEntry(params)
    return { text: entry.text, coreIds: entry.coreIds }
  }

  /**
   * Compute or serve cached stable context snapshot including core text and snippets for root KV-cache freeze.
   * @param params - Stable context generation keys, view, budget, slot/drift cache keys, and core/recent renderers.
   * @returns Structured snapshot containing recent/core text, core IDs, and snippets.
   */
  renderStableContextSnapshotCached(params: {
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
  }): {
    readonly text: string
    readonly recentText: string
    readonly coreText: string
    readonly coreIds: ReadonlySet<MemoryId>
    readonly coreSnippets: ReadonlyMap<MemoryId, string>
  } {
    if (params.maxBytes <= 0) {
      return { text: '', recentText: '', coreText: '', coreIds: new Set(), coreSnippets: new Map() }
    }
    const entry = this.getOrComputeStableContextEntry(params)
    entry.coreSnippets ??= buildCoreSnippets(params.memories.records, entry.coreIds)
    return {
      text: entry.text,
      recentText: entry.recentText,
      coreText: entry.coreText,
      coreIds: entry.coreIds,
      coreSnippets: entry.coreSnippets,
    }
  }

  /**
   * Compute or serve cached active core candidates for frozen-prefix `<memory_update>` deltas.
   * @param params - Stable context generation keys, view, budget, slot/drift cache keys, and core/recent renderers.
   * @returns Ordered list of active core candidate summaries.
   */
  listActiveCoreCandidatesCached(params: {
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
  }): readonly ActiveCoreCandidate[] {
    if (params.maxBytes <= 0) return []
    const entry = this.getOrComputeStableContextEntry(params)
    entry.candidates ??= buildActiveCoreCandidates(params.memories.records, entry.coreIds)
    return entry.candidates
  }

  /**
   * Compute or serve cached frozen-core stable context (`<recent_memory>` + frozen `<core_memory>`).
   * @param params - Memory/recent snapshots, generations, view, frozen core block, and byte budget.
   * @returns Rendered stable context text bounded by `maxBytes`.
   */
  renderStableWithFrozenCoreCached(params: {
    readonly memories: MemoryDocument
    readonly recent: RecentDocument
    readonly stableContextGeneration: number
    readonly prefsGeneration: number
    readonly sessionId: SessionId
    readonly visible: ReadonlySet<number>
    readonly resolvedView: MemoryView
    readonly frozenCoreText: string
    readonly maxBytes: number
    readonly renderRecent: (budget: number) => string
    readonly renderFallbackStable: (budget: number) => string
  }): string {
    const {
      memories,
      recent,
      stableContextGeneration,
      prefsGeneration,
      sessionId,
      visible,
      resolvedView,
      frozenCoreText,
      maxBytes,
      renderRecent,
      renderFallbackStable,
    } = params
    if (maxBytes <= 0) return ''
    const referencedSeqs = this.getReferencedSeqsForSession(memories, recent, stableContextGeneration, sessionId)
    const cacheKey = buildStableContextCacheKey({
      notes: recent.notes,
      records: memories.records,
      sessionId,
      resolvedView,
      visible,
      maxBytes,
      referencedSeqs,
    })
    const now = Date.now()
    const cached = this.frozenStableContextCache.get(cacheKey)
    if (
      cached !== undefined
      && cached.stableContextGeneration === stableContextGeneration
      && cached.prefsGeneration === prefsGeneration
      && cached.recentRef === recent
      && cached.frozenCoreText === frozenCoreText
      && now < cached.minExpiresAt
    ) {
      this.frozenStableContextCache.delete(cacheKey)
      this.frozenStableContextCache.set(cacheKey, cached)
      return cached.text
    }
    const text = renderStableWithFrozenCoreText({
      frozenCoreText,
      maxBytes,
      renderRecent,
      renderFallbackStable,
    })
    while (this.frozenStableContextCache.size >= 16) {
      const oldest = this.frozenStableContextCache.keys().next().value
      if (oldest === undefined) break
      this.frozenStableContextCache.delete(oldest)
    }
    this.frozenStableContextCache.set(cacheKey, {
      stableContextGeneration,
      prefsGeneration,
      recentRef: recent,
      frozenCoreText,
      minExpiresAt: computeMinExpiresAt(memories, now),
      text,
    })
    return text
  }

  /**
   * Asynchronously render per-turn `<recalled_memory>` and included record IDs using read-only
   * hybrid semantic recall under a 1.5s timeout budget, falling back cleanly to local BM25.
   * @param params - Session view, query, budget, liveness/firewall/compartment filters, and recall callbacks.
   * @returns Formatted `<recalled_memory>` block and included record IDs.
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
    readonly isCodeDrifted?: ((record: MemoryRecord) => boolean) | undefined
    readonly activeSlotProfile?: ActiveSlotProfile | undefined
    readonly turnCompartment?: TurnCompartment | undefined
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
      isCodeDrifted,
      activeSlotProfile,
      turnCompartment,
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
      const queryEntities = turnCompartment !== undefined ? new Set(extractEntityKeys({ text: cleaned })) : undefined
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
          const stage = rec !== undefined && isProceduralSkillCandidate(rec)
            ? computeMemRlProceduralMultiplier(base)
            : base
          return rec === undefined ? stage : stage * usageTracker.beliefMultiplierOf(rec)
        },
        utilityScoreOf: id => usageTracker.utilityScoreOf(id),
        relativeNoiseRatio,
        maxHits,
        budget,
        ...(isCodeDrifted === undefined ? {} : { isCodeDrifted }),
        ...(activeSlotProfile === undefined ? {} : { activeSlotProfile }),
        ...(turnCompartment === undefined ? {} : { turnCompartment, query: cleaned, queryEntities }),
      })
    } catch {
      signal?.throwIfAborted()
      return renderLexicalFallback(cleaned, coreIds)
    }
  }

  /**
   * Asynchronously render per-turn `<recalled_memory>` using read-only hybrid semantic recall
   * under a 1.5s timeout budget, falling back cleanly to local BM25.
   * @param params - Session metadata, query, view, byte cap, exclusion set, and recall callbacks.
   * @returns Rendered `<recalled_memory>` text block, or empty string when nothing qualifies.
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

  /**
   * Incrementally warm vector embeddings for active, authorized, unmastered records.
   * @param params - Embedding config, memory getter, semantic index, usage tracker, signal, and cap.
   * @returns Count of newly warmed vectors and whether warming was skipped.
   */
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

  /**
   * Save model-enriched bilingual aliases/tags, sync PPR entity edges, and clear BM25 cache.
   * @param runtimeDb - SQLite runtime sidecar database to update.
   * @param memories - Current memory document snapshot for finding active enriched cards.
   * @param commitSeq - Current store commit sequence recorded alongside synced records.
   * @param entries - Enriched model-index entries generated for active cards.
   * @returns Next model-index revision string after persistence, or `undefined` when `entries` is empty.
   */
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
    this.bm25Cache.clear()
    this.bm25CacheInvalidations += 1
    return nextRevision
  }

  /**
   * Remove purged card IDs from model-index and lexical token caches.
   * @param ids - Deleted or purged memory record IDs to evict from caches.
   */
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
    this.frozenStableContextCache.clear()
    this.tokenCache.clear()
    this.stableReferencedSeqsIndex = undefined
  }
}
