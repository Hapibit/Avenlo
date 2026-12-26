/** 直接写入与草稿暂存共享的 Memory 4.0 治理元数据计算、低信号噪声拦截、草稿构造与冲突分组标注辅助。 */

import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { memoryId, type MemoryDocument } from './durable.ts'
import { pickDefined } from './internal-helpers.ts'
import {
  buildConflictGroupId,
  evaluateMemoryValue,
  isLowSignalMemoryChatter,
} from './memory-governance.ts'
import { computeDraftEffectClosureHash } from './store-evolution.ts'
import type {
  MemoryDraft,
  MemoryId,
  MemoryProposal,
  MemoryRecord,
  MemoryScope,
} from './types.ts'

/** 为直接写入或草稿提案统一补全 `tier`、`reusableKind`、`valueScore` 基础治理元数据。 */
export function enrichProposalWithGovernanceValue(params: {
  readonly proposal: MemoryProposal
  readonly scope: MemoryScope
  readonly activeRecords: readonly MemoryRecord[]
  readonly ownerConfirmed: boolean
}): MemoryProposal {
  const { proposal, scope, activeRecords, ownerConfirmed } = params
  if (
    proposal.tier !== undefined
    && proposal.reusableKind !== undefined
    && proposal.valueScore !== undefined
  ) {
    return proposal
  }
  const assessment = evaluateMemoryValue(
    {
      text: proposal.text,
      category: proposal.category,
      scope,
      ...pickDefined({
        trustTier: proposal.trustTier,
        domain: proposal.domain,
        kind: proposal.kind,
        topic: proposal.topic,
        tier: proposal.tier,
        reusableKind: proposal.reusableKind,
        replaces: proposal.replaces,
        merge: proposal.merge,
        proceduralSkill: proposal.proceduralSkill,
      }),
    },
    activeRecords,
    { scope, explicitOwnerConfirmed: ownerConfirmed },
  )
  return {
    ...proposal,
    tier: proposal.tier ?? assessment.tier,
    reusableKind: proposal.reusableKind ?? assessment.reusableKind,
    valueScore: proposal.valueScore ?? assessment.score,
  }
}

/** 拦截未获显式用户确认或 Owner 授权的自动化低信号寒暄噪声写入。 */
export function assertNonOwnerNotLowSignalNoise(params: {
  readonly proposal: MemoryProposal
  readonly owner: boolean
  readonly confirmed: boolean
}): void {
  const { proposal, owner, confirmed } = params
  const isOwnerTrusted = owner || confirmed || proposal.source.kind === 'owner-ui' || proposal.trustTier === 'T0_OWNER'
  if (isOwnerTrusted) return
  if (isLowSignalMemoryChatter(proposal.text)) {
    throw new Error('memory: 低价值寒暄或无实义内容不值得写入长期记忆。')
  }
}

/** 为冲突草稿补全确定性 `conflictGroupId`，保证冲突分组可在持久化草稿与记录上稳定追踪。 */
export function resolveConflictGroupIdForDraft(params: {
  readonly draftId: MemoryId
  readonly existingGroupId?: string | undefined
  readonly draftReason?: MemoryDraft['draftReason'] | undefined
  readonly conflictPeerIds?: readonly MemoryId[] | undefined
  readonly replaces?: MemoryId | undefined
}): string | undefined {
  if (params.existingGroupId !== undefined) return params.existingGroupId
  const hasConflictContext = params.draftReason === 'conflict'
    || params.draftReason === 'concurrent-conflict'
    || params.draftReason === 'oscillation-frozen'
    || (params.conflictPeerIds !== undefined && params.conflictPeerIds.length > 0)
  if (!hasConflictContext) return undefined
  const peerId = params.conflictPeerIds?.[0] ?? params.replaces
  if (peerId === undefined) return undefined
  return buildConflictGroupId(params.draftId, peerId)
}

/** 构造待审记忆草稿并自动计算闭包哈希与冲突分组标识。 */
export function buildDraftRecord(
  document: MemoryDocument,
  proposal: MemoryProposal,
  scope: MemoryScope,
  closureTargets: readonly MemoryId[],
  extra?: {
    readonly draftReason?: MemoryDraft['draftReason'] | undefined
    readonly conflictPeerIds?: readonly MemoryId[] | undefined
  },
): MemoryDraft {
  const draftId = memoryId(randomUUID())
  const conflictGroupId = resolveConflictGroupIdForDraft({
    draftId,
    existingGroupId: proposal.conflictGroupId,
    draftReason: extra?.draftReason,
    conflictPeerIds: extra?.conflictPeerIds,
    replaces: proposal.replaces,
  })
  return {
    ...structuredClone(proposal),
    id: draftId,
    createdAt: new Date(Date.now()).toISOString(),
    ...(closureTargets.length > 0
      ? { effectClosureHash: computeDraftEffectClosureHash(document, proposal, scope, closureTargets) }
      : {}),
    ...pickDefined({
      ...(extra ?? {}),
      conflictGroupId,
    }),
  }
}

/** 追加待审草稿并为其关联的冲突对端记录同步落盘 `conflictGroupId`。 */
export function appendPendingDraftRecord(
  document: MemoryDocument,
  proposal: MemoryProposal,
  scope: MemoryScope,
  closureTargets: readonly MemoryId[],
  extra?: {
    readonly draftReason?: MemoryDraft['draftReason'] | undefined
    readonly conflictPeerIds?: readonly MemoryId[] | undefined
  },
  syncPeerConflictGroup = true,
): MemoryDraft {
  if (document.drafts.length >= 256) throw new Error('memory: pending draft limit reached')
  const draft = buildDraftRecord(document, proposal, scope, closureTargets, extra)
  if (syncPeerConflictGroup && draft.conflictGroupId !== undefined) {
    const peerIds = extra?.conflictPeerIds ?? (proposal.replaces !== undefined ? [proposal.replaces] : [])
    for (const peerId of peerIds) {
      const peer = document.records.find(r => r.id === peerId && r.status === 'active')
      if (peer !== undefined && peer.conflictGroupId === undefined) peer.conflictGroupId = draft.conflictGroupId
    }
  }
  document.drafts.push(draft)
  return draft
}
