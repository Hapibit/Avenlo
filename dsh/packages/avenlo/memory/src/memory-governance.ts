/**
 * Chrono-Engram Memory 4.0 五大核心记忆治理引擎：
 * 1) 多因子记忆价值门控（Surprise × Reusability × Impact × Trust）；
 * 2) 双层生命周期（short_term / long_term）与自动晋升、自然衰退清理；
 * 3) 可复用资产分类（preference / constraint / procedure / identity / ephemeral）与命中强化；
 * 4) 四类安全双时态演化原语（correct / evolve / refine_rescope / forget）；
 * 5) 四级结构化冲突仲裁矩阵（时间演进 / 权威覆写 / 作用域共存 / 真歧义并列澄清）。
 */
import { createHash } from 'node:crypto'
import { canonicalFact } from './evolution.ts'
import { extractDeterministicSlotKey, extractEntityKeys } from './fsrs.ts'
import { pickDefined, trustRankOf } from './internal-helpers.ts'
import { computeFadeMemStrength, scoreMemorySurprise, type SurpriseScoreResult } from './surprise-fade.ts'
import type {
  ConflictArbitrationAction,
  ConflictResolutionDecision,
  MemoryCategory,
  MemoryDomain,
  MemoryEvolutionPrimitive,
  MemoryId,
  MemoryKind,
  MemoryProposal,
  MemoryRecord,
  MemoryReusableKind,
  MemoryScope,
  MemoryTier,
  MemoryTrustTier,
  MemoryValueAssessment,
  MemoryValueDecision,
  MemoryValueFactors,
} from './types.ts'

