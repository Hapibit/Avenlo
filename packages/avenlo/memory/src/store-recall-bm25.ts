/**
 * BM25 词法扩展、精确标识符与 MemRL 单阶段重排、缓存失效判定及文档记录筛选辅助。
 * Strictly acyclic: never imports `store.ts` or `store-recall.ts`.
 */
import { isDeepStrictEqual } from 'node:util'
import { STOP_EN_WORDS, STOP_HAN_CHARS } from './bm25.ts'
import { memoryId, type MemoryDocument } from './durable.ts'
import { embedTextsDetailed, type EmbeddingConfig, type ResolvedMemoryEmbedding } from './embedding.ts'
import { recordVisible } from './evolution.ts'
import { matchesDomainAndTopic, normalizeTopicFilter, pickDefined } from './internal-helpers.ts'
import { MEMRL_MAX_MULTIPLIER, MEMRL_MIN_MULTIPLIER, rerankCandidatesWithMemrl } from './memrl-rerank.ts'
import { personalFactRecallKeywords } from './personal-fact-query.ts'
import type { MemoryPreferencesDocument } from './preferences.ts'
import type { SemanticCandidate } from './semantic.ts'
import { newerIsoTimestamp, semanticRevision } from './store-lifecycle.ts'
import { computeMinExpiresAt } from './store-overview.ts'
import type { MemoryUsageTracker } from './store-usage.ts'
import type {
  MemoryCategory, MemoryDomain, MemoryId, MemoryLimits, MemoryRecallOutcome, MemoryRecord, MemoryScope, MemoryView,
} from './types.ts'
import { memoryValidity } from './validity.ts'

/** 双语同义查询扩展合并时的单侧最大截断条数。 */
export const MAX_BILINGUAL_MERGE_HITS = 64

const liveValidityCache = new WeakMap<
  MemoryDocument,
  { readonly recordCount: number; readonly minExpiresAt: number; readonly isValid: (id: MemoryId) => boolean }
>()

/**
 * 写入指定记忆文档的弱引用有效性缓存项。
 * @param document - 目标记忆文档快照。
 * @param minExpiresAt - 下一次记录到期时间（Unix 毫秒）。
 * @param isValid - 活跃状态判定函数。
 */
export function cacheDocumentValidity(
  document: MemoryDocument,
  minExpiresAt: number,
  isValid: (id: MemoryId) => boolean,
): void {
  liveValidityCache.set(document, { recordCount: document.records.length, minExpiresAt, isValid })
}

/**
 * 解析并按需缓存记忆文档的有效性判定闭包。
 * @param document - 目标记忆文档快照。
 * @param allowCache - 是否允许命中并回填弱引用缓存。
 * @returns 活跃状态判定函数。
 */
export function resolveCachedDocumentValidity(document: MemoryDocument, allowCache: boolean): (id: MemoryId) => boolean {
  if (!allowCache) return memoryValidity(document)
  const now = Date.now()
  const cached = liveValidityCache.get(document)
  if (cached !== undefined && cached.recordCount === document.records.length && now < cached.minExpiresAt) return cached.isValid
  const isValid = memoryValidity(document)
  liveValidityCache.set(document, { recordCount: document.records.length, minExpiresAt: computeMinExpiresAt(document, now), isValid })
  return isValid
}

/**
 * 计算视图缓存的下一次时间边界失效时刻（综合 `expiresAt` 与双时态 `occurredFrom`/`occurredTo`）。
 * @param document - 记忆文档快照。
 * @param now - 当前判定时间戳（Unix 毫秒）。
 * @returns 下一次最小时间边界时间戳（Unix 毫秒）。
 */
