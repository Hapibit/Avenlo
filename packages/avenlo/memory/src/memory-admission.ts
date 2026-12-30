/**
 * A-MAC 价值准入门控（Value Admission Gate）、IDF 加权新颖度评估与反奉承噪声过滤。
 * 1) 先执行反奉承/寒暄检测再匹配短指令护盾，确保 `"no problem"` / `"no worries"` / `"别客气"` 永不被误救。
 * 2) 非主人与 `T3_UNTRUSTED` 提案严格受 `<= 65` 短期暂存悬崖约束，仅 `T0_OWNER` / `owner-ui` / 已验证 `evidence.direct` 可经短指令护盾直入长期层。
 * 3) 对无 `replaces`/`merge` 的冗余改写返回 `reinforce_existing` 与 `matchedRecordId`。
 */
import { canonicalFact } from './evolution.ts'
import { pickDefined } from './internal-helpers.ts'
import { extractEntityKeys, normalizeFactSlotKey, normalizeTechToken } from './slots.ts'
import {
  isSycophanticFiller,
  matchesDirectiveConstraintShield,
  scoreMemorySurprise,
  tokenizeBilingual,
} from './surprise-fade.ts'
import type {
  MemoryCategory, MemoryDomain, MemoryId, MemoryKind, MemoryProposal, MemoryRecord,
  MemoryReusableKind, MemoryScope, MemorySource, MemoryTier, MemoryTrustTier, MemoryValueFactors,
} from './types.ts'

export { isSycophanticFiller }

/** 非主人提案进入 `stage_short_term` 的 A-MAC 默认分值悬崖（`score <= 65` 暂存短期池）。 */
export const AMAC_NON_OWNER_STAGING_CLIFF = 65
const DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD = 0.78

/** A-MAC 准入门控输出决策枚举。 */
export type MemoryAdmissionDecision = 'admit_long_term' | 'stage_short_term' | 'reinforce_existing' | 'discard_noise'

/** A-MAC 准入门控输入提案。 */
export interface MemoryAdmissionProposal {
  readonly text: string
  readonly category?: MemoryCategory
  readonly domain?: MemoryDomain
  readonly kind?: MemoryKind
  readonly topic?: string
  readonly tags?: readonly string[]
  readonly scope?: MemoryScope
  readonly source?: MemorySource
  readonly sourceKind?: string
  readonly trustTier?: MemoryTrustTier
  readonly tier?: MemoryTier
  readonly reusableKind?: MemoryReusableKind
  readonly corroborationCount?: number
  readonly replaces?: MemoryId
  readonly merge?: readonly MemoryId[]
  readonly proceduralSkill?: MemoryProposal['proceduralSkill']
  readonly evidence?: { readonly direct?: boolean }
}

/** 供跨模块调用方引用的 A-MAC 准入评估输入别名。 */
export type EvaluateMemoryAdmissionInput = MemoryAdmissionProposal

/** A-MAC 准入门控可选参数。 */
export interface MemoryAdmissionOptions {
  /** 可选作用域覆盖（用于同作用域去重与 IDF 语料切分）。 */
  readonly scope?: MemoryScope
  /** 是否主人显式确认写入（与 `T0_OWNER` / `evidence.direct` 同等豁免）。 */
  readonly explicitOwnerConfirmed?: boolean
  /** 非主人提案暂存短期池的 A-MAC 悬崖阈值（默认 `65`）。 */
  readonly nonOwnerStagingCliff?: number
  /** 冗余改写判定使用的 IDF 相似度阈值（默认 `0.78`）。 */
  readonly duplicateSimilarityThreshold?: number
}

/** A-MAC 准入门控判定结果。 */
export interface MemoryAdmissionResult {
  readonly decision: MemoryAdmissionDecision
  readonly score: number
  readonly tier: MemoryTier
  readonly reusableKind: MemoryReusableKind
  readonly factors: MemoryValueFactors
  readonly matchedRecordId?: MemoryId
  readonly reasons: readonly string[]
}

