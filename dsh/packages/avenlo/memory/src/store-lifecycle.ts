/** 记忆存储的确定性文档级变更与治理引擎：写入、撤销/撤回、因果闭包回滚、原子迁移、FSRS 复测、Owner 命令规划与子代理 Lead-Gate 结算规划。 */
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { consolidateEpisodicCluster } from './associative-consolidation.ts'
import { refuseDeniedWrite } from './authority.ts'
import { assertSafeWorkspaceMetadataPaths, extractAnchoredWorkspacePaths } from './code-grounding.ts'
import { inferMemoryMetadata } from './confirmation-policy.ts'
import { hasEquivalentPendingMergeDraft, runDreamHygieneStaging } from './dream-hygiene.ts'
import { memoryId, parseScope, type MemoryDocument, type RecentDocument } from './durable.ts'
import { computeEpisodicEntityKeyHashes, type EpisodicTombstonePurgeCriteria } from './episodic-timeline.ts'
import { audit, canonicalFact, contentRevision, isExplicitPromiseText, needsSensitiveConfirmation, refuseSecrets, sameFact, visible as inScope } from './evolution.ts'
import { advanceFsrsState, classifyTransferability, createInitialFsrsState, extractDeterministicSlotKey, isFsrsTrackedStudyRecord } from './fsrs.ts'
import type { MemoryIdleScheduler } from './idle-scheduler.ts'
import { errorMessage, newerIsoTimestamp, pickDefined, trustRankOf } from './internal-helpers.ts'
export { newerIsoTimestamp, trustRankOf }
import { computeBodySha256, computeCardRelativePath } from './memory-cards.ts'
import { computeVersionCausalClosure, scopeKeyOf } from './ops-log.ts'
import type { SubagentProposalRecord } from './runtime-db.ts'
import { copies, sameSource } from './store-context.ts'
import {
  applyEvolution, boundedText, closureRootsOf, computeDraftEffectClosureHash, conflictsWith, effectiveRecordDomain,
  hasExpiredActiveRecord, invalidate, isSessionSource, requireFound, resolveEvolution, sameObservedEvent, uniqueIds, validateReferences,
} from './store-evolution.ts'
import { appendPendingDraftRecord, assertNonOwnerNotLowSignalNoise, buildDraftRecord, enrichProposalWithGovernanceValue } from './store-governance-write.ts'
import type { DualDocCommitPlan } from './store-persistence.ts'
import { validateProposalMetadataFields, validateProposalWriteInputs } from './store-policy.ts'
import { sanitizeEvidenceRefs } from './subagent-bridge.ts'
import type {
  MemoryCategory, MemoryDecision, MemoryDomain, MemoryDraft, MemoryHealthReport, MemoryId, MemoryKind, MemoryMastery,
  MemoryOwnerCommand, MemoryOwnerPlan, MemoryOwnerResult, MemoryProposal, MemoryRecord, MemoryRevertResult, MemoryReview,
  MemoryScope, MemorySource, MemoryView, MemoryWriteResult, RecentNote,
} from './types.ts'
import { factDependency, forgetAffected, memoryValidity } from './validity.ts'
import { captureWriteGateSnapshot, WriteGateStaleError, type WriteGateSnapshot } from './write-gate.ts'

/** 原子迁移或复核恢复的可选更新载荷。 */
export interface MoveOrPromoteUpdate {
  readonly domain?: MemoryDomain | undefined
  readonly kind?: MemoryKind | undefined
  readonly topic?: string | undefined
  readonly mastery?: MemoryMastery | undefined
  readonly scope?: MemoryScope | undefined
  readonly text?: string | undefined
}

/** 版本级因果闭包回滚的文档变更结果。 */
export interface CausalRollbackOutcome {
  readonly restored: MemoryRecord[]
  readonly contaminatedIds: readonly MemoryId[]
  readonly needsReverifyIds: readonly MemoryId[]
}

/** 单次写撤回在文档内执行后的结构化结果。 */
export interface RevertWriteOutcome {
  readonly result: MemoryRevertResult
  readonly invalidatedVectorIds: Set<string>
  readonly nextRecentNotes: RecentNote[]
}

/** Owner 预览命令在克隆文档上执行后的规划结果。 */
export interface PreparedOwnerCommandOutcome {
  readonly next: MemoryDocument
  readonly result: MemoryOwnerResult
  readonly before: MemoryRecord[]
  readonly after: MemoryProposal[]
  readonly requiresConfirmation: boolean
  readonly validateRelations: () => void
}

/** 子代理 Lead-Gate 结算规划中的单个去重提案条目。 */
export interface SubagentSettlementEntry {
  readonly proposal: MemoryProposal
  readonly sourceText: string
  readonly baseCommitSeq: number
  readonly proposalIds: readonly string[]
  readonly requiresReview: boolean
  readonly isSiblingConflict: boolean
  readonly draftReason?: MemoryDraft['draftReason']
}

/** 子代理 Lead-Gate 结算规划结果。 */
export interface SubagentSettlementPlan {
  readonly rejectedIds: readonly string[]
  readonly entries: readonly SubagentSettlementEntry[]
}

type ScopeContainmentReason = 'global-from-narrow' | 'session-to-workspace' | 'cross-boundary'

function scopeContainmentViolation(
  outer: MemoryScope,
  inner: MemoryScope,
  sessionInWorkspace: (
    sessionScope: Extract<MemoryScope, { kind: 'session' }>,
    wsScope: Extract<MemoryScope, { kind: 'workspace' }>,
  ) => boolean,
): ScopeContainmentReason | undefined {
  if (outer.kind === 'global' && inner.kind !== 'global') return 'global-from-narrow'
  if (outer.kind === 'workspace' && inner.kind === 'session') return 'session-to-workspace'
  if (
    (outer.kind === 'workspace' && inner.kind === 'workspace' && inner.workspaceId !== outer.workspaceId)
    || (outer.kind === 'session' && inner.kind === 'session' && inner.sessionId !== outer.sessionId)
    || (outer.kind === 'session' && inner.kind === 'workspace' && !sessionInWorkspace(outer, inner))
  ) {
    return 'cross-boundary'
  }
  return undefined
}

/**
 * 剥离文档中所有记录的易变使用统计字段，用于比对内容级快照是否发生实质变化。
 * @param document - 待规范化的记忆文档。
 * @returns 记录已替换为 `contentRevision` 的文档视图对象。
 */
function stripUsage(document: MemoryDocument): Omit<MemoryDocument, 'records'> & {
  readonly records: ReturnType<typeof contentRevision>[]
} {
  return {
    ...document,
    records: document.records.map(row => contentRevision(row)),
  }
}

/**
 * 生成记忆记录的确定性内容修订指纹（按键排序 JSON 序列化，供向量缓存增量失效判断）。
 * @param record - 待计算修订指纹的记忆记录。
 * @returns 确定性的 JSON 指纹字符串。
 */
export function semanticRevision(record: MemoryRecord): string {
  return JSON.stringify(contentRevision(record), (_key, value: unknown) =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([first], [second]) => first.localeCompare(second)))
      : value)
}

/**
 * 合并磁盘与内存中的记忆使用计数，保留单调最大值。
 * @param next - 即将落盘的目标记忆文档（会被原地更新）。
 * @param current - 磁盘上最新读取的记忆文档快照。
 * @returns 合并使用计数后的目标记忆文档。
 */
export function mergeUsage(next: MemoryDocument, current: MemoryDocument): MemoryDocument {
  const currentById = new Map(current.records.map(row => [row.id, row]))
  for (const row of next.records) {
    const disk = currentById.get(row.id)
    if (disk === undefined) continue
    row.useCount = Math.max(row.useCount, disk.useCount)
    row.lastUsedAt = newerIsoTimestamp(row.lastUsedAt, disk.lastUsedAt)
  }
  return next
}

/** 结算文档内所有已到期的 active 记忆及其派生依赖，并写入 `expire` 演化审计记录。 */
export function settleExpiredRecords(document: MemoryDocument, now = Date.now()): Set<MemoryId> {
  const settled = new Set<MemoryId>()
  if (!hasExpiredActiveRecord(document, now)) return settled
  for (const row of document.records) {
    if (row.status !== 'active' || row.expiresAt === undefined || Date.parse(row.expiresAt) > now) continue
    const depends = factDependency(document, row.factId)
    const affected = document.records.filter(record => record.status === 'active' && depends(record.id))
    if (affected.length === 0) continue
    const before = structuredClone([row, ...affected.filter(record => record.id !== row.id)])
    for (const record of affected) {
      record.status = record.factId === row.factId ? 'expired' : 'invalidated'
      if (record.factId !== row.factId) record.invalidatedBy = row.id
      settled.add(record.id)
    }
    audit(document, 'expire', before, [], `到期降为历史：${row.text}`)
  }
  return settled
}

function findLastUndoableEvo(
  evolutions: readonly MemoryDocument['evolutions'][number][],
  predicate: (evo: MemoryDocument['evolutions'][number]) => boolean,
): MemoryDocument['evolutions'][number] | undefined {
  return evolutions.findLast(
    evo => evo.kind !== 'undo' && !evolutions.some(c => c.undoOf === evo.id) && predicate(evo),
  )
}

function attachExtractedAnchoredPaths(proposal: MemoryProposal, scope: MemoryScope, workspaceRoot?: string): MemoryProposal {
  const effectiveDomain = proposal.domain ?? effectiveRecordDomain({
    domain: proposal.domain, text: proposal.text, scope, source: proposal.source,
  })
  const effectiveKind = proposal.kind ?? inferMemoryMetadata({
    text: proposal.text, category: proposal.category, scopeKind: scope.kind,
    detail: proposal.source.detail, domain: effectiveDomain,
  }).kind
  const anchoredPaths = extractAnchoredWorkspacePaths({
    text: proposal.text, anchoredPaths: proposal.anchoredPaths, globs: proposal.globs,
    artifactRef: proposal.artifactRef, domain: effectiveDomain, kind: effectiveKind, workspaceRoot,
  })
  if (anchoredPaths.length > 0) return { ...proposal, anchoredPaths }
  if (proposal.anchoredPaths === undefined) return proposal
  const { anchoredPaths: _omitted, ...rest } = proposal
  return rest
}

function checkSafeWorkspacePaths(
  item: {
    readonly anchoredPaths?: readonly string[] | undefined
    readonly globs?: readonly string[] | undefined
    readonly artifactRef?: string | undefined
  },
  workspaceRoot: string | undefined,
): void {
  assertSafeWorkspaceMetadataPaths({ anchoredPaths: item.anchoredPaths, globs: item.globs, artifactRef: item.artifactRef }, workspaceRoot)
}