export function computeMinViewExpiry(document: MemoryDocument, now: number): number {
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

/**
 * 按断言过滤记忆记录并同时构建按 ID 查找映射与可见 ID 集合。
 * @param source - 待筛选的记忆记录序列。
 * @param keep - 保留判定谓词。
 * @returns 过滤后的记录数组、ID 索引、可见 ID 集合及是否发生剔除标记。
 */
export function indexRecords(source: readonly MemoryRecord[], keep: (item: MemoryRecord) => boolean): {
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

interface BilingualGlossaryEntry {
  readonly lang: 'zh' | 'en'
  readonly triggers: readonly string[]
  readonly expansions: readonly string[]
}

const BILINGUAL_RECALL_GLOSSARY: readonly BilingualGlossaryEntry[] = [
  { lang: 'zh', triggers: ['数据库'], expansions: ['database', 'postgresql', 'sqlite', 'mysql'] },
  { lang: 'en', triggers: ['database', 'postgresql', 'postgres', 'sqlite', 'mysql'], expansions: ['数据库'] },
  { lang: 'zh', triggers: ['连接池'], expansions: ['connection', 'pool'] },
  { lang: 'en', triggers: ['connection pool'], expansions: ['连接池'] },
  { lang: 'zh', triggers: ['超时'], expansions: ['timeout'] },
  { lang: 'en', triggers: ['timeout'], expansions: ['超时'] },
  { lang: 'zh', triggers: ['认证', '鉴权', '登录'], expansions: ['auth', 'authentication', 'login'] },
  { lang: 'en', triggers: ['auth', 'authentication', 'login'], expansions: ['认证', '鉴权'] },
  { lang: 'zh', triggers: ['令牌', '凭证'], expansions: ['token', 'jwt'] },
  { lang: 'en', triggers: ['token', 'jwt'], expansions: ['令牌', '轮换'] },
  { lang: 'zh', triggers: ['轮换', '刷新'], expansions: ['rotation', 'refresh'] },
  { lang: 'en', triggers: ['rotation', 'refresh'], expansions: ['轮换'] },
  { lang: 'zh', triggers: ['分布式锁'], expansions: ['distributed', 'lock', 'redisson'] },
  { lang: 'en', triggers: ['distributed lock', 'redisson'], expansions: ['分布式锁'] },
  { lang: 'zh', triggers: ['续期'], expansions: ['watchdog', 'renew', 'lease'] },
  { lang: 'en', triggers: ['watchdog'], expansions: ['续期'] },
  { lang: 'zh', triggers: ['内存泄漏', '内存泄露'], expansions: ['memory', 'leak', 'heap'] },
  { lang: 'en', triggers: ['memory leak'], expansions: ['内存泄漏'] },
  { lang: 'zh', triggers: ['排查', '调试'], expansions: ['debug', 'troubleshoot'] },
  { lang: 'en', triggers: ['debug', 'troubleshoot'], expansions: ['排查'] },
  { lang: 'zh', triggers: ['网关'], expansions: ['gateway'] },
  { lang: 'en', triggers: ['gateway'], expansions: ['网关'] },
  { lang: 'zh', triggers: ['熔断', '降级'], expansions: ['circuit', 'breaker', 'fallback'] },
  { lang: 'en', triggers: ['circuit breaker', 'fallback'], expansions: ['熔断', '降级'] },
  { lang: 'zh', triggers: ['限流'], expansions: ['rate', 'limit'] },
  { lang: 'en', triggers: ['rate-limit', 'rate limit'], expansions: ['限流'] },
  { lang: 'zh', triggers: ['重试'], expansions: ['retry', 'backoff'] },
  { lang: 'en', triggers: ['retry'], expansions: ['重试'] },
  { lang: 'zh', triggers: ['报错', '异常', '错误'], expansions: ['error', 'exception'] },
  { lang: 'en', triggers: ['error', 'exception'], expansions: ['报错', '错误'] },
  { lang: 'zh', triggers: ['构建', '打包'], expansions: ['build', 'bundler'] },
  { lang: 'en', triggers: ['build', 'bundler'], expansions: ['构建', '打包'] },
  { lang: 'zh', triggers: ['迁移'], expansions: ['migration'] },
  { lang: 'en', triggers: ['migration'], expansions: ['迁移'] },
  { lang: 'zh', triggers: ['配置'], expansions: ['config', 'configuration'] },
  { lang: 'en', triggers: ['config', 'configuration'], expansions: ['配置'] },
  { lang: 'zh', triggers: ['缓存'], expansions: ['cache'] },
  { lang: 'en', triggers: ['cache'], expansions: ['缓存'] },
  { lang: 'zh', triggers: ['并发', '协程'], expansions: ['concurrency', 'goroutine'] },
  { lang: 'en', triggers: ['concurrency', 'goroutine'], expansions: ['并发', '协程'] },
  { lang: 'zh', triggers: ['死锁'], expansions: ['deadlock'] },
  { lang: 'en', triggers: ['deadlock'], expansions: ['死锁'] },
  { lang: 'zh', triggers: ['事务'], expansions: ['transaction'] },
  { lang: 'en', triggers: ['transaction'], expansions: ['事务'] },
  { lang: 'zh', triggers: ['端口'], expansions: ['port'] },
  { lang: 'en', triggers: ['port'], expansions: ['端口'] },
  { lang: 'zh', triggers: ['审计'], expansions: ['audit'] },
  { lang: 'en', triggers: ['audit'], expansions: ['审计'] },
  { lang: 'zh', triggers: ['延迟', '性能'], expansions: ['latency', 'performance'] },
  { lang: 'en', triggers: ['latency', 'performance'], expansions: ['延迟', '性能'] },
]

/** 词法与语义双通道共享的精确标识符匹配正则（错误码、版本号、源码文件名、反引号标识与中文条款号）。 */
export const RECALL_EXACT_IDENT_RE = new RegExp([
  String.raw`(?:[A-Z]{2,}[_-][A-Z0-9_-]{1,24}`,
  String.raw`|\bv?\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?\b`,
  String.raw`|[A-Za-z0-9_.-]+\.(?:json|ts|tsx|js|jsx|yml|yaml|toml|md|sql|rs|go|py)`,
  String.raw`|` + '`[^`]{2,40}`',
  String.raw`|第[一二三四五六七八九十百千万\d]+[章节条款项])`,
].join(''), 'gu')

const WS_RUN_RE = /\s+/gu
const FULLWIDTH_OR_COMPAT_RECALL_RE = /[\uFF00-\uFFEF\u3000\u00A0\u2000-\u206F]/u
const HAS_HAN_RECALL_RE = /[\u4E00-\u9FFF]/u
const HAS_ASCII_RECALL_RE = /[A-Za-z]/u

function isAsciiWordCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122) || code === 95
}

