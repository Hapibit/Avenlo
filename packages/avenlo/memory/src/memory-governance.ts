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
import { extractEntityKeys, normalizeFactSlotKey } from './fsrs.ts'
import { pickDefined, trustRankOf } from './internal-helpers.ts'
import { classifyReusableKind, evaluateMemoryAdmission, isSycophanticFiller } from './memory-admission.ts'
import { computeFadeMemStrength } from './surprise-fade.ts'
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
} from './types.ts'

export { classifyReusableKind }

const TEMPORAL_EVOLVE_RE = new RegExp([
  String.raw`(?:(?:现在|目前|已经?|最近)?(?:改(?:用|为|成)|搬(?:去|到)|迁(?:移)?(?:到|往)|换(?:成|用|到))|`,
  String.raw`不再.+改|改(?:用|为|成).+不再|从.+(?:换(?:成|到|用)|迁(?:移)?(?:到|往)|搬(?:去|到)|改(?:用|为|成))|`,
  String.raw`previously|used\s+to|switched\s+(?:from|to)|moved\s+(?:from|to)|migrated\s+(?:from|to)|now\s+(?:using|live|living|in))`,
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
  readonly sourceKind?: string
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

/** 判断文本是否为无持久价值的纯寒暄/应答闲聊噪声（委托唯一真相源 `isSycophanticFiller`）。 */
export function isLowSignalMemoryChatter(text: string): boolean {
  return isSycophanticFiller(text)
}

/** 根据候选与已有活跃记忆执行 4 维价值评分，委托统一 A-MAC 准入门控返回精确写入决策。 */
export function evaluateMemoryValue(
  candidate: MemoryValueCandidateInput,
  existingRecords: readonly MemoryRecord[],
  options: { readonly scope?: MemoryScope; readonly explicitOwnerConfirmed?: boolean } = {},
): MemoryValueAssessment {
  const admission = evaluateMemoryAdmission(candidate, existingRecords, options)
  const decision: MemoryValueDecision = admission.decision === 'admit_long_term'
    ? 'commit_long_term'
    : admission.decision
  const matched = admission.matchedRecordId !== undefined
    ? existingRecords.find(rec => rec.id === admission.matchedRecordId)
    : undefined
  const tier: MemoryTier = decision === 'reinforce_existing' && matched !== undefined
    ? computeEffectiveTier(matched)
    : admission.tier
  let reason: string
  switch (decision) {
    case 'discard_noise': reason = '低价值纯寒暄/应答噪声，拦截不入库'; break
    case 'reinforce_existing': reason = '命中高相似已有记忆，强化复用计数并避免重复冗余写入'; break
    case 'commit_long_term': reason = `高价值${admission.reusableKind}资产（分值 ${admission.score}），直接写入长期语义层`; break
    case 'stage_short_term': reason = `中价值短期/会话态记忆（分值 ${admission.score}），进入短期工作池待复用验证`; break
  }
  return {
    score: admission.score,
    tier,
    reusableKind: admission.reusableKind,
    decision,
    ...pickDefined({ matchedRecordId: admission.matchedRecordId }),
    factors: admission.factors,
    reason,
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

/** 计算短期记忆的加速衰退强度及超过闲置窗口的可清理候选 ID 列表（零命中按 `maxIdleDays`，单次未晋升按 `maxIdleDays * 2`）。 */
export function selectExpiredShortTermIds(
  records: readonly MemoryRecord[],
  nowMs: number = Date.now(),
  options: { readonly maxIdleDays?: number; readonly pinnedIds?: ReadonlySet<MemoryId> } = {},
): readonly MemoryId[] {
  const maxIdleDays = Math.max(1, options.maxIdleDays ?? 14)
  const singleUseMaxIdleDays = maxIdleDays * 2
  const expired: MemoryId[] = []
  for (const rec of records) {
    if (rec.status !== 'active') continue
    if (options.pinnedIds?.has(rec.id)) continue
    if (rec.trustTier === 'T0_OWNER') continue
    if (computeEffectiveTier(rec) !== 'short_term') continue
    const effectiveReuse = Math.max(rec.reuseCount ?? 0, rec.useCount)
    if (effectiveReuse >= SHORT_TERM_PROMOTION_REUSE_THRESHOLD) continue
    const anchorMs = Date.parse(rec.lastUsedAt || rec.createdAt)
    const idleDays = Number.isFinite(anchorMs) ? Math.max(0, (nowMs - anchorMs) / 86_400_000) : 0
    if (effectiveReuse > 0) {
      if (idleDays >= singleUseMaxIdleDays) {
        expired.push(rec.id)
      }
      continue
    }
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
  context: {
    readonly hasExplicitTemporalEvolution?: boolean
    readonly ownerConfirmed?: boolean
    readonly verifiedOwnerUtterance?: boolean
  } = {},
): ConflictArbitrationResult {
  const incomingText = incoming.text
  const existingText = existing.text
  const incomingEntities = new Set(extractEntityKeys({ text: incomingText, ...(incoming.topic ? { topic: incoming.topic } : {}) }))
  const existingEntities = new Set(extractEntityKeys({ text: existingText, ...(existing.topic ? { topic: existing.topic } : {}) }))
  let sharedEntityCount = 0
  for (const key of incomingEntities) if (existingEntities.has(key)) sharedEntityCount += 1

  const incomingDomain: MemoryDomain = incoming.domain ?? (incoming.scope.kind === 'workspace' ? 'project' : 'daily')
  const existingDomain: MemoryDomain = existing.domain ?? (existing.scope.kind === 'workspace' ? 'project' : 'daily')
  const incomingSlot = normalizeFactSlotKey(incomingText, {
    domain: incomingDomain,
    ...pickDefined({ kind: incoming.kind, slotKey: incoming.slotKey }),
  })
  const existingSlot = normalizeFactSlotKey(existingText, {
    domain: existingDomain,
    ...pickDefined({ kind: existing.kind, slotKey: existing.slotKey }),
  })
  const sameSlot = incomingSlot !== undefined && existingSlot !== undefined && incomingSlot === existingSlot
  const temporalCue = context.hasExplicitTemporalEvolution === true || TEMPORAL_EVOLVE_RE.test(incomingText)

  // Verified direct owner-utterance L1 exemption: when background consolidation extracts an explicit
  // temporal slot shift directly from a verified session user/message seq (non-T3_UNTRUSTED), allow
  // L1 temporal evolution on the same slot instead of trapping T2_CONSOLIDATED < T0_OWNER in pending drafts.
  const isVerifiedSessionReported = (incoming.source.kind === undefined || incoming.source.kind === 'session')
    && incoming.source.nature === 'reported'
    && incoming.source.seqs.length > 0
  if (
    context.verifiedOwnerUtterance === true
    && incoming.trustTier !== 'T3_UNTRUSTED'
    && isVerifiedSessionReported
    && sameExactScope(incoming.scope, existing.scope)
    && sameSlot
    && temporalCue
    && canonicalFact(incomingText) !== canonicalFact(existingText)
  ) {
    return {
      level: 1,
      decision: 'auto_supersede_evolve',
      reason: '同域时间演进冲突：已核验用户直说原话触发同槽状态演进，自动闭合旧事实时间轴并将新版推进为现状',
      evolutionPrimitive: 'evolve',
      triggerRipple: true,
    }
  }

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
const SILENT_COMPLIANCE_META_RE = /\b(?:feedback|style|constraint|convention)\b|(?:风格|规范|约定|约束|忌口)/iu
const SILENT_RESPONSE_STYLE_RE = /(?:(?:回答|回复|输出)(?:风格|语气|口吻|格式|排版)|(?:response|reply|output)\s+(?:style|tone|format))/iu

/**
 * 判断记忆记录是否属于静默遵从类行为/风格/约束规则（收窄豁免面至 `feedback`、`convention`、`constraint` 与显式风格元数据，
 * 不再因 `中文`/`默认`/`prefer` 等宽泛词面误免疫普通事实）。
 * @param record - 待判定的记忆记录字段切片。
 * @returns 属于显式行为/风格/约束规则时返回 `true`。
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
  if (record.reusableKind === 'preference') return SILENT_RESPONSE_STYLE_RE.test(record.text)
  return false
}