/** 在持锁文档上执行 `remember` 写入逻辑：包含到期结算、去重计数、OCC 弃权、震荡熔断与草稿分流。 */
export function applyRememberInDocument(params: {
  readonly document: MemoryDocument
  readonly input: MemoryProposal
  readonly scope: MemoryScope
  readonly resolvedView?: MemoryView | undefined
  readonly workspaceRoot?: string | undefined
  readonly options: {
    readonly confirmed?: boolean | undefined
    readonly approval?: string | undefined
    readonly expectedTargets?: readonly MemoryId[] | undefined
    readonly baseCommitSeq?: number | undefined
    readonly allowCoexistIds?: readonly MemoryId[] | undefined
  }
  readonly owner?: boolean | undefined
  readonly overlap?: ((first: MemoryScope, second: MemoryScope) => boolean) | undefined
  readonly effectiveUseCountOf: (record: MemoryRecord) => number
  readonly effectiveLastUsedAtOf: (record: MemoryRecord) => string
  readonly checkSlotOscillation?:
    | ((scopeKey: string, slotKey: string, nextText: string, prevText: string | undefined) => boolean)
    | undefined
}): MemoryWriteResult {
  const {
    document, input, scope, resolvedView: view, workspaceRoot, options,
    owner = false, overlap, effectiveUseCountOf, effectiveLastUsedAtOf, checkSlotOscillation,
  } = params
  if (!owner && !inScope(scope, view)) throw new Error('memory: 提交时 scope 已不属于当前可见工作区。')
  assertNonOwnerNotLowSignalNoise({ proposal: input, owner, confirmed: options.confirmed === true })
  checkSafeWorkspacePaths(input, workspaceRoot)
  settleExpiredRecords(document)
  const active = memoryValidity(document)
  const candidates = document.records.filter(row =>
    active(row.id) && (owner || inScope(row.scope, view)) && row.category === input.category)
  const resolvedBase = attachExtractedAnchoredPaths(resolveEvolution(document, input, scope, view, owner), scope, workspaceRoot)
  const proposal = enrichProposalWithGovernanceValue({
    proposal: resolvedBase,
    scope,
    activeRecords: candidates,
    ownerConfirmed: owner || options.confirmed === true || input.source.kind === 'owner-ui',
  })
  const targets = proposal.merge !== undefined ? uniqueIds(proposal.merge) : proposal.replaces === undefined ? [] : [proposal.replaces]
  if (options.expectedTargets !== undefined && !isDeepStrictEqual(targets, options.expectedTargets)) throw new Error('memory: 演化目标已变化，请重新确认。')
  if (input.merge !== undefined && (targets.length < 2 || input.replaces !== undefined)) throw new Error('memory: merge 需要至少两个目标，不能同时 replaces。')
  const old = targets.map((id) => {
    const row = document.records.find(record => record.id === id)
    if (row === undefined || !active(id) || (!owner && !inScope(row.scope, view))) throw new Error('memory: 目标不再有效或当前不可见。')
    if (row.category !== input.category) throw new Error('memory: 跨分类覆写被拒绝，目标与新提案的 category 必须一致。')
    return row
  })
  if (scope.kind === 'global' && old.some(row => row.scope.kind !== 'global') && !options.confirmed) throw new Error('memory: scope 升为 global 必须取得用户确认。')
  if (needsSensitiveConfirmation(input.text, input.source.detail) && !options.confirmed) throw new Error('memory: 敏感内容必须先取得用户确认。')
  for (const id of input.derivedFrom ?? []) {
    const parent = document.records.find(row => row.id === id)
    if (parent === undefined || !active(id) || (!owner && !inScope(parent.scope, view))) throw new Error('memory: 派生目标不可见或无效。')
    if (scope.kind === 'global' && parent.scope.kind !== 'global' && !options.confirmed) throw new Error('memory: 派生内容提升 scope 必须确认。')
    if (scope.kind === 'workspace' && parent.scope.kind === 'session') throw new Error('memory: session 派生不能扩散到 workspace。')
  }
  if (isSessionSource(input.source) && input.source.nature === 'observed'
    && document.records.some(row => (row.status === 'deleted' || row.status === 'invalidated')
      && isSessionSource(row.source) && row.source.nature === 'observed'
      && sameObservedEvent(row.source, input.source))) {
    throw new Error('memory: 该经历已被用户忘记，不能从原会话事件重新创建。')
  }
  const duplicate = candidates.find(row => (targets.length === 0 || (targets.length === 1 && targets[0] === row.id))
    && canonicalFact(row.text) === canonicalFact(input.text) && isDeepStrictEqual(row.scope, scope) && row.expiresAt === input.expiresAt
    && (!(isSessionSource(input.source) && input.source.nature === 'observed' && isSessionSource(row.source) && row.source.nature === 'observed')
      || sameObservedEvent(row.source, input.source)))
  if (duplicate !== undefined) {
    const nowIso = new Date(Date.now()).toISOString()
    duplicate.lastUsedAt = newerIsoTimestamp(effectiveLastUsedAtOf(duplicate), nowIso)
    duplicate.useCount = effectiveUseCountOf(duplicate) + 1
    return { state: 'active', record: duplicate, duplicate: true }
  }
  // 锁内细粒度 OCC/CAS 并发冲突弃权（Abstain）与双窗口循环震荡熔断：
  if (!owner && options.baseCommitSeq !== undefined) {
    const baseCommitSeq = options.baseCommitSeq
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
  const proposalDomain = effectiveRecordDomain({ domain: proposal.domain, text: proposal.text, scope, source: proposal.source })
  const resolvedSlot = proposal.slotKey ?? extractDeterministicSlotKey(proposal.text, proposalDomain, proposal.kind)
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
  const draft = buildDraftRecord(document, proposal, scope, targets)
  // 来源确认和编辑手势不能代替用户对谨慎草稿的逐项决定。
  if (document.cautious) {
    if (document.drafts.length >= 256) throw new Error('memory: pending draft limit reached')
    document.drafts.push(draft)
    return { state: 'draft', draft }
  }
  const coexistSet = options.allowCoexistIds === undefined ? undefined : new Set(options.allowCoexistIds)
  const record = applyEvolution(document, draft, options.approval ?? 'direct', view, owner, overlap, coexistSet)
  return { state: 'active', record }
}

/** 在记忆文档内撤销指定演化记录，校验守卫与冲突后以新 ID 恢复原事实及内部派生链。 */
export function applyUndoInDocument(params: {
  readonly document: MemoryDocument
  readonly id: string
  readonly resolvedView?: MemoryView | undefined
  readonly owner?: boolean | undefined
  readonly source?: MemorySource | undefined
  readonly overlap?: ((first: MemoryScope, second: MemoryScope) => boolean) | undefined
}): MemoryRecord[] {
  const { document, id, resolvedView: view, owner = false, source, overlap } = params
  const undoneSet = new Set(document.evolutions.flatMap(row => (row.undoOf === undefined ? [] : [row.undoOf])))
  const entry = document.evolutions.find(item => item.id === id)
  if (entry === undefined || undoneSet.has(id)) throw new Error('memory: evolution 不存在或已撤销。')
  if (entry.kind === 'undo') throw new Error('memory: 请更正当前条目，不循环撤销撤销。')
  const recordById = new Map<MemoryId, MemoryRecord>(document.records.map(row => [row.id, row]))
  const newIdSet = new Set(entry.newIds)
  const targets = entry.newIds.length > 0 ? entry.newIds.map(newId => recordById.get(newId)) : [entry.before[0]]
  if (!targets.every(row => row !== undefined && (owner || inScope(row.scope, view)))) throw new Error('memory: 撤销目标当前不可见。')
  const activeFactIds = new Map<MemoryId, MemoryRecord[]>()
  for (const row of document.records) {
    if (row.status === 'active') {
      const list = activeFactIds.get(row.factId)
      if (list === undefined) activeFactIds.set(row.factId, [row])
      else list.push(row)
    }
  }
  for (const guard of entry.guards) {
    const current = recordById.get(guard.id)
    if (current === undefined || !isDeepStrictEqual(contentRevision(current), contentRevision(guard))) throw new Error('memory: 原条目已变化，不能撤销。')
    if ((activeFactIds.get(guard.factId) ?? []).some(row => !newIdSet.has(row.id))) throw new Error('memory: 事实已变化，不能撤销。')
  }
  const guardById = new Map(entry.guards.map(row => [row.id, row]))
  const active = memoryValidity(document)
  if (entry.before.some((old) => {
    const clearsExpiry = entry.kind === 'expire' && guardById.get(old.id)?.status === 'expired'
    if (!clearsExpiry && old.expiresAt !== undefined && Date.parse(old.expiresAt) <= Date.now()) return false
    return document.records.some(row =>
      !newIdSet.has(row.id) && active(row.id) && conflictsWith(row, old, old.scope, view, overlap))
  })) throw new Error('memory: 当前已有冲突的同类事实，不能撤销；请更正当前条目。')
  const current = entry.newIds.map((newId) => {
    const row = recordById.get(newId)
    if (row === undefined || !active(newId) || !(owner || inScope(row.scope, view))) throw new Error('memory: 演化结果已变化，不能撤销。')
    return row
  })
  const beforeUndo = structuredClone(current)
  const ids = new Map(entry.before.map(row => [row.id, memoryId(randomUUID())]))
  const firstBefore = entry.before[0]
  if (firstBefore === undefined && current.length > 0) throw new Error('memory: 撤销缺少原条目。')
  for (const row of current) invalidate(document, row.id, firstBefore === undefined ? undefined : ids.get(firstBefore.id))
  const restored = entry.before.map((old) => {
    const { supersededBy: _superseded, invalidatedBy: _invalidated, expiresAt: _expired, ...base } = old
    const now = new Date(Date.now()).toISOString()
    const restoredId = requireFound(ids.get(old.id), 'memory: 撤销缺少恢复身份。')
    const row: MemoryRecord = {
      ...base,
      id: restoredId,
      createdAt: now,
      lastUsedAt: now,
      useCount: 0,
      status: 'active',
      approvedBy: 'user-undo',
      replaces: current[0]?.id ?? old.id,
      historyFrom: [old.id],
      ...pickDefined({
        source,
        expiresAt: entry.kind === 'expire' && guardById.get(old.id)?.status === 'expired' ? undefined : old.expiresAt,
        derivedFrom: old.derivedFrom?.map(parent => ids.get(parent) ?? parent),
      }),
    }
    document.records.push(row)
    return row
  })
  audit(document, 'undo', beforeUndo, restored, `撤销：${entry.summary}`, id)
  return restored.filter(row => (owner || inScope(row.scope, view)))
}

/** 在文档与近期要点上执行单次写入撤回：命中未撤销演化则回滚恢复旧事实，纯新增则软删目标及直接子项。 */
export function applyRevertWriteInDocument(params: {
  readonly document: MemoryDocument
  readonly recentNotes: readonly RecentNote[]
  readonly id: MemoryId
  readonly resolvedView: MemoryView
  readonly boundNotes: (notes: readonly RecentNote[], memories: MemoryDocument) => RecentNote[]
}): RevertWriteOutcome {
  const { document, recentNotes, id, resolvedView, boundNotes } = params
  const matchedEvo = findLastUndoableEvo(document.evolutions, evo => evo.newIds.includes(id))
  const invalidatedVectorIds = new Set<string>()
  if (matchedEvo !== undefined) {
    const affectedSet = new Set<MemoryId>(matchedEvo.newIds)
    const prevActiveIds = new Set(document.records.filter(row => row.status === 'active').map(row => row.id))
    const restored = applyUndoInDocument({ document, id: matchedEvo.id, resolvedView })
    for (const oldNewId of matchedEvo.newIds) invalidatedVectorIds.add(oldNewId)
    for (const row of document.records) {
      if (prevActiveIds.has(row.id) && row.status !== 'active') {
        affectedSet.add(row.id)
        invalidatedVectorIds.add(row.id)
      }
    }
    const nextRecentNotes = boundNotes(recentNotes, document)
    return {
      result: { kind: 'undo', restored: structuredClone(restored), affectedIds: [...affectedSet] },
      invalidatedVectorIds,
      nextRecentNotes,
    }
  }
  const active = memoryValidity(document)
  const target = document.records.find(row => row.id === id)
  if (target === undefined || !active(id) || !inScope(target.scope, resolvedView)) {
    throw new Error('memory: 待撤销条目已失效、不存在或当前不可见。')
  }
  const affectedSet = new Set<MemoryId>([id])
  target.status = 'deleted'
  target.invalidatedBy = id
  invalidatedVectorIds.add(id)
  const queue: MemoryId[] = [id]
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const parentId = queue[cursor]
    if (parentId === undefined) continue
    for (const row of document.records) {
      if (affectedSet.has(row.id) || row.status !== 'active') continue
      if ((row.derivedFrom ?? []).includes(parentId)) {
        row.status = 'invalidated'
        row.invalidatedBy = id
        affectedSet.add(row.id)
        invalidatedVectorIds.add(row.id)
        queue.push(row.id)
      }
    }
  }
  const softDeleted = document.records.filter(row => affectedSet.has(row.id))
  const nextRecentNotes = boundNotes(recentNotes.filter(note =>
    !(note.memoryIds ?? []).some(refId => affectedSet.has(refId))
    && !softDeleted.some(row => sameSource(note.source, row.source) || copies(note.text, row.text)),
  ), document)
  return {
    result: { kind: 'forget', restored: [], affectedIds: [...affectedSet] },
    invalidatedVectorIds,
    nextRecentNotes,
  }
}

