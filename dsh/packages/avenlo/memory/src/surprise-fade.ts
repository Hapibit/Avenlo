/**
 * Nemori 惊奇度写入门控（Surprise Write Gate）与 FadeMem 差异化遗忘衰减（Differential Decay）。
 * 高惊奇度优先识别显式更正、态度反转与全新事实；T0_OWNER 置顶记忆免疫衰减（1.0 永生）。
 */
import { canonicalFact } from './evolution.ts'
import { pickDefined } from './internal-helpers.ts'
import type { MemoryCategory, MemoryId, MemoryRecord } from './types.ts'

/** Nemori 惊奇度评估原因分类。 */
export type SurpriseReason =
  | 'novel_fact'
  | 'correction_or_reversal'
  | 'contradiction'
  | 'near_duplicate'
  | 'low_signal_chitchat'

/** 单条候选记忆的惊奇度评分结果。 */
export interface SurpriseScoreResult {
  readonly score: number
  readonly reason: SurpriseReason
  readonly matchedRecordId?: MemoryId
  readonly priority: 'high' | 'normal' | 'low'
}

/** 惊奇度评分可选上下文。 */
export interface SurpriseScoreOptions {
  readonly topic?: string
  readonly category?: MemoryCategory
  readonly tags?: readonly string[]
  readonly polarity?: 'positive' | 'negative' | 'neutral'
}

const REVERSAL_CUES_RE = new RegExp([
  String.raw`(?:其实|不再|改(?:成|用|为)|换(?:成|用|到)|搬(?:去|到)|离职|换工作|过敏|忌口|讨厌|别再|不喝|不吃`,
  String.raw`switched?\s+from|moved?\s+to|instead\s+of|no\s+longer|changed?\s+to|actually|allergic\s+to)`,
].join('|'), 'iu')
const LOW_SIGNAL_CHITCHAT_RE = new RegExp([
  String.raw`^(?:[\s,，、]*(?:嗯+|哦+|好(?:的|吧)?|行|谢谢|感谢|哈哈+|收到|`,
  String.raw`ok(?:ay)?|thanks?|ty|lol|cool|nice|got\s+it))+[!！。.?\s]*$`,
].join(''), 'iu')
const NEGATIVE_POLARITY_RE = /(?:不(?:喜欢|用|要|喝|吃|去|住|再用)|讨厌|忌口|过敏|禁用|避免|never|hate|avoid|don't|do\s+not|stop\s+using|allergic)/iu

const TOKEN_STOPWORDS = new Set([
  '用户', '我', '我们', '自己', '喜欢', '习惯', '目前', '现在', '经常', '平时', '使用',
  'my', 'the', 'is', 'are', 'was', 'were', 'user', 'prefers', 'always', 'usually', 'currently',
])

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function tokenizeBilingual(text: string): Set<string> {
  const normalized = text.normalize('NFKC').toLowerCase()
  const tokens = new Set<string>()
  for (const word of normalized.match(/[a-z0-9._-]{2,}/gu) ?? []) {
    if (!TOKEN_STOPWORDS.has(word)) tokens.add(word)
  }
  for (const han of normalized.match(/[\p{Script=Han}]+/gu) ?? []) {
    if (han.length === 1) {
      if (!TOKEN_STOPWORDS.has(han)) tokens.add(han)
      continue
    }
    for (let i = 0; i <= han.length - 2; i += 1) {
      const bg = han.slice(i, i + 2)
      if (!TOKEN_STOPWORDS.has(bg)) tokens.add(bg)
    }
  }
  return tokens
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const item of a) {
    if (b.has(item)) intersection += 1
  }
  const union = a.size + b.size - intersection
  return union === 0 ? 0 : intersection / union
}

function inferPolarity(text: string, explicit?: string): 'positive' | 'negative' {
  if (explicit === 'negative') return 'negative'
  return NEGATIVE_POLARITY_RE.test(text) ? 'negative' : 'positive'
}

