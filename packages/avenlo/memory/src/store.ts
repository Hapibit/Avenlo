/** 本地 JSON 真源；批准/失效关系在一个长期文件内提交，近期读取始终检查它。 */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { CueBuffer } from './cues.ts'
import { parseMemories, parseRecent, readDocument, type MemoryDocument, type RecentDocument } from './durable.ts'
import type { ResolvedMemoryEmbedding } from './embedding.ts'
import { recordVisible, visible as inScope } from './evolution.ts'
import type { AutonomousRecoveryDraftInput } from './experience.ts'
import { scanLocalCardEdits, type MemoryCardEditDiff, type MemoryCardScanReport, type WorkspaceAnchorIdentity } from './memory-cards.ts'
import { buildMemoryTopicDirectory } from './memory-index-dir.ts'
import { readCommitHead } from './ops-log.ts'
import type { ParsedPedagogyTransferCheck } from './pedagogy-bridge.ts'
import { emptyPreferences, parsePreferences, type MemoryPreferencesDocument } from './preferences.ts'
import type { MemoHarnessKnobs, MemoHarnessState, RetrievalFeedbackEvent } from './retrieval-harness.ts'
import type { MemoryRuntimeDb, SubagentProposalRecord } from './runtime-db.ts'
import { formatDueStudyContext, formatRecentContextText, renderVoiceSummaryFromRecords, validateRecentNote } from './store-context.ts'
import {
  findStoreActiveReplacement,
  listStoreActiveCoreCandidates,
  renderStoreCoreContext,
  renderStoreRecalledContext,
  renderStoreRecalledContextAsyncDetailed,
  renderStoreRecent,
  renderStoreRelevantContext,
  renderStoreStableContext,
  renderStoreStableSnapshot,
  renderStoreStableWithFrozenCore,
  renderStoreTurnContext,
  StoreCueAdapter,
  type StoreContextDeps,
} from './store-cue.ts'
import { boundedText, resolveEvolution, uniqueIds, validPreferenceUpdate } from './store-evolution.ts'
import {
  applyPedagogyTransferCheckInStore,
  inspectStoreHealth,
  listStoreDueStudyReviews,
  runStoreDreamHygiene,
  stageAutonomousRecoveryDraftInStore,
  stagePedagogyTransferDraftInStore,
  SubagentSettlementCoordinator,
  verifyMemoryLedger,
} from './store-health.ts'
import {
  applyCausalRollbackInDocument,
  applyMoveOrPromoteInDocument,
  applyProposeInDocument,
  applyStudyReviewInDocument,
  applyUndoInDocument,
  executeLocalCardEdits,
  MemoryReviewRegistry,
  OwnerPlanRegistry,
} from './store-lifecycle.ts'
import {
  buildConsolidationContext,
  buildEmbeddingOverviewFields,
  buildOwnerOverview,
  buildSessionOverview,
  buildVisibleEvolutions,
  findAffectedDerivedForDraft,
  rankCrossWorkspaceRecords,
  sortApprovedByPriority,
  validateOverviewParams,
} from './store-overview.ts'
import { StorePersistenceEngine } from './store-persistence.ts'
import {
  ConsolidationFlightRegistry,
  emptyMemories,
  emptyRecent,
  isRecentNoteVisibleInView,
  RECENT_HARD_BYTES,
  resolveScopedView,
  RevisionObserverHub,
  SessionPolicyRegistry,
  validateProposalWriteInputs,
  WorkspaceLivenessCoordinator,
} from './store-policy.ts'
import { selectMatchedRecordsByIds, type BM25CacheStats } from './store-recall.ts'
import { CORE_MEMORY_CIRCUIT_BREAK_SCORE } from './store-usage.ts'
import type {
  ApprovalRecord,
  MemoryCategory,
  MemoryCue,
  MemoryCueStatus,
  MemoryDecision,
  MemoryDomain,
  MemoryDraft,
  MemoryDreamHygieneResult,
  MemoryEvolutionView,
  MemoryHealthReport,
  MemoryId,
  MemoryIndexEntry,
  MemoryKind,
  MemoryLedgerReport,
  MemoryLimits,
  MemoryMastery,
  MemoryOverview,
  MemoryOwnerCommand,
  MemoryOwnerFilter,
  MemoryOwnerPlan,
  MemoryOwnerQuery,
  MemoryOwnerResult,
  MemoryPetDigestItem,
  MemoryPetDigestOptions,
  MemoryPreference,
  MemoryPreferenceUpdate,
  MemoryProposal,
  MemoryRecallOutcome,
  MemoryRecallStrategy,
  MemoryRecord,
  MemoryRevertResult,
  MemoryReview,
  MemoryScope,
  MemoryTopicBucketSummary,
  MemoryView,
  MemoryWriteResult,
  RecentNote,
  RecentNoteInput,
  RecentWriter,
  SessionMemoryLens,
  SessionMemoryPolicy,
} from './types.ts'
import { memoryValidity } from './validity.ts'

export { computeEbbinghausScore } from './store-evolution.ts'
export { RECENT_HARD_BYTES, RECENT_HARD_ITEMS } from './store-policy.ts'
export { MAX_BM25_CACHE } from './store-recall.ts'

/** 进程内唯一拥有者使用的本地记忆存储，协调文件锁真源提交、派生缓存与会话/工作区视图策略。 */
export class MemoryStore {
  private readonly ownerPlanRegistry = new OwnerPlanRegistry()
  private readonly reviewRegistry = new MemoryReviewRegistry()
  private readonly sessionPolicyRegistry = new SessionPolicyRegistry()
  private readonly consolidationRegistry = new ConsolidationFlightRegistry()
  private readonly liveness = new WorkspaceLivenessCoordinator()
  private readonly revisionHub = new RevisionObserverHub()
  private readonly subagentSettlement = new SubagentSettlementCoordinator()
  private readonly cueAdapter: StoreCueAdapter
  private readonly persistence: StorePersistenceEngine
  private getRecallStrategyFn: () => MemoryRecallStrategy = () => 'lexical'

  private constructor(
    private readonly directory: string,
    memories: MemoryDocument,
    recent: RecentDocument,
    limits: MemoryLimits,
    private readonly resolveView?: (sessionId: SessionId) => MemoryView,
    preferences: MemoryPreferencesDocument = emptyPreferences(),
    private readonly onMemoryChanged?: (detail: {
      readonly kind: 'forget' | 'correct' | 'undo' | 'revert'
      readonly affectedIds?: readonly MemoryId[]
    }) => void,
    private readonly onMemoryUpdated?: (detail: { readonly kind: 'remember' | 'approve' | 'preference' }) => void,
    resolveEmbedding?: () => ResolvedMemoryEmbedding,
    cueBuffer?: CueBuffer,
    onCueChanged?: () => void,
  ) {
    this.cueAdapter = new StoreCueAdapter(cueBuffer)
    this.persistence = new StorePersistenceEngine({
      directory, memories, recent, preferences, limits,
      ...(resolveEmbedding === undefined ? {} : { resolveEmbedding }),
      liveness: this.liveness,
      revisionHub: this.revisionHub,
      ...(cueBuffer === undefined ? {} : { cueBuffer }),
      ...(onMemoryChanged === undefined ? {} : { onMemoryChanged }),
      ...(onMemoryUpdated === undefined ? {} : { onMemoryUpdated }),
      ...(onCueChanged === undefined ? {} : { onCueChanged }),
    })
  }

  private get memories(): MemoryDocument { return this.persistence.memories }
  private get recent(): RecentDocument { return this.persistence.recent }
  private get preferences(): MemoryPreferencesDocument { return this.persistence.preferences }
  private get usageTracker() { return this.persistence.usageTracker }
  private get recallEngine() { return this.persistence.recallEngine }
  private get runtimeDb(): MemoryRuntimeDb { return this.persistence.runtimeDb }

  private contextDeps(): StoreContextDeps {
    return {
      memories: this.memories,
      recent: this.recent,
      preferences: this.preferences,
      contentGeneration: this.persistence.contentGeneration,
      stableContextGeneration: this.persistence.stableContextGeneration,
      prefsGeneration: this.persistence.prefsGeneration,
      maxBytes: this.persistence.maxBytes,
      boundNotes: notes => this.persistence.bounded(notes),
      recallEngine: this.recallEngine,
      usageTracker: this.usageTracker,
      runtimeDb: this.runtimeDb,
      liveness: this.liveness,
      resolveView: view => this.resolve(view),
      resolveEmbedding: () => this.persistence.resolveEmbeddingFn(),
      recallReadOnly: (cleaned, resolvedView, candidateLimit, combinedSignal, skipSyncProbe) =>
        this.recallDetailed(cleaned, resolvedView, undefined, candidateLimit, combinedSignal, {
          readOnly: true,
          ...(skipSyncProbe === true ? { skipSyncProbe: true } : {}),
        }),
    }
  }

  /**
   * 读取当前根会话的纯内存临时记忆策略（默认全量 `'full'` 且无忽略项）。
   * @param sessionId - 目标会话标识。
   * @returns 当前会话的临时滤镜模式及忽略条目 ID 列表。
   */
  getSessionPolicy(sessionId: SessionId): SessionMemoryPolicy { return this.sessionPolicyRegistry.getPolicy(sessionId) }

  /**
   * 切换指定根会话的临时记忆滤镜模式（`'full' | 'workspace' | 'incognito'`），仅驻留内存不落盘。
   * @param sessionId - 目标会话标识。
   * @param lens - 目标滤镜模式。
   * @returns 更新后的会话记忆策略副本。
   */
  setSessionLens(sessionId: SessionId, lens: SessionMemoryLens): SessionMemoryPolicy {
    return this.sessionPolicyRegistry.setLens(sessionId, lens)
  }

  /**
   * 在当前会话临时忽略指定记忆条目（仅本会话生效，不修改或删除长期记忆真源）。
   * @param sessionId - 目标会话标识。
   * @param id - 待忽略的记忆条目 ID。
   * @returns 更新后的会话记忆策略副本。
   */
  muteRecordForSession(sessionId: SessionId, id: MemoryId): SessionMemoryPolicy {
    return this.sessionPolicyRegistry.muteRecord(sessionId, id)
  }

  /**
   * 恢复当前会话中被临时忽略的记忆条目。
   * @param sessionId - 目标会话标识。
   * @param id - 待恢复的记忆条目 ID。
   * @returns 更新后的会话记忆策略副本。
   */
  unmuteRecordForSession(sessionId: SessionId, id: MemoryId): SessionMemoryPolicy {
    return this.sessionPolicyRegistry.unmuteRecord(sessionId, id)
  }

  /**
   * 会话销毁时清理其临时内存记忆策略。
   * @param sessionId - 目标会话标识。
   */
  clearSessionPolicy(sessionId: SessionId): void { this.sessionPolicyRegistry.clear(sessionId) }

  /**
   * 为 AI 召回与上下文投影附加当前会话临时策略；默认全量且无忽略项时原样返回以保持零额外分配。
   * @param view - 基础会话视图。
   * @returns 附加会话临时策略后的视图。
   */
  applySessionPolicyToView(view: MemoryView): MemoryView { return this.sessionPolicyRegistry.applyToView(view) }

  private notifyCueChanged(): void { this.persistence.notifyCueChanged() }

  /**
   * 在运行时热配置（如 `embeddingMode` 或百炼作用域授权）更新后清理缓存并通知界面订阅者刷新状态。
   */
  notifyConfigChanged(): void { this.persistence.changed() }