/**
 * 在克隆文档上预演一条人类管理命令（remember / correct / changeScope / forget / review / undo / cautious）。
 * @param params - 基准文档、管理命令、计划标识、时间戳、重叠关系检查及统计回调。
 * @returns 预览后的目标文档、前后差异记录、是否需确认标记及成员关系重验回调。
 */
function prepareOwnerCommandInDocument(params: {
  readonly expected: MemoryDocument
  readonly command: MemoryOwnerCommand
  readonly planId: string
  readonly at: number
  readonly workspaceRoot?: string | undefined
  readonly resolveWorkspaceRoot?: ((workspaceId?: WorkspaceId) => string | undefined) | undefined
  readonly scopeOverlap?: ((first: MemoryScope, second: MemoryScope) => boolean) | undefined
  readonly effectiveUseCountOf: (record: MemoryRecord) => number
  readonly effectiveLastUsedAtOf: (record: MemoryRecord) => string
}): PreparedOwnerCommandOutcome {
  const {
    expected, command, planId, at, workspaceRoot, resolveWorkspaceRoot,
    scopeOverlap, effectiveUseCountOf, effectiveLastUsedAtOf,
  } = params
  const allowed: Record<MemoryOwnerCommand['kind'], string[]> = {
    remember: ['kind', 'category', 'text', 'scope', 'expiresAt'],
    correct: ['kind', 'id', 'text', 'expiresAt'],
    changeScope: ['kind', 'id', 'scope'],
    forget: ['kind', 'ids'],
    review: ['kind', 'approveIds', 'rejectIds'],
    undo: ['kind', 'id'],
    cautious: ['kind', 'enabled'],
  }
  if (!(command.kind in allowed) || Object.keys(command).some(key => !allowed[command.kind].includes(key))) {
    throw new Error('memory: invalid owner command fields')
  }
  const next = structuredClone(expected)
  settleExpiredRecords(next)
  const relations: { first: MemoryScope; second: MemoryScope; overlaps: boolean }[] = []
  const overlap = (first: MemoryScope, second: MemoryScope): boolean => {
    if (scopeOverlap === undefined) throw new Error('memory: 无法核对工作区成员关系，请恢复官方工作区后重试。')
    const overlaps = scopeOverlap(first, second)
    relations.push({ first, second, overlaps })
    return overlaps
  }
  const validateRelations = () => {
    for (const relation of relations) {
      if (scopeOverlap?.(relation.first, relation.second) !== relation.overlaps) {
        throw new Error('memory: 工作区成员关系已变化，请重新预览。')
      }
    }
  }
  const source: MemorySource = { kind: 'owner-ui', operationId: planId, detail: '用户在全局记忆管理直接编辑', nature: 'reported' }
  const active = memoryValidity(next)
  const get = (targetId: MemoryId) => {
    const r = next.records.find(row => row.id === targetId)
    if (!r || !active(targetId)) throw new Error('memory: 当前条目已失效。')
    return r
  }
  let result: MemoryOwnerResult = {}
  let after: MemoryProposal[] = []
  let requiresConfirmation = false
  const before: MemoryRecord[] = []

  if (command.kind === 'remember' || command.kind === 'correct' || command.kind === 'changeScope') {
    const old = command.kind === 'remember' ? undefined : get(command.id)
    if (old) before.push(structuredClone(old))
    const scope = command.kind === 'correct' ? requireFound(old, 'memory: 当前条目已失效。').scope : command.scope ?? { kind: 'global' }
    parseScope(scope)
    const text = command.kind === 'changeScope' ? requireFound(old, 'memory: 当前条目已失效。').text : command.text
    const category = old?.category ?? (command.kind === 'remember' ? command.category : 'user_fact')
    if (!['user_fact', 'ai_background', 'shared_experience'].includes(category)) throw new Error('memory: invalid category')
    const expiresAt = command.kind === 'changeScope'
      ? requireFound(old, 'memory: 当前条目已失效。').expiresAt
      : command.expiresAt === '' ? undefined : command.expiresAt
    refuseSecrets(text)
    boundedText(text, 4096, 'memory text')
    if (expiresAt !== undefined && (!Number.isFinite(Date.parse(expiresAt)) || new Date(expiresAt).toISOString() !== expiresAt)) {
      throw new Error('memory: invalid ISO timestamp')
    }
    if (command.kind === 'changeScope' && expiresAt !== undefined && scope.kind !== 'session' && !isExplicitPromiseText(text)) {
      throw new Error('memory: 带到期时间的临时记忆不能扩大到其他会话。')
    }
    const sameOriginSessionDowngrade = old !== undefined
      && scope.kind === 'session'
      && old.scope.kind === 'global'
      && isSessionSource(old.source)
      && old.source.sessionId === scope.sessionId
    requiresConfirmation = needsSensitiveConfirmation(text) || (old !== undefined && !isDeepStrictEqual(old.scope, scope)
      && !sameOriginSessionDowngrade)
    const targetWorkspaceRoot = scope.kind === 'workspace'
      ? (resolveWorkspaceRoot?.(scope.workspaceId) ?? workspaceRoot)
      : workspaceRoot
    if (old !== undefined) checkSafeWorkspacePaths(old, targetWorkspaceRoot)
    const input: MemoryProposal = {
      text, category, scope, source,
      ...pickDefined({
        replaces: old?.id,
        expiresAt,
        globs: command.kind === 'changeScope' ? old?.globs : undefined,
        artifactRef: command.kind === 'changeScope' ? old?.artifactRef : undefined,
        anchoredPaths: command.kind === 'changeScope' ? old?.anchoredPaths : undefined,
      }),
    }
    const evolvedProposal = resolveEvolution(next, input, scope, undefined, true)
    after = [structuredClone(attachExtractedAnchoredPaths(evolvedProposal, scope, targetWorkspaceRoot))]
    result = {
      write: applyRememberInDocument({
        document: next, input, scope, ...pickDefined({ workspaceRoot: targetWorkspaceRoot }),
        options: { confirmed: true, approval: 'owner-ui' }, owner: true, overlap,
        effectiveUseCountOf, effectiveLastUsedAtOf,
      }),
    }
  } else if (command.kind === 'cautious') {
    if (typeof command.enabled !== 'boolean') throw new Error('memory: invalid cautious setting')
    next.cautious = command.enabled
    result = { enabled: command.enabled }
  } else if (command.kind === 'review') {
    const chosen = [...command.approveIds, ...command.rejectIds]
    uniqueIds(chosen)
    const drafts = chosen.map((draftId) => {
      const draft = next.drafts.find(r => r.id === draftId)
      if (!draft) throw new Error('memory: draft changed')
      return draft
    })
    for (const draft of drafts) {
      refuseSecrets(draft.text)
      refuseSecrets(draft.source.detail)
    }
    after = structuredClone(drafts)
    for (const draftId of command.approveIds) {
      const draft = requireFound(next.drafts.find(r => r.id === draftId), 'memory: draft changed')
      applyEvolution(next, draft, 'owner-ui', undefined, true, overlap)
    }
    next.drafts = next.drafts.filter(r => !chosen.includes(r.id))
    const decision = { approve: [...command.approveIds], reject: [...command.rejectIds] }
    next.approvals.push({ ...decision, id: planId, at: new Date(at).toISOString(), drafts: structuredClone(drafts) })
    result = { decision }
    requiresConfirmation = true
  } else if (command.kind === 'undo') {
    const restored = applyUndoInDocument({ document: next, id: command.id, owner: true, source, overlap })
    const nextById = new Map(next.records.map(n => [n.id, n]))
    before.push(...structuredClone(expected.records.filter((r) => {
      const n = nextById.get(r.id)
      return n === undefined || !isDeepStrictEqual(n, r)
    })))
    after = structuredClone(restored)
    result = { restored }
    requiresConfirmation = true
  } else {
    const ids = uniqueIds(command.ids)
    const affected = forgetAffected(next, ids)
    before.push(...structuredClone(next.records.filter(r => affected.ids.has(r.id))))
    for (const r of next.records) {
      if (affected.ids.has(r.id)) {
        r.status = affected.roots.has(r.factId) ? 'deleted' : 'invalidated'
        r.invalidatedBy = ids[0]
      }
    }
    result = { forgotten: ids }
  }

  if (result.write !== undefined) {
    const written = result.write.record ?? result.write.draft
    after = written === undefined ? [] : structuredClone([written])
  }
  const finalNextById = new Map(next.records.map(n => [n.id, n]))
  const changed = expected.records.filter((r) => {
    const n = finalNextById.get(r.id)
    return n === undefined || !isDeepStrictEqual(n, r)
  })
  const beforeSeenIds = new Set(before.map(old => old.id))
  for (const row of changed) {
    if (!beforeSeenIds.has(row.id)) {
      beforeSeenIds.add(row.id)
      before.push(structuredClone(row))
    }
  }
  return { next, result, before, after, requiresConfirmation, validateRelations }
}