interface CachedSurpriseFeatures {
  readonly normLower: string
  readonly tokens: Set<string>
  readonly polarity: 'positive' | 'negative'
}

const MAX_SURPRISE_FEATURE_CACHE = 2048
const surpriseFeatureCache = new Map<string, CachedSurpriseFeatures>()

function getSurpriseFeatures(text: string): CachedSurpriseFeatures {
  const cached = surpriseFeatureCache.get(text)
  if (cached !== undefined) return cached
  const built: CachedSurpriseFeatures = {
    normLower: canonicalFact(text).toLowerCase(),
    tokens: tokenizeBilingual(text),
    polarity: inferPolarity(text),
  }
  if (surpriseFeatureCache.size >= MAX_SURPRISE_FEATURE_CACHE) {
    const oldest = surpriseFeatureCache.keys().next().value
    if (oldest !== undefined) surpriseFeatureCache.delete(oldest)
  }
  surpriseFeatureCache.set(text, built)
  return built
}

/**
 * 评估候选记忆相对于既有活跃记忆的 Nemori 惊奇度 `[0, 1]`。
 * 显式更正/反转与新实体高分优先；近重复与无信息闲聊低分抑制写入拥堵。
 */
export function scoreMemorySurprise(
  candidateText: string,
  existingRecords: readonly MemoryRecord[],
  options: SurpriseScoreOptions = {},
): SurpriseScoreResult {
  const trimmed = candidateText.trim()
  if (trimmed.length === 0 || LOW_SIGNAL_CHITCHAT_RE.test(trimmed)) {
    return { score: 0.12, reason: 'low_signal_chitchat', priority: 'low' }
  }

  const normalizedCandidate = canonicalFact(trimmed).toLowerCase()
  const candTokens = tokenizeBilingual(trimmed)
  if (candTokens.size === 0 || trimmed.length < 4) {
    return { score: 0.18, reason: 'low_signal_chitchat', priority: 'low' }
  }

  const candPolarity = inferPolarity(trimmed, options.polarity)
  const hasReversalCue = REVERSAL_CUES_RE.test(trimmed)

  let maxSim = 0
  let bestRecord: MemoryRecord | undefined
  let conflictMatch: MemoryRecord | undefined
  let conflictSim = 0

  for (const record of existingRecords) {
    if (record.status !== 'active') continue
    const features = getSurpriseFeatures(record.text)
    if (features.normLower === normalizedCandidate) {
      return { score: 0.05, reason: 'near_duplicate', matchedRecordId: record.id, priority: 'low' }
    }
    const sim = jaccardSimilarity(candTokens, features.tokens)
    if (sim > maxSim) {
      maxSim = sim
      bestRecord = record
    }
    const sameTopic = options.topic !== undefined && record.topic !== undefined && options.topic === record.topic
    if ((sim >= 0.25 || sameTopic) && (features.polarity !== candPolarity || (hasReversalCue && sim >= 0.18))) {
      if (sim >= conflictSim) {
        conflictSim = sim
        conflictMatch = record
      }
    }
  }

  if (maxSim >= 0.85) {
    return {
      score: clamp01(Number((0.18 - (maxSim - 0.85)).toFixed(3))),
      reason: 'near_duplicate',
      priority: 'low',
      ...pickDefined({ matchedRecordId: bestRecord?.id }),
    }
  }

  if (conflictMatch !== undefined) {
    const score = hasReversalCue ? 0.94 : 0.88
    return { score, reason: hasReversalCue ? 'correction_or_reversal' : 'contradiction', matchedRecordId: conflictMatch.id, priority: 'high' }
  }

  if (hasReversalCue) {
    return { score: 0.9, reason: 'correction_or_reversal', priority: 'high', ...pickDefined({ matchedRecordId: bestRecord?.id }) }
  }

  const richness = Math.min(0.18, candTokens.size * 0.022)
  const topicBoost = options.topic ? 0.04 : 0
  const novelty = clamp01(Number((0.62 + richness + topicBoost - maxSim * 0.18).toFixed(3)))
  return {
    score: novelty,
    reason: 'novel_fact',
    priority: novelty >= 0.72 ? 'high' : 'normal',
    ...pickDefined({ matchedRecordId: bestRecord?.id }),
  }
}