  /**
   * 返回当前视图级 BM25 缓存键列表（按最近最少使用顺序，仅用于只读诊断与测试校验）。
   * @returns 当前缓存中的视图键快照。
   */
  bm25CacheKeys(): readonly string[] { return this.recallEngine.bm25CacheKeys() }

  /**
   * 返回当前视图级 BM25 缓存的命中/重建/失效统计快照（仅用于只读诊断与性能验证）。
   * @returns 当前 BM25 缓存统计。
   */
  getBM25CacheStats(): BM25CacheStats { return this.recallEngine.getBM25CacheStats() }

  /**
   * 返回当前 BM25 单轮查询评分缓存的命中/原始计算统计（仅用于只读诊断与性能验证）。
   * @returns 命中次数与原始 BM25 评分执行次数。
   */
  getBM25QueryReuseStats(): { readonly hits: number; readonly rawExecutions: number } {
    return this.recallEngine.getBM25QueryReuseStats()
  }

  /**
   * 监听同 Host 进程内记忆修订序号变化，不暴露受影响记录细节。
   * @param signal - 终止监听并释放挂起等待的取消信号。
   * @returns 初始及后续每次变更的存储修订号异步序列。
   */
  watchChanges(signal: AbortSignal): AsyncIterable<number> { return this.revisionHub.watchChanges(signal) }

  /**
   * 本地读取当前生效的召回路由模式。
   * @returns 关键词模式或混合配置模式标识。
   */
  recallMode(): NonNullable<MemoryOverview['recallMode']> {
    return this.persistence.resolveEmbeddingFn().mode === 'lexical' ? 'keyword' : 'hybrid-configured'
  }

  private embeddingOverviewFields() {
    return buildEmbeddingOverviewFields(this.persistence.resolveEmbeddingFn(), this.getRecallStrategyFn())
  }

  /**
   * 注册运行时可热切换的召回策略读取器（不改变 `MemoryStore.open` 兼容签名）。
   * @param fn - 返回当前召回策略的回调。
   */
  setRecallStrategyResolver(fn: () => MemoryRecallStrategy): void { this.getRecallStrategyFn = fn }

  /**
   * 注册工作区纯 Node.js 多锚定身份（供明文卡片按 `folderSlug--primaryAnchor` 稳定分目录）。
   * @param workspaceId - 官方工作区标识。
   * @param identity - 多锚定工作区身份信息。
   */
  registerWorkspaceAnchor(workspaceId: string, identity: WorkspaceAnchorIdentity): void {
    this.liveness.registerAnchor(workspaceId, identity)
  }

  /**
   * 注册工作区物理根目录（供 R1 代码锚点活性检测与 R2 清单语言槽解析使用）。
   * @param workspaceId - 官方工作区标识。
   * @param rootPath - 工作区物理根目录绝对路径。
   */
  registerWorkspaceRoot(workspaceId: WorkspaceId | string, rootPath: string): void {
    this.liveness.registerRoot(workspaceId, rootPath)
  }

  /**
   * 注册可选的延迟工作区物理根目录解析器（在尚未显式登记时按 `WorkspaceId` 回退查询）。
   * @param fn - 根据工作区标识返回根目录路径的解析函数。
   */
  setWorkspaceRootResolver(fn: (workspaceId: WorkspaceId) => string | undefined): void { this.liveness.setRootResolver(fn) }

  /**
   * 解析指定工作区当前的物理根目录；未登记且解析器无结果时返回 `undefined`。
   * @param workspaceId - 可选工作区标识。
   * @returns 工作区根目录绝对路径，或 `undefined`。
   */
  resolveWorkspaceRoot(workspaceId?: WorkspaceId): string | undefined { return this.liveness.resolveRoot(workspaceId) }

  /**
   * 主动失效代码锚点活性检测缓存与工作区技术栈清单缓存，并递增漂移版本号。
   * @param workspaceRoot - 可选仅失效特定工作区根目录；省略时清空全部缓存。
   */
  invalidateCodeLivenessCache(workspaceRoot?: string): void { this.liveness.invalidateCache(workspaceRoot) }

  /**
   * 检测单条记忆所锚定的工作区代码路径是否已发生物理漂移（被删除或全部失效）。
   * @param record - 待检测的长期记忆条目。
   * @param dirMtimeMemo - 可选单轮共享目录 `mtimeMs` 缓存。
   * @returns 当条目的全部具体代码锚点均已失效时返回 `true`。
   */
  isRecordCodeDrifted(record: MemoryRecord, dirMtimeMemo?: Map<string, number>): boolean {
    return this.liveness.isRecordCodeDrifted(record, dirMtimeMemo)
  }

  /**
   * 判断指定记忆条目当前是否处于用户置顶状态（受因果回归降权豁免）。
   * @param id - 记忆条目 ID。
   * @returns 若条目存在且其 `factId` 已被置顶则返回 `true`。
   */
  isPinned(id: MemoryId): boolean {
    const record = this.persistence.recordById.get(id)
    return record !== undefined && this.persistence.prefByFactId.get(record.factId)?.pinned === true
  }

  /**
   * 返回当前实时生效的嵌入路由解析结果（供按需精排与后台预热检查）。
   * @returns 已解析的词向量嵌入配置。
   */
  getResolvedEmbedding(): ResolvedMemoryEmbedding { return this.persistence.resolveEmbeddingFn() }

  /**
   * 打开文件一次；同步 provider 只读取本实例的已提交快照。
   * @param directory - 本地记忆目录，长期与近期文件共用此拥有者。
   * @param limits - 可下调的完整结果上限。
   * @param resolveView - Host 提供的官方成员关系解析；用于读取和持锁提交时重验。
   * @param onMemoryChanged - 可选的已提交删除/更正/撤销通知回调。
   * @param onMemoryUpdated - 可选的已提交纯新增/草稿批准/排序偏好通知回调。
   * @param resolveEmbedding - 可选的热配置嵌入路由解析器。
   * @param onCueChanged - 可选的环形线索缓冲变更通知回调。
   * @returns 已校验的唯一记忆拥有者；不覆盖错误文件。
   */
  static async open(
    directory: string,
    limits: MemoryLimits = {},
    resolveView?: (sessionId: SessionId) => MemoryView,
    onMemoryChanged?: (detail: {
      readonly kind: 'forget' | 'correct' | 'undo' | 'revert'
      readonly affectedIds?: readonly MemoryId[]
    }) => void,
    onMemoryUpdated?: (detail: { readonly kind: 'remember' | 'approve' | 'preference' }) => void,
    resolveEmbedding?: () => ResolvedMemoryEmbedding,
    onCueChanged?: () => void,
  ): Promise<MemoryStore> {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const memories = await readDocument(join(directory, 'memories.json'), parseMemories, emptyMemories)
    const recent = await readDocument(join(directory, 'recent.json'), parseRecent, emptyRecent)
    const preferences = await readDocument(join(directory, 'memory-preferences.json'), parsePreferences, emptyPreferences)
    const instanceHolder: { store?: MemoryStore } = {}
    const cueBuffer = await CueBuffer.open(directory, () => { instanceHolder.store?.notifyCueChanged() })
    const store = new MemoryStore(
      directory, memories, recent, limits, resolveView, preferences,
      onMemoryChanged, onMemoryUpdated, resolveEmbedding, cueBuffer, onCueChanged,
    )
    const head = await readCommitHead(directory)
    store.persistence.hydrateWatermarks(head?.commitSeq)
    instanceHolder.store = store
    return store
  }

  private recordDerivedUsage(matched: readonly MemoryRecord[], nowIso: string): MemoryRecord[] {
    if (matched.length === 0) return []
    const out = this.usageTracker.recordDerivedUsage(this.runtimeDb, matched, nowIso)
    this.persistence.notifyRevision()
    return out
  }

  /**
   * 仅在优雅停机或显式落盘时机将派生表累积的使用统计批量回写至 `memories.json`。
   * @param signal - 可选取消信号。
   * @returns 实际同步更新的条目数。
   */
  async flushDirtyUsageStats(signal?: AbortSignal): Promise<number> { return this.persistence.flushDirtyUsageStats(signal) }

  /**
   * MemoHarness 轻量在线检索反馈校准；`readOnly: true`（如 Plan 模式）严禁写入 SQLite。
   * @param event - 本次检索反馈事件（含类型、可选业务域与关联记忆 ID 列表）。
   * @param options - 可选执行控制项。
   * @returns 更新后的 MemoHarness 检索校准状态快照。
   */
  recordRetrievalFeedback(event: RetrievalFeedbackEvent, options?: { readonly readOnly?: boolean }): MemoHarnessState {
    const beforeScores = event.recordIds?.map(id => this.usageTracker.utilityScoreOf(id))
    const nextState = this.usageTracker.recordRetrievalFeedback(this.runtimeDb, event, {
      ...options,
      recordLookup: (id) => {
        const record = this.persistence.recordById.get(id)
        if (record === undefined) return undefined
        const pinned = this.persistence.prefByFactId.get(record.factId)?.pinned === true
        return {
          pinned,
          isOwnerUi: record.source.kind === 'owner-ui',
          ...(record.beliefState === undefined ? {} : { beliefState: record.beliefState }),
        }
      },
    })
    if (options?.readOnly !== true && event.recordIds !== undefined && beforeScores !== undefined) {
      const crossed = event.recordIds.some((id, idx) =>
        ((beforeScores[idx] ?? 0) > CORE_MEMORY_CIRCUIT_BREAK_SCORE)
        !== (this.usageTracker.utilityScoreOf(id) > CORE_MEMORY_CIRCUIT_BREAK_SCORE),
      )
      if (crossed) this.persistence.stableContextGeneration += 1
    }
    return nextState
  }

  /**
   * 读取单条记忆在派生统计中的当前累计效用分（不存在时返回 `0`）。
   * @param id - 记忆条目 ID。
   * @returns 当前效用分。
   */
  utilityScoreOf(id: MemoryId): number { return this.usageTracker.utilityScoreOf(id) }

  /**
   * 读取当前 MemoHarness 检索校准旋钮与反馈统计快照（纯只读）。
   * @returns MemoHarness 校准状态快照。
   */
  getRetrievalHarnessState(): MemoHarnessState { return this.usageTracker.getRetrievalHarnessState() }

  /**
   * 按可选领域读取当前 MemoHarness 生效的检索阈值旋钮。
   * @param domain - 可选记忆业务域。
   * @returns 生效的检索阈值旋钮。
   */
  getHarnessKnobs(domain?: MemoryDomain): MemoHarnessKnobs { return this.usageTracker.getHarnessKnobs(domain) }

  private resolve(view: MemoryView): MemoryView { return resolveScopedView(view, this.resolveView) }

