/** 单一权威 `avenlo-core.sqlite` 记忆存储；批准/失效/近期/偏好/墓碑/情景均在同库单事务内提交。 */
import { mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { openCoreDb, resolveCoreDbPath, type AvenloCoreDbService } from './core-db.ts'
import { getOrCreateStoreBudgetLedger, type BudgetLedger } from './budget-ledger.ts'
import { COLD_MEMORY_STATUSES, loadCoreMemoryState, loadMemoryRecordById, loadMemoryRecordsByFactId, loadMemoryRecordsByStatuses } from './core-memory-dao.ts'
import { CueBuffer } from './cues.ts'
import { memoryId, parseScope, type MemoryDocument, type RecentDocument } from './durable.ts'
import type { ResolvedMemoryEmbedding } from './embedding.ts'
import { recordVisible, visible as inScope } from './evolution.ts'
import type { AutonomousRecoveryDraftInput } from './experience.ts'
import { MemoryIdleScheduler, type IdleTickOptions, type IdleTickSummary } from './idle-scheduler.ts'
import { pickDefined } from './internal-helpers.ts'
import { applyReuseReinforcement, isSilentComplianceBehavioralRecord } from './memory-governance.ts'
import { scanLocalCardEdits, type MemoryCardEditDiff, type MemoryCardScanReport, type WorkspaceAnchorIdentity } from './memory-cards.ts'
import { buildMemoryTopicDirectory } from './memory-index-dir.ts'
import { emptyPreferences, type MemoryPreferencesDocument } from './preferences.ts'
import type { MemoHarnessKnobs, MemoHarnessState, RetrievalFeedbackEvent } from './retrieval-harness.ts'
import type { MemoryRuntimeDb, SubagentProposalRecord } from './runtime-db.ts'
import { buildPetDigestSnapshot, formatDueStudyContext, formatRecentContextText, renderVoiceSummaryFromRecords, validateRecentNote, type RecalledContextResult } from './store-context.ts'
import { StoreContextCoordinator, type StoreContextDeps } from './store-cue.ts'
import { boundedText, resolveEvolution, uniqueIds, validPreferenceUpdate } from './store-evolution.ts'
import { executeResolveConflictPairInStore, flagExpiredShortTermRecordsInDocument, inspectStoreHealth, listStoreDueStudyReviews, runStoreDreamHygiene, stageAutonomousRecoveryDraftInStore, SubagentSettlementCoordinator, verifyMemoryLedger } from './store-health.ts'
import { executeShortTermPromotionOnFeedback, executeStoreRecordMatchedUsage } from './store-usage-promotion.ts'
import { applyCausalRollbackInDocument, applyMoveOrPromoteInDocument, applyProposeInDocument, applyStudyReviewInDocument, applyUndoInDocument, buildForgetDualDocPlan, type CausalRollbackOutcome, type MemoryOwnerRememberMetadata, MemoryReviewRegistry, OwnerPlanRegistry, registerStoreIdleTasks } from './store-lifecycle.ts'
import { buildConsolidationContext, buildEmbeddingOverviewFields, buildOwnerOverview, buildSessionOverview, buildVisibleEvolutions, cachedOverviewBuild, findAffectedDerivedForDraft, rankCrossWorkspaceRecords, sortApprovedByPriority, validateOverviewParams, type CrossWorkspaceRecallHit } from './store-overview.ts'
import { StorePersistenceEngine } from './store-persistence.ts'
import type { MemoryV3Companion } from './v3-companion.ts'
import { ConsolidationFlightRegistry, type DreamHygieneOptions, isRecentNoteVisibleInView, type MoveOrPromoteUpdate, type ProposeWriteOptions, RECENT_HARD_BYTES, type RememberWriteOptions, resolveScopedView, RevisionObserverHub, SessionPolicyRegistry, validateProposalWriteInputs, WorkspaceLivenessCoordinator } from './store-policy.ts'
import { type BM25CacheStats } from './store-recall.ts'
import { CORE_MEMORY_CIRCUIT_BREAK_SCORE } from './store-usage.ts'
import type { ApprovalRecord, ConflictArbitrationAction, MemoryCategory, MemoryCue, MemoryCueStatus, MemoryDecision, MemoryDomain, MemoryDraft, MemoryDreamHygieneResult, MemoryEvolutionView, MemoryHealthReport, MemoryId, MemoryIndexEntry, MemoryLedgerReport, MemoryLimits, MemoryOverview, MemoryOwnerCommand, MemoryOwnerFilter, MemoryOwnerPlan, MemoryOwnerQuery, MemoryOwnerResult, MemoryPetDigestItem, MemoryPetDigestOptions, MemoryPreference, MemoryPreferenceUpdate, MemoryProposal, MemoryRecallOutcome, MemoryRecallStrategy, MemoryRecord, MemoryRevertResult, MemoryReview, MemoryScope, MemoryTopicBucketSummary, MemoryView, MemoryWriteResult, RecentNote, RecentNoteInput, RecentWriter, ResolveConflictResult, SessionMemoryLens, SessionMemoryPolicy } from './types.ts'
import { isRecordValidAtTime, memoryValidity } from './validity.ts'
import type { WriteGateSnapshot } from './write-gate.ts'

export { computeEbbinghausScore } from './store-evolution.ts'
export { RECENT_HARD_BYTES, RECENT_HARD_ITEMS } from './store-policy.ts'
export { MAX_BM25_CACHE } from './store-recall.ts'

/** 进程内唯一拥有者使用的本地记忆存储，协调文件锁真源提交、派生缓存与会话/工作区视图策略。 */
export class MemoryStore {
  private readonly ownerPlanRegistry = new OwnerPlanRegistry()
  private readonly reviewRegistry = new MemoryReviewRegistry()
  private readonly sessionPolicyRegistry: SessionPolicyRegistry
  private readonly consolidationRegistry = new ConsolidationFlightRegistry()
  private readonly liveness = new WorkspaceLivenessCoordinator()
  private readonly revisionHub = new RevisionObserverHub()
  private readonly subagentSettlement = new SubagentSettlementCoordinator()
  private readonly contextCoord: StoreContextCoordinator
  private readonly persistence: StorePersistenceEngine
  private readonly budgetLedger: BudgetLedger
  private readonly idleScheduler: MemoryIdleScheduler
  private readonly overviewCache = new Map<string, MemoryOverview>()
  private getRecallStrategyFn: () => MemoryRecallStrategy = () => 'model-first'
  private debugLogger?: ((message: string, ...args: unknown[]) => void) | undefined

  private constructor(
    private readonly directory: string, dbPath: string, cardsExportDir: string, coreDb: AvenloCoreDbService,
    memories: MemoryDocument, recent: RecentDocument, docRev: number, commitSeq: number, hasDiskOnlyColdRows: boolean,
    limits: MemoryLimits, private readonly resolveView?: (sessionId: SessionId) => MemoryView,
    preferences: MemoryPreferencesDocument = emptyPreferences(),
    private readonly onMemoryChanged?: (detail: { readonly kind: 'forget' | 'correct' | 'undo' | 'revert'; readonly affectedIds?: readonly MemoryId[] }) => void,
    private readonly onMemoryUpdated?: (detail: { readonly kind: 'remember' | 'approve' | 'preference' }) => void,
    resolveEmbedding?: () => ResolvedMemoryEmbedding, private readonly cueBuffer?: CueBuffer, onCueChanged?: () => void,
  ) {
    this.sessionPolicyRegistry = new SessionPolicyRegistry(() => { this.revisionHub.notify() }, {
      coreDb,
      onError: (error) => { this.debugLogger?.('avenlo-memory: persist session lens failed: %s', error instanceof Error ? error.message : error) },
    })
    this.contextCoord = new StoreContextCoordinator(() => this.contextDeps())
    this.persistence = new StorePersistenceEngine({
      dbPath, cardsExportDir, coreDb, memories, recent, preferences, docRev, commitSeq, hasDiskOnlyColdRows, limits,
      liveness: this.liveness, revisionHub: this.revisionHub,
      getSessionPolicyEpoch: () => this.sessionPolicyRegistry.currentPolicyEpoch,
      ...pickDefined({ resolveEmbedding, cueBuffer, onMemoryChanged, onMemoryUpdated, onCueChanged }),
    })
    this.budgetLedger = getOrCreateStoreBudgetLedger(dbPath)
    this.idleScheduler = new MemoryIdleScheduler({ budgetLedger: this.budgetLedger })
    const isFactPinned = (factId: MemoryId) => this.persistence.prefByFactId.get(factId)?.pinned === true
    registerStoreIdleTasks(this.idleScheduler, {
      runCoreDbMaintenance: () => { this.persistence.coreDb.runIdleMaintenance() },
      getMemories: () => this.memories, inspectHealth: () => this.inspectHealth(), getRecord: id => this.get(id),
      listLowReliabilityProceduralIds: () => this.usageTracker.listLowReliabilityProceduralIds(this.memories.records),
      isTombstoned: (text, scope) => this.persistence.v3.isTombstoned(text, scope),
      getCommitSeq: () => this.persistence.commitSeq, getPolicyEpoch: () => this.policyEpoch,
      mutateDraftOnly: (change, sig, gate) => this.mutateDraftOnly(change, sig, undefined, gate),
      isFactPinned,
      cleanupExpiredShortTermIds: (ids, sig, gate) => this.persistence.mutate(
        doc => flagExpiredShortTermRecordsInDocument(doc, ids, isFactPinned), sig, undefined, undefined, { cloneMode: 'hot-only', ...pickDefined({ writeGate: gate }) },
      ),
      isEmbeddingEnabled: () => this.persistence.resolveEmbeddingFn().mode !== 'lexical',
      getPendingBackfillIds: () => this.persistence.semanticIndex.getPendingBackfillIds(),
      warmVectorsAsync: (sig, maxCards) => this.warmVectorsAsync(sig, maxCards),
    })
  }

  private get memories(): MemoryDocument { return this.persistence.memories }
  private get recent(): RecentDocument { return this.persistence.recent }
  private get preferences(): MemoryPreferencesDocument { return this.persistence.preferences }
  private get usageTracker() { return this.persistence.usageTracker }
  private get recallEngine() { return this.persistence.recallEngine }
  private get runtimeDb(): MemoryRuntimeDb { return this.persistence.runtimeDb }
  private resolve(view: MemoryView): MemoryView { return resolveScopedView(view, this.resolveView) }
  private resolveOpt(view?: MemoryView): MemoryView | undefined { return view === undefined ? undefined : this.resolve(view) }
  private notifyCueChanged(): void { this.persistence.notifyCueChanged() }
  private embeddingOverviewFields() {
    return buildEmbeddingOverviewFields(this.persistence.resolveEmbeddingFn(), this.getRecallStrategyFn())
  }

  private mutateDraftOnly<T>(
    change: (document: MemoryDocument) => T, signal?: AbortSignal, beforeCommit?: () => void, writeGate?: WriteGateSnapshot,
  ): Promise<T> {
    return this.persistence.mutate(change, signal, beforeCommit, undefined, { mutatesRecords: false, ...pickDefined({ writeGate }) })
  }

  private contextDeps(): StoreContextDeps {
    return {
      memories: this.memories, recent: this.recent, preferences: this.preferences,
      contentGeneration: this.persistence.contentGeneration, stableContextGeneration: this.persistence.stableContextGeneration,
      prefsGeneration: this.persistence.prefsGeneration, maxBytes: this.persistence.maxBytes,
      boundNotes: notes => this.persistence.bounded(notes),
      recallEngine: this.recallEngine, usageTracker: this.usageTracker, runtimeDb: this.runtimeDb, liveness: this.liveness,
      resolveView: view => this.resolve(view),
      resolveEmbedding: () => this.persistence.resolveEmbeddingFn(),
      ...pickDefined({ onDebugLog: this.debugLogger }),
      recallReadOnly: (cleaned, resolvedView, candidateLimit, combinedSignal, skipSyncProbe) =>
        this.recallDetailed(cleaned, resolvedView, undefined, candidateLimit, combinedSignal, {
          readOnly: true, ...pickDefined({ skipSyncProbe: skipSyncProbe === true ? true : undefined }),
        }),
    }
  }

  /** 读取当前根会话的记忆策略（含持久化记忆透镜与临时忽略项）。 */
  getSessionPolicy(sessionId: SessionId): SessionMemoryPolicy { return this.sessionPolicyRegistry.getPolicy(sessionId) }
  /** 切换指定根会话的记忆滤镜模式（持久化到核心库 `memory_meta`，重启后保留）。 */
  setSessionLens(sid: SessionId, lens: SessionMemoryLens): SessionMemoryPolicy { return this.sessionPolicyRegistry.setLens(sid, lens) }
  /** 在当前会话临时忽略指定记忆条目。 */
  muteRecordForSession(sid: SessionId, id: MemoryId): SessionMemoryPolicy { return this.sessionPolicyRegistry.muteRecord(sid, id) }
  /** 恢复当前会话中被临时忽略的记忆条目。 */
  unmuteRecordForSession(sid: SessionId, id: MemoryId): SessionMemoryPolicy { return this.sessionPolicyRegistry.unmuteRecord(sid, id) }
  /** 清理会话临时内存策略；默认同时删除已持久化透镜（`keepPersistedLens` 仅释放内存，供会话销毁后重开恢复）。 */
  clearSessionPolicy(sid: SessionId, opts?: { readonly keepPersistedLens?: boolean }): void { this.sessionPolicyRegistry.clear(sid, opts) }
  /** 为 AI 召回、工具操作与上下文投影附加当前会话临时策略（保留调用方显式值，缺省时补齐会话策略）。 */
  applySessionPolicyToView(view: MemoryView): MemoryView {
    const applied = this.sessionPolicyRegistry.applyToView(view)
    if (view.lens === undefined && view.mutedIds === undefined) return applied
    return { ...applied, ...pickDefined({ lens: view.lens, mutedIds: view.mutedIds }) }
  }

  /** 热配置更新后清理缓存并通知界面订阅者刷新状态。 */
  notifyConfigChanged(): void { this.persistence.changed() }
  /** 返回当前视图级 BM25 缓存键列表（按 LRU 顺序，用于诊断与测试校验）。 */
  bm25CacheKeys(): readonly string[] { return this.recallEngine.bm25CacheKeys() }
  /** 返回当前视图级 BM25 缓存统计快照。 */
  getBM25CacheStats(): BM25CacheStats { return this.recallEngine.getBM25CacheStats() }
  /** 返回当前 BM25 单轮查询评分缓存统计。 */
  getBM25QueryReuseStats(): { readonly hits: number; readonly rawExecutions: number } { return this.recallEngine.getBM25QueryReuseStats() }
  /** 监听同 Host 进程内记忆修订序号变化，不暴露记录细节。 */
  watchChanges(signal: AbortSignal): AsyncIterable<number> { return this.revisionHub.watchChanges(signal) }
  /** 同步订阅本实例修订序号变化通知。 */
  subscribeRevisions(listener: () => void): () => void { return this.revisionHub.subscribe(listener) }
  /** 读取当前生效的召回路由模式。 */
  recallMode(): NonNullable<MemoryOverview['recallMode']> { return this.persistence.resolveEmbeddingFn().mode === 'lexical' ? 'keyword' : 'hybrid-configured' }
  /** 注册运行时可热切换的召回策略读取器。 */
  setRecallStrategyResolver(fn: () => MemoryRecallStrategy): void { this.getRecallStrategyFn = fn }
  /** 注册宿主调试日志回调，用于非中止回退的轻量可观测性。 */
  setDebugLogger(fn: (message: string, ...args: unknown[]) => void): void { this.debugLogger = fn }
  /** 注册工作区纯 Node.js 多锚定身份（供明文卡片分目录）。 */
  registerWorkspaceAnchor(wsId: string, identity: WorkspaceAnchorIdentity): void { this.liveness.registerAnchor(wsId, identity) }
  /** 注册工作区物理根目录（供代码锚点活性检测与技术栈清单解析）。 */
  registerWorkspaceRoot(workspaceId: WorkspaceId | string, rootPath: string): void { this.liveness.registerRoot(workspaceId, rootPath) }
  /** 注册可选的延迟工作区物理根目录解析器。 */
  setWorkspaceRootResolver(fn: (workspaceId: WorkspaceId) => string | undefined): void { this.liveness.setRootResolver(fn) }
  /** 解析指定工作区当前的物理根目录。 */
  resolveWorkspaceRoot(workspaceId?: WorkspaceId): string | undefined { return this.liveness.resolveRoot(workspaceId) }
  /** 主动失效代码锚点活性与工作区技术栈清单缓存。 */
  invalidateCodeLivenessCache(workspaceRoot?: string): void { this.liveness.invalidateCache(workspaceRoot) }
  /** 检测单条记忆所锚定的工作区代码路径是否已发生物理漂移。 */
  isRecordCodeDrifted(rec: MemoryRecord, memo?: Map<string, number>): boolean { return this.liveness.isRecordCodeDrifted(rec, memo) }
  /** 返回当前实时生效的嵌入路由解析结果。 */
  getResolvedEmbedding(): ResolvedMemoryEmbedding { return this.persistence.resolveEmbeddingFn() }

  /** 判断指定记忆条目当前是否处于用户置顶状态（受因果回归降权豁免）。 */
  isPinned(id: MemoryId): boolean {
    const record = this.persistence.recordById.get(id)
    return record !== undefined && this.persistence.prefByFactId.get(record.factId)?.pinned === true
  }

  /** 打开绑定至目录或显式 `.sqlite` 路径的唯一拥有者，从 `avenlo-core.sqlite` 恢复水印与线索环形缓冲，不覆盖损坏库。 */
  static async open(
    dirOrDbPath: string, limits: MemoryLimits = {}, resolveView?: (sessionId: SessionId) => MemoryView,
    onMemoryChanged?: (detail: { readonly kind: 'forget' | 'correct' | 'undo' | 'revert'; readonly affectedIds?: readonly MemoryId[] }) => void,
    onMemoryUpdated?: (detail: { readonly kind: 'remember' | 'approve' | 'preference' }) => void,
    resolveEmbedding?: () => ResolvedMemoryEmbedding, onCueChanged?: () => void,
    options?: { readonly coreDb?: AvenloCoreDbService; readonly cardsExportDir?: string },
  ): Promise<MemoryStore> {
    const dbPath = resolveCoreDbPath(dirOrDbPath)
    const storageDir = dirOrDbPath.endsWith('.sqlite') ? dirname(dbPath) : resolve(dirOrDbPath)
    const cardsExportDir = options?.cardsExportDir
      ?? (dirOrDbPath.endsWith('.sqlite') ? join(dirname(dbPath), 'memory') : resolve(dirOrDbPath))
    await mkdir(storageDir, { recursive: true, mode: 0o700 })
    const coreDb = options?.coreDb ?? openCoreDb(dbPath)
    const loaded = loadCoreMemoryState(coreDb)
    const instanceHolder: { store?: MemoryStore } = {}
    const cueBuffer = await CueBuffer.open(dbPath, () => { instanceHolder.store?.notifyCueChanged() }, coreDb)
    const store = new MemoryStore(
      storageDir, dbPath, cardsExportDir, coreDb, loaded.memories, loaded.recent, loaded.docRev, loaded.commitSeq,
      loaded.hasDiskOnlyColdRows === true, limits, resolveView, loaded.preferences, onMemoryChanged, onMemoryUpdated,
      resolveEmbedding, cueBuffer, onCueChanged,
    )
    store.persistence.hydrateWatermarks(loaded.commitSeq)
    await store.persistence.reconcileForgottenState()
    instanceHolder.store = store
    return store
  }

  /** 访问当前实例绑定的核心 SQLite 服务门面（`avenlo-core.sqlite`）。 */
  getCoreDb(): AvenloCoreDbService { return this.persistence.coreDb }
  /** 在停机或显式落盘时机将派生表累积的使用统计批量回写至 `memories.json`。 */
  async flushDirtyUsageStats(signal?: AbortSignal): Promise<number> { return this.persistence.flushDirtyUsageStats(signal) }

  /** MemoHarness 轻量在线检索反馈校准；`readOnly: true`（如 Plan 模式）严禁写入 SQLite。 */
  recordRetrievalFeedback(event: RetrievalFeedbackEvent, options?: { readonly readOnly?: boolean }): MemoHarnessState {
    const beforeScores = event.recordIds?.map(id => this.usageTracker.utilityScoreOf(id))
    const nextState = this.usageTracker.recordRetrievalFeedback(this.runtimeDb, event, {
      ...options,
      recordLookup: (id) => {
        const record = this.persistence.recordById.get(id)
        if (record === undefined) return undefined
        return {
          pinned: this.persistence.prefByFactId.get(record.factId)?.pinned === true,
          isOwnerUi: record.source.kind === 'owner-ui',
          exemptFromUnadoptedDecay: isSilentComplianceBehavioralRecord(record),
          ...pickDefined({ beliefState: record.beliefState }),
        }
      },
    })
    if (options?.readOnly !== true && event.recordIds !== undefined && beforeScores !== undefined) {
      const cap = CORE_MEMORY_CIRCUIT_BREAK_SCORE
      const crossed = event.recordIds.some((id, idx) => ((beforeScores[idx] ?? 0) > cap) !== (this.usageTracker.utilityScoreOf(id) > cap))
      if (crossed) this.persistence.stableContextGeneration += 1
    }
    return nextState
  }

  /** 读取单条记忆在派生统计中的当前累计效用分（不存在时返回 `0`）。 */
  utilityScoreOf(id: MemoryId): number { return this.usageTracker.utilityScoreOf(id) }
  /** 读取当前 MemoHarness 检索校准旋钮与反馈统计快照。 */
  getRetrievalHarnessState(): MemoHarnessState { return this.usageTracker.getRetrievalHarnessState() }
  /** 按可选领域读取当前 MemoHarness 生效的检索阈值旋钮。 */
  getHarnessKnobs(domain?: MemoryDomain): MemoHarnessKnobs { return this.usageTracker.getHarnessKnobs(domain) }

  /** 写入待审草稿，不使其可检索也不生成近期要点。 */
  async propose(
    input: MemoryProposal, signal?: AbortSignal, view?: MemoryView, verifiedSourceText?: string,
    confirmed = false, expectedTargets?: readonly MemoryId[], options?: ProposeWriteOptions,
  ): Promise<MemoryDraft> {
    const resolvedScope = input.scope ?? { kind: 'global' as const }
    const checkTombstone = (target?: MemoryView): void => {
      if (confirmed || input.source.kind === 'owner-ui') return
      const scopeHint = target === undefined
        ? undefined
        : { sessionId: String(target.sessionId), ...(target.workspaceId ? { workspaceId: String(target.workspaceId) } : {}) }
      if (this.v3.isTombstoned(input.text, resolvedScope, scopeHint)) {
        throw new Error('memory: 草稿内容命中遗忘墓碑，禁止自动或隐式复活。')
      }
    }
    checkTombstone(view)
    const workspaceRoot = this.resolveWorkspaceRoot(input.scope?.kind === 'workspace' ? input.scope.workspaceId : view?.workspaceId)
    validateProposalWriteInputs({
      input, requireSensitiveConfirmation: true, confirmed,
      deferSensitiveConfirmation: options?.deferSensitiveConfirmation === true, ...pickDefined({ verifiedSourceText, workspaceRoot }),
    })
    const syncConflictPeers = options?.draftReason === 'conflict' || (options?.conflictPeerIds?.length ?? 0) > 0
    const change = (document: MemoryDocument) => {
      const resolvedView = this.resolveOpt(view)
      checkTombstone(resolvedView)
      const extra = pickDefined({
        resolvedView, expectedTargets, draftReason: options?.draftReason, conflictPeerIds: options?.conflictPeerIds, workspaceRoot,
      })
      return applyProposeInDocument({ document, input, ...extra })
    }
    return syncConflictPeers
      ? this.persistence.mutate(change, signal, options?.beforeCommit, undefined, pickDefined({ writeGate: options?.writeGate }))
      : this.mutateDraftOnly(change, signal, options?.beforeCommit, options?.writeGate)
  }

  /** 从已验证的工具纠错恢复链原子暂存一条可审阅 `pitfall` 草稿；二次独立恢复自动晋升为活跃工作区/会话技能。 */
  async stageAutonomousRecoveryDraft(
    input: AutonomousRecoveryDraftInput, view: MemoryView, signal?: AbortSignal, beforeCommit?: () => void,
  ): Promise<MemoryDraft | undefined> {
    if (view.lens === 'incognito' || this.sessionPolicyRegistry.isIncognito(view.sessionId)) return undefined
    const promotionState = { promoted: false }
    const staged = await stageAutonomousRecoveryDraftInStore({
      input, view, resolveView: v => this.resolve(v),
      isTombstoned: (text, scope) => this.persistence.v3.isTombstoned(text, scope, {
        sessionId: String(view.sessionId), ...pickDefined({ workspaceId: view.workspaceId ? String(view.workspaceId) : undefined }),
      }),
      onPromoted: () => { promotionState.promoted = true },
      mutateDraft: change => this.persistence.mutate(change, signal, beforeCommit),
    })
    if (promotionState.promoted) this.onMemoryUpdated?.({ kind: 'approve' })
    return staged
  }

  /** 用户入口独占谨慎模式开关。 */
  async setCautious(enabled: boolean, signal?: AbortSignal): Promise<void> { return this.persistence.setCautious(enabled, signal) }
  /** 读取当前谨慎模式设置，不触发写入。 */
  cautious(): boolean { return this.memories.cautious }
  /** 在读/检索路径结算文档内全部到期项。 */
  async settleExpirations(view: MemoryView, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    return this.persistence.settleExpirations(() => { this.resolve(view) }, signal)
  }
  /** 供 Host 出卡前解析当前演化目标，不落盘不扩大读取范围。 */
  prepareWrite(input: MemoryProposal, view: MemoryView): MemoryProposal {
    const resolvedView = this.resolve(view)
    const scope = input.scope ?? { kind: 'global' }
    if (!inScope(scope, resolvedView)) throw new Error('memory: scope 不属于当前可见会话/工作区。')
    return structuredClone(resolveEvolution(this.memories, input, scope, resolvedView))
  }

  /** 提交长期记忆写入（直接生效、进入草稿或重复命中计数）。 */
  async remember(
    input: MemoryProposal, view: MemoryView, signal?: AbortSignal, options: RememberWriteOptions = {},
  ): Promise<MemoryWriteResult> {
    signal?.throwIfAborted()
    return this.persistence.executeRemember({
      input, resolvedView: this.resolve(view), resolveView: v => this.resolve(v), options, ...pickDefined({ signal }),
    })
  }

  /** 显式更正已有记忆条目并复用直接写入失效与来源链。 */
  async correct(
    input: MemoryProposal, view: MemoryView, signal?: AbortSignal, options: Omit<RememberWriteOptions, 'expectedTargets'> = {},
  ): Promise<MemoryWriteResult> {
    signal?.throwIfAborted()
    if (input.replaces === undefined) throw new Error('memory: correct requires replaces')
    return this.remember(input, view, signal, options)
  }

  /** 精确读取当前有效现状条目，不返回草稿、旧值或失效摘要（工作内存缺失且存在磁盘冷层时透明回退 SQLite 索引查询）。 */
  get(id: MemoryId, view?: MemoryView): MemoryRecord | undefined {
    const resolvedView = this.resolveOpt(view), nowMs = Date.now()
    const { byId, isValid } = this.recallEngine.getLiveIndex(this.memories, nowMs), row = byId.get(id)
    if (row !== undefined) {
      const ok = isValid(id) && isRecordValidAtTime(row, nowMs) && (resolvedView === undefined || recordVisible(row, resolvedView))
      return ok ? this.usageTracker.overlayUsage(row) : undefined
    }
    if (!this.persistence.hasDiskOnlyColdRows) return undefined
    const cold = loadMemoryRecordById(this.persistence.coreDb, id)
    if (cold === undefined || cold.status !== 'active' || !isRecordValidAtTime(cold, nowMs)) return undefined
    if (cold.expiresAt !== undefined && Date.parse(cold.expiresAt) <= nowMs) return undefined
    return resolvedView === undefined || recordVisible(cold, resolvedView) ? this.usageTracker.overlayUsage(cold) : undefined
  }
  /** 读取当前视图可见的有效现状或被替代历史条目（支持磁盘冷层按主键索引透明回退）。 */
  getVisibleRecordIncludingHistorical(id: MemoryId, view?: MemoryView): MemoryRecord | undefined {
    const resolvedView = this.resolveOpt(view)
    const { byId, isValid } = this.recallEngine.getLiveIndex(this.memories), inRam = byId.get(id)
    const row = inRam ?? (this.persistence.hasDiskOnlyColdRows ? loadMemoryRecordById(this.persistence.coreDb, id) : undefined)
    if (row === undefined || (resolvedView !== undefined && !recordVisible(row, resolvedView))) return undefined
    const liveValid = inRam !== undefined ? isValid(id) : row.status === 'active'
    return (liveValid || row.status === 'superseded') ? this.usageTracker.overlayUsage(row) : undefined
  }
  /** 读取允许用户显式忘记/标记失效的条目（含活跃、疑似过时与待复核）。 */
  getForgettable(id: MemoryId, view?: MemoryView): MemoryRecord | undefined {
    const resolvedView = this.resolveOpt(view)
    const { byId, isValid } = this.recallEngine.getLiveIndex(this.memories), row = byId.get(id)
    if (row === undefined || (resolvedView !== undefined && !recordVisible(row, resolvedView))) return undefined
    return (isValid(id) || row.status === 'stale_suspect' || row.status === 'needs_reverify')
      ? this.usageTracker.overlayUsage(row) : undefined
  }
  /** 判断指定记忆 ID 当前是否作为未删除、未失效的存活记录存在于已加载的记忆库中。 */
  hasLiveMemory(rawId: string): boolean {
    const trimmed = rawId.trim()
    if (trimmed.length === 0) return false
    const id = memoryId(trimmed), { byId, isValid } = this.recallEngine.getLiveIndex(this.memories), row = byId.get(id)
    return row !== undefined && (isValid(id) || row.status === 'stale_suspect' || row.status === 'needs_reverify')
  }

  /** 在当前可见有效快照上执行 BM25 + PPR 只读词法检索，不更新使用统计。 */
  search(query: string, category?: MemoryCategory, limit = 5, view?: MemoryView): MemoryRecord[] {
    return this.recallEngine.findRecords({
      document: this.memories, query, category, limit,
      preferencesDoc: this.preferences, liveMemories: this.memories, livePreferences: this.preferences,
      contentGeneration: this.persistence.contentGeneration, prefsGeneration: this.persistence.prefsGeneration,
      usageTracker: this.usageTracker, runtimeDb: this.runtimeDb, ...pickDefined({ resolvedView: this.resolveOpt(view) }),
    })
  }

  /** 锁外完成词法与可选混合向量检索，并在非只读模式下更新使用统计。 */
  async recallDetailed(
    query: string, view: MemoryView, category?: MemoryCategory, limit = 5,
    signal?: AbortSignal,
    options?: { readOnly?: boolean; skipUsage?: boolean; skipSyncProbe?: boolean; domain?: MemoryDomain; topic?: string },
  ): Promise<MemoryRecallOutcome> {
    return this.persistence.executeRecallDetailed({
      query, view, resolveView: v => this.resolve(v), getLiveRecord: (id, targetView) => this.get(id, targetView),
      limit, ...pickDefined({ category, signal, options }),
    })
  }

  /** 在 `turn/end` 正向效用反馈后，将已达复用阈值的短期记忆原子晋升为 `long_term`。 */
  promoteShortTermOnFeedback(ids: readonly MemoryId[], signal?: AbortSignal): Promise<number> {
    return executeShortTermPromotionOnFeedback({
      ids, recordById: this.persistence.recordById, usageTracker: this.usageTracker,
      mutate: (fn, sig) => this.persistence.mutate(fn, sig),
      notifyRevision: () => { this.persistence.notifyRevision() }, ...pickDefined({ signal }),
    })
  }
  /** 仅对最终返回给模型的召回条目记录使用统计，并在达阈值时统一晋升短期记忆为长期记忆。 */
  async recordMatchedUsage(
    ids: readonly MemoryId[], view: MemoryView, signal?: AbortSignal, options?: { readonly skipShortTermPromotion?: boolean },
  ): Promise<MemoryRecord[]> {
    const skipShortTermPromotion = options?.skipShortTermPromotion
    return executeStoreRecordMatchedUsage({
      ids, currentView: this.resolve(view), document: this.memories, recordById: this.persistence.recordById,
      usageTracker: this.usageTracker, runtimeDb: this.runtimeDb, mutate: (fn, sig) => this.persistence.mutate(fn, sig),
      commitLegacyUsageWrite: (sel, sig, ts, opts) => this.persistence.commitLegacyUsageWrite(sel, sig, ts, opts),
      notifyRevision: () => { this.persistence.notifyRevision() }, ...pickDefined({ signal, skipShortTermPromotion }),
    })
  }
  /** 模型召回并在同次操作内更新使用统计。 */
  async recall(query: string, view: MemoryView, category?: MemoryCategory, limit = 5, signal?: AbortSignal): Promise<MemoryRecord[]> {
    return (await this.recallDetailed(query, view, category, limit, signal)).records
  }

  /** 列出当前视图可见全部历史记录（不刷用量；存在磁盘冷层时合并冷层行）。 */
  history(view: MemoryView): MemoryRecord[] {
    const resolvedView = this.resolve(view)
    let allRecords: readonly MemoryRecord[] = this.memories.records
    if (this.persistence.hasDiskOnlyColdRows) {
      const merged = new Map<MemoryId, MemoryRecord>(this.memories.records.map(r => [r.id, r]))
      for (const cold of loadMemoryRecordsByStatuses(this.persistence.coreDb, COLD_MEMORY_STATUSES)) {
        if (!merged.has(cold.id)) merged.set(cold.id, cold)
      }
      allRecords = [...merged.values()]
    }
    return allRecords.filter(row => inScope(row.scope, resolvedView)).map(row => this.usageTracker.overlayUsage(row))
  }
  /** 读取当前范围可见且关联事实有效的近期要点。 */
  recentNotes(view: MemoryView): RecentNote[] {
    const resolvedView = this.resolve(view)
    return structuredClone(this.persistence.bounded(this.recent.notes).filter(note =>
      isRecentNoteVisibleInView(note, resolvedView)
      && (note.memoryIds ?? []).every((id) => { const row = this.get(id); return row !== undefined && inScope(row.scope, resolvedView) }),
    ))
  }
  /** 读取当前可见范围的演化审计视图。 */
  evolutions(view: MemoryView): MemoryEvolutionView[] { return buildVisibleEvolutions(this.memories, this.resolve(view)) }

  async undo(id: string, view: MemoryView, signal?: AbortSignal): Promise<MemoryRecord[]> {
    const { restored, affectedIds } = await this.persistence.mutate((document) => {
      const prevActive = new Set(document.records.filter(row => row.status === 'active').map(row => row.id))
      const out = applyUndoInDocument({ document, id, resolvedView: this.resolve(view) })
      return { restored: out, affectedIds: document.records.filter(row => prevActive.has(row.id) && row.status !== 'active').map(row => row.id) }
    }, signal)
    const active = this.memories.records.filter(r => r.status === 'active'), resolved = this.resolve(view)
    this.v3.recordEvolutionMutation({ restoredOrAdded: restored, retiredIds: affectedIds, allActiveRecords: active, view: resolved })
    this.onMemoryChanged?.({ kind: 'undo', ...pickDefined({ affectedIds: affectedIds.length > 0 ? affectedIds : undefined }) })
    return restored
  }

  /** 撤销单次工具或会话写入：恢复演化旧事实或软删纯新增及派生子项。 */
  async revertWrite(id: MemoryId, view: MemoryView, signal?: AbortSignal): Promise<MemoryRevertResult> {
    signal?.throwIfAborted()
    return this.persistence.executeRevertWrite(id, this.resolve(view), signal)
  }

  /** 返回未生效的待审草稿副本。 */
  drafts(): MemoryDraft[] { return structuredClone(this.memories.drafts) }

  /** 列出当前视图下有效长期记忆副本，按创建时间倒序并叠加派生统计。 */
  listApproved(view?: MemoryView): MemoryRecord[] {
    const resolvedView = this.resolveOpt(view), nowMs = Date.now(), { isValid } = this.recallEngine.getLiveIndex(this.memories, nowMs)
    return this.memories.records.filter(r => isValid(r.id) && isRecordValidAtTime(r, nowMs) && recordVisible(r, resolvedView))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
      .map(r => this.usageTracker.overlayUsage(r))
  }
  /** 按置顶、最近使用与创建时间降序列出可见有效条目。 */
  listApprovedByPriority(view?: MemoryView, limit = 50): MemoryRecord[] {
    return sortApprovedByPriority(this.listApproved(view), this.preferences.items, limit)
  }

  /** 为后台巩固提供冲突感知的已有长期记忆上下文。 */
  listConsolidationContext(view: MemoryView, cueTexts: readonly string[], limit = 50): MemoryRecord[] {
    if (limit <= 0) return []
    const resolvedView = this.resolve(view)
    const effective = this.listApproved(resolvedView)
    if (effective.length === 0) return []
    const searchIds = this.recallEngine.getBM25Entry({
      document: this.memories, effective, preferences: this.persistence.prefByFactId, preferencesDoc: this.preferences,
      liveMemories: this.memories, livePreferences: this.preferences,
      contentGeneration: this.persistence.contentGeneration, prefsGeneration: this.persistence.prefsGeneration, resolvedView,
    }).searchFn
    return buildConsolidationContext({ effective, preferences: this.preferences.items, cueTexts, searchIds, limit })
  }

  /** 返回本地审批决定历史副本。 */
  approvals(): ApprovalRecord[] { return structuredClone(this.memories.approvals) }
  /** 列出指定草稿的演化目标会连带失效的活跃派生子项。 */
  affectedDerivedForDraft(draft: Pick<MemoryDraft, 'replaces' | 'merge' | 'conflictPeerIds'>, view?: MemoryView): MemoryRecord[] {
    return findAffectedDerivedForDraft(this.memories, draft, this.resolveOpt(view))
  }
  /** 捕获用户将看到的精确草稿审阅快照（供受信 Host 问答链使用）。 */
  createReview(input: MemoryId | readonly MemoryId[], view?: MemoryView): MemoryReview {
    const resolvedView = this.resolveOpt(view), review = this.reviewRegistry.createReview(this.memories, input, resolvedView)
    const muted = resolvedView?.mutedIds
    const hitsMuted = muted !== undefined && review.drafts.some(d =>
      [d.replaces, ...(d.merge ?? []), ...(d.derivedFrom ?? [])].some(id => id !== undefined && muted.has(id)))
    if (hitsMuted) { this.reviewRegistry.consume(review); throw new Error('memory: 草稿引用已不可见。') }
    return review
  }

  async completeReview(review: MemoryReview, decision: MemoryDecision, signal?: AbortSignal): Promise<MemoryDecision> {
    const { expected, chosen } = this.reviewRegistry.validateDecision(review, decision)
    const { result, approvedReplacement, replacedIds } = await this.persistence.mutate(doc =>
      this.reviewRegistry.applyDecisionInDocument({
        document: doc, review, decision, expected, chosen, resolveView: v => this.resolve(v),
      }), signal)
    this.reviewRegistry.consume(review)
    if (result.approve.length > 0) {
      const active = this.memories.records.filter(r => r.status === 'active')
      const added = active.filter(r => result.approve.includes(r.id))
      const oldRows = replacedIds.map(id => this.persistence.recordById.get(id)).filter((r): r is MemoryRecord => r !== undefined)
      this.v3.recordEvolutionMutation({ restoredOrAdded: added, oldRecords: oldRows, retiredIds: replacedIds, allActiveRecords: active })
      this.onMemoryUpdated?.({ kind: 'approve' })
    }
    if (approvedReplacement) this.onMemoryChanged?.({ kind: 'correct', ...pickDefined({ affectedIds: replacedIds.length > 0 ? replacedIds : undefined }) })
    return result
  }

  /** 持双锁原子失效指定事实、派生子项及同源近期条目，并在同事务清理无链接 `cue`/`turn` 情景事件关闭墓碑复活。 */
  async forget(
    input: MemoryId | readonly MemoryId[], signal?: AbortSignal, expected?: readonly MemoryRecord[], view?: MemoryView,
  ): Promise<void> {
    signal?.throwIfAborted()
    const ids = uniqueIds(input), resolvedView = this.resolveOpt(view)
    await this.persistence.runDualDocCommit(({ document, recent, nextCommitSeqFor }) => buildForgetDualDocPlan({
      document, recent, nextCommitSeqFor, ids, ...pickDefined({ expected, resolvedView }),
      boundNotes: (notes, memories) => this.persistence.bounded(notes, memories),
      onInTxAfterPrimary: (db, prepare, forgotten) => {
        getOrCreateStoreBudgetLedger(this.persistence.dbPath).bumpPolicyEpochInTx(db, prepare)
        this.persistence.v3.recordForgetInTx(db, prepare, forgotten, 'forget', resolvedView)
      },
    }), signal)
  }
  /** 检查库中是否已有此真实作用域。 */
  ownerScopeKnown(scope: MemoryScope): boolean {
    const parsed = parseScope(scope)
    return parsed.kind === 'global' || [...this.memories.records, ...this.memories.drafts].some(r => isDeepStrictEqual(r.scope, parsed))
  }

  ownerOverview(
    filter: MemoryOwnerFilter, pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number,
    query: MemoryOwnerQuery = { text: '', source: 'all' },
  ): MemoryOverview {
    const gen = this.persistence.contentGeneration
    const embeddingFields = this.embeddingOverviewFields()
    const key = JSON.stringify(['owner', gen, this.revisionHub.currentRevision, this.persistence.prefsGeneration, this.persistence.v3.rippleGeneration, this.usageTracker.overlayRevision, embeddingFields, filter, pendingPage, approvedPage, historyPage, evolutionPage, query])
    return cachedOverviewBuild(this.overviewCache, key, () => {
      this.recallEngine.associativeIndex.ensureBuilt(this.memories.records, gen)
      return buildOwnerOverview({
        directory: this.directory, memories: this.memories, preferences: this.preferences.items,
        recent: this.persistence.bounded(this.recent.notes), embeddingFields,
        overlayUsage: row => this.usageTracker.overlayUsage(row),
        rippleAlerts: this.persistence.v3.listRippleAlerts(this.memories.records, undefined, gen),
        getEmergentScenes: active => this.persistence.v3.getCachedEmergentScenes(active, gen, `owner:${filter}`),
        getNormalizedLower: rec => this.recallEngine.associativeIndex.getLowerText(rec),
        filter, pendingPage, approvedPage, historyPage, evolutionPage, query,
      })
    })
  }

  /** 只读核对 `avenlo-core.sqlite` 长期记忆账本完整性，不修改数据库。 */
  async verifyLedger(signal?: AbortSignal): Promise<MemoryLedgerReport> { return verifyMemoryLedger(this.persistence.dbPath, signal) }

  /** 持双锁更新已有有效事实的置顶/重要度配置。 */
  async setOwnerPreference(
    id: MemoryId, update: MemoryPreferenceUpdate, expected: MemoryPreference | null, signal: AbortSignal, view?: MemoryView,
  ): Promise<MemoryPreference> {
    signal.throwIfAborted()
    if (!validPreferenceUpdate(update)) throw new Error('memory: invalid preference update')
    if (update.importance !== undefined && (!Number.isInteger(update.importance) || update.importance < 0 || update.importance > 100)) {
      throw new Error('memory: invalid importance')
    }
    return this.persistence.commitOwnerPreference({
      id, update, expected, signal,
      ...pickDefined({
        assertVisible: view === undefined ? undefined : (record: MemoryRecord) => {
          if (!inScope(record.scope, this.resolve(view))) throw new Error('memory: 事实在此会话中不可见。')
        },
      }),
    })
  }
  /** 准备一次性精确 Owner 变更预览，不写文件。 */
  prepareOwner(
    command: MemoryOwnerCommand,
    signal: AbortSignal,
    scopeOverlap?: (first: MemoryScope, second: MemoryScope) => boolean,
    rememberMetadata?: MemoryOwnerRememberMetadata,
  ): MemoryOwnerPlan {
    return this.ownerPlanRegistry.prepare({
      memories: this.memories, command, signal,
      effectiveUseCountOf: row => this.usageTracker.effectiveUseCountOf(row),
      effectiveLastUsedAtOf: row => this.usageTracker.effectiveLastUsedAtOf(row),
      resolveWorkspaceRoot: wsId => this.resolveWorkspaceRoot(wsId), ...pickDefined({ scopeOverlap, rememberMetadata }),
    })
  }
  /** 丢弃待确认的 Owner 预览计划。 */
  cancelOwner(id: string): void { this.ownerPlanRegistry.cancel(id) }
  /** 消费并原子提交一次性 Owner 预览计划。 */
  async commitOwner(id: string, signal: AbortSignal): Promise<MemoryOwnerResult> {
    return this.persistence.executeOwnerCommit(this.ownerPlanRegistry.beginCommit(id, signal))
  }

  async sessionOverview(
    view: MemoryView, filter: MemoryOwnerFilter, pendingPage: number, approvedPage: number,
    historyPage: number, evolutionPage: number, query: MemoryOwnerQuery = { text: '', source: 'all' }, signal?: AbortSignal,
  ): Promise<MemoryOverview> {
    validateOverviewParams(filter, [pendingPage, approvedPage, historyPage, evolutionPage], query, 'session')
    await this.settleExpirations(view, signal)
    const resolvedView = this.resolve(view)
    const gen = this.persistence.contentGeneration
    const scopeKey = `ws:${resolvedView.workspaceId ?? ''}|s:${String(resolvedView.sessionId)}:${filter}`
    const embeddingFields = this.embeddingOverviewFields()
    const epistemicStatus = this.persistence.v3.getLastEpistemicStatus(String(resolvedView.sessionId))
    const key = JSON.stringify(['session', scopeKey, resolvedView.lens ?? 'full', gen, this.revisionHub.currentRevision, this.persistence.prefsGeneration, this.persistence.v3.rippleGeneration, this.usageTracker.overlayRevision, embeddingFields, epistemicStatus ?? '', pendingPage, approvedPage, historyPage, evolutionPage, query])
    return cachedOverviewBuild(this.overviewCache, key, () => {
      this.recallEngine.associativeIndex.ensureBuilt(this.memories.records, gen)
      return buildSessionOverview({
        memories: this.memories, preferences: this.preferences.items, recent: this.recentNotes(resolvedView),
        embeddingFields, overlayUsage: row => this.usageTracker.overlayUsage(row),
        rippleAlerts: this.persistence.v3.listRippleAlerts(this.memories.records, resolvedView, gen),
        getEmergentScenes: active => this.persistence.v3.getCachedEmergentScenes(active, gen, scopeKey),
        getNormalizedLower: rec => this.recallEngine.associativeIndex.getLowerText(rec),
        epistemicStatus, resolvedView, filter, pendingPage, approvedPage, historyPage, evolutionPage, query,
      })
    })
  }

  private async mutateVisibleRecentNote<T>(
    id: string, signal: AbortSignal | undefined, view: MemoryView | undefined, invisibleMsg: string,
    onFound: (notes: RecentNote[], index: number, target: RecentNote) => T, onMissing: () => T,
  ): Promise<T> {
    signal?.throwIfAborted()
    if (typeof id !== 'string' || id.trim() === '') throw new Error('memory: invalid recent note id')
    return this.persistence.mutateRecent((document) => {
      const resolved = this.resolveOpt(view)
      const index = document.notes.findIndex(note => note.id === id)
      const target = index < 0 ? undefined : document.notes[index]
      if (target === undefined) return onMissing()
      if (resolved !== undefined && !isRecentNoteVisibleInView(target, resolved)) throw new Error(invisibleMsg)
      return onFound(document.notes, index, target)
    }, signal)
  }

  /** 删除单条近期要点；传入视图时要求该要点对当前会话可见。 */
  async removeRecentNote(id: string, signal?: AbortSignal, view?: MemoryView): Promise<boolean> {
    return this.mutateVisibleRecentNote(id, signal, view, 'memory: 近期要点不可见，无法删除。', (n, i) => { n.splice(i, 1); return true }, () => false)
  }
  /** 撤回单条近期要点的跨会话共享，收敛回 `sharing = 'session'`。 */
  async unshareRecentNote(id: string, signal?: AbortSignal, view?: MemoryView): Promise<RecentNote> {
    return this.mutateVisibleRecentNote(
      id, signal, view, 'memory: 近期要点不可见，无法修改共享范围。',
      (_n, _i, target) => { target.sharing = 'session'; return structuredClone(target) },
      () => { throw new Error('memory: 近期要点不存在或已被清理。') },
    )
  }
  /** 返回仅可追加近期条目的受限写入能力。 */
  recentWriter(): RecentWriter {
    return Object.freeze({ append: (input: RecentNoteInput, sig?: AbortSignal) => this.appendRecent(input, sig) })
  }
  /** 持久追加近期要点并验证依赖事实与总上下文字节限制。 */
  async appendRecent(
    input: RecentNoteInput, signal?: AbortSignal, view?: MemoryView, verifiedSourceText?: string, confirmed = false,
  ): Promise<RecentNote> {
    validateProposalWriteInputs({
      input: { category: 'shared_experience', text: input.text, source: input.source },
      requireSensitiveConfirmation: true, confirmed, ...pickDefined({ verifiedSourceText }),
    })
    boundedText(input.text, RECENT_HARD_BYTES, 'recent text')
    const note: RecentNote = { ...structuredClone(input), id: randomUUID(), at: new Date().toISOString(), shadowedSeqs: [] }
    if (Buffer.byteLength(formatRecentContextText([note])) > this.persistence.maxBytes) {
      return Promise.reject(new Error('memory: recent note exceeds complete context byte limit'))
    }
    return this.persistence.mutateRecent((doc) => {
      this.validateRecent(input, view, verifiedSourceText); doc.notes.push(note); return note
    }, signal)
  }
  /** 校验待写入近期要点的关联长期事实与敏感内容约束。 */
  validateRecent(input: RecentNoteInput, view?: MemoryView, verifiedSourceText?: string): void {
    const resolvedView = this.resolveOpt(view)
    if (resolvedView?.lens === 'incognito') throw new Error('memory: 当前会话已开启无痕模式，禁止写入近期要点。')
    if (resolvedView?.mutedIds !== undefined && (input.memoryIds ?? []).some(id => resolvedView.mutedIds?.has(id) === true)) throw new Error('memory: 近期引用已不在当前可见范围。')
    validateRecentNote(this.memories, input, resolvedView, verifiedSourceText)
  }
  /** 为实时语音会话生成当前可见范围内的有界多行摘要。 */
  renderVoiceSummary(view: MemoryView, maxItems = 10, maxChars = 1000): string {
    return renderVoiceSummaryFromRecords(this.listApproved(view), this.preferences.items, maxItems, maxChars)
  }
  /** 渲染当前会话可见的 `<recent_memory>` 块。 */
  renderRecent(
    sessionId: SessionId, visible: ReadonlySet<number>, view: MemoryView = { sessionId },
    maxBytes?: number, options?: { readonly excludeDomains?: readonly MemoryDomain[] },
  ): string {
    return this.contextCoord.renderRecent(sessionId, visible, view, maxBytes, options?.excludeDomains)
  }
  /** 折叠不在当前窗口内的核心长期记忆为 `<core_memory>`。 */
  renderCoreContext(
    sessionId: SessionId, visible: ReadonlySet<number>, view: MemoryView = { sessionId },
    maxBytes?: number, options?: { readonly query?: string },
  ): string {
    return this.contextCoord.renderCore(sessionId, visible, view, maxBytes, options?.query)
  }
  /** 基于本机 BM25 缓存为当前轮用户输入做低延迟 `<recalled_memory>` 预召回。 */
  renderRelevantContext(
    sessionId: SessionId, visible: ReadonlySet<number>, query: string, view: MemoryView = { sessionId },
    excludeIds: ReadonlySet<MemoryId> = new Set(), maxBytes?: number, limit = 5, excludeTexts?: ReadonlySet<string>,
  ): string {
    return this.contextCoord.renderRelevant(sessionId, visible, query, view, excludeIds, maxBytes, limit, excludeTexts)
  }
  /** 渲染稳定态上下文（`<recent_memory>` + `<core_memory>`）。 */
  renderStableContext(
    sessionId: SessionId, visible: ReadonlySet<number>, view: MemoryView = { sessionId },
    maxBytes = this.persistence.maxBytes, options?: { readonly query?: string },
  ): string {
    return this.contextCoord.renderStable(sessionId, visible, view, maxBytes, options?.query).text
  }
  /** 计算稳定态上下文快照供根会话 KV-Cache 冻结 `<core_memory>`。 */
  renderStableContextSnapshot(
    sessionId: SessionId, visible: ReadonlySet<number>, view: MemoryView = { sessionId },
    maxBytes = this.persistence.maxBytes, options?: { readonly query?: string },
  ): ReturnType<StoreContextCoordinator['renderStableSnapshot']> {
    return this.contextCoord.renderStableSnapshot(sessionId, visible, view, maxBytes, options?.query)
  }
  /** 根会话冻结期渲染：保持捕获的 `<core_memory>` 不变，剩余预算动态渲染近期要点。 */
  renderStableWithFrozenCore(
    sessionId: SessionId, visible: ReadonlySet<number>, view: MemoryView = { sessionId },
    frozenCoreText = '', maxBytes = this.persistence.maxBytes,
  ): string {
    return this.contextCoord.renderStableWithFrozenCore(sessionId, visible, view, frozenCoreText, maxBytes)
  }
  /** 查找被演化链路替代后的最新活跃条目 ID 与摘要。 */
  findActiveReplacement(
    oldId: MemoryId, view?: MemoryView,
  ): { readonly id: MemoryId; readonly snippet: string; readonly truncated: boolean } | undefined {
    return this.contextCoord.findActiveReplacement(oldId, view)
  }
  /** 列出当前应纳入 `<core_memory>` 的有效核心条目摘要。 */
  listActiveCoreCandidates(
    sessionId: SessionId, visible: ReadonlySet<number>, view: MemoryView = { sessionId },
    maxBytes = this.persistence.maxBytes, options?: { readonly query?: string },
  ): ReturnType<StoreContextCoordinator['listActiveCoreCandidates']> {
    return this.contextCoord.listActiveCoreCandidates(sessionId, visible, view, maxBytes, options?.query)
  }
  /** 渲染单轮预召回 `<recalled_memory>`，自动排除已注入核心条目。 */
  renderRecalledContext(
    sessionId: SessionId, visible: ReadonlySet<number>, query: string, view: MemoryView = { sessionId },
    maxBytes?: number, limit = 3, stableMaxBytes = this.persistence.maxBytes,
  ): string {
    return this.contextCoord.renderRecalled(sessionId, visible, query, view, maxBytes, limit, stableMaxBytes)
  }
  /** 构建当前视图下活跃长期记忆的第三层确定性主题目录。 */
  listTopicDirectory(view?: MemoryView, coreIds?: ReadonlySet<MemoryId>): readonly MemoryTopicBucketSummary[] {
    return buildMemoryTopicDirectory({ approvedRecords: this.listApproved(view), ...pickDefined({ coreIds }) })
  }

  inspectHealth(view?: MemoryView, nowMs = Date.now()): MemoryHealthReport {
    const resolvedView = this.resolveOpt(view)
    const rippleAlerts = this.persistence.v3.listRippleAlerts(this.memories.records, resolvedView, this.persistence.contentGeneration)
    return inspectStoreHealth({
      memories: this.memories, preferences: this.preferences.items, maxBytes: this.persistence.maxBytes,
      recallEngine: this.recallEngine, usageTracker: this.usageTracker, liveness: this.liveness,
      recordVisible, nowMs, rippleAlerts, ...pickDefined({ resolvedView }),
    })
  }

  /** Memory 3.0 伴生协调器（情景时间线、墓碑防复活、因果波纹、前瞻触发器）。 */
  get v3(): MemoryV3Companion { return this.persistence.v3 }
  isTombstonedText(text: string, scope?: MemoryScope, options?: { readonly sessionId?: string; readonly workspaceId?: string }): boolean {
    return this.persistence.v3.isTombstoned(text, scope, options)
  }

  /** 执行 Auto-Dream 2.0 睡眠期/手动安全维护，幂等暂存可审阅合并草稿并清理过期零命中短期记忆。 */
  async runDreamHygiene(options?: DreamHygieneOptions): Promise<MemoryDreamHygieneResult> {
    options?.signal?.throwIfAborted()
    const resolvedView = this.resolveOpt(options?.view)
    const tombOpts = resolvedView === undefined ? undefined : {
      sessionId: String(resolvedView.sessionId),
      ...pickDefined({ workspaceId: resolvedView.workspaceId === undefined ? undefined : String(resolvedView.workspaceId) }),
    }
    return runStoreDreamHygiene({
      ...pickDefined({ resolvedView, signal: options?.signal, maxDrafts: options?.maxDrafts, beforeCommit: options?.beforeCommit }),
      syncReadOnly: () => this.syncIfStaleOnDisk({ readOnly: true }),
      inspectHealth: () => this.inspectHealth(resolvedView),
      getMemories: () => this.memories, listApproved: v => this.listApproved(v), getRecord: (id, v) => this.get(id, v),
      usageTracker: this.usageTracker, isPinned: id => this.isPinned(id),
      isFactPinned: factId => this.persistence.prefByFactId.get(factId)?.pinned === true,
      mutateRecords: (change, stageSignal) => this.persistence.mutate(change, stageSignal, options?.beforeCommit),
      isTombstonedText: (text, scope) => this.persistence.v3.isTombstoned(text, scope, tombOpts),
      stageProposal: (proposal, stageSignal) =>
        this.mutateDraftOnly((document) => {
          const beforeCount = document.drafts.length
          const staged = applyProposeInDocument({ document, input: proposal, draftReason: 'dream-hygiene', ...pickDefined({ resolvedView }) })
          return document.drafts.length > beforeCount ? staged : undefined
        }, stageSignal, options?.beforeCommit),
    })
  }

  /** 异步渲染单轮 `<recalled_memory>` 并返回实际纳入的记忆 ID 列表。 */
  async renderRecalledContextAsyncDetailed(
    sessionId: SessionId, visible: ReadonlySet<number>, query: string, view: MemoryView = { sessionId },
    maxBytes?: number, limit = 3, stableMaxBytes = this.persistence.maxBytes, signal?: AbortSignal,
    excludeTexts?: ReadonlySet<string>, overrideExcludeIds?: ReadonlySet<MemoryId>, options?: { readonly skipSyncProbe?: boolean },
  ): Promise<RecalledContextResult & { readonly topRawLexicalScore?: number }> {
    return this.contextCoord.renderRecalledAsyncDetailed({
      sessionId, visible, query, view, limit, stableMaxBytes,
      ...pickDefined({ maxBytes, signal, excludeTexts, overrideExcludeIds, skipSyncProbe: options?.skipSyncProbe }),
    })
  }

  /** 异步渲染单轮 `<recalled_memory>` 文本块（混合语义检索或平滑降级至 BM25）。 */
  async renderRecalledContextAsync(
    sessionId: SessionId, visible: ReadonlySet<number>, query: string, view: MemoryView = { sessionId },
    maxBytes?: number, limit = 3, stableMaxBytes = this.persistence.maxBytes, signal?: AbortSignal,
    excludeTexts?: ReadonlySet<string>, overrideExcludeIds?: ReadonlySet<MemoryId>,
  ): Promise<string> {
    return (await this.renderRecalledContextAsyncDetailed(
      sessionId, visible, query, view, maxBytes, limit, stableMaxBytes, signal, excludeTexts, overrideExcludeIds,
    )).text
  }
  /** 组合单轮上下文注入内容（`<recent_memory>` + `<core_memory>` + `<recalled_memory>`）。 */
  renderTurnContext(
    sessionId: SessionId, visible: ReadonlySet<number>, view: MemoryView = { sessionId },
    query = '', maxBytes = this.persistence.maxBytes,
  ): string {
    return this.contextCoord.renderTurnContext(sessionId, visible, view, query, maxBytes)
  }
  /** compaction 替换完成后记录已覆盖的近期要点来源序号。 */
  async recordShadowed(sessionId: SessionId, shadowed: ReadonlySet<number>): Promise<void> {
    return this.persistence.mutateRecent((document) => {
      for (const note of document.notes) {
        if (note.source.sessionId === sessionId) {
          note.shadowedSeqs = [...new Set([...note.shadowedSeqs, ...note.source.seqs.filter(seq => shadowed.has(seq))])]
        }
      }
    })
  }
  /** `turn/end` 逐出失效/过界近期要点；无待清理项时内存短路返回不加锁。 */
  async pruneRecent(): Promise<void> {
    if (this.recent.notes.length === 0) return
    const retained = this.persistence.bounded(this.recent.notes, this.memories)
    if (retained.length === this.recent.notes.length && retained.every((note, idx) => note.id === this.recent.notes[idx]?.id)) return
    await this.persistence.mutateRecent(() => {})
  }
  /** 记录根会话真实用户消息或 ASR 的情境线索至 `cues.json`。 */
  async recordUserCue(sessionId: SessionId, seq: number, text: string, signal?: AbortSignal): Promise<MemoryCue | undefined> {
    return this.sessionPolicyRegistry.isIncognito(sessionId) ? undefined : this.cueBuffer?.recordUserMessage(sessionId, seq, text, signal)
  }
  /** 记录桌宠自由聊等轻量对话的情境线索至 `cues.json`。 */
  async recordEphemeralCue(
    payload: Parameters<CueBuffer['recordEphemeralCue']>[0], signal?: AbortSignal,
  ): Promise<MemoryCue | undefined> {
    if (payload.sessionId !== undefined && this.sessionPolicyRegistry.isIncognito(payload.sessionId)) return undefined
    return this.cueBuffer?.recordEphemeralCue(payload, signal)
  }
  /** 记录根会话共创工具调用的情境线索。 */
  async recordToolCue(
    sessionId: SessionId, seq: number, toolName: string, rawArgs: unknown, signal?: AbortSignal,
  ): Promise<MemoryCue | undefined> {
    if (this.sessionPolicyRegistry.isIncognito(sessionId)) return undefined
    return this.cueBuffer?.recordToolCollaboration(sessionId, seq, toolName, rawArgs, signal)
  }
  /** 记录压缩折叠事件序号对未巩固线索的覆盖状态。 */
  async noteCompactionCueSummary(sessionId: SessionId, shadowedSeqs: readonly number[], signal?: AbortSignal): Promise<void> {
    return this.cueBuffer?.noteCompactionSummary(sessionId, shadowedSeqs, signal)
  }
  /** 读取当前尚未巩固的线索副本。 */
  listUnconsolidatedCues(sessionId?: SessionId): MemoryCue[] { return this.cueBuffer?.listUnconsolidated(sessionId) ?? [] }
  /** 检查指定会话与消息序号是否已被撤回或遗忘抑制。 */
  isCueSeqSuppressed(sessionId: string, seq: number): boolean { return this.cueBuffer?.isSeqSuppressed(sessionId, seq) ?? false }
  /** 列出存在未巩固线索的桌宠虚拟会话标识。 */
  listPendingPetSessionIds(): string[] { return this.cueBuffer?.listPendingPetSessionIds() ?? [] }
  /** 读取顶栏胶囊所需的未巩固线索统计与轻提示标记。 */
  getCueStatus(sessionId?: string): MemoryCueStatus { return this.cueBuffer?.getStatus(sessionId) ?? { count: 0, shouldPrompt: false } }
  /** 忽略当前会话或全局的未巩固线索整理提示。 */
  async dismissCuePrompt(sid?: string, signal?: AbortSignal): Promise<void> { return this.cueBuffer?.dismissPrompt(sid, signal) }
  /** 将指定线索标记为已完成巩固，并可选记录当日做梦日期。 */
  async markCuesConsolidated(
    cueIds: readonly string[], options?: { sessionId?: string; dreamDay?: string }, signal?: AbortSignal,
  ): Promise<void> { return this.cueBuffer?.markConsolidated(cueIds, options, signal) }
  /** 从已核准全局记忆及安全线索提取桌宠脱敏短摘及最早失效时刻。 */
  getPetDigestSnapshot(
    now = Date.now(), options?: MemoryPetDigestOptions,
  ): { readonly items: readonly MemoryPetDigestItem[]; readonly nextStaleAt: number } {
    return buildPetDigestSnapshot({
      approvedRecords: this.listApproved(), memories: this.memories, preferences: this.preferences.items, now,
      isIncognitoSession: sid => this.sessionPolicyRegistry.isIncognito(sid),
      ...pickDefined({ unconsolidatedCues: this.cueBuffer?.listUnconsolidated(), options }),
    })
  }
  /** 提取桌宠脱敏全局短摘。 */
  getPetDigest(now = Date.now(), options?: MemoryPetDigestOptions): readonly MemoryPetDigestItem[] {
    return this.getPetDigestSnapshot(now, options).items
  }
  /** 返回覆盖记忆内容、治理修订、偏好、用量与线索缓冲的五元组摘要修订键。 */
  getPetDigestRevision(): string {
    const { contentGeneration: c, prefsGeneration: p } = this.persistence
    return `${c}:${this.revisionHub.currentRevision}:${p}:${this.usageTracker.overlayRevision}:${this.cueBuffer?.getRevision() ?? 0}`
  }
  /** 获取当前实例最新单调提交序列号。 */
  getCommitSeq(): number { return this.persistence.commitSeq }
  /** 当前存储实例唯一标识（用于跨端领域通知防自触发）。 */
  get instanceId(): string { return this.persistence.instanceId }
  /** 获取当前持久与会话策略的组合代次序号。 */
  get policyEpoch(): number { return this.persistence.policyEpoch }
  /** 后台非阻塞向量预热。 */
  async warmVectorsAsync(signal?: AbortSignal, maxCards = 32): Promise<{ readonly warmed: number; readonly skipped: boolean }> {
    return this.recallEngine.warmVectorsAsync({
      resolved: this.persistence.resolveEmbeddingFn(), memories: () => this.memories,
      semanticIndex: this.persistence.semanticIndex, usageTracker: this.usageTracker, maxCards,
      budgetLedger: this.budgetLedger, ...pickDefined({ signal }),
    })
  }
  /** 访问当前实例的巩固单飞与解析退避注册表。 */
  getConsolidationRegistry(): ConsolidationFlightRegistry { return this.consolidationRegistry }
  /** 访问可删重建的 SQLite 派生运行时内核。 */
  getRuntimeDb(): MemoryRuntimeDb { return this.runtimeDb }
  /** 批量更新模型别名索引并同步实体图边与 BM25 缓存。 */
  applyModelIndexEntries(entries: readonly MemoryIndexEntry[]): void { this.persistence.applyModelIndexEntries(entries) }
  /** 同步只读跨进程水位线检查与刷新（无变更时 O(1) 返回 `false`）。 */
  syncIfStaleOnDiskSyncReadOnly(): boolean { return this.persistence.syncIfStaleOnDiskSyncReadOnly() }
  /** 跨进程水位线检查并在磁盘领先时同步内存快照。 */
  async syncIfStaleOnDisk(opts?: { readonly readOnly?: boolean }): Promise<boolean> { return this.persistence.syncIfStaleOnDisk(opts) }

  /** 跨 60 天版本级前向因果闭包回滚并恢复旧版本（含磁盘冷层目标与同事实演进链按需回填）。 */
  async rollbackCausalClosure(targetTxIdOrRecordId: string, view?: MemoryView, signal?: AbortSignal): Promise<CausalRollbackOutcome> {
    const outcome = await this.persistence.mutate((document) => {
      const extraRecords: MemoryRecord[] = []
      if (this.persistence.hasDiskOnlyColdRows) {
        const present = new Set(document.records.map(r => r.id)), targetId = memoryId(targetTxIdOrRecordId)
        const targetRec = document.records.find(r => r.id === targetId) ?? loadMemoryRecordById(this.persistence.coreDb, targetId)
        if (targetRec !== undefined) {
          for (const chainRow of loadMemoryRecordsByFactId(this.persistence.coreDb, targetRec.factId)) {
            if (!present.has(chainRow.id)) { present.add(chainRow.id); extraRecords.push(chainRow) }
          }
        }
      }
      return applyCausalRollbackInDocument({
        document, targetTxIdOrRecordId, anchorLabelForScope: scope => this.liveness.anchorLabelForScope(scope),
        ...pickDefined({ resolvedView: this.resolveOpt(view), extraRecords: extraRecords.length > 0 ? extraRecords : undefined }),
      })
    }, signal, undefined, 'COMPENSATE')
    this.persistence.syncAfterCausalRollback(outcome.contaminatedIds, outcome.restored)
    const retiredIds = [...outcome.contaminatedIds, ...outcome.needsReverifyIds]
    this.v3.recordEvolutionMutation({
      restoredOrAdded: outcome.restored, retiredIds, allActiveRecords: this.memories.records.filter(r => r.status === 'active'),
      ...pickDefined({ view: this.resolveOpt(view) }),
    })
    this.onMemoryChanged?.({ kind: 'undo', affectedIds: [...outcome.contaminatedIds] })
    return outcome
  }
  async moveOrPromote(
    id: MemoryId, update: MoveOrPromoteUpdate, view?: MemoryView, signal?: AbortSignal,
    scopeOverlap?: (first: MemoryScope, second: MemoryScope) => boolean,
  ): Promise<MemoryRecord> {
    const resolvedView = this.resolveOpt(view)
    const oldRec = this.persistence.recordById.get(id)
    const updated = await this.persistence.mutate(document => applyMoveOrPromoteInDocument({
      document, id, update, anchorLabelForScope: scope => this.liveness.anchorLabelForScope(scope),
      resolveWorkspaceRoot: wsId => this.resolveWorkspaceRoot(wsId), ...pickDefined({ resolvedView, scopeOverlap }),
    }), signal, undefined, 'MOVE')
    this.v3.recordEvolutionMutation({ restoredOrAdded: [updated], ...(oldRec ? { oldRecords: [oldRec] } : {}), allActiveRecords: this.memories.records.filter(r => r.status === 'active'), ...pickDefined({ view: resolvedView }) })
    this.onMemoryChanged?.({ kind: 'correct', affectedIds: [id] })
    return updated
  }
  async reinforceExisting(id: MemoryId, signal?: AbortSignal, writeGate?: WriteGateSnapshot): Promise<MemoryRecord | undefined> {
    return this.persistence.mutate((document) => {
      const target = document.records.find(row => row.id === id && row.status === 'active')
      if (target === undefined) return undefined
      const reinforced = applyReuseReinforcement(target)
      Object.assign(target, reinforced.record)
      return structuredClone(target)
    }, signal, undefined, undefined, pickDefined({ writeGate }))
  }
  /** 在记忆主库上执行人类冲突仲裁动作（保留新版 / 保留旧版 / 标记演进共存）。 */
  resolveConflictPair(
    olderId: MemoryId, newerId: MemoryId, action: ConflictArbitrationAction, signal?: AbortSignal,
  ): Promise<ResolveConflictResult> {
    return executeResolveConflictPairInStore({
      olderId, newerId, action,
      mutate: change => this.persistence.mutate(change, signal),
      getAllRecords: () => this.memories.records,
      recordEvolutionMutation: (detail) => { this.v3.recordEvolutionMutation(detail) },
      ...pickDefined({ onMemoryChanged: this.onMemoryChanged }),
    })
  }

  /** 推进学习域 FSRS-6 复测状态（1=Again 2=Hard 3=Good 4=Easy）。 */
  async recordStudyReview(
    id: MemoryId, rating: 1 | 2 | 3 | 4, view?: MemoryView, signal?: AbortSignal, beforeCommit?: () => void,
  ): Promise<{ readonly record: MemoryRecord; readonly promotedToMastered: boolean }> {
    const resolvedView = this.resolveOpt(view)
    if (resolvedView?.mutedIds?.has(id) === true) throw new Error('memory: 学习条目已失效或不可见。')
    const out = await this.persistence.mutate(doc =>
      applyStudyReviewInDocument({ document: doc, id, rating, ...pickDefined({ resolvedView }) }), signal, beforeCommit, 'REVIEW')
    this.onMemoryUpdated?.({ kind: 'remember' }); return out
  }
  /** 按 FSRS-6 反向紧迫度列出到期或濒临遗忘的学习域条目。 */
  listDueStudyReviews(view?: MemoryView, limit = 5, nowMs = Date.now()): { readonly record: MemoryRecord; readonly urgency: number }[] {
    const resolvedView = this.resolveOpt(view)
    return listStoreDueStudyReviews({
      memories: this.memories, usageTracker: this.usageTracker, limit, nowMs,
      ...pickDefined({ approvedForView: resolvedView === undefined ? undefined : this.listApproved(resolvedView) }),
    })
  }
  /** 渲染学习域到期复习槽 `<study_review_due>`。 */
  renderDueStudyContext(view: MemoryView, limit = 3, nowMs = Date.now()): string {
    return formatDueStudyContext(this.listDueStudyReviews(view, limit, nowMs))
  }
  /** Markdown 卡片为单向只读导出视图，返回空扫描报告且绝不反向覆盖数据库。 */
  async scanLocalCardEdits(): Promise<MemoryCardScanReport> {
    const active = memoryValidity(this.memories)
    return scanLocalCardEdits(this.persistence.cardsExportDir, this.memories.records.filter(row => active(row.id)))
  }
  /** Markdown 卡片为单向只读导出视图，跳过外部卡片编辑提交。 */
  commitLocalCardEdits(
    diffs: readonly MemoryCardEditDiff[], _signal?: AbortSignal, _scopeOverlap?: (first: MemoryScope, second: MemoryScope) => boolean,
  ): Promise<{ readonly updated: number; readonly deleted: number; readonly skipped: number }> {
    return Promise.resolve({ updated: 0, deleted: 0, skipped: diffs.length })
  }
  /** 子代理向隔离提案箱追加候选。 */
  enqueueSubagentProposal(record: Omit<SubagentProposalRecord, 'status'>): boolean { return this.runtimeDb.enqueueSubagentProposal(record) }
  /** 列出主会话待结算的子代理提案。 */
  listPendingSubagentProposals(rootId: string): SubagentProposalRecord[] { return this.runtimeDb.listPendingSubagentProposals(rootId) }
  /** 忽略当前根会话全部待处理提案（标记 rejected）。 */
  dismissSubagentProposals(rootSessionId: string): number {
    const pending = this.runtimeDb.listPendingSubagentProposals(rootSessionId)
    for (const row of pending) this.runtimeDb.markSubagentProposalStatus(row.proposalId, 'rejected')
    if (pending.length > 0) this.persistence.notifyRevision()
    return pending.length
  }
  /** 主代理 Lead-Gate 确定性结算器（SWMR + multi-CaMeL + Abstain 矛盾弃权）。 */
  async settleSubagentProposals(
    rootSessionId: SessionId, view: MemoryView, signal?: AbortSignal,
  ): Promise<{ readonly committed: MemoryRecord[]; readonly drafts: MemoryDraft[]; readonly abstained: number }> {
    return this.subagentSettlement.settle({
      rootSessionId, view, ...pickDefined({ signal }), resolveView: v => this.resolve(v), runtimeDb: this.runtimeDb,
      proposeDraft: (proposal, resolvedView, sourceText, draftReason) => this.propose(
        proposal, signal, resolvedView, sourceText, false, undefined, { deferSensitiveConfirmation: true, ...pickDefined({ draftReason }) },
      ),
      commitDirect: (proposal, resolvedView, sourceText, baseCommitSeq) =>
        this.remember(proposal, resolvedView, signal, { approval: 'lead-gate', verifiedSourceText: sourceText, baseCommitSeq }),
    })
  }
  /** 显式按需跨工作区只读检索。 */
  recallCrossWorkspace(query: string, view: MemoryView, limit = 5): CrossWorkspaceRecallHit[] {
    return rankCrossWorkspaceRecords({
      memories: this.memories, query, resolvedView: this.resolve(this.applySessionPolicyToView(view)),
      tokensFor: item => this.recallEngine.tokensFor(item), limit,
    })
  }
  /** 通知空闲调度器活跃轮次开始并立即抢占在途 L2/L3 后台任务。 */
  notifyTurnStart(): void { this.idleScheduler.notifyTurnStart() }
  /** 通知空闲调度器当前轮次进入空闲态并安排非阻塞 `.unref()` 维护 tick。 */
  notifyTurnIdle(): void { this.idleScheduler.notifyTurnIdle() }
  /** 向空闲调度器排入按 ID 去重的 L0 脏写刷盘任务。 */
  scheduleL0(id: string, run: () => Promise<void> | void): void { this.idleScheduler.scheduleL0(id, run) }
  /** 执行单步确定性 L0–L3 空闲维护 tick。 */
  runIdleTick(options?: IdleTickOptions): Promise<IdleTickSummary> { return this.idleScheduler.runIdleTick(options) }
  /** 排空 L0 空闲刷盘队列与延迟前瞻触发器持久化。 */
  async flushPendingMaintenance(): Promise<void> {
    await this.idleScheduler.flushL0()
    await this.persistence.v3.prospective.flushPendingFired()
  }
  /** 等待本实例已排队的写操作与子代理/线索异步任务排空。 */
  async idle(): Promise<void> {
    const extra: Promise<unknown>[] = [this.flushPendingMaintenance(), ...this.subagentSettlement.pendingPromises()]
    extra.push(this.persistence.v3.flushDismissals())
    if (this.cueBuffer !== undefined) extra.unshift(this.cueBuffer.idle())
    return this.persistence.idle(extra)
  }
  /** 读取当前实例最新修订号、刷新缓存或关闭句柄。 */
  async closeAsync(): Promise<void> { await this.idleScheduler.dispose(); this.close() }
  /** 同步停止空闲调度器（中止 L1–L3 并同步执行同步 L0 刷盘）后关闭底层 SQLite 句柄池。 */
  close(): void {
    this.idleScheduler.stopSync(); this.consolidationRegistry.clear()
    this.ownerPlanRegistry.clearAll(); this.cueBuffer?.close(); this.persistence.close()
  }
}
/** 通过受限写入能力提交有界近期要点。 */
export async function writeRecent(writer: RecentWriter, note: RecentNoteInput, signal?: AbortSignal): Promise<RecentNote> {
  return writer.append(note, signal)
}
