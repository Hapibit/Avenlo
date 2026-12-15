/** 记忆健康体检、Auto-Dream 2.0 维护暂存、账本只读校验、FSRS 到期复测列表与子代理 Lead-Gate 结算编排。 */

import { SessionId } from '@deepseek-ai/dsh-session'
import { refuseDeniedWrite } from './authority.ts'
import { runDreamHygieneStaging } from './dream-hygiene.ts'
import { parseMemories, readDocument, type MemoryDocument } from './durable.ts'
import { visible as inScope } from './evolution.ts'
import {
  buildAutonomousRecoveryProposal,
  MAX_AUTO_STAGED_RECOVERY_PENDING_DRAFTS,
  type AutonomousRecoveryDraftInput,
} from './experience.ts'
import { inspectMemoryHealth } from './memory-health.ts'
import { buildMemoryTopicDirectory } from './memory-index-dir.ts'
import {
  buildPedagogyTransferProposal,
  planPedagogyTransferOutcome,
  type ParsedPedagogyTransferCheck,
} from './pedagogy-bridge.ts'
import type { MemoryPreference, MemoryRecord, MemoryView, MemoryDraft, MemoryHealthReport, MemoryDreamHygieneResult, MemoryId, MemoryLedgerReport, MemoryProposal, MemoryWriteResult } from './types.ts'
import type { MemoryRuntimeDb, SubagentProposalRecord } from './runtime-db.ts'
import { resolveActiveSlotProfile } from './slot-firewall.ts'
import { renderCoreContextFromRecords, selectDueStudyReviews } from './store-context.ts'
import { ledgerIssues } from './store-evolution.ts'
import { applyProposeInDocument, executeSubagentSettlementPlan, planSubagentSettlement } from './store-lifecycle.ts'
import { emptyMemories, validateProposalWriteInputs, type WorkspaceLivenessCoordinator } from './store-policy.ts'
import type { MemoryRecallEngine } from './store-recall.ts'
import type { MemoryUsageTracker } from './store-usage.ts'
import { memoryValidity } from './validity.ts'

/**
 * 只读核对长期账本完整性；重新读取文件，不修改、不修复、不写审计。
 * @param memoryFile - `memories.json` 文件路径。
 * @param signal - 读取前后的取消信号；取消照常抛出，文件损坏则返回报告。
 * @returns 记录/草稿/演化数量、逐条可读问题与整体结论；读取失败也是报告而不是崩溃。
 */
export async function verifyMemoryLedger(memoryFile: string, signal?: AbortSignal): Promise<MemoryLedgerReport> {
  signal?.throwIfAborted()
  let document: MemoryDocument
  try {
    document = await readDocument(memoryFile, parseMemories, emptyMemories)
  } catch (error) {
    // 语法错误信息可能回显文件片段；只报告类别，字段错误保留其可读原因。
    const reason = error instanceof SyntaxError ? 'JSON 语法无效' : error instanceof Error ? error.message : String(error)
    return { ok: false, records: 0, drafts: 0, evolutions: 0, issues: [`记忆账本读取或解析失败：${reason}`] }
  }
  signal?.throwIfAborted()
  const issues = ledgerIssues(document)
  return {
    ok: issues.length === 0,
    records: document.records.length,
    drafts: document.drafts.length,
    evolutions: document.evolutions.length,
    issues,
  }
}