const CHATTER_NOISE_RE = new RegExp([
  String.raw`^(?:(?:嗯+|哦+|好(?:的|吧|呀)?|谢谢(?:你|啦|了)?|多谢|收到|知道(?:了|啦)?|明白(?:了|啦)?|`,
  String.raw`没问题|不客气|哈哈+|呵呵+|hello|hi|ok(?:ay)?|thanks?|thx|cool|got\s+it|sure)[，,!！。.~？?\s]*)+$`,
].join(''), 'iu')
const CONSTRAINT_RE = /(?:过敏|忌口|严禁|禁止|禁用|千万别|绝不|切忌|红线|bottom\s*line|allergic|forbid|must\s+not|never\s+(?:use|eat|drink|commit))/iu
const PROCEDURE_RE = /(?:步骤|流程|排查|脚本|命令|sop|checklist|workflow|how\s+to|先.+再|遇到.+时|npm|pnpm|vitest|git\s+)/iu
const IDENTITY_RE = /(?:我叫|名字是|姓名|我是|常驻|住在|定居|毕业|职业|身份|时区|家乡|母语|生日|mother\s+tongue|i\s+live\s+in|i\s+am\s+a)/iu
const PREFERENCE_RE = /(?:喜欢|偏好|习惯|习惯用|偏爱|讨厌|倾向|风格|口吻|prefer|favorite|like\s+to|dislike)/iu
const EPHEMERAL_RE = /(?:临时|暂时|这次先|本周|这周|今天|今晚|刚才|等会儿?|待会儿?|顺便一提|本次调试|for\s+now|temporarily|just\s+this\s+once)/iu
const TEMPORAL_EVOLVE_RE = new RegExp([
  String.raw`(?:现在改(?:用|为|成)|已经?搬(?:去|到)|已迁(?:移)?(?:到|往)|不再.+改|从.+换(?:成|到|用)|`,
  String.raw`previously|used\s+to|switched\s+from|moved\s+from|migrated\s+from|now\s+using)`,
].join(''), 'iu')
const NEGATION_POLARITY_RE = /(?:不(?:喜欢|用|要|喝|吃|住|再|去|支持)|讨厌|忌口|过敏|禁用|避免|戒掉|never|hate|avoid|no\s+longer|allergic|don't)/iu

/** 短期记忆晋升为长期语义资产所需最小复用次数阈值。 */
export const SHORT_TERM_PROMOTION_REUSE_THRESHOLD = 2

/** 记忆候选最小价值评估输入。 */
export interface MemoryValueCandidateInput {
  readonly text: string
  readonly category?: MemoryCategory
  readonly domain?: MemoryDomain
  readonly kind?: MemoryKind
  readonly topic?: string
  readonly scope?: MemoryScope
  readonly trustTier?: MemoryTrustTier
  readonly tier?: MemoryTier
  readonly reusableKind?: MemoryReusableKind
  readonly corroborationCount?: number
  readonly replaces?: MemoryId
  readonly merge?: readonly MemoryId[]
  readonly proceduralSkill?: MemoryProposal['proceduralSkill']
}

/** 4 级冲突仲裁输出。 */
export interface ConflictArbitrationResult {
  readonly level: 1 | 2 | 3 | 4
  readonly decision: ConflictResolutionDecision
  readonly reason: string
  readonly evolutionPrimitive?: MemoryEvolutionPrimitive
  readonly scopePrecedenceWinner?: 'incoming' | 'existing' | 'tie'
  readonly suggestedUiActions?: readonly ConflictArbitrationAction[]
  readonly triggerRipple: boolean
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

function normalizedBigrams(text: string): Set<string> {
  const clean = text.normalize('NFKC').toLowerCase().replace(/[\s，。！？、；：,.!?;:"'`~()[\]{}]+/gu, '')
  const set = new Set<string>()
  for (const word of text.normalize('NFKC').toLowerCase().match(/[a-z0-9._-]{2,}/gu) ?? []) {
    set.add(word)
  }
  for (const han of clean.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    if (han.length === 2) set.add(han)
    for (let i = 0; i <= han.length - 2; i += 1) set.add(han.slice(i, i + 2))
  }
  return set
}

interface CachedTextBigrams {
  readonly canonical: string
  readonly bigrams: Set<string>
}

const MAX_BIGRAM_CACHE = 2048
const textBigramCache = new Map<string, CachedTextBigrams>()

function getCachedTextBigrams(text: string): CachedTextBigrams {
  const cached = textBigramCache.get(text)
  if (cached !== undefined) return cached
  const built: CachedTextBigrams = { canonical: canonicalFact(text), bigrams: normalizedBigrams(text) }
  if (textBigramCache.size >= MAX_BIGRAM_CACHE) {
    const oldest = textBigramCache.keys().next().value
    if (oldest !== undefined) textBigramCache.delete(oldest)
  }
  textBigramCache.set(text, built)
  return built
}

function bigramOverlapSets(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let hits = 0
  for (const item of a) if (b.has(item)) hits += 1
  return (2 * hits) / (a.size + b.size)
}

/** 判断文本是否为无持久价值的纯寒暄/应答闲聊噪声。 */
export function isLowSignalMemoryChatter(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0) return true
  if (CHATTER_NOISE_RE.test(trimmed)) return true
  const nonWs = trimmed.replace(/\s+/gu, '')
  return nonWs.length < 3 && !/[\p{Script=Han}]{2,}/u.test(nonWs)
}

/** 确定性分类记忆可复用资产类型（preference / constraint / procedure / identity / ephemeral）。 */
export function classifyReusableKind(candidate: Pick<
  MemoryValueCandidateInput,
  'text' | 'kind' | 'reusableKind' | 'proceduralSkill' | 'scope'
>): MemoryReusableKind {
  if (candidate.reusableKind !== undefined) return candidate.reusableKind
  const text = candidate.text
  if (CONSTRAINT_RE.test(text) || candidate.kind === 'pitfall' || candidate.kind === 'convention') return 'constraint'
  if (candidate.proceduralSkill !== undefined || candidate.kind === 'experience' || candidate.kind === 'template') {
    return 'procedure'
  }
  if (IDENTITY_RE.test(text)) return 'identity'
  if (EPHEMERAL_RE.test(text) || candidate.scope?.kind === 'session' || isLowSignalMemoryChatter(text)) return 'ephemeral'
  if (PROCEDURE_RE.test(text)) return 'procedure'
  if (PREFERENCE_RE.test(text) || candidate.kind === 'feedback' || candidate.kind === 'profile' || candidate.kind === 'decision') {
    return 'preference'
  }
  return text.trim().length >= 10 ? 'preference' : 'ephemeral'
}

/** 根据候选与已有活跃记忆执行 4 维价值评分，返回精确写入门控决策。 */
export function evaluateMemoryValue(
  candidate: MemoryValueCandidateInput,
  existingRecords: readonly MemoryRecord[],
  options: { readonly scope?: MemoryScope; readonly explicitOwnerConfirmed?: boolean } = {},
): MemoryValueAssessment {
  const scope = candidate.scope ?? options.scope
  const surpriseRes: SurpriseScoreResult = scoreMemorySurprise(
    candidate.text,
    existingRecords,
    candidate.topic ? { topic: candidate.topic } : undefined,
  )
  const reusableKind = classifyReusableKind({
    text: candidate.text,
    ...(candidate.kind ? { kind: candidate.kind } : {}),
    ...(candidate.reusableKind ? { reusableKind: candidate.reusableKind } : {}),
    ...(candidate.proceduralSkill ? { proceduralSkill: candidate.proceduralSkill } : {}),
    ...(scope ? { scope } : {}),
  })

  // 1) Surprise dimension (0-100; surpriseRes.score is [0, 1])
  const surprise = clampScore(surpriseRes.score * 100)

  // 2) Reusability dimension (0-100)
  const baseReusability = reusableKind === 'constraint'
    ? 94
    : reusableKind === 'identity'
      ? 90
      : reusableKind === 'procedure'
        ? 86
        : reusableKind === 'preference'
          ? 76
          : isLowSignalMemoryChatter(candidate.text) ? 6 : 26
  const reusability = clampScore(baseReusability)

  // 3) Decision Impact / Risk Weight (0-100)
  let impact = 42
  if (CONSTRAINT_RE.test(candidate.text) || /敏感|过敏|糖尿病|心脏|血压|密码|密钥|禁忌/iu.test(candidate.text)) {
    impact = 96
  } else if (reusableKind === 'identity') {
    impact = 84
  } else if (candidate.kind === 'decision' || candidate.kind === 'convention' || reusableKind === 'procedure') {
    impact = 80
  } else if (reusableKind === 'preference') {
    impact = 64
  } else if (isLowSignalMemoryChatter(candidate.text)) {
    impact = 8
  } else if (reusableKind === 'ephemeral') {
    impact = 28
  }

  // 4) Source Trust dimension (0-100)
  const trustTier = candidate.trustTier ?? (options.explicitOwnerConfirmed ? 'T0_OWNER' : 'T2_CONSOLIDATED')
  const corroborationBonus = Math.min(18, Math.max(0, (candidate.corroborationCount ?? 1) - 1) * 9)
  const trustBase = trustTier === 'T0_OWNER'
    ? 96
    : trustTier === 'T1_CONFIRMED'
      ? 84
      : trustTier === 'T2_CONSOLIDATED'
        ? 64
        : 36
  const trust = clampScore(trustBase + corroborationBonus)

  const factors: MemoryValueFactors = { surprise, reusability, impact, trust }
  const score = clampScore(0.25 * surprise + 0.30 * reusability + 0.25 * impact + 0.20 * trust)

  // Early noise rejection (pure low-value chatter with no contradiction or high impact)
  if (isLowSignalMemoryChatter(candidate.text) && impact < 30 && surpriseRes.reason !== 'correction_or_reversal') {
    return {
      score,
      tier: 'short_term',
      reusableKind: 'ephemeral',
      decision: 'discard_noise',
      factors,
      reason: '低价值纯寒暄/应答噪声，拦截不入库',
    }
  }

  // Exact / near-duplicate active match -> reinforce existing rather than duplicate
  const activeScoped = existingRecords.filter((rec) => {
    if (rec.status !== 'active') return false
    if (scope === undefined || rec.scope.kind === 'global') return true
    if (scope.kind === 'workspace') return rec.scope.kind === 'workspace' && rec.scope.workspaceId === scope.workspaceId
    return rec.scope.kind === 'session' && scope.kind === 'session' && rec.scope.sessionId === scope.sessionId
  })
  const candidateFeatures = getCachedTextBigrams(candidate.text)
  let bestDup: { readonly record: MemoryRecord; readonly sim: number } | undefined
  for (const rec of activeScoped) {
    const recFeatures = getCachedTextBigrams(rec.text)
    if (recFeatures.canonical === candidateFeatures.canonical) {
      bestDup = { record: rec, sim: 1 }
      break
    }
    const sim = bigramOverlapSets(recFeatures.bigrams, candidateFeatures.bigrams)
    if (sim >= 0.88 && (bestDup === undefined || sim > bestDup.sim)) {
      bestDup = { record: rec, sim }
    }
  }
  if (
    bestDup !== undefined
    && surpriseRes.reason !== 'correction_or_reversal'
    && surpriseRes.reason !== 'contradiction'
    && candidate.replaces === undefined
    && (candidate.merge === undefined || candidate.merge.length === 0)
  ) {
    return {
      score,
      tier: computeEffectiveTier(bestDup.record),
      reusableKind,
      decision: 'reinforce_existing',
      matchedRecordId: bestDup.record.id,
      factors,
      reason: `命中高相似已有记忆（相似度 ${bestDup.sim.toFixed(2)}），强化复用计数并避免重复冗余写入`,
    }
  }

  // Long-term vs Short-term promotion gate
  const explicitLongTerm = candidate.tier === 'long_term'
  const explicitShortTerm = candidate.tier === 'short_term'
  const qualifiesLongTerm = !explicitShortTerm && (
    explicitLongTerm
    || (reusableKind !== 'ephemeral' && (score >= 56 || impact >= 82 || trust >= 90 || surpriseRes.reason === 'correction_or_reversal'))
  )
  const decision: MemoryValueDecision = qualifiesLongTerm ? 'commit_long_term' : 'stage_short_term'
  const tier: MemoryTier = qualifiesLongTerm ? 'long_term' : 'short_term'
  return {
    score,
    tier,
    reusableKind,
    decision,
    factors,
    reason: decision === 'commit_long_term'
      ? `高价值${reusableKind}资产（分值 ${score}），直接写入长期语义层`
      : `中价值短期/会话态记忆（分值 ${score}），进入短期工作池待复用验证`,
  }
}

/** 计算记忆记录当前有效的生命周期层级（`T0_OWNER`/身份/红线/复用>=2 次自动视为长期）。 */
export function computeEffectiveTier(record: Pick<MemoryRecord, 'tier' | 'trustTier' | 'reusableKind' | 'reuseCount' | 'useCount' | 'scope' | 'expiresAt'>): MemoryTier {
  if (record.tier === 'long_term') return 'long_term'
  const reuseCount = Math.max(record.reuseCount ?? 0, record.useCount)
  if (reuseCount >= SHORT_TERM_PROMOTION_REUSE_THRESHOLD) return 'long_term'
  if (record.trustTier === 'T0_OWNER' || record.reusableKind === 'identity' || record.reusableKind === 'constraint') {
    return 'long_term'
  }
  if (record.tier === 'short_term' || record.reusableKind === 'ephemeral' || record.scope.kind === 'session' || record.expiresAt !== undefined) {
    return 'short_term'
  }
  return 'long_term'
}

/** 判断记录当前是否处于短期工作池口径（显式 `short_term` 或未落盘缺省短期语义）。 */
export function isShortTermEligible(record: MemoryRecord): boolean {
  return record.tier === 'short_term'
    || (record.tier === undefined && computeEffectiveTier({ ...record, reuseCount: 0, useCount: 0 }) === 'short_term')
}

/** 评估短期记忆是否达到自动晋升为长期语义资产的条件，并返回携带 `sourceIds` 溯源的升级补丁。 */
export function evaluateShortTermPromotion(
  record: MemoryRecord,
  options: { readonly reuseCount?: number; readonly confirmedHighValue?: boolean } = {},
): { readonly promoted: boolean; readonly patch?: Partial<Pick<MemoryRecord, 'tier' | 'reuseCount' | 'sourceIds'>> } {
  const effectiveReuse = Math.max(options.reuseCount ?? 0, record.reuseCount ?? 0, record.useCount)
  const isCurrentlyShortTerm = isShortTermEligible(record) && record.tier !== 'long_term'
  if (!isCurrentlyShortTerm && record.tier !== 'short_term') return { promoted: false }
  if (effectiveReuse < SHORT_TERM_PROMOTION_REUSE_THRESHOLD && options.confirmedHighValue !== true) {
    return { promoted: false }
  }
  const sourceIds = record.sourceIds && record.sourceIds.length > 0 ? record.sourceIds : [record.id]
  return {
    promoted: true,
    patch: {
      tier: 'long_term',
      reuseCount: effectiveReuse,
      sourceIds,
    },
  }
}

/** 在真实召回/确认复用时更新记录复用计数，并在跨越阈值时触发短期→长期晋升。 */
export function applyReuseReinforcement(
  record: MemoryRecord,
  nowIso: string = new Date().toISOString(),
): { readonly record: MemoryRecord; readonly promotedToLongTerm: boolean } {
  const nextReuseCount = Math.max(record.reuseCount ?? 0, record.useCount) + 1
  const wasShortTerm = isShortTermEligible(record)
  const promo = evaluateShortTermPromotion(record, { reuseCount: nextReuseCount })
  const nextTier: MemoryTier = promo.promoted ? 'long_term' : (record.tier ?? computeEffectiveTier(record))
  return {
    promotedToLongTerm: wasShortTerm && promo.promoted,
    record: {
      ...record,
      reuseCount: nextReuseCount,
      useCount: Math.max(record.useCount + 1, nextReuseCount),
      lastUsedAt: nowIso > record.lastUsedAt ? nowIso : record.lastUsedAt,
      tier: nextTier,
      ...(promo.patch?.sourceIds ? { sourceIds: promo.patch.sourceIds } : {}),
    },
  }
}

/** 按可复用资产类型与复用计数计算检索重排增益（高频有用记忆越用越稳，一次性琐事降权）。 */
export function computeReusableRecallBoost(record: Pick<MemoryRecord, 'tier' | 'reusableKind' | 'reuseCount' | 'useCount' | 'text' | 'kind' | 'proceduralSkill' | 'scope'>): number {
  const kind = record.reusableKind ?? classifyReusableKind(record)
  const reuse = Math.max(record.reuseCount ?? 0, record.useCount)
  const kindBase = kind === 'constraint'
    ? 0.24
    : kind === 'identity'
      ? 0.18
      : kind === 'procedure'
        ? 0.16
        : kind === 'preference'
          ? 0.10
          : -0.06
  const reuseFlywheel = reuse > 0 ? Math.min(0.28, Math.log1p(reuse) * 0.11) : 0
  return kindBase + reuseFlywheel
}

/** 计算短期记忆的加速衰退强度及超过闲置窗口的可清理候选 ID 列表。 */
export function selectExpiredShortTermIds(
  records: readonly MemoryRecord[],
  nowMs: number = Date.now(),
  options: { readonly maxIdleDays?: number; readonly pinnedIds?: ReadonlySet<MemoryId> } = {},
): readonly MemoryId[] {
  const maxIdleDays = Math.max(1, options.maxIdleDays ?? 14)
  const expired: MemoryId[] = []
  for (const rec of records) {
    if (rec.status !== 'active') continue
    if (options.pinnedIds?.has(rec.id)) continue
    if (rec.trustTier === 'T0_OWNER') continue
    if (computeEffectiveTier(rec) !== 'short_term') continue
    if ((rec.reuseCount ?? rec.useCount) > 0) continue
    const anchorMs = Date.parse(rec.lastUsedAt || rec.createdAt)
    const idleDays = Number.isFinite(anchorMs) ? Math.max(0, (nowMs - anchorMs) / 86_400_000) : 0
    const fadeStrength = computeFadeMemStrength({
      trustTier: rec.trustTier,
      createdAt: rec.createdAt,
      lastUsedAt: rec.lastUsedAt,
      useCount: rec.useCount,
    }, nowMs) * Math.pow(0.5, idleDays / 3)
    if (idleDays >= maxIdleDays || fadeStrength < 0.08) {
      expired.push(rec.id)
    }
  }
  return expired
}

/** 在锁内文档上就地将符合复用阈值的短期记忆晋升为长期语义资产并保留 `sourceIds` 溯源。 */
export function applyShortTermPromotionsInDocument(
  records: MemoryRecord[],
  ids: readonly MemoryId[],
  options?: {
    readonly reuseCountsById?: ReadonlyMap<MemoryId, number>
    readonly nowIso?: string
    readonly utilityScoreOf?: (id: MemoryId) => number
  },
): number {
  if (ids.length === 0) return 0
  const idSet = new Set(ids)
  let count = 0
  const nowIso = options?.nowIso ?? new Date().toISOString()
  for (const row of records) {
    if (!idSet.has(row.id) || row.status !== 'active') continue
    if (options?.utilityScoreOf !== undefined && options.utilityScoreOf(row.id) < 0) continue
    if (options?.reuseCountsById === undefined) {
      const reinforced = applyReuseReinforcement(row, nowIso)
      if (reinforced.promotedToLongTerm || isShortTermEligible(row)) {
        row.tier = 'long_term'
        if (reinforced.record.reuseCount !== undefined) row.reuseCount = reinforced.record.reuseCount
        if (reinforced.record.sourceIds !== undefined) row.sourceIds = [...reinforced.record.sourceIds]
        count += 1
      }
      continue
    }
    const effectiveReuse = Math.max(options.reuseCountsById.get(row.id) ?? 0, row.reuseCount ?? 0, row.useCount)
    if (!isShortTermEligible(row) || row.tier === 'long_term') continue
    const promo = evaluateShortTermPromotion(row, { reuseCount: effectiveReuse })
    if (!promo.promoted || promo.patch === undefined) continue
    row.tier = 'long_term'
    row.reuseCount = promo.patch.reuseCount ?? effectiveReuse
    row.sourceIds = [...(promo.patch.sourceIds ?? (row.sourceIds && row.sourceIds.length > 0 ? row.sourceIds : [row.id]))]
    if (effectiveReuse > row.useCount) row.useCount = effectiveReuse
    if (nowIso > row.lastUsedAt) row.lastUsedAt = nowIso
    count += 1
  }
  return count
}

/** 构造时间演进 (`evolve`) 的双时态边界：闭合旧版 `occurredTo`/`validTo`，开启新版 `occurredFrom`/`validFrom`。 */
export function buildTemporalEvolveBounds(
  transitionAtIso: string = new Date().toISOString(),
): {
  readonly oldPatch: { readonly occurredTo: string; readonly validTo: string; readonly supersededAt: string }
  readonly newPatch: { readonly occurredFrom: string; readonly validFrom: string }
} {
  return {
    oldPatch: { occurredTo: transitionAtIso, validTo: transitionAtIso, supersededAt: transitionAtIso },
    newPatch: { occurredFrom: transitionAtIso, validFrom: transitionAtIso },
  }
}

/** 获取四大安全双时态演化原语的确定性语义描述。 */
export function describeEvolutionPrimitive(primitive: MemoryEvolutionPrimitive): string {
  switch (primitive) {
    case 'correct': return '纠错取代旧记忆（支持原子 undo 回滚并触发因果波纹复核）'
    case 'evolve': return '时间演进闭合旧事实有效期（保留历史时间线可读并触发因果波纹）'
    case 'refine_rescope': return '合并精炼或升格作用域（保留 sourceIds/historyFrom 溯源）'
    case 'forget': return '双文件原子级联遗忘并生成零明文哈希墓碑防复活'
  }
}

/** 计算作用域特异性优先级：`session (3) > workspace (2) > global (1)`。 */
export function scopeSpecificityRank(scope: MemoryScope): 1 | 2 | 3 {
  if (scope.kind === 'session') return 3
  if (scope.kind === 'workspace') return 2
  return 1
}

export function sameExactScope(a: MemoryScope, b: MemoryScope): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'global') return true
  if (a.kind === 'workspace' && b.kind === 'workspace') return a.workspaceId === b.workspaceId
  if (a.kind === 'session' && b.kind === 'session') return a.sessionId === b.sessionId
  return false
}

/** 判断两个记忆作用域是否处于同一覆盖谱系（如 global 与 workspace/session 之间）。 */
export function shareScopeLineage(a: MemoryScope, b: MemoryScope): boolean {
  if (sameExactScope(a, b)) return true
  return a.kind === 'global' || b.kind === 'global' || (a.kind === 'workspace' && b.kind === 'session') || (b.kind === 'workspace' && a.kind === 'session')
}

/**
 * 4 级结构化冲突仲裁矩阵：
 * - L1 时间演进冲突 -> `auto_supersede_evolve`
 * - L2 权威层级冲突 -> `authority_override`
 * - L3 作用域特异性冲突 -> `scoped_coexist`（`session > workspace > global`）
 * - L4 同权同域真歧义 -> `flag_ambiguous_conflict`
 */
export function resolveMemoryConflict(
  incoming: Pick<MemoryRecord, 'text' | 'scope' | 'source' | 'trustTier' | 'slotKey' | 'domain' | 'kind' | 'occurredFrom' | 'createdAt' | 'topic'>,
  existing: MemoryRecord,
  context: { readonly hasExplicitTemporalEvolution?: boolean; readonly ownerConfirmed?: boolean } = {},
): ConflictArbitrationResult {
  const incomingText = incoming.text
  const existingText = existing.text
  const incomingEntities = new Set(extractEntityKeys({ text: incomingText, ...(incoming.topic ? { topic: incoming.topic } : {}) }))
  const existingEntities = new Set(extractEntityKeys({ text: existingText, ...(existing.topic ? { topic: existing.topic } : {}) }))
  let sharedEntityCount = 0
  for (const key of incomingEntities) if (existingEntities.has(key)) sharedEntityCount += 1

  const incomingDomain: MemoryDomain = incoming.domain ?? (incoming.scope.kind === 'workspace' ? 'project' : 'daily')
  const existingDomain: MemoryDomain = existing.domain ?? (existing.scope.kind === 'workspace' ? 'project' : 'daily')
  const incomingSlot = incoming.slotKey ?? extractDeterministicSlotKey(incomingText, incomingDomain, incoming.kind)
  const existingSlot = existing.slotKey ?? extractDeterministicSlotKey(existingText, existingDomain, existing.kind)
  const sameSlot = incomingSlot !== undefined && existingSlot !== undefined && incomingSlot === existingSlot

  // Hard authority guard: lower-trust sources (e.g. T2_CONSOLIDATED / T3_UNTRUSTED) cannot silently supersede
  // higher-trust confirmed/owner records (T1_CONFIRMED / T0_OWNER), even when carrying a temporal cue.
  const inRank = context.ownerConfirmed ? 10 : trustRankOf({ ...pickDefined({ trustTier: incoming.trustTier }), source: incoming.source })
  const exRank = trustRankOf({ ...pickDefined({ trustTier: existing.trustTier }), source: existing.source })
  const lowAuthVetoResult: ConflictArbitrationResult = {
    level: 2,
    decision: 'authority_override',
    reason: '权威层级冲突：现役记忆拥有更高信任等级，拒绝低权威来源静默覆写',
    triggerRipple: false,
  }
  if (inRank < exRank && sameExactScope(incoming.scope, existing.scope)) {
    return lowAuthVetoResult
  }

  // Level 1: Temporal Evolution Conflict (requires incoming authority >= existing authority)
  const temporalCue = context.hasExplicitTemporalEvolution === true || TEMPORAL_EVOLVE_RE.test(incomingText)
  const incomingTimeMs = Date.parse(incoming.occurredFrom ?? incoming.createdAt)
  const existingTimeMs = Date.parse(existing.occurredFrom ?? existing.createdAt)
  const explicitNewerSlotShift = sameSlot
    && inRank >= exRank
    && canonicalFact(incomingText) !== canonicalFact(existingText)
    && Number.isFinite(incomingTimeMs)
    && Number.isFinite(existingTimeMs)
    && incomingTimeMs > existingTimeMs
    && NEGATION_POLARITY_RE.test(incomingText) === NEGATION_POLARITY_RE.test(existingText)
    && (sharedEntityCount > 0 || sameSlot)

  if (sameExactScope(incoming.scope, existing.scope) && inRank >= exRank && (temporalCue || explicitNewerSlotShift)) {
    return {
      level: 1,
      decision: 'auto_supersede_evolve',
      reason: '同域时间演进冲突：自动闭合旧事实时间轴并将新版推进为现状',
      evolutionPrimitive: 'evolve',
      triggerRipple: true,
    }
  }

  // Level 2: Authority Hierarchy Override
  if (inRank > exRank && sameExactScope(incoming.scope, existing.scope)) {
    return {
      level: 2,
      decision: 'authority_override',
      reason: '权威层级冲突：高权威来源（Owner/已确认）自动覆盖低置信推断记忆',
      evolutionPrimitive: 'correct' as const,
      triggerRipple: true,
    }
  }

  // Level 3: Scope Specificity Conflict (global vs workspace vs session)
  if (!sameExactScope(incoming.scope, existing.scope) && shareScopeLineage(incoming.scope, existing.scope)) {
    const inScopeRank = scopeSpecificityRank(incoming.scope)
    const exScopeRank = scopeSpecificityRank(existing.scope)
    const scopePrecedenceWinner = inScopeRank === exScopeRank ? 'tie' : inScopeRank > exScopeRank ? 'incoming' : 'existing'
    return {
      level: 3,
      decision: 'scoped_coexist',
      reason: '作用域特异性冲突：保留不同层级规则共存，召回按 session > workspace > global 优先级加权标注',
      scopePrecedenceWinner,
      triggerRipple: false,
    }
  }

  // Level 4: Genuine Same-Authority, Same-Scope Ambiguity
  return {
    level: 4,
    decision: 'flag_ambiguous_conflict',
    reason: '同权同域真实极性/槽位冲突，无法安全自动裁决，标注为待人工确认澄清态',
    suggestedUiActions: ['keep_newer', 'keep_older', 'coexist_evolved'],
    triggerRipple: false,
  }
}

/** 为一对真实歧义冲突记录生成稳定无顺序歧义的冲突组 ID。 */
export function buildConflictGroupId(firstId: MemoryId, secondId: MemoryId): string {
  const ordered = [firstId, secondId].sort().join(':')
  return `cg_${createHash('sha256').update(ordered, 'utf8').digest('hex').slice(0, 12)}`
}

const NON_BEHAVIORAL_MEMORY_KINDS = new Set<MemoryKind>([
  'experience', 'pitfall', 'mistake', 'weak_concept', 'template', 'study_goal', 'reference', 'promise',
])
const SILENT_COMPLIANCE_META_RE = /\b(?:feedback|style|constraint|convention|preference)\b|(?:风格|规范|约定|约束|偏好|忌口)/iu
const SILENT_BEHAVIORAL_STYLE_RE = new RegExp([
  String.raw`(?:回答|输出|回复|语气|口吻|格式|排版|命名|注释|缩进|分号|引号|简洁|中文|英文|不要|别用|禁止|严禁|必须|一律|统一|默认|优先|`,
  String.raw`\b(?:concise|style|tone|format|indent|semicolon|quotes?|lint|prefer|always|never|must|avoid|do\s+not|don't)\b)`,
].join(''), 'iu')

/**
 * 判断记忆记录是否属于静默遵从类行为/风格/约束规则（模型遵循该规则往往与规则原文零词面重合，豁免被动 `hit_unadopted` 效用衰减）。
 * @param record - 待判定的记忆记录字段切片。
 * @returns 属于 `constraint`、`preference`、`style`、`feedback` 或 `convention` 行为约束规则时返回 `true`。
 */
export function isSilentComplianceBehavioralRecord(record: Pick<
  MemoryRecord,
  'kind' | 'reusableKind' | 'topic' | 'tags' | 'facets' | 'proceduralSkill' | 'text'
>): boolean {
  if (record.proceduralSkill !== undefined) return false
  if (record.kind === 'feedback' || record.kind === 'convention') return true
  if (record.kind !== undefined && NON_BEHAVIORAL_MEMORY_KINDS.has(record.kind)) return false
  if (record.reusableKind === 'constraint') return true
  if (record.topic !== undefined && SILENT_COMPLIANCE_META_RE.test(record.topic)) return true
  if (record.tags?.some(tag => SILENT_COMPLIANCE_META_RE.test(tag)) === true) return true
  if (record.facets?.some(facet => SILENT_COMPLIANCE_META_RE.test(facet)) === true) return true
  if (record.reusableKind !== undefined && record.reusableKind !== 'preference') return false
  return CONSTRAINT_RE.test(record.text) || PREFERENCE_RE.test(record.text) || SILENT_BEHAVIORAL_STYLE_RE.test(record.text)
}