/** 在文档上执行版本级前向因果闭包回滚：仅失效受污染后代、将多父良性子项标 `needs_reverify` 并恢复旧版本。 */
export function applyCausalRollbackInDocument(params: {
  readonly document: MemoryDocument
  readonly targetTxIdOrRecordId: string
  readonly resolvedView?: MemoryView | undefined
  readonly anchorLabelForScope: (scope: MemoryScope) => string | undefined
}): CausalRollbackOutcome {
  const { document, targetTxIdOrRecordId, resolvedView, anchorLabelForScope } = params
  const plan = computeVersionCausalClosure(document.records, targetTxIdOrRecordId)
  if (plan === undefined) throw new Error('memory: 未找到可回滚的目标事务或版本记录。')
  const nowIso = new Date().toISOString()
  const contaminatedSet = new Set(plan.directContaminatedIds)
  const reverifySet = new Set(plan.multiParentNeedsReverifyIds)
  if (resolvedView !== undefined) {
    for (const row of document.records) {
      if ((contaminatedSet.has(row.id) || reverifySet.has(row.id)) && !inScope(row.scope, resolvedView)) {
        throw new Error('memory: 目标事务包含当前不可见作用域的记录，拒绝越权回滚。')
      }
    }
  }
  const beforeContaminated: MemoryRecord[] = []
  for (const row of document.records) {
    if (contaminatedSet.has(row.id)) {
      beforeContaminated.push(structuredClone(row))
      if (row.status === 'active') { row.status = 'invalidated'; row.validTo = nowIso; row.supersededAt = nowIso }
    } else if (reverifySet.has(row.id) && row.status === 'active') { row.status = 'needs_reverify' }
  }
  const restored: MemoryRecord[] = []
  const restoredIdMap = new Map<MemoryId, MemoryId>()
  const activeAfterInvalidation = memoryValidity(document)
  for (const old of plan.restoreSourceRecords) {
    if (resolvedView !== undefined && !inScope(old.scope, resolvedView)) continue
    const hasActiveConflict = document.records.some(existing =>
      activeAfterInvalidation(existing.id)
      && (existing.factId === old.factId || conflictsWith(existing, old, old.scope, resolvedView)),
    )
    if (hasActiveConflict) continue
    const { supersededBy: _s, invalidatedBy: _i, validTo: _vt, ...base } = old
    const restoredRow: MemoryRecord = {
      ...structuredClone(base),
      id: memoryId(randomUUID()),
      status: 'active',
      createdAt: nowIso,
      lastUsedAt: nowIso,
      validFrom: old.validFrom ?? old.createdAt,
      historyFrom: [old.id],
      approvedBy: 'causal-rollback',
    }
    const anchorLabel = anchorLabelForScope(restoredRow.scope)
    restoredRow.bodyRef = computeCardRelativePath(
      restoredRow, anchorLabel === undefined ? undefined : { workspaceAnchorLabel: anchorLabel },
    )
    document.records.push(restoredRow); restored.push(restoredRow); restoredIdMap.set(old.id, restoredRow.id)
  }
  if (restoredIdMap.size > 0) {
    for (const row of document.records) {
      if ((row.status === 'active' || row.status === 'needs_reverify') && row.derivedFrom?.some(depId => restoredIdMap.has(depId))) {
        row.derivedFrom = [...new Set(row.derivedFrom.map(depId => restoredIdMap.get(depId) ?? depId))]
      }
    }
  }
  const matchedEvo = findLastUndoableEvo(
    document.evolutions,
    evo => evo.newIds.some(id => id === targetTxIdOrRecordId || document.records.find(r => r.id === id)?.txId === plan.targetTxId),
  ) ?? findLastUndoableEvo(document.evolutions, evo => evo.newIds.some(id => contaminatedSet.has(id)))
  if (beforeContaminated.length > 0 || restored.length > 0) {
    audit(
      document, 'undo', beforeContaminated, restored,
      `版本级因果闭包回滚（失效 ${String(contaminatedSet.size)} 条，恢复 ${String(restored.length)} 条）`, matchedEvo?.id,
    )
  }
  return { restored, contaminatedIds: plan.directContaminatedIds, needsReverifyIds: plan.multiParentNeedsReverifyIds }
}

