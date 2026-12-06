/** 本地 JSON 真源；批准/失效关系在一个长期文件内提交，近期读取始终检查它。 */
import { copyFile, constants, readFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { MemoryPreference, MemoryPreferenceUpdate } from './types.ts'
import { emptyPreferences, parsePreferences, preferenceScore, type MemoryPreferencesDocument } from './preferences.ts'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { parseMemories, parseRecent, memoryId, readDocument } from './durable.ts'
import { createBM25ScoredIndex, prepareBM25Tokens, type WeightedToken } from './bm25.ts'
import { embedTextsDetailed, type EmbeddingConfig, type ResolvedMemoryEmbedding } from './embedding.ts'
import { SemanticIndex, type SemanticCandidate } from './semantic.ts'
import { CueBuffer } from './cues.ts'
import { memoryValidity, forgetAffected } from './validity.ts'
import { appendMemoryOpAndHead, readCommitHead, scopeKeyOf, type MemoryCommitHead, type MemoryOpEntry } from './ops-log.ts'
import { computeCardRelativePath, scanLocalCardEdits, syncMaterializedCards, type MemoryCardEditDiff, type MemoryCardScanReport, type WorkspaceAnchorIdentity } from './memory-cards.ts'
import { createRuntimeVectorCache, MemoryRuntimeDb, type SubagentProposalRecord } from './runtime-db.ts'
import { applyRetrievalFeedback, defaultMemoHarnessState, parseMemoHarnessState, type MemoHarnessState, type RetrievalFeedbackEvent } from './retrieval-harness.ts'
import { contentRevision, defaultScope, needsSensitiveConfirmation, refuseSecrets, visible as inScope } from './evolution.ts'
import type { MemoryDocument, RecentDocument } from './durable.ts'
import type { MemoryDraft, MemoryId, MemoryProposal, MemoryRecord, MemoryReview, MemoryDecision, ApprovalRecord, RecentNote, RecentNoteInput, MemoryLimits, MemoryRecallOutcome, RecentWriter, MemoryCategory, MemoryScope, MemoryView, MemoryWriteResult, MemoryRevertResult, MemoryEvolutionView, MemoryOwnerCommand, MemoryOwnerPlan, MemoryOwnerResult, MemoryOwnerFilter, MemoryOverview, MemoryOwnerQuery, MemoryLedgerReport, MemoryCue, MemoryCueStatus, MemoryPetDigestItem, MemoryPetDigestOptions, MemoryDomain, MemoryKind, MemoryMastery, MemoryIndexEntry } from './types.ts'
import {
  applyEvolution,
  boundedText,
  closureRootsOf,
  computeDraftEffectClosureHash,
  computeEbbinghausScore,
  hasExpiredActiveRecord,
  isSessionSource,
  ledgerIssues,
  requireFound,
  resolveEvolution,
  uniqueIds,
  validPreferenceUpdate,
  validateReferences,
} from './store-evolution.ts'
import {
  boundRecentNotes,
  buildActiveCoreCandidates,
  buildCoreSnippets,
  buildPetDigestSnapshot,
  buildStableContextCacheKey,
  computeStableContextParts,
  copies,
  findActiveReplacementInRecords,
  formatDueStudyContext,
  formatRecentContextText,
  rankAndFormatAsyncRecalledContext,
  renderCoreContextFromRecords,
  renderRecentContext,
  renderRelevantContextFromHits,
  renderStableWithFrozenCoreText,
  renderTurnContextWithBudget,
  renderVoiceSummaryFromRecords,
  sameSource,
  sanitizeRecallQuery,
  selectDueStudyReviews,
  validateRecentNote,
} from './store-context.ts'
import {
  buildConsolidationContext,
  buildEmbeddingOverviewFields,
  buildOwnerOverview,
  buildSessionOverview,
  buildVisibleEvolutions,
  computeMinExpiresAt,
  findAffectedDerivedForDraft,
  fuseCloudAndLexicalRecall,
  rankCrossWorkspaceRecords,
  rankLexicalAndPprSearch,
  sortApprovedByPriority,
  validateOverviewParams,
} from './store-overview.ts'
import {
  applyCausalRollbackInDocument,
  applyMoveOrPromoteInDocument,
  applyRememberInDocument,
  applyRevertWriteInDocument,
  applyStudyReviewInDocument,
  applyUndoInDocument,
  mergeUsage,
  newerIsoTimestamp,
  planSubagentSettlement,
  prepareOwnerCommandInDocument,
  semanticRevision,
  settleExpiredRecords,
  stripUsage,
} from './store-lifecycle.ts'
export { computeEbbinghausScore } from './store-evolution.ts'

/** 产品近期上限；配置只能下调，包含输出包装和元数据。 */
export const RECENT_HARD_BYTES = 4096
/** 近期投影完整结果的产品条数硬顶。 */
export const RECENT_HARD_ITEMS = 8
/** 视图级加权 BM25 索引有界 LRU 缓存最大条目数。 */
export const MAX_BM25_CACHE = 16

interface BM25CacheEntry {
  readonly docRef: MemoryDocument
  readonly prefsRef: MemoryPreferencesDocument
  readonly contentGeneration: number
  readonly prefsGeneration: number
  readonly activeCount: number
  readonly minExpiresAt: number
  readonly searchFn: (query: string) => MemoryId[]
  readonly scoredSearchFn: (query: string) => { readonly id: MemoryId; readonly score: number; readonly lexicalScore: number }[]
}
/** 跨进程文件锁等待上限（毫秒），避免并发操作命中默认 2 秒超时。 */
const FILE_LOCK_WAIT_MS = 15_000
const lockOptions = (signal?: AbortSignal) => ({ ...(signal === undefined ? {} : { signal }), waitMs: FILE_LOCK_WAIT_MS })
const emptyMemories = (): MemoryDocument => ({ format: 2, drafts: [], records: [], approvals: [], evolutions: [], cautious: false })
const emptyRecent = (): RecentDocument => ({ format: 1, notes: [] })

/** 进程内唯一拥有者使用的文件存储，不向 Cordis 暴露读写服务。 */
export class MemoryStore {
  private pending: Promise<void> = Promise.resolve()
  private readonly ownerPlans = new Map<string, {
    commandKind: MemoryOwnerCommand['kind']
    expected: MemoryDocument
    next: MemoryDocument
    result: MemoryOwnerResult
    at: number
    signal: AbortSignal
    validateRelations: () => void
    release: () => void
  }>()
  private readonly reviews = new WeakMap<MemoryReview, readonly MemoryDraft[]>()
  private readonly reviewViews = new WeakMap<MemoryReview, MemoryView>()
  private readonly reviewClosureHashes = new WeakMap<MemoryReview, ReadonlyMap<MemoryId, string>>()
  private readonly settleLocks = new Map<string, Promise<unknown>>()
  private readonly memoryFile: string
  private readonly recentFile: string
  private readonly preferencesFile: string
  private readonly maxItems: number
  private readonly maxBytes: number
  private readonly semanticIndex: SemanticIndex
  private readonly runtimeDb: MemoryRuntimeDb
  private getRecallStrategyFn: () => import('./types.ts').MemoryRecallStrategy = () => 'lexical'
  private readonly instanceId = `inst_${randomUUID().slice(0, 10)}`
  private commitSeq = 0
  private lastMetaCommitSeq = 0
  private lastModelIndexRevision = ''
  private readonly workspaceAnchors = new Map<string, WorkspaceAnchorIdentity>()
  private readonly modelIndexCache = new Map<string, { readonly summary: string; readonly aliases: readonly string[]; readonly tags: readonly string[]; readonly enrichedBy: 'heuristic' | 'llm'; readonly revisionHash: string }>()
  private readonly retrievalStatsCache = new Map<MemoryId, { count: number; lastRetrievedAt: string; utilityScore: number }>()
  private readonly dirtyUsageIds = new Set<MemoryId>()
  private memoHarnessState: MemoHarnessState = defaultMemoHarnessState()
  private readonly embeddingConfig?: EmbeddingConfig
  private readonly resolveEmbeddingFn: () => ResolvedMemoryEmbedding
  private readonly tokenCache = new Map<MemoryId, { readonly text: string; readonly tokens: readonly WeightedToken[] }>()
  private readonly bm25Cache = new Map<string, BM25CacheEntry>()
  private readonly stableContextCache = new Map<string, {
    readonly contentGeneration: number
    readonly prefsGeneration: number
    readonly recentRef: RecentDocument
    readonly minExpiresAt: number
    readonly text: string
    readonly coreIds: ReadonlySet<MemoryId>
  }>()
  private revision = 0
  private contentGeneration = 0
  private prefsGeneration = 0
  private readonly observers = new Set<() => void>()

  private changed(): void {
    this.bm25Cache.clear()
    const activeTexts = new Map<MemoryId, string>()
    for (const row of this.memories.records) {
      if (row.status === 'active') activeTexts.set(row.id, row.text)
    }
    for (const [id, entry] of this.tokenCache) {
      if (activeTexts.get(id) !== entry.text) this.tokenCache.delete(id)
    }
    this.contentGeneration += 1
    this.prefsGeneration += 1
    this.revision += 1
    for (const observer of this.observers) observer()
  }

  private notifyCueChanged(): void {
    this.revision += 1
    for (const observer of this.observers) observer()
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
    return [...this.bm25Cache.keys()]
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
  setRecallStrategyResolver(fn: () => import('./types.ts').MemoryRecallStrategy): void {
    this.getRecallStrategyFn = fn
  }

  /** 注册工作区纯 Node.js 多锚定身份（供明文卡片按 `folderSlug--primaryAnchor` 稳定分目录）。 */
  registerWorkspaceAnchor(workspaceId: string, identity: WorkspaceAnchorIdentity): void {
    this.workspaceAnchors.set(workspaceId, identity)
  }

  private anchorLabelForScope(scope: MemoryScope): string | undefined {
    if (scope.kind !== 'workspace') return undefined
    const identity = this.workspaceAnchors.get(scope.workspaceId)
    return identity === undefined ? undefined : `${identity.folderSlug}--${identity.primaryAnchor.slice(0, 8)}`
  }

  private computeNextCommitSeq(document: MemoryDocument, diskHead?: MemoryCommitHead): number {
    let maxExistingSerial = Math.max(this.commitSeq, diskHead?.commitSeq ?? 0)
    for (const row of document.records) {
      if (row.serialNo !== undefined && row.serialNo > maxExistingSerial) maxExistingSerial = row.serialNo
    }
    return maxExistingSerial + 1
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
    const hydratedModelIndex = this.runtimeDb.loadModelIndexMap()
    for (const [cardId, entry] of hydratedModelIndex.entries()) {
      this.modelIndexCache.set(cardId, entry)
    }
    const hydratedStats = this.runtimeDb.loadRetrievalStats()
    for (const [cardId, stat] of hydratedStats.entries()) {
      this.retrievalStatsCache.set(cardId, { ...stat })
    }
    this.memoHarnessState = parseMemoHarnessState(this.runtimeDb.getMetaValue('memo_harness_state'))
    this.maxItems = limits.maxRecentItems ?? RECENT_HARD_ITEMS
    this.maxBytes = limits.maxRecentBytes ?? RECENT_HARD_BYTES
    if (!Number.isInteger(this.maxItems) || this.maxItems < 1 || this.maxItems > RECENT_HARD_ITEMS) throw new Error('memory: invalid recent item limit')
    if (!Number.isInteger(this.maxBytes) || this.maxBytes < 64 || this.maxBytes > RECENT_HARD_BYTES) throw new Error('memory: invalid recent byte limit')
    if (limits.embedding !== undefined) {
      const dims = limits.embedding.dimensions
      if (dims !== undefined && (!Number.isInteger(dims) || dims < 1 || dims > 8192)) {
        throw new Error('memory: invalid embedding dimensions')
      }
      const baseUrl = limits.embedding.baseUrl?.trim() ?? ''
      const model = limits.embedding.model?.trim() ?? ''
      if (baseUrl !== '' && model !== '') {
        const apiKey = limits.embedding.apiKey?.trim()
        this.embeddingConfig = {
          baseUrl,
          model,
          ...(apiKey ? { apiKey } : {}),
          ...(dims === undefined ? {} : { dimensions: dims }),
        }
      }
    }
    const fallbackConfig = this.embeddingConfig
    this.resolveEmbeddingFn = resolveEmbedding ?? (() => {
      if (fallbackConfig === undefined) return { mode: 'lexical' }
      return {
        mode: 'local',
        fingerprint: `${fallbackConfig.baseUrl}|${fallbackConfig.model}|${fallbackConfig.dimensions ?? 'default'}`,
        embedBatch: async (texts, signal) => {
          const outcome = await embedTextsDetailed(fallbackConfig, texts, signal)
          if (outcome.vectors === null) throw new Error(outcome.reason ?? 'embedding-failed')
          return outcome.vectors
        },
      }
    })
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
      directory,
      memories,
      recent,
      limits,
      resolveView,
      preferences,
      onMemoryChanged,
      onMemoryUpdated,
      resolveEmbedding,
      cueBuffer,
      onCueChanged,
    )
    const head = await readCommitHead(directory)
    if (head !== undefined && head.commitSeq > store.commitSeq) {
      store.commitSeq = head.commitSeq
    }
    store.lastMetaCommitSeq = store.runtimeDb.getMetaCommitSeq()
    store.lastModelIndexRevision = store.runtimeDb.getModelIndexRevision()
    instanceHolder.store = store
    return store
  }

  private overlayUsage(record: MemoryRecord): MemoryRecord {
    const cloned = structuredClone(record)
    const stat = this.retrievalStatsCache.get(record.id)
    if (stat !== undefined) {
      cloned.useCount = Math.max(cloned.useCount, stat.count)
      cloned.lastUsedAt = newerIsoTimestamp(cloned.lastUsedAt, stat.lastRetrievedAt)
    }
    return cloned
  }

  private effectiveUseCountOf(record: MemoryRecord): number {
    const stat = this.retrievalStatsCache.get(record.id)
    return stat === undefined ? record.useCount : Math.max(record.useCount, stat.count)
  }

  private effectiveLastUsedAtOf(record: MemoryRecord): string {
    const stat = this.retrievalStatsCache.get(record.id)
    return stat === undefined ? record.lastUsedAt : newerIsoTimestamp(record.lastUsedAt, stat.lastRetrievedAt)
  }

  private utilityMultiplierOf(id: MemoryId): number {
    const score = this.retrievalStatsCache.get(id)?.utilityScore ?? 0
    if (score === 0 || !Number.isFinite(score)) return 1
    // Gentle bounded utility calibration from MemoHarness feedback: [-5, 10] -> [0.80, 1.40].
    return 1 + Math.max(-5, Math.min(10, score)) * 0.04
  }

  private effectiveEbbinghausScore(record: MemoryRecord, pinned: boolean, nowMs: number): number {
    const stat = this.retrievalStatsCache.get(record.id)
    if (stat === undefined) {
      return computeEbbinghausScore(record, pinned, nowMs)
    }
    const effectiveCount = Math.max(record.useCount, stat.count)
    const effectiveLastUsedAt = newerIsoTimestamp(record.lastUsedAt, stat.lastRetrievedAt)
    if (effectiveCount === record.useCount && effectiveLastUsedAt === record.lastUsedAt) {
      return computeEbbinghausScore(record, pinned, nowMs)
    }
    return computeEbbinghausScore({
      ...record,
      useCount: effectiveCount,
      lastUsedAt: effectiveLastUsedAt,
    }, pinned, nowMs)
  }

  private clearFlushedDirtyIds(flushedSnapshots: ReadonlyMap<MemoryId, { readonly count: number; readonly lastUsedAt: string }>): void {
    for (const [id, written] of flushedSnapshots.entries()) {
      const latest = this.retrievalStatsCache.get(id)
      if (
        latest === undefined
        || (latest.count <= written.count
          && newerIsoTimestamp(written.lastUsedAt, latest.lastRetrievedAt) === written.lastUsedAt)
      ) {
        this.dirtyUsageIds.delete(id)
      }
    }
  }

  private applyDerivedUsageInPlace(document: MemoryDocument): boolean {
    let changed = false
    for (const row of document.records) {
      const stat = this.retrievalStatsCache.get(row.id)
      if (stat === undefined) continue
      const nextCount = Math.max(row.useCount, stat.count)
      const nextUsedAt = newerIsoTimestamp(row.lastUsedAt, stat.lastRetrievedAt)
      if (nextCount !== row.useCount || nextUsedAt !== row.lastUsedAt) {
        row.useCount = nextCount
        row.lastUsedAt = nextUsedAt
        changed = true
      }
    }
    return changed
  }

  private recordDerivedUsage(matched: readonly MemoryRecord[], nowIso: string): MemoryRecord[] {
    if (matched.length === 0) return []
    const updatedStats = this.runtimeDb.recordRetrievalStats(
      matched.map(row => ({
        id: row.id,
        baseUseCount: this.effectiveUseCountOf(row),
      })),
      nowIso,
    )
    const out: MemoryRecord[] = []
    for (const row of matched) {
      const prevStat = this.retrievalStatsCache.get(row.id)
      const persisted = updatedStats.get(row.id)
      const nextCount = persisted !== undefined
        ? Math.max(row.useCount, persisted.count)
        : this.effectiveUseCountOf(row) + 1
      const nextLastUsedAt = persisted !== undefined
        ? newerIsoTimestamp(row.lastUsedAt, persisted.lastRetrievedAt)
        : newerIsoTimestamp(this.effectiveLastUsedAtOf(row), nowIso)
      this.retrievalStatsCache.set(row.id, {
        count: nextCount,
        lastRetrievedAt: nextLastUsedAt,
        utilityScore: prevStat?.utilityScore ?? 0,
      })
      this.dirtyUsageIds.add(row.id)
      const cloned = structuredClone(row)
      cloned.useCount = nextCount
      cloned.lastUsedAt = nextLastUsedAt
      out.push(cloned)
    }
    this.revision += 1
    for (const observer of this.observers) observer()
    return out
  }

  /**
   * 仅在优雅停机或显式落盘时机将派生表累积的使用统计批量回写至 `memories.json`；
   * 若本会话无待落盘统计（例如 Plan 模式或只读浏览）则严格零磁盘 I/O。
   * @param signal - 可选取消信号。
   * @returns 实际同步更新的条目数。
   */
  async flushDirtyUsageStats(signal?: AbortSignal): Promise<number> {
    if (this.dirtyUsageIds.size === 0) return 0
    return this.serialize(() => withFileLock(this.memoryFile, async () => {
      if (this.dirtyUsageIds.size === 0) return 0
      const pendingIds = [...this.dirtyUsageIds]
      const document = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      signal?.throwIfAborted()
      const freshStats = this.runtimeDb.loadRetrievalStats(pendingIds)
      for (const [id, stat] of freshStats.entries()) {
        const cur = this.retrievalStatsCache.get(id)
        this.retrievalStatsCache.set(id, {
          count: Math.max(cur?.count ?? 0, stat.count),
          lastRetrievedAt: cur === undefined ? stat.lastRetrievedAt : newerIsoTimestamp(cur.lastRetrievedAt, stat.lastRetrievedAt),
          utilityScore: stat.utilityScore,
        })
      }
      const flushedSnapshots = new Map<MemoryId, { readonly count: number; readonly lastUsedAt: string }>()
      const presentIds = new Set<MemoryId>()
      let flushed = 0
      for (const row of document.records) {
        presentIds.add(row.id)
        const stat = this.retrievalStatsCache.get(row.id)
        if (stat === undefined) continue
        const nextCount = Math.max(row.useCount, stat.count)
        const nextUsedAt = newerIsoTimestamp(row.lastUsedAt, stat.lastRetrievedAt)
        if (nextCount !== row.useCount || nextUsedAt !== row.lastUsedAt) {
          row.useCount = nextCount
          row.lastUsedAt = nextUsedAt
          flushed += 1
        }
        flushedSnapshots.set(row.id, { count: row.useCount, lastUsedAt: row.lastUsedAt })
      }
      if (flushed > 0) {
        await this.upgrade(document)
        signal?.throwIfAborted()
        await writeFileAtomic(this.memoryFile, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
        this.memories = document
      }
      // Only clear dirty flags whose latest derived count/timestamp did not advance concurrently during lock/write.
      this.clearFlushedDirtyIds(flushedSnapshots)
      for (const id of pendingIds) {
        if (!presentIds.has(id)) this.dirtyUsageIds.delete(id)
      }
      return flushed
    }, lockOptions(signal)), signal)
  }

  /**
   * MemoHarness 轻量在线检索反馈校准：按命中/补搜/噪点/纠错信号在有界范围内自适应微调预召回阈值；
   * `readOnly: true`（如 Plan 模式）严禁写入 SQLite。
   */
  recordRetrievalFeedback(
    event: RetrievalFeedbackEvent,
    options?: { readonly readOnly?: boolean },
  ): MemoHarnessState {
    if (options?.readOnly === true) {
      return structuredClone(this.memoHarnessState)
    }
    this.memoHarnessState = applyRetrievalFeedback(this.memoHarnessState, event)
    this.runtimeDb.setMetaValue('memo_harness_state', JSON.stringify(this.memoHarnessState))
    if (event.recordIds !== undefined && event.recordIds.length > 0) {
      const delta = event.kind === 'hit_helpful'
        ? 0.5
        : event.kind === 'noise_dismissed'
          ? -0.5
          : event.kind === 'correction_after_recall'
            ? -0.3
            : 0
      if (delta !== 0) {
        this.runtimeDb.updateRetrievalUtility(event.recordIds, delta)
        for (const id of event.recordIds) {
          const prev = this.retrievalStatsCache.get(id)
          if (prev !== undefined) {
            prev.utilityScore = Math.max(-5, Math.min(10, prev.utilityScore + delta))
          } else {
            this.retrievalStatsCache.set(id, {
              count: 0,
              lastRetrievedAt: '',
              utilityScore: Math.max(-5, Math.min(10, delta)),
            })
          }
        }
      }
    }
    return structuredClone(this.memoHarnessState)
  }

  /** 读取当前 MemoHarness 检索校准旋钮与反馈统计快照（纯只读）。 */
  getRetrievalHarnessState(): MemoHarnessState {
    return structuredClone(this.memoHarnessState)
  }

  private purgeDerivedCards(ids: readonly MemoryId[]): void {
    if (ids.length === 0) return
    this.runtimeDb.purgeCards(ids)
    for (const id of ids) {
      this.modelIndexCache.delete(id)
      this.tokenCache.delete(id)
      this.retrievalStatsCache.delete(id)
      this.dirtyUsageIds.delete(id)
    }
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

  private mutate<T>(
    change: (document: MemoryDocument) => T,
    signal?: AbortSignal,
    beforeCommit?: () => void,
    opOverride?: MemoryOpEntry['op'],
  ): Promise<T> {
    return this.serialize(() => withFileLock(this.memoryFile, async () => {
      const next = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      const preferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      this.preferences = preferences
      signal?.throwIfAborted()
      const before = structuredClone(next)
      const result = change(next)
      signal?.throwIfAborted()
      if (isDeepStrictEqual(before, next)) {
        beforeCommit?.()
        this.memories = next
        return structuredClone(result)
      }
      await this.upgrade(next)
      signal?.throwIfAborted()
      beforeCommit?.()
      const beforeById = new Map(before.records.map(row => [row.id, contentRevision(row)]))
      const changedRecords: MemoryRecord[] = []
      const newActiveRecords: MemoryRecord[] = []
      const replacedOldIds: MemoryId[] = []
      const derivedIds: MemoryId[] = []
      const diskHead = await readCommitHead(this.directory)
      const nextCommitSeq = this.computeNextCommitSeq(next, diskHead)
      const txId = `tx_${randomUUID().slice(0, 12)}`
      const activeCount = next.records.filter(r => r.status === 'active').length
      const useTwoLevelBucket = activeCount > 500
      for (const row of next.records) {
        const prev = beforeById.get(row.id)
        if (prev === undefined || !isDeepStrictEqual(prev, contentRevision(row))) {
          if (prev === undefined) {
            row.serialNo = nextCommitSeq
            row.txId = txId
            if (row.status === 'active') {
              const anchorLabel = this.anchorLabelForScope(row.scope)
              if (anchorLabel !== undefined || useTwoLevelBucket) {
                row.bodyRef = computeCardRelativePath(row, {
                  ...(anchorLabel === undefined ? {} : { workspaceAnchorLabel: anchorLabel }),
                  useTwoLevelBucket,
                })
              }
            }
            newActiveRecords.push(row)
            if (row.replaces !== undefined) replacedOldIds.push(row.replaces)
            else if (row.historyFrom !== undefined && row.historyFrom.length > 0) replacedOldIds.push(...row.historyFrom)
            for (const dep of row.derivedFrom ?? []) derivedIds.push(dep)
          }
          changedRecords.push(row)
        }
      }
      // 槽位切换时通过 `card_entity_refs` 确定性反链将同作用域提及旧实体但未提新实体的旧坑标为 `stale_suspect`
      for (const created of newActiveRecords) {
        if (created.status === 'active' && created.replaces !== undefined && created.slotKey !== undefined) {
          const oldReplaced = next.records.find(r => r.id === created.replaces)
          if (oldReplaced !== undefined) {
            const suspects = this.runtimeDb.findStaleSuspectCardIds(scopeKeyOf(created.scope), oldReplaced, created)
            for (const suspectId of suspects) {
              const suspectRow = next.records.find(r => r.id === suspectId && r.status === 'active' && (r.kind === 'pitfall' || r.kind === 'convention'))
              if (suspectRow !== undefined) {
                suspectRow.status = 'stale_suspect'
                changedRecords.push(suspectRow)
              }
            }
          }
        }
      }
      this.applyDerivedUsageInPlace(next)
      const flushedSnapshots = new Map<MemoryId, { readonly count: number; readonly lastUsedAt: string }>()
      for (const row of next.records) {
        flushedSnapshots.set(row.id, { count: row.useCount, lastUsedAt: row.lastUsedAt })
      }
      await writeFileAtomic(this.memoryFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.memories = next
      // Keep derived stats in sync when mutate() itself incremented usage (e.g. duplicate remember) without dropping concurrent recalls.
      for (const row of next.records) {
        const cachedStat = this.retrievalStatsCache.get(row.id)
        if (cachedStat !== undefined && row.useCount > cachedStat.count) {
          this.retrievalStatsCache.set(row.id, {
            count: row.useCount,
            lastRetrievedAt: newerIsoTimestamp(cachedStat.lastRetrievedAt, row.lastUsedAt),
            utilityScore: cachedStat.utilityScore,
          })
          this.runtimeDb.recordRetrievalStats([{ id: row.id, baseUseCount: Math.max(0, row.useCount - 1) }], row.lastUsedAt)
        }
      }
      this.clearFlushedDirtyIds(flushedSnapshots)
      const nextIds = new Set<string>(next.records.map(row => row.id))
      for (const row of changedRecords) {
        this.semanticIndex.invalidate(row.id)
      }
      for (const id of beforeById.keys()) {
        if (!nextIds.has(id)) this.semanticIndex.invalidate(id)
      }
      if (changedRecords.length > 0) {
        const primary = newActiveRecords[0] ?? changedRecords[0]
        let committedSeq = nextCommitSeq
        if (primary !== undefined) {
          const head = await appendMemoryOpAndHead(this.directory, {
            commitSeq: nextCommitSeq,
            txId,
            at: new Date().toISOString(),
            op: opOverride ?? (replacedOldIds.length > 1 ? 'MERGE' : replacedOldIds.length === 1 ? 'SUPERSEDE' : 'CREATE'),
            scopeKey: scopeKeyOf(primary.scope),
            ...(isSessionSource(primary.source) ? { sessionId: primary.source.sessionId } : {}),
            recordIds: changedRecords.map(r => r.id),
            replacesVersionIds: replacedOldIds,
            derivedFromVersionIds: derivedIds,
            ...(primary.slotKey === undefined ? {} : { slotKey: primary.slotKey }),
            ...(primary.trustTier === undefined ? {} : { trustTier: primary.trustTier }),
            summary: primary.text.slice(0, 160),
          }, this.instanceId).catch(() => undefined)
          if (head !== undefined) committedSeq = head.commitSeq
        }
        this.commitSeq = Math.max(this.commitSeq, committedSeq)
        if (this.runtimeDb.needsRebuild()) {
          this.runtimeDb.syncRecords(next.records, this.commitSeq)
        } else {
          this.runtimeDb.syncRecords(changedRecords, this.commitSeq)
        }
        this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
        this.lastModelIndexRevision = this.runtimeDb.getModelIndexRevision()
        await syncMaterializedCards(
          this.directory,
          next.records,
          new Set(changedRecords.map(r => r.id)),
          this.workspaceAnchors,
        ).catch(() => {})
      }
      this.changed()
      return structuredClone(result)
    }, lockOptions(signal)), signal)
  }

  private async upgrade(document: MemoryDocument): Promise<void> {
    if (document.format === 1) {
      try { await copyFile(this.memoryFile, this.memoryFile.replace('memories.json', 'memories.format1.backup.json'), constants.COPYFILE_EXCL) }
      catch (error) {
        if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST')) throw error
        const original = await readFile(this.memoryFile, 'utf8')
        const backup = await readFile(this.memoryFile.replace('memories.json', 'memories.format1.backup.json'), 'utf8')
        if (original !== backup) throw new Error('memory: legacy backup differs; original left unchanged')
      }
      document.format = 2
    }
  }

  private mutateRecent<T>(change: (document: RecentDocument) => T, signal?: AbortSignal): Promise<T> {
    return this.serialize(() => withFileLock(this.memoryFile, () => withFileLock(this.recentFile, async () => {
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
      this.changed()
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
    if (
      needsSensitiveConfirmation(input.text, input.source.detail)
      && !confirmed
      && options?.deferSensitiveConfirmation !== true
    ) {
      throw new Error('memory: 敏感内容必须先取得用户确认。')
    }
    return this.mutate((document) => {
      if (view !== undefined) {
        view = this.resolve(view)
        if (!inScope(input.scope ?? { kind: 'global' }, view)) throw new Error('memory: 草稿 scope 不属于当前可见范围。')
      }
      if (document.drafts.length >= 256) throw new Error('memory: pending draft limit reached')
      const proposalScope = input.scope ?? { kind: 'global' as const }
      const proposal = resolveEvolution(document, input, proposalScope, view)
      const targets = proposal.merge ?? (proposal.replaces === undefined ? [] : [proposal.replaces])
      if (expectedTargets !== undefined && !isDeepStrictEqual(targets, expectedTargets)) throw new Error('memory: 演化目标已变化，请重新确认。')
      validateReferences(document, proposal)
      for (const parentId of proposal.derivedFrom ?? []) {
        const parent = document.records.find(row => row.id === parentId)
        if (parent !== undefined && proposalScope.kind === 'workspace' && parent.scope.kind === 'session') {
          throw new Error('memory: session 派生不能扩散到 workspace。')
        }
      }
      if (view !== undefined) {
        const proposalIds = [proposal.replaces, ...proposal.derivedFrom ?? [], ...proposal.merge ?? []]
        const unavailable = proposalIds.some((id) => {
          if (id === undefined) return false
          const row = document.records.find(row => row.id === id)
          return row === undefined || !inScope(row.scope, view)
        })
        if (unavailable) throw new Error('memory: 草稿目标不可见。')
      }
      const closureRoots = closureRootsOf(proposal)
      const draft: MemoryDraft = {
        ...structuredClone(proposal),
        id: memoryId(randomUUID()),
        createdAt: new Date().toISOString(),
        ...(closureRoots.length > 0
          ? { effectClosureHash: computeDraftEffectClosureHash(document, proposal, proposalScope, closureRoots) }
          : {}),
        ...(options?.draftReason === undefined ? {} : { draftReason: options.draftReason }),
      }
      document.drafts.push(draft)
      return draft
    }, signal, options?.beforeCommit)
  }

  /** 用户入口独占谨慎模式开关；模型工具不暴露此操作。
   * @param enabled - 用户入口明确选择的开关值。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   */
  setCautious(enabled: boolean, signal?: AbortSignal): Promise<void> {
    return this.serialize(() => withFileLock(this.memoryFile, async () => {
      const next = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      const preferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      this.preferences = preferences
      signal?.throwIfAborted()
      if (next.cautious === enabled) {
        this.memories = next
        return
      }
      next.cautious = enabled
      await this.upgrade(next)
      signal?.throwIfAborted()
      await writeFileAtomic(this.memoryFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.memories = next
      this.changed()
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
      const preferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      this.preferences = preferences
      signal?.throwIfAborted()
      this.resolve(view)
      const settled = settleExpiredRecords(next)
      if (settled.size === 0) {
        this.memories = next
        return
      }
      await this.upgrade(next)
      signal?.throwIfAborted()
      const diskHead = await readCommitHead(this.directory)
      const nextCommitSeq = this.computeNextCommitSeq(next, diskHead)
      await writeFileAtomic(this.memoryFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.memories = next
      for (const id of settled) this.semanticIndex.invalidate(id)
      const settledIds = [...settled]
      this.purgeDerivedCards(settledIds)
      const firstSettled = next.records.find(r => settled.has(r.id))
      const head = await appendMemoryOpAndHead(this.directory, {
        commitSeq: nextCommitSeq,
        txId: `tx_${randomUUID().slice(0, 12)}`,
        at: new Date().toISOString(),
        op: 'EXPIRE',
        scopeKey: firstSettled ? scopeKeyOf(firstSettled.scope) : 'global',
        recordIds: settledIds,
        replacesVersionIds: [],
        derivedFromVersionIds: [],
        summary: `到期结算 ${String(settled.size)} 条记忆`,
      }, this.instanceId).catch(() => undefined)
      this.commitSeq = Math.max(this.commitSeq, head?.commitSeq ?? nextCommitSeq)
      this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
      await syncMaterializedCards(this.directory, next.records, settled, this.workspaceAnchors).catch(() => {})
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
    const scope = input.scope ?? defaultScope(input.text, view, input.expiresAt)
    if (!inScope(scope, view)) return Promise.reject(new Error('memory: scope 不属于当前可见会话/工作区。'))
    if (input.expiresAt !== undefined && (!Number.isFinite(Date.parse(input.expiresAt)) || new Date(input.expiresAt).toISOString() !== input.expiresAt)) return Promise.reject(new Error('memory: expiresAt must be a strict ISO timestamp'))
    const { outcome, evolved, affectedIds } = await this.mutate((document) => {
      const evolutionsBefore = document.evolutions.length
      const written = applyRememberInDocument({
        document,
        input,
        scope,
        resolvedView: this.resolve(view),
        options,
        effectiveUseCountOf: row => this.effectiveUseCountOf(row),
        effectiveLastUsedAtOf: row => this.effectiveLastUsedAtOf(row),
        checkSlotOscillation: (scopeKey, slotKey, nextText, prevText) =>
          this.runtimeDb.recordSlotTransitionAndCheckOscillation(scopeKey, slotKey, nextText, prevText),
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

  private cachedLiveIndex?: {
    readonly docRef: MemoryDocument
    readonly minExpiresAt: number
    readonly byId: ReadonlyMap<MemoryId, MemoryRecord>
    readonly isValid: (id: MemoryId) => boolean
  }
  private getLiveIndex(now = Date.now()): {
    readonly byId: ReadonlyMap<MemoryId, MemoryRecord>
    readonly isValid: (id: MemoryId) => boolean
  } {
    const cached = this.cachedLiveIndex
    if (cached !== undefined && cached.docRef === this.memories && now < cached.minExpiresAt) {
      return cached
    }
    const byId = new Map<MemoryId, MemoryRecord>()
    for (const row of this.memories.records) {
      byId.set(row.id, row)
    }
    const isValid = memoryValidity(this.memories)
    const built = {
      docRef: this.memories,
      minExpiresAt: computeMinExpiresAt(this.memories, now),
      byId,
      isValid,
    }
    this.cachedLiveIndex = built
    return built
  }

  /** 精确读取有效现状条目；不返回草稿、旧值或失效摘要。
   * @param id - 待操作的稳定条目或演化身份，不接受列表序号。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @returns 当前有效事实副本，无效或不可见时为undefined。
   */
  get(id: MemoryId, view?: MemoryView): MemoryRecord | undefined {
    if (view !== undefined) view = this.resolve(view)
    const { byId, isValid } = this.getLiveIndex()
    const row = byId.get(id)
    return row !== undefined && isValid(id) && (view === undefined || inScope(row.scope, view))
      ? this.overlayUsage(row)
      : undefined
  }

  /** 读取允许用户显式忘记/标记失效的条目（含当前有效、疑似过时与待复核状态；拒绝已终态条目）。 */
  getForgettable(id: MemoryId, view?: MemoryView): MemoryRecord | undefined {
    if (view !== undefined) view = this.resolve(view)
    const { byId, isValid } = this.getLiveIndex()
    const row = byId.get(id)
    if (row === undefined) return undefined
    if (view !== undefined && !inScope(row.scope, view)) return undefined
    const canForget = isValid(id) || row.status === 'stale_suspect' || row.status === 'needs_reverify'
    return canForget ? this.overlayUsage(row) : undefined
  }

  /** 保留关键词子串排序，再补入当前有效快照的 BM25 词法命中；不提供语义检索。
   * @param query - 词法查询，空白不会列出全库。
   * @param category - 用户事实、AI背景或共同经历的归属。
   * @param limit - 结果上限1–20，默认5。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @returns 当前可见现状的有界词法命中副本，不刷用量。
   */
  search(query: string, category?: MemoryCategory, limit = 5, view?: MemoryView): MemoryRecord[] {
    return this.find(this.memories, query, category, limit, view, this.preferences)
  }
  private tokensFor(item: MemoryRecord): readonly WeightedToken[] {
    const modelExtra = this.modelIndexCache.get(item.id)
    const composed = [
      item.text,
      item.topic ?? '',
      ...(item.tags ?? []),
      ...(modelExtra?.tags ?? []),
      ...(modelExtra?.aliases ?? []),
    ].filter(Boolean).join(' ')
    const cached = this.tokenCache.get(item.id)
    if (cached !== undefined && cached.text === composed) return cached.tokens
    const tokens = prepareBM25Tokens(composed)
    this.tokenCache.set(item.id, { text: composed, tokens })
    return tokens
  }

  private find(
    document: MemoryDocument,
    query: string,
    category: MemoryCategory | undefined,
    limit: number,
    view?: MemoryView,
    preferencesDoc: MemoryPreferencesDocument = this.preferences,
  ): MemoryRecord[] {
    const resolvedView = view === undefined ? undefined : this.resolve(view)
    const active = memoryValidity(document)
    const effective = document.records
      .filter(item => active(item.id) && inScope(item.scope, resolvedView) && (category === undefined || item.category === category))
    const preferences = new Map(preferencesDoc.items.map(item => [item.factId, item]))
    return rankLexicalAndPprSearch({
      effective,
      preferences,
      query,
      limit,
      ...(resolvedView === undefined ? {} : { resolvedView }),
      effectiveUseCountOf: item => this.effectiveUseCountOf(item),
      effectiveLastUsedAtOf: item => this.effectiveLastUsedAtOf(item),
      overlayUsage: item => this.overlayUsage(item),
      getSearchIds: () => this.getBM25Search(document, effective, preferences, preferencesDoc, resolvedView, category),
      expandWithPpr: (seedWeights, visibleSet) => this.runtimeDb.expandWithBipartitePPR(seedWeights, visibleSet),
    })
  }

  private getBM25Entry(
    document: MemoryDocument,
    effective: readonly MemoryRecord[],
    preferences: ReadonlyMap<string, MemoryPreference>,
    preferencesDoc: MemoryPreferencesDocument,
    resolvedView?: MemoryView,
    category?: MemoryCategory,
  ): Pick<BM25CacheEntry, 'searchFn' | 'scoredSearchFn'> {
    const now = Date.now()
    const sameLiveStore = document === this.memories && preferencesDoc === this.preferences
    const canUseViewCache = resolvedView !== undefined && sameLiveStore
    const cacheKey = resolvedView === undefined
      ? undefined
      : `${resolvedView.sessionId}|${resolvedView.workspaceId ?? ''}|${category ?? '*'}`
    const cached = canUseViewCache && cacheKey !== undefined ? this.bm25Cache.get(cacheKey) : undefined
    if (
      cached !== undefined
      && cacheKey !== undefined
      && (cached.docRef === document || (sameLiveStore && cached.contentGeneration === this.contentGeneration))
      && (cached.prefsRef === preferencesDoc || (sameLiveStore && cached.prefsGeneration === this.prefsGeneration))
      && cached.activeCount === effective.length
      && now < cached.minExpiresAt
    ) {
      this.bm25Cache.delete(cacheKey)
      this.bm25Cache.set(cacheKey, cached)
      return cached
    }
    const indexDocs = effective.map(item => ({
      id: item.id,
      content: item.text,
      boost: preferenceScore(preferences.get(item.factId)),
      tokens: this.tokensFor(item),
    }))
    const rawScored = createBM25ScoredIndex(indexDocs)
    const scoredSearchFn = (q: string) =>
      rawScored(q).map(row => ({ id: row.document.id, score: row.score, lexicalScore: row.lexicalScore }))
    const searchFn = (q: string) => scoredSearchFn(q).map(row => row.id)
    const entry: BM25CacheEntry = {
      docRef: document,
      prefsRef: preferencesDoc,
      contentGeneration: this.contentGeneration,
      prefsGeneration: this.prefsGeneration,
      activeCount: effective.length,
      minExpiresAt: computeMinExpiresAt(document, now),
      searchFn,
      scoredSearchFn,
    }
    if (canUseViewCache && cacheKey !== undefined) {
      while (this.bm25Cache.size >= MAX_BM25_CACHE) {
        const oldestKey = this.bm25Cache.keys().next().value
        if (oldestKey === undefined) break
        this.bm25Cache.delete(oldestKey)
      }
      this.bm25Cache.set(cacheKey, entry)
    }
    return entry
  }

  private getBM25Search(
    document: MemoryDocument,
    effective: readonly MemoryRecord[],
    preferences: ReadonlyMap<string, MemoryPreference>,
    preferencesDoc: MemoryPreferencesDocument,
    resolvedView?: MemoryView,
    category?: MemoryCategory,
  ): (query: string) => MemoryId[] {
    return this.getBM25Entry(document, effective, preferences, preferencesDoc, resolvedView, category).searchFn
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
    options?: { readOnly?: boolean },
  ): Promise<MemoryRecallOutcome> {
    signal?.throwIfAborted()
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('memory: search limit must be 1–20')
    const resolvedView = this.resolve(view)
    if (query.trim() === '') {
      return { mode: 'keyword', reason: 'empty-query', records: [], embedded: 0, missing: 0, complete: true }
    }
    const readOnly = options?.readOnly === true
    await this.syncIfStaleOnDisk({ readOnly }).catch(() => false)
    if (!readOnly && this.memories.records.some(row => row.status === 'active' && row.expiresAt !== undefined && Date.parse(row.expiresAt) <= Date.now())) {
      await this.settleExpirations(resolvedView, signal)
    }
    const snapshotDoc = this.memories
    const snapshotPrefs = this.preferences
    const activeAtRead = memoryValidity(snapshotDoc)
    const visibleCandidates = snapshotDoc.records
      .filter(item => activeAtRead(item.id) && inScope(item.scope, resolvedView) && (category === undefined || item.category === category))
    const recencyOrdered = visibleCandidates
      .map((item, idx) => ({ item, idx }))
      .sort((a, b) => {
        const usedDiff = this.effectiveLastUsedAtOf(b.item).localeCompare(this.effectiveLastUsedAtOf(a.item))
        if (usedDiff !== 0) return usedDiff
        const createdDiff = b.item.createdAt.localeCompare(a.item.createdAt)
        return createdDiff !== 0 ? createdDiff : b.idx - a.idx
      })
      .map(entry => entry.item)
    const lexicalPoolLimit = Math.min(20, Math.max(limit, 10))
    const lexicalHits = this.find(snapshotDoc, query, category, lexicalPoolLimit, resolvedView, snapshotPrefs)

    let mode: MemoryRecallOutcome['mode'] = 'keyword'
    let reason: string | undefined = 'embedding-unconfigured'
    let selectedIds = lexicalHits.slice(0, limit).map(row => row.id)
    let embedded = 0
    let missing = visibleCandidates.length
    let complete = visibleCandidates.length === 0

    const resolvedEmbedding = this.resolveEmbeddingFn()
    if (resolvedEmbedding.mode === 'local') {
      const candidates: SemanticCandidate[] = recencyOrdered.map(item => ({
        id: item.id,
        revision: semanticRevision(item),
        text: item.text,
      }))
      const semanticSignal = signal ?? new AbortController().signal
      const semantic = await this.semanticIndex.recall(candidates, query, {
        fingerprint: resolvedEmbedding.fingerprint,
        embedBatch: resolvedEmbedding.embedBatch,
        limit,
        keywordIds: lexicalHits.map(row => row.id),
        signal: semanticSignal,
        readOnly,
        isCurrent: (id, revision) => {
          const { byId, isValid } = this.getLiveIndex()
          const targetId = memoryId(id)
          const current = byId.get(targetId)
          return current !== undefined
            && isValid(targetId)
            && inScope(current.scope, resolvedView)
            && semanticRevision(current) === revision
        },
      })
      mode = semantic.mode
      reason = semantic.reason
      selectedIds = semantic.ids.map(id => memoryId(id))
      embedded = semantic.embedded
      missing = semantic.missing
      complete = semantic.complete
    } else if (resolvedEmbedding.mode === 'bailian' || resolvedEmbedding.mode === 'remote') {
      const cloudRecords = recencyOrdered.filter(item => resolvedEmbedding.isScopeAuthorized(item.scope))
      if (cloudRecords.length === 0) {
        mode = 'keyword'
        reason = visibleCandidates.length === 0 ? 'no-candidates' : 'cloud-scope-unauthorized'
        selectedIds = lexicalHits.slice(0, limit).map(row => row.id)
        embedded = 0
        missing = visibleCandidates.length
        complete = visibleCandidates.length === 0
      } else {
        const cloudCandidates: SemanticCandidate[] = cloudRecords.map(item => ({
          id: item.id,
          revision: semanticRevision(item),
          text: item.text,
        }))
        const cloudScopes = cloudRecords.map(item => item.scope)
        const scopeById = new Map<string, MemoryScope>(cloudRecords.map(item => [item.id, item.scope]))
        const cloudIdSet = new Set<string>(cloudRecords.map(item => item.id))
        const semanticSignal = signal ?? new AbortController().signal
        const semanticLimit = cloudRecords.length < visibleCandidates.length
          ? Math.min(20, Math.max(limit, 10))
          : limit
        const semantic = await this.semanticIndex.recall(cloudCandidates, query, {
          fingerprint: resolvedEmbedding.fingerprint,
          embedBatch: (texts, abortSignal, meta) => {
            if (meta?.purpose === 'query') {
              return resolvedEmbedding.embedBatch(texts, cloudScopes, 'query', abortSignal)
            }
            const batchScopes = meta?.candidateIds?.map(id => scopeById.get(id))
            const resolvedScopes = batchScopes !== undefined && batchScopes.every((scope): scope is MemoryScope => scope !== undefined)
              ? batchScopes
              : []
            return resolvedEmbedding.embedBatch(texts, resolvedScopes, 'candidates', abortSignal)
          },
          limit: semanticLimit,
          keywordIds: lexicalHits.filter(row => cloudIdSet.has(row.id)).map(row => row.id),
          signal: semanticSignal,
          readOnly,
          includeVectorIds: true,
          isCurrent: (id, revision) => {
            const current = this.get(memoryId(id), resolvedView)
            return current !== undefined
              && resolvedEmbedding.isScopeAuthorized(current.scope)
              && semanticRevision(current) === revision
          },
        })
        if (semantic.mode === 'keyword') {
          mode = 'keyword'
          reason = semantic.reason
          selectedIds = lexicalHits.slice(0, limit).map(row => row.id)
          embedded = semantic.embedded
          missing = visibleCandidates.length - semantic.embedded
          complete = visibleCandidates.length === 0
        } else if (cloudRecords.length === visibleCandidates.length) {
          mode = semantic.mode
          reason = semantic.reason
          selectedIds = semantic.ids.map(id => memoryId(id))
          embedded = semantic.embedded
          missing = semantic.missing
          complete = semantic.complete
        } else {
          selectedIds = fuseCloudAndLexicalRecall({
            lexicalHitIds: lexicalHits.map(row => row.id),
            pureVectorIds: semantic.vectorIds ?? semantic.ids,
            cloudIdSet,
            limit,
          })
          mode = 'hybrid-partial'
          reason = undefined
          embedded = semantic.embedded
          missing = visibleCandidates.length - semantic.embedded
          complete = false
        }
      }
    }

    if (selectedIds.length === 0) {
      return {
        mode,
        ...(reason === undefined ? {} : { reason }),
        records: [],
        embedded,
        missing,
        complete,
      }
    }

    const selectRecords = (document: MemoryDocument, currentView: MemoryView, updateUsageInPlace: boolean): MemoryRecord[] => {
      const active = memoryValidity(document)
      const now = updateUsageInPlace ? new Date(Date.now()).toISOString() : undefined
      const records: MemoryRecord[] = []
      for (const id of selectedIds) {
        const row = document.records.find(candidate => candidate.id === id)
        if (row === undefined || !active(row.id) || !inScope(row.scope, currentView)) continue
        if (category !== undefined && row.category !== category) continue
        if (now !== undefined) {
          row.lastUsedAt = newerIsoTimestamp(this.effectiveLastUsedAtOf(row), now)
          row.useCount = this.effectiveUseCountOf(row) + 1
          records.push(row)
        } else {
          records.push(this.overlayUsage(row))
        }
        if (records.length === limit) break
      }
      return records
    }

    const needsLegacyUpgradeOrExpiry = !readOnly
      && (this.memories.format < 2 || hasExpiredActiveRecord(this.memories))

    let updated: MemoryRecord[]
    if (readOnly) {
      updated = selectRecords(this.memories, this.resolve(view), false)
    } else if (!needsLegacyUpgradeOrExpiry) {
      // 常规 format-2 召回完全脱离 memories.json 写锁：仅向 memory-index.sqlite 的 retrieval_stats 原子记账，消除读写锁竞争。
      const currentView = this.resolve(view)
      const matched = selectRecords(this.memories, currentView, false)
      updated = this.recordDerivedUsage(matched, new Date(Date.now()).toISOString())
    } else {
      updated = await this.serialize(() => withFileLock(this.memoryFile, async () => {
        const document = await readDocument(this.memoryFile, parseMemories, emptyMemories)
        const preferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
        if (!isDeepStrictEqual(this.preferences, preferences)) {
          this.preferences = preferences
          this.prefsGeneration += 1
        }
        signal?.throwIfAborted()
        const currentView = this.resolve(view)
        const settled = settleExpiredRecords(document)
        const matched = selectRecords(document, currentView, true)
        if (settled.size === 0 && matched.length === 0) {
          this.memories = document
          return []
        }
        const contentChanged = settled.size > 0 || !isDeepStrictEqual(stripUsage(this.memories), stripUsage(document))
        this.applyDerivedUsageInPlace(document)
        await this.upgrade(document)
        signal?.throwIfAborted()
        await writeFileAtomic(this.memoryFile, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
        this.memories = document
        for (const id of settled) this.semanticIndex.invalidate(id)
        if (settled.size > 0) {
          const settledIds = [...settled]
          this.purgeDerivedCards(settledIds)
          const diskHead = await readCommitHead(this.directory)
          const nextCommitSeq = this.computeNextCommitSeq(document, diskHead)
          const firstSettled = document.records.find(r => settled.has(r.id))
          const head = await appendMemoryOpAndHead(this.directory, {
            commitSeq: nextCommitSeq,
            txId: `tx_${randomUUID().slice(0, 12)}`,
            at: new Date().toISOString(),
            op: 'EXPIRE',
            scopeKey: firstSettled ? scopeKeyOf(firstSettled.scope) : 'global',
            recordIds: settledIds,
            replacesVersionIds: [],
            derivedFromVersionIds: [],
            summary: `到期结算 ${String(settled.size)} 条记忆`,
          }, this.instanceId).catch(() => undefined)
          this.commitSeq = Math.max(this.commitSeq, head?.commitSeq ?? nextCommitSeq)
          this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
          await syncMaterializedCards(this.directory, document.records, settled, this.workspaceAnchors).catch(() => {})
        }
        if (matched.length > 0) {
          const stats = this.runtimeDb.recordRetrievalStats(
            matched.map(r => ({ id: r.id, baseUseCount: Math.max(0, r.useCount - 1) })),
            matched[0]?.lastUsedAt,
          )
          for (const row of matched) {
            const persisted = stats.get(row.id)
            const prevStat = this.retrievalStatsCache.get(row.id)
            this.retrievalStatsCache.set(row.id, {
              count: Math.max(row.useCount, persisted?.count ?? row.useCount),
              lastRetrievedAt: newerIsoTimestamp(row.lastUsedAt, persisted?.lastRetrievedAt ?? row.lastUsedAt),
              utilityScore: prevStat?.utilityScore ?? 0,
            })
            this.dirtyUsageIds.delete(row.id)
          }
        }
        if (contentChanged) {
          this.changed()
        } else {
          this.revision += 1
          for (const observer of this.observers) observer()
        }
        return matched.map(row => this.overlayUsage(row))
      }, lockOptions(signal)), signal)
    }

    return {
      mode,
      ...(reason === undefined ? {} : { reason }),
      records: updated,
      embedded,
      missing,
      complete,
    }
  }

  /**
   * 仅对最终返回给模型的召回条目记录使用统计（供二次过滤/精排后的 `avenlo_memory_search` 调用，
   * 避免被淘汰候选也误刷 `useCount` / `lastUsedAt`）；常规 format-2 下直接写入派生表零主文件写锁。
   */
  async recordMatchedUsage(
    ids: readonly MemoryId[],
    view: MemoryView,
    signal?: AbortSignal,
  ): Promise<MemoryRecord[]> {
    signal?.throwIfAborted()
    if (ids.length === 0) return []
    if (this.memories.format >= 2) {
      const currentView = this.resolve(view)
      const active = memoryValidity(this.memories)
      const matched: MemoryRecord[] = []
      const seen = new Set<MemoryId>()
      for (const id of ids) {
        if (seen.has(id)) continue
        seen.add(id)
        const row = this.memories.records.find(candidate => candidate.id === id)
        if (row === undefined || !active(row.id) || !inScope(row.scope, currentView)) continue
        matched.push(row)
      }
      return this.recordDerivedUsage(matched, new Date(Date.now()).toISOString())
    }
    return this.serialize(() => withFileLock(this.memoryFile, async () => {
      const document = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      const preferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      if (!isDeepStrictEqual(this.preferences, preferences)) {
        this.preferences = preferences
        this.prefsGeneration += 1
      }
      signal?.throwIfAborted()
      const currentView = this.resolve(view)
      const active = memoryValidity(document)
      const now = new Date(Date.now()).toISOString()
      const matched: MemoryRecord[] = []
      const seen = new Set<MemoryId>()
      for (const id of ids) {
        if (seen.has(id)) continue
        seen.add(id)
        const row = document.records.find(candidate => candidate.id === id)
        if (row === undefined || !active(row.id) || !inScope(row.scope, currentView)) continue
        row.lastUsedAt = newerIsoTimestamp(this.effectiveLastUsedAtOf(row), now)
        row.useCount = this.effectiveUseCountOf(row) + 1
        matched.push(row)
      }
      if (matched.length === 0) {
        this.memories = document
        return []
      }
      this.applyDerivedUsageInPlace(document)
      await this.upgrade(document)
      signal?.throwIfAborted()
      await writeFileAtomic(this.memoryFile, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.memories = document
      this.runtimeDb.recordRetrievalStats(matched.map(r => ({ id: r.id, baseUseCount: Math.max(0, r.useCount - 1) })), now)
      for (const row of matched) {
        const prevStat = this.retrievalStatsCache.get(row.id)
        this.retrievalStatsCache.set(row.id, {
          count: row.useCount,
          lastRetrievedAt: row.lastUsedAt,
          utilityScore: prevStat?.utilityScore ?? 0,
        })
        this.dirtyUsageIds.delete(row.id)
      }
      this.revision += 1
      for (const observer of this.observers) observer()
      return matched.map(row => this.overlayUsage(row))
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
    return this.memories.records.filter(row => inScope(row.scope, view)).map(row => this.overlayUsage(row))
  }
  /** 记忆簿只读近期条目；关联事实必须仍有效且在当前可见范围。
   * @param view - Host 解析的当前会话/工作区身份；正式组合在提交时重新解析。
   * @returns 当前范围可见且依赖有效的近期要点。
   */
  recentNotes(view: MemoryView): RecentNote[] {
    view = this.resolve(view)
    return structuredClone(this.bounded(this.recent.notes).filter(note =>
      (note.sharing === 'shared' || note.source.sessionId === view.sessionId)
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
      const preferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      const recent = await readDocument(this.recentFile, parseRecent, emptyRecent)
      this.preferences = preferences
      signal?.throwIfAborted()
      const resolvedView = this.resolve(view)
      const beforeRecent = structuredClone(recent)
      const { result, invalidatedVectorIds, nextRecentNotes } = applyRevertWriteInDocument({
        document,
        recentNotes: recent.notes,
        id,
        resolvedView,
        boundNotes: (notes, memories) => this.bounded(notes, memories),
      })
      recent.notes = nextRecentNotes
      signal?.throwIfAborted()
      await this.upgrade(document)
      signal?.throwIfAborted()
      const diskHead = await readCommitHead(this.directory)
      const nextCommitSeq = this.computeNextCommitSeq(document, diskHead)
      const txId = `tx_${randomUUID().slice(0, 12)}`
      for (const restoredRow of result.restored) {
        const liveRow = document.records.find(r => r.id === restoredRow.id)
        if (liveRow !== undefined) {
          liveRow.serialNo = nextCommitSeq
          liveRow.txId = txId
          restoredRow.serialNo = nextCommitSeq
          restoredRow.txId = txId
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
        if (revertedRows.length > 0 && this.cueBuffer !== undefined) {
          try {
            await this.cueBuffer.purgeMatching(
              cue => revertedRows.some(
                row => (isSessionSource(row.source)
                  && row.source.sessionId === cue.sessionId
                  && row.source.seqs.includes(cue.seq))
                  || copies(cue.snippet, row.text),
              ),
              undefined,
            )
          } catch {
            // 记忆主档已原子提交，后置线索清理失败不覆盖本次撤销结果。
          }
        }
        const head = await appendMemoryOpAndHead(this.directory, {
          commitSeq: nextCommitSeq,
          txId,
          at: new Date().toISOString(),
          op: 'REVERT',
          scopeKey: revertedRows[0] ? scopeKeyOf(revertedRows[0].scope) : 'global',
          recordIds: [...result.affectedIds, ...result.restored.map(r => r.id)],
          replacesVersionIds: [],
          derivedFromVersionIds: [],
          summary: `撤回写入 ${String(result.affectedIds.length)} 条记忆`,
        }, this.instanceId).catch(() => undefined)
        this.commitSeq = Math.max(this.commitSeq, head?.commitSeq ?? nextCommitSeq)
        this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
        await syncMaterializedCards(
          this.directory,
          document.records,
          new Set([...result.affectedIds, ...result.restored.map(r => r.id)]),
          this.workspaceAnchors,
        ).catch(() => {})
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
      .map(record => this.overlayUsage(record))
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
    const searchIds = this.getBM25Search(this.memories, effective, prefs, this.preferences, resolvedView)
    return buildConsolidationContext({
      effective,
      preferences: this.preferences.items,
      cueTexts,
      searchIds,
      limit,
    })
  }
  /** 本地审计记录；不注册模型读取工具。
   * @returns 用户问答处理过的原草稿和决定副本。
   */
  approvals(): ApprovalRecord[] { return structuredClone(this.memories.approvals) }

  /** 列出指定草稿的演化目标在当前快照下会连带失效的活跃派生子项（供审批卡片完整展示影响范围）。 */
  affectedDerivedForDraft(
    draft: Pick<MemoryDraft, 'replaces' | 'merge' | 'conflictPeerIds'>,
    view?: MemoryView,
  ): MemoryRecord[] {
    const resolvedView = view === undefined ? undefined : this.resolve(view)
    return findAffectedDerivedForDraft(this.memories, draft, resolvedView)
  }

  /** 捕获用户将看到的精确草稿内容；只供受信 Host 问答链使用。
   * @param input - 调用方准备并标注真实来源的候选值。
   * @param view - Host解析的当前会话/工作区身份；省略时仅global草稿及引用可见，提交时重新解析。
   * @returns 登记过对象身份的精确快照。
   */
  createReview(input: MemoryId | readonly MemoryId[], view?: MemoryView): MemoryReview {
    if (view !== undefined) view = this.resolve(view)
    const ids = uniqueIds(input)
    const drafts = ids.map((id) => {
      const row = this.memories.drafts.find(item => item.id === id)
      if (row === undefined) throw new Error('memory: unknown pending draft')
      if (!inScope(row.scope ?? { kind: 'global' }, view)) throw new Error('memory: 草稿当前不可见。')
      if ([row.replaces, ...row.merge ?? [], ...row.derivedFrom ?? []].some((id) => {
        if (id === undefined) return false
        const target = this.memories.records.find(record => record.id === id)
        return target === undefined || !inScope(target.scope, view)
      })) throw new Error('memory: 草稿引用目标当前不可见，不能展示或审批。')
      return structuredClone(row)
    })
    const review: MemoryReview = Object.freeze({ id: randomUUID(), drafts })
    this.reviews.set(review, structuredClone(drafts))
    const closureHashes = new Map<MemoryId, string>()
    for (const draft of drafts) {
      const roots = closureRootsOf(draft)
      if (roots.length > 0) {
        closureHashes.set(draft.id, computeDraftEffectClosureHash(this.memories, draft, draft.scope ?? { kind: 'global' }, roots))
      }
    }
    this.reviewClosureHashes.set(review, closureHashes)
    if (view !== undefined) this.reviewViews.set(review, structuredClone(view))
    return review
  }

  /** 提交同次 Host 问答的单条/批量选择；伪造、重放或内容变化均拒绝。
   * @param review - 本实例登记的精确草稿快照，只能消费一次。
   * @param decision - 同次官方问答中逐条批准/拒绝的选择。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 实际提交的批准/拒绝身份。
   */
  async completeReview(review: MemoryReview, decision: MemoryDecision, signal?: AbortSignal): Promise<MemoryDecision> {
    const expected = this.reviews.get(review)
    if (expected === undefined || !isDeepStrictEqual(expected, review.drafts)) throw new Error('memory: invalid or consumed review')
    const requested = new Set(review.drafts.map(item => item.id))
    const chosen = [...decision.approve, ...decision.reject]
    if (new Set(chosen).size !== chosen.length || chosen.some(id => !requested.has(id))) throw new Error('memory: decision does not match review')
    const { result, approvedReplacement, replacedIds } = await this.mutate((document) => {
      const current = review.drafts.map(item => document.drafts.find(draft => draft.id === item.id))
      if (current.some(item => item === undefined) || !isDeepStrictEqual(current, expected)) throw new Error('memory: reviewed draft changed or was already decided')
      const at = new Date().toISOString()
      const evolutionsBefore = document.evolutions.length
      for (const id of decision.approve) {
        const draft = requireFound(document.drafts.find(item => item.id === id), 'memory: reviewed draft changed or was already decided')
        validateReferences(document, draft)
        const roots = closureRootsOf(draft)
        if (roots.length > 0) {
          const actualClosureHash = computeDraftEffectClosureHash(document, draft, draft.scope ?? { kind: 'global' }, roots)
          const reviewedClosureHash = this.reviewClosureHashes.get(review)?.get(draft.id)
          // 仅比对本次向用户展示并确认的 reviewedClosureHash：既拦截 createReview 之后的审批洗白，又允许预审前发生合法变动时通过重新审阅解锁。
          if (reviewedClosureHash !== undefined && actualClosureHash !== reviewedClosureHash) {
            throw new Error('memory: 审批影响闭包已变化（存在新增关联依赖或目标已失效），请重新审阅后再确认。')
          }
        }
        const captured = this.reviewViews.get(review)
        const view = captured === undefined ? undefined : this.resolve(captured)
        applyEvolution(document, draft, review.id, view)
      }
      const addedEvos = document.evolutions.slice(evolutionsBefore)
      const nextApprovedReplacement = addedEvos.length > 0
      const replacedIds = [...new Set(addedEvos.flatMap(evo => evo.oldIds))]
      document.drafts = document.drafts.filter(item => !chosen.includes(item.id))
      document.approvals.push({ id: review.id, at, drafts: structuredClone(review.drafts),
        approve: [...decision.approve], reject: [...decision.reject] })
      return {
        result: { approve: [...decision.approve], reject: [...decision.reject] },
        approvedReplacement: nextApprovedReplacement,
        replacedIds,
      }
    }, signal)
    this.reviews.delete(review)
    this.reviewViews.delete(review)
    this.reviewClosureHashes.delete(review)
    if (approvedReplacement) {
      this.onMemoryChanged?.({ kind: 'correct', ...(replacedIds.length > 0 ? { affectedIds: replacedIds } : {}) })
    }
    if (result.approve.length > 0) {
      this.onMemoryUpdated?.({ kind: 'approve' })
    }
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
      const preferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      const recent = await readDocument(this.recentFile, parseRecent, emptyRecent)
      this.preferences = preferences
      signal?.throwIfAborted()
      if (view !== undefined) {
        view = this.resolve(view)
        if (ids.some((id) => { const row = document.records.find(row => row.id === id); return row === undefined || !inScope(row.scope, view) })) throw new Error('memory: 忘记目标已不在当前可见范围。')
      }
      if (expected !== undefined && expected.some((record) => {
        const row = document.records.find(candidate => candidate.id === record.id)
        return row === undefined || !isDeepStrictEqual(contentRevision(row), contentRevision(record))
      })) {
        throw new Error('memory: 条目已变化，请重新确认忘记范围。')
      }
      const { ids: affected, roots } = forgetAffected(document, ids)
      for (const record of document.records) {
        if (!affected.has(record.id)) continue
        record.status = roots.has(record.factId) ? 'deleted' : 'invalidated'
        record.invalidatedBy = ids[0]
      }
      const forgotten = document.records.filter(record => affected.has(record.id))
      recent.notes = this.bounded(recent.notes.filter(note =>
        !(note.memoryIds ?? []).some(id => affected.has(id))
        && !forgotten.some(record => sameSource(note.source, record.source) || copies(note.text, record.text)),
      ), document)
      signal?.throwIfAborted()
      await this.upgrade(document)
      signal?.throwIfAborted()
      // 先原子提交权威真源 memories.json，成功后再更新 recent.json；即使第二步失败，重读时 bounded 也会过滤失效引用。
      await writeFileAtomic(this.memoryFile, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.memories = document
      for (const id of affected) this.semanticIndex.invalidate(id)
      this.purgeDerivedCards([...affected])
      try {
        await writeFileAtomic(this.recentFile, `${JSON.stringify(recent, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
        this.recent = recent
        if (forgotten.length > 0 && this.cueBuffer !== undefined) {
          try {
            await this.cueBuffer.purgeMatching(
              cue => forgotten.some(
                row => (isSessionSource(row.source)
                  && row.source.sessionId === cue.sessionId
                  && row.source.seqs.includes(cue.seq))
                  || copies(cue.snippet, row.text),
              ),
              undefined,
            )
          } catch {
            // 权威主档已落盘，后置线索清理异常不得掩盖已完成忘记。
          }
        }
        const diskHead = await readCommitHead(this.directory)
        const nextCommitSeq = this.computeNextCommitSeq(document, diskHead)
        const head = await appendMemoryOpAndHead(this.directory, {
          commitSeq: nextCommitSeq,
          txId: `tx_${randomUUID().slice(0, 12)}`,
          at: new Date().toISOString(),
          op: 'FORGET',
          scopeKey: forgotten[0] ? scopeKeyOf(forgotten[0].scope) : 'global',
          recordIds: [...affected],
          replacesVersionIds: [],
          derivedFromVersionIds: [],
          summary: `忘记 ${String(affected.size)} 条记忆`,
        }, this.instanceId).catch(() => undefined)
        this.commitSeq = Math.max(this.commitSeq, head?.commitSeq ?? nextCommitSeq)
        this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
        await syncMaterializedCards(this.directory, document.records, affected, this.workspaceAnchors).catch(() => {})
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
      directory: this.directory,
      memories: this.memories,
      preferences: this.preferences.items,
      recent: this.bounded(this.recent.notes),
      embeddingFields: this.embeddingOverviewFields(),
      overlayUsage: row => this.overlayUsage(row),
      filter,
      pendingPage,
      approvedPage,
      historyPage,
      evolutionPage,
      query,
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
    return { ok: issues.length === 0, records: document.records.length, drafts: document.drafts.length,
      evolutions: document.evolutions.length, issues }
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
    if (update.importance !== undefined && (!Number.isInteger(update.importance) || update.importance < 0 || update.importance > 100)) throw new Error('memory: invalid importance')
    return this.serialize(() => withFileLock(this.memoryFile, () => withFileLock(this.preferencesFile, async () => {
      const memories = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      const active = memoryValidity(memories), record = memories.records.find(item => item.id === id && active(item.id))
      if (record === undefined) throw new Error('memory: 事实已失效或不存在。')
      if (view !== undefined && !inScope(record.scope, this.resolve(view))) throw new Error('memory: 事实在此会话中不可见。')
      const document = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      const index = document.items.findIndex(item => item.factId === record.factId), current = document.items[index] ?? null
      if (!isDeepStrictEqual(current, expected)) throw new Error('memory: 排序设置已变化，请刷新后重试。')
      const next = { factId: record.factId, pinned: update.pinned ?? current?.pinned ?? false,
        importance: update.importance ?? current?.importance ?? 0, updatedAt: new Date().toISOString() }
      const preferenceChanged = (current?.pinned ?? false) !== next.pinned || (current?.importance ?? 0) !== next.importance
      signal.throwIfAborted()
      if (index < 0) document.items.push(next); else document.items[index] = next
      await writeFileAtomic(this.preferencesFile, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.preferences = document; this.memories = memories
      this.changed()
      if (preferenceChanged) {
        this.onMemoryUpdated?.({ kind: 'preference' })
      }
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
    signal.throwIfAborted()
    const expected = structuredClone(this.memories)
    const id = randomUUID()
    const at = Date.now()
    const { next, result, before, after, requiresConfirmation, validateRelations } = prepareOwnerCommandInDocument({
      expected,
      command,
      planId: id,
      at,
      ...(scopeOverlap === undefined ? {} : { scopeOverlap }),
      effectiveUseCountOf: row => this.effectiveUseCountOf(row),
      effectiveLastUsedAtOf: row => this.effectiveLastUsedAtOf(row),
    })
    for (const [key, plan] of this.ownerPlans) if (at - plan.at >= 600_000) this.cancelOwner(key)
    if (this.ownerPlans.size >= 64) throw new Error('memory: too many pending owner plans')
    const cancel = () => { this.cancelOwner(id) }
    signal.addEventListener('abort', cancel, { once: true })
    this.ownerPlans.set(id, { commandKind: command.kind, expected, next, result, at, signal, validateRelations, release: () => { signal.removeEventListener('abort', cancel) } })
    return structuredClone({ id, requiresConfirmation, summary: command.kind, before, after, command })
  }

  /** 丢弃预览，取消不写入。
   * @param id - 本Host登记的计划身份。
   */
  cancelOwner(id: string): void { const plan = this.ownerPlans.get(id); if (plan) { plan.release(); this.ownerPlans.delete(id) } }

  /** 消费精确预览；文件锁下拒绝任何陈旧快照和新增到期。
   * @param id - 本Host生成的一次性身份；不接受客户端确认标志。
   * @param signal - 等待提交与原子写入开始前取消。
   * @returns 实际动作结果；跨文件忘记先提交权威真源再更新近期文件。
   */
  async commitOwner(id: string, signal: AbortSignal): Promise<MemoryOwnerResult> {
    const plan = this.ownerPlans.get(id)
    signal.throwIfAborted()
    if (!plan || Date.now() - plan.at >= 600_000) throw new Error('memory: invalid, cancelled or consumed owner plan')
    signal = AbortSignal.any([signal, plan.signal]); signal.throwIfAborted()
    const validatePlan = () => {
      if (this.ownerPlans.get(id) !== plan) throw new Error('memory: invalid, cancelled or consumed owner plan')
      plan.validateRelations()
      if (Date.now() - plan.at >= 600_000) throw new Error('memory: 预览已到期，请重新预览。')
      if (plan.expected.records.some(r => r.status === 'active' && r.expiresAt !== undefined && Date.parse(r.expiresAt) > plan.at && Date.parse(r.expiresAt) <= Date.now())) throw new Error('memory: 内容已变化，请重新预览。')
    }
    const consume = () => {
      validatePlan()
      this.cancelOwner(id)
    }
    const check = (document: MemoryDocument) => {
      validatePlan()
      if (!isDeepStrictEqual(stripUsage(document), stripUsage(plan.expected))) {
        throw new Error('memory: 内容已变化，请重新预览。')
      }
    }
    const planEventKind = plan.result.restored !== undefined
      ? 'undo' as const
      : plan.next.evolutions.length > plan.expected.evolutions.length
        ? 'correct' as const
        : undefined
    if (plan.result.forgotten === undefined) {
      const committed = await this.mutate((document) => {
        check(document)
        const next = mergeUsage(structuredClone(plan.next), document)
        this.applyDerivedUsageInPlace(next)
        Object.assign(document, next)
        const result = structuredClone(plan.result)
        if (result.write?.record !== undefined) {
          const merged = next.records.find(row => row.id === result.write?.record?.id)
          if (merged !== undefined) result.write.record = this.overlayUsage(merged)
        }
        return result
      }, signal, consume)
      if (planEventKind !== undefined) {
        const addedEvos = plan.next.evolutions.slice(plan.expected.evolutions.length)
        const ownerAffectedIds = [...new Set(addedEvos.flatMap(evo => evo.oldIds))]
        this.onMemoryChanged?.({ kind: planEventKind, ...(ownerAffectedIds.length > 0 ? { affectedIds: ownerAffectedIds } : {}) })
      }
      if (
        (plan.commandKind === 'remember' || plan.commandKind === 'changeScope')
        && committed.write?.state === 'active'
        && committed.write.duplicate !== true
      ) {
        this.onMemoryUpdated?.({ kind: 'remember' })
      } else if (plan.commandKind === 'review' && (committed.decision?.approve.length ?? 0) > 0) {
        this.onMemoryUpdated?.({ kind: 'approve' })
      }
      return committed
    }
    return this.serialize(() => withFileLock(this.memoryFile, () => withFileLock(this.recentFile, async () => {
      const document = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      const preferences = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
      const recent = await readDocument(this.recentFile, parseRecent, emptyRecent)
      this.preferences = preferences
      signal.throwIfAborted()
      check(document)
      const next = mergeUsage(structuredClone(plan.next), document)
      const forgottenIds = plan.result.forgotten
      if (forgottenIds === undefined) throw new Error('memory: missing forgotten ids')
      const { ids: affected } = forgetAffected(document, forgottenIds)
      const forgotten = document.records.filter(r => affected.has(r.id))
      recent.notes = this.bounded(recent.notes.filter(note => !(note.memoryIds ?? []).some(id => affected.has(id))
        && !forgotten.some(r => sameSource(note.source, r.source) || copies(note.text, r.text))), next)
      await this.upgrade(next)
      signal.throwIfAborted()
      consume()
      const diskHead = await readCommitHead(this.directory)
      const nextCommitSeq = this.computeNextCommitSeq(next, diskHead)
      this.applyDerivedUsageInPlace(next)
      await writeFileAtomic(this.memoryFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.memories = next
      for (const affectedId of affected) this.semanticIndex.invalidate(affectedId)
      this.purgeDerivedCards([...affected])
      try {
        await writeFileAtomic(this.recentFile, `${JSON.stringify(recent, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
        this.recent = recent
        if (forgotten.length > 0 && this.cueBuffer !== undefined) {
          try {
            await this.cueBuffer.purgeMatching(
              cue => forgotten.some(
                row => (isSessionSource(row.source)
                  && row.source.sessionId === cue.sessionId
                  && row.source.seqs.includes(cue.seq))
                  || copies(cue.snippet, row.text),
              ),
              undefined,
            )
          } catch {
            // 权威主档已落盘，后置线索清理失败不覆盖已提交忘记。
          }
        }
        const head = await appendMemoryOpAndHead(this.directory, {
          commitSeq: nextCommitSeq,
          txId: `tx_${randomUUID().slice(0, 12)}`,
          at: new Date().toISOString(),
          op: 'FORGET',
          scopeKey: forgotten[0] ? scopeKeyOf(forgotten[0].scope) : 'global',
          recordIds: [...affected],
          replacesVersionIds: [],
          derivedFromVersionIds: [],
          summary: `全局忘记 ${String(affected.size)} 条记忆`,
        }, this.instanceId).catch(() => undefined)
        this.commitSeq = Math.max(this.commitSeq, head?.commitSeq ?? nextCommitSeq)
        this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
        await syncMaterializedCards(this.directory, next.records, affected, this.workspaceAnchors).catch(() => {})
      } finally {
        this.changed()
        this.onMemoryChanged?.({ kind: 'forget', affectedIds: [...affected] })
      }
      return structuredClone(plan.result)
    }, lockOptions(signal)), lockOptions(signal)), signal)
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
      overlayUsage: row => this.overlayUsage(row),
      resolvedView,
      filter,
      pendingPage,
      approvedPage,
      historyPage,
      evolutionPage,
      query,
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
      if (index < 0) return false
      const target = document.notes[index]
      if (target === undefined) return false
      if (resolved !== undefined && target.sharing !== 'shared' && target.source.sessionId !== resolved.sessionId) {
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
      if (resolved !== undefined && target.sharing !== 'shared' && target.source.sessionId !== resolved.sessionId) {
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
    if (Buffer.byteLength(formatRecentContextText([note])) > this.maxBytes) return Promise.reject(new Error('memory: recent note exceeds complete context byte limit'))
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
    const resolvedView = view === undefined ? undefined : this.resolve(view)
    validateRecentNote(this.memories, input, resolvedView, verifiedSourceText)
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
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes?: number,
    options?: { readonly excludeDomains?: readonly MemoryDomain[] },
  ): string {
    const { byId, isValid } = this.getLiveIndex()
    return renderRecentContext({
      boundedNotes: this.bounded(this.recent.notes),
      getActiveRecord: (id) => {
        const row = byId.get(id)
        return row !== undefined && isValid(id) ? row : undefined
      },
      sessionId,
      visible,
      view,
      ...(maxBytes === undefined ? {} : { maxBytes }),
      ...(options?.excludeDomains === undefined ? {} : { excludeDomains: options.excludeDomains }),
    })
  }

  /**
   * 为新会话或压缩后的会话折叠不在当前可见窗口内的核心长期记忆（pinned + 工作区约定 + Top-5 核心用户事实 + Top-3 共同经历 + Top-2 AI 背景）。
   * 若同会话的所有相关来源均仍在 visible 窗口中则返回空串，不改变既有短要点输出与快照。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param view - 当前工作区与会话可见视角。
   * @param maxBytes - 可选的最大 UTF-8 字节预算。
   * @returns 有界的核心长期记忆上下文块，或无跨窗口核心条时返回空字符串。
   */
  renderCoreContext(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes?: number,
  ): string {
    return this.renderCoreContextInternal(sessionId, visible, view, maxBytes).text
  }

  private renderCoreContextInternal(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes?: number,
  ): { readonly text: string; readonly ids: ReadonlySet<MemoryId> } {
    return renderCoreContextFromRecords({
      approvedRecords: this.listApproved(view),
      preferences: this.preferences.items,
      maxBytesCap: this.maxBytes,
      sessionId,
      visible,
      ...(maxBytes === undefined ? {} : { maxBytes }),
    })
  }

  /**
   * 仅基于本机内存 BM25 缓存为当前轮用户输入做低延迟、零网络的 Top-K 长期记忆预召回。
   * 自动跳过已失效、仍在当前可见对话窗口内、以及已在 `<core_memory>` 中注入的条目。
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
    const cleaned = sanitizeRecallQuery(query)
    if (cleaned.length < 2 || !Number.isInteger(limit) || limit <= 0) return ''

    const defaultBudget = Math.min(this.maxBytes, 2048)
    const budget = maxBytes === undefined ? defaultBudget : Math.min(maxBytes, defaultBudget)
    if (budget <= 0) return ''

    const resolvedView = this.resolve(view)
    const active = memoryValidity(this.memories)
    const effective = this.memories.records.filter(item => active(item.id) && inScope(item.scope, resolvedView))
    if (effective.length === 0) return ''

    const preferences = new Map(this.preferences.items.map(item => [item.factId, item]))
    const { scoredSearchFn } = this.getBM25Entry(this.memories, effective, preferences, this.preferences, resolvedView)
    const { lexicalNoiseRatio, pprMinScore } = this.memoHarnessState.knobs
    return renderRelevantContextFromHits({
      sessionId,
      visible,
      effective,
      preferences,
      scoredHits: scoredSearchFn(cleaned),
      expandWithPpr: (seedWeights, visibleSet) => this.runtimeDb.expandWithBipartitePPR(seedWeights, visibleSet),
      effectiveEbbinghausScore: (record, pinned, nowMs) => this.effectiveEbbinghausScore(record, pinned, nowMs),
      utilityMultiplierOf: id => this.utilityMultiplierOf(id),
      lexicalNoiseRatio,
      pprMinScore,
      excludeIds,
      ...(excludeTexts === undefined ? {} : { excludeTexts }),
      budget,
      limit,
    })
  }

  private renderStableContextInternal(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes = this.maxBytes,
  ): { readonly text: string; readonly coreIds: ReadonlySet<MemoryId> } {
    if (maxBytes <= 0) return { text: '', coreIds: new Set() }
    const resolvedView = this.resolve(view)
    const cacheKey = buildStableContextCacheKey({
      notes: this.recent.notes,
      records: this.memories.records,
      sessionId,
      resolvedView,
      visible,
      maxBytes,
    })
    const now = Date.now()
    const cached = this.stableContextCache.get(cacheKey)
    if (
      cached !== undefined
      && cached.contentGeneration === this.contentGeneration
      && cached.prefsGeneration === this.prefsGeneration
      && cached.recentRef === this.recent
      && now < cached.minExpiresAt
    ) {
      this.stableContextCache.delete(cacheKey)
      this.stableContextCache.set(cacheKey, cached)
      return { text: cached.text, coreIds: cached.coreIds }
    }
    const parts = computeStableContextParts({
      maxBytes,
      renderCore: budget => this.renderCoreContextInternal(sessionId, visible, resolvedView, budget),
      renderRecent: budget => this.renderRecent(sessionId, visible, resolvedView, budget),
    })
    while (this.stableContextCache.size >= 16) {
      const oldest = this.stableContextCache.keys().next().value
      if (oldest === undefined) break
      this.stableContextCache.delete(oldest)
    }
    this.stableContextCache.set(cacheKey, {
      contentGeneration: this.contentGeneration,
      prefsGeneration: this.prefsGeneration,
      recentRef: this.recent,
      minExpiresAt: computeMinExpiresAt(this.memories, now),
      text: parts.text,
      coreIds: parts.coreIds,
    })
    return { text: parts.text, coreIds: parts.coreIds }
  }

  /**
   * 渲染稳定态会话记忆上下文（仅 `<recent_memory>` 与 `<core_memory>`），不随每轮用户输入变化，以保持 `runtime-context` KV-Cache 前缀稳定。
   * @param sessionId - 当前会话标识。
   * @param visible - 当前表面消息仍在展示中的序号集合。
   * @param view - 当前工作区与会话可见视角。
   * @param maxBytes - 可选的总 UTF-8 字节预算，默认使用 `this.maxBytes`。
   * @returns 稳定态上下文块，无内容时返回空字符串。
   */
  renderStableContext(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes = this.maxBytes,
  ): string {
    return this.renderStableContextInternal(sessionId, visible, view, maxBytes).text
  }

  /**
   * 计算带结构拆分信息的稳定态上下文快照（供根会话 KV-Cache 冻结 `<core_memory>` 并记录已投影 ID 与摘要）。
   */
  renderStableContextSnapshot(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes = this.maxBytes,
  ): {
    readonly text: string
    readonly recentText: string
    readonly coreText: string
    readonly coreIds: ReadonlySet<MemoryId>
    readonly coreSnippets: ReadonlyMap<MemoryId, string>
  } {
    if (maxBytes <= 0) {
      return { text: '', recentText: '', coreText: '', coreIds: new Set(), coreSnippets: new Map() }
    }
    const resolvedView = this.resolve(view)
    const parts = computeStableContextParts({
      maxBytes,
      renderCore: budget => this.renderCoreContextInternal(sessionId, visible, resolvedView, budget),
      renderRecent: budget => this.renderRecent(sessionId, visible, resolvedView, budget),
    })
    return {
      ...parts,
      coreSnippets: buildCoreSnippets(this.memories.records, parts.coreIds),
    }
  }

  /**
   * 根会话冻结期渲染：保持先前捕获的 `<core_memory>` 字节完全不变（保住前缀 KV-Cache），
   * 仅把剩余预算动态分配给 `<recent_memory>`；若配置缩小 `maxBytes` 导致冻结文本超限则安全重算。
   */
  renderStableWithFrozenCore(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    frozenCoreText: string,
    maxBytes = this.maxBytes,
  ): string {
    if (maxBytes <= 0) return ''
    const resolvedView = this.resolve(view)
    return renderStableWithFrozenCoreText({
      frozenCoreText,
      maxBytes,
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
    const { byId, isValid } = this.getLiveIndex()
    return findActiveReplacementInRecords({
      records: this.memories.records,
      byId,
      isValid,
      oldId,
      ...(resolvedView === undefined ? {} : { resolvedView }),
    })
  }

  /**
   * 列出当前应纳入 `<core_memory>` 的有效核心条目摘要（供冻结期以轻量 `<memory_update>` 增量通知中途新增偏好，不击穿前缀缓存）。
   */
  listActiveCoreCandidates(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    maxBytes = this.maxBytes,
  ): readonly {
    readonly id: MemoryId
    readonly category: MemoryCategory
    readonly scope: MemoryScope['kind']
    readonly text: string
    readonly truncated: boolean
  }[] {
    if (maxBytes <= 0) return []
    const resolvedView = this.resolve(view)
    // 与 renderStableContextSnapshot 采用完全一致的 <recent_memory> 剩余预算分配，防止首轮因预算口径差异误发 <memory_update>。
    const { coreIds } = computeStableContextParts({
      maxBytes,
      renderCore: budget => this.renderCoreContextInternal(sessionId, visible, resolvedView, budget),
      renderRecent: budget => this.renderRecent(sessionId, visible, resolvedView, budget),
    })
    return buildActiveCoreCandidates(this.memories.records, coreIds)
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
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    query: string,
    view: MemoryView = { sessionId },
    maxBytes?: number,
    limit = 3,
    stableMaxBytes = this.maxBytes,
  ): string {
    if (query.trim().length < 2) return ''
    const { coreIds } = this.renderStableContextInternal(sessionId, visible, view, stableMaxBytes)
    return this.renderRelevantContext(sessionId, visible, query, view, coreIds, maxBytes, limit)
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
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    query: string,
    view: MemoryView = { sessionId },
    maxBytes?: number,
    limit = 3,
    stableMaxBytes = this.maxBytes,
    signal?: AbortSignal,
    excludeTexts?: ReadonlySet<string>,
    overrideExcludeIds?: ReadonlySet<MemoryId>,
  ): Promise<string> {
    const cleaned = sanitizeRecallQuery(query)
    if (cleaned.length < 2 || !Number.isInteger(limit) || limit <= 0) return ''
    const coreIds = overrideExcludeIds ?? this.renderStableContextInternal(sessionId, visible, view, stableMaxBytes).coreIds
    if (this.resolveEmbeddingFn().mode === 'lexical') {
      return this.renderRelevantContext(sessionId, visible, cleaned, view, coreIds, maxBytes, limit, excludeTexts)
    }
    const defaultBudget = Math.min(this.maxBytes, 2048)
    const budget = maxBytes === undefined ? defaultBudget : Math.min(maxBytes, defaultBudget)
    if (budget <= 0) return ''
    const maxHits = Math.min(limit, 5)
    const candidateLimit = Math.min(20, Math.max(maxHits * 4, 16))
    const timeoutSignal = AbortSignal.timeout(1500)
    const combinedSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
    try {
      const outcome = await this.recallDetailed(cleaned, view, undefined, candidateLimit, combinedSignal, { readOnly: true })
      if (outcome.mode === 'keyword' || outcome.records.length === 0) {
        return this.renderRelevantContext(sessionId, visible, cleaned, view, coreIds, maxBytes, limit, excludeTexts)
      }
      return rankAndFormatAsyncRecalledContext({
        records: outcome.records,
        preferences: this.preferences.items,
        sessionId,
        visible,
        coreIds,
        ...(excludeTexts === undefined ? {} : { excludeTexts }),
        utilityMultiplierOf: id => this.utilityMultiplierOf(id),
        maxHits,
        budget,
      })
    } catch {
      signal?.throwIfAborted()
      return this.renderRelevantContext(sessionId, visible, cleaned, view, coreIds, maxBytes, limit, excludeTexts)
    }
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
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView = { sessionId },
    query = '',
    maxBytes = this.maxBytes,
  ): string {
    return renderTurnContextWithBudget({
      query,
      maxBytes,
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
    if (
      retained.length === this.recent.notes.length
      && retained.every((note, idx) => note.id === this.recent.notes[idx]?.id)
    ) {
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
    if (this.cueBuffer === undefined) return Promise.resolve(undefined)
    return this.cueBuffer.recordUserMessage(sessionId, seq, text, signal)
  }

  /**
   * 0-Token 记录桌宠自由聊等轻量对话中的用户情境线索至 cues.json。
   * @param payload - 桌宠标识、用户输入文本及可选会话上下文。
   * @param signal - 可选取消信号。
   * @returns 入环线索副本或 undefined。
   */
  recordEphemeralCue(
    payload: Parameters<CueBuffer['recordEphemeralCue']>[0],
    signal?: AbortSignal,
  ): Promise<MemoryCue | undefined> {
    if (this.cueBuffer === undefined) return Promise.resolve(undefined)
    return this.cueBuffer.recordEphemeralCue(payload, signal)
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
    if (this.cueBuffer === undefined) return Promise.resolve()
    return this.cueBuffer.noteCompactionSummary(sessionId, shadowedSeqs, signal)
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
    if (this.cueBuffer === undefined) return Promise.resolve()
    return this.cueBuffer.dismissPrompt(sessionId, signal)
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
    if (this.cueBuffer === undefined) return Promise.resolve()
    return this.cueBuffer.markConsolidated(cueIds, options, signal)
  }

  /**
   * 生成供桌宠主动引擎读取的近 7 日全局脱敏非敏感摘要（习惯、待续探索主题、约定，最多 3 条）。
   * 绝不包含会话/工作区私有记忆、已失效/已忘记记录、敏感健康财务陈述或任何凭据。
   * @param now - 可选当前毫秒时间戳。
   * @returns 最多 3 条脱敏短摘。
   */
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
      approvedRecords: this.listApproved(),
      memories: this.memories,
      preferences: this.preferences.items,
      ...(this.cueBuffer === undefined ? {} : { unconsolidatedCues: this.cueBuffer.listUnconsolidated() }),
      now,
      ...(options === undefined ? {} : { options }),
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
  getCommitSeq(): number {
    return this.commitSeq
  }

  /**
   * 后台非阻塞向量预热：仅在已配置 local/bailian/remote 嵌入且存在未缓存活跃条目时增量写入 `VectorCache`，
   * 让后续 `pre-step`（`readOnly: true`）只需嵌入 1 条查询即可命中本地缓存。
   */
  async warmVectorsAsync(
    signal?: AbortSignal,
    maxCards = 32,
  ): Promise<{ readonly warmed: number; readonly skipped: boolean }> {
    const resolved = this.resolveEmbeddingFn()
    if (resolved.mode === 'lexical') return { warmed: 0, skipped: true }
    const active = memoryValidity(this.memories)
    const now = Date.now()
    const eligible = this.memories.records
      .filter(row =>
        active(row.id)
        && row.mastery !== 'mastered'
        && row.mastery !== 'resolved'
        && (row.expiresAt === undefined || Date.parse(row.expiresAt) > now)
        && (resolved.mode === 'local' || resolved.isScopeAuthorized(row.scope)),
      )
      .sort((a, b) => this.effectiveLastUsedAtOf(b).localeCompare(this.effectiveLastUsedAtOf(a)) || b.createdAt.localeCompare(a.createdAt))
    if (eligible.length === 0) return { warmed: 0, skipped: true }

    const candidates: SemanticCandidate[] = eligible.map(item => ({
      id: item.id,
      revision: semanticRevision(item),
      text: item.text,
    }))
    const scopeById = new Map<string, MemoryScope>(eligible.map(item => [item.id, item.scope]))
    const effectiveSignal = signal ?? new AbortController().signal
    const warmed = await this.semanticIndex.warm(candidates, {
      fingerprint: resolved.fingerprint,
      embedBatch: resolved.mode === 'local'
        ? resolved.embedBatch
        : (texts, abortSignal, meta) => {
          const batchScopes = meta?.candidateIds?.map(id => scopeById.get(id))
          const resolvedScopes = batchScopes !== undefined && batchScopes.every((s): s is MemoryScope => s !== undefined)
            ? batchScopes
            : []
          return resolved.embedBatch(texts, resolvedScopes, 'candidates', abortSignal)
        },
      signal: effectiveSignal,
      maxNewEmbeddings: maxCards,
      isCurrent: (id, revision) => {
        const { byId, isValid } = this.getLiveIndex()
        const targetId = memoryId(id)
        const current = byId.get(targetId)
        return current !== undefined
          && isValid(targetId)
          && semanticRevision(current) === revision
          && (resolved.mode === 'local' || resolved.isScopeAuthorized(current.scope))
      },
    })
    return { warmed, skipped: false }
  }

  /** 访问可删重建的 SQLite 派生运行时内核（供巩固租约、模型别名索引与 2-hop 二分图使用）。 */
  getRuntimeDb(): MemoryRuntimeDb {
    return this.runtimeDb
  }

  /** 批量更新异步模型展开的双语别名/标签/摘要索引，立即同步 2-hop PPR 实体图边并刷新本地 BM25 词袋缓存。 */
  applyModelIndexEntries(entries: readonly MemoryIndexEntry[]): void {
    if (entries.length === 0) return
    this.runtimeDb.saveModelIndexEntries(entries)
    const entryIds = new Set<string>()
    for (const entry of entries) {
      entryIds.add(entry.id)
      this.modelIndexCache.set(entry.id, {
        summary: entry.summary ?? '',
        aliases: entry.aliases,
        tags: entry.tags,
        enrichedBy: entry.enrichedBy,
        revisionHash: entry.revisionHash,
      })
      this.tokenCache.delete(entry.id)
    }
    const active = memoryValidity(this.memories)
    const enrichedRecords = this.memories.records.filter(r => entryIds.has(r.id) && active(r.id))
    if (enrichedRecords.length > 0) {
      this.runtimeDb.syncRecords(enrichedRecords, this.commitSeq > 0 ? this.commitSeq : undefined)
    }
    this.lastModelIndexRevision = this.runtimeDb.getModelIndexRevision()
    this.runtimeDb.invalidateGraphCache()
    this.bm25Cache.clear()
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
    const headProbeAdvanced = headProbe !== undefined && headProbe.commitSeq > this.commitSeq
    const dbProbeAdvanced = dbSeqProbe !== undefined && dbSeqProbe > this.lastMetaCommitSeq
    const modelProbeChanged = modelRevProbe !== undefined && modelRevProbe !== this.lastModelIndexRevision
    if (!headProbeAdvanced && !dbProbeAdvanced && !modelProbeChanged) {
      return false
    }
    return this.serialize(async () => {
      const head = await readCommitHead(this.directory)
      const dbCommitSeq = this.runtimeDb.tryGetMetaCommitSeq(!readOnly)
      const modelIndexRev = this.runtimeDb.tryGetModelIndexRevision(!readOnly)
      const headAdvanced = head !== undefined && head.commitSeq > this.commitSeq
      const dbAdvanced = dbCommitSeq !== undefined && dbCommitSeq > this.lastMetaCommitSeq
      const modelIndexChanged = modelIndexRev !== undefined && modelIndexRev !== this.lastModelIndexRevision
      if (!headAdvanced && !dbAdvanced && !modelIndexChanged) return false
      if (headAdvanced || dbAdvanced) {
        const freshMemories = await readDocument(this.memoryFile, parseMemories, emptyMemories)
        const freshPrefs = await readDocument(this.preferencesFile, parsePreferences, emptyPreferences)
        const freshRecent = await readDocument(this.recentFile, parseRecent, emptyRecent)
        const diskSeq = Math.max(head?.commitSeq ?? 0, dbCommitSeq ?? 0)
        if (diskSeq < this.commitSeq) return false
        const prevById = new Map(this.memories.records.map(r => [r.id, contentRevision(r)]))
        this.memories = freshMemories
        this.preferences = freshPrefs
        this.recent = { ...freshRecent, notes: this.bounded(freshRecent.notes, freshMemories) }
        this.commitSeq = Math.max(this.commitSeq, diskSeq)
        const freshIds = new Set<string>(freshMemories.records.map(r => r.id))
        for (const row of freshMemories.records) {
          const prev = prevById.get(row.id)
          if (prev === undefined || !isDeepStrictEqual(prev, contentRevision(row))) {
            this.semanticIndex.invalidate(row.id, { memoryOnly: readOnly })
          }
        }
        for (const prevId of prevById.keys()) {
          if (!freshIds.has(prevId)) this.semanticIndex.invalidate(prevId, { memoryOnly: readOnly })
        }
        if (dbCommitSeq !== undefined) {
          this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, dbCommitSeq)
        }
      }
      const loadedModelIndex = this.runtimeDb.tryLoadModelIndexMap(!readOnly)
      if (loadedModelIndex !== undefined) {
        this.modelIndexCache.clear()
        for (const [cardId, entry] of loadedModelIndex.entries()) {
          this.modelIndexCache.set(cardId, entry)
        }
        if (modelIndexRev !== undefined) {
          this.lastModelIndexRevision = modelIndexRev
        }
      }
      const freshStats = this.runtimeDb.loadRetrievalStats()
      const activeFreshIds = new Set<MemoryId>()
      const activeAfterSync = memoryValidity(this.memories)
      for (const row of this.memories.records) {
        if (activeAfterSync(row.id)) activeFreshIds.add(row.id)
      }
      for (const existingId of [...this.retrievalStatsCache.keys()]) {
        if (!activeFreshIds.has(existingId)) {
          this.retrievalStatsCache.delete(existingId)
          this.dirtyUsageIds.delete(existingId)
        }
      }
      for (const [cardId, stat] of freshStats.entries()) {
        if (!activeFreshIds.has(cardId)) continue
        const cur = this.retrievalStatsCache.get(cardId)
        this.retrievalStatsCache.set(cardId, {
          count: Math.max(cur?.count ?? 0, stat.count),
          lastRetrievedAt: cur === undefined ? stat.lastRetrievedAt : newerIsoTimestamp(cur.lastRetrievedAt, stat.lastRetrievedAt),
          utilityScore: stat.utilityScore,
        })
      }
      this.memoHarnessState = parseMemoHarnessState(this.runtimeDb.getMetaValue('memo_harness_state'))
      this.runtimeDb.invalidateGraphCache()
      this.changed()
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
    const outcome = await this.mutate((document) => {
      const resolvedView = view === undefined ? undefined : this.resolve(view)
      return applyCausalRollbackInDocument({
        document,
        targetTxIdOrRecordId,
        ...(resolvedView === undefined ? {} : { resolvedView }),
        anchorLabelForScope: scope => this.anchorLabelForScope(scope),
      })
    }, signal, undefined, 'COMPENSATE')
    this.purgeDerivedCards([...outcome.contaminatedIds])
    if (outcome.restored.length > 0) this.runtimeDb.syncRecords(outcome.restored, this.commitSeq)
    this.lastMetaCommitSeq = Math.max(this.lastMetaCommitSeq, this.runtimeDb.getMetaCommitSeq())
    this.onMemoryChanged?.({ kind: 'undo', affectedIds: [...outcome.contaminatedIds] })
    return outcome
  }

  /**
   * 一等原子挪窝/重新归类/一键升格全局（完整保留 `factId`、创建时间与演化审计链）。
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
    const updated = await this.mutate((document) => {
      const resolvedView = view === undefined ? undefined : this.resolve(view)
      return applyMoveOrPromoteInDocument({
        document,
        id,
        update,
        ...(resolvedView === undefined ? {} : { resolvedView }),
        ...(scopeOverlap === undefined ? {} : { scopeOverlap }),
        anchorLabelForScope: scope => this.anchorLabelForScope(scope),
      })
    }, signal, undefined, 'MOVE')
    this.onMemoryChanged?.({ kind: 'correct', affectedIds: [id] })
    return updated
  }

  /**
   * 推进学习域 FSRS-6 复测状态（1=Again 2=Hard 3=Good 4=Easy）；
   * 仅当跨间隔成功复测 >=2 次且稳定性 >=21 天时才晋升 `mastered`。
   */
  async recordStudyReview(
    id: MemoryId,
    rating: 1 | 2 | 3 | 4,
    view?: MemoryView,
    signal?: AbortSignal,
  ): Promise<{ readonly record: MemoryRecord; readonly promotedToMastered: boolean }> {
    const rawRating: number = rating
    if (rawRating !== 1 && rawRating !== 2 && rawRating !== 3 && rawRating !== 4) {
      throw new Error('memory: rating 必须为 1(Again)、2(Hard)、3(Good) 或 4(Easy)。')
    }
    const out = await this.mutate((document) => {
      const resolvedView = view === undefined ? undefined : this.resolve(view)
      return applyStudyReviewInDocument({
        document,
        id,
        rating,
        ...(resolvedView === undefined ? {} : { resolvedView }),
      })
    }, signal, undefined, 'REVIEW')
    this.onMemoryUpdated?.({ kind: 'remember' })
    return out
  }

  /** 按 FSRS-6 反向紧迫度（1 - R(t)）列出已到期或濒临遗忘的学习域错题/薄弱点。 */
  listDueStudyReviews(view: MemoryView, limit = 5, nowMs = Date.now()): { readonly record: MemoryRecord; readonly urgency: number }[] {
    return selectDueStudyReviews(this.listApproved(this.resolve(view)), limit, nowMs)
  }

  /** 渲染独立学习域到期复习槽 `<study_review_due>`（仅在学习语境或显式查询时使用，不打扰编码心流）。 */
  renderDueStudyContext(view: MemoryView, limit = 3, nowMs = Date.now()): string {
    return formatDueStudyContext(this.listDueStudyReviews(view, limit, nowMs))
  }

  /** 扫描本地 `files/cards/*.md` 的外部编辑器修改（覆盖全部作用域活跃卡，返回只读 Diff 预览与 >50% 删改熔断标志）。 */
  async scanLocalCardEdits(): Promise<MemoryCardScanReport> {
    const active = memoryValidity(this.memories)
    const allActive = this.memories.records.filter(row => active(row.id))
    return scanLocalCardEdits(this.directory, allActive)
  }

  /** 受控提交经用户预览确认的本地卡片编辑（忽略越权头修改，强走服务端防误删熔断与 refuseSecrets）。 */
  async commitLocalCardEdits(
    diffs: readonly MemoryCardEditDiff[],
    signal?: AbortSignal,
    scopeOverlap?: (first: MemoryScope, second: MemoryScope) => boolean,
  ): Promise<{ readonly updated: number; readonly deleted: number; readonly skipped: number }> {
    const active = memoryValidity(this.memories)
    const totalActive = this.memories.records.filter(row => active(row.id)).length
    const pendingDeletes = diffs.filter(d => d.kind === 'deleted' && d.blockedReason === undefined)
    if (totalActive >= 4 && pendingDeletes.length / totalActive > 0.5) {
      throw new Error('memory: 触发防误删熔断（批量删除超过 50%），已拒绝提交。')
    }
    let updated = 0
    let deleted = 0
    let skipped = 0
    for (const diff of diffs) {
      if (diff.blockedReason !== undefined) {
        skipped += 1
        continue
      }
      switch (diff.kind) {
        case 'deleted': {
          try {
            await this.forget(diff.id, signal)
            deleted += 1
          } catch {
            skipped += 1
          }
          break
        }
        case 'modified': {
          if (diff.newText !== undefined) {
            try {
              refuseSecrets(diff.newText)
              await this.moveOrPromote(diff.id, { text: diff.newText }, undefined, signal, scopeOverlap)
              updated += 1
            } catch {
              skipped += 1
            }
          }
          break
        }
      }
    }
    return { updated, deleted, skipped }
  }

  /** 子代理向隔离提案箱追加候选（严禁直写主真源；返回是否真实落盘）。 */
  enqueueSubagentProposal(record: Omit<SubagentProposalRecord, 'status'>): boolean {
    return this.runtimeDb.enqueueSubagentProposal(record)
  }

  /** 列出主会话待结算的子代理提案。 */
  listPendingSubagentProposals(rootSessionId: string): SubagentProposalRecord[] {
    return this.runtimeDb.listPendingSubagentProposals(rootSessionId)
  }

  /**
   * 主代理 Lead-Gate 确定性结算器（SWMR + multi-CaMeL + Abstain 矛盾弃权）：
   * - 规范/决策/全局/受外部污点污染提案绝不自动生效，统一转入 `drafts[]`；
   * - 两个子代理就同一槽位提出不同内容时强制 Abstain 并列送入草稿；
   * - 无冲突且来自可信子代理的低危工作区 `pitfall`/`reference` 直接以一等 `kind: 'subagent-proposal'` 落盘。
   */
  async settleSubagentProposals(
    rootSessionId: SessionId,
    view: MemoryView,
    signal?: AbortSignal,
  ): Promise<{ readonly committed: MemoryRecord[]; readonly drafts: MemoryDraft[]; readonly abstained: number }> {
    const prev = this.settleLocks.get(rootSessionId) ?? Promise.resolve()
    const run = prev.then(() => this.settleSubagentProposalsLocked(rootSessionId, view, signal))
    const cleanup = run.then(() => {}, () => {}).finally(() => {
      if (this.settleLocks.get(rootSessionId) === cleanup) {
        this.settleLocks.delete(rootSessionId)
      }
    })
    this.settleLocks.set(rootSessionId, cleanup)
    return run
  }

  private async settleSubagentProposalsLocked(
    rootSessionId: SessionId,
    view: MemoryView,
    signal?: AbortSignal,
  ): Promise<{ readonly committed: MemoryRecord[]; readonly drafts: MemoryDraft[]; readonly abstained: number }> {
    const resolvedView = this.resolve(view)
    const pending = this.runtimeDb.listPendingSubagentProposals(rootSessionId)
    if (pending.length === 0) return { committed: [], drafts: [], abstained: 0 }

    const plan = planSubagentSettlement(pending, rootSessionId, resolvedView)
    for (const rejectedId of plan.rejectedIds) {
      this.runtimeDb.markSubagentProposalStatus(rejectedId, 'rejected')
    }

    const committed: MemoryRecord[] = []
    const drafts: MemoryDraft[] = []
    let abstained = 0

    for (const entry of plan.entries) {
      try {
        if (entry.requiresReview) {
          const draft = await this.propose(entry.proposal, signal, resolvedView, entry.sourceText, false, undefined, {
            deferSensitiveConfirmation: true,
            ...(entry.draftReason === undefined ? {} : { draftReason: entry.draftReason }),
          })
          drafts.push(draft)
          if (entry.isSiblingConflict) abstained += 1
          for (const proposalId of entry.proposalIds) {
            this.runtimeDb.markSubagentProposalStatus(proposalId, entry.isSiblingConflict ? 'abstained' : 'settled')
          }
        } else {
          const written = await this.remember(entry.proposal, resolvedView, signal, {
            approval: 'lead-gate',
            verifiedSourceText: entry.sourceText,
            baseCommitSeq: entry.baseCommitSeq,
          })
          if (written.state === 'active' && written.record !== undefined) committed.push(written.record)
          else if (written.draft !== undefined) drafts.push(written.draft)
          for (const proposalId of entry.proposalIds) {
            this.runtimeDb.markSubagentProposalStatus(proposalId, 'settled')
          }
        }
      } catch (err) {
        if (signal?.aborted) throw err
        let effectiveMsg = err instanceof Error ? err.message : String(err)
        if (!entry.requiresReview && /(?:存在冲突|演化目标)/u.test(effectiveMsg)) {
          try {
            const conflictDraft = await this.propose(entry.proposal, signal, resolvedView, entry.sourceText, false, undefined, {
              deferSensitiveConfirmation: true,
              draftReason: 'concurrent-conflict',
            })
            drafts.push(conflictDraft)
            abstained += 1
            for (const proposalId of entry.proposalIds) {
              this.runtimeDb.markSubagentProposalStatus(proposalId, 'abstained')
            }
            continue
          } catch (fallbackErr) {
            if (signal?.aborted) throw fallbackErr
            effectiveMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)
          }
        }
        if (/(?:pending draft limit reached|EBUSY|EAGAIN|lock|timeout|timed out)/iu.test(effectiveMsg)) {
          // 瞬态容量或文件锁超时保留 pending 等待后续重试，不永久丢弃合法提案。
          continue
        }
        // 单条确定性校验失败毒丸提案隔离标 rejected，绝不阻塞同批后续合法提案。
        for (const proposalId of entry.proposalIds) {
          this.runtimeDb.markSubagentProposalStatus(proposalId, 'rejected')
        }
      }
    }
    return { committed, drafts, abstained }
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
      memories: this.memories,
      query,
      resolvedView: this.resolve(view),
      tokensFor: item => this.tokensFor(item),
      limit,
    })
  }

  /** 等待本实例已排队的写操作；业务调用的原始错误仍由其调用方处理。 */
  async idle(): Promise<void> {
    await Promise.allSettled([
      this.pending,
      this.cueBuffer?.idle() ?? Promise.resolve(),
      ...this.settleLocks.values(),
    ])
  }
  /** 关闭底层常驻 SQLite 派生向量缓存与运行时内核连接，释放内存缓存。 */
  close(): void {
    for (const id of [...this.ownerPlans.keys()]) this.cancelOwner(id)
    this.cueBuffer?.close()
    this.bm25Cache.clear()
    this.stableContextCache.clear()
    this.tokenCache.clear()
    this.retrievalStatsCache.clear()
    this.dirtyUsageIds.clear()
    this.semanticIndex.close()
    this.runtimeDb.close()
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
