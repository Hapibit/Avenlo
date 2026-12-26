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
const SYCOPHANTIC_FILLER_RE = new RegExp([
  String.raw`^(?:(?:嗯+|哦+|啊+|好(?:的|哒|吧|呀)?|行|收到|了解|知道(?:了|啦)?|明白(?:了|啦)?|没问题|`,
  String.raw`谢谢(?:你|啦|了)?|感谢|多谢|不客气|别客气|不用谢|不用客气|哈哈+|呵呵+|`,
  String.raw`好的没问题|收到马上处理|很乐意帮忙|很高兴为您服务|hello|hi|lol|`,
  String.raw`ok(?:ay)?|got\s+it|roger|understood|will\s+do|sure|thanks?(?:\s+you)?|thx|ty|cool|nice|great|awesome|`,
  String.raw`no\s+(?:problem|worries|probs?|biggie|thanks?|thank\s+you)|of\s+course|certainly|absolutely|my\s+pleasure|`,
  String.raw`good\s+point|great\s+question|sounds?\s+good|makes?\s+sense|you(?:'re|\s+are)\s+(?:absolutely\s+)?right|`,
  String.raw`(?:sure|of\s+course|glad|happy)[,\s]+(?:i(?:'m|\s+am)\s+)?(?:happy|glad)\s+to\s+help|`,
  String.raw`happy\s+to\s+help|glad\s+to\s+help)[，,、!！。.~？?\s]*)+$`,
].join(''), 'iu')
const NEGATIVE_POLARITY_RE = /(?:不(?:喜欢|用|要|喝|吃|去|住|再用)|讨厌|忌口|过敏|禁用|避免|never|hate|avoid|don't|do\s+not|stop\s+using|allergic)/iu
const DIRECTIVE_CONSTRAINT_SHIELD_RE = new RegExp([
  String.raw`^(?:(?:请|麻烦|务必|一律|统一|以后|今后|尽量)\s*)?`,
  String.raw`(?:改?用|禁用|别用|不要用?|禁|不吃|不喝|别(?!客气|见外|在意|担心)|不许|严禁|禁止|必须)`,
  String.raw`|^(?:(?:我|请|平时|吃饭|饮食)\s*)?忌(?!惮|妒|讳)[\p{Script=Han}]{1,4}`,
  String.raw`|(?:^|(?:我|本人)?(?:对)?[\p{Script=Han}a-z0-9\s]{0,10})(?:过敏|忌口)`,
  String.raw`|^(?:please\s+)?(?:use\b|never\b|avoid\b|don't\b|do\s+not\b|must\s+not\b|`,
  String.raw`no(?:\s+(?!problem\b|worries\b|probs?\b|biggie\b|thanks?\b|thank\s+you\b|doubt\b|kidding\b|way\b)\S|[.!！]?$))`,
  String.raw`|\ballergic(?:\s+to\b|\b)`,
].join(''), 'iu')

/**
 * 判断候选文本是否为无持久价值的空泛应答或奉承寒暄（如 `"好的"`、`"收到"`、`"no problem"`、`"no worries"`、`"别客气"`）。
 * 先于短指令护盾执行，确保礼貌寒暄绝不被 `^no\b` 或 `^别` 误救；真正的短指令/红线（如 `"用Go"`、`"忌辣"`、`"过敏"`、`"No"`）不判为寒暄。
 * @param text - 待检测候选文本。
 * @returns 属于空泛应答或奉承填充时返回 `true`。
 */
export function isSycophanticFiller(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0) return true
  if (SYCOPHANTIC_FILLER_RE.test(trimmed)) return true
  if (DIRECTIVE_CONSTRAINT_SHIELD_RE.test(trimmed)) return false
  const nonWs = trimmed.replace(/\s+/gu, '')
  return nonWs.length < 3 && !/[\p{Script=Han}]{2,}/u.test(nonWs)
}

/**
 * 判断候选文本是否命中短指令/红线约束护盾（如 `"用Go"`、`"请用Go"`、`"忌辣"`、`"花生过敏"`、`"no npm"`、`"No"`），
 * 豁免短长度过滤并保障文本级 RPE 惊奇度下限 `>= 0.85`；空泛寒暄（如 `"no problem"`、`"别客气"`）永远不命中护盾。
 * @param text - 候选记忆原始文本。
 * @returns 命中短指令/红线约束护盾时返回 `true`。
 */
export function matchesDirectiveConstraintShield(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0 || SYCOPHANTIC_FILLER_RE.test(trimmed)) return false
  return DIRECTIVE_CONSTRAINT_SHIELD_RE.test(trimmed)
}

const TOKEN_STOPWORDS = new Set([
  '用户', '我', '我们', '自己', '喜欢', '习惯', '目前', '现在', '经常', '平时', '使用',
  'my', 'the', 'is', 'are', 'was', 'were', 'user', 'prefers', 'always', 'usually', 'currently',
])

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

/**
 * 双语规范分词器：提取英文词元与中文 2-gram，并过滤基础停用词及可选扩展停用词表。
 * @param text - 待分词原始文本。
 * @param extraStopwords - 可选附加停用词集合。
 * @returns 规范化词元集合。
 */
export function tokenizeBilingual(text: string, extraStopwords?: ReadonlySet<string>): Set<string> {
  const normalized = text.normalize('NFKC').toLowerCase()
  const tokens = new Set<string>()
  const isStop = (tok: string): boolean => TOKEN_STOPWORDS.has(tok) || extraStopwords?.has(tok) === true
  for (const word of normalized.match(/[a-z0-9._-]{2,}/gu) ?? []) {
    if (!isStop(word)) tokens.add(word)
  }
  for (const han of normalized.match(/[\p{Script=Han}]+/gu) ?? []) {
    if (han.length === 1) {
      if (!isStop(han)) tokens.add(han)
      continue
    }
    for (let i = 0; i <= han.length - 2; i += 1) {
      const bg = han.slice(i, i + 2)
      if (!isStop(bg)) tokens.add(bg)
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
 * 显式更正/反转与新实体高分优先；短指令/红线护盾豁免长度截断且惊奇度保底 `>= 0.85`。
 * @param candidateText - 候选记忆文本。
 * @param existingRecords - 已有活跃记忆列表。
 * @param options - 可选主题、分类、标签与极性上下文。
 * @returns 惊奇度分值、原因、匹配记录 ID 及写入优先级。
 */
export function scoreMemorySurprise(
  candidateText: string,
  existingRecords: readonly MemoryRecord[],
  options: SurpriseScoreOptions = {},
): SurpriseScoreResult {
  const trimmed = candidateText.trim()
  if (isSycophanticFiller(trimmed)) {
    return { score: 0.12, reason: 'low_signal_chitchat', priority: 'low' }
  }
  const directiveShield = matchesDirectiveConstraintShield(trimmed)

  const normalizedCandidate = canonicalFact(trimmed).toLowerCase()
  const candTokens = tokenizeBilingual(trimmed)
  if (!directiveShield && (candTokens.size === 0 || trimmed.length < 4)) {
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
  const baseNovelty = clamp01(Number((0.62 + richness + topicBoost - maxSim * 0.18).toFixed(3)))
  const novelty = directiveShield ? Math.max(0.85, baseNovelty) : baseNovelty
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
