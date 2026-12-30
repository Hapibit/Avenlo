/**
 * Memory 4.0 写门控集成规划（consolidateCues 入口）与文档级冲突仲裁应用。
 */
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { SessionId } from '@deepseek-ai/dsh-session'
import { memoryId } from './durable.ts'
import { audit, canonicalFact, includesPlan, sameFact } from './evolution.ts'
import { extractDeterministicSlotKey, normalizeFactSlotKey } from './slots.ts'
import {
  buildConflictGroupId,
  buildTemporalEvolveBounds,
  evaluateMemoryValue,
  resolveMemoryConflict,
  sameExactScope,
  shareScopeLineage,
} from './memory-governance.ts'
import type {
  ConflictArbitrationAction,
  MemoryCategory,
  MemoryDomain,
  MemoryEvolution,
  MemoryId,
  MemoryKind,
  MemoryRecord,
  MemoryScope,
  MemorySource,
  MemoryTrustTier,
  MemoryValueAssessment,
  ResolveConflictResult,
} from './types.ts'

/** consolidateCues 候选写门控规划结果（串联价值评分 × 惊奇度门控 × 冲突仲裁）。 */
export interface ConsolidationGatePlan {
  readonly action: 'discard_noise' | 'reinforce_existing' | 'commit' | 'stage_draft'
  readonly assessment: MemoryValueAssessment
  readonly surpriseScore: number
  readonly matchedRecordId?: MemoryId
  readonly replacesId?: MemoryId
  readonly occurredFrom?: string
  readonly conflictPeerIds?: readonly MemoryId[]
  readonly overrideDraftReason?: 'conflict'
  readonly conflictGroupId?: string
  readonly scopedCoexistPeerIds?: readonly MemoryId[]
  readonly prioritizeOrder: number
}

/**
 * 对后台抽取的候选记忆统一执行价值评分、惊奇度加权与 4 级冲突仲裁规划。
 * 当调用方显式指定 `hasExplicitTargets`（如传入 `replaces`）时，同样先经 `resolveMemoryConflict()` 仲裁，
 * 避免“有显式目标被迫降级草稿、无槽位写入反绕过自动取代”的倒挂现象。
 * @param params - 候选文本、分类、作用域、信任等级、显式目标标记与活跃记忆快照。
 * @returns 写门控规划结果（含提交/草稿动作、取代目标与冲突组信息）。
 */
