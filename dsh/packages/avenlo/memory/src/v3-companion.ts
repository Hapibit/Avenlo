/**
 * Chrono-Engram Memory 4.0 伴生协调器（MemoryV3Companion）。
 * 统一托管：
 * - 情景时间线（SQLite WAL + FTS5）与历史线索按需查询；
 * - 级联遗忘墓碑（倒排索引 + 双向作用域隔离）；
 * - 因果信念波纹告警（全写路联动 + 按视图作用域隔离 + 活跃目标清理 + 空结果负缓存 + 按需忽略）；
 * - 前瞻性记忆触发器（本地时间窗 + 同轮冷却去重 + snooze）；
 * - 4 维价值评估门控 + 涌现场景缓存 + 元认知状态快照。
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { analyzeCausalBeliefRipple, type CausalRippleAlert } from './causal-belief-ripple.ts'
import { openCoreDb, resolveCoreDbPath, type AvenloCoreDbService } from './core-db.ts'
import { buildEmergentScenes, deriveMemoryScene, type MemorySceneSummary } from './emergent-scenes.ts'
import { visible as inScope } from './evolution.ts'
import { pickDefined } from './internal-helpers.ts'
import { evaluateMemoryValue, type MemoryValueCandidateInput } from './memory-governance.ts'
import {
  EpisodicTimelineStore,
  type EpisodicEventKind,
  type EpisodicEventRecord,
  type EpisodicQueryOptions,
} from './episodic-timeline.ts'
import {
  detectProspectiveIntent,
  formatProspectiveReminderBlock,
  matchProspectiveTriggers,
  normalizeProspectiveSourceKey,
  ProspectiveMemoryStore,
  type CreateProspectiveTriggerInput,
  type ProspectiveMatchContext,
  type ProspectiveTrigger,
  type ProspectiveTriggerMatch,
} from './prospective-memory.ts'
import { shouldPrioritizeMemoryWrite, scoreMemorySurprise, type SurpriseScoreResult } from './surprise-fade.ts'
import {
  evaluateEpistemicRecallState,
  formatEpistemicGateContext,
  MemoryTombstoneStore,
  type EpistemicRecallEvaluation,
  type EpistemicRecallStatus,
} from './tombstone-abstention.ts'
import type { MemoryContradictionPair, MemoryId, MemoryRecord, MemoryScope, MemoryValueAssessment, MemoryView, SessionMemoryLens } from './types.ts'
import { isCorrectionEvolution } from './write-gate.ts'

const MAX_RIPPLE_ALERTS = 16
const MAX_SCENE_CACHE = 16
const MAX_RIPPLE_CACHE = 32
const MAX_EPISTEMIC_SESSIONS = 128

/** 识别用户提问中携带的历史回溯时间线索（仅此时才检索 SQLite 情景时间线，日常对话零开销）。 */
export const HISTORICAL_TIME_CUE_RE = new RegExp([
  String.raw`(?:以前|去年|前年|当时|曾经|那时|从前|早先|之前(?:住|在|用|做|说过|提到|聊过|吃)|`,
  String.raw`\b(?:previously|used\s+to|back\s+then|last\s+year|formerly|in\s+20\d{2}|a\s+year\s+ago)\b)`,
].join(''), 'iu')

/** 判断查询文本是否包含历史回溯线索。 */
export function hasHistoricalTimeCue(query: string): boolean {
  return HISTORICAL_TIME_CUE_RE.test(query)
}