  /**
   * 写候选项，不使其可检索，也不自动生成近期条目。
   * @param input - 调用方准备并标注真实来源的候选值。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @param verifiedSourceText - 可信 Host 已核验的完整原话，仅作拒绝检查，不持久化。
   * @param confirmed - 可信 Host 已取得敏感保留许可；不代表草稿已批准生效。
   * @param expectedTargets - 用户卡片展示过的目标；空列表也须在锁内重验。
   * @param options - 可选草稿写入控制项（如将敏感确认推迟到审阅阶段）。
   * @returns 待批候选身份；它尚不可检索。
   */
  async propose(
    input: MemoryProposal,
    signal?: AbortSignal,
    view?: MemoryView,
    verifiedSourceText?: string,
    confirmed = false,
    expectedTargets?: readonly MemoryId[],
    options?: { deferSensitiveConfirmation?: boolean; draftReason?: MemoryDraft['draftReason']; beforeCommit?: () => void },
  ): Promise<MemoryDraft> {
    const targetWorkspaceId = input.scope?.kind === 'workspace' ? input.scope.workspaceId : view?.workspaceId
    const workspaceRoot = this.resolveWorkspaceRoot(targetWorkspaceId)
    validateProposalWriteInputs({
      input,
      ...(verifiedSourceText === undefined ? {} : { verifiedSourceText }),
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      requireSensitiveConfirmation: true,
      confirmed,
      deferSensitiveConfirmation: options?.deferSensitiveConfirmation === true,
    })
    return this.persistence.mutate(document => applyProposeInDocument({
      document,
      input,
      ...(view === undefined ? {} : { resolvedView: this.resolve(view) }),
      ...(expectedTargets === undefined ? {} : { expectedTargets }),
      ...(options?.draftReason === undefined ? {} : { draftReason: options.draftReason }),
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    }), signal, options?.beforeCommit, undefined, { mutatesRecords: false })
  }

  /**
   * 从已验证的 `'avenlo/pedagogy-transfer-check'` 事件原子暂存一条幂等、可审阅的学习草稿。
   * @param payload - 已核验的教学迁移校验载荷。
   * @param view - 目标会话/工作区视图。
   * @param signal - 可选取消信号。
   * @param beforeCommit - 可选原子落盘前回调。
   * @returns 新暂存的草稿，若幂等命中或无需暂存则返回 `undefined`。
   */
  async stagePedagogyTransferDraft(
    payload: ParsedPedagogyTransferCheck,
    view: MemoryView,
    signal?: AbortSignal,
    beforeCommit?: () => void,
  ): Promise<MemoryDraft | undefined> {
    return stagePedagogyTransferDraftInStore({
      payload,
      view,
      resolveView: v => this.resolve(v),
      mutateDraft: change => this.persistence.mutate(change, signal, beforeCommit, undefined, { mutatesRecords: false }),
    })
  }

  /**
   * 闭环处理已验证的 `'avenlo/pedagogy-transfer-check'` 事件。
   * @param payload - 已核验的教学迁移校验载荷。
   * @param view - 目标会话/工作区视图。
   * @param signal - 可选取消信号。
   * @param beforeCommit - 可选原子落盘前回调。
   * @param options - 可选是否允许暂存学习草稿的控制开关。
   * @returns 本次实际执行的学习草稿暂存或 FSRS 复测回执。
   */
  async applyPedagogyTransferCheck(
    payload: ParsedPedagogyTransferCheck,
    view: MemoryView,
    signal?: AbortSignal,
    beforeCommit?: () => void,
    options?: { readonly allowDraftStaging?: boolean },
  ): Promise<{
    readonly staged?: MemoryDraft
    readonly reviewed?: { readonly record: MemoryRecord; readonly promotedToMastered: boolean }
  }> {
    return applyPedagogyTransferCheckInStore({
      payload,
      view,
      ...(signal === undefined ? {} : { signal }),
      ...(options?.allowDraftStaging === undefined ? {} : { allowDraftStaging: options.allowDraftStaging }),
      syncReadOnly: () => this.syncIfStaleOnDisk({ readOnly: true }),
      resolveView: v => this.resolve(v),
      getMemories: () => this.memories,
      recordStudyReview: (id, rating) => this.recordStudyReview(id, rating, view, signal, beforeCommit),
      stageDraft: () => this.stagePedagogyTransferDraft(payload, view, signal, beforeCommit),
    })
  }

  /**
   * 从已验证的工具纠错恢复链原子暂存一条幂等、可审阅的 `pitfall` 草稿。
   * @param input - 自动恢复蒸馏候选输入。
   * @param view - 目标会话/工作区视图。
   * @param signal - 可选取消信号。
   * @param beforeCommit - 可选原子落盘前回调。
   * @returns 新暂存的恢复坑点草稿，若达到待审上限或已存在等价项则返回 `undefined`。
   */
  async stageAutonomousRecoveryDraft(
    input: AutonomousRecoveryDraftInput,
    view: MemoryView,
    signal?: AbortSignal,
    beforeCommit?: () => void,
  ): Promise<MemoryDraft | undefined> {
    return stageAutonomousRecoveryDraftInStore({
      input,
      view,
      resolveView: v => this.resolve(v),
      mutateDraft: change => this.persistence.mutate(change, signal, beforeCommit, undefined, { mutatesRecords: false }),
    })
  }

  /**
   * 用户入口独占谨慎模式开关；模型工具不暴露此操作。
   * @param enabled - 用户入口明确选择的开关值。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   */
  async setCautious(enabled: boolean, signal?: AbortSignal): Promise<void> { return this.persistence.setCautious(enabled, signal) }

  /**
   * 当前用户选择，不触发写入。
   * @returns 当前用户选择的谨慎设置。
   */
  cautious(): boolean { return this.memories.cautious }

  /**
   * 读/检索路径结算文档内全部到期项，不扩大读取范围或启动后台任务。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   */
  async settleExpirations(view: MemoryView, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    return this.persistence.settleExpirations(() => { this.resolve(view) }, signal)
  }

  /**
   * 供 Host 出卡前解析当前演化目标；不写入，也不扩大读取范围。
   * @param input - 拟展示的固定正文、范围及来源。
   * @param view - Host 解析的发起会话范围。
   * @returns 含当前自动目标的独立候选副本；提交仍须重验目标。
   */
  prepareWrite(input: MemoryProposal, view: MemoryView): MemoryProposal {
    const resolvedView = this.resolve(view)
    const scope = input.scope ?? { kind: 'global' }
    if (!inScope(scope, resolvedView)) throw new Error('memory: scope 不属于当前可见会话/工作区。')
    return structuredClone(resolveEvolution(this.memories, input, scope, resolvedView))
  }

  /**
   * 默认直接生效；谨慎模式、敏感确认与范围提升由原 Host 决定。
   * @param input - 调用方准备并标注真实来源的候选值。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @param options - 可信 Host 的确认身份、展示过的目标及已核验源全文。
   * @returns 实际生效、草稿或重复命中，失败不返回成功。
   */
  async remember(
    input: MemoryProposal,
    view: MemoryView,
    signal?: AbortSignal,
    options: {
      confirmed?: boolean
      approval?: string
      verifiedSourceText?: string
      expectedTargets?: readonly MemoryId[]
      baseCommitSeq?: number
      beforeCommit?: () => void
    } = {},
  ): Promise<MemoryWriteResult> {
    signal?.throwIfAborted()
    return this.persistence.executeRemember({
      input,
      resolvedView: this.resolve(view),
      resolveView: v => this.resolve(v),
      ...(signal === undefined ? {} : { signal }),
      options,
    })
  }

  /**
   * 显式更正必须指定目标，并复用直接写入的失效与来源链。
   * @param input - 调用方准备并标注真实来源的候选值。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @param options - 可信 Host 的确认身份及已核验源全文。
   * @returns 按原失效图提交的新值或现有等价事实。
   */
  async correct(
    input: MemoryProposal,
    view: MemoryView,
    signal?: AbortSignal,
    options: {
      confirmed?: boolean
      approval?: string
      verifiedSourceText?: string
      baseCommitSeq?: number
      beforeCommit?: () => void
    } = {},
  ): Promise<MemoryWriteResult> {
    signal?.throwIfAborted()
    if (input.replaces === undefined) throw new Error('memory: correct requires replaces')
    return this.remember(input, view, signal, options)
  }

  /**
   * 精确读取有效现状条目；不返回草稿、旧值或失效摘要。
   * @param id - 待操作的稳定条目或演化身份，不接受列表序号。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @returns 当前有效事实副本，无效或不可见时为 `undefined`。
   */
  get(id: MemoryId, view?: MemoryView): MemoryRecord | undefined {
    const resolvedView = view === undefined ? undefined : this.resolve(view)
    const { byId, isValid } = this.recallEngine.getLiveIndex(this.memories)
    const row = byId.get(id)
    return row !== undefined && isValid(id) && (resolvedView === undefined || recordVisible(row, resolvedView))
      ? this.usageTracker.overlayUsage(row)
      : undefined
  }

  /**
   * 读取允许用户显式忘记/标记失效的条目（含当前有效、疑似过时与待复核状态；拒绝已终态条目）。
   * @param id - 记忆条目 ID。
   * @param view - 可选当前会话/工作区视图。
   * @returns 允许遗忘的记录副本，或 `undefined`。
   */
  getForgettable(id: MemoryId, view?: MemoryView): MemoryRecord | undefined {
    const resolvedView = view === undefined ? undefined : this.resolve(view)
    const { byId, isValid } = this.recallEngine.getLiveIndex(this.memories)
    const row = byId.get(id)
    if (row === undefined) return undefined
    if (resolvedView !== undefined && !inScope(row.scope, resolvedView)) return undefined
    const canForget = isValid(id) || row.status === 'stale_suspect' || row.status === 'needs_reverify'
    return canForget ? this.usageTracker.overlayUsage(row) : undefined
  }

  /**
   * 保留关键词子串排序，再补入当前有效快照的 BM25 词法命中；不提供语义检索。
   * @param query - 词法查询，空白不会列出全库。
   * @param category - 用户事实、AI 背景或共同经历的归属。
   * @param limit - 结果上限 1–20，默认 5。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @returns 当前可见现状的有界词法命中副本，不刷用量。
   */
  search(query: string, category?: MemoryCategory, limit = 5, view?: MemoryView): MemoryRecord[] {
    const resolvedView = view === undefined ? undefined : this.resolve(view)
    return this.recallEngine.findRecords({
      document: this.memories,
      query,
      category,
      limit,
      ...(resolvedView === undefined ? {} : { resolvedView }),
      preferencesDoc: this.preferences,
      liveMemories: this.memories,
      livePreferences: this.preferences,
      contentGeneration: this.persistence.contentGeneration,
      prefsGeneration: this.persistence.prefsGeneration,
      usageTracker: this.usageTracker,
      runtimeDb: this.runtimeDb,
    })
  }

  /**
   * 锁外完成词法命中与可选 SemanticIndex RRF 混合排序，仅在存在命中时进入短写锁更新使用统计。
   * @param query - 检索查询文本；空白查询直接返回空结果且不写磁盘。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在读取和提交时重新解析。
   * @param category - 可选的三类记忆归属过滤。
   * @param limit - 结果上限 1–20，默认 5。
   * @param signal - 检索与提交开始前的取消信号。
   * @param options - 可选召回选项；`readOnly` 为 `true` 时仅在内存过滤并跳过到期清理与统计写盘。
   * @returns 含 `mode` 及已更新统计记录的完整结果。
   */
  async recallDetailed(
    query: string,
    view: MemoryView,
    category?: MemoryCategory,
    limit = 5,
    signal?: AbortSignal,
    options?: { readOnly?: boolean; skipSyncProbe?: boolean },
  ): Promise<MemoryRecallOutcome> {
    return this.persistence.executeRecallDetailed({
      query,
      view,
      resolveView: v => this.resolve(v),
      getLiveRecord: (id, targetView) => this.get(id, targetView),
      ...(category === undefined ? {} : { category }),
      limit,
      ...(signal === undefined ? {} : { signal }),
      ...(options === undefined ? {} : { options }),
    })
  }