export function planConsolidationCandidateGate(params: {
  readonly candidateText: string
  readonly category: MemoryCategory
  readonly scope: MemoryScope
  readonly trustTier: MemoryTrustTier
  readonly domain?: MemoryDomain
  readonly kind?: MemoryKind
  readonly topic?: string
  readonly hasExplicitTargets: boolean
  /** 可选显式传入的取代目标记忆 ID；提供时优先直接定位该目标进入 `resolveMemoryConflict()` 仲裁。 */
  readonly explicitReplacesId?: MemoryId | undefined
  readonly sensitive: boolean
  readonly activeRecords: readonly MemoryRecord[]
  readonly createdAtIso?: string
  /** 候选来自已核验真实用户直说会话原话（`session/reported/seqs>0`）时为 `true`，允许同槽 L1 演进。 */
  readonly verifiedOwnerUtterance?: boolean
  readonly sourceKind?: string
  /** 可选真实来源对象；提供时透传给冲突仲裁，避免合成占位来源。 */
  readonly source?: MemorySource
}): ConsolidationGatePlan {
  const assessment = evaluateMemoryValue(
    {
      text: params.candidateText,
      category: params.category,
      scope: params.scope,
      trustTier: params.trustTier,
      ...(params.domain ? { domain: params.domain } : {}),
      ...(params.kind ? { kind: params.kind } : {}),
      ...(params.topic ? { topic: params.topic } : {}),
      ...(params.sourceKind !== undefined ? { sourceKind: params.sourceKind } : {}),
    },
    params.activeRecords,
    { scope: params.scope },
  )
  const surprise = assessment.factors.surprise
  if (params.sensitive) {
    return {
      action: 'stage_draft',
      assessment,
      surpriseScore: surprise,
      prioritizeOrder: assessment.score + surprise * 0.5,
    }
  }
  if (!params.hasExplicitTargets && assessment.decision === 'discard_noise') {
    return { action: 'discard_noise', assessment, surpriseScore: surprise, prioritizeOrder: -1 }
  }
  if (!params.hasExplicitTargets && assessment.decision === 'reinforce_existing' && assessment.matchedRecordId !== undefined) {
    const matchedRec = params.activeRecords.find(r => r.id === assessment.matchedRecordId)
    if (matchedRec !== undefined && matchedRec.category === params.category && sameExactScope(matchedRec.scope, params.scope)) {
      return {
        action: 'reinforce_existing',
        assessment,
        surpriseScore: surprise,
        matchedRecordId: assessment.matchedRecordId,
        prioritizeOrder: assessment.score,
      }
    }
  }
  const nowIso = params.createdAtIso ?? new Date().toISOString()
  const domain: MemoryDomain = params.domain ?? (params.scope.kind === 'workspace' ? 'project' : 'daily')
  const candSlot = extractDeterministicSlotKey(params.candidateText, domain, params.kind)
  const candFactSlot = normalizeFactSlotKey(params.candidateText, {
    domain,
    ...(params.kind ? { kind: params.kind } : {}),
    ...(candSlot ? { slotKey: candSlot } : {}),
  })
  const scopedActive = params.activeRecords.filter(
    r => r.status === 'active' && r.category === params.category && shareScopeLineage(r.scope, params.scope),
  )
  const matchingPeers = scopedActive.filter((r) => {
    if (canonicalFact(r.text) === canonicalFact(params.candidateText)) return false
    if (candSlot !== undefined) {
      const slot = r.slotKey ?? extractDeterministicSlotKey(r.text, r.domain ?? domain, r.kind)
      if (slot === candSlot) return true
    }
    if (candFactSlot !== undefined) {
      const peerFactSlot = normalizeFactSlotKey(r.text, {
        domain: r.domain ?? domain,
        ...(r.kind ? { kind: r.kind } : {}),
        ...(r.slotKey ? { slotKey: r.slotKey } : {}),
      })
      if (peerFactSlot === candFactSlot) return true
    }
    return sameFact(params.candidateText, r) || includesPlan(params.candidateText, r)
  })
  const explicitTargetPeer = params.explicitReplacesId !== undefined
    ? params.activeRecords.find(r => r.id === params.explicitReplacesId && r.status === 'active')
    : undefined
  const conflictPeer = explicitTargetPeer
    ?? matchingPeers.find(r => sameExactScope(r.scope, params.scope))
    ?? matchingPeers[0]
  if (conflictPeer !== undefined) {
    const effectiveSlot = candSlot ?? candFactSlot
    const verifiedOwner = params.verifiedOwnerUtterance === true && params.trustTier !== 'T3_UNTRUSTED'
    const arbSource: MemorySource = params.source ?? {
      kind: 'session',
      sessionId: SessionId('consolidate'),
      seqs: verifiedOwner ? [1] : [],
      detail: 'consolidate',
      nature: verifiedOwner ? 'reported' : 'observed',
    }
    const arb = resolveMemoryConflict(
      {
        text: params.candidateText,
        scope: params.scope,
        source: arbSource,
        trustTier: params.trustTier,
        createdAt: nowIso,
        ...(effectiveSlot !== undefined ? { slotKey: effectiveSlot } : {}),
        domain,
        ...(params.kind ? { kind: params.kind } : {}),
        ...(params.topic ? { topic: params.topic } : {}),
      },
      conflictPeer,
      verifiedOwner ? { verifiedOwnerUtterance: true } : undefined,
    )
    const outerLineagePeerIds = matchingPeers
      .filter(peer => peer.id !== conflictPeer.id && !sameExactScope(peer.scope, params.scope))
      .map(peer => peer.id)
    if (arb.decision === 'auto_supersede_evolve') {
      return {
        action: 'commit',
        assessment,
        surpriseScore: surprise,
        replacesId: conflictPeer.id,
        occurredFrom: nowIso,
        ...(outerLineagePeerIds.length > 0 ? { scopedCoexistPeerIds: outerLineagePeerIds } : {}),
        prioritizeOrder: assessment.score + surprise,
      }
    }
    if (arb.decision === 'authority_override') {
      if (arb.evolutionPrimitive === 'correct') {
        return {
          action: 'commit',
          assessment,
          surpriseScore: surprise,
          replacesId: conflictPeer.id,
          ...(outerLineagePeerIds.length > 0 ? { scopedCoexistPeerIds: outerLineagePeerIds } : {}),
          prioritizeOrder: assessment.score + surprise,
        }
      }
      const conflictGroupId = conflictPeer.conflictGroupId ?? buildConflictGroupId(
        conflictPeer.id,
        memoryId(`cand:${candSlot ?? candFactSlot ?? canonicalFact(params.candidateText)}`),
      )
      return {
        action: 'stage_draft',
        assessment,
        surpriseScore: surprise,
        conflictPeerIds: [conflictPeer.id],
        overrideDraftReason: 'conflict',
        conflictGroupId,
        prioritizeOrder: assessment.score + surprise,
      }
    }
    if (arb.decision === 'scoped_coexist') {
      return {
        action: 'commit',
        assessment,
        surpriseScore: surprise,
        scopedCoexistPeerIds: [...new Set([conflictPeer.id, ...matchingPeers.map(peer => peer.id)])],
        prioritizeOrder: assessment.score + surprise,
      }
    }
    const conflictGroupId = conflictPeer.conflictGroupId ?? buildConflictGroupId(
      conflictPeer.id,
      memoryId(`cand:${candSlot ?? candFactSlot ?? canonicalFact(params.candidateText)}`),
    )
    return {
      action: 'stage_draft',
      assessment,
      surpriseScore: surprise,
      conflictPeerIds: [conflictPeer.id],
      overrideDraftReason: 'conflict',
      conflictGroupId,
      prioritizeOrder: assessment.score + surprise,
    }
  }
  if (params.hasExplicitTargets) {
    return {
      action: 'stage_draft',
      assessment,
      surpriseScore: surprise,
      overrideDraftReason: 'conflict',
      prioritizeOrder: assessment.score + surprise * 0.5,
    }
  }
  return {
    action: 'commit',
    assessment,
    surpriseScore: surprise,
    prioritizeOrder: assessment.score + surprise * 0.5,
  }
}