interface IdfNoveltyMatchSummary {
  readonly novelty: number
  readonly bestRecord?: MemoryRecord
  readonly bestSimilarity: number
  readonly bestContainment: number
  readonly isCanonicalMatch: boolean
  readonly sharedEntityCount: number
  readonly entityJaccard: number
}

const CONSTRAINT_RE = /(?:过敏|忌口|严禁|禁止|禁用|千万别|绝不|切忌|红线|bottom\s*line|allergic|forbid|must\s+not|never\s+(?:use|eat|drink|commit))/iu
const PROCEDURE_RE = /(?:步骤|流程|排查|脚本|命令|sop|checklist|workflow|how\s+to|先.+再|遇到.+时|npm|pnpm|vitest|git\s+)/iu
const IDENTITY_RE = /(?:我叫|名字是|姓名|我是|常驻|住在|定居|毕业|职业|身份|时区|家乡|母语|生日|mother\s+tongue|i\s+live\s+in|i\s+am\s+a)/iu
const PREFERENCE_RE = /(?:喜欢|偏好|习惯|习惯用|偏爱|讨厌|倾向|风格|口吻|prefer|favorite|like\s+to|dislike)/iu
const EPHEMERAL_RE = /(?:临时|暂时|这次先|本周|这周|今天|今晚|刚才|等会儿?|待会儿?|顺便一提|本次调试|for\s+now|temporarily|just\s+this\s+once)/iu
const HIGH_IMPACT_RE = /敏感|过敏|糖尿病|心脏|血压|密码|密钥|禁忌|红线/iu

const ADMISSION_EXTRA_STOPWORDS = new Set([
  '这个', '那个', '都是', '一般', '总是', '统一', '进行', '通过',
  'and', 'for', 'with', 'that', 'this', 'from', 'using', 'use', 'our',
])

const ADMISSION_POLARITY_NEGATION_RE = new RegExp([
  String.raw`(?:不(?:喜欢|用|要|喝|吃|住|再|去|支持|允许|能|建议|推荐)|讨厌|忌口|过敏|禁用|禁止|严禁|避免|戒掉|取消|移除|`,
  String.raw`\b(?:never|hate|avoid|no\s+longer|allergic|don't|do\s+not|cannot|can't|must\s+not|forbid|ban|disable[ds]?)\b)`,
].join(''), 'iu')

const CONCRETE_ASCII_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'onto', 'over', 'under', 'about', 'after', 'before',
  'when', 'where', 'what', 'which', 'who', 'how', 'why', 'then', 'than', 'only', 'just', 'also', 'still', 'very',
  'all', 'any', 'some', 'more', 'most', 'less', 'each', 'every', 'other', 'same', 'such', 'both', 'here', 'there',
  'now', 'currently', 'always', 'usually', 'often', 'sometimes', 'prefer', 'prefers', 'preferred', 'like', 'likes',
  'love', 'loves', 'want', 'wants', 'need', 'needs', 'use', 'uses', 'used', 'using', 'make', 'makes', 'keep', 'keeps',
  'set', 'sets', 'run', 'runs', 'running', 'work', 'works', 'working', 'live', 'lives', 'living', 'based', 'located',
  'moved', 'relocated', 'switched', 'migrated', 'changed', 'updated', 'instead', 'default', 'defaults', 'primary',
  'main', 'our', 'my', 'your', 'their', 'his', 'her', 'its', 'we', 'you', 'they', 'user', 'users', 'project', 'repo',
  'repository', 'workspace', 'code', 'codebase', 'file', 'files', 'config', 'configuration', 'setting', 'settings',
  'tool', 'tools', 'tooling', 'package', 'packages', 'manager', 'management', 'dependency', 'dependencies',
  'editor', 'language', 'database', 'runtime', 'framework', 'library', 'state', 'style', 'mode', 'format',
  'version', 'port', 'pool', 'size', 'limit', 'timeout', 'value', 'option', 'options', 'rule', 'rules', 'note',
  'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did',
  'will', 'would', 'can', 'could', 'should', 'must', 'may', 'might', 'to', 'in', 'on', 'at', 'of', 'by', 'as', 'or', 'an', 'it', 'if', 'so', 'no', 'not', 'yes',
  'please', 'good', 'best', 'new', 'old', 'first', 'last', 'next', 'previous',
])

