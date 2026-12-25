/** 记忆健康体检、Auto-Dream 2.0 维护暂存、账本只读校验、FSRS 到期复测列表与子代理 Lead-Gate 结算编排。 */

import { SessionId } from '@deepseek-ai/dsh-session'
import { refuseDeniedWrite } from './authority.ts'
import type { CausalRippleAlert } from './causal-belief-ripple.ts'
import { openCoreDb } from './core-db.ts'
import { loadCoreMemoryState } from './core-memory-dao.ts'
import { runDreamHygieneStaging } from './dream-hygiene.ts'
import { parseMemories, type MemoryDocument } from './durable.ts'
import { visible as inScope } from './evolution.ts'
import {
  buildAutonomousRecoveryProposal,
  MAX_AUTO_STAGED_RECOVERY_PENDING_DRAFTS,
  type AutonomousRecoveryDraftInput,
} from './experience.ts'
import { pickDefined } from './internal-helpers.ts'
import { computeEffectiveTier, selectExpiredShortTermIds } from './memory-governance.ts'
import { applyConflictResolutionInDocument } from './memory-governance-ops.ts'
import { inspectMemoryHealth } from './memory-health.ts'
import { buildMemoryTopicDirectory } from './memory-index-dir.ts'
import {
  buildPedagogyTransferProposal,
  planPedagogyTransferOutcome,
  type ParsedPedagogyTransferCheck,
} from './pedagogy-bridge.ts'
import type {
  ConflictArbitrationAction, MemoryContradictionPair, MemoryPreference, MemoryRecord, MemoryView, MemoryDraft, MemoryHealthReport,
  MemoryDreamHygieneResult, MemoryId, MemoryLedgerReport, MemoryProposal, MemoryWriteResult, ResolveConflictResult,
} from './types.ts'
import type { MemoryRuntimeDb } from './runtime-db.ts'
import { resolveActiveSlotProfile } from './slot-firewall.ts'
import { renderCoreContextFromRecords, selectDueStudyReviews } from './store-context.ts'
import { ledgerIssues } from './store-evolution.ts'
import { applyProposeInDocument, executeSubagentSettlementPlan, planSubagentSettlement } from './store-lifecycle.ts'
import { validateProposalWriteInputs, type WorkspaceLivenessCoordinator } from './store-policy.ts'
import type { MemoryRecallEngine } from './store-recall.ts'
import type { MemoryUsageTracker } from './store-usage.ts'
import { memoryValidity } from './validity.ts'