/**
 * 判断巩固写门控规划是否要求进入人工冲突审阅草稿，区分经 `resolveMemoryConflict()` 批准的演进取代与真歧义冲突。
 * @param params - 写门控规划、预处理目标、显式取代/合并目标及无效引用标志。
 * @returns 需要进入人工冲突审阅草稿时返回 `true`。
 */
export function requiresConsolidationConflictDraft(params: {
  readonly gate: ConsolidationGatePlan
  readonly preparedReplaces?: MemoryId | undefined
  readonly preparedMerge?: readonly MemoryId[] | undefined
  readonly explicitReplaces?: MemoryId | undefined
  readonly explicitMerge?: readonly MemoryId[] | undefined
  readonly hasInvalidRef: boolean
}): boolean {
  const { gate, preparedReplaces, preparedMerge, explicitReplaces, explicitMerge, hasInvalidRef } = params
  const targetMatchesGate = gate.replacesId !== undefined
    && preparedReplaces === gate.replacesId
    && (explicitReplaces === undefined || explicitReplaces === gate.replacesId)
  const autoEvolvedByGate = gate.action === 'commit'
    && gate.overrideDraftReason === undefined
    && targetMatchesGate
    && explicitMerge === undefined
    && !hasInvalidRef
  return (preparedReplaces !== undefined && !autoEvolvedByGate)
    || preparedMerge !== undefined
    || hasInvalidRef
    || gate.overrideDraftReason === 'conflict'
}

function applySupersededConflictClosure(
  records: MemoryRecord[],
  winner: MemoryRecord,
  loser: MemoryRecord,
  nowIso: string,
): MemoryRecord[] {
  loser.status = 'superseded'
  loser.supersededBy = winner.id
  loser.supersededAt = loser.supersededAt ?? nowIso
  loser.validTo = loser.validTo ?? nowIso
  loser.occurredTo = loser.occurredTo ?? nowIso
  delete loser.conflictGroupId
  delete winner.conflictGroupId

  const nextHistory = new Set<MemoryId>(winner.historyFrom ?? [])
  if (loser.id !== winner.id) nextHistory.add(loser.id)
  if (nextHistory.size > 0) winner.historyFrom = [...nextHistory]

  const byId = new Map<MemoryId, MemoryRecord>(records.map(row => [row.id, row]))
  const winnerDerived = new Set<MemoryId>(winner.derivedFrom ?? [])
  for (const upstreamId of loser.derivedFrom ?? []) {
    if (upstreamId === winner.id || upstreamId === loser.id) continue
    const upstream = byId.get(upstreamId)
    if (upstream?.status !== 'active') continue
    winnerDerived.add(upstreamId)
  }
  if (winnerDerived.size > 0) winner.derivedFrom = [...winnerDerived]

  const updated: MemoryRecord[] = [winner]
  for (const row of records) {
    if (row.status !== 'active' || row.id === winner.id || row.id === loser.id) continue
    if (row.derivedFrom === undefined || !row.derivedFrom.includes(loser.id)) continue
    if (winnerDerived.has(row.id) || row.factId === winner.factId) continue
    const nextDerived = new Set<MemoryId>()
    for (const parentId of row.derivedFrom) {
      nextDerived.add(parentId === loser.id ? winner.id : parentId)
    }
    row.derivedFrom = [...nextDerived]
    updated.push(row)
  }
  return updated
}