function extractNumericValueTokens(text: string): Set<string> {
  const normalized = text.normalize('NFKC').toLowerCase()
  const out = new Set<string>()
  for (const match of normalized.match(/(?<![0-9.])\d+(?:\.\d+)*/gu) ?? []) {
    out.add(match)
  }
  return out
}

const CJK_REFINEMENT_STOPWORDS = new Set([
  '用户', '我们', '自己', '目前', '现在', '经常', '平时', '喜欢', '习惯', '使用',
  '这个', '那个', '都是', '一般', '总是', '统一', '进行', '通过', '并且', '以及',
  '可以', '需要', '应该', '必须', '时候', '项目', '工作',
])

function extractConcreteAsciiValueTokens(text: string): Set<string> {
  const normalized = text.normalize('NFKC').toLowerCase()
  const out = new Set<string>()
  for (const match of normalized.match(/[a-z][a-z0-9._+-]*/gu) ?? []) {
    const clean = match.replace(/^[._+-]+|[._+-]+$/gu, '')
    if (clean.length < 2 || CONCRETE_ASCII_STOPWORDS.has(clean)) continue
    out.add(normalizeTechToken(clean))
  }
  return out
}

function extractCjkBigrams(text: string): Set<string> {
  const normalized = text.normalize('NFKC')
  const out = new Set<string>()
  for (const run of normalized.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    for (let i = 0; i <= run.length - 2; i += 1) {
      const bg = run.slice(i, i + 2)
      if (!CJK_REFINEMENT_STOPWORDS.has(bg)) out.add(bg)
    }
  }
  return out
}

function setsDiffer(first: ReadonlySet<string>, second: ReadonlySet<string>): boolean {
  if (first.size !== second.size) return true
  for (const item of first) {
    if (!second.has(item)) return true
  }
  return false
}

function hasConcreteValueDivergence(
  candidateText: string,
  matchedText: string,
  candidateSlotMeta?: { readonly domain?: string; readonly kind?: string },
  matchedSlotMeta?: { readonly domain?: string; readonly kind?: string; readonly slotKey?: string },
): boolean {
  if (ADMISSION_POLARITY_NEGATION_RE.test(candidateText) !== ADMISSION_POLARITY_NEGATION_RE.test(matchedText)) {
    return true
  }
  const candNums = extractNumericValueTokens(candidateText)
  const matchedNums = extractNumericValueTokens(matchedText)
  if (setsDiffer(candNums, matchedNums)) {
    return true
  }
  const candAscii = extractConcreteAsciiValueTokens(candidateText)
  const matchedAscii = extractConcreteAsciiValueTokens(matchedText)
  if (setsDiffer(candAscii, matchedAscii)) {
    return true
  }
  const candSlot = normalizeFactSlotKey(candidateText, candidateSlotMeta)
  const matchedSlot = normalizeFactSlotKey(matchedText, matchedSlotMeta)
  if (
    candSlot !== undefined
    && matchedSlot !== undefined
    && candSlot === matchedSlot
    && canonicalFact(candidateText) !== canonicalFact(matchedText)
    && candAscii.size === 0 && matchedAscii.size === 0 && candNums.size === 0 && matchedNums.size === 0
  ) {
    return true
  }
  const candTrim = candidateText.trim()
  const matchedTrim = matchedText.trim()
  if (candTrim.length > matchedTrim.length * 1.25) {
    const matchedBigrams = extractCjkBigrams(matchedTrim)
    let novelBigrams = 0
    for (const bg of extractCjkBigrams(candTrim)) {
      if (!matchedBigrams.has(bg)) {
        novelBigrams += 1
        if (novelBigrams >= 2) return true
      }
    }
  }
  return false
}