/** 在文档上执行原子挪窝/重新归类/升格全局/复核恢复，校验父子作用域包含关系、防冲突并保持演化审计链。 */
export function applyMoveOrPromoteInDocument(params: {
  readonly document: MemoryDocument
  readonly id: MemoryId
  readonly update: MoveOrPromoteUpdate
  readonly resolvedView?: MemoryView | undefined
  readonly workspaceRoot?: string | undefined
  readonly resolveWorkspaceRoot?: ((workspaceId?: WorkspaceId) => string | undefined) | undefined
  readonly scopeOverlap?: ((first: MemoryScope, second: MemoryScope) => boolean) | undefined
  readonly anchorLabelForScope: (scope: MemoryScope) => string | undefined
}): MemoryRecord {
  const { document, id, update, resolvedView, workspaceRoot, resolveWorkspaceRoot, scopeOverlap, anchorLabelForScope } = params
  settleExpiredRecords(document)
  const old = document.records.find(row =>
    row.id === id && (row.status === 'active' || row.status === 'stale_suspect' || row.status === 'needs_reverify'),
  )
  if (old === undefined || (resolvedView !== undefined && !inScope(old.scope, resolvedView))) {
    throw new Error('memory: 目标条目不存在或当前不可见。')
  }
  if (old.expiresAt !== undefined && Date.parse(old.expiresAt) <= Date.now()) {
    throw new Error('memory: 已过期条目不能迁移或复核恢复。')
  }
  const isReverifyOnly = (old.status === 'stale_suspect' || old.status === 'needs_reverify')
    && update.domain === undefined
    && update.kind === undefined
    && update.topic === undefined
    && update.mastery === undefined
    && update.scope === undefined
    && update.text === undefined
  const nextText = update.text?.trim() || old.text
  refuseSecrets(nextText)
  boundedText(nextText, 4096, 'memory text')
  const activeBefore = memoryValidity(document)
  const nextScope = update.scope ?? old.scope
  if (resolvedView !== undefined && !inScope(nextScope, resolvedView)) {
    throw new Error('memory: 目标范围不属于当前可见会话/工作区。')
  }
  const effectiveWorkspaceRoot = nextScope.kind === 'workspace'
    ? (resolveWorkspaceRoot?.(nextScope.workspaceId) ?? workspaceRoot)
    : workspaceRoot
  checkSafeWorkspacePaths(old, effectiveWorkspaceRoot)
  const sessionInWorkspace = (
    sessionScope: Extract<MemoryScope, { kind: 'session' }>, wsScope: Extract<MemoryScope, { kind: 'workspace' }>,
  ): boolean => {
    if (resolvedView !== undefined && sessionScope.sessionId === resolvedView.sessionId) {
      return resolvedView.workspaceId === wsScope.workspaceId
    }
    if (scopeOverlap !== undefined) {
      try { return scopeOverlap(wsScope, sessionScope) } catch { return false }
    }
    return false
  }
  // 只读收集当前演化链（含历史祖先，停在已复核的 owner-move 边界）上仍活跃的外部父依赖；绝不原地修改已归档历史行。
  const ancestorRows: MemoryRecord[] = []
  const visitedAncestors = new Set<MemoryId>()
  const includedFactIds = new Set<MemoryId>()
  const ancestorStack: MemoryId[] = [old.id]
  while (ancestorStack.length > 0) {
    const curId = ancestorStack.pop()
    if (curId === undefined || visitedAncestors.has(curId)) continue
    visitedAncestors.add(curId)
    const cur = document.records.find(r => r.id === curId)
    if (cur === undefined) continue
    ancestorRows.push(cur)
    includedFactIds.add(cur.factId)
    if (cur.approvedBy !== 'owner-move') {
      if (cur.replaces !== undefined) ancestorStack.push(cur.replaces)
      for (const histId of cur.historyFrom ?? []) ancestorStack.push(histId)
    }
  }
  const survivingSet = new Set<MemoryId>()
  for (const cur of ancestorRows) {
    for (const parentId of cur.derivedFrom ?? []) {
      const parent = document.records.find(r => r.id === parentId)
      if (parent !== undefined && !includedFactIds.has(parent.factId) && activeBefore(parentId)) {
        survivingSet.add(parentId)
      }
    }
  }
  const survivingDerivedFrom = survivingSet.size > 0 ? [...survivingSet] : undefined
  const violationMessages: Record<Exclude<ScopeContainmentReason, undefined>, string> = {
    'global-from-narrow': 'memory: 依赖会话或工作区父记忆的条目不能直接升格为 global。',
    'session-to-workspace': 'memory: session 派生不能扩散到 workspace。',
    'cross-boundary': 'memory: 该条目依赖其他工作区或会话的父记忆，不能跨范围迁移。',
  }
  for (const parentId of survivingDerivedFrom ?? []) {
    const parent = document.records.find(r => r.id === parentId)
    if (parent === undefined) continue
    const violation = scopeContainmentViolation(nextScope, parent.scope, sessionInWorkspace)
    if (violation !== undefined) throw new Error(violationMessages[violation])
  }
  // 校验下游活跃/待复核子项：禁止将父节点降级或跨工作区迁出，导致更广作用域的活跃子项变成越界依赖。
  const liveChildStatuses = (status: MemoryRecord['status']): boolean =>
    status === 'active' || status === 'stale_suspect' || status === 'needs_reverify'
  const liveChildren = document.records.filter(
    row => row.id !== old.id && liveChildStatuses(row.status) && row.derivedFrom?.includes(old.id) === true,
  )
  for (const child of liveChildren) {
    if (scopeContainmentViolation(child.scope, nextScope, sessionInWorkspace) !== undefined) {
      throw new Error('memory: 该条目存在更广或不同作用域的活跃派生子项，不能降级或跨工作区迁移。')
    }
  }
  const nowIso = new Date().toISOString()
  const nextDomain = update.domain ?? old.domain
  const domainChanged = update.domain !== undefined && update.domain !== old.domain
  const nextKind = update.kind ?? (domainChanged ? undefined : old.kind)
  const nextTopic = update.topic ?? old.topic
  if (update.topic !== undefined) validateProposalMetadataFields({ topic: update.topic })
  const nextMastery = update.mastery ?? (domainChanged ? undefined : old.mastery)
  const resolvedOldDomain = effectiveRecordDomain(old)
  const inferred = isReverifyOnly
    ? {
      domain: resolvedOldDomain,
      kind: old.kind ?? (resolvedOldDomain === 'project' ? 'decision' : resolvedOldDomain === 'study' ? 'weak_concept' : 'profile'),
      mastery: old.mastery ?? 'active',
      facets: old.facets ?? [],
      ...pickDefined({ topic: old.topic, contextCondition: old.contextCondition }),
    }
    : inferMemoryMetadata({
      text: nextText,
      category: old.category,
      scopeKind: nextScope.kind,
      detail: old.source.detail,
      ...pickDefined({ domain: nextDomain, kind: nextKind, topic: nextTopic, mastery: nextMastery }),
    })
  const nextSlotKey = isReverifyOnly ? old.slotKey : extractDeterministicSlotKey(nextText, inferred.domain, inferred.kind)
  const candidateForConflict: Pick<MemoryProposal, 'text' | 'category' | 'source' | 'slotKey' | 'domain' | 'kind'> = {
    text: nextText, category: old.category, source: old.source, domain: inferred.domain, kind: inferred.kind,
    ...pickDefined({ slotKey: nextSlotKey }),
  }
  const conflictHit = document.records.find(row =>
    row.id !== old.id
    && row.factId !== old.factId
    && activeBefore(row.id)
    && conflictsWith(row, candidateForConflict, nextScope, resolvedView, scopeOverlap),
  )
  if (conflictHit !== undefined) {
    throw new Error(`memory: 目标范围内已存在冲突的活跃记忆（${conflictHit.id}），请先合并或遗忘旧条目。`)
  }
  const beforeOld: MemoryRecord = structuredClone(old)
  old.status = 'superseded'; old.validTo = nowIso; old.supersededAt = nowIso
  const nextId = memoryId(randomUUID())
  old.supersededBy = nextId
  const nextTransferability = isReverifyOnly
    ? old.transferability
    : classifyTransferability({ text: nextText, kind: inferred.kind })
  const textChanged = update.text !== undefined && update.text.trim().length > 0 && update.text.trim() !== old.text
  const extractedAnchoredPaths = isReverifyOnly
    ? old.anchoredPaths
    : extractAnchoredWorkspacePaths({
      text: nextText, anchoredPaths: textChanged ? undefined : old.anchoredPaths, globs: old.globs,
      artifactRef: old.artifactRef, domain: inferred.domain, kind: inferred.kind, workspaceRoot: effectiveWorkspaceRoot,
    })
  const baseOld: MemoryRecord = structuredClone(beforeOld)
  Reflect.deleteProperty(baseOld, 'anchoredPaths')
  const nextRow: MemoryRecord = {
    ...baseOld, id: nextId, text: nextText, scope: nextScope, domain: inferred.domain, kind: inferred.kind,
    mastery: inferred.mastery, facets: inferred.facets, status: 'active', replaces: old.id, historyFrom: [old.id],
    lastUsedAt: nowIso, validFrom: nowIso, bodySha256: computeBodySha256(nextText), approvedBy: 'owner-move',
    ...pickDefined({
      topic: inferred.topic, contextCondition: inferred.contextCondition, slotKey: nextSlotKey,
      transferability: nextTransferability,
      anchoredPaths: extractedAnchoredPaths !== undefined && extractedAnchoredPaths.length > 0 ? extractedAnchoredPaths : undefined,
    }),
  }
  if (inferred.contextCondition === undefined) delete nextRow.contextCondition
  if (nextSlotKey === undefined) delete nextRow.slotKey
  if (inferred.domain !== 'study') {
    delete nextRow.fsrs
  } else if (nextRow.fsrs === undefined && isFsrsTrackedStudyRecord(nextRow)) {
    nextRow.fsrs = createInitialFsrsState(nowIso, nextRow.mastery === 'weak')
  }
  if (survivingDerivedFrom !== undefined && survivingDerivedFrom.length > 0) {
    nextRow.derivedFrom = survivingDerivedFrom
  } else {
    delete nextRow.derivedFrom
  }
  delete nextRow.supersededBy
  delete nextRow.validTo
  delete nextRow.supersededAt
  const anchorLabel = anchorLabelForScope(nextScope)
  nextRow.bodyRef = computeCardRelativePath(nextRow, anchorLabel === undefined ? undefined : { workspaceAnchorLabel: anchorLabel })
  document.records.push(nextRow)
  // 仅重映射活跃/待复核下游子项的 derivedFrom，严禁改写已归档历史行（保护 MemoryEvolution.guards 不被破坏）。
  for (const row of liveChildren) {
    if (row.derivedFrom === undefined) continue
    row.derivedFrom = [...new Set(row.derivedFrom.map(parentId => (parentId === old.id ? nextId : parentId)))]
  }
  audit(
    document,
    'replace',
    [beforeOld],
    [nextRow],
    isReverifyOnly ? `复核确认有效：${nextRow.domain}/${nextRow.kind}` : `归属迁移：${nextRow.domain}/${nextRow.kind}`,
  )
  return nextRow
}

/**
 * 在文档上推进指定学习域条目的 FSRS-6 复测状态（1=Again 2=Hard 3=Good 4=Easy）。
 * @param params - 记忆文档、记录 ID、复测评分及已解析可见视图。
 * @returns 更新后的学习记录与是否晋升或维持为 `mastered`。
 */
export function applyStudyReviewInDocument(params: {
  readonly document: MemoryDocument
  readonly id: MemoryId
  readonly rating: 1 | 2 | 3 | 4
  readonly resolvedView?: MemoryView | undefined
  readonly nowIso?: string | undefined
}): { readonly record: MemoryRecord; readonly promotedToMastered: boolean } {
  const { document, id, rating, resolvedView, nowIso: providedNowIso } = params
  const row = document.records.find(candidate => candidate.id === id && candidate.status === 'active')
  if (row === undefined || (resolvedView !== undefined && !inScope(row.scope, resolvedView))) {
    throw new Error('memory: 学习条目不存在或不可见。')
  }
  if (effectiveRecordDomain(row) !== 'study') throw new Error('memory: 仅学习域条目支持 FSRS 复测推进。')
  const nowIso = providedNowIso ?? new Date().toISOString()
  const { fsrs, promotedToMastered } = advanceFsrsState(row.fsrs, rating, nowIso)
  row.fsrs = fsrs; row.lastUsedAt = nowIso
  const mastered = promotedToMastered || (row.mastery === 'mastered' && rating >= 3)
  if (rating === 1) row.mastery = 'weak'
  else row.mastery = mastered ? 'mastered' : 'reviewing'
  return { record: row, promotedToMastered: mastered }
}

/**
 * 对待结算子代理提案执行纯确定性 Lead-Gate 规划：解析校验、凭据/拒写拦截、规范去重、权限升格、兄弟冲突检测与审核分流。
 * @param pending - 来自隔离提案箱的待结算原始子代理提案列表。
 * @param rootSessionId - 归属的根会话标识。
 * @param resolvedView - 已解析的根会话当前可见视图。
 * @returns 待拒绝提案 ID 列表与结构化待落盘提案条目列表。
 */
