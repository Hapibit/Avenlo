/** 本地 JSON 真源；批准/失效关系在一个长期文件内提交，近期读取始终检查它。 */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { MemoryPreference, MemoryPreferenceUpdate } from './types.ts'
import { emptyPreferences, parsePreferences, type MemoryPreferencesDocument } from './preferences.ts'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { SessionId } from '@deepseek-ai/dsh-session'
import { parseMemories, parseProceduralSkillSpec, parseRecent, readDocument } from './durable.ts'
import type { ResolvedMemoryEmbedding } from './embedding.ts'
import { SemanticIndex } from './semantic.ts'
import { CueBuffer } from './cues.ts'
import { memoryValidity, forgetAffected, isRecordValidAtTime } from './validity.ts'
import { readCommitHead, scopeKeyOf, type MemoryOpEntry } from './ops-log.ts'
import { scanLocalCardEdits, type MemoryCardEditDiff, type MemoryCardScanReport, type WorkspaceAnchorIdentity } from './memory-cards.ts'
import { closeRuntimeDb, createRuntimeVectorCache, MemoryRuntimeDb, type SubagentProposalRecord } from './runtime-db.ts'
import type { MemoHarnessKnobs, MemoHarnessState, RetrievalFeedbackEvent } from './retrieval-harness.ts'
import { buildMemoryTopicDirectory } from './memory-index-dir.ts'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { assertSafeWorkspaceMetadataPaths, MemoryCodeLivenessChecker } from './code-grounding.ts'
import {
  formatActiveSlotProfileKey,
  resolveActiveSlotProfile,
  WorkspaceManifestCache,
  type ActiveSlotProfile,
} from './slot-firewall.ts'
import { classifyTurnCompartment } from './confirmation-policy.ts'
import { inspectMemoryHealth } from './memory-health.ts'
import { runDreamHygieneStaging } from './dream-hygiene.ts'
import { refuseDeniedWrite } from './authority.ts'
import {
  buildAutonomousRecoveryProposal,
  MAX_AUTO_STAGED_RECOVERY_PENDING_DRAFTS,
  type AutonomousRecoveryDraftInput,
} from './experience.ts'
import {
  buildPedagogyTransferProposal,
  type ParsedPedagogyTransferCheck,
} from './pedagogy-bridge.ts'
import { defaultScope, needsSensitiveConfirmation, refuseSecrets, visible as inScope } from './evolution.ts'
import type { MemoryDocument, RecentDocument } from './durable.ts'
import type { MemoryDraft, MemoryId, MemoryProposal, MemoryRecord, MemoryReview, MemoryDecision, ApprovalRecord, RecentNote, RecentNoteInput, MemoryLimits, MemoryRecallOutcome, RecentWriter, MemoryCategory, MemoryScope, MemoryView, MemoryWriteResult, MemoryRevertResult, MemoryEvolutionView, MemoryOwnerCommand, MemoryOwnerPlan, MemoryOwnerResult, MemoryOwnerFilter, MemoryOverview, MemoryOwnerQuery, MemoryLedgerReport, MemoryCue, MemoryCueStatus, MemoryPetDigestItem, MemoryPetDigestOptions, MemoryDomain, MemoryKind, MemoryMastery, MemoryIndexEntry, MemoryRecallStrategy, MemoryTopicBucketSummary, MemoryHealthReport, MemoryDreamHygieneResult } from './types.ts'
import {
  boundedText,
  hasExpiredActiveRecord,
  isSessionSource,
  ledgerIssues,
  resolveEvolution,
  uniqueIds,
  validPreferenceUpdate,
} from './store-evolution.ts'
import {
  boundRecentNotes,
  buildPetDigestSnapshot,
  findActiveReplacementInRecords,
  formatDueStudyContext,
  formatRecentContextText,
  renderCoreContextFromRecords,
  renderRecentContext,
  renderTurnContextWithBudget,
  renderVoiceSummaryFromRecords,
  selectDueStudyReviews,
  validateRecentNote,
} from './store-context.ts'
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
import {
  MemoryReviewRegistry,
  OwnerPlanRegistry,
  applyCausalRollbackInDocument,
  applyForgetInDocument,
  applyMoveOrPromoteInDocument,
  applyProposeInDocument,
  applyRememberInDocument,
  applyRevertWriteInDocument,
  applyStudyReviewInDocument,
  applyUndoInDocument,
  executeLocalCardEdits,
  executeSubagentSettlementPlan,
  filterRecentNotesForForgotten,
  mergeUsage,
  planSubagentSettlement,
  settleExpiredRecords,
  stripUsage,
} from './store-lifecycle.ts'
import {
  CORE_MEMORY_CIRCUIT_BREAK_SCORE,
  MemoryUsageTracker,
  appendOpLogAndSyncCards,
  computeNextCommitSeq,
  loadStaleDiskSyncSnapshot,
  prepareMutationCommitDelta,
  purgeMatchingCuesForRecords,
  upgradeLegacyMemoryDocument,
} from './store-usage.ts'
import {
  hasBm25RelevantPreferenceChanges,
  hasBm25RelevantRecordChanges,
  MemoryRecallEngine,
  resolveStoreLimitsAndEmbedding,
  selectMatchedRecordsByIds,
  selectRecallRecordsFromDocument,
  type BM25CacheStats,
} from './store-recall.ts'

export { computeEbbinghausScore } from './store-evolution.ts'
export { MAX_BM25_CACHE } from './store-recall.ts'

/** 产品近期上限；配置只能下调，包含输出包装和元数据。 */
export const RECENT_HARD_BYTES = 4096
/** 近期投影完整结果的产品条数硬顶。 */
export const RECENT_HARD_ITEMS = 8

/** 跨进程文件锁等待上限（毫秒），避免并发操作命中默认 2 秒超时。 */
const FILE_LOCK_WAIT_MS = 15_000
const lockOptions = (signal?: AbortSignal) => ({ ...(signal === undefined ? {} : { signal }), waitMs: FILE_LOCK_WAIT_MS })
const emptyMemories = (): MemoryDocument => ({ format: 2, drafts: [], records: [], approvals: [], evolutions: [], cautious: false })
const emptyRecent = (): RecentDocument => ({ format: 1, notes: [] })

function validateProposalProceduralSkill(skill: MemoryProposal['proceduralSkill']): void {
  if (skill === undefined) return
  const parsed = parseProceduralSkillSpec(skill)
  refuseSecrets(parsed.goal)
  if (parsed.applicability !== undefined) refuseSecrets(parsed.applicability)
  for (const step of parsed.steps) refuseSecrets(step)
  for (const cue of parsed.pitfallCues ?? []) refuseSecrets(cue)
}

/** 进程内唯一拥有者使用的文件存储，不向 Cordis 暴露读写服务。 */
function isRecentNoteVisibleInView(note: RecentNote, view: MemoryView): boolean {
  if (note.source.sessionId === view.sessionId) return true
  if (note.sharing !== 'shared') return false
  if (note.workspaceId !== undefined && note.workspaceId !== view.workspaceId) return false
  return true
}

export class MemoryStore {
  private pending: Promise<void> = Promise.resolve()
  private readonly ownerPlanRegistry = new OwnerPlanRegistry()
  private readonly reviewRegistry = new MemoryReviewRegistry()
  private readonly usageTracker = new MemoryUsageTracker()
  private readonly recallEngine = new MemoryRecallEngine()
  private readonly settleLocks = new Map<string, Promise<unknown>>()
  private readonly memoryFile: string
  private readonly recentFile: string
  private readonly preferencesFile: string
  private readonly maxItems: number
  private readonly maxBytes: number
  private readonly semanticIndex: SemanticIndex
  private readonly runtimeDb: MemoryRuntimeDb
  private getRecallStrategyFn: () => MemoryRecallStrategy = () => 'lexical'
  private readonly instanceId = `inst_${randomUUID().slice(0, 10)}`
  private commitSeq = 0
  private lastMetaCommitSeq = 0
  private lastModelIndexRevision = ''
  private readonly workspaceAnchors = new Map<string, WorkspaceAnchorIdentity>()
  private readonly workspaceRoots = new Map<string, string>()
  private workspaceRootResolver?: (workspaceId: WorkspaceId) => string | undefined
  private readonly livenessChecker = new MemoryCodeLivenessChecker()
  private readonly manifestCache = new WorkspaceManifestCache()
  private livenessVersion = 0
  private readonly resolveEmbeddingFn: () => ResolvedMemoryEmbedding
  private revision = 0
  private contentGeneration = 0
  private stableContextGeneration = 0
  private prefsGeneration = 0
  private readonly observers = new Set<() => void>()

  private notifyRevision(): void {
    this.revision += 1
    for (const observer of this.observers) observer()
  }

  private changed(): void {
    this.recallEngine.onContentChanged(this.memories)
    this.contentGeneration += 1
    this.stableContextGeneration += 1
    this.prefsGeneration += 1
    this.notifyRevision()
  }

  private changedPreservingBm25(invalidateStableContext: boolean): void {
    if (invalidateStableContext) {
      this.stableContextGeneration += 1
    }
    this.notifyRevision()
  }

  private notifyCueChanged(): void {
    this.notifyRevision()
    this.onCueChanged?.()
  }

  /**
   * 在运行时热配置（如 `embeddingMode` 或百炼作用域授权）更新后清理缓存并通知界面订阅者刷新状态。
   */
  notifyConfigChanged(): void {
    this.changed()
  }

  /**
   * 返回当前视图级 BM25 缓存键列表（按最近最少使用顺序，仅用于只读诊断与测试校验）。
   * @returns 当前缓存中的视图键快照。
   */
  bm25CacheKeys(): readonly string[] {
    return this.recallEngine.bm25CacheKeys()
  }

  /**
   * 返回当前视图级 BM25 缓存的命中/重建/失效统计快照（仅用于只读诊断与性能验证）。
   * @returns 当前 BM25 缓存统计。
   */
  getBM25CacheStats(): BM25CacheStats {
    return this.recallEngine.getBM25CacheStats()
  }