  /**
   * 仅对最终返回给模型的召回条目记录使用统计（常规 format-2 下直接写入派生表零主文件写锁）。
   * @param ids - 最终保留的记忆 ID 列表。
   * @param view - 当前可见视图。
   * @param signal - 可选取消信号。
   * @returns 更新使用统计后的记忆记录副本。
   */
  async recordMatchedUsage(ids: readonly MemoryId[], view: MemoryView, signal?: AbortSignal): Promise<MemoryRecord[]> {
    signal?.throwIfAborted()
    if (ids.length === 0) return []
    if (this.memories.format >= 2) {
      const matched = selectMatchedRecordsByIds({
        document: this.memories,
        ids,
        currentView: this.resolve(view),
        updateUsageInPlace: false,
        usageTracker: this.usageTracker,
        byId: this.persistence.recordById,
      })
      return this.recordDerivedUsage(matched, new Date(Date.now()).toISOString())
    }
    const now = new Date(Date.now()).toISOString()
    return await this.persistence.commitLegacyUsageWrite(
      document => ({
        matched: selectMatchedRecordsByIds({
          document, ids, currentView: this.resolve(view), updateUsageInPlace: true, nowIso: now, usageTracker: this.usageTracker,
        }),
        settled: new Set(),
      }),
      signal,
      now,
    )
  }

  /**
   * 模型检索返回时在同次写入里更新用量；用户浏览使用同步只读方法。
   * @param query - 词法或混合查询，空白不会列出全库。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @param category - 用户事实、AI 背景或共同经历的归属。
   * @param limit - 结果上限 1–20，默认 5。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 已在同次提交更新用量的模型检索结果。
   */
  async recall(query: string, view: MemoryView, category?: MemoryCategory, limit = 5, signal?: AbortSignal): Promise<MemoryRecord[]> {
    return (await this.recallDetailed(query, view, category, limit, signal)).records
  }

  /**
   * 用户记忆簿的可见历史，不刷用量，不返回其他工作区条目。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @returns 当前可见范围的历史行，不增加使用次数。
   */
  history(view: MemoryView): MemoryRecord[] {
    const resolvedView = this.resolve(view)
    return this.memories.records.filter(row => inScope(row.scope, resolvedView)).map(row => this.usageTracker.overlayUsage(row))
  }

  /**
   * 记忆簿只读近期条目；关联事实必须仍有效且在当前可见范围。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @returns 当前范围可见且依赖有效的近期要点。
   */
  recentNotes(view: MemoryView): RecentNote[] {
    const resolvedView = this.resolve(view)
    return structuredClone(this.persistence.bounded(this.recent.notes).filter(note =>
      isRecentNoteVisibleInView(note, resolvedView)
      && (note.memoryIds ?? []).every((id) => {
        const row = this.get(id)
        return row !== undefined && inScope(row.scope, resolvedView)
      }),
    ))
  }

  /**
   * 用户可见的完整演化审计；所有参与条目都必须在当前可见范围。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @returns 过滤私有连带内容后的演化副本，附完整审计计算的已撤销状态。
   */
  evolutions(view: MemoryView): MemoryEvolutionView[] { return buildVisibleEvolutions(this.memories, this.resolve(view)) }

  /**
   * 撤销生成新版本；并发更正、删除或已撤销时拒绝陈旧操作。
   * @param id - 待操作的稳定条目或演化身份，不接受列表序号。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 以新身份恢复的可见事实，内部派生链一起恢复。
   */
  async undo(id: string, view: MemoryView, signal?: AbortSignal): Promise<MemoryRecord[]> {
    const { restored, affectedIds } = await this.persistence.mutate((document) => {
      const prevActive = new Set(document.records.filter(row => row.status === 'active').map(row => row.id))
      const out = applyUndoInDocument({ document, id, resolvedView: this.resolve(view) })
      const changed = document.records.filter(row => prevActive.has(row.id) && row.status !== 'active').map(row => row.id)
      return { restored: out, affectedIds: changed }
    }, signal)
    this.onMemoryChanged?.({ kind: 'undo', ...(affectedIds.length > 0 ? { affectedIds } : {}) })
    return restored
  }

  /**
   * 撤销单次工具或会话写入：若命中未撤销演化则恢复旧事实并作废新值；若为纯新增记忆则仅软删目标及直接派生子项。
   * @param id - 本次写入产生的稳定记录身份。
   * @param view - Host 解析的当前会话/工作区身份；持锁提交时重新解析。
   * @param signal - 等待和原子提交开始前的取消信号。
   * @returns 实际执行的撤回分支、恢复条目与受影响记录身份。
   */
  async revertWrite(id: MemoryId, view: MemoryView, signal?: AbortSignal): Promise<MemoryRevertResult> {
    signal?.throwIfAborted()
    return this.persistence.executeRevertWrite(id, this.resolve(view), signal)
  }

  /**
   * Host 批准界面所需草稿；不作为已记忆的检索结果。
   * @returns 未生效的草稿副本，不作为模型检索。
   */
  drafts(): MemoryDraft[] { return structuredClone(this.memories.drafts) }

  /**
   * 用户只读入口列出有效条目；不挂到模型检索工具。
   * @param view - Host 解析的当前会话/工作区身份；省略视图仅列 global。
   * @returns 按视图过滤的当前有效事实。
   */
  listApproved(view?: MemoryView): MemoryRecord[] {
    const resolvedView = view === undefined ? undefined : this.resolve(view)
    const active = memoryValidity(this.memories)
    return this.memories.records
      .filter(record => active(record.id) && recordVisible(record, resolvedView))
      .sort((first, second) => second.createdAt.localeCompare(first.createdAt) || first.id.localeCompare(second.id))
      .map(record => this.usageTracker.overlayUsage(record))
  }

  /**
   * 按置顶、最近使用与创建时间降序列出当前可见有效条目，供巩固去重窗口参考。
   * @param view - Host 解析的当前会话/工作区身份。
   * @param limit - 最多返回的条数，默认 50。
   * @returns 排序并切片后的当前有效记录副本。
   */
  listApprovedByPriority(view?: MemoryView, limit = 50): MemoryRecord[] {
    return sortApprovedByPriority(this.listApproved(view), this.preferences.items, limit)
  }

  /**
   * 为后台巩固提供冲突感知的已有长期记忆上下文。
   * @param view - 当前巩固会话对应的可见视图。
   * @param cueTexts - 本批待巩固用户原话/线索文本列表。
   * @param limit - 最多返回的条数，默认 50。
   * @returns 相似旧条目优先排列的当前有效记录副本。
   */
  listConsolidationContext(view: MemoryView, cueTexts: readonly string[], limit = 50): MemoryRecord[] {
    if (limit <= 0) return []
    const resolvedView = this.resolve(view)
    const effective = this.listApproved(resolvedView)
    if (effective.length === 0) return []
    const searchIds = this.recallEngine.getBM25Entry({
      document: this.memories,
      effective,
      preferences: this.persistence.prefByFactId,
      preferencesDoc: this.preferences,
      liveMemories: this.memories,
      livePreferences: this.preferences,
      contentGeneration: this.persistence.contentGeneration,
      prefsGeneration: this.persistence.prefsGeneration,
      resolvedView,
    }).searchFn
    return buildConsolidationContext({ effective, preferences: this.preferences.items, cueTexts, searchIds, limit })
  }

  /**
   * 本地审计记录；不注册模型读取工具。
   * @returns 用户问答处理过的原草稿和决定副本。
   */
  approvals(): ApprovalRecord[] { return structuredClone(this.memories.approvals) }

  /**
   * 列出指定草稿的演化目标在当前快照下会连带失效的活跃派生子项。
   * @param draft - 待审草稿的目标引用切片。
   * @param view - 可选当前可见视图。
   * @returns 连带失效的活跃派生子项列表。
   */
  affectedDerivedForDraft(
    draft: Pick<MemoryDraft, 'replaces' | 'merge' | 'conflictPeerIds'>,
    view?: MemoryView,
  ): MemoryRecord[] {
    return findAffectedDerivedForDraft(this.memories, draft, view === undefined ? undefined : this.resolve(view))
  }

  /**
   * 捕获用户将看到的精确草稿内容；只供受信 Host 问答链使用。
   * @param input - 待审草稿 ID 或 ID 列表。
   * @param view - Host 解析的当前会话/工作区身份。
   * @returns 登记过对象身份的精确快照。
   */
  createReview(input: MemoryId | readonly MemoryId[], view?: MemoryView): MemoryReview {
    return this.reviewRegistry.createReview(this.memories, input, view === undefined ? undefined : this.resolve(view))
  }

  /**
   * 提交同次 Host 问答的单条/批量选择；伪造、重放或内容变化均拒绝。
   * @param review - 本实例登记的精确草稿快照，只能消费一次。
   * @param decision - 同次官方问答中逐条批准/拒绝的选择。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 实际提交的批准/拒绝身份。
   */
  async completeReview(review: MemoryReview, decision: MemoryDecision, signal?: AbortSignal): Promise<MemoryDecision> {
    const { expected, chosen } = this.reviewRegistry.validateDecision(review, decision)
    const { result, approvedReplacement, replacedIds } = await this.persistence.mutate(document =>
      this.reviewRegistry.applyDecisionInDocument({
        document, review, decision, expected, chosen, resolveView: v => this.resolve(v),
      }), signal)
    this.reviewRegistry.consume(review)
    if (approvedReplacement) {
      this.onMemoryChanged?.({ kind: 'correct', ...(replacedIds.length > 0 ? { affectedIds: replacedIds } : {}) })
    }
    if (result.approve.length > 0) this.onMemoryUpdated?.({ kind: 'approve' })
    return result
  }

  /**
   * 事实失效与近期磁盘清理在同一序列操作完成，不删除 Session/远端副本。
   * @param input - 待失效的事实身份。
   * @param signal - 等锁与提交开始前的取消信号。
   * @param expected - 用户看过的精确条目；持锁后再次校验。
   * @param view - Host 解析的当前会话/工作区身份。
   */
  async forget(
    input: MemoryId | readonly MemoryId[],
    signal?: AbortSignal,
    expected?: readonly MemoryRecord[],
    view?: MemoryView,
  ): Promise<void> {
    signal?.throwIfAborted()
    return this.persistence.executeForget({
      ids: uniqueIds(input),
      ...(signal === undefined ? {} : { signal }),
      ...(expected === undefined ? {} : { expected }),
      ...(view === undefined ? {} : { resolvedView: this.resolve(view) }),
    })
  }

  /**
   * 检查库中是否已有此真实范围，关闭会话的条目仍可管理。
   * @param scope - 用户选择的完整范围身份。
   * @returns 此范围已由现有事实或草稿记录时返回 `true`。
   */
  ownerScopeKnown(scope: MemoryScope): boolean {
    return scope.kind === 'global' || [...this.memories.records, ...this.memories.drafts].some(r => isDeepStrictEqual(r.scope, scope))
  }