interface CachedAdmissionFeatures {
  readonly text: string
  readonly topic: string | undefined
  readonly canonical: string
  readonly tokens: Set<string>
  readonly entities: Set<string>
}

const MAX_ADMISSION_FEATURE_CACHE = 4096
const admissionFeatureCache = new Map<string, CachedAdmissionFeatures>()
const admissionRecordWeakCache = new WeakMap<MemoryRecord, CachedAdmissionFeatures>()

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

function buildAdmissionFeatures(text: string, topic?: string): { readonly tokens: Set<string>; readonly entities: Set<string> } {
  const rawTokens = tokenizeBilingual(text, ADMISSION_EXTRA_STOPWORDS)
  const tokens = new Set<string>()
  for (const tok of rawTokens) tokens.add(normalizeTechToken(tok))
  const entities = new Set(extractEntityKeys({ text, ...pickDefined({ topic }) }).map(normalizeTechToken))
  for (const entity of entities) tokens.add(`ent:${entity}`)
  return { tokens, entities }
}

function getRecordAdmissionFeatures(rec: MemoryRecord): CachedAdmissionFeatures {
  const weakCached = admissionRecordWeakCache.get(rec)
  if (weakCached !== undefined && weakCached.text === rec.text && weakCached.topic === rec.topic) {
    return weakCached
  }
  const key = rec.topic === undefined ? rec.text : `${rec.text}\0${rec.topic}`
  const textCached = admissionFeatureCache.get(key)
  if (textCached !== undefined && textCached.text === rec.text && textCached.topic === rec.topic) {
    admissionFeatureCache.delete(key)
    admissionFeatureCache.set(key, textCached)
    admissionRecordWeakCache.set(rec, textCached)
    return textCached
  }
  const built: CachedAdmissionFeatures = {
    text: rec.text,
    topic: rec.topic,
    canonical: canonicalFact(rec.text),
    ...buildAdmissionFeatures(rec.text, rec.topic),
  }
  if (admissionFeatureCache.has(key)) {
    admissionFeatureCache.delete(key)
  } else if (admissionFeatureCache.size >= MAX_ADMISSION_FEATURE_CACHE) {
    const oldest = admissionFeatureCache.keys().next().value
    if (oldest !== undefined) admissionFeatureCache.delete(oldest)
  }
  admissionFeatureCache.set(key, built)
  admissionRecordWeakCache.set(rec, built)
  return built
}

/**
 * 确定性分类记忆可复用资产类型（`preference` / `constraint` / `procedure` / `identity` / `ephemeral`）。
 * 空泛寒暄直接归类为 `ephemeral`；可通过 `options.trustedDirectiveShield` 控制是否允许短指令护盾提权为 `constraint`。
 * @param candidate - 候选记忆文本与结构化元数据切片。
 * @param options - 可选护盾提权覆盖。
 * @returns 确定的可复用资产类别。
 */
export function classifyReusableKind(
  candidate: Pick<MemoryAdmissionProposal, 'text' | 'kind' | 'reusableKind' | 'proceduralSkill' | 'scope'>,
  options?: { readonly trustedDirectiveShield?: boolean },
): MemoryReusableKind {
  if (candidate.reusableKind !== undefined) return candidate.reusableKind
  const text = candidate.text
  if (isSycophanticFiller(text)) return 'ephemeral'
  const useShield = options?.trustedDirectiveShield ?? matchesDirectiveConstraintShield(text)
  if (useShield || CONSTRAINT_RE.test(text) || candidate.kind === 'pitfall' || candidate.kind === 'convention') {
    return 'constraint'
  }
  if (candidate.proceduralSkill !== undefined || candidate.kind === 'experience' || candidate.kind === 'template') return 'procedure'
  if (IDENTITY_RE.test(text)) return 'identity'
  if (EPHEMERAL_RE.test(text) || candidate.scope?.kind === 'session') return 'ephemeral'
  if (PROCEDURE_RE.test(text)) return 'procedure'
  if (PREFERENCE_RE.test(text) || candidate.kind === 'feedback' || candidate.kind === 'profile' || candidate.kind === 'decision') {
    return 'preference'
  }
  return text.trim().length >= 10 ? 'preference' : 'ephemeral'
}

