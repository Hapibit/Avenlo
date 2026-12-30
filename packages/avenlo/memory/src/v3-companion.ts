/**
 * Chrono-Engram Memory 4.0 伴生协调器（MemoryV3Companion）。
 * 统一托管：
 * - 情景时间线（SQLite WAL + FTS5）与历史线索按需查询；
 * - 级联遗忘墓碑（倒排索引 + 双向作用域隔离）；
 * - 前瞻性记忆触发器（本地时间窗 + 同轮冷却去重 + snooze）；
 * - 4 维价值评估门控 + 元认知状态快照。
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { openCoreDb, resolveCoreDbPath, type AvenloCoreDbService } from './core-db.ts'
import { escapeXmlAngles, pickDefined, sliceSafeUtf16, stripUnsafeControlChars, touchLruSet } from './internal-helpers.ts'
import { evaluateMemoryValue, type MemoryValueCandidateInput } from './memory-governance.ts'
import {
  computeEpisodicEntityKeyHashes, EpisodicTimelineStore,
  type EpisodicEventInput, type EpisodicEventKind, type EpisodicEventRecord, type EpisodicQueryOptions,
} from './episodic-timeline.ts'
import {
  detectProspectiveIntent, formatProspectiveReminderBlock, matchProspectiveTriggers, normalizeProspectiveSourceKey,
  ProspectiveMemoryStore, type CreateProspectiveTriggerInput, type ProspectiveMatchContext,
  type ProspectiveTrigger, type ProspectiveTriggerMatch,
} from './prospective-memory.ts'
import { isSessionSource } from './store-evolution.ts'
import { shouldPrioritizeMemoryWrite, scoreMemorySurprise, type SurpriseScoreResult } from './surprise-fade.ts'
import {
  evaluateEpistemicRecallState, formatEpistemicGateContext, MemoryTombstoneStore,
  type EpistemicRecallEvaluation, type EpistemicRecallStatus,
} from './tombstone-abstention.ts'
import type { MemoryContradictionPair, MemoryId, MemoryRecord, MemoryScope, MemoryValueAssessment, MemoryView } from './types.ts'
import { hasHistoricalTimeCue } from './validity.ts'
import { isCorrectionEvolution } from './write-gate.ts'
export { hasHistoricalTimeCue } from './validity.ts'

/** 传给 `MemoryV3Companion.recordForgetInTx` / `recordForget` 的最小被遗忘记录切片（可选携带来源与标签以精准清理情景事件）。 */
export type CompanionForgetRecordInput = Pick<MemoryRecord, 'id' | 'text' | 'scope' | 'category'>
  & Partial<Pick<MemoryRecord, 'source' | 'tags' | 'topic' | 'globs'>>

const MAX_EPISTEMIC_SESSIONS = 128
const MAX_FORGOTTEN_MEMORY_IDS = 4096

const HISTORICAL_SEARCH_STRIP_RE = new RegExp([
  String.raw`(?:以前|去年|前年|当时|曾经|那时|从前|早先|之前(?:住|在|用|做|说过|提到|聊过|吃)|`,
  String.raw`\b(?:previously|used\s+to|back\s+then|last\s+year|formerly|in\s+20\d{2}|a\s+year\s+ago)\b)`,
].join(''), 'giu')