/**
 * 执行 0-Token 确定性记忆健康与抗腐化审计，返回重复聚类、潜在冲突、待复核项、衰减候选项与第三层主题目录。
 * @param params - 账本快照、偏好、视图过滤、效用/活性依赖及基准时间。
 * @returns 结构化的记忆健康审计报告。
 */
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
}): MemoryHealthReport {
  const {
    memories, preferences, maxBytes, recallEngine, usageTracker, liveness,
    recordVisible, resolvedView, nowMs,
  } = params
  const liveIndex = recallEngine.getLiveIndex(memories)
  const rawScopedRecords = resolvedView === undefined
    ? memories.records
    : memories.records.filter(r => recordVisible(r, resolvedView))
  const scopedRecords = rawScopedRecords.map(r => (liveIndex.isValid(r.id) ? usageTracker.overlayUsage(r) : r))
  const activeRecords = scopedRecords.filter(r => liveIndex.isValid(r.id))
  const dirMtimeMemo = new Map<string, number>()
  const findCodeDriftedPaths = (record: MemoryRecord): readonly string[] | undefined =>
    liveness.findCodeDriftedPaths(record, nowMs, dirMtimeMemo)
  const isCodeDrifted = (record: MemoryRecord): boolean => findCodeDriftedPaths(record) !== undefined
  const wsRoot = resolvedView?.workspaceId === undefined ? undefined : liveness.resolveRoot(resolvedView.workspaceId)
  const activeSlotProfile = resolvedView?.workspaceId === undefined
    ? undefined
    : resolveActiveSlotProfile({
      ...(wsRoot === undefined ? {} : { workspaceRoot: wsRoot, manifestCache: liveness.manifestCache }),
      workspaceRecords: activeRecords.filter(r => r.scope.kind === 'workspace' && !isCodeDrifted(r)),
    })
  const { ids: coreIds } = renderCoreContextFromRecords({
    approvedRecords: activeRecords,
    preferences,
    maxBytesCap: maxBytes,
    sessionId: resolvedView?.sessionId ?? SessionId('owner-health-audit'),
    visible: new Set<number>(),
    now: nowMs,
    utilityScoreOf: id => usageTracker.utilityScoreOf(id),
    isCodeDrifted,
    ...(activeSlotProfile === undefined ? {} : { activeSlotProfile }),
  })
  const topicBuckets = buildMemoryTopicDirectory({
    approvedRecords: activeRecords,
    coreIds,
  })
  const baseReport = inspectMemoryHealth({
    records: scopedRecords,
    preferences,
    isValid: liveIndex.isValid,
    coreIds,
    topicBuckets,
    nowMs,
    findCodeDriftedPaths,
  })
  const flakyProcedures = usageTracker.listLowReliabilityProceduralItems(activeRecords)
  if (flakyProcedures.length === 0) return baseReport
  return {
    ...baseReport,
    summary: {
      ...baseReport.summary,
      flakyProceduralCount: flakyProcedures.length,
    },
    flakyProcedures,
  }
}

/**
 * 执行 Auto-Dream 2.0 睡眠期/手动安全维护：基于实时健康审计幂等暂存人工可审阅合并草稿。
 * @param params - 健康审计回调、草稿读取与安全暂存原语、磁盘同步及选项。
 * @returns 健康报告、本次新暂存合并草稿回执与幂等跳过计数。
 */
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
  readonly stageProposal: (proposal: MemoryProposal, signal: AbortSignal) => Promise<MemoryDraft | undefined>
}): Promise<MemoryDreamHygieneResult> {
  const {
    resolvedView, signal, syncReadOnly, inspectHealth, getMemories,
    listApproved, getRecord, usageTracker, stageProposal,
  } = params
  const effectiveSignal = signal ?? new AbortController().signal
  await syncReadOnly().catch(() => false)
  return runDreamHygieneStaging({
    sink: {
      inspectHealth,
      listPendingDrafts: () => {
        const drafts = getMemories().drafts
        return resolvedView === undefined
          ? drafts
          : drafts.filter(d => d.scope === undefined || inScope(d.scope, resolvedView))
      },
      getRecord: id => getRecord(id, resolvedView),
      listLowReliabilityProceduralIds: () => {
        const visibleRecords = resolvedView === undefined
          ? getMemories().records
          : listApproved(resolvedView)
        return usageTracker.listLowReliabilityProceduralIds(visibleRecords)
      },
      stageMergeDraft: (proposal, stageSignal) => {
        validateProposalWriteInputs({ input: proposal })
        return stageProposal(proposal, stageSignal)
      },
    },
    signal: effectiveSignal,
    ...(params.maxDrafts === undefined ? {} : { maxDrafts: params.maxDrafts }),
    ...(resolvedView === undefined ? {} : { sessionId: resolvedView.sessionId }),
  })
}