function computeReusabilityScore(reusableKind: MemoryReusableKind, filler: boolean): number {
  switch (reusableKind) {
    case 'constraint': return 94
    case 'identity': return 90
    case 'procedure': return 86
    case 'preference': return 64
    case 'ephemeral': return filler ? 8 : 26
  }
}

function computeImpactScore(
  trimmed: string,
  proposal: MemoryAdmissionProposal,
  reusableKind: MemoryReusableKind,
  directiveShield: boolean,
  filler: boolean,
): number {
  if (directiveShield || CONSTRAINT_RE.test(trimmed) || HIGH_IMPACT_RE.test(trimmed)) return 94
  if (reusableKind === 'identity') return 84
  if (proposal.kind === 'decision' || proposal.kind === 'convention' || reusableKind === 'procedure') return 80
  if (reusableKind === 'preference') return 50
  return filler ? 8 : 28
}

function computeTrustBase(isOwnerExempt: boolean, trustTier: MemoryTrustTier | undefined): number {
  if (isOwnerExempt) return 96
  if (trustTier === 'T1_CONFIRMED') return 84
  if (trustTier === 'T3_UNTRUSTED') return 36
  return 60
}

function sameScope(first: MemoryScope, second: MemoryScope): boolean {
  if (first.kind !== second.kind) return false
  if (first.kind === 'global') return true
  if (first.kind === 'workspace' && second.kind === 'workspace') return first.workspaceId === second.workspaceId
  if (first.kind === 'session' && second.kind === 'session') return first.sessionId === second.sessionId
  return false
}

function filterActiveScoped(
  existingRecords: readonly MemoryRecord[],
  scope: MemoryScope | undefined,
  category?: MemoryCategory,
): MemoryRecord[] {
  const out: MemoryRecord[] = []
  for (const rec of existingRecords) {
    if (rec.status !== 'active') continue
    if (category !== undefined && rec.category !== category) continue
    if (scope === undefined || sameScope(rec.scope, scope)) out.push(rec)
  }
  return out
}