export function planSubagentSettlement(
  pending: readonly SubagentProposalRecord[],
  rootSessionId: SessionId,
  resolvedView: MemoryView,
): SubagentSettlementPlan {
  interface ParsedItem {
    readonly raw: SubagentProposalRecord
    readonly text: string
    readonly category: MemoryCategory
    readonly domain: MemoryDomain
    readonly kind: MemoryKind
    readonly topic?: string
    readonly evidenceRefs: readonly string[]
    readonly slotKey?: string
  }

  const rejectedIds: string[] = []
  const parsed: ParsedItem[] = []
  for (const item of pending) {
    if (item.workspaceId !== undefined && resolvedView.workspaceId !== undefined && item.workspaceId !== resolvedView.workspaceId) {
      rejectedIds.push(item.proposalId)
      continue
    }
    let rawBody: unknown
    try { rawBody = JSON.parse(item.payloadJson) } catch (error: unknown) {
      if (!(error instanceof SyntaxError)) throw error
      rejectedIds.push(item.proposalId)
      continue
    }
    if (rawBody === null || typeof rawBody !== 'object') { rejectedIds.push(item.proposalId); continue }
    const body = rawBody as {
      text?: string
      category?: MemoryCategory
      domain?: MemoryDomain
      kind?: MemoryKind
      topic?: string
      evidenceRefs?: unknown
    }
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (text.length === 0 || Buffer.byteLength(text, 'utf8') > 4096) { rejectedIds.push(item.proposalId); continue }
    try { refuseSecrets(text); refuseDeniedWrite(text) } catch (error: unknown) {
      if (error instanceof TypeError || error instanceof ReferenceError) throw error
      rejectedIds.push(item.proposalId)
      continue
    }
    const domain = body.domain ?? 'project', kind = body.kind ?? 'pitfall'
    const cleanTopic = typeof body.topic === 'string' ? body.topic.replaceAll(/[\x00-\x1f\x7f]/gu, '').trim() : ''
    const safeTopic = cleanTopic.length > 0 && Buffer.byteLength(cleanTopic, 'utf8') <= 128 ? cleanTopic : undefined
    parsed.push({
      raw: item, text, category: body.category ?? 'user_fact', domain, kind,
      evidenceRefs: sanitizeEvidenceRefs(body.evidenceRefs, 16),
      ...pickDefined({ topic: safeTopic, slotKey: extractDeterministicSlotKey(text, domain, kind) }),
    })
  }

  const kindAuthorityRank = (k: MemoryKind): number =>
    k === 'feedback' ? 5 : k === 'convention' ? 4 : k === 'decision' ? 3 : k === 'pitfall' ? 2 : 1
  const byCanonical = new Map<string, ParsedItem[]>()
  for (const item of parsed) {
    const key = canonicalFact(item.text), list = byCanonical.get(key) ?? []
    list.push(item); byCanonical.set(key, list)
  }
  const deduped: { item: ParsedItem; allProposals: ParsedItem[] }[] = []
  for (const group of byCanonical.values()) {
    const first = group[0]
    if (first === undefined) continue
    const highestAuthority = [...group].sort((a, b) => kindAuthorityRank(b.kind) - kindAuthorityRank(a.kind))[0] ?? first
    deduped.push({ item: { ...first, kind: highestAuthority.kind }, allProposals: group })
  }
  const conflictingIndices = new Set<number>()
  for (let i = 0; i < deduped.length; i += 1) {
    const entryA = deduped[i]
    if (entryA === undefined) continue
    const a = entryA.item, canonA = canonicalFact(a.text)
    const siblingSlotA = a.slotKey ?? extractDeterministicSlotKey(a.text, a.domain)
    for (let j = i + 1; j < deduped.length; j += 1) {
      const entryB = deduped[j]
      if (entryB === undefined) continue
      const b = entryB.item
      if (canonA === canonicalFact(b.text)) continue
      const siblingSlotB = b.slotKey ?? extractDeterministicSlotKey(b.text, b.domain)
      if ((siblingSlotA !== undefined && siblingSlotA === siblingSlotB) || sameFact(a.text, { text: b.text })) {
        conflictingIndices.add(i); conflictingIndices.add(j)
      }
    }
  }

  const targetScope: MemoryScope = resolvedView.workspaceId !== undefined
    ? { kind: 'workspace', workspaceId: resolvedView.workspaceId }
    : { kind: 'session', sessionId: resolvedView.sessionId }

  const entries: SubagentSettlementEntry[] = []
  for (let idx = 0; idx < deduped.length; idx += 1) {
    const current = deduped[idx]
    if (current === undefined) continue
    const { item, allProposals } = current
    const anyTainted = allProposals.some(p => p.raw.tainted || p.raw.trustTier === 'T3_UNTRUSTED')
    const mergedEvidence = sanitizeEvidenceRefs(allProposals.flatMap(p => p.evidenceRefs), 16)
    const isSiblingConflict = conflictingIndices.has(idx)
    const isHighAuthorityKind = allProposals.some(p => p.kind === 'feedback' || p.kind === 'convention' || p.kind === 'decision')
    const requiresReview = anyTainted || isSiblingConflict || isHighAuthorityKind
      || mergedEvidence.length === 0 || needsSensitiveConfirmation(item.text)

    const proposal: MemoryProposal = {
      category: item.category, text: item.text, scope: targetScope, domain: item.domain, kind: item.kind,
      trustTier: anyTainted ? 'T3_UNTRUSTED' : 'T2_CONSOLIDATED',
      ...pickDefined({ topic: item.topic, slotKey: item.slotKey }),
      source: {
        kind: 'subagent-proposal', rootSessionId, subagentSessionId: item.raw.subagentSessionId as SessionId,
        proposalId: item.raw.proposalId, baseCommitSeq: item.raw.baseCommitSeq,
        detail: `子代理提案（${String(allProposals.length)} 份来源）`, nature: 'reported',
        ...pickDefined({ evidenceRefs: mergedEvidence.length > 0 ? mergedEvidence : undefined }), taintedByExternal: anyTainted,
      },
    }
    const draftReason: MemoryDraft['draftReason'] | undefined = requiresReview
      ? (isSiblingConflict ? 'concurrent-conflict' : anyTainted ? 'tool-derived' : 'subagent-proposal')
      : undefined
    entries.push({
      proposal, sourceText: item.text, baseCommitSeq: item.raw.baseCommitSeq,
      proposalIds: allProposals.map(p => p.raw.proposalId), requiresReview, isSiblingConflict, ...pickDefined({ draftReason }),
    })
  }
  return { rejectedIds, entries }
}

/** Validate and append one pending draft into `document.drafts` inside a locked mutation. */
export function applyProposeInDocument(params: {
  readonly document: MemoryDocument
  readonly input: MemoryProposal
  readonly resolvedView?: MemoryView
  readonly workspaceRoot?: string | undefined
  readonly expectedTargets?: readonly MemoryId[]
  readonly draftReason?: MemoryDraft['draftReason']
  readonly conflictPeerIds?: readonly MemoryId[]
}): MemoryDraft {
  const { document, input, resolvedView, workspaceRoot, expectedTargets, draftReason, conflictPeerIds } = params
  if (resolvedView !== undefined && !inScope(input.scope ?? { kind: 'global' }, resolvedView)) {
    throw new Error('memory: 草稿 scope 不属于当前可见范围。')
  }
  assertSafeWorkspaceMetadataPaths(
    { anchoredPaths: input.anchoredPaths, globs: input.globs, artifactRef: input.artifactRef }, workspaceRoot,
  )
  const proposalScope = input.scope ?? { kind: 'global' as const }
  const active = memoryValidity(document)
  const scopedActive = document.records.filter(row => active(row.id) && (resolvedView === undefined || inScope(row.scope, resolvedView)))
  const baseProposal = attachExtractedAnchoredPaths(
    resolveEvolution(document, input, proposalScope, resolvedView), proposalScope, workspaceRoot,
  )
  const proposal = enrichProposalWithGovernanceValue({
    proposal: baseProposal, scope: proposalScope, activeRecords: scopedActive,
    ownerConfirmed: input.source.kind === 'owner-ui' || input.trustTier === 'T0_OWNER',
  })
  if (draftReason === 'dream-hygiene' && proposal.merge !== undefined && proposal.merge.length >= 2) {
    const mergeIds = proposal.merge
    const existingEquivalent = document.drafts.find(existing => hasEquivalentPendingMergeDraft([existing], mergeIds))
    if (existingEquivalent !== undefined) return existingEquivalent
  }
  if (document.drafts.length >= 256) throw new Error('memory: pending draft limit reached')
  const targets = proposal.merge ?? (proposal.replaces === undefined ? [] : [proposal.replaces])
  if (expectedTargets !== undefined && !isDeepStrictEqual(targets, expectedTargets)) {
    throw new Error('memory: 演化目标已变化，请重新确认。')
  }
  validateReferences(document, proposal)
  for (const parentId of proposal.derivedFrom ?? []) {
    const parent = document.records.find(row => row.id === parentId)
    if (parent !== undefined && proposalScope.kind === 'workspace' && parent.scope.kind === 'session') {
      throw new Error('memory: session 派生不能扩散到 workspace。')
    }
  }
  if (resolvedView !== undefined) {
    const proposalIds = [proposal.replaces, ...proposal.derivedFrom ?? [], ...proposal.merge ?? []]
    const unavailable = proposalIds.some((id) => {
      if (id === undefined) return false
      const row = document.records.find(item => item.id === id)
      return row === undefined || !inScope(row.scope, resolvedView)
    })
    if (unavailable) throw new Error('memory: 草稿目标不可见。')
  }
  return appendPendingDraftRecord(
    document, proposal, proposalScope, closureRootsOf(proposal), pickDefined({ draftReason, conflictPeerIds }),
  )
}

/**
 * Tracks Host-created {@link MemoryReview} snapshots, their captured views, and per-draft
 * effect-closure hashes to prevent replay or post-review approval laundering.
 */
export class MemoryReviewRegistry {
  private readonly reviews = new WeakMap<MemoryReview, readonly MemoryDraft[]>()
  private readonly reviewViews = new WeakMap<MemoryReview, MemoryView>()
  private readonly reviewClosureHashes = new WeakMap<MemoryReview, ReadonlyMap<MemoryId, string>>()

  /** 捕获并注册当前可见待审草稿的冻结审阅快照与闭包摘要。 */
  createReview(memories: MemoryDocument, input: MemoryId | readonly MemoryId[], resolvedView?: MemoryView): MemoryReview {
    const drafts = uniqueIds(input).map((id) => {
      const row = memories.drafts.find(item => item.id === id)
      if (row === undefined) throw new Error('memory: unknown pending draft')
      if (!inScope(row.scope ?? { kind: 'global' }, resolvedView)) throw new Error('memory: 草稿当前不可见。')
      if ([row.replaces, ...row.merge ?? [], ...row.derivedFrom ?? []].some((refId) => {
        if (refId === undefined) return false
        const target = memories.records.find(record => record.id === refId)
        return target === undefined || !inScope(target.scope, resolvedView)
      })) throw new Error('memory: 草稿引用目标当前不可见，不能展示或审批。')
      return structuredClone(row)
    })
    const review: MemoryReview = Object.freeze({ id: randomUUID(), drafts })
    this.reviews.set(review, structuredClone(drafts))
    const closureHashes = new Map<MemoryId, string>()
    for (const draft of drafts) {
      const roots = closureRootsOf(draft)
      if (roots.length > 0) {
        closureHashes.set(draft.id, computeDraftEffectClosureHash(memories, draft, draft.scope ?? { kind: 'global' }, roots))
      }
    }
    this.reviewClosureHashes.set(review, closureHashes)
    if (resolvedView !== undefined) this.reviewViews.set(review, structuredClone(resolvedView))
    return review
  }

  /** 进入写锁前校验 `review` 与 `decision` 是否合法且一致。 */
  validateDecision(review: MemoryReview, decision: MemoryDecision): {
    readonly expected: readonly MemoryDraft[]
    readonly chosen: readonly MemoryId[]
  } {
    const expected = this.reviews.get(review)
    if (expected === undefined || !isDeepStrictEqual(expected, review.drafts)) throw new Error('memory: invalid or consumed review')
    const requested = new Set(review.drafts.map(item => item.id)), chosen = [...decision.approve, ...decision.reject]
    if (new Set(chosen).size !== chosen.length || chosen.some(id => !requested.has(id))) {
      throw new Error('memory: decision does not match review')
    }
    return { expected, chosen }
  }