/**
 * 列出当前已到期或濒临遗忘的学习域错题/薄弱点，按 FSRS-6 反向紧迫度降序排列。
 * @param params - 记忆文档、效用追踪器、视图过滤函数及上限/基准时间。
 * @returns 排序并截取后的到期学习条目及紧迫度数组。
 */
export function listStoreDueStudyReviews(params: {
  readonly memories: MemoryDocument
  readonly usageTracker: MemoryUsageTracker
  readonly approvedForView?: readonly MemoryRecord[]
  readonly limit: number
  readonly nowMs: number
}): { readonly record: MemoryRecord; readonly urgency: number }[] {
  if (params.approvedForView !== undefined) {
    return selectDueStudyReviews(params.approvedForView, params.limit, params.nowMs)
  }
  const active = memoryValidity(params.memories)
  const allActive = params.memories.records
    .filter(record => active(record.id))
    .map(record => params.usageTracker.overlayUsage(record))
  return selectDueStudyReviews(allActive, params.limit, params.nowMs)
}

/** 按根会话串行加锁并执行子代理提案 Lead-Gate 结算。 */
export class SubagentSettlementCoordinator {
  private readonly settleLocks = new Map<string, Promise<unknown>>()

  /**
   * 序列化并执行指定根会话的全部待结算子代理提案。
   * @param params - 根会话、视图解析、SQLite 内核及提交/暂存回调。
   * @returns 直接提交的记录、转入草稿列表与冲突弃权计数。
   */
  settle(params: {
    readonly rootSessionId: SessionId
    readonly view: MemoryView
    readonly signal?: AbortSignal
    readonly resolveView: (view: MemoryView) => MemoryView
    readonly runtimeDb: MemoryRuntimeDb
    readonly proposeDraft: (
      proposal: MemoryProposal,
      resolvedView: MemoryView,
      sourceText: string,
      draftReason: MemoryDraft['draftReason'],
    ) => Promise<MemoryDraft>
    readonly commitDirect: (
      proposal: MemoryProposal,
      resolvedView: MemoryView,
      sourceText: string,
      baseCommitSeq: number,
    ) => Promise<MemoryWriteResult>
  }): Promise<{ readonly committed: MemoryRecord[]; readonly drafts: MemoryDraft[]; readonly abstained: number }> {
    const prev = this.settleLocks.get(params.rootSessionId) ?? Promise.resolve()
    const run = prev.then(() => this.settleLocked(params))
    const cleanup = run.then(() => {}, () => {}).finally(() => {
      if (this.settleLocks.get(params.rootSessionId) === cleanup) {
        this.settleLocks.delete(params.rootSessionId)
      }
    })
    this.settleLocks.set(params.rootSessionId, cleanup)
    return run
  }

  private async settleLocked(params: {
    readonly rootSessionId: SessionId
    readonly view: MemoryView
    readonly signal?: AbortSignal
    readonly resolveView: (view: MemoryView) => MemoryView
    readonly runtimeDb: MemoryRuntimeDb
    readonly proposeDraft: (
      proposal: MemoryProposal,
      resolvedView: MemoryView,
      sourceText: string,
      draftReason: MemoryDraft['draftReason'],
    ) => Promise<MemoryDraft>
    readonly commitDirect: (
      proposal: MemoryProposal,
      resolvedView: MemoryView,
      sourceText: string,
      baseCommitSeq: number,
    ) => Promise<MemoryWriteResult>
  }): Promise<{ readonly committed: MemoryRecord[]; readonly drafts: MemoryDraft[]; readonly abstained: number }> {
    const resolvedView = params.resolveView(params.view)
    const pending = params.runtimeDb.listPendingSubagentProposals(params.rootSessionId)
    if (pending.length === 0) return { committed: [], drafts: [], abstained: 0 }
    const plan = planSubagentSettlement(pending, params.rootSessionId, resolvedView)
    return executeSubagentSettlementPlan({
      plan,
      ...(params.signal === undefined ? {} : { signal: params.signal }),
      proposeDraft: (entry, reasonOverride) =>
        params.proposeDraft(entry.proposal, resolvedView, entry.sourceText, reasonOverride ?? entry.draftReason),
      commitDirect: entry =>
        params.commitDirect(entry.proposal, resolvedView, entry.sourceText, entry.baseCommitSeq),
      markStatus: (proposalId: string, status: SubagentProposalRecord['status']) => {
        params.runtimeDb.markSubagentProposalStatus(proposalId, status)
      },
    })
  }

