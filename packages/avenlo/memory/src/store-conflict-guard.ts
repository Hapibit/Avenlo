/**
 * 记住写入（`applyRememberInDocument`）的锁内防越权与并发/震荡守卫：
 * - L2 权威层级否决（Authority Veto）：禁止低信任来源在无显式 Owner 确认时静默覆写更高信任层级活跃记忆；
 * - OCC/CAS 并发冲突弃权（Concurrent Conflict Abstain）；
 * - 双窗口槽位循环震荡熔断（Oscillation Freeze）。
 */
import type { MemoryDocument } from './durable.ts'
import { trustRankOf } from './internal-helpers.ts'
import { scopeKeyOf } from './ops-log.ts'
import { conflictsWith, isSessionSource, resolveComparableSlotKey } from './store-evolution.ts'
import { appendPendingDraftRecord } from './store-governance-write.ts'
import type { MemoryId, MemoryProposal, MemoryRecord, MemoryScope, MemoryView, MemoryWriteResult } from './types.ts'

/** 记住写入锁内守卫的输入参数。 */
export interface RememberWriteGuardParams {
  readonly document: MemoryDocument
  readonly input: MemoryProposal
  readonly proposal: MemoryProposal
  readonly scope: MemoryScope
  readonly view?: MemoryView | undefined
  readonly owner: boolean
  readonly confirmed: boolean
  readonly baseCommitSeq?: number | undefined
  readonly active: (id: MemoryId) => boolean
  readonly targets: readonly MemoryId[]
  readonly old: readonly MemoryRecord[]
  readonly overlap?: ((first: MemoryScope, second: MemoryScope) => boolean) | undefined
  readonly checkSlotOscillation?:
    | ((scopeKey: string, slotKey: string, nextText: string, prevText: string | undefined) => boolean)
    | undefined
}

/**
 * 依次执行 L2 权威层级否决、OCC 并发冲突弃权与槽位震荡熔断；
 * 任一守卫命中时将提案安全分流为待审草稿并返回 `MemoryWriteResult`，全部放行时返回 `undefined`。
 * @param params - 锁内文档、提案、演化目标与可选并发/震荡上下文。
 * @returns 命中守卫时返回 `{ state: 'draft', draft }`，否则返回 `undefined`。
 */
export function evaluateRememberWriteGuards(params: RememberWriteGuardParams): MemoryWriteResult | undefined {
  const {
    document, input, proposal, scope, view, owner, confirmed, baseCommitSeq,
    active, targets, old, overlap, checkSlotOscillation,
  } = params

  // 1) L2 权威层级否决（Authority Veto）：低信任提案未经显式 Owner 确认，绝不允许静默取代更高信任等级记忆。
  if (!owner && !confirmed && old.length > 0) {
    const incomingRank = trustRankOf(proposal)
    const higherTrustPeers = old.filter(row => incomingRank < trustRankOf(row))
    if (higherTrustPeers.length > 0) {
      const peerIds = higherTrustPeers.map(r => r.id)
      return {
        state: 'draft',
        draft: appendPendingDraftRecord(document, proposal, scope, [...new Set([...targets, ...peerIds])], {
          draftReason: 'conflict',
          conflictPeerIds: peerIds,
        }),
      }
    }
  }

  // 2) 锁内细粒度 OCC/CAS 并发冲突弃权（Abstain）
  if (!owner && baseCommitSeq !== undefined) {
    const peerPool = old.length > 0
      ? old
      : document.records.filter(row => active(row.id) && conflictsWith(row, proposal, scope, view, overlap))
    const concurrentPeers = peerPool.filter(row =>
      row.serialNo !== undefined
      && row.serialNo > baseCommitSeq
      && (!isSessionSource(row.source) || !isSessionSource(input.source) || row.source.sessionId !== input.source.sessionId)
      && trustRankOf(proposal) <= trustRankOf(row),
    )
    if (concurrentPeers.length > 0) {
      const peerIds = concurrentPeers.map(r => r.id)
      return {
        state: 'draft',
        draft: appendPendingDraftRecord(document, proposal, scope, [...new Set([...targets, ...peerIds])], {
          draftReason: 'concurrent-conflict',
          conflictPeerIds: peerIds,
        }),
      }
    }
  }

  // 3) 双窗口循环震荡熔断
  const resolvedSlot = resolveComparableSlotKey({
    text: proposal.text,
    domain: proposal.domain,
    kind: proposal.kind,
    slotKey: proposal.slotKey,
    scope,
    source: proposal.source,
  })
  if (!owner && resolvedSlot !== undefined && old.length > 0 && checkSlotOscillation !== undefined) {
    const oscillating = checkSlotOscillation(
      scopeKeyOf(scope),
      resolvedSlot,
      proposal.text,
      old[0]?.text,
    )
    if (oscillating) {
      const peerIds = old.map(r => r.id)
      return {
        state: 'draft',
        draft: appendPendingDraftRecord(document, proposal, scope, peerIds, {
          draftReason: 'oscillation-frozen',
          conflictPeerIds: peerIds,
        }),
      }
    }
  }

  return undefined
}