/**
 * 在持久文档上直接执行人类冲突仲裁动作（保留新版 / 保留旧版 / 标记演进共存），
 * 并在取代路径上原子传播 `derivedFrom` 依赖链接及将已取代 ID 追加至 `historyFrom`。
 * @param params - 持久文档记录列表、演化审计日志、冲突双方 ID、仲裁动作与时间戳。
 * @returns 仲裁回执、停用记录及更新记录列表。
 */
export function applyConflictResolutionInDocument(params: {
  readonly records: MemoryRecord[]
  readonly evolutions?: MemoryEvolution[]
  readonly olderId: MemoryId
  readonly newerId: MemoryId
  readonly action: ConflictArbitrationAction
  readonly nowIso?: string
}): {
  readonly result: ResolveConflictResult
  readonly retiredRecords: readonly MemoryRecord[]
  readonly updatedRecords: readonly MemoryRecord[]
} {
  const nowIso = params.nowIso ?? new Date().toISOString()
  const older = params.records.find(r => r.id === params.olderId)
  const newer = params.records.find(r => r.id === params.newerId)
  if (older === undefined || newer === undefined) {
    throw new Error('memory: conflict pair record not found')
  }
  if (older.status !== 'active' || newer.status !== 'active') {
    return {
      result: { action: params.action, keptIds: [], retiredIds: [] },
      retiredRecords: [],
      updatedRecords: [],
    }
  }
  const appendAudit = (
    before: readonly MemoryRecord[],
    after: readonly MemoryRecord[],
    summary: string,
  ): void => {
    if (params.evolutions === undefined) return
    audit(
      { format: 2, drafts: [], records: params.records, approvals: [], evolutions: params.evolutions, cautious: false },
      'replace',
      before,
      after,
      summary,
    )
  }
  if (params.action === 'keep_newer') {
    const beforeOld = structuredClone(older)
    const updatedRecords = applySupersededConflictClosure(params.records, newer, older, nowIso)
    appendAudit([beforeOld], [newer], `冲突仲裁保留新值：${newer.text.slice(0, 120)}`)
    return {
      result: { action: params.action, keptIds: [newer.id], retiredIds: [older.id], evolutionKind: 'supersede' },
      retiredRecords: [older],
      updatedRecords,
    }
  }
  if (params.action === 'keep_older') {
    const beforeNew = structuredClone(newer)
    const updatedRecords = applySupersededConflictClosure(params.records, older, newer, nowIso)
    appendAudit([beforeNew], [older], `冲突仲裁保留旧值：${older.text.slice(0, 120)}`)
    return {
      result: { action: params.action, keptIds: [older.id], retiredIds: [newer.id], evolutionKind: 'supersede' },
      retiredRecords: [newer],
      updatedRecords,
    }
  }
  const bounds = buildTemporalEvolveBounds(nowIso)
  older.occurredTo = older.occurredTo ?? bounds.oldPatch.occurredTo
  newer.occurredFrom = newer.occurredFrom ?? bounds.newPatch.occurredFrom
  delete older.conflictGroupId
  delete newer.conflictGroupId
  if (params.evolutions !== undefined) {
    params.evolutions.push({
      id: randomUUID(),
      at: nowIso,
      kind: 'replace',
      oldIds: [],
      newIds: [older.id, newer.id],
      summary: `冲突仲裁标记演变共存：${older.text.slice(0, 50)} -> ${newer.text.slice(0, 50)}`,
      before: [],
      guards: [],
    })
  }
  return {
    result: { action: params.action, keptIds: [older.id, newer.id], retiredIds: [], evolutionKind: 'coexist' },
    retiredRecords: [],
    updatedRecords: [older, newer],
  }
}
