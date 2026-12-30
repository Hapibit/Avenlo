/** 记忆健康体检、Auto-Dream 2.0 维护暂存、账本只读校验、FSRS 到期复测列表与子代理 Lead-Gate 结算编排。 */

import { SessionId } from '@deepseek-ai/dsh-session'
import { refuseDeniedWrite } from './authority.ts'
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
import { errorMessage, pickDefined } from './internal-helpers.ts'
import { computeEffectiveTier, selectExpiredShortTermIds, SHORT_TERM_PROMOTION_REUSE_THRESHOLD } from './memory-governance.ts'
import { applyConflictResolutionInDocument } from './memory-governance-ops.ts'
import { inspectMemoryHealth } from './memory-health.ts'
import { buildMemoryTopicDirectory } from './memory-index-dir.ts'
import { promoteRepeatVerifiedRecoveryDraft } from './procedural-skill-lifecycle.ts'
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
  readonly demoteFlakyProceduralIds?: (ids: readonly MemoryId[], signal: AbortSignal) => Promise<readonly MemoryId[]>
  readonly isTombstonedText?: (text: string, scope: MemoryRecord['scope']) => boolean
  readonly stageProposal: (proposal: MemoryProposal, signal: AbortSignal) => Promise<MemoryDraft | undefined>
}): Promise<MemoryDreamHygieneResult> {
  const { resolvedView, signal, syncReadOnly, inspectHealth, getMemories, listApproved, getRecord, usageTracker, stageProposal } = params
  try {
    await syncReadOnly()
  } catch (error: unknown) {
    console.warn('[avenlo-memory] runStoreDreamHygiene syncReadOnly fallback:', errorMessage(error))
  }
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
  const demoteFlakyHandler = params.demoteFlakyProceduralIds ?? (
    mutateRecords === undefined
      ? undefined
      : (ids: readonly MemoryId[], stageSignal: AbortSignal) => mutateRecords(
        doc => demoteFlakyProceduralRecordsInDocument(doc, ids, params.isFactPinned ?? (() => false)),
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
        demoteFlakyProceduralIds: demoteFlakyHandler,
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

/** 在持锁文档中将过期短期非置顶记忆安全标为 `stale_suspect`（豁免 `T0_OWNER` 与置顶条目；单次未晋升按双倍闲置窗口放行）。 */
export function flagExpiredShortTermRecordsInDocument(
  document: MemoryDocument,
  ids: readonly MemoryId[],
  isFactPinned: (factId: MemoryId) => boolean,
  nowMs: number = Date.now(),
  maxIdleDays = 14,
): MemoryId[] {
  if (ids.length === 0) return []
  const singleUseMaxIdleDays = Math.max(1, maxIdleDays) * 2
  const idSet = new Set(ids)
  const flagged: MemoryId[] = []
  for (const row of document.records) {
    if (!idSet.has(row.id) || row.status !== 'active' || row.trustTier === 'T0_OWNER') continue
    if (isFactPinned(row.factId)) continue
    const effectiveReuse = Math.max(row.reuseCount ?? 0, row.useCount)
    if (effectiveReuse >= SHORT_TERM_PROMOTION_REUSE_THRESHOLD || computeEffectiveTier(row) !== 'short_term') continue
    if (effectiveReuse > 0) {
      const anchorMs = Date.parse(row.lastUsedAt || row.createdAt)
      const idleDays = Number.isFinite(anchorMs) ? Math.max(0, (nowMs - anchorMs) / 86_400_000) : 0
      if (idleDays < singleUseMaxIdleDays) continue
    }
    row.status = 'stale_suspect'
    flagged.push(row.id)
  }
  return flagged
}

/** `stale_suspect` 记录无人复核超过该天数后归档为冷层 `'expired'`。 */
export const DEFAULT_STALE_SUSPECT_ARCHIVE_DAYS = 30
/** 单次 L1 空闲切片最多归档的废弃 `stale_suspect` 条目上限。 */
export const DEFAULT_STALE_SUSPECT_ARCHIVE_LIMIT = 64

/**
 * 选取非置顶、非 `T0_OWNER` 且处于 `stale_suspect` 状态无人触达超过 `maxStaleDays`（默认 `30` 天）的待归档条目，
 * 按最低 `valueScore` 与最低复用次数优先排序并受 `maxBatch` 有界限制。
 * @param records - 当前热层或完整记忆记录列表。
 * @param nowMs - 判定基准时间戳（毫秒）。
 * @param options - 可选超时天数、批次上限与置顶判断回调。
 * @returns 待归档为 `'expired'` 的记忆 ID 列表。
 */
export function selectAbandonedStaleSuspectIds(
  records: readonly MemoryRecord[],
  nowMs: number = Date.now(),
  options: {
    readonly maxStaleDays?: number
    readonly maxBatch?: number
    readonly isFactPinned?: (factId: MemoryId) => boolean
  } = {},
): readonly MemoryId[] {
  const maxStaleDays = Math.max(1, options.maxStaleDays ?? DEFAULT_STALE_SUSPECT_ARCHIVE_DAYS)
  const maxBatch = Math.max(1, Math.trunc(options.maxBatch ?? DEFAULT_STALE_SUSPECT_ARCHIVE_LIMIT))
  const isFactPinned = options.isFactPinned ?? (() => false)
  const candidates: { readonly id: MemoryId; readonly valueScore: number; readonly useCount: number; readonly anchorMs: number }[] = []
  for (const row of records) {
    if (row.status !== 'stale_suspect' || row.trustTier === 'T0_OWNER') continue
    if (isFactPinned(row.factId)) continue
    const anchorMs = Date.parse(row.lastUsedAt || row.createdAt)
    if (!Number.isFinite(anchorMs)) continue
    if ((nowMs - anchorMs) / 86_400_000 <= maxStaleDays) continue
    candidates.push({
      id: row.id,
      valueScore: row.valueScore ?? 50,
      useCount: Math.max(row.reuseCount ?? 0, row.useCount),
      anchorMs,
    })
  }
  candidates.sort((a, b) =>
    a.valueScore - b.valueScore
    || a.useCount - b.useCount
    || a.anchorMs - b.anchorMs
    || a.id.localeCompare(b.id))
  return candidates.slice(0, maxBatch).map(item => item.id)
}

/**
 * 在持锁文档中将超时未复核的非置顶、非 `T0_OWNER` `stale_suspect` 条目归档为冷层 `'expired'`，
 * 使其干净退出热层 `HOT_MEMORY_STATUSES` 与常驻内存水合。
 * @param document - 持锁记忆文档。
 * @param ids - 待归档候选记忆 ID 列表。
 * @param isFactPinned - 事实置顶判断回调。
 * @param nowMs - 判定基准时间戳（毫秒）。
 * @param maxStaleDays - 触发归档的最小静置天数（默认 `30` 天）。
 * @returns 实际归档为 `'expired'` 的记忆 ID 列表。
 */
export function archiveAbandonedStaleSuspectRecordsInDocument(
  document: MemoryDocument,
  ids: readonly MemoryId[],
  isFactPinned: (factId: MemoryId) => boolean,
  nowMs: number = Date.now(),
  maxStaleDays = DEFAULT_STALE_SUSPECT_ARCHIVE_DAYS,
): MemoryId[] {
  if (ids.length === 0) return []
  const thresholdDays = Math.max(1, maxStaleDays)
  const idSet = new Set(ids)
  const archived: MemoryId[] = []
  for (const row of document.records) {
    if (!idSet.has(row.id) || row.status !== 'stale_suspect' || row.trustTier === 'T0_OWNER') continue
    if (isFactPinned(row.factId)) continue
    const anchorMs = Date.parse(row.lastUsedAt || row.createdAt)
    if (!Number.isFinite(anchorMs) || (nowMs - anchorMs) / 86_400_000 <= thresholdDays) continue
    row.status = 'expired'
    archived.push(row.id)
  }
  return archived
}

/** 在持锁文档中将持续低可靠性的程序性技能安全标为 `stale_suspect`（豁免 `T0_OWNER` 与置顶条目，绝不静默删除）。 */
export function demoteFlakyProceduralRecordsInDocument(
  document: MemoryDocument,
  ids: readonly MemoryId[],
  isFactPinned: (factId: MemoryId) => boolean,
): MemoryId[] {
  if (ids.length === 0) return []
  const idSet = new Set(ids)
  const demoted: MemoryId[] = []
  for (const row of document.records) {
    if (!idSet.has(row.id) || row.status !== 'active' || row.trustTier === 'T0_OWNER') continue
    if (isFactPinned(row.factId)) continue
    if (
      row.proceduralSkill === undefined
      && row.kind !== 'pitfall'
      && row.kind !== 'experience'
      && row.kind !== 'convention'
    ) continue
    row.status = 'stale_suspect'
    demoted.push(row.id)
  }
  return demoted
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

/**
 * 从已验证的工具纠错恢复链原子暂存一条幂等、可审阅的 `pitfall` 草稿。
 * @param params - 恢复候选输入、视图、视图解析器及锁内文档变更执行器。
 * @returns 新暂存的恢复坑点草稿，若达到待审上限或已存在等价项则返回 `undefined`。
 */
export function stageAutonomousRecoveryDraftInStore(params: {
  readonly input: AutonomousRecoveryDraftInput
  readonly view: MemoryView
  readonly resolveView: (view: MemoryView) => MemoryView
  readonly isTombstoned?: (text: string, scope: MemoryRecord['scope']) => boolean
  readonly onPromoted?: (record: MemoryRecord) => void
  readonly mutateDraft: (change: (document: MemoryDocument) => MemoryDraft | undefined) => Promise<MemoryDraft | undefined>
}): Promise<MemoryDraft | undefined> {
  return params.mutateDraft((document) => {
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
    const promotion = promoteRepeatVerifiedRecoveryDraft({
      document,
      candidate: params.input.candidate,
      resolvedView,
      ...pickDefined({ isTombstoned: params.isTombstoned }),
    })
    if (promotion.promoted !== undefined) {
      params.onPromoted?.(promotion.promoted)
      return undefined
    }
    if (promotion.matchedExistingDraft || promotion.alreadyActive) return undefined
    if (document.drafts.length >= MAX_AUTO_STAGED_RECOVERY_PENDING_DRAFTS) return undefined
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
    if (params.isTombstoned?.(planned.proposal.text, planned.proposal.scope ?? { kind: 'global' }) === true) {
      return undefined
    }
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