function extractHistoricalSearchTerms(query: string): string {
  const cleaned = query
    .replace(HISTORICAL_SEARCH_STRIP_RE, ' ')
    .replace(/[？?！!。，,、；;：:"'“”‘’()（）[\]【】]+/gu, ' ')
    .replace(/(?:请问|告诉我|你还记得|在哪里|在哪|哪里|是什么|是多少|什么|怎么|为什么|住过|住在|用过|做过|吃过|喝过|说过|提到|聊过|我|你|吗|呢|在)/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  return cleaned.length >= 2 ? sliceSafeUtf16(cleaned, 120) : ''
}

/** 将命中的历史情景时间线事件格式化为受控提示词块。 */
export function formatHistoricalEpisodesBlock(episodes: readonly EpisodicEventRecord[]): string {
  if (episodes.length === 0) return ''
  const lines = episodes.slice(0, 5).map((ep, idx) => {
    const rawDate = sliceSafeUtf16(stripUnsafeControlChars(ep.occurredAt).replaceAll(/\s+/gu, ' ').trim(), 10) || 'unknown'
    const dateTag = escapeXmlAngles(rawDate)
    const kindTag = escapeXmlAngles(
      sliceSafeUtf16(stripUnsafeControlChars(ep.kind).replaceAll(/\s+/gu, ' ').trim(), 32),
    )
    const summary = escapeXmlAngles(
      sliceSafeUtf16(stripUnsafeControlChars(ep.summary).replaceAll(/\s+/gu, ' ').trim(), 240),
    )
    return `${idx + 1}. [${dateTag}][${kindTag}] ${summary}`
  })
  return `<episodic_timeline_history>\n以下是相关的历史情景时间线脉络（仅供参考时间顺序）：\n${lines.join('\n')}\n</episodic_timeline_history>`
}

/** 历史情景时间线检索视图边界（支持会话隔离、工作区边界与单条静音过滤）。 */
export interface HistoricalContextView {
  readonly sessionId?: string | SessionId | undefined
  readonly workspaceId?: string | WorkspaceId | undefined
  readonly mutedIds?: ReadonlySet<MemoryId> | ReadonlySet<string> | undefined
}

/** `agent/pre-step` 阶段产生的 Memory 4.0 上下文注入载荷。 */
export interface PreStepV3Enrichment {
  readonly block: string
  readonly epistemic: EpistemicRecallEvaluation
  readonly prospectiveMatches: readonly ProspectiveTriggerMatch[]
  readonly historicalEpisodes: readonly EpisodicEventRecord[]
}

/** 伴生协调器：持有三大持久化子存储（共用 `avenlo-core.sqlite`）及有界会话状态缓存。 */
export class MemoryV3Companion {
  readonly episodic: EpisodicTimelineStore
  readonly tombstones: MemoryTombstoneStore
  readonly prospective: ProspectiveMemoryStore
  private readonly coreDb: AvenloCoreDbService
  private readonly epistemicBySession = new Map<string, EpistemicRecallStatus>()
  private readonly forgottenMemoryIds = new Set<string>()

  private readonly ownsCoreDb: boolean

  constructor(
    dirOrDbPath: string,
    options: {
      readonly onRevision?: () => void
      readonly coreDb?: AvenloCoreDbService
    } = {},
  ) {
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

  /** 在外部 `BEGIN IMMEDIATE` 事务内原子写入遗忘墓碑、清理情景时间线（含无链 `cue`/`turn`）并记入脱敏审计摘要。 */
  recordForgetInTx(
    db: DatabaseSync, prepare: (sql: string) => StatementSync,
    records: readonly CompanionForgetRecordInput[], reason?: string, view?: Pick<MemoryView, 'sessionId' | 'workspaceId'>,
  ): void {
    if (records.length === 0) return
    const forgottenIds = records.map(r => r.id)
    const sessionSeqs: { readonly sessionId: string; readonly seqs: readonly number[] }[] = []
    const entityHashes = new Set<string>()
    for (const rec of records) {
      if (rec.source !== undefined && isSessionSource(rec.source) && rec.source.seqs.length > 0) {
        sessionSeqs.push({ sessionId: String(rec.source.sessionId), seqs: rec.source.seqs })
      }
      for (const h of computeEpisodicEntityKeyHashes(rec.text, pickDefined({ tags: rec.tags, topic: rec.topic }))) entityHashes.add(h)
    }
    this.episodic.purgeBySessionSeqsOrEntityHashesInTx(db, prepare, {
      memoryIds: forgottenIds, texts: records.map(r => r.text),
      ...(sessionSeqs.length > 0 ? { sessionSeqs } : {}),
      ...(entityHashes.size > 0 ? { entityKeyHashes: [...entityHashes] } : {}),
    })
    this.tombstones.recordForgetInTx(db, prepare, records, reason)
    this.episodic.appendEpisodeInTx(db, prepare, {
      kind: 'forget', summary: `已按用户请求级联遗忘 ${records.length} 条记忆（仅保留零明文墓碑指纹）`,
      ...(view?.sessionId ? { sessionId: String(view.sessionId) } : {}),
      ...(view?.workspaceId ? { workspaceId: String(view.workspaceId) } : {}),
    })
  }

  /** 在遗忘事务成功提交后更新有界内存已忘 ID 集合。 */
  applyForgetPostCommit(forgottenIds: readonly MemoryId[]): void {
    if (forgottenIds.length === 0) return
    for (const id of forgottenIds) touchLruSet(this.forgottenMemoryIds, id, MAX_FORGOTTEN_MEMORY_IDS)
  }

  /** 记录被遗忘/删除记录的零明文哈希墓碑，同事务原子清理情景时间线原文并记入脱敏审计摘要。 */
  recordForget(
    records: readonly CompanionForgetRecordInput[],
    reason?: string,
    view?: Pick<MemoryView, 'sessionId' | 'workspaceId'>,
  ): Promise<void> {
    if (records.length === 0) return Promise.resolve()
    this.coreDb.withImmediateTx((db, prepare) => { this.recordForgetInTx(db, prepare, records, reason, view) })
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
    for (const rec of forgottenRecords) touchLruSet(this.forgottenMemoryIds, rec.id, MAX_FORGOTTEN_MEMORY_IDS)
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
        touchLruSet(this.forgottenMemoryIds, row.id, MAX_FORGOTTEN_MEMORY_IDS)
      }
    }
    for (const row of records) {
      if (row.status === 'invalidated' && row.invalidatedBy !== undefined && deletedIds.has(row.invalidatedBy)) {
        touchLruSet(this.forgottenMemoryIds, row.id, MAX_FORGOTTEN_MEMORY_IDS)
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
   * 记录新增/取代演化事件：清理纠错失效的旧情景行并追加当前情景时间线事件。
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
    const correctionIds = new Set<MemoryId>(supersededRecords.filter(r => r.status === 'invalidated').map(r => r.id))
    for (const rec of newRecords) {
      if (isCorrectionEvolution(rec) && rec.replaces !== undefined) correctionIds.add(rec.replaces)
    }
    if (correctionIds.size > 0) this.episodic.purgeByMemoryIds([...correctionIds])
    for (const rec of newRecords) {
      const supersededForRec: MemoryRecord[] = []
      const seenSupersededIds = new Set<MemoryId>()
      const addSuperseded = (row: MemoryRecord | undefined): void => {
        if (row === undefined || seenSupersededIds.has(row.id)) return
        seenSupersededIds.add(row.id); supersededForRec.push(row)
      }
      if (rec.replaces !== undefined) addSuperseded(supersededById.get(rec.replaces) ?? allActiveRecords.find(r => r.id === rec.replaces))
      for (const histId of rec.historyFrom ?? []) addSuperseded(supersededById.get(histId) ?? allActiveRecords.find(r => r.id === histId))
      for (const row of supersededRecords) addSuperseded(row)
      const isCorrectionWrite = isCorrectionEvolution(rec)
        || supersededForRec[0]?.status === 'invalidated'
        || (supersededRecords.length > 0 && supersededRecords.every(r => r.status === 'invalidated'))
      const kind: EpisodicEventKind = !isCorrectionWrite && (supersededRecords.length > 0 || rec.replaces !== undefined)
        ? 'supersession' : 'memory_write'
      let scopeFields: { readonly workspaceId?: string; readonly sessionId?: string } = {}
      if (rec.scope.kind === 'workspace') scopeFields = { workspaceId: String(rec.scope.workspaceId) }
      else if (rec.scope.kind === 'session') scopeFields = { sessionId: String(rec.scope.sessionId) }
      this.episodic.appendEpisode({
        occurredAt: rec.occurredFrom ?? rec.createdAt, kind, summary: rec.text, memoryIds: [rec.id],
        ...pickDefined({ tags: rec.tags, scene: rec.scene ?? rec.topic }), ...scopeFields,
      })
    }
  }

  /** 统一接入其余演化写路（OwnerCommit / Review / MoveOrPromote / Undo / Rollback）。 */
  recordEvolutionMutation(params: {
    readonly restoredOrAdded?: readonly MemoryRecord[]
    readonly oldRecords?: readonly MemoryRecord[]
    readonly retiredIds?: readonly MemoryId[]
    readonly allActiveRecords: readonly MemoryRecord[]
    readonly view?: Pick<MemoryView, 'sessionId' | 'workspaceId'>
  }): void {
    if (params.restoredOrAdded && params.restoredOrAdded.length > 0) {
      this.onRecordsCommitted(params.restoredOrAdded, params.oldRecords ?? [], params.allActiveRecords, params.view)
    }
  }

  /** 批量追加后台线索整合产生的情景事件（如跨轮次事实凝练）。 */
  appendEpisodicNote(input: EpisodicEventInput): EpisodicEventRecord | undefined { return this.episodic.appendEpisode(input) }

  queryEpisodes(options?: EpisodicQueryOptions): EpisodicEventRecord[] { return this.episodic.queryEpisodes(options) }

  /**
   * 查询与历史时间线索关联的情景脉络（严格执行会话/工作区隔离、静音清单与遗忘墓碑过滤；零命中直接返回空）。
   * @param query - 含历史回溯线索的用户查询文本。
   * @param view - 可选会话、工作区与静音清单视图边界。
   * @param limit - 返回的最大情景条数，默认 5。
   * @returns 过滤作用域、静音与遗忘墓碑后的可见历史情景事件列表。
   */
  queryHistoricalContext(query: string, view?: HistoricalContextView, limit = 5, nowIso?: string): EpisodicEventRecord[] {
    if (!hasHistoricalTimeCue(query, nowIso)) return []
    const searchQuery = extractHistoricalSearchTerms(query)
    const wsId = view?.workspaceId !== undefined && String(view.workspaceId).length > 0 ? String(view.workspaceId) : undefined
    const sessId = view?.sessionId !== undefined && String(view.sessionId).length > 0 ? String(view.sessionId) : undefined
    const mutedIds = view?.mutedIds
    const tombstones = this.tombstones.list()
    const forgottenIds = new Set<string>(this.forgottenMemoryIds)
    for (const entry of tombstones) {
      if (entry.memoryIds !== undefined) {
        for (const id of entry.memoryIds) forgottenIds.add(id)
      }
    }
    const filterVisible = (items: readonly EpisodicEventRecord[]) => items.filter((ep) => {
      if (ep.kind === 'forget') return false
      if (ep.workspaceId.length > 0 && (wsId === undefined || ep.workspaceId !== wsId)) return false
      if (ep.sessionId.length > 0 && (sessId === undefined || ep.sessionId !== sessId)) return false
      if (mutedIds !== undefined && mutedIds.size > 0 && ep.memoryIds.some(id => mutedIds.has(id))) return false
      if (ep.memoryIds.some(id => forgottenIds.has(id))) return false
      if (tombstones.length > 0) {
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
    return filterVisible(candidates).slice(0, limit)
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

    const suppressHistorical = epistemic.status === 'LOW_EVIDENCE_ABSTAIN' || epistemic.status === 'FORGOTTEN_TOMBSTONE'
    const historicalView: HistoricalContextView | undefined = params.view
      ?? (params.workspaceId !== undefined || params.sessionId !== undefined
        ? pickDefined({ workspaceId: params.workspaceId, sessionId: params.sessionId })
        : undefined)
    const shouldQueryHistorical = !suppressHistorical
      && params.userText.trim().length > 0
      && hasHistoricalTimeCue(params.userText, params.nowIso)
    const historicalEpisodes = shouldQueryHistorical
      ? this.queryHistoricalContext(params.userText, historicalView, 5, params.nowIso)
      : []

    const block = [
      formatProspectiveReminderBlock(prospectiveMatches),
      formatHistoricalEpisodesBlock(historicalEpisodes),
      formatEpistemicGateContext(epistemic),
    ].filter(Boolean).join('\n')
    return { block, epistemic, prospectiveMatches, historicalEpisodes }
  }

  addProspectiveTrigger(input: CreateProspectiveTriggerInput): Promise<ProspectiveTrigger> { return this.prospective.add(input) }
  listProspectiveTriggers(workspaceId?: string): ProspectiveTrigger[] {
    return this.prospective.list(workspaceId ? { workspaceId } : undefined)
  }
  resolveProspectiveTrigger(id: string): Promise<ProspectiveTrigger | undefined> { return this.prospective.resolve(id) }
  snoozeProspectiveTrigger(id: string, snoozeUntil: string): Promise<ProspectiveTrigger | undefined> {
    return this.prospective.snooze(id, snoozeUntil)
  }
  removeProspectiveTrigger(id: string): Promise<boolean> { return this.prospective.remove(id) }

  close(): void {
    this.epistemicBySession.clear(); this.forgottenMemoryIds.clear()
    this.episodic.close(); this.tombstones.close(); this.prospective.close()
    if (this.ownsCoreDb) this.coreDb.close()
  }
}