function extractHistoricalSearchTerms(query: string): string {
  const cleaned = query
    .replace(HISTORICAL_TIME_CUE_RE, ' ')
    .replace(/(?:请问|告诉我|你还记得|我|你|吗|呢|什么|哪里|在哪|是什么|是多少|怎么|为什么)/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  return cleaned.length >= 2 ? cleaned.slice(0, 120) : ''
}

/** 将命中的历史情景时间线事件格式化为受控提示词块。 */
export function formatHistoricalEpisodesBlock(episodes: readonly EpisodicEventRecord[]): string {
  if (episodes.length === 0) return ''
  const lines = episodes.slice(0, 5).map((ep, idx) => {
    const dateTag = (ep.occurredAt.slice(0, 10) || 'unknown').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    const summary = ep.summary.replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    return `${idx + 1}. [${dateTag}][${ep.kind}] ${summary}`
  })
  return `<episodic_timeline_history>\n以下是相关的历史情景时间线脉络（仅供参考时间顺序）：\n${lines.join('\n')}\n</episodic_timeline_history>`
}

/** 历史情景时间线检索视图边界（支持会话隔离、工作区滤镜、无痕模式与单条静音过滤）。 */
export interface HistoricalContextView {
  readonly sessionId?: string | SessionId | undefined
  readonly workspaceId?: string | WorkspaceId | undefined
  readonly lens?: SessionMemoryLens | undefined
  readonly mutedIds?: ReadonlySet<MemoryId> | ReadonlySet<string> | undefined
}

/** `agent/pre-step` 阶段产生的 Memory 4.0 上下文注入载荷。 */
export interface PreStepV3Enrichment {
  readonly block: string
  readonly epistemic: EpistemicRecallEvaluation
  readonly prospectiveMatches: readonly ProspectiveTriggerMatch[]
  readonly historicalEpisodes: readonly EpisodicEventRecord[]
}

/** 伴生协调器：持有三大持久化子存储（共用 `avenlo-core.sqlite`）、有界作用域缓存及因果波纹告警。 */
export class MemoryV3Companion {
  readonly episodic: EpisodicTimelineStore
  readonly tombstones: MemoryTombstoneStore
  readonly prospective: ProspectiveMemoryStore
  private readonly coreDb: AvenloCoreDbService
  private rippleAlerts: CausalRippleAlert[] = []
  private readonly dismissedAlertIds = new Set<string>()
  private readonly dismissedTargetKeys = new Set<string>()
  private dismissalsRev = -1
  private rippleVersion = 0
  get rippleGeneration(): number { return this.rippleVersion }
  private readonly rippleCache = new Map<string, readonly CausalRippleAlert[]>()
  private readonly sceneCache = new Map<string, readonly MemorySceneSummary[]>()
  private readonly epistemicBySession = new Map<string, EpistemicRecallStatus>()
  private readonly forgottenMemoryIds = new Set<string>()

  private readonly ownsCoreDb: boolean

  constructor(dirOrDbPath: string, options: { readonly onRevision?: () => void; readonly coreDb?: AvenloCoreDbService } = {}) {
    const dbPath = resolveCoreDbPath(dirOrDbPath)
    this.ownsCoreDb = options.coreDb === undefined
    this.coreDb = options.coreDb ?? openCoreDb(dbPath)
    this.episodic = new EpisodicTimelineStore(dbPath, { coreDb: this.coreDb })
    this.tombstones = new MemoryTombstoneStore(dbPath, this.coreDb)
    this.prospective = new ProspectiveMemoryStore(dbPath, {
      ...(options.onRevision ? { onMutated: options.onRevision } : {}),
      coreDb: this.coreDb,
    })
  }

  /** 在外部 `BEGIN IMMEDIATE` 事务内原子写入遗忘墓碑、清理情景时间线并记入脱敏审计摘要（纯 SQLite 写，不改动内存缓存）。 */
  recordForgetInTx(
    db: DatabaseSync,
    prepare: (sql: string) => StatementSync,
    records: readonly Pick<MemoryRecord, 'id' | 'text' | 'scope' | 'category'>[],
    reason?: string,
    view?: Pick<MemoryView, 'sessionId' | 'workspaceId'>,
  ): void {
    if (records.length === 0) return
    const forgottenIds = records.map(r => r.id)
    this.episodic.purgeByMemoryIdsInTx(db, prepare, forgottenIds)
    this.tombstones.recordForgetInTx(db, prepare, records, reason)
    this.episodic.appendEpisodeInTx(db, prepare, {
      kind: 'forget',
      summary: `已按用户请求级联遗忘 ${records.length} 条记忆（仅保留零明文墓碑指纹）`,
      ...(view?.sessionId ? { sessionId: String(view.sessionId) } : {}),
      ...(view?.workspaceId ? { workspaceId: String(view.workspaceId) } : {}),
    })
  }

  /** 在遗忘事务成功提交后更新内存已忘 ID 集合并失效受影响因果波纹告警缓存。 */
  applyForgetPostCommit(forgottenIds: readonly MemoryId[]): void {
    if (forgottenIds.length === 0) return
    this.invalidateRippleForIds(forgottenIds)
    for (const id of forgottenIds) this.forgottenMemoryIds.add(id)
  }

  /**
   * 记录被遗忘/删除记录的零明文哈希墓碑，清理受波及告警与情景时间线原文，并记入脱敏审计摘要（单事务原子提交）。
   * @param records - 被遗忘的记忆记录摘要列表。
   * @param reason - 可选遗忘原因标签。
   * @param view - 可选触发遗忘时的会话/工作区视图。
   */
  recordForget(
    records: readonly Pick<MemoryRecord, 'id' | 'text' | 'scope' | 'category'>[],
    reason?: string,
    view?: Pick<MemoryView, 'sessionId' | 'workspaceId'>,
  ): Promise<void> {
    if (records.length === 0) return Promise.resolve()
    this.coreDb.withImmediateTx((db, prepare) => {
      this.recordForgetInTx(db, prepare, records, reason, view)
    })
    this.applyForgetPostCommit(records.map(r => r.id))
    return Promise.resolve()
  }

  /**
   * 幂等对账主账本中已标记为 `deleted` / `invalidated` 的记忆记录：
   * 清理崩溃遗留的情景时间线孤立行，并补录缺失的零明文遗忘墓碑（已一致时零写盘）。
   * @param records - 主记忆账本中的全部记忆记录快照。
   * @returns 实际清理的孤立情景事件条数与补录墓碑条数。
   */
  async reconcileForgottenRecords(
    records: readonly MemoryRecord[],
  ): Promise<{ readonly purgedEpisodes: number; readonly tombstonedCount: number }> {
    const deletedIds = new Set<MemoryId>()
    for (const row of records) {
      if (row.status === 'deleted') deletedIds.add(row.id)
    }
    const forgottenRecords: MemoryRecord[] = []
    const purgedEpisodicIds: MemoryId[] = []
    for (const row of records) {
      if (row.status === 'deleted') {
        forgottenRecords.push(row)
        purgedEpisodicIds.push(row.id)
      } else if (row.status === 'invalidated') {
        purgedEpisodicIds.push(row.id)
        if (row.invalidatedBy !== undefined && deletedIds.has(row.invalidatedBy)) {
          forgottenRecords.push(row)
        }
      }
    }
    if (forgottenRecords.length === 0 && purgedEpisodicIds.length === 0) {
      return { purgedEpisodes: 0, tombstonedCount: 0 }
    }
    this.invalidateRippleForIds(purgedEpisodicIds)
    for (const rec of forgottenRecords) this.forgottenMemoryIds.add(rec.id)
    const purgedEpisodes = this.episodic.purgeByMemoryIds(purgedEpisodicIds)
    const missingTombstones = this.tombstones.findMissingForgottenRecords(forgottenRecords)
    if (missingTombstones.length === 0) {
      return { purgedEpisodes, tombstonedCount: 0 }
    }
    const created = await this.tombstones.recordForget(missingTombstones, 'reconcile-forget')
    return { purgedEpisodes, tombstonedCount: created.length }
  }

  /**
   * 仅在内存中登记主账本已删除或级联遗忘的记忆 ID（零写盘，供只读同步路径防情景重现）。
   * @param records - 主记忆账本中的全部记忆记录快照。
   */
  trackForgottenRecords(records: readonly MemoryRecord[]): void {
    const deletedIds = new Set<MemoryId>()
    for (const row of records) {
      if (row.status === 'deleted') {
        deletedIds.add(row.id)
        this.forgottenMemoryIds.add(row.id)
      }
    }
    for (const row of records) {
      if (row.status === 'invalidated' && row.invalidatedBy !== undefined && deletedIds.has(row.invalidatedBy)) {
        this.forgottenMemoryIds.add(row.id)
      }
    }
  }

  /** 检查文本是否命中未过期的遗忘墓碑（防自动抽取/做梦复活）。 */
  isTombstoned(
    text: string,
    scope?: MemoryScope,
    options: { readonly sessionId?: string; readonly workspaceId?: string } = {},
  ): boolean {
    return this.tombstones.isTombstoned(text, scope, options)
  }

  /** 对候选文本执行多因子价值评估 + Nemori 惊奇度 + 墓碑去复活联合把关。 */
  evaluateCandidateWrite(
    candidateText: string,
    activeRecords: readonly MemoryRecord[],
    options: {
      readonly scope?: MemoryScope
      readonly topic?: string
      readonly sessionId?: string
      readonly workspaceId?: string
      readonly candidate?: MemoryValueCandidateInput
    } = {},
  ): {
    readonly blockedByTombstone: boolean
    readonly surprise: SurpriseScoreResult
    readonly value: MemoryValueAssessment
    readonly prioritize: boolean
  } {
    const blockedByTombstone = this.tombstones.isTombstoned(candidateText, options.scope, {
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    })
    const surprise = scoreMemorySurprise(candidateText, activeRecords, options.topic ? { topic: options.topic } : undefined)
    const value = evaluateMemoryValue(
      options.candidate ?? {
        text: candidateText,
        ...(options.topic ? { topic: options.topic } : {}),
        ...(options.scope ? { scope: options.scope } : {}),
      },
      activeRecords,
      options.scope ? { scope: options.scope } : {},
    )
    return {
      blockedByTombstone,
      surprise,
      value,
      prioritize: !blockedByTombstone && (shouldPrioritizeMemoryWrite(surprise) || value.decision === 'commit_long_term'),
    }
  }

  /**
   * 记录新增/取代演化事件：追加情景时间线，并对取代链执行 1..3 跳因果信念波纹传播分析。
   * @param newRecords - 本次新提交生效的记忆记录列表。
   * @param supersededRecords - 本次被取代或失效的旧记忆记录列表。
   * @param allActiveRecords - 当前全部活跃记忆记录列表。
   * @param _view - 保留兼容的视图参数（情景事件按各条记录真实 `scope` 落盘，不跨作用域串联）。
   */
  onRecordsCommitted(
    newRecords: readonly MemoryRecord[],
    supersededRecords: readonly MemoryRecord[],
    allActiveRecords: readonly MemoryRecord[],
    _view?: Pick<MemoryView, 'sessionId' | 'workspaceId'>,
  ): void {
    const supersededById = new Map(supersededRecords.map(r => [r.id, r] as const))
    const retiredIds = supersededRecords.map(r => r.id)
    if (retiredIds.length > 0) this.invalidateRippleForIds(retiredIds)
    const correctionIds = new Set<MemoryId>(supersededRecords.filter(r => r.status === 'invalidated').map(r => r.id))
    for (const rec of newRecords) {
      if (isCorrectionEvolution(rec) && rec.replaces !== undefined) correctionIds.add(rec.replaces)
    }
    if (correctionIds.size > 0) this.episodic.purgeByMemoryIds([...correctionIds])
    for (const rec of newRecords) {
      const targetSuperseded = rec.replaces !== undefined
        ? supersededById.get(rec.replaces) ?? allActiveRecords.find(r => r.id === rec.replaces)
        : supersededRecords[0]
      const isCorrectionWrite = isCorrectionEvolution(rec)
        || targetSuperseded?.status === 'invalidated'
        || (supersededRecords.length > 0 && supersededRecords.every(r => r.status === 'invalidated'))
      const scene = rec.scene ?? deriveMemoryScene(rec).label
      const hasEvolved = !isCorrectionWrite && (supersededRecords.length > 0 || rec.replaces !== undefined)
      const kind: EpisodicEventKind = hasEvolved ? 'supersession' : 'memory_write'
      this.episodic.appendEpisode({
        occurredAt: rec.occurredFrom ?? rec.createdAt,
        kind,
        summary: rec.text,
        memoryIds: [rec.id],
        scene,
        ...pickDefined({ tags: rec.tags }),
        ...(rec.scope.kind === 'workspace'
          ? { workspaceId: String(rec.scope.workspaceId) }
          : rec.scope.kind === 'session'
            ? { sessionId: String(rec.scope.sessionId) }
            : {}),
      })

      const ripple = analyzeCausalBeliefRipple(rec, targetSuperseded, allActiveRecords)
      if (ripple.alert !== undefined) {
        this.pushRippleAlert(ripple.alert)
      }
    }
  }

  /** 清理因忘记、撤回、undo 或因果回滚而失效的波纹告警及其已停用目标提案。 */
  invalidateRippleForIds(retiredIds: readonly MemoryId[]): void {
    if (retiredIds.length === 0) return
    const retiredSet = new Set<MemoryId>(retiredIds)
    let changed = false
    const nextAlerts: CausalRippleAlert[] = []
    for (const alert of this.rippleAlerts) {
      if (retiredSet.has(alert.triggerRecordId)) {
        changed = true
        continue
      }
      const nextProposals = alert.proposals.filter(p => !retiredSet.has(p.targetRecordId))
      if (nextProposals.length === 0) {
        changed = true
        continue
      }
      if (nextProposals.length !== alert.proposals.length) {
        changed = true
        nextAlerts.push({ ...alert, proposals: nextProposals })
      } else {
        nextAlerts.push(alert)
      }
    }
    if (changed) this.rippleAlerts = nextAlerts
    this.bumpRippleVersion()
  }

  /** 用户在 UI 忽略指定因果波纹告警或单条下游建议（原子持久化至 `memory_ripple_dismissals` 表，重启后不再复活）。 */
  dismissRippleAlert(alertId: string, targetRecordId?: MemoryId): boolean {
    this.ensureDismissalsLoaded()
    const nowIso = new Date().toISOString()
    if (targetRecordId !== undefined) {
      const targetKey = `${alertId}:${targetRecordId}`
      this.dismissedTargetKeys.add(targetKey)
      this.rippleAlerts = this.rippleAlerts.flatMap((alert) => {
        if (alert.id !== alertId) return [alert]
        const remaining = alert.proposals.filter(p => p.targetRecordId !== targetRecordId)
        return remaining.length === 0 ? [] : [{ ...alert, proposals: remaining }]
      })
      this.persistDismissalRow(targetKey, 'target', nowIso)
      this.bumpRippleVersion()
      return true
    }
    this.dismissedAlertIds.add(alertId)
    this.rippleAlerts = this.rippleAlerts.filter(a => a.id !== alertId)
    this.persistDismissalRow(alertId, 'alert', nowIso)
    this.bumpRippleVersion()
    return true
  }

  /** 兼容接口：因果波纹忽略状态已同步提交至 SQLite 事务，调用立即完成。 */
  async flushDismissals(): Promise<void> {}

  /** 统一接入其余演化写路（OwnerCommit / Review / MoveOrPromote / Undo / Rollback）。 */
  recordEvolutionMutation(params: {
    readonly restoredOrAdded?: readonly MemoryRecord[]
    readonly oldRecords?: readonly MemoryRecord[]
    readonly retiredIds?: readonly MemoryId[]
    readonly allActiveRecords: readonly MemoryRecord[]
    readonly view?: Pick<MemoryView, 'sessionId' | 'workspaceId'>
  }): void {
    if (params.retiredIds && params.retiredIds.length > 0) {
      this.invalidateRippleForIds(params.retiredIds)
    }
    if (params.restoredOrAdded && params.restoredOrAdded.length > 0) {
      this.onRecordsCommitted(params.restoredOrAdded, params.oldRecords ?? [], params.allActiveRecords, params.view)
    }
  }

  /** 按 `contentGeneration + scope` 惰性缓存涌现主题场景（MemScenes），避免每次概览重复扫描全库。 */
  getCachedEmergentScenes(
    activeScoped: readonly MemoryRecord[],
    contentGeneration: number,
    scopeKey: string,
  ): readonly MemorySceneSummary[] {
    const cacheKey = `${contentGeneration}:${scopeKey}:${activeScoped.length}`
    const cached = this.sceneCache.get(cacheKey)
    if (cached !== undefined) return cached
    const built = buildEmergentScenes(activeScoped)
    if (this.sceneCache.size >= MAX_SCENE_CACHE) {
      const oldest = this.sceneCache.keys().next().value
      if (oldest !== undefined) this.sceneCache.delete(oldest)
    }
    this.sceneCache.set(cacheKey, built)
    return built
  }

  /** 批量追加后台线索整合产生的情景事件（如跨轮次事实凝练）。 */
  appendEpisodicNote(input: {
    readonly kind: EpisodicEventKind
    readonly summary: string
    readonly occurredAt?: string
    readonly sessionId?: string
    readonly workspaceId?: string
    readonly tags?: readonly string[]
    readonly memoryIds?: readonly MemoryId[]
    readonly scene?: string
  }): EpisodicEventRecord | undefined {
    return this.episodic.appendEpisode(input)
  }

  queryEpisodes(options?: EpisodicQueryOptions): EpisodicEventRecord[] {
    return this.episodic.queryEpisodes(options)
  }

  /**
   * 查询与历史时间线索关联的情景脉络（严格执行会话/工作区隔离、滤镜模式、静音清单与遗忘墓碑过滤）。
   * @param query - 含历史回溯线索的用户查询文本。
   * @param view - 可选会话、工作区、滤镜模式与静音清单视图边界。
   * @param limit - 返回的最大情景条数，默认 5。
   * @returns 过滤作用域、滤镜、静音与遗忘墓碑后的可见历史情景事件列表。
   */
  queryHistoricalContext(
    query: string,
    view?: HistoricalContextView,
    limit = 5,
  ): EpisodicEventRecord[] {
    if (!hasHistoricalTimeCue(query) || view?.lens === 'incognito') return []
    const searchQuery = extractHistoricalSearchTerms(query)
    const wsId = view?.workspaceId !== undefined && String(view.workspaceId).length > 0 ? String(view.workspaceId) : undefined
    const sessId = view?.sessionId !== undefined && String(view.sessionId).length > 0 ? String(view.sessionId) : undefined
    const lens = view?.lens
    const mutedIds = view?.mutedIds
    const tombstones = this.tombstones.list()
    const forgottenIds = new Set<string>(this.forgottenMemoryIds)
    for (const entry of tombstones) {
      if (entry.memoryIds !== undefined) {
        for (const id of entry.memoryIds) forgottenIds.add(id)
      }
    }
    const filterVisible = (items: readonly EpisodicEventRecord[]) => items.filter((ep) => {
      if (ep.workspaceId.length > 0 && (wsId === undefined || ep.workspaceId !== wsId)) return false
      if (ep.sessionId.length > 0 && (sessId === undefined || ep.sessionId !== sessId)) return false
      if (lens === 'workspace' && ep.workspaceId.length === 0 && ep.sessionId.length === 0) return false
      if (mutedIds !== undefined && mutedIds.size > 0 && ep.memoryIds.some(id => mutedIds.has(id))) return false
      if (ep.memoryIds.some(id => forgottenIds.has(id))) return false
      if (ep.kind !== 'forget' && tombstones.length > 0) {
        const epScope: MemoryScope = ep.workspaceId.length > 0
          ? { kind: 'workspace', workspaceId: WorkspaceId(ep.workspaceId) }
          : ep.sessionId.length > 0
            ? { kind: 'session', sessionId: SessionId(ep.sessionId) }
            : { kind: 'global' }
        const scopeOpts = {
          ...(ep.sessionId.length > 0 ? { sessionId: ep.sessionId } : {}),
          ...(ep.workspaceId.length > 0 ? { workspaceId: ep.workspaceId } : {}),
        }
        if (this.tombstones.isTombstoned(ep.summary, epScope, scopeOpts)) return false
      }
      return true
    })
    const fetchLimit = Math.max(limit * 6, 32)
    const candidates = this.episodic.queryEpisodes({
      ...(searchQuery.length > 0 ? { query: searchQuery } : {}),
      limit: fetchLimit,
    })
    const scoped = filterVisible(candidates)
    if (scoped.length > 0 || searchQuery.length === 0) return scoped.slice(0, limit)
    const recentFallback = this.episodic.queryEpisodes({ limit: fetchLimit })
    return filterVisible(recentFallback).slice(0, limit)
  }

  /**
   * 返回按视图作用域与活跃状态严格过滤并带负缓存的因果波纹告警：
   * - 严禁跨工作区/跨会话泄露；
   * - 自动剔除触发记录或目标条目已非 `active` 的陈旧告警；
   * - 命中空结果同样写入 generation-scoped 负缓存。
   */
  listRippleAlerts(
    records?: readonly MemoryRecord[],
    view?: MemoryView,
    contentGeneration = -1,
  ): readonly CausalRippleAlert[] {
    this.ensureDismissalsLoaded()
    const scopeKey = view === undefined
      ? 'owner'
      : `ws:${view.workspaceId ?? ''}|sess:${String(view.sessionId)}`
    const cacheKey = `${scopeKey}:${this.rippleVersion}:${contentGeneration}`
    const cached = this.rippleCache.get(cacheKey)
    if (cached !== undefined) return cached

    const activeById = new Map<MemoryId, MemoryRecord>()
    const allActive: MemoryRecord[] = []
    if (records !== undefined) {
      for (const r of records) {
        if (r.status === 'active') {
          activeById.set(r.id, r)
          allActive.push(r)
        }
      }
    }

    const filterAlert = (alert: CausalRippleAlert): CausalRippleAlert | undefined => {
      if (this.dismissedAlertIds.has(alert.id)) return undefined
      if (records !== undefined && !activeById.has(alert.triggerRecordId)) return undefined
      const triggerRec = activeById.get(alert.triggerRecordId)
      const triggerScope = triggerRec?.scope ?? alert.scope
      if (view !== undefined && triggerScope !== undefined && !inScope(triggerScope, view)) return undefined

      const filteredProposals = alert.proposals.filter((p) => {
        if (this.dismissedTargetKeys.has(`${alert.id}:${p.targetRecordId}`)) return false
        if (records === undefined) return true
        const target = activeById.get(p.targetRecordId)
        if (target === undefined) return false
        return view === undefined || inScope(target.scope, view)
      })
      if (filteredProposals.length === 0) return undefined
      return {
        ...alert,
        ...(triggerScope ? { scope: triggerScope } : {}),
        proposals: filteredProposals,
      }
    }

    let result: CausalRippleAlert[] = []
    if (this.rippleAlerts.length > 0) {
      result = this.rippleAlerts
        .map(filterAlert)
        .filter((item): item is CausalRippleAlert => item !== undefined)
    } else if (records !== undefined && allActive.length > 0) {
      const byId = new Map(records.map(r => [r.id, r] as const))
      const recentSuperseding = allActive
        .filter(r => r.replaces !== undefined || (r.historyFrom !== undefined && r.historyFrom.length > 0))
        .filter(r => view === undefined || inScope(r.scope, view))
        .slice(-3)
        .reverse()
      for (const rec of recentSuperseding) {
        const oldId = rec.replaces ?? rec.historyFrom?.[0]
        const oldRec = oldId !== undefined ? byId.get(oldId) : undefined
        if (oldRec === undefined) continue
        const scopedActivePool = view === undefined ? allActive : allActive.filter(r => inScope(r.scope, view))
        const report = analyzeCausalBeliefRipple(rec, oldRec, scopedActivePool)
        if (report.alert !== undefined) {
          const valid = filterAlert(report.alert)
          if (valid !== undefined) result.push(valid)
        }
      }
    }

    if (this.rippleCache.size >= MAX_RIPPLE_CACHE) {
      const oldest = this.rippleCache.keys().next().value
      if (oldest !== undefined) this.rippleCache.delete(oldest)
    }
    this.rippleCache.set(cacheKey, result)
    return result
  }

  /** 捕获用户消息中隐含的“下次...时提醒我...”前瞻性意图并持久化。 */
  async captureUserMessageProspective(
    userText: string,
    workspaceId?: string,
    options?: { readonly turnId?: string; readonly utteranceStartedAt?: number | string },
  ): Promise<ProspectiveTrigger | undefined> {
    const intent = detectProspectiveIntent(userText)
    if (intent === undefined) return undefined
    const sourceMessageKey = normalizeProspectiveSourceKey(userText)
    const created = await this.prospective.add({
      ...intent,
      sourceText: userText,
      ...pickDefined({
        workspaceId,
        createdTurnId: options?.turnId,
        sourceMessageKey,
        utteranceStartedAt: options?.utteranceStartedAt,
      }),
    })
    return created.droppedByTombstone === true ? undefined : created
  }

  /** 读取指定会话最近一次 pre-step 元认知状态，用于 UI 与概览暴露。 */
  getLastEpistemicStatus(sessionId: string): EpistemicRecallStatus | undefined {
    return this.epistemicBySession.get(sessionId)
  }

  /** 在 `agent/pre-step` 构建前瞻提醒 + 历史情景时间线 + 四态元认知门控上下文块。 */
  async buildPreStepEnrichment(params: {
    readonly userText: string
    readonly hits: readonly MemoryRecord[]
    readonly contradictions?: readonly MemoryContradictionPair[]
    readonly workspaceId?: string
    readonly workspaceName?: string
    readonly previousWorkspaceId?: string
    readonly sessionId?: string
    readonly activeApp?: string
    readonly scope?: MemoryScope
    readonly topHitScore?: number
    readonly minHitScore?: number
    readonly nowIso?: string
    readonly turnId?: string
    readonly readOnly?: boolean
    readonly view?: MemoryView
  }): Promise<PreStepV3Enrichment> {
    const matchContext: ProspectiveMatchContext = {
      userText: params.userText,
      ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
      ...(params.workspaceName ? { workspaceName: params.workspaceName } : {}),
      ...(params.previousWorkspaceId ? { previousWorkspaceId: params.previousWorkspaceId } : {}),
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      ...(params.activeApp ? { activeApp: params.activeApp } : {}),
      ...(params.nowIso ? { nowIso: params.nowIso } : {}),
      ...(params.turnId ? { turnId: params.turnId } : {}),
    }
    const prospectiveMatches = params.userText.trim().length > 0
      ? (params.readOnly
        ? matchProspectiveTriggers(this.prospective.list(), matchContext)
        : await this.prospective.matchAndMarkFired(matchContext))
      : []

    const historicalView: HistoricalContextView | undefined = params.view
      ?? (params.workspaceId !== undefined || params.sessionId !== undefined
        ? pickDefined({ workspaceId: params.workspaceId, sessionId: params.sessionId })
        : undefined)
    const historicalEpisodes = params.userText.trim().length > 0 && hasHistoricalTimeCue(params.userText)
      ? this.queryHistoricalContext(params.userText, historicalView)
      : []

    const epistemic = evaluateEpistemicRecallState(
      params.userText,
      params.hits,
      this.tombstones.list(),
      {
        ...(params.contradictions ? { contradictions: params.contradictions } : {}),
        ...(params.scope ? { scope: params.scope } : {}),
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
        ...(params.topHitScore !== undefined ? { topHitScore: params.topHitScore } : {}),
        ...(params.minHitScore !== undefined ? { minHitScore: params.minHitScore } : {}),
      },
    )
    if (params.sessionId) {
      if (this.epistemicBySession.size >= MAX_EPISTEMIC_SESSIONS) {
        const oldest = this.epistemicBySession.keys().next().value
        if (oldest !== undefined) this.epistemicBySession.delete(oldest)
      }
      this.epistemicBySession.set(params.sessionId, epistemic.status)
    }

    const block = [
      formatProspectiveReminderBlock(prospectiveMatches),
      formatHistoricalEpisodesBlock(historicalEpisodes),
      formatEpistemicGateContext(epistemic),
    ].filter(Boolean).join('\n')
    return { block, epistemic, prospectiveMatches, historicalEpisodes }
  }

  addProspectiveTrigger(input: CreateProspectiveTriggerInput): Promise<ProspectiveTrigger> {
    return this.prospective.add(input)
  }

  listProspectiveTriggers(workspaceId?: string): ProspectiveTrigger[] {
    return this.prospective.list(workspaceId ? { workspaceId } : undefined)
  }

  resolveProspectiveTrigger(id: string): Promise<ProspectiveTrigger | undefined> {
    return this.prospective.resolve(id)
  }

  snoozeProspectiveTrigger(id: string, snoozeUntil: string): Promise<ProspectiveTrigger | undefined> {
    return this.prospective.snooze(id, snoozeUntil)
  }

  removeProspectiveTrigger(id: string): Promise<boolean> {
    return this.prospective.remove(id)
  }

  close(): void {
    this.rippleCache.clear()
    this.sceneCache.clear()
    this.epistemicBySession.clear()
    this.forgottenMemoryIds.clear()
    this.episodic.close()
    this.tombstones.close()
    this.prospective.close()
    if (this.ownsCoreDb) this.coreDb.close()
  }

  private bumpRippleVersion(): void {
    this.rippleVersion += 1
    this.rippleCache.clear()
  }

  private ensureDismissalsLoaded(): void {
    const rev = this.coreDb.withRead((_db, prepare) => {
      if (prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_meta'").get() === undefined) return -1
      const row = prepare("SELECT value FROM memory_meta WHERE key = 'ripple_dismissals_rev'").get() as { value?: string } | undefined
      const n = typeof row?.value === 'string' ? Number(row.value) : 0
      return Number.isSafeInteger(n) && n >= 0 ? n : 0
    }, -1)
    if (rev === -1 || rev === this.dismissalsRev) return
    this.dismissalsRev = rev
    const rows = this.coreDb.withRead((_db, prepare) => (
      prepare('SELECT dismiss_key, kind FROM memory_ripple_dismissals').all() as { dismiss_key: string; kind: string }[]
    ), [] as { dismiss_key: string; kind: string }[])
    let added = false
    for (const row of rows) {
      if (row.kind === 'alert' && !this.dismissedAlertIds.has(row.dismiss_key)) {
        this.dismissedAlertIds.add(row.dismiss_key)
        added = true
      } else if (row.kind === 'target' && !this.dismissedTargetKeys.has(row.dismiss_key)) {
        this.dismissedTargetKeys.add(row.dismiss_key)
        added = true
      }
    }
    if (added) this.bumpRippleVersion()
  }

  private persistDismissalRow(dismissKey: string, kind: 'alert' | 'target', createdAt: string): void {
    try {
      this.dismissalsRev = this.coreDb.withImmediateTx((_db, prepare) => {
        prepare(
          'INSERT OR REPLACE INTO memory_ripple_dismissals (dismiss_key, kind, created_at) VALUES (?, ?, ?)',
        ).run(dismissKey, kind, createdAt)
        const cur = prepare("SELECT value FROM memory_meta WHERE key = 'ripple_dismissals_rev'").get() as { value?: string } | undefined
        const nextRev = (typeof cur?.value === 'string' && Number.isSafeInteger(Number(cur.value)) ? Number(cur.value) : 0) + 1
        prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('ripple_dismissals_rev', ?)").run(String(nextRev))
        return nextRev
      })
    } catch (error: unknown) {
      console.warn('[avenlo-memory] ripple dismissals persist failed:', error instanceof Error ? error.message : error)
    }
  }

  private pushRippleAlert(alert: CausalRippleAlert): void {
    this.ensureDismissalsLoaded()
    if (this.dismissedAlertIds.has(alert.id)) return
    this.rippleAlerts = [
      alert,
      ...this.rippleAlerts.filter(existing => existing.triggerRecordId !== alert.triggerRecordId),
    ].slice(0, MAX_RIPPLE_ALERTS)
    this.bumpRippleVersion()
  }
}