function computeIdfNoveltyAndBestMatch(
  candidateText: string,
  activeRecords: readonly MemoryRecord[],
  topic?: string,
): IdfNoveltyMatchSummary {
  const cand = buildAdmissionFeatures(candidateText, topic)
  if (activeRecords.length === 0 || cand.tokens.size === 0) {
    return {
      novelty: 1, bestSimilarity: 0, bestContainment: 0,
      isCanonicalMatch: false, sharedEntityCount: 0, entityJaccard: 0,
    }
  }
  const candCanonical = canonicalFact(candidateText)
  const unseenEntities = new Set<string>(cand.entities)
  const allFeats: CachedAdmissionFeatures[] = []
  const overlapping: { readonly record: MemoryRecord; readonly feat: CachedAdmissionFeatures }[] = []

  for (const rec of activeRecords) {
    const feat = getRecordAdmissionFeatures(rec)
    allFeats.push(feat)
    if (feat.canonical === candCanonical) {
      let sharedEnt = 0
      for (const ent of cand.entities) if (feat.entities.has(ent)) sharedEnt += 1
      const unionEnt = cand.entities.size + feat.entities.size - sharedEnt
      return {
        novelty: 0, bestRecord: rec, bestSimilarity: 1, bestContainment: 1,
        isCanonicalMatch: true, sharedEntityCount: sharedEnt, entityJaccard: unionEnt > 0 ? sharedEnt / unionEnt : 0,
      }
    }
    if (unseenEntities.size > 0 && feat.entities.size > 0) {
      for (const ent of unseenEntities) {
        if (feat.entities.has(ent)) unseenEntities.delete(ent)
      }
    }
    for (const tok of cand.tokens) {
      if (feat.tokens.has(tok)) {
        overlapping.push({ record: rec, feat })
        break
      }
    }
  }

  const entityBoost = unseenEntities.size > 0 ? Math.min(0.15, unseenEntities.size * 0.08) : 0
  if (overlapping.length === 0) {
    return {
      novelty: Math.max(0, Math.min(1, Number((1 + entityBoost).toFixed(4)))),
      bestSimilarity: 0, bestContainment: 0,
      isCanonicalMatch: false, sharedEntityCount: 0, entityJaccard: 0,
    }
  }

  const neededTokens = new Set<string>(cand.tokens)
  for (const item of overlapping) {
    for (const tok of item.feat.tokens) neededTokens.add(tok)
  }
  const docFreq = new Map<string, number>()
  for (const feat of allFeats) {
    for (const tok of feat.tokens) {
      if (neededTokens.has(tok)) docFreq.set(tok, (docFreq.get(tok) ?? 0) + 1)
    }
  }
  const corpusSize = activeRecords.length
  const idfCache = new Map<string, number>()
  const idfWeight = (tok: string): number => {
    const cached = idfCache.get(tok)
    if (cached !== undefined) return cached
    const w = Math.log((corpusSize + 2) / ((docFreq.get(tok) ?? 0) + 1)) + 1
    idfCache.set(tok, w)
    return w
  }
  let candTotalWeight = 0
  for (const tok of cand.tokens) candTotalWeight += idfWeight(tok)

  let bestRecord: MemoryRecord | undefined
  let bestSimilarity = 0
  let bestContainment = 0
  let bestSharedEntities = 0
  let bestEntityJaccard = 0
  for (const { record, feat } of overlapping) {
    let sharedEnt = 0
    for (const ent of cand.entities) if (feat.entities.has(ent)) sharedEnt += 1
    const unionEnt = cand.entities.size + feat.entities.size - sharedEnt
    const entJaccard = unionEnt > 0 ? sharedEnt / unionEnt : 0
    let interWeight = 0
    let recTotalWeight = 0
    for (const tok of feat.tokens) {
      const w = idfWeight(tok)
      recTotalWeight += w
      if (cand.tokens.has(tok)) interWeight += w
    }
    const unionWeight = candTotalWeight + recTotalWeight - interWeight
    const sim = unionWeight > 0 ? interWeight / unionWeight : 0
    const minWeight = Math.min(candTotalWeight, recTotalWeight)
    const containment = minWeight > 0 ? interWeight / minWeight : 0
    if (sim > bestSimilarity || (sim === bestSimilarity && containment > bestContainment)) {
      bestSimilarity = sim
      bestContainment = containment
      bestRecord = record
      bestSharedEntities = sharedEnt
      bestEntityJaccard = entJaccard
    }
  }
  return {
    novelty: Math.max(0, Math.min(1, Number((1 - bestSimilarity + entityBoost).toFixed(4)))),
    ...pickDefined({ bestRecord }),
    bestSimilarity: Number(bestSimilarity.toFixed(4)),
    bestContainment: Number(bestContainment.toFixed(4)),
    isCanonicalMatch: false,
    sharedEntityCount: bestSharedEntities,
    entityJaccard: Number(bestEntityJaccard.toFixed(4)),
  }
}

/**
 * 执行 A-MAC 记忆价值准入门控评估，输出 `admit_long_term`、`stage_short_term`、`reinforce_existing` 或 `discard_noise`。
 * @param proposal - 待评估记忆提案。
 * @param existingRecords - 已有记忆记录列表（仅活跃同作用域条目参与新颖度与去重比较）。
 * @param options - 可选作用域、主人确认标志与阈值覆盖。
 * @returns 包含决策、综合分值、命中重复记录 ID（如有）及原因标签的评估结果。
 */
