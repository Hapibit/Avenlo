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
import {
  analyzeCausalBeliefRipple, applyCausalRipplesToBeliefs, detectCausalBeliefRipples,
  RIPPLE_BELIEF_REFUTE_MIN_CONFIDENCE, RIPPLE_BELIEF_REFUTE_WEIGHT,
  type CausalRippleAlert, type CausalRippleBeliefRecorder, type CausalRippleReport, type RippleRepairProposal,
} from './causal-belief-ripple.ts'
import { openCoreDb, resolveCoreDbPath, type AvenloCoreDbService } from './core-db.ts'
import { memoryId } from './durable.ts'
import { buildEmergentScenes, deriveMemoryScene, type MemorySceneSummary } from './emergent-scenes.ts'
import { visible as inScope } from './evolution.ts'
import { escapeXmlAngles, pickDefined, sliceSafeUtf16, stripUnsafeControlChars } from './internal-helpers.ts'
import { evaluateMemoryValue, type MemoryValueCandidateInput } from './memory-governance.ts'
import { scopeKeyOf } from './ops-log.ts'
import { MemoryRuntimeDb, type PersistedRippleAlertInput } from './runtime-db.ts'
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
import type { MemoryContradictionPair, MemoryId, MemoryRecord, MemoryScope, MemoryValueAssessment, MemoryView, SessionMemoryLens } from './types.ts'
import { hasHistoricalTimeCue } from './validity.ts'
import { isCorrectionEvolution } from './write-gate.ts'
export { hasHistoricalTimeCue } from './validity.ts'

/** 传给 `MemoryV3Companion.recordForgetInTx` / `recordForget` 的最小被遗忘记录切片（可选携带来源与标签以精准清理情景事件）。 */
export type CompanionForgetRecordInput = Pick<MemoryRecord, 'id' | 'text' | 'scope' | 'category'>
  & Partial<Pick<MemoryRecord, 'source' | 'tags' | 'topic' | 'globs'>>

const MAX_RIPPLE_ALERTS = 16
const MAX_SCENE_CACHE = 16
const MAX_RIPPLE_CACHE = 32
const MAX_EPISTEMIC_SESSIONS = 128

const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function parsePersistedScope(raw: unknown): MemoryScope | undefined {
  if (!isPlainRecord(raw)) return undefined
  if (raw.kind === 'global') return { kind: 'global' }
  if (raw.kind === 'workspace' && typeof raw.workspaceId === 'string' && raw.workspaceId.length > 0) {
    return { kind: 'workspace', workspaceId: WorkspaceId(raw.workspaceId) }
  }
  if (raw.kind === 'session' && typeof raw.sessionId === 'string' && raw.sessionId.length > 0) {
    return { kind: 'session', sessionId: SessionId(raw.sessionId) }
  }
  return undefined
}

function parsePersistedProposal(raw: unknown): RippleRepairProposal | undefined {
  if (!isPlainRecord(raw)) return undefined
  const { targetRecordId, targetText, causedByRecordId, newFactText } = raw
  const { classification, suggestedAction, reason, hopDistance, sharedEntities } = raw
  if (typeof targetRecordId !== 'string' || typeof targetText !== 'string' || typeof causedByRecordId !== 'string') return undefined
  if (typeof newFactText !== 'string' || typeof reason !== 'string' || !Array.isArray(sharedEntities)) return undefined
  if (classification !== 'contradicted_consequence' && classification !== 'needs_recheck') return undefined
  if (suggestedAction !== 'invalidate' && suggestedAction !== 'review' && suggestedAction !== 'keep_historical') return undefined
  if (hopDistance !== 1 && hopDistance !== 2 && hopDistance !== 3) return undefined
  return {
    targetRecordId: memoryId(targetRecordId), targetText, causedByRecordId: memoryId(causedByRecordId), newFactText,
    classification, suggestedAction, reason, hopDistance,
    sharedEntities: sharedEntities.filter((e): e is string => typeof e === 'string'),
  }
}