function isIdentBoundaryCode(code: number): boolean {
  return isAsciiWordCode(code) || code === 45
}

function hasBoundedAsciiTerm(lowerText: string, term: string, includeHyphen = false): boolean {
  const isBoundary = includeHyphen ? isIdentBoundaryCode : isAsciiWordCode
  let pos = 0
  while (pos <= lowerText.length - term.length) {
    const idx = lowerText.indexOf(term, pos)
    if (idx < 0) return false
    const before = idx > 0 ? lowerText.charCodeAt(idx - 1) : -1
    const afterIdx = idx + term.length
    const after = afterIdx < lowerText.length ? lowerText.charCodeAt(afterIdx) : -1
    if ((before === -1 || !isBoundary(before)) && (after === -1 || !isBoundary(after))) return true
    pos = idx + 1
  }
  return false
}

function isAsciiIdentString(value: string): boolean {
  if (value.length === 0) return false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (!isIdentBoundaryCode(code) && code !== 46) return false
  }
  return true
}

function trimSingleBackticks(value: string): string {
  const start = value.startsWith('`') ? 1 : 0
  const end = value.endsWith('`') && value.length > start ? value.length - 1 : value.length
  return start === 0 && end === value.length ? value : value.slice(start, end)
}

/**
 * 构建有界的查询侧中英文技术同义扩展（最多追加 8 个未出现过的跨语言检索词）。
 * @param query - 原始查询文本。
 * @returns 扩展后的查询文本；未命中任何跨语言词条时返回 `undefined`。
 */
export function expandBilingualRecallQuery(query: string): string | undefined {
  const norm = (FULLWIDTH_OR_COMPAT_RECALL_RE.test(query) ? query.normalize('NFKC') : query).trim()
  if (norm.length === 0) return undefined
  const hasCjk = HAS_HAN_RECALL_RE.test(norm), hasAscii = HAS_ASCII_RECALL_RE.test(norm)
  if (!hasCjk && !hasAscii) return undefined
  const lower = norm.toLocaleLowerCase()
  const collapsedLower = hasAscii ? lower.replace(WS_RUN_RE, ' ') : lower
  const added: string[] = [], seen = new Set<string>()
  for (const entry of BILINGUAL_RECALL_GLOSSARY) {
    const matched = entry.lang === 'zh'
      ? hasCjk && entry.triggers.some(trigger => norm.includes(trigger))
      : hasAscii && entry.triggers.some(trigger => hasBoundedAsciiTerm(collapsedLower, trigger))
    if (!matched) continue
    for (const token of entry.expansions) {
      const tl = token.toLocaleLowerCase()
      if (seen.has(tl) || lower.includes(tl)) continue
      seen.add(tl)
      added.push(token)
      if (added.length >= 8) return `${norm} ${added.join(' ')}`
    }
  }
  return added.length === 0 ? undefined : `${norm} ${added.join(' ')}`
}