  /** 在写锁突变内将审阅批准/拒绝决定应用到 `document`。 */
  applyDecisionInDocument(params: {
    readonly document: MemoryDocument
    readonly review: MemoryReview
    readonly decision: MemoryDecision
    readonly expected: readonly MemoryDraft[]
    readonly chosen: readonly MemoryId[]
    readonly resolveView: (view: MemoryView) => MemoryView
  }): { readonly result: MemoryDecision; readonly approvedReplacement: boolean; readonly replacedIds: MemoryId[] } {
    const { document, review, decision, expected, chosen, resolveView } = params
    const current = review.drafts.map(item => document.drafts.find(draft => draft.id === item.id))
    if (current.some(item => item === undefined) || !isDeepStrictEqual(current, expected)) {
      throw new Error('memory: reviewed draft changed or was already decided')
    }
    const at = new Date().toISOString(), evolutionsBefore = document.evolutions.length
    for (const id of decision.approve) {
      const draft = requireFound(document.drafts.find(item => item.id === id), 'memory: reviewed draft changed or was already decided')
      refuseSecrets(draft.text); refuseSecrets(draft.source.detail); validateReferences(document, draft)
      const roots = closureRootsOf(draft)
      if (roots.length > 0) {
        const actualClosureHash = computeDraftEffectClosureHash(document, draft, draft.scope ?? { kind: 'global' }, roots)
        const reviewedClosureHash = this.reviewClosureHashes.get(review)?.get(draft.id)
        if (reviewedClosureHash !== undefined && actualClosureHash !== reviewedClosureHash) {
          throw new Error('memory: 审批影响闭包已变化（存在新增关联依赖或目标已失效），请重新审阅后再确认。')
        }
      }
      const captured = this.reviewViews.get(review)
      applyEvolution(document, draft, review.id, captured === undefined ? undefined : resolveView(captured))
    }
    const addedEvos = document.evolutions.slice(evolutionsBefore)
    document.drafts = document.drafts.filter(item => !chosen.includes(item.id))
    document.approvals.push({
      id: review.id, at, drafts: structuredClone(review.drafts), approve: [...decision.approve], reject: [...decision.reject],
    })
    return {
      result: { approve: [...decision.approve], reject: [...decision.reject] },
      approvedReplacement: addedEvos.length > 0, replacedIds: [...new Set(addedEvos.flatMap(evo => evo.oldIds))],
    }
  }

  /** 提交完成后释放 `review` 缓存快照。 */
  consume(review: MemoryReview): void {
    this.reviews.delete(review); this.reviewViews.delete(review); this.reviewClosureHashes.delete(review)
  }
}

/** 过滤近期要点，移除引用、源自或复述已遗忘记录的条目。 */
export function filterRecentNotesForForgotten(
  notes: readonly RecentNote[], affected: ReadonlySet<MemoryId>, forgotten: readonly MemoryRecord[],
  memories: MemoryDocument, boundNotes: (items: readonly RecentNote[], memories: MemoryDocument) => RecentNote[],
): RecentNote[] {
  return boundNotes(notes.filter(note =>
    !(note.memoryIds ?? []).some(id => affected.has(id))
    && !forgotten.some(record => sameSource(note.source, record.source) || copies(note.text, record.text)),
  ), memories)
}

/** 在文档上执行可见性校验、预期快照比对与遗忘/连带失效变更。 */
export function applyForgetInDocument(params: {
  readonly document: MemoryDocument
  readonly recentNotes: readonly RecentNote[]
  readonly ids: readonly MemoryId[]
  readonly expected?: readonly MemoryRecord[]
  readonly resolvedView?: MemoryView
  readonly boundNotes: (items: readonly RecentNote[], memories: MemoryDocument) => RecentNote[]
}): { readonly affected: Set<MemoryId>; readonly forgotten: MemoryRecord[]; readonly nextRecentNotes: RecentNote[] } {
  const { document, recentNotes, ids, expected, resolvedView, boundNotes } = params
  const recordById = new Map(document.records.map(row => [row.id, row]))
  if (resolvedView !== undefined && ids.some((id) => {
    const row = recordById.get(id)
    return row === undefined || !inScope(row.scope, resolvedView)
  })) throw new Error('memory: 忘记目标已不在当前可见范围。')
  if (expected !== undefined && expected.some((record) => {
    const row = recordById.get(record.id)
    return row === undefined || !isDeepStrictEqual(contentRevision(row), contentRevision(record))
  })) throw new Error('memory: 条目已变化，请重新确认忘记范围。')
  const { ids: affected, roots } = forgetAffected(document, ids), invalidator = ids[0]
  for (const record of document.records) {
    if (!affected.has(record.id)) continue
    record.status = roots.has(record.factId) ? 'deleted' : 'invalidated'
    if (invalidator !== undefined) record.invalidatedBy = invalidator
  }
  const forgotten = document.records.filter(record => affected.has(record.id))
  return { affected, forgotten, nextRecentNotes: filterRecentNotesForForgotten(recentNotes, affected, forgotten, document, boundNotes) }
}

/** Stored one-shot owner preview plan awaiting confirmation or cancellation. */
export interface PendingOwnerPlan {
  readonly commandKind: MemoryOwnerCommand['kind']
  readonly expected: MemoryDocument
  readonly next: MemoryDocument
  readonly result: MemoryOwnerResult
  readonly at: number
  readonly signal: AbortSignal
  readonly validateRelations: () => void
  readonly release: () => void
}

/** Manages time-bounded (`<= 10m`), capacity-bounded (`<= 64`) pending owner plans with abort cleanup. */
export class OwnerPlanRegistry {
  private readonly plans = new Map<string, PendingOwnerPlan>()

  /** Prepare, validate, and register a new one-shot {@link MemoryOwnerPlan}. */
  prepare(params: {
    readonly memories: MemoryDocument
    readonly command: MemoryOwnerCommand
    readonly signal: AbortSignal
    readonly workspaceRoot?: string | undefined
    readonly resolveWorkspaceRoot?: ((workspaceId?: WorkspaceId) => string | undefined) | undefined
    readonly scopeOverlap?: (first: MemoryScope, second: MemoryScope) => boolean
    readonly effectiveUseCountOf: (row: MemoryRecord) => number
    readonly effectiveLastUsedAtOf: (row: MemoryRecord) => string
  }): MemoryOwnerPlan {
    const {
      memories, command, signal, workspaceRoot, resolveWorkspaceRoot, scopeOverlap, effectiveUseCountOf, effectiveLastUsedAtOf,
    } = params
    signal.throwIfAborted()
    const expected = structuredClone(memories), id = randomUUID(), at = Date.now()
    const { next, result, before, after, requiresConfirmation, validateRelations } = prepareOwnerCommandInDocument({
      expected, command, planId: id, at, ...pickDefined({ workspaceRoot, resolveWorkspaceRoot, scopeOverlap }),
      effectiveUseCountOf, effectiveLastUsedAtOf,
    })
    for (const [key, plan] of this.plans) if (at - plan.at >= 600_000) this.cancel(key)
    if (this.plans.size >= 64) throw new Error('memory: too many pending owner plans')
    const cancel = () => { this.cancel(id) }
    signal.addEventListener('abort', cancel, { once: true })
    this.plans.set(id, {
      commandKind: command.kind, expected, next, result, at, signal, validateRelations,
      release: () => { signal.removeEventListener('abort', cancel) },
    })
    return structuredClone({ id, requiresConfirmation, summary: command.kind, before, after, command })
  }

  /** Discard a pending plan and detach its abort listener. */
  cancel(id: string): void { const plan = this.plans.get(id); if (plan) { plan.release(); this.plans.delete(id) } }

  /** Look up and pre-validate a pending plan, returning combined signal and commit guards. */
  beginCommit(id: string, signal: AbortSignal): {
    readonly plan: PendingOwnerPlan
    readonly combinedSignal: AbortSignal
    readonly consume: () => void
    readonly check: (document: MemoryDocument) => void
  } {
    const plan = this.plans.get(id)
    signal.throwIfAborted()
    if (!plan || Date.now() - plan.at >= 600_000) throw new Error('memory: invalid, cancelled or consumed owner plan')
    const combinedSignal = AbortSignal.any([signal, plan.signal])
    combinedSignal.throwIfAborted()
    const validatePlan = (): void => {
      if (this.plans.get(id) !== plan) throw new Error('memory: invalid, cancelled or consumed owner plan')
      plan.validateRelations()
      if (Date.now() - plan.at >= 600_000) throw new Error('memory: 预览已到期，请重新预览。')
      if (plan.expected.records.some(r =>
        r.status === 'active' && r.expiresAt !== undefined && Date.parse(r.expiresAt) > plan.at && Date.parse(r.expiresAt) <= Date.now(),
      )) throw new Error('memory: 内容已变化，请重新预览。')
    }
    const consume = (): void => { validatePlan(); this.cancel(id) }
    const check = (document: MemoryDocument): void => {
      validatePlan()
      if (!isDeepStrictEqual(stripUsage(document), stripUsage(plan.expected))) throw new Error('memory: 内容已变化，请重新预览。')
    }
    return { plan, combinedSignal, consume, check }
  }

  /** Cancel every registered plan and detach all abort listeners on store close. */
  clearAll(): void { for (const id of [...this.plans.keys()]) this.cancel(id) }
}

/** Execute a deterministic {@link SubagentSettlementPlan} with conflict fallback and poison-pill isolation. */
export async function executeSubagentSettlementPlan(params: {
  readonly plan: SubagentSettlementPlan
  readonly signal?: AbortSignal
  readonly proposeDraft: (entry: SubagentSettlementEntry, reasonOverride?: MemoryDraft['draftReason']) => Promise<MemoryDraft>
  readonly commitDirect: (entry: SubagentSettlementEntry) => Promise<MemoryWriteResult>
  readonly markStatus: (proposalId: string, status: 'settled' | 'abstained' | 'rejected') => void
}): Promise<{ readonly committed: MemoryRecord[]; readonly drafts: MemoryDraft[]; readonly abstained: number }> {
  const { plan, signal, proposeDraft, commitDirect, markStatus } = params
  for (const rejectedId of plan.rejectedIds) markStatus(rejectedId, 'rejected')
  const committed: MemoryRecord[] = [], drafts: MemoryDraft[] = []
  let abstained = 0

  for (const entry of plan.entries) {
    try {
      if (entry.requiresReview) {
        drafts.push(await proposeDraft(entry))
        if (entry.isSiblingConflict) abstained += 1
        for (const proposalId of entry.proposalIds) markStatus(proposalId, entry.isSiblingConflict ? 'abstained' : 'settled')
      } else {
        const written = await commitDirect(entry)
        if (written.state === 'active' && written.record !== undefined) committed.push(written.record)
        else if (written.draft !== undefined) drafts.push(written.draft)
        for (const proposalId of entry.proposalIds) markStatus(proposalId, 'settled')
      }
    } catch (err) {
      if (signal?.aborted) throw err
      let effectiveMsg = errorMessage(err)
      if (!entry.requiresReview && /(?:存在冲突|演化目标)/u.test(effectiveMsg)) {
        try {
          drafts.push(await proposeDraft(entry, 'concurrent-conflict'))
          abstained += 1
          for (const proposalId of entry.proposalIds) markStatus(proposalId, 'abstained')
          continue
        } catch (fallbackErr) {
          if (signal?.aborted) throw fallbackErr
          effectiveMsg = errorMessage(fallbackErr)
        }
      }
      if (/(?:pending draft limit reached|EBUSY|EAGAIN|lock|timeout|timed out)/iu.test(effectiveMsg)) continue
      for (const proposalId of entry.proposalIds) markStatus(proposalId, 'rejected')
    }
  }
  return { committed, drafts, abstained }
}