function parsePersistedRippleAlert(payloadJson: string): CausalRippleAlert | undefined {
  try {
    const raw: unknown = JSON.parse(payloadJson)
    if (!isPlainRecord(raw) || !Array.isArray(raw.proposals)) return undefined
    if (typeof raw.id !== 'string' || typeof raw.createdAt !== 'string') return undefined
    if (typeof raw.triggerRecordId !== 'string' || typeof raw.triggerText !== 'string') return undefined
    const proposals = raw.proposals.map(parsePersistedProposal).filter((p): p is RippleRepairProposal => p !== undefined)
    if (proposals.length === 0) return undefined
    const scope = parsePersistedScope(raw.scope)
    return {
      id: raw.id, createdAt: raw.createdAt, triggerRecordId: memoryId(raw.triggerRecordId), triggerText: raw.triggerText,
      ...(scope !== undefined ? { scope } : {}),
      ...(typeof raw.supersededRecordId === 'string' ? { supersededRecordId: memoryId(raw.supersededRecordId) } : {}),
      ...(typeof raw.supersededText === 'string' ? { supersededText: raw.supersededText } : {}),
      proposals,
    }
  } catch (error: unknown) {
    console.warn('[avenlo-memory] ripple alert parse failed:', error instanceof Error ? error.message : error)
    return undefined
  }
}

function toPersistedRippleInput(alert: CausalRippleAlert, report?: CausalRippleReport): PersistedRippleAlertInput {
  let maxConfidence = 0
  for (const node of report?.affected ?? []) if (node.confidence > maxConfidence) maxConfidence = node.confidence
  const hasContradiction = alert.proposals.some(p => p.classification === 'contradicted_consequence')
  let confidence = maxConfidence
  if (confidence <= 0) confidence = hasContradiction ? 0.92 : 0.72
  return {
    id: alert.id, sourceMemoryId: String(alert.triggerRecordId),
    targetMemoryId: String(alert.proposals[0]?.targetRecordId ?? alert.triggerRecordId),
    severity: hasContradiction ? 'contradicted_consequence' : 'needs_recheck',
    confidence, payloadJson: JSON.stringify(alert), createdAt: alert.createdAt,
  }
}

const HISTORICAL_SEARCH_STRIP_RE = new RegExp([
  String.raw`(?:以前|去年|前年|当时|曾经|那时|从前|早先|之前(?:住|在|用|做|说过|提到|聊过|吃)|`,
  String.raw`\b(?:previously|used\s+to|back\s+then|last\s+year|formerly|in\s+20\d{2}|a\s+year\s+ago)\b)`,
].join(''), 'giu')