/**
 * 组合中英文技术同义扩展与个人事实问句槽位扩展（最多追加 24 个未出现过的检索词）。
 * @param query - 原始查询文本。
 * @returns 扩展后的查询文本；未命中任何扩展规则时返回 `undefined`。
 */
export function expandRecallQuery(query: string): string | undefined {
  const norm = (FULLWIDTH_OR_COMPAT_RECALL_RE.test(query) ? query.normalize('NFKC') : query).trim()
  if (norm.length === 0) return undefined
  const bilingual = expandBilingualRecallQuery(norm)
  const base = bilingual ?? norm
  const added: string[] = []
  const seen = new Set<string>()
  for (const keyword of personalFactRecallKeywords(norm)) {
    const lowerKeyword = keyword.toLocaleLowerCase()
    // 单字关键词（如“叫”）在原句中可能只是长 Han 串的一个低权重单字；作为独立词追加后才能以完整查询权重参与 BM25。
    if (seen.has(lowerKeyword)) continue
    seen.add(lowerKeyword)
    added.push(keyword)
    if (added.length >= 24) break
  }
  if (added.length === 0) return bilingual
  return `${base} ${added.join(' ')}`
}

/** Stage-1 精确标识符词法重排加分上限，确保精确符号仅打破近似并列而不碾压高置信语义首项。 */
export const MAX_STAGE1_EXACT_IDENT_BOOST = 0.35

/** Stage-1 主题/标签词法重排加分上限，避免多词堆叠压过基础相关性排序。 */
export const MAX_STAGE1_TOPIC_BOOST = 0.3

const STOP_HAN_TOPIC_BIGRAMS: ReadonlySet<string> = new Set([
  '什么', '怎么', '哪里', '哪些', '这个', '那个', '我的', '一下', '可以', '为什么',
  '是否', '关于', '如何', '现在', '之前', '以后', '请问', '帮我', '记得', '还有', '有没有', '是不是',
])

function extractAsciiTopicTokens(lowerText: string, exclude?: ReadonlySet<string>): Set<string> {
  const out = new Set<string>()
  for (const raw of lowerText.match(/[a-z0-9][a-z0-9_.-]*/gu) ?? []) {
    const clean = raw.replace(/^[._-]+|[._-]+$/gu, '')
    if (clean.length >= 2 && !STOP_EN_WORDS.has(clean) && exclude?.has(clean) !== true) out.add(clean)
    if (clean.includes('_') || clean.includes('-') || clean.includes('.')) {
      for (const part of clean.split(/[._-]+/u)) {
        if (part.length >= 2 && !STOP_EN_WORDS.has(part) && exclude?.has(part) !== true) out.add(part)
      }
    }
  }
  return out
}

function extractHanTopicBigrams(text: string): Set<string> {
  const out = new Set<string>()
  for (const run of text.match(/\p{Script_Extensions=Han}{2,}/gu) ?? []) {
    const chars = Array.from(run)
    for (let i = 0; i < chars.length - 1; i += 1) {
      const a = chars[i]
      const b = chars[i + 1]
      if (a === undefined || b === undefined) continue
      if (STOP_HAN_CHARS.has(a) && STOP_HAN_CHARS.has(b)) continue
      const bg = `${a}${b}`
      if (!STOP_HAN_TOPIC_BIGRAMS.has(bg)) out.add(bg)
    }
  }
  return out
}

/**
 * 结合精确标识符/主题词命中与 MemRL 效用分执行单阶段重排。
 * @param candidates - 含基础分数的候选记忆记录列表。
 * @param query - 用户检索查询。
 * @param usageTracker - 使用追踪器（提供 MemRL 效用分）。
 * @param nowMs - 当前判定时间戳（Unix 毫秒）。
 * @returns 按最终分降序排列的记录与分数数组。
 */