/**
 * 从待遗忘记忆记录构造零明文情景清理条件（`memoryIds` + `sessionSeqs` + `entityKeyHashes` + `texts`），用于同事务关闭墓碑复活。
 * @param forgotten - 本次遗忘事务覆盖的记忆记录集合。
 * @returns 传入 `purgeBySessionSeqsOrEntityHashesInTx` 的清理条件。
 */
export function buildForgetEpisodicPurgeCriteria(forgotten: readonly MemoryRecord[]): EpisodicTombstonePurgeCriteria {
  const sessionSeqs: { readonly sessionId: string; readonly seqs: readonly number[] }[] = []
  const entityHashSet = new Set<string>(), texts: string[] = []
  for (const row of forgotten) {
    if (isSessionSource(row.source) && row.source.seqs.length > 0) {
      sessionSeqs.push({ sessionId: String(row.source.sessionId), seqs: row.source.seqs })
    }
    texts.push(row.text)
    for (const h of computeEpisodicEntityKeyHashes(row.text, pickDefined({ tags: row.tags, topic: row.topic }))) entityHashSet.add(h)
  }
  return {
    memoryIds: forgotten.map(r => r.id),
    ...(sessionSeqs.length > 0 ? { sessionSeqs } : {}),
    ...(entityHashSet.size > 0 ? { entityKeyHashes: [...entityHashSet] } : {}),
    ...(texts.length > 0 ? { texts } : {}),
  }
}

/**
 * 构建包含零明文 `cue`/`turn` 情景时间线级联清理的单事务遗忘提交计划。
 * @param params - 文档/近期快照、目标 ID、可选预期快照与可见视图及事务内回调。
 * @returns 可直接交由 `StorePersistenceEngine.runDualDocCommit` 执行的提交计划。
 */
export function buildForgetDualDocPlan(params: {
  readonly document: MemoryDocument
  readonly recent: RecentDocument
  readonly nextCommitSeqFor: (doc: MemoryDocument) => number
  readonly ids: readonly MemoryId[]
  readonly expected?: readonly MemoryRecord[]
  readonly resolvedView?: MemoryView
  readonly boundNotes: (items: readonly RecentNote[], memories: MemoryDocument) => RecentNote[]
  readonly onInTxAfterPrimary: (
    db: DatabaseSync,
    prepare: (sql: string) => StatementSync,
    forgotten: readonly MemoryRecord[],
    criteria: EpisodicTombstonePurgeCriteria,
  ) => void
}): DualDocCommitPlan<void> {
  const { document, recent, nextCommitSeqFor, ids, expected, resolvedView, boundNotes, onInTxAfterPrimary } = params
  const { affected, forgotten, nextRecentNotes } = applyForgetInDocument({
    document, recentNotes: recent.notes, ids, ...pickDefined({ expected, resolvedView }), boundNotes,
  })
  recent.notes = nextRecentNotes
  const nextCommitSeq = nextCommitSeqFor(document), txId = `tx_${randomUUID().slice(0, 12)}`
  const criteria = buildForgetEpisodicPurgeCriteria(forgotten)
  return {
    document, recent, shouldWriteRecent: true, invalidatedIds: [...affected], purgeCueRows: forgotten, changedCardIds: affected,
    nextCommitSeq, txId, result: undefined, forgottenIdsToTrack: forgotten.map(r => r.id),
    opEntry: {
      commitSeq: nextCommitSeq, txId, op: 'FORGET', scopeKey: forgotten[0] ? scopeKeyOf(forgotten[0].scope) : 'global',
      recordIds: [...affected], replacesVersionIds: [], derivedFromVersionIds: [], summary: `忘记 ${String(affected.size)} 条记忆`,
    },
    changeEvent: { kind: 'forget', affectedIds: [...affected] },
    inTxAfterPrimary: (db, prepare) => { onInTxAfterPrimary(db, prepare, forgotten, criteria) },
  }
}

/**
 * 在未巩固情景/短期记录达到阈值（默认 `>= 15`）时按作用域分桶聚合并生成可审阅合并草稿提案（墓碑与秘钥安全，绝不自动提交）。
 * @param params - 文档快照、墓碑检测回调、最小情景阈值与单次最大草稿数。
 * @returns 待暂存为 `dream-hygiene` 合并草稿的提案数组。
 */
export function collectEpisodicConsolidationProposals(params: {
  readonly document: MemoryDocument
  readonly isTombstoned: (text: string, scope: MemoryScope) => boolean
  readonly minEpisodes?: number
  readonly maxDrafts?: number
}): MemoryProposal[] {
  const { document, isTombstoned, minEpisodes = 15, maxDrafts = 2 } = params
  const eligible = document.records.filter(r =>
    r.status === 'active' && (r.category === 'shared_experience' || r.tier === 'short_term') && (r.sourceIds?.length ?? 0) <= 1)
  if (eligible.length < minEpisodes) return []
  const byScope = new Map<string, MemoryRecord[]>()
  for (const row of eligible) {
    const key = scopeKeyOf(row.scope), bucket = byScope.get(key)
    if (bucket === undefined) byScope.set(key, [row]); else bucket.push(row)
  }
  const proposals: MemoryProposal[] = []
  for (const group of byScope.values()) {
    if (proposals.length >= maxDrafts || group.length < 2) continue
    const activeIds = new Set(group.map(r => r.id))
    for (const cluster of consolidateEpisodicCluster(group)) {
      if (proposals.length >= maxDrafts || cluster.mergedCount < 2) continue
      const memberIds = cluster.sourceIds.filter(id => activeIds.has(id)), text = cluster.canonicalText.trim()
      if (memberIds.length < 2 || hasEquivalentPendingMergeDraft(document.drafts, memberIds) || text.length < 4) continue
      if (isTombstoned(text, cluster.representative.scope)) continue
      try { refuseSecrets(text) } catch (error: unknown) {
        if (error instanceof TypeError || error instanceof ReferenceError) throw error
        continue
      }
      proposals.push({
        category: cluster.representative.category, text, scope: { ...cluster.representative.scope },
        merge: memberIds, sourceIds: memberIds, trustTier: 'T2_CONSOLIDATED',
        ...pickDefined({ domain: cluster.representative.domain, kind: cluster.representative.kind, topic: cluster.representative.topic }),
        source: { kind: 'owner-ui', operationId: randomUUID(), detail: '空闲情景聚类自动合并草稿', nature: 'reported' },
      })
    }
  }
  return proposals
}

/**
 * 为 {@link MemoryIdleScheduler} 注册 L1 维护任务（SQLite 空闲整理、只写草稿的 Dream Hygiene、情景聚类巩固）与 L2 缺失向量回填任务。
 * @param scheduler - 记忆存储拥有的协作式空闲调度器。
 * @param deps - 存储只读状态探针、只写草稿回调、墓碑检测、SQLite 维护与向量预热依赖。
 * @returns 无返回值（所有任务均通过 `scheduler.register` 完成注册）。
 */
export function registerStoreIdleTasks(scheduler: MemoryIdleScheduler, deps: {
  readonly runCoreDbMaintenance: () => void
  readonly getMemories: () => MemoryDocument
  readonly inspectHealth: () => MemoryHealthReport
  readonly getRecord: (id: MemoryId) => MemoryRecord | undefined
  readonly listLowReliabilityProceduralIds: () => readonly MemoryId[]
  readonly isTombstoned: (text: string, scope: MemoryScope) => boolean
  readonly getCommitSeq: () => number
  readonly getPolicyEpoch: () => number
  readonly mutateDraftOnly: <T>(change: (doc: MemoryDocument) => T, signal?: AbortSignal, writeGate?: WriteGateSnapshot) => Promise<T>
  readonly isEmbeddingEnabled: () => boolean
  readonly getPendingBackfillIds: () => readonly MemoryId[]
  readonly warmVectorsAsync: (signal: AbortSignal, maxCards: number) => Promise<unknown>
}): void {
  const stageDraft = (proposal: MemoryProposal, signal: AbortSignal, writeGate?: WriteGateSnapshot) => {
    validateProposalWriteInputs({ input: proposal })
    return deps.mutateDraftOnly((doc) => {
      const before = doc.drafts.length
      const staged = applyProposeInDocument({ document: doc, input: proposal, draftReason: 'dream-hygiene' })
      return doc.drafts.length > before ? staged : undefined
    }, signal, writeGate)
  }
  scheduler.register({ id: 'core-db-maintenance', tier: 'L1', minIntervalMs: 300_000, run: () => { deps.runCoreDbMaintenance() } })
  scheduler.register({
    id: 'dream-hygiene-staging', tier: 'L1', minIntervalMs: 600_000,
    shouldRun: () => deps.getMemories().records.length >= 2 && deps.getMemories().drafts.filter(d => d.draftReason === 'dream-hygiene').length < 3,
    run: async (taskCtx) => {
      await runDreamHygieneStaging({
        sink: {
          inspectHealth: deps.inspectHealth, listPendingDrafts: () => deps.getMemories().drafts, getRecord: deps.getRecord,
          listLowReliabilityProceduralIds: deps.listLowReliabilityProceduralIds, isTombstonedText: deps.isTombstoned,
          stageMergeDraft: (proposal, sig) => stageDraft(proposal, sig),
        },
        signal: taskCtx.signal, maxDrafts: 2,
      })
    },
  })
  scheduler.register({
    id: 'episodic-cluster-consolidation', tier: 'L1', minIntervalMs: 300_000,
    shouldRun: () => deps.getMemories().records.filter(r =>
      r.status === 'active' && (r.category === 'shared_experience' || r.tier === 'short_term') && (r.sourceIds?.length ?? 0) <= 1).length >= 15,
    run: async (taskCtx) => {
      const proposals = collectEpisodicConsolidationProposals({ document: deps.getMemories(), isTombstoned: deps.isTombstoned })
      const writeGate = captureWriteGateSnapshot(deps.getCommitSeq(), deps.getPolicyEpoch())
      for (const proposal of proposals) {
        if (taskCtx.signal.aborted) break
        try { await stageDraft(proposal, taskCtx.signal, writeGate) } catch (error: unknown) {
          if (error instanceof WriteGateStaleError) break
          throw error
        }
      }
    },
  })
  scheduler.register({
    id: 'semantic-vector-backfill', tier: 'L2',
    shouldRun: () => deps.isEmbeddingEnabled() && deps.getPendingBackfillIds().length > 0,
    run: async (taskCtx) => {
      const ids = deps.getPendingBackfillIds()
      if (ids.length > 0) await deps.warmVectorsAsync(taskCtx.signal, Math.min(32, ids.length))
    },
  })
}