function extractHistoricalSearchTerms(query: string): string {
  const cleaned = query
    .replace(HISTORICAL_SEARCH_STRIP_RE, ' ')
    .replace(/(?:请问|告诉我|你还记得|我|你|吗|呢|什么|哪里|在哪|是什么|是多少|怎么|为什么)/gu, ' ')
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
  private readonly runtimeDb: MemoryRuntimeDb
  private beliefRecorder: CausalRippleBeliefRecorder | undefined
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

  constructor(
    dirOrDbPath: string,
    options: {
      readonly onRevision?: () => void
      readonly coreDb?: AvenloCoreDbService
      readonly runtimeDb?: MemoryRuntimeDb
      readonly beliefRecorder?: CausalRippleBeliefRecorder
    } = {},
  ) {
    const dbPath = resolveCoreDbPath(dirOrDbPath)
    this.ownsCoreDb = options.coreDb === undefined
    this.coreDb = options.coreDb ?? openCoreDb(dbPath)
    this.runtimeDb = options.runtimeDb ?? new MemoryRuntimeDb(dbPath, { coreDb: this.coreDb })
    this.beliefRecorder = options.beliefRecorder
    this.episodic = new EpisodicTimelineStore(dbPath, { coreDb: this.coreDb })
    this.tombstones = new MemoryTombstoneStore(dbPath, this.coreDb)
    this.prospective = new ProspectiveMemoryStore(dbPath, {
      ...(options.onRevision ? { onMutated: options.onRevision } : {}),
      coreDb: this.coreDb,
    })
  }

  /**
   * 绑定或更新 1-hop 因果波纹信念反驳记录器（仅用于 `<recalled_memory>` 排序降权，绝不改写 `<core_memory>`）。
   * @param recorder - 可选信念更新记录器（通常为 `MemoryUsageTracker`）。
   */
  setBeliefRecorder(recorder: CausalRippleBeliefRecorder | undefined): void { this.beliefRecorder = recorder }

  /** 在外部 `BEGIN IMMEDIATE` 事务内原子写入遗忘墓碑、清理情景时间线（含无链 `cue`/`turn`）与因果波纹告警并记入脱敏审计摘要。 */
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
    this.prunePersistedRipplesForIdsInTx(db, prepare, forgottenIds)
    this.tombstones.recordForgetInTx(db, prepare, records, reason)
    this.episodic.appendEpisodeInTx(db, prepare, {
      kind: 'forget', summary: `已按用户请求级联遗忘 ${records.length} 条记忆（仅保留零明文墓碑指纹）`,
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

  /** 记录被遗忘/删除记录的零明文哈希墓碑，同事务原子清理波纹告警与情景时间线原文并记入脱敏审计摘要。 */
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
    const rippleReports: CausalRippleReport[] = []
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
        scene: rec.scene ?? deriveMemoryScene(rec).label, ...pickDefined({ tags: rec.tags }), ...scopeFields,
      })
      const [ripple] = detectCausalBeliefRipples(rec, supersededForRec.length > 0 ? supersededForRec : undefined, allActiveRecords)
      if (ripple !== undefined) {
        rippleReports.push(ripple)
        if (ripple.alert !== undefined) this.pushRippleAlert(ripple.alert, ripple)
      }
    }
    this.applyRippleBeliefRefutations(rippleReports, allActiveRecords)
  }

  /** 清理因忘记、撤回、undo 或因果回滚而失效的波纹告警及其已停用目标提案。 */
  invalidateRippleForIds(retiredIds: readonly MemoryId[]): void {
    if (retiredIds.length === 0) return
    const retiredSet = new Set<MemoryId>(retiredIds)
    let changed = false
    const nextAlerts: CausalRippleAlert[] = []
    for (const alert of this.rippleAlerts) {
      if (retiredSet.has(alert.triggerRecordId) || (alert.supersededRecordId !== undefined && retiredSet.has(alert.supersededRecordId))) {
        changed = true
        continue
      }
      const nextProposals = alert.proposals.filter(p => !retiredSet.has(p.targetRecordId) && !retiredSet.has(p.causedByRecordId))
      if (nextProposals.length === 0) { changed = true; continue }
      if (nextProposals.length !== alert.proposals.length) { changed = true; nextAlerts.push({ ...alert, proposals: nextProposals }) }
      else nextAlerts.push(alert)
    }
    if (changed) this.rippleAlerts = nextAlerts
    this.prunePersistedRipplesForIds(retiredSet)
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
    if (params.retiredIds && params.retiredIds.length > 0) this.invalidateRippleForIds(params.retiredIds)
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
  appendEpisodicNote(input: EpisodicEventInput): EpisodicEventRecord | undefined { return this.episodic.appendEpisode(input) }

  queryEpisodes(options?: EpisodicQueryOptions): EpisodicEventRecord[] { return this.episodic.queryEpisodes(options) }

  /**
   * 查询与历史时间线索关联的情景脉络（严格执行会话/工作区隔离、滤镜模式、静音清单与遗忘墓碑过滤）。
   * @param query - 含历史回溯线索的用户查询文本。
   * @param view - 可选会话、工作区、滤镜模式与静音清单视图边界。
   * @param limit - 返回的最大情景条数，默认 5。
   * @returns 过滤作用域、滤镜、静音与遗忘墓碑后的可见历史情景事件列表。
   */
  queryHistoricalContext(query: string, view?: HistoricalContextView, limit = 5, nowIso?: string): EpisodicEventRecord[] {
    if (!hasHistoricalTimeCue(query, nowIso) || view?.lens === 'incognito') return []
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
    const deletedIds = new Set<string>(this.forgottenMemoryIds)
    const allActive: MemoryRecord[] = []
    for (const r of records ?? []) {
      if (r.status === 'active') { activeById.set(r.id, r); allActive.push(r) }
      else if (r.status === 'deleted') deletedIds.add(r.id)
    }

    const filterAlert = (alert: CausalRippleAlert): CausalRippleAlert | undefined => {
      if (this.dismissedAlertIds.has(alert.id)) return undefined
      if (alert.supersededRecordId !== undefined && deletedIds.has(alert.supersededRecordId)) return undefined
      if (records !== undefined && !activeById.has(alert.triggerRecordId)) return undefined
      const triggerRec = activeById.get(alert.triggerRecordId)
      const triggerScope = triggerRec?.scope ?? alert.scope
      if (view !== undefined && triggerScope !== undefined && !inScope(triggerScope, view)) return undefined

      const filteredProposals = alert.proposals.filter((p) => {
        if (this.dismissedTargetKeys.has(`${alert.id}:${p.targetRecordId}`)) return false
        if (records === undefined) return true
        const target = activeById.get(p.targetRecordId)
        return target !== undefined && (view === undefined || inScope(target.scope, view))
      })
      if (filteredProposals.length === 0) return undefined
      return { ...alert, ...(triggerScope ? { scope: triggerScope } : {}), proposals: filteredProposals }
    }

    const mergedById = new Map<string, CausalRippleAlert>()
    for (const alert of this.rippleAlerts) mergedById.set(alert.id, alert)
    for (const alert of this.loadPersistedRippleAlerts(records, view)) if (!mergedById.has(alert.id)) mergedById.set(alert.id, alert)
    const hydratedPool = [...mergedById.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, MAX_RIPPLE_ALERTS)

    let result: CausalRippleAlert[] = []
    if (hydratedPool.length > 0) {
      result = hydratedPool.map(filterAlert).filter((item): item is CausalRippleAlert => item !== undefined)
    } else if (records !== undefined && allActive.length > 0) {
      const byId = new Map(records.map(r => [r.id, r] as const))
      const recentSuperseding = allActive
        .filter(r => (r.replaces !== undefined || (r.historyFrom?.length ?? 0) > 0) && (view === undefined || inScope(r.scope, view)))
        .slice(-MAX_RIPPLE_ALERTS).reverse()
      const scopedActivePool = view === undefined ? allActive : allActive.filter(r => inScope(r.scope, view))
      for (const rec of recentSuperseding) {
        const oldIds = [...new Set([...(rec.replaces !== undefined ? [rec.replaces] : []), ...(rec.historyFrom ?? [])])]
        const oldRecs = oldIds
          .map(id => byId.get(id))
          .filter((r): r is MemoryRecord => r !== undefined && r.status !== 'deleted' && !deletedIds.has(r.id))
        if (oldRecs.length === 0) continue
        const report = analyzeCausalBeliefRipple(rec, oldRecs, scopedActivePool)
        const valid = report.alert === undefined ? undefined : filterAlert(report.alert)
        if (valid !== undefined) result.push(valid)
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
    const historicalEpisodes = params.userText.trim().length > 0 && hasHistoricalTimeCue(params.userText, params.nowIso)
      ? this.queryHistoricalContext(params.userText, historicalView, 5, params.nowIso)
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
    this.rippleCache.clear(); this.sceneCache.clear(); this.epistemicBySession.clear(); this.forgottenMemoryIds.clear()
    this.episodic.close(); this.tombstones.close(); this.prospective.close()
    if (this.ownsCoreDb) this.coreDb.close()
  }

  private bumpRippleVersion(): void { this.rippleVersion += 1; this.rippleCache.clear() }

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
        if (kind === 'alert' && prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ripple_alerts'").get() !== undefined) {
          prepare('DELETE FROM ripple_alerts WHERE id = ?').run(dismissKey)
        }
        const cur = prepare("SELECT value FROM memory_meta WHERE key = 'ripple_dismissals_rev'").get() as { value?: string } | undefined
        const nextRev = (typeof cur?.value === 'string' && Number.isSafeInteger(Number(cur.value)) ? Number(cur.value) : 0) + 1
        prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('ripple_dismissals_rev', ?)").run(String(nextRev))
        return nextRev
      })
    } catch (error: unknown) {
      console.warn('[avenlo-memory] ripple dismissals persist failed:', error instanceof Error ? error.message : error)
    }
  }

  private pushRippleAlert(alert: CausalRippleAlert, report?: CausalRippleReport): void {
    this.ensureDismissalsLoaded()
    if (this.dismissedAlertIds.has(alert.id)) return
    this.rippleAlerts = [alert, ...this.rippleAlerts.filter(e => e.triggerRecordId !== alert.triggerRecordId)].slice(0, MAX_RIPPLE_ALERTS)
    this.runtimeDb.saveRippleAlerts(alert.scope === undefined ? 'global' : scopeKeyOf(alert.scope), [toPersistedRippleInput(alert, report)])
    this.bumpRippleVersion()
  }

  private loadPersistedRippleAlerts(records?: readonly MemoryRecord[], view?: MemoryView): CausalRippleAlert[] {
    const scopeKeys = new Set<string>(['global'])
    if (view !== undefined) {
      if (view.workspaceId !== undefined && String(view.workspaceId).length > 0) scopeKeys.add(`workspace:${String(view.workspaceId)}`)
      if (String(view.sessionId).length > 0) scopeKeys.add(`session:${String(view.sessionId)}`)
    } else {
      for (const rec of records ?? []) scopeKeys.add(scopeKeyOf(rec.scope))
      const dbScopes = this.coreDb.withRead((_db, prepare) => {
        if (prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ripple_alerts'").get() === undefined) return [] as string[]
        return (prepare('SELECT DISTINCT scope_key FROM ripple_alerts').all() as { scope_key: string }[]).map(r => r.scope_key)
      }, [] as string[])
      for (const sk of dbScopes) scopeKeys.add(sk)
    }
    const alerts: CausalRippleAlert[] = []
    for (const sk of scopeKeys) {
      for (const row of this.runtimeDb.loadRippleAlerts(sk, MAX_RIPPLE_ALERTS)) {
        const parsed = parsePersistedRippleAlert(row.payloadJson)
        if (parsed !== undefined) alerts.push(parsed)
      }
    }
    return alerts
  }

  /** 在外部 SQLite 事务内同步清除涉及已失效/遗忘记录（含 `supersededRecordId`）的持久化波纹告警，防明文残留。 */
  prunePersistedRipplesForIdsInTx(
    _db: DatabaseSync,
    prepare: (sql: string) => StatementSync,
    ids: readonly MemoryId[] | ReadonlySet<MemoryId>,
  ): void {
    const retiredSet = ids instanceof Set ? ids : new Set<MemoryId>(ids)
    if (retiredSet.size === 0) return
    if (prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ripple_alerts'").get() === undefined) return
    const rows = prepare('SELECT id, source_memory_id, payload_json FROM ripple_alerts').all() as { id: string; source_memory_id: string; payload_json: string }[]
    const deleteStmt = prepare('DELETE FROM ripple_alerts WHERE id = ?')
    const updateStmt = prepare('UPDATE ripple_alerts SET target_memory_id = ?, payload_json = ? WHERE id = ?')
    for (const row of rows) {
      if (retiredSet.has(memoryId(row.source_memory_id))) { deleteStmt.run(row.id); continue }
      const parsed = parsePersistedRippleAlert(row.payload_json)
      if (parsed === undefined) continue
      const supersededRetired = parsed.supersededRecordId !== undefined && retiredSet.has(parsed.supersededRecordId)
      if (retiredSet.has(parsed.triggerRecordId) || supersededRetired) {
        deleteStmt.run(row.id)
        continue
      }
      const nextProposals = parsed.proposals.filter(p => !retiredSet.has(p.targetRecordId) && !retiredSet.has(p.causedByRecordId))
      if (nextProposals.length === 0) deleteStmt.run(row.id)
      else if (nextProposals.length !== parsed.proposals.length) {
        const updated: CausalRippleAlert = { ...parsed, proposals: nextProposals }
        updateStmt.run(String(nextProposals[0]?.targetRecordId ?? updated.triggerRecordId), JSON.stringify(updated), row.id)
      }
    }
  }

  private prunePersistedRipplesForIds(retiredSet: ReadonlySet<MemoryId>): void {
    if (retiredSet.size === 0) return
    this.coreDb.withDb('write-existing', (db, prepare) => { this.prunePersistedRipplesForIdsInTx(db, prepare, retiredSet) })
  }

  private applyRippleBeliefRefutations(reports: readonly CausalRippleReport[], allActiveRecords: readonly MemoryRecord[]): void {
    const candidateIds = new Set<MemoryId>()
    for (const report of reports) {
      for (const node of report.affected) {
        if (node.hopDistance === 1 && node.classification === 'contradicted_consequence' && node.confidence >= RIPPLE_BELIEF_REFUTE_MIN_CONFIDENCE) {
          candidateIds.add(node.recordId)
        }
      }
    }
    if (candidateIds.size === 0) return
    const nowIso = new Date().toISOString()
    let beliefInputs: readonly Pick<MemoryRecord, 'id' | 'beliefState'>[] = allActiveRecords
    if (this.beliefRecorder === undefined) {
      const persisted = this.runtimeDb.loadBeliefStates([...candidateIds])
      beliefInputs = allActiveRecords.map(rec => ({
        id: rec.id, ...pickDefined({ beliefState: persisted.get(rec.id) ?? rec.beliefState }),
      }))
    }
    const deltas = applyCausalRipplesToBeliefs(reports, beliefInputs, nowIso, {
      minConfidence: RIPPLE_BELIEF_REFUTE_MIN_CONFIDENCE, weight: RIPPLE_BELIEF_REFUTE_WEIGHT,
      ...pickDefined({ recorder: this.beliefRecorder }),
    })
    if (deltas.length > 0) {
      this.runtimeDb.upsertBeliefStatesBatch(deltas.map(d => ({ cardId: d.recordId, belief: d.nextBelief, updatedAt: nowIso })))
    }
  }
}
