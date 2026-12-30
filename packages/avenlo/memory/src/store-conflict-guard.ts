/**
 * 记住写入（`applyRememberInDocument`）的锁内防越权与并发/震荡守卫：
 * - L2 权威层级否决（Authority Veto）：禁止低信任来源在无显式 Owner 确认时静默覆写更高信任层级活跃记忆；
 * - OCC/CAS 并发冲突弃权（Concurrent Conflict Abstain）；
 * - 双窗口槽位循环震荡熔断（Oscillation Freeze）。
 */
import type { MemoryDocument } from './durable.ts'
import { pickDefined, trustRankOf } from './internal-helpers.ts'
import { resolveMemoryConflict } from './memory-governance.ts'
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
  /** 候选锚定到已核验真实用户直说会话原话时为 `true`，允许同槽同域显式 L1 演进豁免 L2 低权否决。 */
  readonly verifiedOwnerUtterance?: boolean | undefined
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
    document, input, proposal, scope, view, owner, confirmed, verifiedOwnerUtterance, baseCommitSeq,
    active, targets, old, overlap, checkSlotOscillation,
  } = params

  // 1) L2 权威层级否决（Authority Veto）：低信任提案未经显式 Owner 确认，绝不允许静默取代更高信任等级记忆。
  // 例外：来自已核验真实用户直说会话原话（session/reported/seqs>0、非 T3_UNTRUSTED）的同槽同域显式 L1 时间演进允许自动演进。
  if (!owner && !confirmed && old.length > 0) {
    const incomingRank = trustRankOf(proposal)
    const nowIso = proposal.occurredFrom ?? new Date().toISOString()
    const higherTrustPeers = old.filter((row) => {
      if (incomingRank >= trustRankOf(row)) return false
      if (
        verifiedOwnerUtterance === true
        && proposal.trustTier !== 'T3_UNTRUSTED'
        && isSessionSource(proposal.source)
        && proposal.source.nature === 'reported'
        && proposal.source.seqs.length > 0
      ) {
        const arb = resolveMemoryConflict(
          {
            text: proposal.text,
            scope,
            source: proposal.source,
            createdAt: nowIso,
            ...pickDefined({
              trustTier: proposal.trustTier,
              slotKey: proposal.slotKey,
              domain: proposal.domain,
              kind: proposal.kind,
              occurredFrom: proposal.occurredFrom,
              topic: proposal.topic,
            }),
          },
          row,
          { verifiedOwnerUtterance: true },
        )
        if (arb.level === 1 && arb.decision === 'auto_supersede_evolve') return false
      }
      return true
    })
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