export function rerankWithExactTopicAndMemrl(
  candidates: readonly { readonly record: MemoryRecord; readonly baseScore: number }[],
  query: string,
  usageTracker: MemoryUsageTracker,
  nowMs: number,
): { readonly record: MemoryRecord; readonly score: number }[] {
  if (candidates.length <= 1) return candidates.map(item => ({ record: item.record, score: item.baseScore }))
  const normQuery = query.normalize('NFKC')
  const normQueryLower = normQuery.toLocaleLowerCase()
  const exactIdents = [
    ...new Set(
      (normQuery.match(RECALL_EXACT_IDENT_RE) ?? [])
        .map(s => trimSingleBackticks(s).trim().toLowerCase())
        .filter(s => s.length >= 2),
    ),
  ]
  const exactIdentSet = new Set(exactIdents)
  const asciiQueryTerms = [...extractAsciiTopicTokens(normQueryLower, exactIdentSet)]
  const hanQueryBigrams = [...extractHanTopicBigrams(normQuery)]
  const identMatchers = exactIdents.map(ident => ({ ident, bounded: isAsciiIdentString(ident) }))
  const denom = Math.max(1, identMatchers.length)
  const perText = MAX_STAGE1_EXACT_IDENT_BOOST / denom, perMeta = (MAX_STAGE1_EXACT_IDENT_BOOST * 0.8) / denom
  let topBase = 0
  for (const item of candidates) if (item.baseScore > topBase) topBase = item.baseScore
  const scale = topBase > 0 ? topBase : 1
  const hasSignals = identMatchers.length > 0 || asciiQueryTerms.length > 0 || hanQueryBigrams.length > 0
  const stage1 = candidates.map((item) => {
    let boost = 0
    if (hasSignals) {
      const textLower = item.record.text.normalize('NFKC').toLocaleLowerCase()
      const metaNorm = [item.record.topic ?? '', ...(item.record.tags ?? [])].join(' ').normalize('NFKC')
      const metaLower = metaNorm.toLocaleLowerCase()
      let exactBoost = 0, topicBoost = 0
      for (const { ident, bounded } of identMatchers) {
        if (bounded ? hasBoundedAsciiTerm(textLower, ident, true) : textLower.includes(ident)) {
          exactBoost += perText
        } else if (
          metaLower.length > 0
          && (bounded ? hasBoundedAsciiTerm(metaLower, ident, true) : metaLower.includes(ident))
        ) {
          exactBoost += perMeta
        }
      }
      if (metaLower.length > 0) {
        if (asciiQueryTerms.length > 0) {
          const metaAscii = extractAsciiTopicTokens(metaLower)
          for (const term of asciiQueryTerms) if (metaAscii.has(term)) topicBoost += 0.15
        }
        if (hanQueryBigrams.length > 0) {
          const metaHan = extractHanTopicBigrams(metaNorm)
          for (const bg of hanQueryBigrams) if (metaHan.has(bg)) topicBoost += 0.12
        }
      }
      boost = scale * (Math.min(MAX_STAGE1_EXACT_IDENT_BOOST, exactBoost) + Math.min(MAX_STAGE1_TOPIC_BOOST, topicBoost))
    }
    return { record: item.record, baseScore: item.baseScore + boost, utilityScore: usageTracker.utilityScoreOf(item.record.id, nowMs) }
  })
  return rerankCandidatesWithMemrl(stage1, nowMs).map(item => ({ record: item.record, score: item.finalScore }))
}

/**
 * 将效用乘子钳制至单阶段 MemRL 有界区间 `[MEMRL_MIN_MULTIPLIER, MEMRL_MAX_MULTIPLIER]`（不进行二次平方）。
 * @param baseUtilityMultiplier - 原始效用乘子。
 * @returns 钳制并保留 4 位小数后的有界乘子。
 */
export function computeMemRlProceduralMultiplier(baseUtilityMultiplier: number): number {
  if (!Number.isFinite(baseUtilityMultiplier) || baseUtilityMultiplier === 1) return 1
  return Math.round(Math.max(MEMRL_MIN_MULTIPLIER, Math.min(MEMRL_MAX_MULTIPLIER, baseUtilityMultiplier)) * 10_000) / 10_000
}