  /**
   * 列出当前仍在等待中的结算锁 Promise，供 `MemoryStore.idle()` 排空使用。
   * @returns 挂起结算 Promise 迭代器。
   */
  pendingPromises(): IterableIterator<Promise<unknown>> {
    return this.settleLocks.values()
  }
}

/**
 * 从已验证的 `'avenlo/pedagogy-transfer-check'` 事件原子暂存一条幂等、可审阅的学习草稿。
 * @param params - 教学载荷、视图、视图解析器及锁内文档变更执行器。
 * @returns 新暂存的草稿，若幂等命中或无需暂存则返回 `undefined`。
 */
export function stagePedagogyTransferDraftInStore(params: {
  readonly payload: ParsedPedagogyTransferCheck
  readonly view: MemoryView
  readonly resolveView: (view: MemoryView) => MemoryView
  readonly mutateDraft: (change: (document: MemoryDocument) => MemoryDraft | undefined) => Promise<MemoryDraft | undefined>
}): Promise<MemoryDraft | undefined> {
  return params.mutateDraft((document) => {
    const resolvedView = params.resolveView(params.view)
    const active = memoryValidity(document)
    const activeInView = document.records.filter(row => active(row.id) && inScope(row.scope, resolvedView))
    const planned = buildPedagogyTransferProposal({
      payload: params.payload,
      view: resolvedView,
      existingDrafts: document.drafts,
      existingActiveRecords: activeInView,
    })
    if (planned === undefined) return undefined
    validateProposalWriteInputs({ input: planned.proposal })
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

/**
 * 闭环处理已验证的教学迁移校验事件：存在匹配卡则更新 FSRS 复测状态，否则幂等暂存学习草稿。
 * @param params - 校验载荷、视图、只读同步与复习/暂存操作回调。
 * @returns 实际执行的学习草稿暂存或 FSRS 复测回执。
 */
export async function applyPedagogyTransferCheckInStore(params: {
  readonly payload: ParsedPedagogyTransferCheck
  readonly view: MemoryView
  readonly signal?: AbortSignal
  readonly allowDraftStaging?: boolean
  readonly syncReadOnly: () => Promise<boolean>
  readonly resolveView: (view: MemoryView) => MemoryView
  readonly getMemories: () => MemoryDocument
  readonly recordStudyReview: (
    id: MemoryId,
    rating: 1 | 2 | 3 | 4,
  ) => Promise<{ readonly record: MemoryRecord; readonly promotedToMastered: boolean }>
  readonly stageDraft: () => Promise<MemoryDraft | undefined>
}): Promise<{
  readonly staged?: MemoryDraft
  readonly reviewed?: { readonly record: MemoryRecord; readonly promotedToMastered: boolean }
}> {
  await params.syncReadOnly().catch(() => false)
  params.signal?.throwIfAborted()
  const resolvedView = params.resolveView(params.view)
  const memories = params.getMemories()
  const active = memoryValidity(memories)
  const activeInView = memories.records.filter(row => active(row.id) && inScope(row.scope, resolvedView))
  const planned = planPedagogyTransferOutcome({
    payload: params.payload,
    view: resolvedView,
    existingDrafts: memories.drafts,
    existingActiveRecords: activeInView,
  })
  if (planned === undefined) return {}
  if (planned.kind === 'review') {
    const reviewed = await params.recordStudyReview(planned.recordId, planned.rating)
    return { reviewed }
  }
  if (params.allowDraftStaging === false) return {}
  const staged = await params.stageDraft()
  return staged === undefined ? {} : { staged }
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