/** 只读核对 `avenlo-core.sqlite` 长期记忆账本完整性；不修改、不修复、不写审计。 */
export function verifyMemoryLedger(dbPathOrDir: string, signal?: AbortSignal): Promise<MemoryLedgerReport> {
  if (signal?.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
  let document: MemoryDocument
  try {
    document = loadCoreMemoryState(openCoreDb(dbPathOrDir), { allowRecovery: false }).memories
  } catch (error) {
    const reason = error instanceof SyntaxError ? 'JSON 语法无效' : error instanceof Error ? error.message : String(error)
    return Promise.resolve({ ok: false, records: 0, drafts: 0, evolutions: 0, issues: [`记忆账本读取或解析失败：${reason}`] })
  }
  if (signal?.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
  const issues = ledgerIssues(document)
  return Promise.resolve({
    ok: issues.length === 0, records: document.records.length,
    drafts: document.drafts.length, evolutions: document.evolutions.length, issues,
  })
}

/**
 * 仅针对指定候选命中子集执行 0-LLM 冲突检测，避免 `pre-step` 触发全库健康体检、波纹告警与代码漂移扫描。
 * @param records - 当前回合预召回或检索命中的记忆记录子集。
 * @param nowMs - 可选判定基准时间戳（毫秒），默认取当前系统时间。
 * @returns 命中子集内部检测到的冲突记忆对列表。
 */
export function detectScopedHitContradictions(
  records: readonly MemoryRecord[],
  nowMs = Date.now(),
): readonly MemoryContradictionPair[] {
  if (records.length < 2) return []
  return inspectMemoryHealth({
    records,
    preferences: [],
    topicBuckets: [],
    nowMs,
    maxDuplicates: 0,
    maxAttention: 0,
    maxRot: 0,
    maxCodeDrifted: 0,
  }).contradictions
}

/** 执行 0-Token 确定性记忆健康与抗腐化审计，返回重复聚类、潜在冲突、待复核项、衰减候选项与第三层主题目录。 */
export function inspectStoreHealth(params: {
  readonly memories: MemoryDocument
  readonly preferences: readonly MemoryPreference[]
  readonly maxBytes: number
  readonly recallEngine: MemoryRecallEngine
  readonly usageTracker: MemoryUsageTracker
  readonly liveness: WorkspaceLivenessCoordinator
  readonly recordVisible: (record: MemoryRecord, view?: MemoryView) => boolean
  readonly resolvedView?: MemoryView
  readonly nowMs: number
  readonly rippleAlerts?: readonly CausalRippleAlert[]
}): MemoryHealthReport {
  const { memories, preferences, maxBytes, recallEngine, usageTracker, liveness, recordVisible, resolvedView, nowMs } = params
  const liveIndex = recallEngine.getLiveIndex(memories)
  const rawScopedRecords = resolvedView === undefined ? memories.records : memories.records.filter(r => recordVisible(r, resolvedView))
  const scopedRecords = rawScopedRecords.map(r => (liveIndex.isValid(r.id) ? usageTracker.overlayUsage(r) : r))
  const activeRecords = scopedRecords.filter(r => liveIndex.isValid(r.id))
  const dirMtimeMemo = new Map<string, number>()
  const findCodeDriftedPaths = (record: MemoryRecord) => liveness.findCodeDriftedPaths(record, nowMs, dirMtimeMemo)
  const isCodeDrifted = (record: MemoryRecord): boolean => findCodeDriftedPaths(record) !== undefined
  const wsRoot = resolvedView?.workspaceId === undefined ? undefined : liveness.resolveRoot(resolvedView.workspaceId)
  const activeSlotProfile = resolvedView?.workspaceId === undefined ? undefined : resolveActiveSlotProfile({
    ...pickDefined({ workspaceRoot: wsRoot, manifestCache: wsRoot === undefined ? undefined : liveness.manifestCache }),
    workspaceRecords: activeRecords.filter(r => r.scope.kind === 'workspace' && !isCodeDrifted(r)),
  })
  const { ids: coreIds } = renderCoreContextFromRecords({
    approvedRecords: activeRecords, preferences, maxBytesCap: maxBytes,
    sessionId: resolvedView?.sessionId ?? SessionId('owner-health-audit'),
    visible: new Set<number>(), now: nowMs, utilityScoreOf: id => usageTracker.utilityScoreOf(id), isCodeDrifted,
    ...pickDefined({ activeSlotProfile }),
  })
  const topicBuckets = buildMemoryTopicDirectory({ approvedRecords: activeRecords, coreIds })
  const baseReport = inspectMemoryHealth({
    records: scopedRecords, preferences, isValid: liveIndex.isValid, coreIds, topicBuckets, nowMs, findCodeDriftedPaths,
  })
  const flakyProcedures = usageTracker.listLowReliabilityProceduralItems(activeRecords)
  const rippleAlerts = params.rippleAlerts ?? []
  if (flakyProcedures.length === 0 && rippleAlerts.length === 0) return baseReport
  return {
    ...baseReport,
    summary: {
      ...baseReport.summary,
      ...pickDefined({ flakyProceduralCount: flakyProcedures.length > 0 ? flakyProcedures.length : undefined }),
    },
    ...pickDefined({
      flakyProcedures: flakyProcedures.length > 0 ? flakyProcedures : undefined,
      rippleAlerts: rippleAlerts.length > 0 ? rippleAlerts : undefined,
    }),
  }
}

/** 执行 Auto-Dream 2.0 睡眠期/手动安全维护：基于实时健康审计幂等暂存人工可审阅合并草稿。 */
export async function runStoreDreamHygiene(params: {
  readonly resolvedView?: MemoryView
  readonly signal?: AbortSignal
  readonly maxDrafts?: number
  readonly beforeCommit?: () => void
  readonly syncReadOnly: () => Promise<boolean>
  readonly inspectHealth: () => MemoryHealthReport
  readonly getMemories: () => MemoryDocument
  readonly listApproved: (view?: MemoryView) => MemoryRecord[]
  readonly getRecord: (id: MemoryId, view?: MemoryView) => MemoryRecord | undefined
  readonly usageTracker: MemoryUsageTracker
  readonly isPinned?: (id: MemoryId) => boolean
  readonly isFactPinned?: (factId: MemoryId) => boolean
  readonly mutateRecords?: (change: (doc: MemoryDocument) => MemoryId[], stageSignal?: AbortSignal) => Promise<MemoryId[]>
  readonly cleanupExpiredShortTermIds?: (ids: readonly MemoryId[], signal: AbortSignal) => Promise<readonly MemoryId[]>
  readonly isTombstonedText?: (text: string, scope: MemoryRecord['scope']) => boolean
  readonly stageProposal: (proposal: MemoryProposal, signal: AbortSignal) => Promise<MemoryDraft | undefined>
}): Promise<MemoryDreamHygieneResult> {
  const { resolvedView, signal, syncReadOnly, inspectHealth, getMemories, listApproved, getRecord, usageTracker, stageProposal } = params
  await syncReadOnly().catch(() => false)
  const resolveExpiredShortTerm = (): readonly MemoryId[] => {
    const activePool = resolvedView === undefined ? getMemories().records : listApproved(resolvedView)
    const pinnedIds = new Set(activePool.filter(r => params.isPinned?.(r.id) === true).map(r => r.id))
    return selectExpiredShortTermIds(activePool, Date.now(), { pinnedIds })
  }
  const { mutateRecords } = params
  const cleanupHandler = params.cleanupExpiredShortTermIds ?? (
    mutateRecords === undefined
      ? undefined
      : (ids: readonly MemoryId[], stageSignal: AbortSignal) => mutateRecords(
        doc => flagExpiredShortTermRecordsInDocument(doc, ids, params.isFactPinned ?? (() => false)),
        stageSignal,
      )
  )
  return runDreamHygieneStaging({
    sink: {
      inspectHealth,
      listPendingDrafts: () => {
        const drafts = getMemories().drafts
        return resolvedView === undefined ? drafts : drafts.filter(d => d.scope === undefined || inScope(d.scope, resolvedView))
      },
      getRecord: id => getRecord(id, resolvedView),
      listLowReliabilityProceduralIds: () => usageTracker.listLowReliabilityProceduralIds(
        resolvedView === undefined ? getMemories().records : listApproved(resolvedView),
      ),
      listExpiredShortTermIds: resolveExpiredShortTerm,
      ...pickDefined({
        isTombstonedText: params.isTombstonedText,
        cleanupExpiredShortTermIds: cleanupHandler,
      }),
      stageMergeDraft: (proposal, stageSignal) => {
        validateProposalWriteInputs({ input: proposal })
        return stageProposal(proposal, stageSignal)
      },
    },
    signal: signal ?? new AbortController().signal,
    ...pickDefined({ maxDrafts: params.maxDrafts, sessionId: resolvedView?.sessionId }),
  })
}

/** 在持锁文档中将过期零命中短期非置顶记忆安全标为 `stale_suspect`（豁免 `T0_OWNER` 与置顶条目）。 */
export function flagExpiredShortTermRecordsInDocument(
  document: MemoryDocument,
  ids: readonly MemoryId[],
  isFactPinned: (factId: MemoryId) => boolean,
): MemoryId[] {
  if (ids.length === 0) return []
  const idSet = new Set(ids)
  const flagged: MemoryId[] = []
  for (const row of document.records) {
    if (!idSet.has(row.id) || row.status !== 'active' || row.trustTier === 'T0_OWNER') continue
    if (isFactPinned(row.factId)) continue
    if ((row.reuseCount ?? row.useCount) > 0 || computeEffectiveTier(row) !== 'short_term') continue
    row.status = 'stale_suspect'
    flagged.push(row.id)
  }
  return flagged
}

/** 统一执行记忆对冲突仲裁并回写波纹演进状态与变更事件。 */
export async function executeResolveConflictPairInStore(params: {
  readonly olderId: MemoryId
  readonly newerId: MemoryId
  readonly action: ConflictArbitrationAction
  readonly mutate: <T>(change: (doc: MemoryDocument) => T) => Promise<T>
  readonly getAllRecords: () => readonly MemoryRecord[]
  readonly recordEvolutionMutation: (detail: {
    readonly restoredOrAdded: readonly MemoryRecord[]
    readonly oldRecords: readonly MemoryRecord[]
    readonly retiredIds: readonly MemoryId[]
    readonly allActiveRecords: readonly MemoryRecord[]
  }) => void
  readonly onMemoryChanged?: (detail: { readonly kind: 'correct'; readonly affectedIds: readonly MemoryId[] }) => void
}): Promise<ResolveConflictResult> {
  const res = await params.mutate(
    doc => applyConflictResolutionInDocument({
      records: doc.records,
      evolutions: doc.evolutions,
      olderId: params.olderId,
      newerId: params.newerId,
      action: params.action,
    }),
  )
  if (res.result.keptIds.length === 0 && res.result.retiredIds.length === 0) return res.result
  const active = params.getAllRecords().filter(r => r.status === 'active')
  params.recordEvolutionMutation({
    restoredOrAdded: [...res.updatedRecords],
    oldRecords: [...res.retiredRecords],
    retiredIds: res.result.retiredIds,
    allActiveRecords: active,
  })
  params.onMemoryChanged?.({ kind: 'correct', affectedIds: [...res.result.retiredIds] })
  return res.result
}

/** 列出当前已到期或濒临遗忘的学习域错题/薄弱点，按 FSRS-6 反向紧迫度降序排列。 */
export function listStoreDueStudyReviews(params: {
  readonly memories: MemoryDocument
  readonly usageTracker: MemoryUsageTracker
  readonly approvedForView?: readonly MemoryRecord[]
  readonly limit: number
  readonly nowMs: number
}): { readonly record: MemoryRecord; readonly urgency: number }[] {
  if (params.approvedForView !== undefined) return selectDueStudyReviews(params.approvedForView, params.limit, params.nowMs)
  const active = memoryValidity(params.memories)
  return selectDueStudyReviews(
    params.memories.records.filter(r => active(r.id)).map(r => params.usageTracker.overlayUsage(r)),
    params.limit, params.nowMs,
  )
}

type SubagentSettleParams = {
  readonly rootSessionId: SessionId
  readonly view: MemoryView
  readonly signal?: AbortSignal
  readonly resolveView: (view: MemoryView) => MemoryView
  readonly runtimeDb: MemoryRuntimeDb
  readonly proposeDraft: (
    proposal: MemoryProposal, resolvedView: MemoryView, sourceText: string, draftReason: MemoryDraft['draftReason'],
  ) => Promise<MemoryDraft>
  readonly commitDirect: (
    proposal: MemoryProposal, resolvedView: MemoryView, sourceText: string, baseCommitSeq: number,
  ) => Promise<MemoryWriteResult>
}

/** 按根会话串行加锁并执行子代理提案 Lead-Gate 结算。 */
export class SubagentSettlementCoordinator {
  private readonly settleLocks = new Map<string, Promise<unknown>>()

  /** 序列化并执行指定根会话的全部待结算子代理提案。 */
  settle(
    params: SubagentSettleParams,
  ): Promise<{ readonly committed: MemoryRecord[]; readonly drafts: MemoryDraft[]; readonly abstained: number }> {
    const prev = this.settleLocks.get(params.rootSessionId) ?? Promise.resolve()
    const run = prev.then(() => this.settleLocked(params))
    const cleanup = run.then(() => {}, () => {}).finally(() => {
      if (this.settleLocks.get(params.rootSessionId) === cleanup) this.settleLocks.delete(params.rootSessionId)
    })
    this.settleLocks.set(params.rootSessionId, cleanup)
    return run
  }

  private async settleLocked(params: SubagentSettleParams): Promise<{
    readonly committed: MemoryRecord[]
    readonly drafts: MemoryDraft[]
    readonly abstained: number
  }> {
    const resolvedView = params.resolveView(params.view)
    const pending = params.runtimeDb.listPendingSubagentProposals(params.rootSessionId)
    if (pending.length === 0) return { committed: [], drafts: [], abstained: 0 }
    const plan = planSubagentSettlement(pending, params.rootSessionId, resolvedView)
    return executeSubagentSettlementPlan({
      plan,
      ...pickDefined({ signal: params.signal }),
      proposeDraft: (entry, reasonOverride) =>
        params.proposeDraft(entry.proposal, resolvedView, entry.sourceText, reasonOverride ?? entry.draftReason),
      commitDirect: entry => params.commitDirect(entry.proposal, resolvedView, entry.sourceText, entry.baseCommitSeq),
      markStatus: (proposalId, status) => { params.runtimeDb.markSubagentProposalStatus(proposalId, status) },
    })
  }

  /** 列出当前仍在等待中的结算锁 Promise，供 `MemoryStore.idle()` 排空使用。 */
  pendingPromises(): IterableIterator<Promise<unknown>> { return this.settleLocks.values() }
}

/** 从已验证的 `'avenlo/pedagogy-transfer-check'` 事件原子暂存一条幂等、可审阅的学习草稿。 */
export function stagePedagogyTransferDraftInStore(params: {
  readonly payload: ParsedPedagogyTransferCheck
  readonly view: MemoryView
  readonly resolveView: (view: MemoryView) => MemoryView
  readonly mutateDraft: (change: (document: MemoryDocument) => MemoryDraft | undefined) => Promise<MemoryDraft | undefined>
}): Promise<MemoryDraft | undefined> {
  return params.mutateDraft((document) => {
    const resolvedView = params.resolveView(params.view)
    const active = memoryValidity(document)
    const planned = buildPedagogyTransferProposal({
      payload: params.payload, view: resolvedView, existingDrafts: document.drafts,
      existingActiveRecords: document.records.filter(row => active(row.id) && inScope(row.scope, resolvedView)),
    })
    if (planned === undefined) return undefined
    validateProposalWriteInputs({ input: planned.proposal })
    const staged = applyProposeInDocument({
      document, input: planned.proposal, resolvedView, draftReason: planned.draftReason,
    })
    parseMemories(document)
    return staged
  })
}

/** 闭环处理已验证的教学迁移校验事件：存在匹配卡则更新 FSRS 复测状态，否则幂等暂存学习草稿。 */
export async function applyPedagogyTransferCheckInStore(params: {
  readonly payload: ParsedPedagogyTransferCheck
  readonly view: MemoryView
  readonly signal?: AbortSignal
  readonly allowDraftStaging?: boolean
  readonly syncReadOnly: () => Promise<boolean>
  readonly resolveView: (view: MemoryView) => MemoryView
  readonly getMemories: () => MemoryDocument
  readonly recordStudyReview: (
    id: MemoryId, rating: 1 | 2 | 3 | 4,
  ) => Promise<{ readonly record: MemoryRecord; readonly promotedToMastered: boolean }>
  readonly stageDraft: () => Promise<MemoryDraft | undefined>
}): Promise<{
  readonly staged?: MemoryDraft
  readonly reviewed?: { readonly record: MemoryRecord; readonly promotedToMastered: boolean }
}> {
  await params.syncReadOnly().catch(() => false)
  params.signal?.throwIfAborted()
  const resolvedView = params.resolveView(params.view)
  const memories = params.getMemories(), active = memoryValidity(memories)
  const planned = planPedagogyTransferOutcome({
    payload: params.payload, view: resolvedView, existingDrafts: memories.drafts,
    existingActiveRecords: memories.records.filter(row => active(row.id) && inScope(row.scope, resolvedView)),
  })
  if (planned === undefined) return {}
  if (planned.kind === 'review') return { reviewed: await params.recordStudyReview(planned.recordId, planned.rating) }
  if (params.allowDraftStaging === false) return {}
  return pickDefined({ staged: await params.stageDraft() })
}

/**
 * 从已验证的工具纠错恢复链原子暂存一条幂等、可审阅的 `pitfall` 草稿。
 * @param params - 恢复候选输入、视图、视图解析器及锁内文档变更执行器。
 * @returns 新暂存的恢复坑点草稿，若达到待审上限或已存在等价项则返回 `undefined`。
 */
export function stageAutonomousRecoveryDraftInStore(params: {
  readonly input: AutonomousRecoveryDraftInput
  readonly view: MemoryView
  readonly resolveView: (view: MemoryView) => MemoryView
  readonly mutateDraft: (change: (document: MemoryDocument) => MemoryDraft | undefined) => Promise<MemoryDraft | undefined>
}): Promise<MemoryDraft | undefined> {
  return params.mutateDraft((document) => {
    if (document.drafts.length >= MAX_AUTO_STAGED_RECOVERY_PENDING_DRAFTS) return undefined
    for (const userText of params.input.userTexts ?? []) {
      if (userText.trim().length === 0) continue
      validateProposalWriteInputs({
        input: {
          category: 'user_fact',
          text: userText,
          source: { sessionId: params.view.sessionId, seqs: [], detail: 'user', nature: 'reported' },
        },
      })
      refuseDeniedWrite(userText)
    }
    const resolvedView = params.resolveView(params.view)
    const active = memoryValidity(document)
    const activeInView = document.records.filter(row => active(row.id) && inScope(row.scope, resolvedView))
    const planned = buildAutonomousRecoveryProposal({
      candidate: params.input.candidate,
      view: resolvedView,
      existingDrafts: document.drafts,
      existingActiveRecords: activeInView,
    })
    if (planned === undefined) return undefined
    validateProposalWriteInputs({ input: planned.proposal })
    refuseDeniedWrite(planned.proposal.text)
    refuseDeniedWrite(planned.proposal.source.detail)
    const staged = applyProposeInDocument({
      document,
      input: planned.proposal,
      resolvedView,
      draftReason: planned.draftReason,
    })
    parseMemories(document)
    return staged
  })
}