  /**
   * 人类管理读取全库；过滤不会成为模型的可见范围。
   * @param filter - 范围种类过滤。
   * @param pendingPage - 草稿页码。
   * @param approvedPage - 当前事实页码。
   * @param historyPage - 历史页码。
   * @param evolutionPage - 演化页码。
   * @param query - 分页前应用的关键词、来源、类别与历史状态筛选。
   * @returns 同一已提交快照的有界页面。
   */
  ownerOverview(
    filter: MemoryOwnerFilter,
    pendingPage: number,
    approvedPage: number,
    historyPage: number,
    evolutionPage: number,
    query: MemoryOwnerQuery = { text: '', source: 'all' },
  ): MemoryOverview {
    return buildOwnerOverview({
      directory: this.directory,
      memories: this.memories,
      preferences: this.preferences.items,
      recent: this.persistence.bounded(this.recent.notes),
      embeddingFields: this.embeddingOverviewFields(),
      overlayUsage: row => this.usageTracker.overlayUsage(row),
      filter, pendingPage, approvedPage, historyPage, evolutionPage, query,
    })
  }

  /**
   * 只读核对长期账本完整性；重新读取文件，不修改、不修复、不写审计。
   * @param signal - 读取前后的取消信号；取消照常抛出，文件损坏则返回报告。
   * @returns 记录/草稿/演化数量、逐条可读问题与整体结论。
   */
  async verifyLedger(signal?: AbortSignal): Promise<MemoryLedgerReport> { return verifyMemoryLedger(this.persistence.memoryFile, signal) }

  /**
   * 用户修改已有有效事实的置顶/重要度；与事实提交共用队列和锁顺序。
   * @param id - 当前事实版本，已忘记/失效版本不允许修改。
   * @param update - 明确排序变更；重要度 0–100。
   * @param expected - 界面原元数据，`null` 表示当时未设置，防止旧页覆盖。
   * @param signal - 入队及原子写入前取消。
   * @param view - 会话入口将修改限制在锁内仍对该会话可见的事实。
   * @returns 已落盘元数据。
   */
  async setOwnerPreference(
    id: MemoryId,
    update: MemoryPreferenceUpdate,
    expected: MemoryPreference | null,
    signal: AbortSignal,
    view?: MemoryView,
  ): Promise<MemoryPreference> {
    signal.throwIfAborted()
    if (!validPreferenceUpdate(update)) throw new Error('memory: invalid preference update')
    if (update.importance !== undefined && (!Number.isInteger(update.importance) || update.importance < 0 || update.importance > 100)) {
      throw new Error('memory: invalid importance')
    }
    return this.persistence.commitOwnerPreference({
      id, update, expected, signal,
      ...(view === undefined ? {} : {
        assertVisible: (record) => { if (!inScope(record.scope, this.resolve(view))) throw new Error('memory: 事实在此会话中不可见。') },
      }),
    })
  }

  /**
   * 准备一次精确预览；不写文件，不接受客户端来源/权限字段。
   * @param command - 人类编辑意图。
   * @param signal - 预览所属界面/插件生命周期，取消即销毁计划。
   * @param scopeOverlap - 官方成员关系查询，仅用于判断 workspace 与 session 是否共同生效。
   * @returns Host 保存的精确变更预览；十分钟内一次性提交。
   */
  prepareOwner(
    command: MemoryOwnerCommand,
    signal: AbortSignal,
    scopeOverlap?: (first: MemoryScope, second: MemoryScope) => boolean,
  ): MemoryOwnerPlan {
    return this.ownerPlanRegistry.prepare({
      memories: this.memories, command, signal,
      ...(scopeOverlap === undefined ? {} : { scopeOverlap }),
      effectiveUseCountOf: row => this.usageTracker.effectiveUseCountOf(row),
      effectiveLastUsedAtOf: row => this.usageTracker.effectiveLastUsedAtOf(row),
      resolveWorkspaceRoot: wsId => this.resolveWorkspaceRoot(wsId),
    })
  }

  /**
   * 丢弃预览，取消不写入。
   * @param id - 本 Host 登记的计划身份。
   */
  cancelOwner(id: string): void { this.ownerPlanRegistry.cancel(id) }

  /**
   * 消费精确预览；文件锁下拒绝任何陈旧快照和新增到期。
   * @param id - 本 Host 生成的一次性身份；不接受客户端确认标志。
   * @param signal - 等待提交与原子写入开始前取消。
   * @returns 实际动作结果；跨文件忘记先提交权威真源再更新近期文件。
   */
  async commitOwner(id: string, signal: AbortSignal): Promise<MemoryOwnerResult> {
    const { plan, combinedSignal, consume, check } = this.ownerPlanRegistry.beginCommit(id, signal)
    return this.persistence.executeOwnerCommit({ plan, combinedSignal, consume, check })
  }

  /**
   * 会话记忆簿在当前可见范围内过滤和搜索，先过滤后分页，不刷使用统计也不暴露不可见范围。
   * @param view - Host 解析的当前会话/工作区身份。
   * @param filter - 范围种类筛选。
   * @param pendingPage - 草稿页码。
   * @param approvedPage - 现役条目页码。
   * @param historyPage - 历史条目页码。
   * @param evolutionPage - 演化记录页码。
   * @param query - 正文查询词、来源与分类过滤。
   * @param signal - 过期结算前的取消信号。
   * @returns 当前会话可见范围内的有界只读页面。
   */
  async sessionOverview(
    view: MemoryView,
    filter: MemoryOwnerFilter,
    pendingPage: number,
    approvedPage: number,
    historyPage: number,
    evolutionPage: number,
    query: MemoryOwnerQuery = { text: '', source: 'all' },
    signal?: AbortSignal,
  ): Promise<MemoryOverview> {
    validateOverviewParams(filter, [pendingPage, approvedPage, historyPage, evolutionPage], query, 'session')
    await this.settleExpirations(view, signal)
    const resolvedView = this.resolve(view)
    return buildSessionOverview({
      memories: this.memories,
      preferences: this.preferences.items,
      recent: this.recentNotes(resolvedView),
      embeddingFields: this.embeddingOverviewFields(),
      overlayUsage: row => this.usageTracker.overlayUsage(row),
      resolvedView, filter, pendingPage, approvedPage, historyPage, evolutionPage, query,
    })
  }

  /**
   * 删除单条近期要点；传入视图时要求该要点对当前会话可见。
   * @param id - 待删除的近期要点身份。
   * @param signal - 等待和原子提交开始前的取消信号。
   * @param view - 可选的当前会话视图；owner 管理可省略。
   * @returns 是否找到并删除该要点。
   */
  async removeRecentNote(id: string, signal?: AbortSignal, view?: MemoryView): Promise<boolean> {
    signal?.throwIfAborted()
    if (typeof id !== 'string' || id.trim() === '') throw new Error('memory: invalid recent note id')
    return this.persistence.mutateRecent((document) => {
      const resolved = view === undefined ? undefined : this.resolve(view)
      const index = document.notes.findIndex(note => note.id === id)
      const target = index < 0 ? undefined : document.notes[index]
      if (target === undefined) return false
      if (resolved !== undefined && !isRecentNoteVisibleInView(target, resolved)) throw new Error('memory: 近期要点不可见，无法删除。')
      document.notes.splice(index, 1)
      return true
    }, signal)
  }

  /**
   * 撤回单条近期要点的跨会话共享，将其收敛回原产生会话（`sharing = 'session'`）。
   * @param id - 待撤回共享的近期要点身份。
   * @param signal - 等待和原子提交开始前的取消信号。
   * @param view - 可选的当前会话视图。
   * @returns 更新后的近期要点副本。
   */
  async unshareRecentNote(id: string, signal?: AbortSignal, view?: MemoryView): Promise<RecentNote> {
    signal?.throwIfAborted()
    if (typeof id !== 'string' || id.trim() === '') throw new Error('memory: invalid recent note id')
    return this.persistence.mutateRecent((document) => {
      const resolved = view === undefined ? undefined : this.resolve(view)
      const target = document.notes.find(note => note.id === id)
      if (target === undefined) throw new Error('memory: 近期要点不存在或已被清理。')
      if (resolved !== undefined && !isRecentNoteVisibleInView(target, resolved)) throw new Error('memory: 近期要点不可见，无法修改共享范围。')
      target.sharing = 'session'
      return structuredClone(target)
    }, signal)
  }

  /**
   * 提供仅可追加近期条目的能力，未来 Host 调用方不能借它读取记忆。
   * @returns 只能追加近期条目的冻结能力。
   */
  recentWriter(): RecentWriter {
    return Object.freeze({ append: (input: RecentNoteInput, signal?: AbortSignal) => this.appendRecent(input, signal) })
  }

  /**
   * 持久保存调用方短条目；正文是否重复按每个读取 Session 判断。
   * @param input - 调用方准备并标注真实来源的候选值。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @param view - 可选的真实调用范围；正式工具在提交前重新检查引用可见性。
   * @param verifiedSourceText - 可信 Host 已核验的源全文，仅校验不落盘。
   * @param confirmed - 可信 Host 对本次正文、来源说明和分享范围取得明确许可。
   * @returns 已提交并受完整投影预算约束的要点。
   */
  async appendRecent(
    input: RecentNoteInput,
    signal?: AbortSignal,
    view?: MemoryView,
    verifiedSourceText?: string,
    confirmed = false,
  ): Promise<RecentNote> {
    validateProposalWriteInputs({
      input: { category: 'shared_experience', text: input.text, source: input.source },
      ...(verifiedSourceText === undefined ? {} : { verifiedSourceText }),
      requireSensitiveConfirmation: true,
      confirmed,
    })
    boundedText(input.text, RECENT_HARD_BYTES, 'recent text')
    const note: RecentNote = { ...structuredClone(input), id: randomUUID(), at: new Date().toISOString(), shadowedSeqs: [] }
    if (Buffer.byteLength(formatRecentContextText([note])) > this.persistence.maxBytes) {
      return Promise.reject(new Error('memory: recent note exceeds complete context byte limit'))
    }
    return this.persistence.mutateRecent((document) => {
      this.validateRecent(input, view, verifiedSourceText)
      document.notes.push(note)
      return note
    }, signal)
  }

  /**
   * 真实来源曾形成事实或正文复制已知事实时，必须显式保留依赖。
   * @param input - 待写近期条目。
   * @param view - 可选真实范围，提供时引用必须当前可见。
   * @param verifiedSourceText - 已核验的完整原话，不作为记忆字段保存。
   */
  validateRecent(input: RecentNoteInput, view?: MemoryView, verifiedSourceText?: string): void {
    validateRecentNote(this.memories, input, view === undefined ? undefined : this.resolve(view), verifiedSourceText)
  }

  /**
   * 为实时语音会话提供当前可见范围内的有界只读记忆摘要。
   * @param view - Host 解析的当前会话/工作区身份。
   * @param maxItems - 最多注入的条目数（默认 10）。
   * @param maxChars - 最多占用的字符预算（默认 1000）。
   * @returns 多行有界记忆列表；无有效条目时返回空字符串。
   */
  renderVoiceSummary(view: MemoryView, maxItems = 10, maxChars = 1000): string {
    return renderVoiceSummaryFromRecords(this.listApproved(view), this.preferences.items, maxItems, maxChars)
  }

  /**
   * 每次同步投影检查授权分享、本会话可见来源与长期失效关系。
   * @param sessionId - 官方 Session 身份。
   * @param visible - 当前会话表面仍可见的来源序号。
   * @param view - Host 解析的当前会话/工作区身份。
   * @param maxBytes - 可选的最大 UTF-8 字节预算。
   * @param options - 可选域过滤开关。
   * @returns 有界的字面 XML 包装文本，空集合为空字符串。
   */
  renderRecent(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes?: number,
    options?: { readonly excludeDomains?: readonly MemoryDomain[] },
  ): string {
    return renderStoreRecent(this.contextDeps(), {
      sessionId, visible, view,
      ...(maxBytes === undefined ? {} : { maxBytes }),
      ...(options?.excludeDomains === undefined ? {} : { excludeDomains: options.excludeDomains }),
    })
  }

