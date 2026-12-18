/**
 * Memory 4.0 写门控集成规划（consolidateCues 入口）与文档级冲突仲裁应用。
 */
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { SessionId } from '@deepseek-ai/dsh-session'
import { memoryId } from './durable.ts'
import { audit, canonicalFact, includesPlan, sameFact } from './evolution.ts'
import { extractDeterministicSlotKey } from './fsrs.ts'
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

/** 对后台抽取的候选记忆统一执行价值评分、惊奇度加权与 4 级冲突仲裁规划。 */
export function planConsolidationCandidateGate(params: {
  readonly candidateText: string
  readonly category: MemoryCategory
  readonly scope: MemoryScope
  readonly trustTier: MemoryTrustTier
  readonly domain?: MemoryDomain
  readonly kind?: MemoryKind
  readonly topic?: string
  readonly hasExplicitTargets: boolean
  readonly sensitive: boolean
  readonly activeRecords: readonly MemoryRecord[]
  readonly createdAtIso?: string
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
    },
    params.activeRecords,
    { scope: params.scope },
  )
  const surprise = assessment.factors.surprise
  if (params.hasExplicitTargets || params.sensitive) {
    return {
      action: 'stage_draft',
      assessment,
      surpriseScore: surprise,
      prioritizeOrder: assessment.score + surprise * 0.5,
    }
  }
  if (assessment.decision === 'discard_noise') {
    return { action: 'discard_noise', assessment, surpriseScore: surprise, prioritizeOrder: -1 }
  }
  if (assessment.decision === 'reinforce_existing' && assessment.matchedRecordId !== undefined) {
    return {
      action: 'reinforce_existing',
      assessment,
      surpriseScore: surprise,
      matchedRecordId: assessment.matchedRecordId,
      prioritizeOrder: assessment.score,
    }
  }
  const nowIso = params.createdAtIso ?? new Date().toISOString()
  const domain: MemoryDomain = params.domain ?? (params.scope.kind === 'workspace' ? 'project' : 'daily')
  const candSlot = extractDeterministicSlotKey(params.candidateText, domain, params.kind)
  const scopedActive = params.activeRecords.filter(
    r => r.status === 'active' && r.category === params.category && shareScopeLineage(r.scope, params.scope),
  )
  const matchingPeers = scopedActive.filter((r) => {
    if (canonicalFact(r.text) === canonicalFact(params.candidateText)) return false
    if (candSlot !== undefined) {
      const slot = r.slotKey ?? extractDeterministicSlotKey(r.text, r.domain ?? domain, r.kind)
      if (slot === candSlot) return true
    }
    return sameFact(params.candidateText, r) || includesPlan(params.candidateText, r)
  })
  const conflictPeer = matchingPeers.find(r => sameExactScope(r.scope, params.scope)) ?? matchingPeers[0]
  if (conflictPeer !== undefined) {
    const arb = resolveMemoryConflict(
      {
        text: params.candidateText,
        scope: params.scope,
        source: { kind: 'session', sessionId: SessionId('consolidate'), seqs: [1], detail: 'consolidate', nature: 'reported' },
        trustTier: params.trustTier,
        createdAt: nowIso,
        ...(candSlot ? { slotKey: candSlot } : {}),
        domain,
        ...(params.kind ? { kind: params.kind } : {}),
        ...(params.topic ? { topic: params.topic } : {}),
      },
      conflictPeer,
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
        memoryId(`cand:${candSlot ?? canonicalFact(params.candidateText)}`),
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
        scopedCoexistPeerIds: matchingPeers.map(peer => peer.id),
        prioritizeOrder: assessment.score + surprise,
      }
    }
    const conflictGroupId = conflictPeer.conflictGroupId ?? buildConflictGroupId(
      conflictPeer.id,
      memoryId(`cand:${candSlot ?? canonicalFact(params.candidateText)}`),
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
  return {
    action: 'commit',
    assessment,
    surpriseScore: surprise,
    prioritizeOrder: assessment.score + surprise * 0.5,
  }
}

/** 判断巩固写门控规划是否要求进入人工冲突审阅草稿，区分高置信自动演进与真歧义冲突。 */
export function requiresConsolidationConflictDraft(params: {
  readonly gate: ConsolidationGatePlan
  readonly preparedReplaces?: MemoryId | undefined
  readonly preparedMerge?: readonly MemoryId[] | undefined
  readonly explicitReplaces?: MemoryId | undefined
  readonly explicitMerge?: readonly MemoryId[] | undefined
  readonly hasInvalidRef: boolean
}): boolean {
  const { gate, preparedReplaces, preparedMerge, explicitReplaces, explicitMerge, hasInvalidRef } = params
  const autoEvolvedByGate = gate.replacesId !== undefined
    && gate.overrideDraftReason === undefined
    && explicitReplaces === undefined
    && explicitMerge === undefined
    && !hasInvalidRef
    && preparedReplaces === gate.replacesId
  return (preparedReplaces !== undefined && !autoEvolvedByGate)
    || preparedMerge !== undefined
    || hasInvalidRef
    || gate.overrideDraftReason === 'conflict'
}

/** 在持久文档上直接执行人类冲突仲裁动作（保留新版 / 保留旧版 / 标记演进共存）。 */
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
    older.status = 'superseded'
    older.supersededBy = newer.id
    older.supersededAt = older.supersededAt ?? nowIso
    older.validTo = older.validTo ?? nowIso
    older.occurredTo = older.occurredTo ?? nowIso
    delete older.conflictGroupId
    delete newer.conflictGroupId
    appendAudit([beforeOld], [newer], `冲突仲裁保留新值：${newer.text.slice(0, 120)}`)
    return {
      result: { action: params.action, keptIds: [newer.id], retiredIds: [older.id], evolutionKind: 'supersede' },
      retiredRecords: [older],
      updatedRecords: [newer],
    }
  }
  if (params.action === 'keep_older') {
    const beforeNew = structuredClone(newer)
    newer.status = 'superseded'
    newer.supersededBy = older.id
    newer.supersededAt = newer.supersededAt ?? nowIso
    newer.validTo = newer.validTo ?? nowIso
    newer.occurredTo = newer.occurredTo ?? nowIso
    delete older.conflictGroupId
    delete newer.conflictGroupId
    appendAudit([beforeNew], [older], `冲突仲裁保留旧值：${older.text.slice(0, 120)}`)
    return {
      result: { action: params.action, keptIds: [older.id], retiredIds: [newer.id], evolutionKind: 'supersede' },
      retiredRecords: [newer],
      updatedRecords: [older],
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