/** 根据 Nemori 惊奇度评分判断是否应优先直写或提升至前排整理。 */
export function shouldPrioritizeMemoryWrite(
  scoreOrResult: number | SurpriseScoreResult,
  threshold = 0.6,
): boolean {
  const score = typeof scoreOrResult === 'number' ? scoreOrResult : scoreOrResult.score
  return score >= threshold
}

/** FadeMem 强度计算输入（兼容 `MemoryRecord` 及可选偏好字段）。 */
export interface FadeMemRecordInput {
  readonly trustTier?: MemoryRecord['trustTier'] | undefined
  readonly pinned?: boolean | undefined
  readonly importance?: 'high' | 'normal' | 'low' | number | undefined
  readonly useCount: number
  readonly lastUsedAt: string
  readonly updatedAt?: string | undefined
  readonly createdAt: string
  readonly tags?: readonly string[] | undefined
  readonly topic?: string | undefined
  readonly historyFrom?: readonly MemoryId[] | undefined
  readonly fsrs?: MemoryRecord['fsrs'] | undefined
}

/** 计算单条记忆的 FadeMem 差异化持久强度 `[0, 1]`（T0_OWNER 置顶永不衰减 = 1.0）。 */
export function computeFadeMemStrength(
  record: FadeMemRecordInput,
  nowMs: number = Date.now(),
): number {
  if (record.pinned === true) return 1.0

  const tier = record.trustTier ?? 'T1_CONFIRMED'
  const halfLifeDays = tier === 'T0_OWNER' ? 365 : tier === 'T1_CONFIRMED' ? 90 : tier === 'T2_CONSOLIDATED' ? 45 : 14
  const floor = tier === 'T0_OWNER' ? 0.86 : tier === 'T1_CONFIRMED' ? 0.24 : tier === 'T2_CONSOLIDATED' ? 0.14 : 0.05

  const refCandidates = [record.lastUsedAt, record.updatedAt, record.createdAt]
    .filter((ts): ts is string => typeof ts === 'string' && ts.length > 0)
    .map(ts => Date.parse(ts))
    .filter(Number.isFinite)
  const refMs = refCandidates.length > 0 ? Math.max(...refCandidates) : nowMs
  const ageDays = Math.max(0, (nowMs - refMs) / 86_400_000)

  const recencyDecay = Math.pow(0.5, ageDays / halfLifeDays)
  const frequencyBoost = Math.min(0.22, Math.log1p(Math.max(0, record.useCount)) * 0.06)
  const highImportance = record.importance === 'high' || (typeof record.importance === 'number' && record.importance >= 70)
  const normalImportance = record.importance === undefined || record.importance === 'normal'
    || (typeof record.importance === 'number' && record.importance >= 30 && record.importance < 70)
  const semanticUtility = Math.min(
    0.18,
    (highImportance ? 0.08 : normalImportance ? 0.03 : 0)
      + ((record.tags?.length ?? 0) > 0 ? 0.04 : 0)
      + (record.topic ? 0.03 : 0)
      + ((record.historyFrom?.length ?? 0) > 0 ? 0.03 : 0)
      + (record.fsrs && record.fsrs.stabilityDays >= 7 ? 0.03 : 0),
  )

  const raw = Math.max(floor, recencyDecay * 0.72 + frequencyBoost + semanticUtility)
  return Number(Math.min(0.99, Math.max(0, raw)).toFixed(4))
}

/** 供召回排序使用的有界轻量 FadeMem 平局打破加分（<= 0.02，绝不压倒强语义命中）。 */
export function computeFadeMemTieBreakBonus(
  record: Parameters<typeof computeFadeMemStrength>[0],
  nowMs: number = Date.now(),
): number {
  return Number((computeFadeMemStrength(record, nowMs) * 0.02).toFixed(4))
}