  /**
   * 为新会话或压缩后的会话折叠不在当前可见窗口内的核心长期记忆。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param view - 当前工作区与会话可见视角。
   * @param maxBytes - 可选的最大 UTF-8 字节预算。
   * @param options - 可选查询上下文。
   * @returns 有界的核心长期记忆上下文块，或无跨窗口核心条时返回空字符串。
   */
  renderCoreContext(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes?: number,
    options?: { readonly query?: string },
  ): string {
    return renderStoreCoreContext(this.contextDeps(), {
      sessionId, visible, view,
      ...(maxBytes === undefined ? {} : { maxBytes }),
      ...(options?.query === undefined ? {} : { query: options.query }),
    })
  }

  /**
   * 仅基于本机内存 BM25 缓存为当前轮用户输入做低延迟、零网络的 Top-K 长期记忆预召回。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param query - 当前轮最新用户输入。
   * @param view - 当前工作区与会话可见视角。
   * @param excludeIds - 需跳过的已注入记忆 ID 集合。
   * @param maxBytes - 可选的最大 UTF-8 字节预算。
   * @param limit - 最多返回的预召回条数，默认 5 条。
   * @param excludeTexts - 可选的近期已召回正文去重集合。
   * @returns 有界的 `<recalled_memory>` 上下文块；无高置信命中时返回空字符串。
   */
  renderRelevantContext(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    query: string,
    view: MemoryView = { sessionId },
    excludeIds: ReadonlySet<MemoryId> = new Set(),
    maxBytes?: number,
    limit = 5,
    excludeTexts?: ReadonlySet<string>,
  ): string {
    return renderStoreRelevantContext(this.contextDeps(), {
      sessionId, visible, query, view, excludeIds,
      ...(maxBytes === undefined ? {} : { maxBytes }),
      limit,
      ...(excludeTexts === undefined ? {} : { excludeTexts }),
    })
  }

  /**
   * 渲染稳定态会话记忆上下文（仅 `<recent_memory>` 与 `<core_memory>`），不随每轮用户输入变化。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param view - 当前工作区与会话可见视角。
   * @param maxBytes - 可选的总 UTF-8 字节预算。
   * @param options - 可选首轮查询上下文。
   * @returns 稳定态上下文块，无内容时返回空字符串。
   */
  renderStableContext(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes = this.persistence.maxBytes,
    options?: { readonly query?: string },
  ): string {
    return renderStoreStableContext(this.contextDeps(), {
      sessionId, visible, view, maxBytes,
      ...(options?.query === undefined ? {} : { query: options.query }),
    }).text
  }

  /**
   * 计算带结构拆分信息的稳定态上下文快照（供根会话 KV-Cache 冻结 `<core_memory>` 并记录已投影 ID 与摘要）。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param view - 当前工作区与会话可见视角。
   * @param maxBytes - 可选的总 UTF-8 字节预算。
   * @param options - 可选首轮查询上下文。
   * @returns 包含拆分后 `<recent_memory>`、`<core_memory>` 与命中 ID/摘要的快照对象。
   */
  renderStableContextSnapshot(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes = this.persistence.maxBytes,
    options?: { readonly query?: string },
  ): {
    readonly text: string
    readonly recentText: string
    readonly coreText: string
    readonly coreIds: ReadonlySet<MemoryId>
    readonly coreSnippets: ReadonlyMap<MemoryId, string>
  } {
    return renderStoreStableSnapshot(this.contextDeps(), {
      sessionId, visible, view, maxBytes,
      ...(options?.query === undefined ? {} : { query: options.query }),
    })
  }

  /**
   * 根会话冻结期渲染：保持先前捕获的 `<core_memory>` 字节完全不变，仅把剩余预算动态分配给 `<recent_memory>`。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param view - 当前工作区与会话可见视角。
   * @param frozenCoreText - 首轮冻结保存的 `<core_memory>` 原文字节串。
   * @param maxBytes - 可选的总 UTF-8 字节预算。
   * @returns 稳定冻结后的完整上下文块。
   */
  renderStableWithFrozenCore(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    frozenCoreText = '',
    maxBytes = this.persistence.maxBytes,
  ): string {
    return renderStoreStableWithFrozenCore(this.contextDeps(), { sessionId, visible, view, frozenCoreText, maxBytes })
  }

  /**
   * 查找被 `correct` / `moveOrPromote` 等演化链路替代后的当前有效最新条目 ID 与正文摘要。
   * @param oldId - 已被替代或撤销的旧条目 ID。
   * @param view - 可选当前可见视图。
   * @returns 最新有效替换条目的 ID 与摘要信息，不存在时返回 `undefined`。
   */
  findActiveReplacement(
    oldId: MemoryId,
    view?: MemoryView,
  ): { readonly id: MemoryId; readonly snippet: string; readonly truncated: boolean } | undefined {
    return findStoreActiveReplacement(this.contextDeps(), oldId, view)
  }

  /**
   * 列出当前应纳入 `<core_memory>` 的有效核心条目摘要。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param view - 当前工作区与会话可见视角。
   * @param maxBytes - 可选的总 UTF-8 字节预算。
   * @param options - 可选查询上下文。
   * @returns 活跃核心记忆候选摘要列表。
   */
  listActiveCoreCandidates(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes = this.persistence.maxBytes,
    options?: { readonly query?: string },
  ): readonly {
    readonly id: MemoryId
    readonly category: MemoryCategory
    readonly scope: MemoryScope['kind']
    readonly text: string
    readonly truncated: boolean
  }[] {
    return listStoreActiveCoreCandidates(this.contextDeps(), {
      sessionId, visible, view, maxBytes,
      ...(options?.query === undefined ? {} : { query: options.query }),
    })
  }

  /**
   * 渲染单轮易变预召回上下文（仅 `<recalled_memory>`），自动排除当前稳定态 `<core_memory>` 已注入的条目 ID。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param query - 当前轮最新真实用户输入。
   * @param view - 当前工作区与会话可见视角。
   * @param maxBytes - 可选的 `<recalled_memory>` 最大 UTF-8 字节预算。
   * @param limit - 最多返回的预召回条数，默认 3 条。
   * @param stableMaxBytes - 用于计算 `<core_memory>` 排除集合的稳定态字节预算。
   * @returns 有界的 `<recalled_memory>` 上下文块；无高置信命中时返回空字符串。
   */
  renderRecalledContext(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    query: string,
    view: MemoryView = { sessionId },
    maxBytes?: number,
    limit = 3,
    stableMaxBytes = this.persistence.maxBytes,
  ): string {
    return renderStoreRecalledContext(this.contextDeps(), {
      sessionId, visible, query, view,
      ...(maxBytes === undefined ? {} : { maxBytes }),
      limit, stableMaxBytes,
    })
  }

  /**
   * 构建当前视图下活跃长期记忆的第三层确定性主题目录。
   * @param view - 可选当前会话/工作区视图。
   * @param coreIds - 可选已在 `<core_memory>` 中展开的记忆 ID 集合。
   * @returns 按确定性顺序排列的主题桶汇总列表。
   */
  listTopicDirectory(view?: MemoryView, coreIds?: ReadonlySet<MemoryId>): readonly MemoryTopicBucketSummary[] {
    return buildMemoryTopicDirectory({ approvedRecords: this.listApproved(view), ...(coreIds === undefined ? {} : { coreIds }) })
  }

  /**
   * 执行 0-Token 确定性记忆健康与抗腐化审计。
   * @param view - 可选当前会话/工作区视图；省略时审计全库。
   * @param nowMs - 可选基准时间戳（毫秒），默认取系统当前时间。
   * @returns 结构化的记忆健康审计报告。
   */
  inspectHealth(view?: MemoryView, nowMs = Date.now()): MemoryHealthReport {
    return inspectStoreHealth({
      memories: this.memories,
      preferences: this.preferences.items,
      maxBytes: this.persistence.maxBytes,
      recallEngine: this.recallEngine,
      usageTracker: this.usageTracker,
      liveness: this.liveness,
      recordVisible,
      ...(view === undefined ? {} : { resolvedView: this.resolve(view) }),
      nowMs,
    })
  }

  /**
   * 执行 Auto-Dream 2.0 睡眠期/手动安全维护：基于实时健康审计幂等暂存人工可审阅合并草稿。
   * @param options - 可选视图范围、取消信号与单次草稿上限。
   * @returns 健康报告、本次新暂存合并草稿回执与幂等跳过计数。
   */
  async runDreamHygiene(options?: {
    readonly view?: MemoryView
    readonly signal?: AbortSignal
    readonly maxDrafts?: number
    readonly beforeCommit?: () => void
  }): Promise<MemoryDreamHygieneResult> {
    options?.signal?.throwIfAborted()
    const resolvedView = options?.view === undefined ? undefined : this.resolve(options.view)
    return runStoreDreamHygiene({
      ...(resolvedView === undefined ? {} : { resolvedView }),
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
      ...(options?.maxDrafts === undefined ? {} : { maxDrafts: options.maxDrafts }),
      ...(options?.beforeCommit === undefined ? {} : { beforeCommit: options.beforeCommit }),
      syncReadOnly: () => this.syncIfStaleOnDisk({ readOnly: true }),
      inspectHealth: () => this.inspectHealth(resolvedView),
      getMemories: () => this.memories,
      listApproved: v => this.listApproved(v),
      getRecord: (id, v) => this.get(id, v),
      usageTracker: this.usageTracker,
      stageProposal: (proposal, stageSignal) =>
        this.persistence.mutate((document) => {
          const beforeCount = document.drafts.length
          const staged = applyProposeInDocument({
            document,
            input: proposal,
            ...(resolvedView === undefined ? {} : { resolvedView }),
            draftReason: 'dream-hygiene',
          })
          return document.drafts.length > beforeCount ? staged : undefined
        }, stageSignal, options?.beforeCommit, undefined, { mutatesRecords: false }),
    })
  }

  /**
   * 异步渲染单轮 `<recalled_memory>` 并返回实际纳入的记忆 ID 列表。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param query - 当前轮最新真实用户输入。
   * @param view - 当前工作区与会话可见视角。
   * @param maxBytes - 可选的 `<recalled_memory>` 最大 UTF-8 字节预算。
   * @param limit - 最多返回的预召回条数，默认 3 条。
   * @param stableMaxBytes - 用于计算 `<core_memory>` 排除集合的稳定态字节预算。
   * @param signal - 取消信号。
   * @param excludeTexts - 可选的近期已召回正文去重集合。
   * @param overrideExcludeIds - 可选覆盖的已注入核心记忆 ID 排除集合。
   * @param options - 可选异步召回行为开关。
   * @returns 有界的 `<recalled_memory>` 文本块与实际命中的记忆 ID 列表。
   */
  async renderRecalledContextAsyncDetailed(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    query: string,
    view: MemoryView = { sessionId },
    maxBytes?: number,
    limit = 3,
    stableMaxBytes = this.persistence.maxBytes,
    signal?: AbortSignal,
    excludeTexts?: ReadonlySet<string>,
    overrideExcludeIds?: ReadonlySet<MemoryId>,
    options?: { readonly skipSyncProbe?: boolean },
  ): Promise<{ readonly text: string; readonly ids: readonly MemoryId[] }> {
    return renderStoreRecalledContextAsyncDetailed(this.contextDeps(), {
      sessionId, visible, query, view,
      ...(maxBytes === undefined ? {} : { maxBytes }),
      limit, stableMaxBytes,
      ...(signal === undefined ? {} : { signal }),
      ...(excludeTexts === undefined ? {} : { excludeTexts }),
      ...(overrideExcludeIds === undefined ? {} : { overrideExcludeIds }),
      ...(options?.skipSyncProbe === undefined ? {} : { skipSyncProbe: options.skipSyncProbe }),
    })
  }