export function evaluateMemoryAdmission(
  proposal: MemoryAdmissionProposal,
  existingRecords: readonly MemoryRecord[],
  options: MemoryAdmissionOptions = {},
): MemoryAdmissionResult {
  const trimmed = proposal.text.trim()
  if (trimmed.length === 0) {
    return {
      decision: 'discard_noise',
      score: 0,
      tier: 'short_term',
      reusableKind: 'ephemeral',
      factors: { surprise: 0, reusability: 0, impact: 0, trust: 0 },
      reasons: ['empty_text'],
    }
  }
  const effectiveSourceKind = proposal.sourceKind ?? proposal.source?.kind ?? (proposal.source !== undefined ? 'session' : undefined)
  const isOwnerUiSource = effectiveSourceKind === 'owner-ui'
  const isExplicitNonOwnerUiSource = effectiveSourceKind !== undefined && !isOwnerUiSource
  const isUntrusted = proposal.trustTier === 'T3_UNTRUSTED'
    || (proposal.source?.kind === 'subagent-proposal' && proposal.source.taintedByExternal === true)
  const isOwnerExempt = !isUntrusted && (
    options.explicitOwnerConfirmed === true
    || proposal.trustTier === 'T0_OWNER'
    || isOwnerUiSource
    || proposal.evidence?.direct === true
  )
  const filler = isSycophanticFiller(trimmed)
  if (filler && (isExplicitNonOwnerUiSource || !isOwnerExempt)) {
    const trust = clampScore(computeTrustBase(false, proposal.trustTier))
    return {
      decision: 'discard_noise',
      score: 8,
      tier: 'short_term',
      reusableKind: 'ephemeral',
      factors: { surprise: 12, reusability: 8, impact: 8, trust },
      reasons: ['sycophantic_or_filler_noise'],
    }
  }
  const directiveShield = !filler && matchesDirectiveConstraintShield(trimmed)
  const trustedDirectiveShield = directiveShield && isOwnerExempt
  const activeScoped = filterActiveScoped(existingRecords, proposal.scope ?? options.scope, proposal.category)
  const surpriseRes = scoreMemorySurprise(trimmed, activeScoped, proposal.topic ? { topic: proposal.topic } : {})
  const idfMatch = computeIdfNoveltyAndBestMatch(trimmed, activeScoped, proposal.topic)
  const reusableKind = classifyReusableKind(proposal, { trustedDirectiveShield })

  const hasExplicitEvolution = proposal.replaces !== undefined || (proposal.merge !== undefined && proposal.merge.length > 0)
  const isContradictionOrReversal = surpriseRes.reason === 'correction_or_reversal' || surpriseRes.reason === 'contradiction'
  const dupThreshold = options.duplicateSimilarityThreshold ?? DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD
  const matched = idfMatch.bestRecord
  const isTemplateOverlap = matched !== undefined && (
    idfMatch.isCanonicalMatch || idfMatch.bestSimilarity >= dupThreshold
    || (idfMatch.sharedEntityCount > 0 && idfMatch.entityJaccard >= 0.75
      && idfMatch.bestContainment >= 0.7 && idfMatch.bestSimilarity >= 0.5)
  )
  const valueDiverges = matched !== undefined
    && !idfMatch.isCanonicalMatch
    && hasConcreteValueDivergence(
      trimmed,
      matched.text,
      pickDefined({ domain: proposal.domain, kind: proposal.kind }),
      pickDefined({ domain: matched.domain, kind: matched.kind, slotKey: matched.slotKey }),
    )
  const isConcreteValueUpdate = isTemplateOverlap && valueDiverges

  const baseSurprise = clampScore((0.65 * surpriseRes.score + 0.35 * idfMatch.novelty) * 100)
  const surprise = trustedDirectiveShield
    ? Math.max(85, clampScore(surpriseRes.score * 100))
    : (isConcreteValueUpdate ? Math.max(88, baseSurprise) : baseSurprise)
  const reusability = computeReusabilityScore(reusableKind, filler)
  const impact = computeImpactScore(trimmed, proposal, reusableKind, trustedDirectiveShield, filler)
  const corroborationBonus = Math.min(18, Math.max(0, (proposal.corroborationCount ?? 1) - 1) * 9)
  const trust = clampScore(computeTrustBase(isOwnerExempt, proposal.trustTier) + corroborationBonus)
  const factors: MemoryValueFactors = { surprise, reusability, impact, trust }
  const rawScore = clampScore(0.25 * surprise + 0.30 * reusability + 0.25 * impact + 0.20 * trust)
  const cliff = options.nonOwnerStagingCliff ?? AMAC_NON_OWNER_STAGING_CLIFF
  const effectiveScope = proposal.scope ?? options.scope
  const isSessionScoped = effectiveScope?.kind === 'session'
  const isExplicitDurableSignal = proposal.reusableKind === 'preference'
    || proposal.reusableKind === 'constraint'
    || proposal.reusableKind === 'identity'
    || (!directiveShield && (
      reusableKind === 'identity'
      || reusableKind === 'constraint'
      || (reusableKind === 'preference' && (
        proposal.kind === 'feedback'
        || proposal.kind === 'profile'
        || proposal.kind === 'decision'
      ))
    ))
  const hasVerifiedDurableConsolidatedKind = !isUntrusted && !filler && !isSessionScoped && reusableKind !== 'ephemeral' && (
    proposal.trustTier === 'T1_CONFIRMED'
    || (proposal.trustTier === 'T2_CONSOLIDATED' && isExplicitDurableSignal)
  )
  const shieldBlockedByTrustCliff = directiveShield && !isOwnerExempt && !hasVerifiedDurableConsolidatedKind
  const score = trustedDirectiveShield
    ? Math.max(85, rawScore)
    : (isUntrusted || shieldBlockedByTrustCliff ? Math.min(cliff, rawScore) : rawScore)

  const isParaphraseMatch = isTemplateOverlap && !valueDiverges
  if (isParaphraseMatch && !hasExplicitEvolution && !isContradictionOrReversal) {
    const matchedTier: MemoryTier = matched.tier ?? (matched.scope.kind === 'session' ? 'short_term' : 'long_term')
    return {
      decision: 'reinforce_existing',
      score,
      tier: matchedTier,
      reusableKind,
      factors,
      matchedRecordId: matched.id,
      reasons: [idfMatch.isCanonicalMatch ? 'canonical_duplicate_reinforce' : 'idf_paraphrase_reinforce'],
    }
  }
  const explicitShortTerm = proposal.tier === 'short_term'
  const explicitLongTerm = proposal.tier === 'long_term'
  if (isUntrusted) {
    return {
      decision: 'stage_short_term',
      score,
      tier: 'short_term',
      reusableKind,
      factors,
      reasons: ['untrusted_stage_short_term'],
    }
  }
  if (isOwnerExempt) {
    return explicitShortTerm
      ? { decision: 'stage_short_term', score, tier: 'short_term', reusableKind, factors, reasons: ['owner_exempt', 'explicit_short_term'] }
      : {
        decision: 'admit_long_term',
        score,
        tier: 'long_term',
        reusableKind,
        factors,
        reasons: [trustedDirectiveShield ? 'directive_constraint_shield' : 'owner_or_direct_evidence_exempt'],
      }
  }
  if (shieldBlockedByTrustCliff) {
    return {
      decision: 'stage_short_term',
      score,
      tier: 'short_term',
      reusableKind,
      factors,
      reasons: ['directive_shield_requires_owner_or_direct'],
    }
  }
  const qualifiesLongTerm = !explicitShortTerm && (
    explicitLongTerm
    || hasVerifiedDurableConsolidatedKind
    || (reusableKind !== 'ephemeral' && (score > cliff || surpriseRes.reason === 'correction_or_reversal'))
  )
  if (!qualifiesLongTerm) {
    return {
      decision: 'stage_short_term',
      score,
      tier: 'short_term',
      reusableKind,
      factors,
      reasons: [reusableKind === 'ephemeral' ? 'ephemeral_stage_short_term' : 'below_amac_non_owner_cliff'],
    }
  }
  return {
    decision: 'admit_long_term',
    score,
    tier: 'long_term',
    reusableKind,
    factors,
    reasons: [surpriseRes.reason === 'correction_or_reversal' ? 'reversal_override_admit' : 'above_amac_non_owner_cliff'],
  }
}