  /** Watch committed same-Host changes without exposing the affected records.
   * @param signal - Stops this observer and releases any pending read.
   * @returns Initial and subsequent store revisions.
   */
  async * watchChanges(signal: AbortSignal): AsyncIterable<number> {
    let previous: number | undefined
    const active = (): boolean => !signal.aborted
    while (active()) {
      if (previous !== this.revision) {
        previous = this.revision
        yield previous
        continue
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.observers.delete(wake)
          signal.removeEventListener('abort', wake)
          resolve()
        }
        this.observers.add(wake)
        signal.addEventListener('abort', wake, { once: true })
        if (!active()) wake()
      })
    }
  }

  /** Read the configured recall route locally.
   * @returns Keyword mode or a configured embedding route. Each recall reports its actual route.
   */
  recallMode(): NonNullable<MemoryOverview['recallMode']> {
    return this.resolveEmbeddingFn().mode === 'lexical' ? 'keyword' : 'hybrid-configured'
  }

  private embeddingOverviewFields(): Pick<MemoryOverview, 'recallMode' | 'embeddingMode' | 'bailianAuthorized' | 'remoteAuthorized' | 'recallStrategy'> {
    return buildEmbeddingOverviewFields(this.resolveEmbeddingFn(), this.getRecallStrategyFn())
  }

  /** 注册运行时可热切换的召回策略读取器（不改变 MemoryStore.open 兼容签名）。 */
  setRecallStrategyResolver(fn: () => MemoryRecallStrategy): void {
    this.getRecallStrategyFn = fn
  }

  /** 注册工作区纯 Node.js 多锚定身份（供明文卡片按 `folderSlug--primaryAnchor` 稳定分目录）。 */
  registerWorkspaceAnchor(workspaceId: string, identity: WorkspaceAnchorIdentity): void {
    this.workspaceAnchors.set(workspaceId, identity)
  }

  /**
   * 注册工作区物理根目录（供 R1 代码锚点活性检测与 R2 清单语言槽解析使用）。
   * @param workspaceId - 官方工作区标识。
   * @param rootPath - 工作区物理根目录绝对路径。
   */
  registerWorkspaceRoot(workspaceId: WorkspaceId | string, rootPath: string): void {
    const trimmed = rootPath.trim()
    if (trimmed.length === 0) return
    const key = String(workspaceId)
    const prev = this.workspaceRoots.get(key)
    this.workspaceRoots.set(key, trimmed)
    if (prev !== trimmed) {
      this.livenessVersion += 1
    }
  }

  /**
   * 注册可选的延迟工作区物理根目录解析器（在尚未显式登记时按 `WorkspaceId` 回退查询）。
   * @param fn - 根据工作区标识返回根目录路径的解析函数。
   */
  setWorkspaceRootResolver(fn: (workspaceId: WorkspaceId) => string | undefined): void {
    this.workspaceRootResolver = fn
  }

  /**
   * 解析指定工作区当前的物理根目录；未登记且解析器无结果时返回 `undefined`。
   * @param workspaceId - 可选工作区标识。
   * @returns 工作区根目录绝对路径，或 `undefined`。
   */
  resolveWorkspaceRoot(workspaceId?: WorkspaceId): string | undefined {
    if (workspaceId === undefined) return undefined
    const direct = this.workspaceRoots.get(String(workspaceId))
    if (direct !== undefined) return direct
    const resolved = this.workspaceRootResolver?.(workspaceId)
    if (resolved !== undefined && resolved.trim().length > 0) {
      this.workspaceRoots.set(String(workspaceId), resolved)
      return resolved
    }
    return undefined
  }

  /**
   * 主动失效代码锚点活性检测缓存与工作区技术栈清单缓存，并递增漂移版本号。
   * @param workspaceRoot - 可选仅失效特定工作区根目录；省略时清空全部缓存。
   */
  invalidateCodeLivenessCache(workspaceRoot?: string): void {
    this.livenessChecker.invalidate(workspaceRoot)
    this.manifestCache.invalidate(workspaceRoot)
    this.livenessVersion += 1
  }

  /**
   * 检测单条记忆所锚定的工作区代码路径是否已发生物理漂移（被删除或全部失效）。
   * 仅在 `record.scope.kind === 'workspace'` 且能解析工作区根目录时判定；不触及 `global` / `session` 记忆。
   * @param record - 待检测的长期记忆条目。
   * @param dirMtimeMemo - 可选单轮共享目录 `mtimeMs` 缓存，避免同目录下批量判定重复 `statSync`。
   * @returns 当条目的全部具体代码锚点均已失效时返回 `true`。
   */
  isRecordCodeDrifted(record: MemoryRecord, dirMtimeMemo?: Map<string, number>): boolean {
    if (record.scope.kind !== 'workspace') return false
    const wsRoot = this.resolveWorkspaceRoot(record.scope.workspaceId)
    if (wsRoot === undefined) return false
    return this.livenessChecker.checkRecord(record, wsRoot, Date.now(), dirMtimeMemo).state === 'drifted'
  }

  /**
   * 判断指定记忆条目当前是否处于用户置顶状态（受因果回归降权豁免）。
   * @param id - 记忆条目 ID。
   * @returns 若条目存在且其 `factId` 已被置顶则返回 `true`。
   */
  isPinned(id: MemoryId): boolean {
    const record = this.memories.records.find(item => item.id === id)
    if (record === undefined) return false
    return this.preferences.items.some(item => item.factId === record.factId && item.pinned)
  }

  private anchorLabelForScope(scope: MemoryScope): string | undefined {
    if (scope.kind !== 'workspace') return undefined
    const identity = this.workspaceAnchors.get(scope.workspaceId)
    return identity === undefined ? undefined : `${identity.folderSlug}--${identity.primaryAnchor.slice(0, 8)}`
  }

  /** 返回当前实时生效的嵌入路由解析结果（供按需精排与后台预热检查）。 */
  getResolvedEmbedding(): ResolvedMemoryEmbedding {
    return this.resolveEmbeddingFn()
  }

  private constructor(
    private readonly directory: string,
    private memories: MemoryDocument,
    private recent: RecentDocument,
    limits: MemoryLimits,
    private readonly resolveView?: (sessionId: SessionId) => MemoryView,
    private preferences: MemoryPreferencesDocument = emptyPreferences(),
    private readonly onMemoryChanged?: (detail: { readonly kind: 'forget' | 'correct' | 'undo' | 'revert'; readonly affectedIds?: readonly MemoryId[] }) => void,
    private readonly onMemoryUpdated?: (detail: { readonly kind: 'remember' | 'approve' | 'preference' }) => void,
    resolveEmbedding?: () => ResolvedMemoryEmbedding,
    private readonly cueBuffer?: CueBuffer,
    private readonly onCueChanged?: () => void,
  ) {
    this.memoryFile = join(directory, 'memories.json')
    this.recentFile = join(directory, 'recent.json')
    this.preferencesFile = join(directory, 'memory-preferences.json')
    this.runtimeDb = new MemoryRuntimeDb(directory)
    this.semanticIndex = new SemanticIndex(createRuntimeVectorCache(this.runtimeDb, join(directory, 'memory-vectors.sqlite')))
    for (const row of memories.records) {
      if (row.serialNo !== undefined && row.serialNo > this.commitSeq) this.commitSeq = row.serialNo
    }
    this.recallEngine.hydrateModelIndex(this.runtimeDb)
    this.usageTracker.hydrateFromRuntimeDb(this.runtimeDb)
    const runtimeConfig = resolveStoreLimitsAndEmbedding(limits, RECENT_HARD_ITEMS, RECENT_HARD_BYTES, resolveEmbedding)
    this.maxItems = runtimeConfig.maxItems
    this.maxBytes = runtimeConfig.maxBytes
    this.resolveEmbeddingFn = runtimeConfig.resolveEmbeddingFn
    this.recent.notes = this.bounded(this.recent.notes)
  }

  /** 打开文件一次；同步 provider 只读取本实例的已提交快照。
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
    onMemoryChanged?: (detail: { readonly kind: 'forget' | 'correct' | 'undo' | 'revert'; readonly affectedIds?: readonly MemoryId[] }) => void,
    onMemoryUpdated?: (detail: { readonly kind: 'remember' | 'approve' | 'preference' }) => void,
    resolveEmbedding?: () => ResolvedMemoryEmbedding,
    onCueChanged?: () => void,
  ): Promise<MemoryStore> {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const memories = await readDocument(join(directory, 'memories.json'), parseMemories, emptyMemories)
    const recent = await readDocument(join(directory, 'recent.json'), parseRecent, emptyRecent)
    const preferences = await readDocument(join(directory, 'memory-preferences.json'), parsePreferences, emptyPreferences)
    const instanceHolder: { store?: MemoryStore } = {}
    const cueBuffer = await CueBuffer.open(directory, () => {
      instanceHolder.store?.notifyCueChanged()
    })
    const store = new MemoryStore(
      directory, memories, recent, limits, resolveView, preferences,
      onMemoryChanged, onMemoryUpdated, resolveEmbedding, cueBuffer, onCueChanged,
    )
    const head = await readCommitHead(directory)
    if (head !== undefined && head.commitSeq > store.commitSeq) store.commitSeq = head.commitSeq
    store.lastMetaCommitSeq = store.runtimeDb.getMetaCommitSeq()
    store.lastModelIndexRevision = store.runtimeDb.getModelIndexRevision()
    instanceHolder.store = store
    return store
  }

  private recordDerivedUsage(matched: readonly MemoryRecord[], nowIso: string): MemoryRecord[] {
    if (matched.length === 0) return []
    const out = this.usageTracker.recordDerivedUsage(this.runtimeDb, matched, nowIso)
    this.notifyRevision()
    return out
  }

  /**
   * 仅在优雅停机或显式落盘时机将派生表累积的使用统计批量回写至 `memories.json`；
   * 若本会话无待落盘统计（例如 Plan 模式或只读浏览）则严格零磁盘 I/O。
   * @param signal - 可选取消信号。
   * @returns 实际同步更新的条目数。
   */
  async flushDirtyUsageStats(signal?: AbortSignal): Promise<number> {
    if (!this.usageTracker.hasDirtyUsage()) return 0
    return this.serialize(() => withFileLock(this.memoryFile, async () => {
      if (!this.usageTracker.hasDirtyUsage()) return 0
      const prevMemories = this.memories
      const document = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      signal?.throwIfAborted()
      const plan = this.usageTracker.prepareDirtyUsageFlush(document, this.runtimeDb)
      if (plan.flushed > 0) {
        await upgradeLegacyMemoryDocument(this.memoryFile, document)
        signal?.throwIfAborted()
        await writeFileAtomic(this.memoryFile, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
        this.memories = document
        if (hasBm25RelevantRecordChanges(prevMemories, document)) {
          this.changed()
        } else if (!isDeepStrictEqual(stripUsage(prevMemories), stripUsage(document))) {
          this.stableContextGeneration += 1
        }
      }
      this.usageTracker.finishDirtyUsageFlush(plan)
      return plan.flushed
    }, lockOptions(signal)), signal)
  }

  /**
   * MemoHarness 轻量在线检索反馈校准：按命中/补搜/噪点/纠错信号在有界范围内自适应微调预召回阈值；
   * `readOnly: true`（如 Plan 模式）严禁写入 SQLite。
   * @param event - 本次检索反馈事件（含类型、可选业务域与关联记忆 ID 列表）。
   * @param options - 可选执行控制项（如 `readOnly: true` 时仅返回当前状态不落盘）。
   * @returns 更新后的 MemoHarness 检索校准状态快照。
   */
  recordRetrievalFeedback(event: RetrievalFeedbackEvent, options?: { readonly readOnly?: boolean }): MemoHarnessState {
    const beforeScores = event.recordIds?.map(id => this.usageTracker.utilityScoreOf(id))
    const nextState = this.usageTracker.recordRetrievalFeedback(this.runtimeDb, event, {
      ...options,
      recordLookup: (id) => {
        const record = this.memories.records.find(item => item.id === id)
        if (record === undefined) return undefined
        const pinned = this.preferences.items.some(item => item.factId === record.factId && item.pinned)
        return {
          pinned,
          isOwnerUi: record.source.kind === 'owner-ui',
          ...(record.beliefState === undefined ? {} : { beliefState: record.beliefState }),
        }
      },
    })
    if (options?.readOnly !== true && event.recordIds !== undefined && beforeScores !== undefined) {
      const crossedCircuitBreak = event.recordIds.some((id, idx) => {
        const prev = beforeScores[idx] ?? 0
        const curr = this.usageTracker.utilityScoreOf(id)
        return (prev > CORE_MEMORY_CIRCUIT_BREAK_SCORE) !== (curr > CORE_MEMORY_CIRCUIT_BREAK_SCORE)
      })
      if (crossedCircuitBreak) {
        this.stableContextGeneration += 1
      }
    }
    return nextState
  }

  /** 读取单条记忆在派生统计中的当前累计效用分（不存在时返回 `0`）。 */
  utilityScoreOf(id: MemoryId): number {
    return this.usageTracker.utilityScoreOf(id)
  }

  /** 读取当前 MemoHarness 检索校准旋钮与反馈统计快照（纯只读）。 */
  getRetrievalHarnessState(): MemoHarnessState {
    return this.usageTracker.getRetrievalHarnessState()
  }

  /** 按可选领域读取当前 MemoHarness 生效的检索阈值旋钮（满 3 次分域信号自动切分域参数，否则回退全局）。 */
  getHarnessKnobs(domain?: MemoryDomain): MemoHarnessKnobs {
    return this.usageTracker.getHarnessKnobs(domain)
  }

  private purgeDerivedCards(ids: readonly MemoryId[]): void {
    if (ids.length === 0) return
    this.runtimeDb.purgeCards(ids)
    this.recallEngine.purgeCardIds(ids)
    this.usageTracker.purgeIds(ids)
    const nextRev = this.runtimeDb.tryGetModelIndexRevision(false)
    if (nextRev !== undefined) this.lastModelIndexRevision = nextRev
  }

  private resolve(view: MemoryView): MemoryView { return this.resolveView?.(view.sessionId) ?? view }

  private serialize<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const operation = this.pending.then(() => { signal?.throwIfAborted(); return run() })
    // 尾链只隔离先前失败；原 operation 的拒绝仍返回给调用者。
    this.pending = operation.then(() => {}, () => {})
    return operation
  }

  private async commitExpiredOpLogAndCards(document: MemoryDocument, settled: ReadonlySet<MemoryId>): Promise<void> {
    const settledIds = [...settled]
    this.purgeDerivedCards(settledIds)
    const diskHead = await readCommitHead(this.directory)
    const nextCommitSeq = computeNextCommitSeq(this.commitSeq, document, diskHead)
    const firstSettled = document.records.find(r => settled.has(r.id))
    const committedSeq = await appendOpLogAndSyncCards({
      directory: this.directory,
      instanceId: this.instanceId,
      records: document.records,
      changedCardIds: settled,
      workspaceAnchors: this.workspaceAnchors,
      opEntry: {
        commitSeq: nextCommitSeq,
        txId: `tx_${randomUUID().slice(0, 12)}`,
        op: 'EXPIRE',
        scopeKey: firstSettled ? scopeKeyOf(firstSettled.scope) : 'global',
        recordIds: settledIds,
        replacesVersionIds: [],
        derivedFromVersionIds: [],
        summary: `到期结算 ${String(settled.size)} 条记忆`,
      },
    })
    this.commitSeq = Math.max(this.commitSeq, committedSeq)
    this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
  }

  private mutate<T>(
    change: (document: MemoryDocument) => T,
    signal?: AbortSignal,
    beforeCommit?: () => void,
    opOverride?: MemoryOpEntry['op'],
  ): Promise<T> {
    return this.serialize(() => withFileLock(this.memoryFile, async () => {
      const prevMemories = this.memories
      const prevPreferences = this.preferences
      const next = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      const nextPreferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      this.preferences = nextPreferences
      signal?.throwIfAborted()
      const before = structuredClone(next)
      const result = change(next)
      signal?.throwIfAborted()
      if (isDeepStrictEqual(before, next)) {
        beforeCommit?.()
        this.memories = next
        if (hasBm25RelevantRecordChanges(prevMemories, next) || hasBm25RelevantPreferenceChanges(prevPreferences, nextPreferences)) {
          this.changed()
        }
        return structuredClone(result)
      }
      await upgradeLegacyMemoryDocument(this.memoryFile, next)
      signal?.throwIfAborted()
      beforeCommit?.()
      const diskHead = await readCommitHead(this.directory)
      const delta = prepareMutationCommitDelta({
        before,
        next,
        currentCommitSeq: this.commitSeq,
        diskHead,
        runtimeDb: this.runtimeDb,
        usageTracker: this.usageTracker,
        anchorLabelForScope: scope => this.anchorLabelForScope(scope),
      })
      await writeFileAtomic(this.memoryFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.memories = next
      this.usageTracker.syncAfterDocumentWrite(this.runtimeDb, next.records, delta.flushedSnapshots)
      const nextIds = new Set<string>(next.records.map(row => row.id))
      for (const row of delta.changedRecords) this.semanticIndex.invalidate(row.id)
      for (const id of delta.beforeById.keys()) {
        if (!nextIds.has(id)) this.semanticIndex.invalidate(id)
      }
      if (delta.changedRecords.length > 0) {
        const primary = delta.newActiveRecords[0] ?? delta.changedRecords[0]
        const syncDb = (committedSeq: number): void => {
          this.commitSeq = Math.max(this.commitSeq, committedSeq)
          if (this.runtimeDb.needsRebuild()) this.runtimeDb.syncRecords(next.records, this.commitSeq)
          else this.runtimeDb.syncRecords(delta.changedRecords, this.commitSeq)
          this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
          this.lastModelIndexRevision = this.runtimeDb.getModelIndexRevision()
        }
        if (primary !== undefined) {
          await appendOpLogAndSyncCards({
            directory: this.directory,
            instanceId: this.instanceId,
            records: next.records,
            changedCardIds: new Set(delta.changedRecords.map(r => r.id)),
            workspaceAnchors: this.workspaceAnchors,
            beforeSyncCards: syncDb,
            opEntry: {
              commitSeq: delta.nextCommitSeq,
              txId: delta.txId,
              op: opOverride ?? (delta.replacedOldIds.length > 1 ? 'MERGE' : delta.replacedOldIds.length === 1 ? 'SUPERSEDE' : 'CREATE'),
              scopeKey: scopeKeyOf(primary.scope),
              ...(isSessionSource(primary.source) ? { sessionId: primary.source.sessionId } : {}),
              recordIds: delta.changedRecords.map(r => r.id),
              replacesVersionIds: delta.replacedOldIds,
              derivedFromVersionIds: delta.derivedIds,
              ...(primary.slotKey === undefined ? {} : { slotKey: primary.slotKey }),
              ...(primary.trustTier === undefined ? {} : { trustTier: primary.trustTier }),
              summary: primary.text.slice(0, 160),
            },
          })
        } else {
          syncDb(delta.nextCommitSeq)
        }
      }
      const bm25RecordsChanged = hasBm25RelevantRecordChanges(prevMemories, next)
      const bm25PrefsChanged = hasBm25RelevantPreferenceChanges(prevPreferences, nextPreferences)
      if (bm25RecordsChanged || bm25PrefsChanged) {
        this.changed()
      } else {
        this.changedPreservingBm25(!isDeepStrictEqual(stripUsage(prevMemories), stripUsage(next)))
      }
      return structuredClone(result)
    }, lockOptions(signal)), signal)
  }

  private mutateRecent<T>(change: (document: RecentDocument) => T, signal?: AbortSignal): Promise<T> {
    return this.serialize(() => withFileLock(this.memoryFile, () => withFileLock(this.recentFile, async () => {
      const prevMemories = this.memories
      const prevPreferences = this.preferences
      const memories = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      const preferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      const next = await readDocument(this.recentFile, parseRecent, emptyRecent)
      this.memories = memories
      this.preferences = preferences
      signal?.throwIfAborted()
      const result = change(next)
      next.notes = this.bounded(next.notes, memories)
      signal?.throwIfAborted()
      await writeFileAtomic(this.recentFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.recent = next
      if (hasBm25RelevantRecordChanges(prevMemories, memories) || hasBm25RelevantPreferenceChanges(prevPreferences, preferences)) {
        this.changed()
      } else {
        this.changedPreservingBm25(!isDeepStrictEqual(stripUsage(prevMemories), stripUsage(memories)))
      }
      return structuredClone(result)
    }, lockOptions(signal)), lockOptions(signal)), signal)
  }

  /** 写候选项，不使其可检索，也不自动生成近期条目。
   * @param input - 调用方准备并标注真实来源的候选值。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @param verifiedSourceText - 可信Host已核验的完整原话，仅作拒绝检查，不持久化；未提取的用户入口以正文自身为源。
   * @param confirmed - 可信Host已取得敏感保留许可；不代表草稿已批准生效。
   * @param expectedTargets - 用户卡片展示过的目标；空列表也须在锁内重验，不保存此检查参数。
   * @param options - 可选草稿写入控制项（如将敏感确认推迟到审阅阶段）。
   * @returns 待批候选身份；它尚不可检索。
   */
  async propose(
    input: MemoryProposal, signal?: AbortSignal, view?: MemoryView, verifiedSourceText?: string,
    confirmed = false, expectedTargets?: readonly MemoryId[],
    options?: { deferSensitiveConfirmation?: boolean; draftReason?: MemoryDraft['draftReason']; beforeCommit?: () => void },
  ): Promise<MemoryDraft> {
    refuseSecrets(verifiedSourceText ?? input.text)
    refuseSecrets(input.text); refuseSecrets(input.source.detail)
    boundedText(input.text, 4096, 'memory text')
    boundedText(input.source.detail, 1024, 'source detail')
    validateProposalProceduralSkill(input.proceduralSkill)
    const targetWorkspaceId = input.scope?.kind === 'workspace' ? input.scope.workspaceId : view?.workspaceId
    const workspaceRoot = this.resolveWorkspaceRoot(targetWorkspaceId)
    assertSafeWorkspaceMetadataPaths(
      {
        ...(input.globs === undefined ? {} : { globs: input.globs }),
        ...(input.artifactRef === undefined ? {} : { artifactRef: input.artifactRef }),
        ...(input.anchoredPaths === undefined ? {} : { anchoredPaths: input.anchoredPaths }),
      },
      workspaceRoot,
    )
    if (
      needsSensitiveConfirmation(input.text, input.source.detail)
      && !confirmed
      && options?.deferSensitiveConfirmation !== true
    ) {
      throw new Error('memory: 敏感内容必须先取得用户确认。')
    }
    return this.mutate(document => applyProposeInDocument({
      document,
      input,
      ...(view === undefined ? {} : { resolvedView: this.resolve(view) }),
      ...(expectedTargets === undefined ? {} : { expectedTargets }),
      ...(options?.draftReason === undefined ? {} : { draftReason: options.draftReason }),
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    }), signal, options?.beforeCommit)
  }

  /**
   * Atomically stage one idempotent, reviewable study draft from a validated
   * `'avenlo/pedagogy-transfer-check'` event against the fresh locked on-disk document.
   * Validates persisted schema invariants with `parseMemories` before atomic commit.
   */
  async stagePedagogyTransferDraft(
    payload: ParsedPedagogyTransferCheck,
    view: MemoryView,
    signal?: AbortSignal,
    beforeCommit?: () => void,
  ): Promise<MemoryDraft | undefined> {
    return this.mutate((document) => {
      const resolvedView = this.resolve(view)
      const active = memoryValidity(document)
      const activeInView = document.records.filter(row => active(row.id) && inScope(row.scope, resolvedView))
      const planned = buildPedagogyTransferProposal({
        payload,
        view: resolvedView,
        existingDrafts: document.drafts,
        existingActiveRecords: activeInView,
      })
      if (planned === undefined) return undefined
      refuseSecrets(planned.proposal.text)
      refuseSecrets(planned.proposal.source.detail)
      boundedText(planned.proposal.text, 4096, 'memory text')
      boundedText(planned.proposal.source.detail, 1024, 'source detail')
      const staged = applyProposeInDocument({
        document,
        input: planned.proposal,
        resolvedView,
        draftReason: planned.draftReason,
      })
      // Enforce full persisted schema & UTF-8 byte constraints before atomic write.
      parseMemories(document)
      return staged
    }, signal, beforeCommit)
  }

  /**
   * Atomically stage one idempotent, reviewable `pitfall` draft distilled from a verified
   * tool error-recovery chain against the fresh locked on-disk document.
   * Enforces secret, denied-write, UTF-8 byte, and `parseMemories` invariants before commit.
   */
  async stageAutonomousRecoveryDraft(
    input: AutonomousRecoveryDraftInput,
    view: MemoryView,
    signal?: AbortSignal,
    beforeCommit?: () => void,
  ): Promise<MemoryDraft | undefined> {
    return this.mutate((document) => {
      if (document.drafts.length >= MAX_AUTO_STAGED_RECOVERY_PENDING_DRAFTS) return undefined
      for (const userText of input.userTexts ?? []) {
        if (userText.trim().length === 0) continue
        refuseSecrets(userText)
        refuseDeniedWrite(userText)
      }
      const resolvedView = this.resolve(view)
      const active = memoryValidity(document)
      const activeInView = document.records.filter(row => active(row.id) && inScope(row.scope, resolvedView))
      const planned = buildAutonomousRecoveryProposal({
        candidate: input.candidate,
        view: resolvedView,
        existingDrafts: document.drafts,
        existingActiveRecords: activeInView,
      })
      if (planned === undefined) return undefined
      refuseSecrets(planned.proposal.text)
      refuseDeniedWrite(planned.proposal.text)
      refuseSecrets(planned.proposal.source.detail)
      refuseDeniedWrite(planned.proposal.source.detail)
      boundedText(planned.proposal.text, 4096, 'memory text')
      boundedText(planned.proposal.source.detail, 1024, 'source detail')
      validateProposalProceduralSkill(planned.proposal.proceduralSkill)
      const staged = applyProposeInDocument({
        document,
        input: planned.proposal,
        resolvedView,
        draftReason: planned.draftReason,
      })
      parseMemories(document)
      return staged
    }, signal, beforeCommit)
  }

  /** 用户入口独占谨慎模式开关；模型工具不暴露此操作。
   * @param enabled - 用户入口明确选择的开关值。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   */
  setCautious(enabled: boolean, signal?: AbortSignal): Promise<void> {
    return this.serialize(() => withFileLock(this.memoryFile, async () => {
      const prevMemories = this.memories
      const prevPreferences = this.preferences
      const next = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      const nextPreferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      this.preferences = nextPreferences
      signal?.throwIfAborted()
      if (next.cautious === enabled) {
        this.memories = next
        if (hasBm25RelevantRecordChanges(prevMemories, next) || hasBm25RelevantPreferenceChanges(prevPreferences, nextPreferences)) {
          this.changed()
        }
        return
      }
      next.cautious = enabled
      await upgradeLegacyMemoryDocument(this.memoryFile, next)
      signal?.throwIfAborted()
      await writeFileAtomic(this.memoryFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.memories = next
      if (hasBm25RelevantRecordChanges(prevMemories, next) || hasBm25RelevantPreferenceChanges(prevPreferences, nextPreferences)) {
        this.changed()
      } else {
        this.changedPreservingBm25(false)
      }
    }, lockOptions(signal)), signal)
  }
  /** 当前用户选择，不触发写入。
   * @returns 当前用户选择的谨慎设置。
   */
  cautious(): boolean { return this.memories.cautious }

  /** 读/检索路径结算文档内全部到期项，不扩大读取范围或启动后台任务。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   */
  settleExpirations(view: MemoryView, signal?: AbortSignal): Promise<void> {
    this.resolve(view)
    if (!hasExpiredActiveRecord(this.memories)) return Promise.resolve()
    return this.serialize(() => withFileLock(this.memoryFile, async () => {
      const next = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      this.preferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      signal?.throwIfAborted()
      this.resolve(view)
      const settled = settleExpiredRecords(next)
      if (settled.size === 0) { this.memories = next; return }
      await upgradeLegacyMemoryDocument(this.memoryFile, next)
      signal?.throwIfAborted()
      await writeFileAtomic(this.memoryFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.memories = next
      for (const id of settled) this.semanticIndex.invalidate(id)
      await this.commitExpiredOpLogAndCards(next, settled)
      this.changed()
    }, lockOptions(signal)), signal)
  }

  /** 供Host出卡前解析当前演化目标；不写入，也不扩大读取范围。
   * @param input - 拟展示的固定正文、范围及来源。
   * @param view - Host解析的发起会话范围。
   * @returns 含当前自动目标的独立候选副本；提交仍须重验目标。
   */
  prepareWrite(input: MemoryProposal, view: MemoryView): MemoryProposal {
    view = this.resolve(view)
    const scope = input.scope ?? { kind: 'global' }
    if (!inScope(scope, view)) throw new Error('memory: scope 不属于当前可见会话/工作区。')
    return structuredClone(resolveEvolution(this.memories, input, scope, view))
  }

  /** 默认直接生效；谨慎模式、敏感确认与范围提升由原 Host 决定。
   * @param input - 调用方准备并标注真实来源的候选值。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @param options - 可信Host的确认身份、展示过的目标及已核验源全文；全文只校验不落盘，不是模型参数。
   * @returns 实际生效、草稿或重复命中，失败不返回成功。
   */
  async remember(
    input: MemoryProposal, view: MemoryView, signal?: AbortSignal,
    options: {
      confirmed?: boolean
      approval?: string
      verifiedSourceText?: string
      expectedTargets?: readonly MemoryId[]
      baseCommitSeq?: number
      beforeCommit?: () => void
    } = {},
  ): Promise<MemoryWriteResult> {
    view = this.resolve(view)
    refuseSecrets(options.verifiedSourceText ?? input.text)
    refuseSecrets(input.text); refuseSecrets(input.source.detail)
    boundedText(input.text, 4096, 'memory text'); boundedText(input.source.detail, 1024, 'source detail')
    validateProposalProceduralSkill(input.proceduralSkill)
    const scope = input.scope ?? defaultScope(input.text, view, input.expiresAt)
    if (!inScope(scope, view)) return Promise.reject(new Error('memory: scope 不属于当前可见会话/工作区。'))
    const workspaceRoot = this.resolveWorkspaceRoot(scope.kind === 'workspace' ? scope.workspaceId : view.workspaceId)
    assertSafeWorkspaceMetadataPaths(
      {
        ...(input.globs === undefined ? {} : { globs: input.globs }),
        ...(input.artifactRef === undefined ? {} : { artifactRef: input.artifactRef }),
        ...(input.anchoredPaths === undefined ? {} : { anchoredPaths: input.anchoredPaths }),
      },
      workspaceRoot,
    )
    if (
      input.expiresAt !== undefined
      && (!Number.isFinite(Date.parse(input.expiresAt)) || new Date(input.expiresAt).toISOString() !== input.expiresAt)
    ) {
      return Promise.reject(new Error('memory: expiresAt must be a strict ISO timestamp'))
    }
    const { outcome, evolved, affectedIds } = await this.mutate((document) => {
      const evolutionsBefore = document.evolutions.length
      const written = applyRememberInDocument({
        document,
        input,
        scope,
        resolvedView: this.resolve(view),
        options,
        effectiveUseCountOf: row => this.usageTracker.effectiveUseCountOf(row),
        effectiveLastUsedAtOf: row => this.usageTracker.effectiveLastUsedAtOf(row),
        checkSlotOscillation: (scopeKey, slotKey, nextText, prevText) =>
          this.runtimeDb.recordSlotTransitionAndCheckOscillation(scopeKey, slotKey, nextText, prevText),
        ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      })
      const addedEvos = document.evolutions.slice(evolutionsBefore)
      const changedIds = new Set<MemoryId>()
      for (const evo of addedEvos) {
        for (const oldId of evo.oldIds) changedIds.add(oldId)
      }
      if (input.replaces !== undefined) changedIds.add(input.replaces)
      for (const mergeId of input.merge ?? []) changedIds.add(mergeId)
      return { outcome: written, evolved: addedEvos.length > 0, affectedIds: [...changedIds] }
    }, signal, options.beforeCommit)
    if (outcome.state === 'active' && outcome.duplicate !== true) {
      if (evolved || input.replaces !== undefined || input.merge !== undefined) {
        this.onMemoryChanged?.({ kind: 'correct', ...(affectedIds.length > 0 ? { affectedIds } : {}) })
      } else {
        this.onMemoryUpdated?.({ kind: 'remember' })
      }
    }
    return outcome
  }

  /** 显式更正必须指定目标，并复用直接写入的失效与来源链。
   * @param input - 调用方准备并标注真实来源的候选值。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @param options - 可信Host的确认身份及已核验源全文；全文只校验不落盘，不是模型参数。
   * @returns 按原失效图提交的新值或现有等价事实。
   */
  correct(
    input: MemoryProposal, view: MemoryView, signal?: AbortSignal,
    options: {
      confirmed?: boolean
      approval?: string
      verifiedSourceText?: string
      baseCommitSeq?: number
      beforeCommit?: () => void
    } = {},
  ): Promise<MemoryWriteResult> {
    if (input.replaces === undefined) return Promise.reject(new Error('memory: correct requires replaces'))
    return this.remember(input, view, signal, options)
  }

  /** 精确读取有效现状条目；不返回草稿、旧值或失效摘要。
   * @param id - 待操作的稳定条目或演化身份，不接受列表序号。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @returns 当前有效事实副本，无效或不可见时为undefined。
   */
  get(id: MemoryId, view?: MemoryView): MemoryRecord | undefined {
    if (view !== undefined) view = this.resolve(view)
    const { byId, isValid } = this.recallEngine.getLiveIndex(this.memories)
    const row = byId.get(id)
    return row !== undefined && isValid(id) && (view === undefined || inScope(row.scope, view))
      ? this.usageTracker.overlayUsage(row)
      : undefined
  }

  /** 读取允许用户显式忘记/标记失效的条目（含当前有效、疑似过时与待复核状态；拒绝已终态条目）。 */
  getForgettable(id: MemoryId, view?: MemoryView): MemoryRecord | undefined {
    if (view !== undefined) view = this.resolve(view)
    const { byId, isValid } = this.recallEngine.getLiveIndex(this.memories)
    const row = byId.get(id)
    if (row === undefined) return undefined
    if (view !== undefined && !inScope(row.scope, view)) return undefined
    const canForget = isValid(id) || row.status === 'stale_suspect' || row.status === 'needs_reverify'
    return canForget ? this.usageTracker.overlayUsage(row) : undefined
  }

  /** 保留关键词子串排序，再补入当前有效快照的 BM25 词法命中；不提供语义检索。
   * @param query - 词法查询，空白不会列出全库。
   * @param category - 用户事实、AI背景或共同经历的归属。
   * @param limit - 结果上限1–20，默认5。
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
      contentGeneration: this.contentGeneration,
      prefsGeneration: this.prefsGeneration,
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
   * @param options - 可选召回选项；readOnly 为 true 时仅在内存过滤并跳过到期清理与统计写盘。
   * @returns 含 mode（keyword / hybrid-partial / hybrid）及已更新统计记录的完整结果。
   */
  async recallDetailed(
    query: string,
    view: MemoryView,
    category?: MemoryCategory,
    limit = 5,
    signal?: AbortSignal,
    options?: { readOnly?: boolean; skipSyncProbe?: boolean },
  ): Promise<MemoryRecallOutcome> {
    signal?.throwIfAborted()
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('memory: search limit must be 1–20')
    const resolvedView = this.resolve(view)
    if (query.trim() === '') {
      return { mode: 'keyword', reason: 'empty-query', records: [], embedded: 0, missing: 0, complete: true }
    }
    const readOnly = options?.readOnly === true
    if (options?.skipSyncProbe !== true) {
      await this.syncIfStaleOnDisk({ readOnly }).catch(() => false)
    }
    if (!readOnly && hasExpiredActiveRecord(this.memories)) {
      await this.settleExpirations(resolvedView, signal)
    }
    const selection = await this.recallEngine.selectHybridRecallCandidates({
      snapshotDoc: this.memories,
      snapshotPrefs: this.preferences,
      query,
      resolvedView,
      ...(category === undefined ? {} : { category }),
      limit,
      readOnly,
      ...(signal === undefined ? {} : { signal }),
      resolvedEmbedding: this.resolveEmbeddingFn(),
      semanticIndex: this.semanticIndex,
      usageTracker: this.usageTracker,
      runtimeDb: this.runtimeDb,
      liveMemories: () => this.memories,
      livePreferences: () => this.preferences,
      contentGeneration: () => this.contentGeneration,
      prefsGeneration: () => this.prefsGeneration,
      getLiveRecord: (id, targetView) => this.get(id, targetView),
    })
    if (selection.selectedIds.length === 0) {
      return {
        mode: selection.mode,
        ...(selection.reason === undefined ? {} : { reason: selection.reason }),
        records: [],
        embedded: selection.embedded,
        missing: selection.missing,
        complete: selection.complete,
      }
    }

    const needsLegacyUpgradeOrExpiry = !readOnly && (this.memories.format < 2 || hasExpiredActiveRecord(this.memories))
    let updated: MemoryRecord[]
    if (readOnly) {
      updated = selectRecallRecordsFromDocument({
        document: this.memories, selectedIds: selection.selectedIds, currentView: this.resolve(view),
        ...(category === undefined ? {} : { category }), limit, updateUsageInPlace: false, usageTracker: this.usageTracker,
      })
    } else if (!needsLegacyUpgradeOrExpiry) {
      // 常规 format-2 召回完全脱离 memories.json 写锁：仅向 memory-index.sqlite 的 retrieval_stats 原子记账，消除读写锁竞争。
      const matched = selectRecallRecordsFromDocument({
        document: this.memories, selectedIds: selection.selectedIds, currentView: this.resolve(view),
        ...(category === undefined ? {} : { category }), limit, updateUsageInPlace: false, usageTracker: this.usageTracker,
      })
      updated = this.recordDerivedUsage(matched, new Date(Date.now()).toISOString())
    } else {
      updated = await this.serialize(() => withFileLock(this.memoryFile, async () => {
        const prevMemories = this.memories
        const prevPreferences = this.preferences
        const document = await readDocument(this.memoryFile, parseMemories, emptyMemories)
        const preferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
        if (!isDeepStrictEqual(prevPreferences, preferences)) {
          this.preferences = preferences
          if (hasBm25RelevantPreferenceChanges(prevPreferences, preferences)) {
            this.prefsGeneration += 1
          }
        }
        signal?.throwIfAborted()
        const settled = settleExpiredRecords(document)
        const matched = selectRecallRecordsFromDocument({
          document, selectedIds: selection.selectedIds, currentView: this.resolve(view),
          ...(category === undefined ? {} : { category }), limit, updateUsageInPlace: true, usageTracker: this.usageTracker,
        })
        if (settled.size === 0 && matched.length === 0) { this.memories = document; return [] }
        const bm25ContentChanged = settled.size > 0 || hasBm25RelevantRecordChanges(prevMemories, document)
        const nonUsageChanged = settled.size > 0 || !isDeepStrictEqual(stripUsage(prevMemories), stripUsage(document))
        this.usageTracker.applyDerivedUsageInPlace(document)
        await upgradeLegacyMemoryDocument(this.memoryFile, document)
        signal?.throwIfAborted()
        await writeFileAtomic(this.memoryFile, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
        this.memories = document
        for (const id of settled) this.semanticIndex.invalidate(id)
        if (settled.size > 0) await this.commitExpiredOpLogAndCards(document, settled)
        this.usageTracker.syncAfterMatchedUsageWrite(this.runtimeDb, matched)
        if (bm25ContentChanged) this.changed()
        else this.changedPreservingBm25(nonUsageChanged)
        return matched.map(row => this.usageTracker.overlayUsage(row))
      }, lockOptions(signal)), signal)
    }

    return {
      mode: selection.mode,
      ...(selection.reason === undefined ? {} : { reason: selection.reason }),
      records: updated,
      embedded: selection.embedded,
      missing: selection.missing,
      complete: selection.complete,
    }
  }

  /**
   * 仅对最终返回给模型的召回条目记录使用统计（供二次过滤/精排后的 `avenlo_memory_search` 调用，
   * 避免被淘汰候选也误刷 `useCount` / `lastUsedAt`）；常规 format-2 下直接写入派生表零主文件写锁。
   */
  async recordMatchedUsage(ids: readonly MemoryId[], view: MemoryView, signal?: AbortSignal): Promise<MemoryRecord[]> {
    signal?.throwIfAborted()
    if (ids.length === 0) return []
    if (this.memories.format >= 2) {
      const matched = selectMatchedRecordsByIds({
        document: this.memories, ids, currentView: this.resolve(view), updateUsageInPlace: false, usageTracker: this.usageTracker,
      })
      return this.recordDerivedUsage(matched, new Date(Date.now()).toISOString())
    }
    return this.serialize(() => withFileLock(this.memoryFile, async () => {
      const prevMemories = this.memories
      const prevPreferences = this.preferences
      const document = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      const preferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      if (!isDeepStrictEqual(prevPreferences, preferences)) {
        this.preferences = preferences
        if (hasBm25RelevantPreferenceChanges(prevPreferences, preferences)) {
          this.prefsGeneration += 1
        }
      }
      signal?.throwIfAborted()
      const now = new Date(Date.now()).toISOString()
      const matched = selectMatchedRecordsByIds({
        document, ids, currentView: this.resolve(view), updateUsageInPlace: true, nowIso: now, usageTracker: this.usageTracker,
      })
      if (matched.length === 0) { this.memories = document; return [] }
      const bm25ContentChanged = hasBm25RelevantRecordChanges(prevMemories, document)
      const nonUsageChanged = !isDeepStrictEqual(stripUsage(prevMemories), stripUsage(document))
      this.usageTracker.applyDerivedUsageInPlace(document)
      await upgradeLegacyMemoryDocument(this.memoryFile, document)
      signal?.throwIfAborted()
      await writeFileAtomic(this.memoryFile, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.memories = document
      this.usageTracker.syncAfterMatchedUsageWrite(this.runtimeDb, matched, now)
      if (bm25ContentChanged) this.changed()
      else this.changedPreservingBm25(nonUsageChanged)
      return matched.map(row => this.usageTracker.overlayUsage(row))
    }, lockOptions(signal)), signal)
  }

  /** 模型检索返回时在同次写入里更新用量；用户浏览使用同步只读方法。
   * @param query - 词法或混合查询，空白不会列出全库。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @param category - 用户事实、AI背景或共同经历的归属。
   * @param limit - 结果上限1–20，默认5。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 已在同次提交更新用量的模型检索结果。
   */
  async recall(query: string, view: MemoryView, category?: MemoryCategory, limit = 5, signal?: AbortSignal): Promise<MemoryRecord[]> {
    return (await this.recallDetailed(query, view, category, limit, signal)).records
  }
  /** 用户记忆簿的可见历史，不刷用量，不返回其他工作区条目。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @returns 当前可见范围的历史行，不增加使用次数。
   */
  history(view: MemoryView): MemoryRecord[] {
    view = this.resolve(view)
    return this.memories.records.filter(row => inScope(row.scope, view)).map(row => this.usageTracker.overlayUsage(row))
  }
  /** 记忆簿只读近期条目；关联事实必须仍有效且在当前可见范围。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @returns 当前范围可见且依赖有效的近期要点。
   */
  recentNotes(view: MemoryView): RecentNote[] {
    view = this.resolve(view)
    return structuredClone(this.bounded(this.recent.notes).filter(note =>
      isRecentNoteVisibleInView(note, view)
      && (note.memoryIds ?? []).every((id) => { const row = this.get(id); return row !== undefined && inScope(row.scope, view) }),
    ))
  }
  /** 用户可见的完整演化审计；所有参与条目都必须在当前可见范围。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @returns 过滤私有连带内容后的演化副本，附完整审计计算的已撤销状态。
   */
  evolutions(view: MemoryView): MemoryEvolutionView[] {
    return buildVisibleEvolutions(this.memories, this.resolve(view))
  }
  /** 撤销生成新版本；并发更正、删除或已撤销时拒绝陈旧操作。
   * @param id - 待操作的稳定条目或演化身份，不接受列表序号。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 以新身份恢复的可见事实，内部派生链一起恢复。
   */
  async undo(id: string, view: MemoryView, signal?: AbortSignal): Promise<MemoryRecord[]> {
    const { restored, affectedIds } = await this.mutate((document) => {
      const prevActive = new Set(document.records.filter(row => row.status === 'active').map(row => row.id))
      const out = applyUndoInDocument({ document, id, resolvedView: this.resolve(view) })
      const changed = document.records.filter(row => prevActive.has(row.id) && row.status !== 'active').map(row => row.id)
      return { restored: out, affectedIds: changed }
    }, signal)
    this.onMemoryChanged?.({ kind: 'undo', ...(affectedIds.length > 0 ? { affectedIds } : {}) })
    return restored
  }

  /**
   * 撤销单次工具或会话写入：若命中未撤销演化则走 `undoIn` 恢复旧事实并作废新值；若为纯新增记忆则仅软删目标及直接 `derivedFrom` 子项（不沿 `historySources` 连坐删根）。
   * @param id - 本次写入产生的稳定记录身份。
   * @param view - Host 解析的当前会话/工作区身份；持锁提交时重新解析。
   * @param signal - 等待和原子提交开始前的取消信号。
   * @returns 实际执行的撤回分支、恢复条目与受影响记录身份。
   */
  async revertWrite(id: MemoryId, view: MemoryView, signal?: AbortSignal): Promise<MemoryRevertResult> {
    return this.serialize(() => withFileLock(this.memoryFile, () => withFileLock(this.recentFile, async () => {
      const document = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      this.preferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      const recent = await readDocument(this.recentFile, parseRecent, emptyRecent)
      signal?.throwIfAborted()
      const beforeRecent = structuredClone(recent)
      const { result, invalidatedVectorIds, nextRecentNotes } = applyRevertWriteInDocument({
        document, recentNotes: recent.notes, id, resolvedView: this.resolve(view),
        boundNotes: (notes, memories) => this.bounded(notes, memories),
      })
      recent.notes = nextRecentNotes
      signal?.throwIfAborted()
      await upgradeLegacyMemoryDocument(this.memoryFile, document)
      signal?.throwIfAborted()
      const diskHead = await readCommitHead(this.directory)
      const nextCommitSeq = computeNextCommitSeq(this.commitSeq, document, diskHead)
      const txId = `tx_${randomUUID().slice(0, 12)}`
      for (const restoredRow of result.restored) {
        const liveRow = document.records.find(r => r.id === restoredRow.id)
        if (liveRow !== undefined) {
          liveRow.serialNo = nextCommitSeq; liveRow.txId = txId
          restoredRow.serialNo = nextCommitSeq; restoredRow.txId = txId
        }
      }
      await writeFileAtomic(this.memoryFile, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.memories = document
      for (const vecId of invalidatedVectorIds) this.semanticIndex.invalidate(vecId)
      this.purgeDerivedCards([...invalidatedVectorIds] as MemoryId[])
      if (result.restored.length > 0) this.runtimeDb.syncRecords(result.restored, nextCommitSeq)
      try {
        if (!isDeepStrictEqual(beforeRecent, recent)) {
          await writeFileAtomic(this.recentFile, `${JSON.stringify(recent, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
          this.recent = recent
        }
        const revertedRows = document.records.filter(row => result.affectedIds.includes(row.id))
        await purgeMatchingCuesForRecords(this.cueBuffer, revertedRows)
        const changedIds = [...result.affectedIds, ...result.restored.map(r => r.id)]
        const committedSeq = await appendOpLogAndSyncCards({
          directory: this.directory, instanceId: this.instanceId, records: document.records,
          changedCardIds: new Set(changedIds), workspaceAnchors: this.workspaceAnchors,
          opEntry: {
            commitSeq: nextCommitSeq, txId, op: 'REVERT',
            scopeKey: revertedRows[0] ? scopeKeyOf(revertedRows[0].scope) : 'global',
            recordIds: changedIds, replacesVersionIds: [], derivedFromVersionIds: [],
            summary: `撤回写入 ${String(result.affectedIds.length)} 条记忆`,
          },
        })
        this.commitSeq = Math.max(this.commitSeq, committedSeq)
        this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
      } finally {
        this.changed()
        this.onMemoryChanged?.({ kind: 'revert', affectedIds: [...result.affectedIds] })
      }
      return structuredClone(result)
    }, lockOptions(signal)), lockOptions(signal)), signal)
  }

  /** Host 批准界面所需草稿；不作为已记忆的检索结果。
   * @returns 未生效的草稿副本，不作为模型检索。
   */
  drafts(): MemoryDraft[] { return structuredClone(this.memories.drafts) }
  /** 用户只读入口列出有效条目；不挂到模型检索工具。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @returns 按视图过滤的当前有效事实，省略视图仅列global。
   */
  listApproved(view?: MemoryView): MemoryRecord[] {
    if (view !== undefined) view = this.resolve(view)
    const active = memoryValidity(this.memories)
    return this.memories.records.filter(record => active(record.id) && inScope(record.scope, view))
      .sort((first, second) => second.createdAt.localeCompare(first.createdAt) || first.id.localeCompare(second.id))
      .map(record => this.usageTracker.overlayUsage(record))
  }

  /** 按置顶、最近使用与创建时间降序列出当前可见有效条目，供巩固去重窗口优先参考核心与活跃记忆。
   * @param view - Host 解析的当前会话/工作区身份。
   * @param limit - 最多返回的条数，默认 50。
   * @returns 排序并切片后的当前有效记录副本。
   */
  listApprovedByPriority(view?: MemoryView, limit = 50): MemoryRecord[] {
    return sortApprovedByPriority(this.listApproved(view), this.preferences.items, limit)
  }

  /**
   * 为后台巩固提供冲突感知的已有长期记忆上下文：优先用本地 BM25 检索与本批线索词面相似的旧记忆（最多 25 条），
   * 再按置顶与近期优先级补齐至上限并去重，避免长库场景下早期冲突记忆被挤出前 50 条或截断。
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
    const prefs = new Map(this.preferences.items.map(item => [item.factId, item]))
    const searchIds = this.recallEngine.getBM25Entry({
      document: this.memories, effective, preferences: prefs, preferencesDoc: this.preferences,
      liveMemories: this.memories, livePreferences: this.preferences,
      contentGeneration: this.contentGeneration, prefsGeneration: this.prefsGeneration, resolvedView,
    }).searchFn
    return buildConsolidationContext({ effective, preferences: this.preferences.items, cueTexts, searchIds, limit })
  }
  /** 本地审计记录；不注册模型读取工具。
   * @returns 用户问答处理过的原草稿和决定副本。
   */
  approvals(): ApprovalRecord[] { return structuredClone(this.memories.approvals) }

  /** 列出指定草稿的演化目标在当前快照下会连带失效的活跃派生子项（供审批卡片完整展示影响范围）。 */
  affectedDerivedForDraft(draft: Pick<MemoryDraft, 'replaces' | 'merge' | 'conflictPeerIds'>, view?: MemoryView): MemoryRecord[] {
    const resolvedView = view === undefined ? undefined : this.resolve(view)
    return findAffectedDerivedForDraft(this.memories, draft, resolvedView)
  }

  /** 捕获用户将看到的精确草稿内容；只供受信 Host 问答链使用。
   * @param input - 调用方准备并标注真实来源的候选值。
   * @param view - Host解析的当前会话/工作区身份；省略时仅global草稿及引用可见，提交时重新解析。
   * @returns 登记过对象身份的精确快照。
   */
  createReview(input: MemoryId | readonly MemoryId[], view?: MemoryView): MemoryReview {
    return this.reviewRegistry.createReview(this.memories, input, view === undefined ? undefined : this.resolve(view))
  }

  /** 提交同次 Host 问答的单条/批量选择；伪造、重放或内容变化均拒绝。
   * @param review - 本实例登记的精确草稿快照，只能消费一次。
   * @param decision - 同次官方问答中逐条批准/拒绝的选择。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 实际提交的批准/拒绝身份。
   */
  async completeReview(review: MemoryReview, decision: MemoryDecision, signal?: AbortSignal): Promise<MemoryDecision> {
    const { expected, chosen } = this.reviewRegistry.validateDecision(review, decision)
    const { result, approvedReplacement, replacedIds } = await this.mutate(document =>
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
   * 事实失效与近期磁盘清理在同一序列操作完成，不删除Session/远端副本。
   * @param input - 待失效的事实身份。
   * @param signal - 等锁与提交开始前的取消。
   * @param expected - 用户看过的精确条目；持锁后再次校验，防止误删新更正。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   */
  async forget(
    input: MemoryId | readonly MemoryId[], signal?: AbortSignal, expected?: readonly MemoryRecord[], view?: MemoryView,
  ): Promise<void> {
    const ids = uniqueIds(input)
    return this.serialize(() => withFileLock(this.memoryFile, () => withFileLock(this.recentFile, async () => {
      const document = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      this.preferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      const recent = await readDocument(this.recentFile, parseRecent, emptyRecent)
      signal?.throwIfAborted()
      const { affected, forgotten, nextRecentNotes } = applyForgetInDocument({
        document, recentNotes: recent.notes, ids,
        ...(expected === undefined ? {} : { expected }),
        ...(view === undefined ? {} : { resolvedView: this.resolve(view) }),
        boundNotes: (notes, memories) => this.bounded(notes, memories),
      })
      recent.notes = nextRecentNotes
      signal?.throwIfAborted()
      await upgradeLegacyMemoryDocument(this.memoryFile, document)
      signal?.throwIfAborted()
      // 先原子提交权威真源 memories.json，成功后再更新 recent.json；即使第二步失败，重读时 bounded 也会过滤失效引用。
      await writeFileAtomic(this.memoryFile, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.memories = document
      for (const id of affected) this.semanticIndex.invalidate(id)
      this.purgeDerivedCards([...affected])
      try {
        await writeFileAtomic(this.recentFile, `${JSON.stringify(recent, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
        this.recent = recent
        await purgeMatchingCuesForRecords(this.cueBuffer, forgotten)
        const diskHead = await readCommitHead(this.directory)
        const nextCommitSeq = computeNextCommitSeq(this.commitSeq, document, diskHead)
        const committedSeq = await appendOpLogAndSyncCards({
          directory: this.directory, instanceId: this.instanceId, records: document.records,
          changedCardIds: affected, workspaceAnchors: this.workspaceAnchors,
          opEntry: {
            commitSeq: nextCommitSeq, txId: `tx_${randomUUID().slice(0, 12)}`, op: 'FORGET',
            scopeKey: forgotten[0] ? scopeKeyOf(forgotten[0].scope) : 'global',
            recordIds: [...affected], replacesVersionIds: [], derivedFromVersionIds: [],
            summary: `忘记 ${String(affected.size)} 条记忆`,
          },
        })
        this.commitSeq = Math.max(this.commitSeq, committedSeq)
        this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
      } finally {
        this.changed()
        this.onMemoryChanged?.({ kind: 'forget', affectedIds: [...affected] })
      }
    }, lockOptions(signal)), lockOptions(signal)), signal)
  }

  /** 检查库中是否已有此真实范围，关闭会话的条目仍可管理。
   * @param scope - 用户选择的完整范围身份。
   * @returns 此范围已由现有事实或草稿记录。
   */
  ownerScopeKnown(scope: MemoryScope): boolean {
    return scope.kind === 'global' || [...this.memories.records, ...this.memories.drafts].some(r => isDeepStrictEqual(r.scope, scope))
  }

  /** 人类管理读取全库；过滤不会成为模型的可见范围。
   * @param filter - 范围种类过滤。
   * @param pendingPage - 草稿页码。
   * @param approvedPage - 当前事实页码。
   * @param historyPage - 历史页码。
   * @param evolutionPage - 演化页码。
   * @param query - 分页前应用的关键词、来源、类别与历史状态筛选。
   * @returns 同一已提交快照的有界页面。
   */
  ownerOverview(filter: MemoryOwnerFilter, pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number, query: MemoryOwnerQuery = { text: '', source: 'all' }): MemoryOverview {
    return buildOwnerOverview({
      directory: this.directory, memories: this.memories, preferences: this.preferences.items,
      recent: this.bounded(this.recent.notes), embeddingFields: this.embeddingOverviewFields(),
      overlayUsage: row => this.usageTracker.overlayUsage(row),
      filter, pendingPage, approvedPage, historyPage, evolutionPage, query,
    })
  }

  /**
   * 只读核对长期账本完整性；重新读取文件，不修改、不修复、不写审计。
   * @param signal - 读取前后的取消信号；取消照常抛出，文件损坏则返回报告。
   * @returns 记录/草稿/演化数量、逐条可读问题与整体结论；读取失败也是报告而不是崩溃。
   */
  async verifyLedger(signal?: AbortSignal): Promise<MemoryLedgerReport> {
    signal?.throwIfAborted()
    let document: MemoryDocument
    try {
      document = await readDocument(this.memoryFile, parseMemories, emptyMemories)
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
   * 用户修改已有有效事实的置顶/重要度；与事实提交共用队列和锁顺序。
   * @param id - 当前事实版本，已忘记/失效版本不允许修改。
   * @param update - 明确排序变更；重要度0–100。
   * @param expected - 界面原元数据，null表示当时未设置，防止旧页覆盖。
   * @param signal - 入队及原子写入前取消。
   * @param view - 会话入口将修改限制在锁内仍对该会话可见的事实。
   * @returns 已落盘元数据；memories.json和来源保持原样。
   */
  async setOwnerPreference(
    id: MemoryId, update: MemoryPreferenceUpdate, expected: MemoryPreference | null, signal: AbortSignal, view?: MemoryView,
  ): Promise<MemoryPreference> {
    if (!validPreferenceUpdate(update)) throw new Error('memory: invalid preference update')
    if (update.importance !== undefined && (!Number.isInteger(update.importance) || update.importance < 0 || update.importance > 100)) {
      throw new Error('memory: invalid importance')
    }
    return this.serialize(() => withFileLock(this.memoryFile, () => withFileLock(this.preferencesFile, async () => {
      const prevMemories = this.memories
      const memories = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      const active = memoryValidity(memories), record = memories.records.find(item => item.id === id && active(item.id))
      if (record === undefined) throw new Error('memory: 事实已失效或不存在。')
      if (view !== undefined && !inScope(record.scope, this.resolve(view))) throw new Error('memory: 事实在此会话中不可见。')
      const document = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      const index = document.items.findIndex(item => item.factId === record.factId), current = document.items[index] ?? null
      if (!isDeepStrictEqual(current, expected)) throw new Error('memory: 排序设置已变化，请刷新后重试。')
      const next = {
        factId: record.factId,
        pinned: update.pinned ?? current?.pinned ?? false,
        importance: update.importance ?? current?.importance ?? 0,
        updatedAt: new Date().toISOString(),
      }
      const preferenceChanged = (current?.pinned ?? false) !== next.pinned || (current?.importance ?? 0) !== next.importance
      signal.throwIfAborted()
      if (index < 0) document.items.push(next); else document.items[index] = next
      await writeFileAtomic(this.preferencesFile, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.preferences = document; this.memories = memories
      if (preferenceChanged || hasBm25RelevantRecordChanges(prevMemories, memories)) {
        this.changed()
      } else {
        this.changedPreservingBm25(!isDeepStrictEqual(stripUsage(prevMemories), stripUsage(memories)))
      }
      if (preferenceChanged) this.onMemoryUpdated?.({ kind: 'preference' })
      return structuredClone(next)
    }, lockOptions(signal)), lockOptions(signal)), signal)
  }

  /** 准备一次精确预览；不写文件，不接受客户端来源/权限字段。
   * @param command - 人类编辑意图。
   * @param signal - 预览所属界面/插件生命周期，取消即销毁计划。
   * @param scopeOverlap - 官方成员关系查询，仅用于判断workspace与session是否共同生效；提交重验。
   * @returns Host保存的精确变更预览；十分钟内一次性提交。
   */
  prepareOwner(
    command: MemoryOwnerCommand, signal: AbortSignal, scopeOverlap?: (first: MemoryScope, second: MemoryScope) => boolean,
  ): MemoryOwnerPlan {
    return this.ownerPlanRegistry.prepare({
      memories: this.memories, command, signal,
      ...(scopeOverlap === undefined ? {} : { scopeOverlap }),
      effectiveUseCountOf: row => this.usageTracker.effectiveUseCountOf(row),
      effectiveLastUsedAtOf: row => this.usageTracker.effectiveLastUsedAtOf(row),
      resolveWorkspaceRoot: wsId => this.resolveWorkspaceRoot(wsId),
    })
  }

  /** 丢弃预览，取消不写入。
   * @param id - 本Host登记的计划身份。
   */
  cancelOwner(id: string): void { this.ownerPlanRegistry.cancel(id) }

  /** 消费精确预览；文件锁下拒绝任何陈旧快照和新增到期。
   * @param id - 本Host生成的一次性身份；不接受客户端确认标志。
   * @param signal - 等待提交与原子写入开始前取消。
   * @returns 实际动作结果；跨文件忘记先提交权威真源再更新近期文件。
   */
  async commitOwner(id: string, signal: AbortSignal): Promise<MemoryOwnerResult> {
    const { plan, combinedSignal, consume, check } = this.ownerPlanRegistry.beginCommit(id, signal)
    const planEventKind = plan.result.restored !== undefined
      ? 'undo' as const
      : plan.next.evolutions.length > plan.expected.evolutions.length ? 'correct' as const : undefined
    if (plan.result.forgotten === undefined) {
      const committed = await this.mutate((document) => {
        check(document)
        const next = mergeUsage(structuredClone(plan.next), document)
        this.usageTracker.applyDerivedUsageInPlace(next)
        Object.assign(document, next)
        const result = structuredClone(plan.result)
        if (result.write?.record !== undefined) {
          const merged = next.records.find(row => row.id === result.write?.record?.id)
          if (merged !== undefined) result.write.record = this.usageTracker.overlayUsage(merged)
        }
        return result
      }, combinedSignal, consume)
      if (planEventKind !== undefined) {
        const addedEvos = plan.next.evolutions.slice(plan.expected.evolutions.length)
        const ownerAffectedIds = [...new Set(addedEvos.flatMap(evo => evo.oldIds))]
        this.onMemoryChanged?.({ kind: planEventKind, ...(ownerAffectedIds.length > 0 ? { affectedIds: ownerAffectedIds } : {}) })
      }
      if ((plan.commandKind === 'remember' || plan.commandKind === 'changeScope') && committed.write?.state === 'active' && committed.write.duplicate !== true) {
        this.onMemoryUpdated?.({ kind: 'remember' })
      } else if (plan.commandKind === 'review' && (committed.decision?.approve.length ?? 0) > 0) {
        this.onMemoryUpdated?.({ kind: 'approve' })
      }
      return committed
    }
    return this.serialize(() => withFileLock(this.memoryFile, () => withFileLock(this.recentFile, async () => {
      const document = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      this.preferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      const recent = await readDocument(this.recentFile, parseRecent, emptyRecent)
      combinedSignal.throwIfAborted()
      check(document)
      const next = mergeUsage(structuredClone(plan.next), document)
      const forgottenIds = plan.result.forgotten
      if (forgottenIds === undefined) throw new Error('memory: missing forgotten ids')
      const { ids: affected } = forgetAffected(document, forgottenIds)
      const forgotten = document.records.filter(r => affected.has(r.id))
      recent.notes = filterRecentNotesForForgotten(recent.notes, affected, forgotten, next, (notes, mem) => this.bounded(notes, mem))
      await upgradeLegacyMemoryDocument(this.memoryFile, next)
      combinedSignal.throwIfAborted()
      consume()
      const diskHead = await readCommitHead(this.directory)
      const nextCommitSeq = computeNextCommitSeq(this.commitSeq, next, diskHead)
      this.usageTracker.applyDerivedUsageInPlace(next)
      await writeFileAtomic(this.memoryFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.memories = next
      for (const affectedId of affected) this.semanticIndex.invalidate(affectedId)
      this.purgeDerivedCards([...affected])
      try {
        await writeFileAtomic(this.recentFile, `${JSON.stringify(recent, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
        this.recent = recent
        await purgeMatchingCuesForRecords(this.cueBuffer, forgotten)
        const committedSeq = await appendOpLogAndSyncCards({
          directory: this.directory, instanceId: this.instanceId, records: next.records,
          changedCardIds: affected, workspaceAnchors: this.workspaceAnchors,
          opEntry: {
            commitSeq: nextCommitSeq, txId: `tx_${randomUUID().slice(0, 12)}`, op: 'FORGET',
            scopeKey: forgotten[0] ? scopeKeyOf(forgotten[0].scope) : 'global',
            recordIds: [...affected], replacesVersionIds: [], derivedFromVersionIds: [],
            summary: `全局忘记 ${String(affected.size)} 条记忆`,
          },
        })
        this.commitSeq = Math.max(this.commitSeq, committedSeq)
        this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
      } finally {
        this.changed()
        this.onMemoryChanged?.({ kind: 'forget', affectedIds: [...affected] })
      }
      return structuredClone(plan.result)
    }, lockOptions(combinedSignal)), lockOptions(combinedSignal)), combinedSignal)
  }

  /**
   * 会话记忆簿在当前可见范围内过滤和搜索，先过滤后分页，不刷使用统计也不暴露不可见范围。
   * @param view - Host 解析的当前会话/工作区身份。
   * @param filter - 范围种类筛选（all / global / workspace / session）。
   * @param pendingPage - 草稿页码。
   * @param approvedPage - 现役条目页码。
   * @param historyPage - 历史条目页码。
   * @param evolutionPage - 演化记录页码。
   * @param query - 正文查询词、来源与分类过滤。
   * @param signal - 过期结算前的取消信号。
   * @returns 当前会话可见范围内的有界只读页面。
   */
  async sessionOverview(
    view: MemoryView, filter: MemoryOwnerFilter,
    pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number,
    query: MemoryOwnerQuery = { text: '', source: 'all' }, signal?: AbortSignal,
  ): Promise<MemoryOverview> {
    validateOverviewParams(filter, [pendingPage, approvedPage, historyPage, evolutionPage], query, 'session')
    await this.settleExpirations(view, signal)
    const resolvedView = this.resolve(view)
    return buildSessionOverview({
      memories: this.memories, preferences: this.preferences.items, recent: this.recentNotes(resolvedView),
      embeddingFields: this.embeddingOverviewFields(), overlayUsage: row => this.usageTracker.overlayUsage(row),
      resolvedView, filter, pendingPage, approvedPage, historyPage, evolutionPage, query,
    })
  }

  /**
   * 删除单条近期要点；传入视图时要求该要点对当前会话可见（本会话创建或处于已共享状态）。
   * @param id - 待删除的近期要点身份。
   * @param signal - 等待和原子提交开始前的取消信号。
   * @param view - 可选的当前会话视图；owner 管理可省略。
   * @returns 是否找到并删除该要点。
   */
  async removeRecentNote(id: string, signal?: AbortSignal, view?: MemoryView): Promise<boolean> {
    if (typeof id !== 'string' || id.trim() === '') throw new Error('memory: invalid recent note id')
    return this.mutateRecent((document) => {
      const resolved = view === undefined ? undefined : this.resolve(view)
      const index = document.notes.findIndex(note => note.id === id)
      const target = index < 0 ? undefined : document.notes[index]
      if (target === undefined) return false
      if (resolved !== undefined && !isRecentNoteVisibleInView(target, resolved)) {
        throw new Error('memory: 近期要点不可见，无法删除。')
      }
      document.notes.splice(index, 1)
      return true
    }, signal)
  }

  /**
   * 撤回单条近期要点的跨会话共享，将其收敛回原产生会话（sharing = 'session'）。
   * @param id - 待撤回共享的近期要点身份。
   * @param signal - 等待和原子提交开始前的取消信号。
   * @param view - 可选的当前会话视图；任何当前可见此共享要点的会话或 owner 均可撤回跨会话共享。
   * @returns 更新后的近期要点副本。
   */
  async unshareRecentNote(id: string, signal?: AbortSignal, view?: MemoryView): Promise<RecentNote> {
    if (typeof id !== 'string' || id.trim() === '') throw new Error('memory: invalid recent note id')
    return this.mutateRecent((document) => {
      const resolved = view === undefined ? undefined : this.resolve(view)
      const target = document.notes.find(note => note.id === id)
      if (target === undefined) throw new Error('memory: 近期要点不存在或已被清理。')
      if (resolved !== undefined && !isRecentNoteVisibleInView(target, resolved)) {
        throw new Error('memory: 近期要点不可见，无法修改共享范围。')
      }
      target.sharing = 'session'
      return structuredClone(target)
    }, signal)
  }

  /** 提供仅可追加近期条目的能力，未来 Host 调用方不能借它读取记忆。
   * @returns 只能追加近期条目的冻结能力。
   */
  recentWriter(): RecentWriter {
    return Object.freeze({ append: (input: RecentNoteInput, signal?: AbortSignal) => this.appendRecent(input, signal) })
  }

  /** 持久保存调用方短条目；正文是否重复按每个读取 Session 判断。
   * @param input - 调用方准备并标注真实来源的候选值。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @param view - 可选的真实调用范围；正式工具在提交前重新检查引用可见性。
   * @param verifiedSourceText - 可信Host已核验的源全文，仅校验不落盘；直接用户输入以正文自身为源。
   * @param confirmed - 可信Host对本次正文、来源说明和分享范围取得明确许可。
   * @returns 已提交并受完整投影预算约束的要点。
   */
  async appendRecent(
    input: RecentNoteInput, signal?: AbortSignal, view?: MemoryView, verifiedSourceText?: string, confirmed = false,
  ): Promise<RecentNote> {
    refuseSecrets(verifiedSourceText ?? input.text)
    refuseSecrets(input.text); refuseSecrets(input.source.detail)
    boundedText(input.text, RECENT_HARD_BYTES, 'recent text')
    boundedText(input.source.detail, 1024, 'source detail')
    if (needsSensitiveConfirmation(input.text, input.source.detail) && !confirmed) throw new Error('memory: 敏感内容必须先取得用户确认。')
    const note: RecentNote = { ...structuredClone(input), id: randomUUID(), at: new Date().toISOString(), shadowedSeqs: [] }
    if (Buffer.byteLength(formatRecentContextText([note])) > this.maxBytes) {
      return Promise.reject(new Error('memory: recent note exceeds complete context byte limit'))
    }
    return this.mutateRecent((document) => {
      this.validateRecent(input, view, verifiedSourceText)
      document.notes.push(note)
      return note
    }, signal)
  }

  /**
   * 真实来源曾形成事实或正文复制已知事实时，必须显式保留依赖。
   * @param input - 待写近期条目；任意语义改写仍不能由规则完备识别。
   * @param view - 可选真实范围，提供时引用必须当前可见。
   * @param verifiedSourceText - 已核验的完整原话，不作为记忆字段保存。
   */
  validateRecent(input: RecentNoteInput, view?: MemoryView, verifiedSourceText?: string): void {
    validateRecentNote(this.memories, input, view === undefined ? undefined : this.resolve(view), verifiedSourceText)
  }

  private bounded(notes: readonly RecentNote[], memories = this.memories): RecentNote[] {
    return boundRecentNotes(notes, memories, this.maxItems, this.maxBytes)
  }

  /**
   * 为实时语音会话提供当前可见范围内的有界只读记忆摘要，按置顶、重要度与近期使用排序。
   * @param view - Host 解析的当前会话/工作区身份。
   * @param maxItems - 最多注入的条目数（默认 10）。
   * @param maxChars - 最多占用的字符预算（默认 1000）。
   * @returns 多行有界记忆列表；无有效条目时返回空字符串。
   */
  renderVoiceSummary(view: MemoryView, maxItems = 10, maxChars = 1000): string {
    return renderVoiceSummaryFromRecords(this.listApproved(view), this.preferences.items, maxItems, maxChars)
  }

  /** 每次同步投影检查授权分享、本会话可见来源与长期失效关系。
   * @param sessionId - 官方 Session 身份，不以目录或 Agent 名代替。
   * @param visible - 当前会话表面仍可见的来源序号，用于正文去重。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @param maxBytes - 可选的最大 UTF-8 字节预算；超出时按最旧条目先行裁剪。
   * @returns 有界的字面XML包装文本，空集合为空字符串。
   */
  renderRecent(
    sessionId: SessionId, visible: ReadonlySet<number>, view: MemoryView = { sessionId },
    maxBytes?: number, options?: { readonly excludeDomains?: readonly MemoryDomain[] },
  ): string {
    const { byId, isValid } = this.recallEngine.getLiveIndex(this.memories)
    return renderRecentContext({
      boundedNotes: this.bounded(this.recent.notes),
      getActiveRecord: (id) => { const row = byId.get(id); return row !== undefined && isValid(id) ? row : undefined },
      sessionId, visible, view,
      ...(maxBytes === undefined ? {} : { maxBytes }),
      ...(options?.excludeDomains === undefined ? {} : { excludeDomains: options.excludeDomains }),
    })
  }

  private listEffectiveInView(resolvedView: MemoryView): {
    readonly records: MemoryRecord[]
    readonly hasTemporalBounds: boolean
  } {
    const { isValid } = this.recallEngine.getLiveIndex(this.memories)
    const records: MemoryRecord[] = []
    let hasTemporalBounds = false
    for (const record of this.memories.records) {
      if (!isValid(record.id) || !inScope(record.scope, resolvedView)) continue
      if (record.validFrom !== undefined || record.validTo !== undefined) {
        hasTemporalBounds = true
      }
      records.push(record)
    }
    return { records, hasTemporalBounds }
  }

  private computeViewSlotAndDriftState(
    resolvedView: MemoryView,
    query?: string,
    precomputedApproved?: readonly MemoryRecord[],
  ): {
    readonly dirMtimeMemo: Map<string, number>
    readonly isCodeDrifted: (record: MemoryRecord) => boolean
    readonly activeSlotProfile: ActiveSlotProfile
    readonly slotProfileKey: string
    readonly codeDriftKey: string
  } {
    const dirMtimeMemo = new Map<string, number>()
    const driftMemo = new Map<MemoryId, boolean>()
    const isCodeDrifted = (record: MemoryRecord): boolean => {
      const cached = driftMemo.get(record.id)
      if (cached !== undefined) return cached
      const drifted = this.isRecordCodeDrifted(record, dirMtimeMemo)
      driftMemo.set(record.id, drifted)
      return drifted
    }
    const approved = precomputedApproved ?? this.listEffectiveInView(resolvedView).records
    const driftedIds: string[] = []
    const nonDriftedWorkspaceRecords: MemoryRecord[] = []
    for (const record of approved) {
      if (isCodeDrifted(record)) {
        driftedIds.push(record.id)
      } else if (record.scope.kind === 'workspace') {
        nonDriftedWorkspaceRecords.push(record)
      }
    }
    const wsRoot = resolvedView.workspaceId === undefined ? undefined : this.resolveWorkspaceRoot(resolvedView.workspaceId)
    const activeSlotProfile = resolveActiveSlotProfile({
      ...(query === undefined ? {} : { query }),
      ...(wsRoot === undefined ? {} : { workspaceRoot: wsRoot, manifestCache: this.manifestCache }),
      workspaceRecords: nonDriftedWorkspaceRecords,
    })
    const slotProfileKey = formatActiveSlotProfileKey(activeSlotProfile)
    const codeDriftKey = `${String(this.livenessVersion)}|${wsRoot ?? ''}|${driftedIds.join(',')}`
    return { dirMtimeMemo, isCodeDrifted, activeSlotProfile, slotProfileKey, codeDriftKey }
  }

  /**
   * 为新会话或压缩后的会话折叠不在当前可见窗口内的核心长期记忆（pinned + 工作区约定 + Top-5 核心用户事实 + Top-3 共同经历 + Top-2 AI 背景）。
   * 若同会话的所有相关来源均仍在 visible 窗口中则返回空串，不改变既有短要点输出与快照。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param view - 当前工作区与会话可见视角。
   * @param maxBytes - 可选的最大 UTF-8 字节预算。
   * @param options - 可选查询上下文（供 Turn-1 语言槽防火墙过滤与当前技术栈冲突的核心条目）。
   * @returns 有界的核心长期记忆上下文块，或无跨窗口核心条时返回空字符串。
   */
  renderCoreContext(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes?: number,
    options?: { readonly query?: string },
  ): string {
    const resolvedView = this.resolve(view)
    const { records: approvedRecords } = this.listEffectiveInView(resolvedView)
    const { isCodeDrifted, activeSlotProfile } = this.computeViewSlotAndDriftState(
      resolvedView,
      options?.query,
      approvedRecords,
    )
    return this.renderCoreContextInternal(sessionId, visible, resolvedView, maxBytes, {
      approvedRecords,
      isCodeDrifted,
      activeSlotProfile,
    }).text
  }

  private renderCoreContextInternal(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes?: number,
    precomputed?: {
      readonly approvedRecords?: readonly MemoryRecord[]
      readonly isCodeDrifted?: (record: MemoryRecord) => boolean
      readonly activeSlotProfile?: ActiveSlotProfile
    },
  ): { readonly text: string; readonly ids: ReadonlySet<MemoryId> } {
    return renderCoreContextFromRecords({
      approvedRecords: precomputed?.approvedRecords ?? this.listEffectiveInView(view).records,
      preferences: this.preferences.items,
      maxBytesCap: this.maxBytes,
      sessionId,
      visible,
      utilityScoreOf: id => this.usageTracker.utilityScoreOf(id),
      ...(precomputed?.isCodeDrifted === undefined ? {} : { isCodeDrifted: precomputed.isCodeDrifted }),
      ...(precomputed?.activeSlotProfile === undefined ? {} : { activeSlotProfile: precomputed.activeSlotProfile }),
      ...(maxBytes === undefined ? {} : { maxBytes }),
    })
  }

  /**
   * 仅基于本机内存 BM25 缓存为当前轮用户输入做低延迟、零网络的 Top-K 长期记忆预召回。
   * 自动跳过已失效、仍在当前可见对话窗口内、已在 `<core_memory>` 中注入、代码已漂移以及被语言槽/双舱策略抑制的条目。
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
    sessionId: SessionId, visible: ReadonlySet<number>, query: string, view: MemoryView = { sessionId },
    excludeIds: ReadonlySet<MemoryId> = new Set(), maxBytes?: number, limit = 5, excludeTexts?: ReadonlySet<string>,
  ): string {
    const resolvedView = this.resolve(view)
    const nowMs = Date.now()
    const { records, hasTemporalBounds } = this.listEffectiveInView(resolvedView)
    const effective = hasTemporalBounds ? records.filter(item => isRecordValidAtTime(item, nowMs)) : records
    const { isCodeDrifted, activeSlotProfile } = this.computeViewSlotAndDriftState(resolvedView, query, effective)
    return this.renderRelevantContextInternal({
      sessionId, visible, query, resolvedView, excludeIds,
      ...(maxBytes === undefined ? {} : { maxBytes }),
      limit,
      ...(excludeTexts === undefined ? {} : { excludeTexts }),
      effective, nowMs, isCodeDrifted, activeSlotProfile,
    })
  }

  private renderRelevantContextInternal(params: {
    readonly sessionId: SessionId
    readonly visible: ReadonlySet<number>
    readonly query: string
    readonly resolvedView: MemoryView
    readonly excludeIds: ReadonlySet<MemoryId>
    readonly maxBytes?: number
    readonly limit: number
    readonly excludeTexts?: ReadonlySet<string>
    readonly effective: readonly MemoryRecord[]
    readonly nowMs: number
    readonly isCodeDrifted: (record: MemoryRecord) => boolean
    readonly activeSlotProfile: ActiveSlotProfile
  }): string {
    const {
      sessionId, visible, query, resolvedView, excludeIds, maxBytes, limit, excludeTexts,
      effective, nowMs, isCodeDrifted, activeSlotProfile,
    } = params
    const turnCompartment = classifyTurnCompartment(query, { hasWorkspace: resolvedView.workspaceId !== undefined })
    return this.recallEngine.renderRelevantContext({
      memories: this.memories, preferencesDoc: this.preferences,
      contentGeneration: this.contentGeneration, prefsGeneration: this.prefsGeneration,
      maxBytesCap: this.maxBytes, sessionId, visible, query, resolvedView,
      excludeIds, ...(maxBytes === undefined ? {} : { maxBytes }), limit,
      ...(excludeTexts === undefined ? {} : { excludeTexts }),
      usageTracker: this.usageTracker, runtimeDb: this.runtimeDb,
      isCodeDrifted, activeSlotProfile, turnCompartment,
      effective, nowMs,
    })
  }

  private renderStableContextInternal(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes = this.maxBytes,
    options?: { readonly query?: string },
    precomputed?: {
      readonly approvedRecords: readonly MemoryRecord[]
      readonly isCodeDrifted: (record: MemoryRecord) => boolean
      readonly activeSlotProfile: ActiveSlotProfile
      readonly slotProfileKey: string
      readonly codeDriftKey: string
    },
  ): { readonly text: string; readonly coreIds: ReadonlySet<MemoryId> } {
    const resolvedView = this.resolve(view)
    const approvedRecords = precomputed?.approvedRecords ?? this.listEffectiveInView(resolvedView).records
    const { isCodeDrifted, activeSlotProfile, slotProfileKey, codeDriftKey } = precomputed ?? this.computeViewSlotAndDriftState(
      resolvedView,
      options?.query,
      approvedRecords,
    )
    return this.recallEngine.renderStableContextCached({
      memories: this.memories, recent: this.recent,
      stableContextGeneration: this.stableContextGeneration, prefsGeneration: this.prefsGeneration,
      sessionId, visible, resolvedView, maxBytes,
      slotProfileKey, codeDriftKey,
      renderCore: budget => this.renderCoreContextInternal(sessionId, visible, resolvedView, budget, {
        approvedRecords, isCodeDrifted, activeSlotProfile,
      }),
      renderRecent: budget => this.renderRecent(sessionId, visible, resolvedView, budget),
    })
  }

  /**
   * 渲染稳定态会话记忆上下文（仅 `<recent_memory>` 与 `<core_memory>`），不随每轮用户输入变化，以保持 `runtime-context` KV-Cache 前缀稳定。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param view - 当前工作区与会话可见视角。
   * @param maxBytes - 可选的总 UTF-8 字节预算，默认使用 `this.maxBytes`。
   * @param options - 可选首轮查询上下文（供语言槽防火墙过滤冲突技术栈核心记忆）。
   * @returns 稳定态上下文块，无内容时返回空字符串。
   */
  renderStableContext(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes = this.maxBytes,
    options?: { readonly query?: string },
  ): string {
    return this.renderStableContextInternal(sessionId, visible, view, maxBytes, options).text
  }

  /**
   * 计算带结构拆分信息的稳定态上下文快照（供根会话 KV-Cache 冻结 `<core_memory>` 并记录已投影 ID 与摘要）。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param view - 当前工作区与会话可见视角。
   * @param maxBytes - 可选的总 UTF-8 字节预算。
   * @param options - 可选首轮查询上下文（供 Turn-1 语言槽防火墙筛选活跃技术栈核心条目）。
   * @returns 包含拆分后 `<recent_memory>`、`<core_memory>` 与命中 ID/摘要的快照对象。
   */
  renderStableContextSnapshot(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes = this.maxBytes,
    options?: { readonly query?: string },
  ): {
    readonly text: string
    readonly recentText: string
    readonly coreText: string
    readonly coreIds: ReadonlySet<MemoryId>
    readonly coreSnippets: ReadonlyMap<MemoryId, string>
  } {
    if (maxBytes <= 0) return { text: '', recentText: '', coreText: '', coreIds: new Set(), coreSnippets: new Map() }
    const resolvedView = this.resolve(view)
    const { records: approvedRecords } = this.listEffectiveInView(resolvedView)
    const { isCodeDrifted, activeSlotProfile, slotProfileKey, codeDriftKey } = this.computeViewSlotAndDriftState(
      resolvedView,
      options?.query,
      approvedRecords,
    )
    return this.recallEngine.renderStableContextSnapshotCached({
      memories: this.memories, recent: this.recent,
      stableContextGeneration: this.stableContextGeneration, prefsGeneration: this.prefsGeneration,
      sessionId, visible, resolvedView, maxBytes,
      slotProfileKey, codeDriftKey,
      renderCore: budget => this.renderCoreContextInternal(sessionId, visible, resolvedView, budget, {
        approvedRecords, isCodeDrifted, activeSlotProfile,
      }),
      renderRecent: budget => this.renderRecent(sessionId, visible, resolvedView, budget),
    })
  }

  /**
   * 根会话冻结期渲染：保持先前捕获的 `<core_memory>` 字节完全不变（保住前缀 KV-Cache），
   * 仅把剩余预算动态分配给 `<recent_memory>`；若配置缩小 `maxBytes` 导致冻结文本超限则安全重算。
   */
  renderStableWithFrozenCore(
    sessionId: SessionId, visible: ReadonlySet<number>, view: MemoryView = { sessionId },
    frozenCoreText: string, maxBytes = this.maxBytes,
  ): string {
    if (maxBytes <= 0) return ''
    const resolvedView = this.resolve(view)
    return this.recallEngine.renderStableWithFrozenCoreCached({
      memories: this.memories, recent: this.recent,
      stableContextGeneration: this.stableContextGeneration, prefsGeneration: this.prefsGeneration,
      sessionId, visible, resolvedView, frozenCoreText, maxBytes,
      renderRecent: budget => this.renderRecent(sessionId, visible, resolvedView, budget),
      renderFallbackStable: budget => this.renderStableContextInternal(sessionId, visible, resolvedView, budget).text,
    })
  }

  /**
   * 查找被 `correct` / `moveOrPromote` 等演化链路替代后的当前有效最新条目 ID 与正文摘要
   *（支持 `B -> B2 -> B3` 链式更正，供根会话 `<memory_invalidation>` 持续反映实时最新值）。
   */
  findActiveReplacement(
    oldId: MemoryId,
    view?: MemoryView,
  ): { readonly id: MemoryId; readonly snippet: string; readonly truncated: boolean } | undefined {
    const resolvedView = view === undefined ? undefined : this.resolve(view)
    const { byId, isValid } = this.recallEngine.getLiveIndex(this.memories)
    return findActiveReplacementInRecords({
      records: this.memories.records, byId, isValid, oldId,
      ...(resolvedView === undefined ? {} : { resolvedView }),
    })
  }

  /**
   * 列出当前应纳入 `<core_memory>` 的有效核心条目摘要（供冻结期以轻量 `<memory_update>` 增量通知中途新增偏好，不击穿前缀缓存）。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param view - 当前工作区与会话可见视角。
   * @param maxBytes - 可选的总 UTF-8 字节预算。
   * @param options - 可选查询上下文（供语言槽防火墙筛选匹配当前技术栈的候选条目）。
   * @returns 活跃核心记忆候选摘要列表。
   */
  listActiveCoreCandidates(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes = this.maxBytes,
    options?: { readonly query?: string },
  ): readonly { readonly id: MemoryId; readonly category: MemoryCategory; readonly scope: MemoryScope['kind']; readonly text: string; readonly truncated: boolean }[] {
    if (maxBytes <= 0) return []
    const resolvedView = this.resolve(view)
    const { records: approvedRecords } = this.listEffectiveInView(resolvedView)
    const { isCodeDrifted, activeSlotProfile, slotProfileKey, codeDriftKey } = this.computeViewSlotAndDriftState(
      resolvedView,
      options?.query,
      approvedRecords,
    )
    // 与 renderStableContextSnapshot 采用完全一致的 <recent_memory> 剩余预算分配，防止首轮因预算口径差异误发 <memory_update>。
    return this.recallEngine.listActiveCoreCandidatesCached({
      memories: this.memories, recent: this.recent,
      stableContextGeneration: this.stableContextGeneration, prefsGeneration: this.prefsGeneration,
      sessionId, visible, resolvedView, maxBytes,
      slotProfileKey, codeDriftKey,
      renderCore: budget => this.renderCoreContextInternal(sessionId, visible, resolvedView, budget, {
        approvedRecords, isCodeDrifted, activeSlotProfile,
      }),
      renderRecent: budget => this.renderRecent(sessionId, visible, resolvedView, budget),
    })
  }

  /**
   * 渲染单轮易变预召回上下文（仅 `<recalled_memory>`），自动排除当前稳定态 `<core_memory>` 已注入的条目 ID。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param query - 当前轮最新真实用户输入；空串或过短时不触发预召回。
   * @param view - 当前工作区与会话可见视角。
   * @param maxBytes - 可选的 `<recalled_memory>` 最大 UTF-8 字节预算。
   * @param limit - 最多返回的预召回条数，默认 3 条。
   * @param stableMaxBytes - 用于计算 `<core_memory>` 排除集合的稳定态字节预算，默认使用 `this.maxBytes`。
   * @returns 有界的 `<recalled_memory>` 上下文块；无高置信命中时返回空字符串。
   */
  renderRecalledContext(
    sessionId: SessionId, visible: ReadonlySet<number>, query: string, view: MemoryView = { sessionId },
    maxBytes?: number, limit = 3, stableMaxBytes = this.maxBytes,
  ): string {
    if (query.trim().length < 2) return ''
    const resolvedView = this.resolve(view)
    const nowMs = Date.now()
    const { records: approvedRecords, hasTemporalBounds } = this.listEffectiveInView(resolvedView)
    const effective = hasTemporalBounds ? approvedRecords.filter(item => isRecordValidAtTime(item, nowMs)) : approvedRecords
    const slotAndDrift = this.computeViewSlotAndDriftState(resolvedView, query, effective)
    const { coreIds } = this.renderStableContextInternal(
      sessionId,
      visible,
      resolvedView,
      stableMaxBytes,
      { query },
      { approvedRecords, ...slotAndDrift },
    )
    return this.renderRelevantContextInternal({
      sessionId,
      visible,
      query,
      resolvedView,
      excludeIds: coreIds,
      ...(maxBytes === undefined ? {} : { maxBytes }),
      limit,
      effective,
      nowMs,
      isCodeDrifted: slotAndDrift.isCodeDrifted,
      activeSlotProfile: slotAndDrift.activeSlotProfile,
    })
  }

  /**
   * 构建当前视图下活跃长期记忆的第三层确定性主题目录（供工具浏览与健康面板共用）。
   * @param view - 可选当前会话/工作区视图；省略时仅汇总 global 活跃记忆。
   * @param coreIds - 可选已在 `<core_memory>` 中展开的记忆 ID 集合。
   * @returns 按确定性顺序排列的主题桶汇总列表。
   */
  listTopicDirectory(view?: MemoryView, coreIds?: ReadonlySet<MemoryId>): readonly MemoryTopicBucketSummary[] {
    return buildMemoryTopicDirectory({
      approvedRecords: this.listApproved(view),
      ...(coreIds === undefined ? {} : { coreIds }),
    })
  }

  /**
   * 执行 0-Token 确定性记忆健康与抗腐化审计，返回重复聚类、潜在冲突、待复核项、衰减候选项与第三层主题目录。
   * 全程只读无副作用；传入 `view` 时仅审计当前可见范围，省略时审计全库（owner 视角）。
   * @param view - 可选当前会话/工作区视图。
   * @param nowMs - 可选基准时间戳（毫秒），默认取系统当前时间。
   * @returns 结构化的记忆健康审计报告。
   */
  inspectHealth(view?: MemoryView, nowMs = Date.now()): MemoryHealthReport {
    const resolvedView = view === undefined ? undefined : this.resolve(view)
    const liveIndex = this.recallEngine.getLiveIndex(this.memories)
    const rawScopedRecords = resolvedView === undefined
      ? this.memories.records
      : this.memories.records.filter(r => inScope(r.scope, resolvedView))
    const scopedRecords = rawScopedRecords.map(r => (liveIndex.isValid(r.id) ? this.usageTracker.overlayUsage(r) : r))
    const activeRecords = scopedRecords.filter(r => liveIndex.isValid(r.id))
    const dirMtimeMemo = new Map<string, number>()
    const findCodeDriftedPaths = (record: MemoryRecord): readonly string[] | undefined => {
      if (record.scope.kind !== 'workspace') return undefined
      const wsRoot = this.resolveWorkspaceRoot(record.scope.workspaceId)
      if (wsRoot === undefined) return undefined
      const status = this.livenessChecker.checkRecord(record, wsRoot, nowMs, dirMtimeMemo)
      return status.state === 'drifted' ? status.missingPaths : undefined
    }
    const isCodeDrifted = (record: MemoryRecord): boolean => findCodeDriftedPaths(record) !== undefined
    const wsRoot = resolvedView?.workspaceId === undefined ? undefined : this.resolveWorkspaceRoot(resolvedView.workspaceId)
    const activeSlotProfile = resolvedView?.workspaceId === undefined
      ? undefined
      : resolveActiveSlotProfile({
        ...(wsRoot === undefined ? {} : { workspaceRoot: wsRoot, manifestCache: this.manifestCache }),
        workspaceRecords: activeRecords.filter(r => r.scope.kind === 'workspace' && !isCodeDrifted(r)),
      })
    const { ids: coreIds } = renderCoreContextFromRecords({
      approvedRecords: activeRecords,
      preferences: this.preferences.items,
      maxBytesCap: this.maxBytes,
      sessionId: resolvedView?.sessionId ?? SessionId('owner-health-audit'),
      visible: new Set<number>(),
      now: nowMs,
      utilityScoreOf: id => this.usageTracker.utilityScoreOf(id),
      isCodeDrifted,
      ...(activeSlotProfile === undefined ? {} : { activeSlotProfile }),
    })
    const topicBuckets = buildMemoryTopicDirectory({
      approvedRecords: activeRecords,
      coreIds,
    })
    const baseReport = inspectMemoryHealth({
      records: scopedRecords,
      preferences: this.preferences.items,
      isValid: liveIndex.isValid,
      coreIds,
      topicBuckets,
      nowMs,
      findCodeDriftedPaths,
    })
    const flakyProcedures = this.usageTracker.listLowReliabilityProceduralItems(activeRecords)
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
   * 执行 Auto-Dream 2.0 睡眠期/手动安全维护：基于实时健康审计的重复聚类，100% 幂等地暂存人工可审阅合并草稿，
   * 绝不静默删除或覆写任何已有用户记忆。
   * @param options - 可选视图范围、取消信号与单次草稿上限。
   * @returns 健康报告、本次新暂存合并草稿回执与幂等跳过计数。
   */
  async runDreamHygiene(options?: {
    readonly view?: MemoryView
    readonly signal?: AbortSignal
    readonly maxDrafts?: number
    readonly beforeCommit?: () => void
  }): Promise<MemoryDreamHygieneResult> {
    const resolvedView = options?.view === undefined ? undefined : this.resolve(options.view)
    const effectiveSignal = options?.signal ?? new AbortController().signal
    await this.syncIfStaleOnDisk({ readOnly: true }).catch(() => false)
    return runDreamHygieneStaging({
      sink: {
        inspectHealth: () => this.inspectHealth(resolvedView),
        listPendingDrafts: () => (
          resolvedView === undefined
            ? this.memories.drafts
            : this.memories.drafts.filter(d => d.scope === undefined || inScope(d.scope, resolvedView))
        ),
        getRecord: id => this.get(id, resolvedView),
        listLowReliabilityProceduralIds: () => {
          const visibleRecords = resolvedView === undefined
            ? this.memories.records
            : this.listApproved(resolvedView)
          return this.usageTracker.listLowReliabilityProceduralIds(visibleRecords)
        },
        stageMergeDraft: async (proposal, signal) => {
          refuseSecrets(proposal.text)
          refuseSecrets(proposal.source.detail)
          boundedText(proposal.text, 4096, 'memory text')
          boundedText(proposal.source.detail, 1024, 'source detail')
          return this.mutate((document) => {
            const beforeCount = document.drafts.length
            const staged = applyProposeInDocument({
              document,
              input: proposal,
              ...(resolvedView === undefined ? {} : { resolvedView }),
              draftReason: 'dream-hygiene',
            })
            return document.drafts.length > beforeCount ? staged : undefined
          }, signal, options?.beforeCommit)
        },
      },
      signal: effectiveSignal,
      ...(options?.maxDrafts === undefined ? {} : { maxDrafts: options.maxDrafts }),
      ...(resolvedView === undefined ? {} : { sessionId: resolvedView.sessionId }),
    })
  }

  /**
   * 异步渲染单轮 `<recalled_memory>` 并返回实际纳入的记忆 ID 列表（供 MemoHarness 在线反馈闭环校准）。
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
   * @param options - 可选异步召回行为开关（如已做过入口磁盘同步时传入 `skipSyncProbe: true`）。
   * @returns 有界的 `<recalled_memory>` 文本块与实际命中的记忆 ID 列表。
   */
  async renderRecalledContextAsyncDetailed(
    sessionId: SessionId, visible: ReadonlySet<number>, query: string, view: MemoryView = { sessionId },
    maxBytes?: number, limit = 3, stableMaxBytes = this.maxBytes, signal?: AbortSignal,
    excludeTexts?: ReadonlySet<string>, overrideExcludeIds?: ReadonlySet<MemoryId>,
    options?: { readonly skipSyncProbe?: boolean },
  ): Promise<{ readonly text: string; readonly ids: readonly MemoryId[] }> {
    const resolvedView = this.resolve(view)
    const nowMs = Date.now()
    const { records: approvedRecords, hasTemporalBounds } = this.listEffectiveInView(resolvedView)
    const effective = hasTemporalBounds ? approvedRecords.filter(item => isRecordValidAtTime(item, nowMs)) : approvedRecords
    const slotAndDrift = this.computeViewSlotAndDriftState(resolvedView, query, effective)
    const { isCodeDrifted, activeSlotProfile } = slotAndDrift
    const turnCompartment = classifyTurnCompartment(query, { hasWorkspace: resolvedView.workspaceId !== undefined })
    const coreIds = overrideExcludeIds ?? this.renderStableContextInternal(
      sessionId,
      visible,
      resolvedView,
      stableMaxBytes,
      { query },
      { approvedRecords, ...slotAndDrift },
    ).coreIds
    return this.recallEngine.renderRecalledContextAsyncDetailed({
      sessionId, visible, query, view: resolvedView,
      ...(maxBytes === undefined ? {} : { maxBytes }),
      maxBytesCap: this.maxBytes, limit,
      ...(signal === undefined ? {} : { signal }),
      ...(excludeTexts === undefined ? {} : { excludeTexts }),
      coreIds,
      embeddingMode: this.resolveEmbeddingFn().mode,
      preferences: this.preferences.items,
      usageTracker: this.usageTracker,
      isCodeDrifted,
      activeSlotProfile,
      turnCompartment,
      renderLexicalFallback: (cleaned, excluded) =>
        this.recallEngine.renderRelevantContextDetailed({
          memories: this.memories, preferencesDoc: this.preferences,
          contentGeneration: this.contentGeneration, prefsGeneration: this.prefsGeneration,
          maxBytesCap: this.maxBytes, sessionId, visible, query: cleaned, resolvedView,
          excludeIds: excluded, ...(maxBytes === undefined ? {} : { maxBytes }), limit,
          ...(excludeTexts === undefined ? {} : { excludeTexts }),
          usageTracker: this.usageTracker, runtimeDb: this.runtimeDb,
          isCodeDrifted, activeSlotProfile, turnCompartment,
          effective, nowMs,
        }),
      recallReadOnly: (cleaned, candidateLimit, combinedSignal) =>
        this.recallDetailed(cleaned, resolvedView, undefined, candidateLimit, combinedSignal, {
          readOnly: true,
          ...(options?.skipSyncProbe === true ? { skipSyncProbe: true } : {}),
        }),
    })
  }

  /**
   * 异步渲染单轮 `<recalled_memory>`；当已配置词向量路由时优先复用只读混合语义召回（受短超时保护），未配置或超时时平滑降级为纯本地 BM25。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param query - 当前轮最新真实用户输入。
   * @param view - 当前工作区与会话可见视角。
   * @param maxBytes - 可选的 `<recalled_memory>` 最大 UTF-8 字节预算。
   * @param limit - 最多返回的预召回条数，默认 3 条。
   * @param stableMaxBytes - 用于计算 `<core_memory>` 排除集合的稳定态字节预算。
   * @param signal - 取消信号。
   * @param excludeTexts - 可选的近期已召回正文去重集合。
   * @returns 有界的 `<recalled_memory>` 上下文块；无高置信命中时返回空字符串。
   */
  async renderRecalledContextAsync(
    sessionId: SessionId, visible: ReadonlySet<number>, query: string, view: MemoryView = { sessionId },
    maxBytes?: number, limit = 3, stableMaxBytes = this.maxBytes, signal?: AbortSignal,
    excludeTexts?: ReadonlySet<string>, overrideExcludeIds?: ReadonlySet<MemoryId>,
  ): Promise<string> {
    const detailed = await this.renderRecalledContextAsyncDetailed(
      sessionId, visible, query, view, maxBytes, limit, stableMaxBytes, signal, excludeTexts, overrideExcludeIds,
    )
    return detailed.text
  }

  /**
   * 组合单轮上下文注入内容，按总字节预算依次注入 `<recent_memory>`、`<core_memory>` 与按当前用户输入纯本地预召回的 `<recalled_memory>`。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param view - 当前工作区与会话可见视角。
   * @param query - 当前轮最新用户输入；空串或过短时不触发预召回。
   * @param maxBytes - 可选的总 UTF-8 字节预算，默认使用 `this.maxBytes`。
   * @returns 合并后的上下文块，无内容时返回空字符串。
   */
  renderTurnContext(
    sessionId: SessionId, visible: ReadonlySet<number>, view: MemoryView = { sessionId }, query = '', maxBytes = this.maxBytes,
  ): string {
    return renderTurnContextWithBudget({
      query, maxBytes,
      renderStable: budget => this.renderStableContextInternal(sessionId, visible, view, budget),
      renderRecent: budget => this.renderRecent(sessionId, visible, view, budget),
      renderCore: budget => this.renderCoreContextInternal(sessionId, visible, view, budget),
      renderRelevant: (excludeIds, budget, limit) => this.renderRelevantContext(sessionId, visible, query, view, excludeIds, budget, limit),
    })
  }

  /** compaction 的实际表面替换完成后记录已有短要点来源，不生成摘要。
   * @param sessionId - 官方 Session 身份，不以目录或 Agent 名代替。
   * @param shadowed - 压缩真正覆盖的来源序号集合。
   */
  recordShadowed(sessionId: SessionId, shadowed: ReadonlySet<number>): Promise<void> {
    return this.mutateRecent((document) => {
      for (const note of document.notes) {
        if (note.source.sessionId === sessionId) {
          const hidden = note.source.seqs.filter(seq => shadowed.has(seq))
          note.shadowedSeqs = [...new Set([...note.shadowedSeqs, ...hidden])]
        }
      }
    })
  }

  /** turn/end 逐出失效/过界条目，先内存只读检查无待清理项时直接短路返回，不加双锁、不写盘、不提取事实或调用模型。 */
  pruneRecent(): Promise<void> {
    if (this.recent.notes.length === 0) return Promise.resolve()
    const retained = this.bounded(this.recent.notes, this.memories)
    if (retained.length === this.recent.notes.length && retained.every((note, idx) => note.id === this.recent.notes[idx]?.id)) {
      return Promise.resolve()
    }
    return this.mutateRecent(() => {})
  }

  /**
   * 0-Token 记录根会话真实用户消息或已核实 ASR 的情境线索至 cues.json。
   * @param sessionId - 根会话标识。
   * @param seq - 会话事件序号。
   * @param text - 真实用户文本。
   * @param signal - 可选取消信号。
   * @returns 入环线索副本或 undefined。
   */
  recordUserCue(sessionId: SessionId, seq: number, text: string, signal?: AbortSignal): Promise<MemoryCue | undefined> {
    return this.cueBuffer === undefined ? Promise.resolve(undefined) : this.cueBuffer.recordUserMessage(sessionId, seq, text, signal)
  }

  /**
   * 0-Token 记录桌宠自由聊等轻量对话中的用户情境线索至 cues.json。
   * @param payload - 桌宠标识、用户输入文本及可选会话上下文。
   * @param signal - 可选取消信号。
   * @returns 入环线索副本或 undefined。
   */
  recordEphemeralCue(payload: Parameters<CueBuffer['recordEphemeralCue']>[0], signal?: AbortSignal): Promise<MemoryCue | undefined> {
    return this.cueBuffer === undefined ? Promise.resolve(undefined) : this.cueBuffer.recordEphemeralCue(payload, signal)
  }

  /**
   * 0-Token 记录根会话共创工具调用的情境线索。
   * @param sessionId - 根会话标识。
   * @param seq - 事件序号。
   * @param toolName - 工具名称。
   * @param rawArgs - 原始参数。
   * @param signal - 可选取消信号。
   * @returns 入环线索副本或 undefined。
   */
  recordToolCue(
    sessionId: SessionId,
    seq: number,
    toolName: string,
    rawArgs: unknown,
    signal?: AbortSignal,
  ): Promise<MemoryCue | undefined> {
    if (this.cueBuffer === undefined) return Promise.resolve(undefined)
    return this.cueBuffer.recordToolCollaboration(sessionId, seq, toolName, rawArgs, signal)
  }

  /**
   * 记录压缩折叠事件序号对未巩固线索的覆盖状态。
   * @param sessionId - 根会话标识。
   * @param shadowedSeqs - 被压缩折叠的序号列表。
   * @param signal - 可选取消信号。
   */
  noteCompactionCueSummary(sessionId: SessionId, shadowedSeqs: readonly number[], signal?: AbortSignal): Promise<void> {
    return this.cueBuffer === undefined ? Promise.resolve() : this.cueBuffer.noteCompactionSummary(sessionId, shadowedSeqs, signal)
  }

  /**
   * 读取当前尚未巩固的线索副本。
   * @param sessionId - 可选目标会话过滤。
   * @returns 未巩固线索列表。
   */
  listUnconsolidatedCues(sessionId?: SessionId): MemoryCue[] {
    return this.cueBuffer?.listUnconsolidated(sessionId) ?? []
  }

  /**
   * 检查指定会话与消息序号是否已被用户撤回或遗忘抑制。
   * @param sessionId - 目标会话标识。
   * @param seq - 消息事件序号。
   * @returns 已抑制时返回 true。
   */
  isCueSeqSuppressed(sessionId: string, seq: number): boolean {
    return this.cueBuffer?.isSeqSuppressed(sessionId, seq) ?? false
  }

  /**
   * 列出当前存在未巩固线索的桌宠虚拟会话标识（`avenlo-pet:<petId>`）。
   * @returns 待巩固桌宠虚拟会话标识列表。
   */
  listPendingPetSessionIds(): string[] {
    return this.cueBuffer?.listPendingPetSessionIds() ?? []
  }

  /**
   * 读取顶栏胶囊所需的未巩固线索统计与轻提示标记。
   * @param sessionId - 可选目标会话标识。
   * @returns 线索计数、提示标记与最近做梦日。
   */
  getCueStatus(sessionId?: string): MemoryCueStatus {
    return this.cueBuffer?.getStatus(sessionId) ?? { count: 0, shouldPrompt: false }
  }

  /**
   * 忽略当前会话（或全局）已累积线索的整理提示。
   * @param sessionId - 可选目标会话标识。
   * @param signal - 可选取消信号。
   */
  dismissCuePrompt(sessionId?: string, signal?: AbortSignal): Promise<void> {
    return this.cueBuffer === undefined ? Promise.resolve() : this.cueBuffer.dismissPrompt(sessionId, signal)
  }

  /**
   * 将指定线索标记为已完成巩固，并可选记录当日睡前做梦巩固标记。
   * @param cueIds - 已处理线索身份列表。
   * @param options - 可选会话清理与做梦日期。
   * @param signal - 可选取消信号。
   */
  markCuesConsolidated(
    cueIds: readonly string[],
    options?: { sessionId?: string; dreamDay?: string },
    signal?: AbortSignal,
  ): Promise<void> {
    return this.cueBuffer === undefined ? Promise.resolve() : this.cueBuffer.markConsolidated(cueIds, options, signal)
  }

  /**
   * 仅从已核准全局记忆及未巩固安全线索提取脱敏短摘，并计算最早失效时间戳，供上层定时刷新缓存。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @param options - 可选条数（安全钳制 1–12）与时间窗天数（安全钳制 1–30）。
   * @returns 脱敏短摘列表与最早过期/出窗时间戳（无界时为 `Number.POSITIVE_INFINITY`）。
   */
  getPetDigestSnapshot(now = Date.now(), options?: MemoryPetDigestOptions): {
    readonly items: readonly MemoryPetDigestItem[]
    readonly nextStaleAt: number
  } {
    return buildPetDigestSnapshot({
      approvedRecords: this.listApproved(), memories: this.memories, preferences: this.preferences.items,
      ...(this.cueBuffer === undefined ? {} : { unconsolidatedCues: this.cueBuffer.listUnconsolidated() }),
      now, ...(options === undefined ? {} : { options }),
    })
  }

  /**
   * 仅从已核准全局记忆及未巩固安全线索提取脱敏短摘（绝不回退会话范围或敏感事实）。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @param options - 可选条数（安全钳制 1–12）与时间窗天数（安全钳制 1–30）。
   * @returns 脱敏短摘列表。
   */
  getPetDigest(now = Date.now(), options?: MemoryPetDigestOptions): readonly MemoryPetDigestItem[] {
    return this.getPetDigestSnapshot(now, options).items
  }

  /** 获取当前实例已知的最新单调提交序列号（供 OCC/CAS 并发校验与子代理快照锚定）。 */
  getCommitSeq(): number { return this.commitSeq }

  /**
   * 后台非阻塞向量预热：仅在已配置 local/bailian/remote 嵌入且存在未缓存活跃条目时增量写入 `VectorCache`，
   * 让后续 `pre-step`（`readOnly: true`）只需嵌入 1 条查询即可命中本地缓存。
   */
  async warmVectorsAsync(signal?: AbortSignal, maxCards = 32): Promise<{ readonly warmed: number; readonly skipped: boolean }> {
    return this.recallEngine.warmVectorsAsync({
      resolved: this.resolveEmbeddingFn(),
      memories: () => this.memories,
      semanticIndex: this.semanticIndex,
      usageTracker: this.usageTracker,
      ...(signal === undefined ? {} : { signal }),
      maxCards,
    })
  }

  /** 访问可删重建的 SQLite 派生运行时内核（供巩固租约、模型别名索引与 2-hop 二分图使用）。 */
  getRuntimeDb(): MemoryRuntimeDb { return this.runtimeDb }

  /** 批量更新异步模型展开的双语别名/标签/摘要索引，立即同步 2-hop PPR 实体图边并刷新本地 BM25 词袋缓存。 */
  applyModelIndexEntries(entries: readonly MemoryIndexEntry[]): void {
    const nextRevision = this.recallEngine.applyModelIndexEntries(this.runtimeDb, this.memories, this.commitSeq, entries)
    if (nextRevision !== undefined) {
      this.lastModelIndexRevision = nextRevision
      this.contentGeneration += 1
    }
  }

  /**
   * 跨进程权威水位线检查（<0.1ms 只读检测 `commit-head.json`、`meta.commit_seq` 与 `model_index` 版本）：
   * 纳入 `this.serialize` 杜绝与本进程并发 `mutate()` 竞态覆写回陈旧快照；`readOnly: true` 时绝不触盘删除向量缓存。
   */
  async syncIfStaleOnDisk(options?: { readonly readOnly?: boolean }): Promise<boolean> {
    const readOnly = options?.readOnly === true
    const headProbe = await readCommitHead(this.directory)
    const dbSeqProbe = this.runtimeDb.tryGetMetaCommitSeq(!readOnly)
    const modelRevProbe = this.runtimeDb.tryGetModelIndexRevision(!readOnly)
    if (
      !(headProbe !== undefined && headProbe.commitSeq > this.commitSeq)
      && !(dbSeqProbe !== undefined && dbSeqProbe > this.lastMetaCommitSeq)
      && !(modelRevProbe !== undefined && modelRevProbe !== this.lastModelIndexRevision)
    ) {
      return false
    }
    return this.serialize(async () => {
      const outcome = await loadStaleDiskSyncSnapshot({
        directory: this.directory, memoryFile: this.memoryFile,
        preferencesFile: this.preferencesFile, recentFile: this.recentFile, readOnly,
        currentMemories: this.memories, commitSeq: this.commitSeq,
        lastMetaCommitSeq: this.lastMetaCommitSeq, lastModelIndexRevision: this.lastModelIndexRevision,
        runtimeDb: this.runtimeDb, semanticIndex: this.semanticIndex, usageTracker: this.usageTracker,
        reloadModelIndex: allowCreate => this.recallEngine.reloadModelIndexFromDb(this.runtimeDb, allowCreate),
        boundNotes: (notes, mem) => this.bounded(notes, mem),
        emptyMemories, emptyRecent,
      })
      if (!outcome.synced) return false
      const prevMemories = this.memories
      const prevPreferences = this.preferences
      if (outcome.memories !== undefined) this.memories = outcome.memories
      if (outcome.preferences !== undefined) this.preferences = outcome.preferences
      if (outcome.recent !== undefined) this.recent = outcome.recent
      this.commitSeq = outcome.commitSeq
      this.lastMetaCommitSeq = outcome.lastMetaCommitSeq
      this.lastModelIndexRevision = outcome.lastModelIndexRevision
      const bm25NeedsInvalidation = outcome.modelIndexChanged
        || (outcome.memories !== undefined && hasBm25RelevantRecordChanges(prevMemories, outcome.memories))
        || (outcome.preferences !== undefined && hasBm25RelevantPreferenceChanges(prevPreferences, outcome.preferences))
      if (bm25NeedsInvalidation) {
        this.changed()
      } else {
        this.changedPreservingBm25(true)
      }
      return true
    })
  }

  /**
   * 跨 60 天版本级前向因果闭包外科回滚（破解 `undoBlocked` 永久死锁）：
   * 仅从出错版本出发前向清理污染后代，多父节点良性子项标 `needs_reverify` 而非销毁，并从双时态历史恢复旧版本，
   * 100% 保留之后全部无关正常记忆。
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
    const outcome = await this.mutate(document => applyCausalRollbackInDocument({
      document, targetTxIdOrRecordId,
      ...(view === undefined ? {} : { resolvedView: this.resolve(view) }),
      anchorLabelForScope: scope => this.anchorLabelForScope(scope),
    }), signal, undefined, 'COMPENSATE')
    this.purgeDerivedCards([...outcome.contaminatedIds])
    if (outcome.restored.length > 0) this.runtimeDb.syncRecords(outcome.restored, this.commitSeq)
    this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
    this.onMemoryChanged?.({ kind: 'undo', affectedIds: [...outcome.contaminatedIds] })
    return outcome
  }

  /**
   * 一等原子挪窝/重新归类/一键升格全局（完整保留 `factId`、创建时间与演化审计链）。
   * @param id - 待迁移或更新的活跃记忆条目 ID。
   * @param update - 可选的目标作用域、业务域、子类型、主题、掌握态或正文变更。
   * @param view - 可选当前可见视图范围（传入时校验目标与新作用域可见性）。
   * @param signal - 等待和原子提交开始前的取消信号。
   * @param scopeOverlap - 可选官方成员关系重叠检查器（用于工作区与会话升格边界校验）。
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
    view?: MemoryView, signal?: AbortSignal, scopeOverlap?: (first: MemoryScope, second: MemoryScope) => boolean,
  ): Promise<MemoryRecord> {
    const updated = await this.mutate(document => applyMoveOrPromoteInDocument({
      document, id, update,
      ...(view === undefined ? {} : { resolvedView: this.resolve(view) }),
      ...(scopeOverlap === undefined ? {} : { scopeOverlap }),
      anchorLabelForScope: scope => this.anchorLabelForScope(scope),
      resolveWorkspaceRoot: wsId => this.resolveWorkspaceRoot(wsId),
    }), signal, undefined, 'MOVE')
    this.onMemoryChanged?.({ kind: 'correct', affectedIds: [id] })
    return updated
  }

  /**
   * 推进学习域 FSRS-6 复测状态（1=Again 2=Hard 3=Good 4=Easy）；
   * 仅当跨间隔成功复测 >=2 次且稳定性 >=21 天时才晋升 `mastered`。
   */
  async recordStudyReview(
    id: MemoryId, rating: 1 | 2 | 3 | 4, view?: MemoryView, signal?: AbortSignal,
  ): Promise<{ readonly record: MemoryRecord; readonly promotedToMastered: boolean }> {
    const rawRating: number = rating
    if (rawRating !== 1 && rawRating !== 2 && rawRating !== 3 && rawRating !== 4) {
      throw new Error('memory: rating 必须为 1(Again)、2(Hard)、3(Good) 或 4(Easy)。')
    }
    const out = await this.mutate(document => applyStudyReviewInDocument({
      document, id, rating,
      ...(view === undefined ? {} : { resolvedView: this.resolve(view) }),
    }), signal, undefined, 'REVIEW')
    this.onMemoryUpdated?.({ kind: 'remember' })
    return out
  }

  /** 按 FSRS-6 反向紧迫度（1 - R(t)）列出已到期或濒临遗忘的学习域错题/薄弱点；省略视图时覆盖全库活跃学习条目。 */
  listDueStudyReviews(view?: MemoryView, limit = 5, nowMs = Date.now()): { readonly record: MemoryRecord; readonly urgency: number }[] {
    if (view !== undefined) {
      return selectDueStudyReviews(this.listApproved(this.resolve(view)), limit, nowMs)
    }
    const active = memoryValidity(this.memories)
    const allActive = this.memories.records
      .filter(record => active(record.id))
      .map(record => this.usageTracker.overlayUsage(record))
    return selectDueStudyReviews(allActive, limit, nowMs)
  }

  /** 渲染独立学习域到期复习槽 `<study_review_due>`（仅在学习语境或显式查询时使用，不打扰编码心流）。 */
  renderDueStudyContext(view: MemoryView, limit = 3, nowMs = Date.now()): string {
    return formatDueStudyContext(this.listDueStudyReviews(view, limit, nowMs))
  }

  /** 扫描本地 `files/cards/*.md` 的外部编辑器修改（覆盖全部作用域活跃卡，返回只读 Diff 预览与 >50% 删改熔断标志）。 */
  async scanLocalCardEdits(): Promise<MemoryCardScanReport> {
    const active = memoryValidity(this.memories)
    return scanLocalCardEdits(this.directory, this.memories.records.filter(row => active(row.id)))
  }

  /** 受控提交经用户预览确认的本地卡片编辑（忽略越权头修改，强走服务端防误删熔断与 refuseSecrets）。 */
  async commitLocalCardEdits(
    diffs: readonly MemoryCardEditDiff[], signal?: AbortSignal, scopeOverlap?: (first: MemoryScope, second: MemoryScope) => boolean,
  ): Promise<{ readonly updated: number; readonly deleted: number; readonly skipped: number }> {
    return executeLocalCardEdits({
      memories: this.memories, diffs,
      forget: id => this.forget(id, signal),
      updateText: async (id, newText) => { await this.moveOrPromote(id, { text: newText }, undefined, signal, scopeOverlap) },
    })
  }

  /** 子代理向隔离提案箱追加候选（严禁直写主真源；返回是否真实落盘）。 */
  enqueueSubagentProposal(record: Omit<SubagentProposalRecord, 'status'>): boolean {
    return this.runtimeDb.enqueueSubagentProposal(record)
  }

  /** 列出主会话待结算的子代理提案。 */
  listPendingSubagentProposals(rootSessionId: string): SubagentProposalRecord[] {
    return this.runtimeDb.listPendingSubagentProposals(rootSessionId)
  }

  /** 忽略当前根会话全部待处理提案（标记为 rejected，不再打扰用户）。 */
  dismissSubagentProposals(rootSessionId: string): number {
    const pending = this.runtimeDb.listPendingSubagentProposals(rootSessionId)
    for (const row of pending) {
      this.runtimeDb.markSubagentProposalStatus(row.proposalId, 'rejected')
    }
    if (pending.length > 0) this.notifyRevision()
    return pending.length
  }

  /**
   * 主代理 Lead-Gate 确定性结算器（SWMR + multi-CaMeL + Abstain 矛盾弃权）：
   * - 规范/决策/全局/受外部污点污染提案绝不自动生效，统一转入 `drafts[]`；
   * - 两个子代理就同一槽位提出不同内容时强制 Abstain 并列送入草稿；
   * - 无冲突且来自可信子代理的低危工作区 `pitfall`/`reference` 直接以一等 `kind: 'subagent-proposal'` 落盘。
   */
  async settleSubagentProposals(
    rootSessionId: SessionId, view: MemoryView, signal?: AbortSignal,
  ): Promise<{ readonly committed: MemoryRecord[]; readonly drafts: MemoryDraft[]; readonly abstained: number }> {
    const prev = this.settleLocks.get(rootSessionId) ?? Promise.resolve()
    const run = prev.then(() => this.settleSubagentProposalsLocked(rootSessionId, view, signal))
    const cleanup = run.then(() => {}, () => {}).finally(() => {
      if (this.settleLocks.get(rootSessionId) === cleanup) this.settleLocks.delete(rootSessionId)
    })
    this.settleLocks.set(rootSessionId, cleanup)
    return run
  }

  private async settleSubagentProposalsLocked(
    rootSessionId: SessionId, view: MemoryView, signal?: AbortSignal,
  ): Promise<{ readonly committed: MemoryRecord[]; readonly drafts: MemoryDraft[]; readonly abstained: number }> {
    const resolvedView = this.resolve(view)
    const pending = this.runtimeDb.listPendingSubagentProposals(rootSessionId)
    if (pending.length === 0) return { committed: [], drafts: [], abstained: 0 }
    const plan = planSubagentSettlement(pending, rootSessionId, resolvedView)
    return executeSubagentSettlementPlan({
      plan,
      ...(signal === undefined ? {} : { signal }),
      proposeDraft: (entry, reasonOverride) => {
        const draftReason = reasonOverride ?? entry.draftReason
        return this.propose(entry.proposal, signal, resolvedView, entry.sourceText, false, undefined, {
          deferSensitiveConfirmation: true,
          ...(draftReason === undefined ? {} : { draftReason }),
        })
      },
      commitDirect: entry => this.remember(entry.proposal, resolvedView, signal, {
        approval: 'lead-gate', verifiedSourceText: entry.sourceText, baseCommitSeq: entry.baseCommitSeq,
      }),
      markStatus: (proposalId, status) => { this.runtimeDb.markSubagentProposalStatus(proposalId, status) },
    })
  }

  /**
   * 显式按需跨工作区只读检索（默认绝不在 `pre-step` 自动混搜，严防负迁移）：
   * 仅穿透其他工作区的非私密活跃条目，返回时附带来源工作区标识。
   */
  recallCrossWorkspace(
    query: string,
    view: MemoryView,
    limit = 5,
  ): { readonly record: MemoryRecord; readonly sourceWorkspaceId: string }[] {
    return rankCrossWorkspaceRecords({
      memories: this.memories, query, resolvedView: this.resolve(view),
      tokensFor: item => this.recallEngine.tokensFor(item), limit,
    })
  }

  /** 等待本实例已排队的写操作；业务调用的原始错误仍由其调用方处理。 */
  async idle(): Promise<void> {
    await Promise.allSettled([this.pending, this.cueBuffer?.idle() ?? Promise.resolve(), ...this.settleLocks.values()])
  }

  /** 关闭底层常驻 SQLite 派生向量缓存与运行时内核连接，立即释放进程句柄池与内存缓存。 */
  close(): void {
    this.ownerPlanRegistry.clearAll()
    this.cueBuffer?.close()
    this.recallEngine.clearAll()
    this.usageTracker.clear()
    this.livenessChecker.invalidate()
    this.manifestCache.invalidate()
    this.workspaceRoots.clear()
    this.semanticIndex.close()
    this.runtimeDb.close()
    closeRuntimeDb(this.directory)
  }
}

/** 官方产品组合显式传入写能力；不通过 Cordis 总线或模块单例寻找存储。
 * @param writer - 仅可追加近期条目的能力。
 * @param note - 有界短要点、来源与明确依赖。
 * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
 * @returns 原拥有者已提交的近期条目。
 */
export function writeRecent(writer: RecentWriter, note: RecentNoteInput, signal?: AbortSignal): Promise<RecentNote> {
  return writer.append(note, signal)
}