  /**
   * 异步渲染单轮 `<recalled_memory>`；当已配置词向量路由时优先复用只读混合语义召回，否则平滑降级为纯本地 BM25。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param query - 当前轮最新真实用户输入。
   * @param view - 当前工作区与会话可见视角。
   * @param maxBytes - 可选的 `<recalled_memory>` 最大 UTF-8 字节预算。
   * @param limit - 最多返回的预召回条数，默认 3 条。
   * @param stableMaxBytes - 用于计算 `<core_memory>` 排除集合的稳定态字节预算。
   * @param signal - 取消信号。
   * @param excludeTexts - 可选的近期已召回正文去重集合。
   * @param overrideExcludeIds - 可选覆盖的已注入核心记忆 ID 排除集合。
   * @returns 有界的 `<recalled_memory>` 上下文块；无高置信命中时返回空字符串。
   */
  async renderRecalledContextAsync(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    query: string,
    view: MemoryView = { sessionId },
    maxBytes?: number,
    limit = 3,
    stableMaxBytes = this.persistence.maxBytes,
    signal?: AbortSignal,
    excludeTexts?: ReadonlySet<string>,
    overrideExcludeIds?: ReadonlySet<MemoryId>,
  ): Promise<string> {
    const detailed = await this.renderRecalledContextAsyncDetailed(
      sessionId, visible, query, view, maxBytes, limit, stableMaxBytes, signal, excludeTexts, overrideExcludeIds,
    )
    return detailed.text
  }

  /**
   * 组合单轮上下文注入内容，按总字节预算依次注入 `<recent_memory>`、`<core_memory>` 与 `<recalled_memory>`。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param view - 当前工作区与会话可见视角。
   * @param query - 当前轮最新用户输入；空串或过短时不触发预召回。
   * @param maxBytes - 可选的总 UTF-8 字节预算，默认使用 `this.persistence.maxBytes`。
   * @returns 合并后的上下文块，无内容时返回空字符串。
   */
  renderTurnContext(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    query = '',
    maxBytes = this.persistence.maxBytes,
  ): string {
    return renderStoreTurnContext(this.contextDeps(), { sessionId, visible, view, query, maxBytes })
  }

  /**
   * compaction 的实际表面替换完成后记录已有短要点来源，不生成摘要。
   * @param sessionId - 官方 Session 身份，不以目录或 Agent 名代替。
   * @param shadowed - 压缩真正覆盖的来源序号集合。
   */
  async recordShadowed(sessionId: SessionId, shadowed: ReadonlySet<number>): Promise<void> {
    return this.persistence.mutateRecent((document) => {
      for (const note of document.notes) {
        if (note.source.sessionId === sessionId) {
          const hidden = note.source.seqs.filter(seq => shadowed.has(seq))
          note.shadowedSeqs = [...new Set([...note.shadowedSeqs, ...hidden])]
        }
      }
    })
  }

  /**
   * `turn/end` 逐出失效/过界条目，先内存只读检查无待清理项时直接短路返回，不加双锁、不写盘。
   */
  async pruneRecent(): Promise<void> {
    if (this.recent.notes.length === 0) return
    const retained = this.persistence.bounded(this.recent.notes, this.memories)
    if (retained.length === this.recent.notes.length && retained.every((note, idx) => note.id === this.recent.notes[idx]?.id)) {
      return
    }
    await this.persistence.mutateRecent(() => {})
  }

  /**
   * 0-Token 记录根会话真实用户消息或已核实 ASR 的情境线索至 `cues.json`。
   * @param sessionId - 根会话标识。
   * @param seq - 会话事件序号。
   * @param text - 真实用户文本。
   * @param signal - 可选取消信号。
   * @returns 入环线索副本或 `undefined`。
   */
  async recordUserCue(sessionId: SessionId, seq: number, text: string, signal?: AbortSignal): Promise<MemoryCue | undefined> {
    return this.cueAdapter.recordUserCue(sessionId, seq, text, signal)
  }

  /**
   * 0-Token 记录桌宠自由聊等轻量对话中的用户情境线索至 `cues.json`。
   * @param payload - 桌宠标识、用户输入文本及可选会话上下文。
   * @param signal - 可选取消信号。
   * @returns 入环线索副本或 `undefined`。
   */
  async recordEphemeralCue(payload: Parameters<CueBuffer['recordEphemeralCue']>[0], signal?: AbortSignal): Promise<MemoryCue | undefined> {
    return this.cueAdapter.recordEphemeralCue(payload, signal)
  }

  /**
   * 0-Token 记录根会话共创工具调用的情境线索。
   * @param sessionId - 根会话标识。
   * @param seq - 事件序号。
   * @param toolName - 工具名称。
   * @param rawArgs - 原始参数。
   * @param signal - 可选取消信号。
   * @returns 入环线索副本或 `undefined`。
   */
  async recordToolCue(
    sessionId: SessionId,
    seq: number,
    toolName: string,
    rawArgs: unknown,
    signal?: AbortSignal,
  ): Promise<MemoryCue | undefined> {
    return this.cueAdapter.recordToolCue(sessionId, seq, toolName, rawArgs, signal)
  }

  /**
   * 记录压缩折叠事件序号对未巩固线索的覆盖状态。
   * @param sessionId - 根会话标识。
   * @param shadowedSeqs - 被压缩折叠的序号列表。
   * @param signal - 可选取消信号。
   */
  async noteCompactionCueSummary(sessionId: SessionId, shadowedSeqs: readonly number[], signal?: AbortSignal): Promise<void> {
    return this.cueAdapter.noteCompactionSummary(sessionId, shadowedSeqs, signal)
  }

  /**
   * 读取当前尚未巩固的线索副本。
   * @param sessionId - 可选目标会话过滤。
   * @returns 未巩固线索列表。
   */
  listUnconsolidatedCues(sessionId?: SessionId): MemoryCue[] { return this.cueAdapter.listUnconsolidated(sessionId) }

  /**
   * 检查指定会话与消息序号是否已被用户撤回或遗忘抑制。
   * @param sessionId - 目标会话标识。
   * @param seq - 消息事件序号。
   * @returns 已抑制时返回 `true`。
   */
  isCueSeqSuppressed(sessionId: string, seq: number): boolean { return this.cueAdapter.isSeqSuppressed(sessionId, seq) }

  /**
   * 列出当前存在未巩固线索的桌宠虚拟会话标识（`avenlo-pet:<petId>`）。
   * @returns 待巩固桌宠虚拟会话标识列表。
   */
  listPendingPetSessionIds(): string[] { return this.cueAdapter.listPendingPetSessionIds() }

  /**
   * 读取顶栏胶囊所需的未巩固线索统计与轻提示标记。
   * @param sessionId - 可选目标会话标识。
   * @returns 线索计数、提示标记与最近做梦日。
   */
  getCueStatus(sessionId?: string): MemoryCueStatus { return this.cueAdapter.getStatus(sessionId) }

  /**
   * 忽略当前会话（或全局）已累积线索的整理提示。
   * @param sessionId - 可选目标会话标识。
   * @param signal - 可选取消信号。
   */
  async dismissCuePrompt(sessionId?: string, signal?: AbortSignal): Promise<void> {
    return this.cueAdapter.dismissPrompt(sessionId, signal)
  }

  /**
   * 将指定线索标记为已完成巩固，并可选记录当日睡前做梦巩固标记。
   * @param cueIds - 已处理线索身份列表。
   * @param options - 可选会话清理与做梦日期。
   * @param signal - 可选取消信号。
   */
  async markCuesConsolidated(
    cueIds: readonly string[],
    options?: { sessionId?: string; dreamDay?: string },
    signal?: AbortSignal,
  ): Promise<void> {
    return this.cueAdapter.markConsolidated(cueIds, options, signal)
  }

  /**
   * 仅从已核准全局记忆及未巩固安全线索提取脱敏短摘，并计算最早失效时间戳。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @param options - 可选条数与时间窗天数。
   * @returns 脱敏短摘列表与最早过期/出窗时间戳。
   */
  getPetDigestSnapshot(now = Date.now(), options?: MemoryPetDigestOptions): {
    readonly items: readonly MemoryPetDigestItem[]
    readonly nextStaleAt: number
  } {
    return this.cueAdapter.getPetDigestSnapshot({
      approvedRecords: this.listApproved(),
      memories: this.memories,
      preferences: this.preferences.items,
      now,
      ...(options === undefined ? {} : { options }),
    })
  }

  /**
   * 仅从已核准全局记忆及未巩固安全线索提取脱敏短摘（绝不回退会话范围或敏感事实）。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @param options - 可选条数与时间窗天数。
   * @returns 脱敏短摘列表。
   */
  getPetDigest(now = Date.now(), options?: MemoryPetDigestOptions): readonly MemoryPetDigestItem[] {
    return this.getPetDigestSnapshot(now, options).items
  }

  /**
   * 获取当前实例已知的最新单调提交序列号（供 OCC/CAS 并发校验与子代理快照锚定）。
   * @returns 当前单调提交序列号。
   */
  getCommitSeq(): number { return this.persistence.commitSeq }

  /**
   * 后台非阻塞向量预热：仅在已配置嵌入且存在未缓存活跃条目时增量写入 `VectorCache`。
   * @param signal - 可选取消信号。
   * @param maxCards - 本轮最多预热的活跃卡片数量，默认 32。
   * @returns 实际预热条目数与是否跳过标记。
   */
  async warmVectorsAsync(signal?: AbortSignal, maxCards = 32): Promise<{ readonly warmed: number; readonly skipped: boolean }> {
    return this.recallEngine.warmVectorsAsync({
      resolved: this.persistence.resolveEmbeddingFn(),
      memories: () => this.memories,
      semanticIndex: this.persistence.semanticIndex,
      usageTracker: this.usageTracker,
      ...(signal === undefined ? {} : { signal }),
      maxCards,
    })
  }

  /**
   * 访问按当前 Store 实例隔离的巩固单飞锁与解析失败退避注册表。
   * @returns 当前存储实例所属的 {@link ConsolidationFlightRegistry}。
   */
  getConsolidationRegistry(): ConsolidationFlightRegistry { return this.consolidationRegistry }

  /**
   * 访问可删重建的 SQLite 派生运行时内核（供巩固租约、模型别名索引与 2-hop 二分图使用）。
   * @returns 运行时派生 SQLite 内核实例。
   */
  getRuntimeDb(): MemoryRuntimeDb { return this.runtimeDb }

  /**
   * 批量更新异步模型展开的双语别名/标签/摘要索引，立即同步 2-hop PPR 实体图边并刷新本地 BM25 词袋缓存。
   * @param entries - 模型生成的多语别名索引条目列表。
   */
  applyModelIndexEntries(entries: readonly MemoryIndexEntry[]): void { this.persistence.applyModelIndexEntries(entries) }