/**
 * 使用预计算的效用乘子直接与 `baseScore` 相乘执行单阶段保分重排（缺省 `baseScore` 默认为 `1`）。
 * @param candidates - 待重排的程序性候选列表。
 * @param utilityMultiplierOf - 按记忆 ID 读取效用乘子的回调。
 * @returns 按最终保分降序排列的记忆记录数组。
 */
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
export interface BM25CacheStats {
  readonly entries: number
  readonly hits: number
  readonly builds: number
  readonly invalidations: number
}

/**
 * 判断两份记忆文档快照之间是否存在任何需要失效 BM25 索引缓存的记录变更（纯 usage/草稿变更返回 `false`）。
 * @param before - 变更前记忆文档片段。
 * @param after - 变更后记忆文档片段。
 * @returns 存在影响 BM25 索引的实质记录变化时返回 `true`。
 */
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

/**
 * 判断两份偏好文档之间是否存在影响 BM25 偏好加权（`factId`、`pinned`、`importance`）的实质变化。
 * @param before - 变更前偏好文档。
 * @param after - 变更后偏好文档。
 * @returns 存在实质偏好变化时返回 `true`。
 */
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

/**
 * 计算视图级缓存键（包含会话、工作区、可选分类与静默条目集合）。
 * @param resolvedView - 已解析的记忆视图。
 * @param categoryTag - 可选分类标签。
 * @returns 唯一视图缓存键字符串。
 */
export function viewCacheKey(resolvedView: MemoryView, categoryTag?: string): string {
  const muted = resolvedView.mutedIds !== undefined && resolvedView.mutedIds.size > 0
    ? `|muted:${[...resolvedView.mutedIds].sort().join(',')}` : ''
  return `${resolvedView.sessionId}|${resolvedView.workspaceId ?? ''}${categoryTag === undefined ? '' : `|${categoryTag}`}${muted}`
}

/**
 * 解析云端嵌入候选批对应的作用域数组；若任一候选 ID 缺失作用域则返回空数组。
 * @param scopeById - 候选 ID 到作用域的映射。
 * @param candidateIds - 待解析的候选 ID 列表。
 * @returns 完整对应的作用域数组或空数组。
 */
export function resolveCandidateScopes(scopeById: ReadonlyMap<string, MemoryScope>, candidateIds?: readonly string[]): MemoryScope[] {
  const batchScopes = candidateIds?.map(id => scopeById.get(id))
  return batchScopes !== undefined && batchScopes.every((s): s is MemoryScope => s !== undefined) ? batchScopes : []
}

/**
 * 在部分云端授权场景下融合词法排名与向量排名，输出与 `hybrid-partial` 一致的单调 RRF 分数表。
 * @param selectedIds - 已选出的最终记忆 ID 列表。
 * @param lexicalHitIds - 词法命中 ID 排序列表。
 * @param pureVectorIds - 向量命中 ID 排序列表。
 * @param cloudIdSet - 获得云端嵌入授权的记录 ID 集合。
 * @returns 记忆 ID 到融合分数的映射。
 */
export function computePartialCloudRrfScores(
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

/**
 * 将记忆记录列表映射为语义索引所需的候选输入结构。
 * @param records - 待映射的记忆记录列表。
 * @returns 携带修订哈希的语义候选数组。
 */
export function toSemanticCandidates(records: readonly MemoryRecord[]): SemanticCandidate[] {
  return records.map(item => ({ id: item.id, revision: semanticRevision(item), text: item.text }))
}

/**
 * 校验并解析近期上下文上限与嵌入路由配置。
 * @param limits - 外部传入的记忆存储限制配置。
 * @param recentHardItems - 近期条目硬上限。
 * @param recentHardBytes - 近期字节硬上限。
 * @param resolveEmbedding - 可选自定义嵌入解析函数。
 * @returns 校验后的运行配置对象。
 */
export function resolveStoreLimitsAndEmbedding(
  limits: MemoryLimits,
  recentHardItems: number,
  recentHardBytes: number,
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

/**
 * 按召回排序结果从记忆文档中挑选有效（或允许的历史 `superseded`）记录，并按需就地累加使用次数。
 * @param params - 文档快照、排序后的候选 ID、视图过滤与使用追踪参数。
 * @returns 过滤后的最终记忆记录数组。
 */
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

/**
 * 为 `recordMatchedUsage` 去重并筛选当前视图内活跃记录，按需就地刷新使用时间与次数。
 * @param params - 文档快照、命中 ID 列表、当前视图及使用追踪参数。
 * @returns 匹配的活跃记录数组。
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