  /**
   * 跨进程权威水位线检查并在磁盘领先时同步更新内存快照；`readOnly: true` 时绝不触盘删除向量缓存。
   * @param options - 可选只读控制选项。
   * @returns 是否发生了跨进程同步刷新。
   */
  async syncIfStaleOnDisk(options?: { readonly readOnly?: boolean }): Promise<boolean> {
    return this.persistence.syncIfStaleOnDisk(options)
  }

  /**
   * 跨 60 天版本级前向因果闭包外科回滚：前向清理污染后代，多父节点良性子项标 `needs_reverify` 而非销毁，并从双时态历史恢复旧版本。
   * @param targetTxIdOrRecordId - 出错事务 ID 或记录 ID。
   * @param view - 可选当前可见视图。
   * @param signal - 可选取消信号。
   * @returns 恢复记录、被清理后代 ID 与待复核 ID 列表。
   */
  async rollbackCausalClosure(
    targetTxIdOrRecordId: string,
    view?: MemoryView,
    signal?: AbortSignal,
  ): Promise<{
    readonly restored: MemoryRecord[]
    readonly contaminatedIds: readonly MemoryId[]
    readonly needsReverifyIds: readonly MemoryId[]
  }> {
    const outcome = await this.persistence.mutate(document => applyCausalRollbackInDocument({
      document,
      targetTxIdOrRecordId,
      ...(view === undefined ? {} : { resolvedView: this.resolve(view) }),
      anchorLabelForScope: scope => this.liveness.anchorLabelForScope(scope),
    }), signal, undefined, 'COMPENSATE')
    this.persistence.syncAfterCausalRollback(outcome.contaminatedIds, outcome.restored)
    this.onMemoryChanged?.({ kind: 'undo', affectedIds: [...outcome.contaminatedIds] })
    return outcome
  }

  /**
   * 一等原子挪窝/重新归类/一键升格全局（完整保留 `factId`、创建时间与演化审计链）。
   * @param id - 待迁移或更新的活跃记忆条目 ID。
   * @param update - 可选的目标作用域、业务域、子类型、主题、掌握态或正文变更。
   * @param view - 可选当前可见视图范围。
   * @param signal - 等待和原子提交开始前的取消信号。
   * @param scopeOverlap - 可选官方成员关系重叠检查器。
   * @returns 迁移提交后的最新活跃记忆记录副本。
   */
  async moveOrPromote(
    id: MemoryId,
    update: {
      readonly domain?: MemoryDomain
      readonly kind?: MemoryKind
      readonly topic?: string
      readonly mastery?: MemoryMastery
      readonly scope?: MemoryScope
      readonly text?: string
    },
    view?: MemoryView,
    signal?: AbortSignal,
    scopeOverlap?: (first: MemoryScope, second: MemoryScope) => boolean,
  ): Promise<MemoryRecord> {
    const updated = await this.persistence.mutate(document => applyMoveOrPromoteInDocument({
      document, id, update,
      ...(view === undefined ? {} : { resolvedView: this.resolve(view) }),
      ...(scopeOverlap === undefined ? {} : { scopeOverlap }),
      anchorLabelForScope: scope => this.liveness.anchorLabelForScope(scope),
      resolveWorkspaceRoot: wsId => this.resolveWorkspaceRoot(wsId),
    }), signal, undefined, 'MOVE')
    this.onMemoryChanged?.({ kind: 'correct', affectedIds: [id] })
    return updated
  }

  /**
   * 推进学习域 FSRS-6 复测状态（1=Again 2=Hard 3=Good 4=Easy）。
   * @param id - 学习条目 ID。
   * @param rating - FSRS-6 评分（1–4）。
   * @param view - 可选可见视图。
   * @param signal - 可选取消信号。
   * @param beforeCommit - 可选原子落盘前钩子。
   * @returns 更新后的学习条目与是否晋升 `mastered` 标记。
   */
  async recordStudyReview(
    id: MemoryId,
    rating: 1 | 2 | 3 | 4,
    view?: MemoryView,
    signal?: AbortSignal,
    beforeCommit?: () => void,
  ): Promise<{ readonly record: MemoryRecord; readonly promotedToMastered: boolean }> {
    const out = await this.persistence.mutate(document => applyStudyReviewInDocument({
      document, id, rating, ...(view === undefined ? {} : { resolvedView: this.resolve(view) }),
    }), signal, beforeCommit, 'REVIEW')
    this.onMemoryUpdated?.({ kind: 'remember' })
    return out
  }

  /**
   * 按 FSRS-6 反向紧迫度（1 - R(t)）列出已到期或濒临遗忘的学习域错题/薄弱点。
   * @param view - 可选当前可见视图。
   * @param limit - 最大返回条数，默认 5。
   * @param nowMs - 可选计算基准时间戳（毫秒）。
   * @returns 到期学习条目及紧迫度评分列表。
   */
  listDueStudyReviews(view?: MemoryView, limit = 5, nowMs = Date.now()): { readonly record: MemoryRecord; readonly urgency: number }[] {
    return listStoreDueStudyReviews({
      memories: this.memories,
      usageTracker: this.usageTracker,
      ...(view === undefined ? {} : { approvedForView: this.listApproved(this.resolve(view)) }),
      limit,
      nowMs,
    })
  }

  /**
   * 渲染独立学习域到期复习槽 `<study_review_due>`。
   * @param view - 当前会话/工作区视图。
   * @param limit - 最大展示条数，默认 3。
   * @param nowMs - 可选基准时间戳（毫秒）。
   * @returns 有界的 `<study_review_due>` 文本或空字符串。
   */
  renderDueStudyContext(view: MemoryView, limit = 3, nowMs = Date.now()): string {
    return formatDueStudyContext(this.listDueStudyReviews(view, limit, nowMs))
  }

  /**
   * 扫描本地 `files/cards/*.md` 的外部编辑器修改。
   * @returns 扫描变更详情及防误删熔断状态。
   */
  async scanLocalCardEdits(): Promise<MemoryCardScanReport> {
    const active = memoryValidity(this.memories)
    return scanLocalCardEdits(this.directory, this.memories.records.filter(row => active(row.id)))
  }

  /**
   * 受控提交经用户预览确认的本地卡片编辑。
   * @param diffs - 经确认的卡片差异项列表。
   * @param signal - 可选取消信号。
   * @param scopeOverlap - 可选作用域成员重叠检查器。
   * @returns 更新、删除与跳过的计数汇总。
   */
  async commitLocalCardEdits(
    diffs: readonly MemoryCardEditDiff[],
    signal?: AbortSignal,
    scopeOverlap?: (first: MemoryScope, second: MemoryScope) => boolean,
  ): Promise<{ readonly updated: number; readonly deleted: number; readonly skipped: number }> {
    return executeLocalCardEdits({
      memories: this.memories,
      diffs,
      forget: id => this.forget(id, signal),
      updateText: async (id, newText) => { await this.moveOrPromote(id, { text: newText }, undefined, signal, scopeOverlap) },
    })
  }

  /**
   * 子代理向隔离提案箱追加候选（严禁直写主真源；返回是否真实落盘）。
   * @param record - 子代理提交的提案记录。
   * @returns 成功写入返回 `true`，重复或拒绝返回 `false`。
   */
  enqueueSubagentProposal(record: Omit<SubagentProposalRecord, 'status'>): boolean {
    return this.runtimeDb.enqueueSubagentProposal(record)
  }

  /**
   * 列出主会话待结算的子代理提案。
   * @param rootSessionId - 根会话标识。
   * @returns 待结算子代理提案数组。
   */
  listPendingSubagentProposals(rootSessionId: string): SubagentProposalRecord[] {
    return this.runtimeDb.listPendingSubagentProposals(rootSessionId)
  }

  /**
   * 忽略当前根会话全部待处理提案（标记为 rejected，不再打扰用户）。
   * @param rootSessionId - 根会话标识。
   * @returns 本次标记拒绝的提案数量。
   */
  dismissSubagentProposals(rootSessionId: string): number {
    const pending = this.runtimeDb.listPendingSubagentProposals(rootSessionId)
    for (const row of pending) this.runtimeDb.markSubagentProposalStatus(row.proposalId, 'rejected')
    if (pending.length > 0) this.persistence.notifyRevision()
    return pending.length
  }

  /**
   * 主代理 Lead-Gate 确定性结算器（SWMR + multi-CaMeL + Abstain 矛盾弃权）。
   * @param rootSessionId - 根会话标识。
   * @param view - 当前根会话视图。
   * @param signal - 可选取消信号。
   * @returns 直接提交的记忆、转入草稿列表与弃权冲突计数。
   */
  async settleSubagentProposals(
    rootSessionId: SessionId,
    view: MemoryView,
    signal?: AbortSignal,
  ): Promise<{ readonly committed: MemoryRecord[]; readonly drafts: MemoryDraft[]; readonly abstained: number }> {
    return this.subagentSettlement.settle({
      rootSessionId,
      view,
      ...(signal === undefined ? {} : { signal }),
      resolveView: v => this.resolve(v),
      runtimeDb: this.runtimeDb,
      proposeDraft: (proposal, resolvedView, sourceText, draftReason) =>
        this.propose(proposal, signal, resolvedView, sourceText, false, undefined, {
          deferSensitiveConfirmation: true,
          ...(draftReason === undefined ? {} : { draftReason }),
        }),
      commitDirect: (proposal, resolvedView, sourceText, baseCommitSeq) =>
        this.remember(proposal, resolvedView, signal, {
          approval: 'lead-gate',
          verifiedSourceText: sourceText,
          baseCommitSeq,
        }),
    })
  }

  /**
   * 显式按需跨工作区只读检索（默认绝不在 `pre-step` 自动混搜，严防负迁移）。
   * @param query - 检索查询文本。
   * @param view - 当前会话/工作区视图。
   * @param limit - 最大返回条数，默认 5。
   * @returns 附带来源工作区标识的跨工作区只读命中列表。
   */
  recallCrossWorkspace(
    query: string,
    view: MemoryView,
    limit = 5,
  ): { readonly record: MemoryRecord; readonly sourceWorkspaceId: string }[] {
    return rankCrossWorkspaceRecords({
      memories: this.memories,
      query,
      resolvedView: this.resolve(view),
      tokensFor: item => this.recallEngine.tokensFor(item),
      limit,
    })
  }

  /**
   * 等待本实例已排队的写操作；业务调用的原始错误仍由其调用方处理。
   */
  async idle(): Promise<void> {
    return this.persistence.idle([this.cueAdapter.idle(), ...this.subagentSettlement.pendingPromises()])
  }

  /**
   * 关闭底层常驻 SQLite 派生向量缓存与运行时内核连接，立即释放进程句柄池与内存缓存。
   */
  close(): void {
    this.consolidationRegistry.clear()
    this.ownerPlanRegistry.clearAll()
    this.cueAdapter.close()
    this.persistence.close()
  }
}

/**
 * 官方产品组合显式传入写能力；不通过 Cordis 总线或模块单例寻找存储。
 * @param writer - 仅可追加近期条目的能力。
 * @param note - 有界短要点、来源与明确依赖。
 * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
 * @returns 原拥有者已提交的近期条目。
 */
export async function writeRecent(writer: RecentWriter, note: RecentNoteInput, signal?: AbortSignal): Promise<RecentNote> {
  return writer.append(note, signal)
}
