/** 持久全局人设、心情与独立模拟生理；根会话表达姿态由本实例拥有。 */
import type { StatementSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { computeAmbientNow, type AmbientBodyInput, type AmbientLifeInput } from './ambient.ts'
import {
  buildBodyActionTransition, bodyMetricValue, canPersistSootheIntimacy, clearVibeStateInTx, collectBodyMetricDeltas,
  computeDiscretePetExpressiveState, createRerollOutcome, evaluateBodyActionCooldown, PET_INTERACTION_SPECS,
  restoreNormalPosturesFromFocusSilent, restoreNormalPosturesFromPreset, VIBE_PRESET_SPECS, writeVibeStateDb,
  type AffectBodyAction, type PersistedVibeState,
} from './body-action-transition.ts'
import type { BodyAction, BodyCueSummary, BodyOverview, BodyUpdate, CanonicalVitals } from './body-state.ts'
import type { HomeBodyStore } from './body-store.ts'
import type { CompanionCoreDb } from './core-db-client.ts'
import type { ExpressionSnapshotInput } from './context.ts'
import type { GenerationExpected } from './generation.ts'
import {
  applyGrowthEdit,
  clampGrowthAutoEvolveEvery,
  mutateGrowthAutoEvolutionDb,
  projectAutoEvolutionToPersona,
  type GrowthAutoEvolutionState,
} from './growth-evolution-config.ts'
import { checkNoCredentialRetention } from './growth-retention.ts'
import { classifyMoodLevel } from './kv-cache-shield.ts'
import type { HomeLifeStore, LifeOverviewSliceOptions, LifeSchedulerSnapshot } from './life-store.ts'
import { builtinLifeSource, initializationDay, normalizeAutoScheduleSettings } from './life.ts'
import type { DayPlan, LifeCommand, LifeOverview, LifeSettings } from './life.ts'
import { createMood, decayMood, settleCanonicalVitals, settledMoodSummary, settleVitals } from './model.ts'
import {
  buildPersonaTree, detachDanglingParents, queryPersonaTree, resolveGrowthReviewInList,
  selectActiveSubjectiveInsights,
  type MemoryChangeImpact, type PersonaTreeQueryResult, type PersonaTreeView,
} from './persona-tree.ts'
import { computeRelationshipSummary } from './relationship.ts'
import type { AvenloCoreDbPort } from './service-contracts.ts'
import {
  appendGrowthTrait, applyBase, assertLifeCommandAllowed, assertPostureValid, assertSnapshotBudget,
  boolean, buildCompanionSnapshot, commitMoodRecord, commitVitalsRecord, currentDay,
  MAX_LEARNING_HIGHLIGHTS, mutatePersonaDb, openCompanionEnvironment, readBaselineFromDb,
  readMoodFromDb, readPersonaDocumentFromDb, reconcilePersonaMemoryChangeDb, restoreBaselineRecord,
  restoreCompanionKvSnapshot, sanitizeLearningSourceDoc, sanitizeSafeLearningText, saveBaselineRecord,
  validatePersonaRecord, writeLearningHighlightsDb, type SettledSnapshot,
} from './store-persistence.ts'
import { pickDefined } from './shared.ts'
import type {
  BodyActionOutcome, CompanionAmbientNow, CompanionExtendedPetAction, CompanionGenerationKind,
  CompanionLearningHighlight, CompanionLearningReactionKind, CompanionLearningSignal, CompanionLifeHeroSnapshot,
  CompanionLifeSchedulerStatus, CompanionLimits, CompanionRecentPetMoment, CompanionRelationshipSummary,
  CompanionTeachingStyle, CompanionVibePreset, CompanionVoiceCommitmentInput, GrowthId, GrowthInput, GrowthUpdate,
  MoodChange, MoodState, PersonaBaseline, PersonaRecord, PersonaUpdate, SessionPosture, VitalsChange, VitalsSnapshot,
  VitalsState,
} from './types.ts'

export type { CompanionExtendedPetAction, CompanionVibePreset } from './types.ts'
export { MAX_LEARNING_HIGHLIGHTS } from './store-persistence.ts'

/** 纯内存桌宠瞬态互动情绪余韵保留时长（10 分钟）。 */
export const RECENT_PET_MOMENT_TTL_MS = 10 * 60_000
/** 纯内存会话级学习探索反馈信号保留时长（20 分钟）。 */
const LEARNING_SIGNAL_TTL_MS = 20 * 60_000
/** 每个存活根会话最多保留的近期学习探索微轨迹条数。 */
const MAX_LEARNING_TRAIL_ENTRIES = 5
/** 高频学习信号触发 `persona.json` 落盘的去抖合并窗口（毫秒）。 */
export const LEARNING_HIGHLIGHTS_DEBOUNCE_MS = 200
const LEARNING_TRAIL_DEDUP_MS = 5_000

function cloneLearningHighlight(item: CompanionLearningHighlight): CompanionLearningHighlight {
  return { ...item, ...pickDefined({ sourceDoc: item.sourceDoc === undefined ? undefined : { ...item.sourceDoc } }) }
}

/** 一个持久人设和全局心情；姿态随根会话释放，不包含记忆后端。 */
export class CompanionStore {
  private pending: Promise<void> = Promise.resolve()
  private lastHighlightPersist: Promise<void> = Promise.resolve()
  private highlightPersistTimer: ReturnType<typeof setTimeout> | undefined
  private highlightDirty = false
  private disposed = false
  private readonly postures = new Map<SessionId, SessionPosture>()
  private readonly learningTrails = new Map<SessionId, CompanionLearningSignal[]>()
  private readonly learningTrailRevisions = new Map<SessionId, number>()
  private readonly learningHighlights: CompanionLearningHighlight[]
  private personaRevision = 0
  private moodRevision = 0
  private lifeRevision = 0
  private vibePreset: CompanionVibePreset | undefined
  private vibeProactivityOverride: number | undefined
  private defaultPosture: SessionPosture = { label: '自然' }
  private lifeSchedulerStatusReader: ((now?: number) => CompanionLifeSchedulerStatus) | undefined
  /** 包含domain、scope及value的完整UTF-8字节上限。 */
  readonly maxSnapshotBytes: number
  private readonly maxGrowth: number
  private readonly maxVisible: number
  private eventNo: number
  private lastPettingAt = Number.NEGATIVE_INFINITY
  private recentPetMoment: CompanionRecentPetMoment | undefined
  private lastBodyAction: AffectBodyAction | undefined
  private lastBodyActionAt = Number.NEGATIVE_INFINITY
  private bodyActionStreak = 0
  private lastEffectiveSootheIntimacyAt = Number.NEGATIVE_INFINITY
  private readonly unsubscribeDomainChanged: () => void
  private lastDbStamp: string
  private hasPendingCascadePersist = false

  private constructor(
    private readonly db: CompanionCoreDb,
    private readonly ownsDb: boolean,
    private record: PersonaRecord,
    private mood: MoodState,
    private vitals: VitalsState,
    limits: CompanionLimits,
    private readonly life: HomeLifeStore,
    private readonly body: HomeBodyStore,
    initialLearningHighlights: readonly CompanionLearningHighlight[] = [],
    initialVibeState?: PersistedVibeState,
  ) {
    this.learningHighlights = initialLearningHighlights.slice(0, MAX_LEARNING_HIGHLIGHTS).map(cloneLearningHighlight)
    if (initialVibeState !== undefined) {
      this.vibePreset = initialVibeState.vibePreset
      this.vibeProactivityOverride = initialVibeState.vibePreset === undefined
        ? undefined
        : VIBE_PRESET_SPECS[initialVibeState.vibePreset].proactivity
      this.defaultPosture = structuredClone(initialVibeState.defaultPosture)
    }
    this.eventNo = Math.max(mood.lastSource?.eventNo ?? 0, vitals.lastSource?.eventNo ?? 0)
    this.maxSnapshotBytes = limits.maxSnapshotBytes ?? 16_384
    this.maxGrowth = limits.maxGrowthEntries ?? 12
    this.maxVisible = limits.maxVisibleGrowthEntries ?? 8
    if (!Number.isInteger(this.maxSnapshotBytes) || this.maxSnapshotBytes < 512 || this.maxSnapshotBytes > 16_384) throw new Error('companion: invalid snapshot byte limit')
    if (!Number.isInteger(this.maxGrowth) || this.maxGrowth < 1 || this.maxGrowth > 30) throw new Error('companion: invalid growth limit')
    if (!Number.isInteger(this.maxVisible) || this.maxVisible < 1 || this.maxVisible > 12) throw new Error('companion: invalid visible growth limit')
    this.validate(record)
    this.assertSnapshot(record, mood)
    this.lastDbStamp = this.db.getChangeStamp()
    this.unsubscribeDomainChanged = this.db.subscribeDomainChanged((event) => {
      if (!this.disposed && (event.domain === 'memory' || event.domain === 'commitments' || event.domain === 'companion')) {
        this.refreshFromCoreDb(event.domain)
      }
    })
  }

  /** 在 apply 时打开单一权威 `avenlo-core.sqlite`（不存在时初始化内置人设与生活/身体状态）。 */
  static async open(
    targetPathOrDb: string | AvenloCoreDbPort | CompanionCoreDb,
    limits: CompanionLimits = {},
    options?: { readonly coreDb?: AvenloCoreDbPort },
  ): Promise<CompanionStore> {
    const source = options?.coreDb ?? targetPathOrDb
    const { db, ownsDb, life, body, record, learningHighlights, mood, vitals, vibeState } = await openCompanionEnvironment(
      source,
      limits.maxGrowthEntries ?? 12,
    )
    return new CompanionStore(db, ownsDb, record, mood, vitals, limits, life, body, learningHighlights, vibeState)
  }

  /** 返回当前 Store 绑定的核心 SQLite 数据库客户端。 */
  coreDb(): CompanionCoreDb {
    return this.db
  }

  /**
   * 响应跨领域 SQLite 变更（如 `memories` 触发器级联删除孤儿 `persona_insights` 或 `commitments` 更新），
   * 从单一权威数据库重新对齐内存镜像。
   * @param domain - 触发刷新的领域名（`'memory'` / `'commitments'` / `undefined` 全量）。
   * @returns 内存人设或承诺镜像发生实质变化时返回 `true`。
   */
  refreshFromCoreDb(domain?: string): boolean {
    let changed = false
    if (domain === undefined || domain === 'memory' || domain === 'companion') {
      const latestDoc = readPersonaDocumentFromDb(this.db)
      if (latestDoc !== undefined) {
        this.hasPendingCascadePersist = latestDoc.cascadeReconciled !== undefined
        if (!isDeepStrictEqual(this.record, latestDoc.persona)) {
          this.record = latestDoc.persona
          this.personaRevision += 1
          changed = true
        }
      }
    }
    if (domain === undefined || domain === 'commitments' || domain === 'companion') {
      const opts = { includeHistory: false, includeDiary: false, includeReviews: false } as const
      const day = currentDay(Date.now())
      const before = this.life.overview(day, opts).promises
      this.life.refreshPromisesFromDb()
      const after = this.life.overview(day, opts).promises
      if (!isDeepStrictEqual(before, after)) {
        this.lifeRevision += 1
        changed = true
      }
    }
    if (domain === undefined) this.lastDbStamp = this.db.getChangeStamp()
    return changed
  }

  private syncIfStale(): void {
    if (this.disposed || this.db.isClosed()) return
    if (this.db.getChangeStamp() !== this.lastDbStamp) this.refreshFromCoreDb()
  }

  private serialize<T>(operation: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    const task = this.pending.then(() => { signal?.throwIfAborted(); return operation() })
    this.pending = task.then(() => {}, () => {})
    return task
  }
  private mutate<T>(
    change: (next: PersonaRecord) => T,
    signal?: AbortSignal,
    hooks?: {
      readonly proactivityOverride?: () => number | undefined
      readonly inTxAfterWrite?: (prepare: (sql: string) => StatementSync) => void
      readonly afterCommit?: () => void
    },
  ): Promise<T> {
    return this.serialize(() => mutatePersonaDb({
      db: this.db,
      change,
      validateNext: (next) => {
        validatePersonaRecord(next, this.maxGrowth)
        this.assertSnapshot(
          next, decayMood(this.mood, Date.now()), this.vitals, [createMood(0)],
          hooks?.proactivityOverride ? hooks.proactivityOverride() : this.vibeProactivityOverride,
        )
      },
      inTxAfterWrite: hooks?.inTxAfterWrite,
      onCommitted: (next) => {
        this.record = next
        this.hasPendingCascadePersist = false
        hooks?.afterCommit?.()
        this.personaRevision += 1
        this.lastDbStamp = this.db.getChangeStamp()
      },
      signal,
    }), signal)
  }
  private validate(record: PersonaRecord): void {
    validatePersonaRecord(record, this.maxGrowth)
    this.assertSnapshot(record, createMood(0))
  }
  private buildSnapshot(
    record: PersonaRecord,
    mood: MoodState,
    vitals: VitalsSnapshot = settleVitals(this.vitals, Date.now(), this.life.currentSchedule()),
    now = Date.now(),
  ): SettledSnapshot {
    return buildCompanionSnapshot({
      record, mood, vitals, proactivityOverride: this.vibeProactivityOverride, maxVisible: this.maxVisible, now,
    })
  }
  private assertSnapshot(
    record: PersonaRecord, mood: MoodState, vitals: VitalsState = this.vitals,
    extraMoods?: readonly MoodState[], proactivityOverride = this.vibeProactivityOverride,
  ): void {
    assertSnapshotBudget({
      record, mood, vitals, schedule: this.life.currentSchedule(), proactivityOverride,
      maxVisible: this.maxVisible, maxSnapshotBytes: this.maxSnapshotBytes, ...pickDefined({ extraMoods }),
    })
  }

  /** 人设当前值的副本；不读取别的插件或记忆后端。
   * @returns 脱离内部引用的人设副本。
   */
  persona(): PersonaRecord { this.syncIfStale(); return structuredClone(this.record) }
  /**
   * 为确认卡验证新值与完整域预算，不修改磁盘或当前态。
   * @param update - 模型提出的基础人设变更。
   * @returns 验证后的完整人设副本。
   */
  previewPersona(update: PersonaUpdate): PersonaRecord {
    const next = this.persona()
    applyBase(next, update)
    this.validate(next)
    this.assertSnapshot(next, decayMood(this.mood, Date.now()))
    return next
  }
  /** 显式编辑唯一基础设定；超限在持久化前拒绝。
   * @param update - 仅本次指定的字段，未提供字段保留原值。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @param expected - 确认时展示的精确内容，持锁后重验。
   */
  updatePersona(update: PersonaUpdate, signal?: AbortSignal, expected?: Pick<PersonaRecord, 'name' | 'description' | 'style'>): Promise<void> {
    let proactivityChanged = false
    return this.mutate((next) => {
      if (expected !== undefined && !isDeepStrictEqual({ name: next.name, description: next.description, style: next.style }, expected)) {
        throw new Error('companion: 基础人设已变化，请重新确认。')
      }
      const beforeProactivity = next.style.proactivity
      applyBase(next, update)
      proactivityChanged = update.style?.proactivity !== undefined && next.style.proactivity !== beforeProactivity
    }, signal, {
      proactivityOverride: () => (proactivityChanged ? undefined : this.vibeProactivityOverride),
      inTxAfterWrite: (prepare) => { if (proactivityChanged) clearVibeStateInTx(prepare) },
      afterCommit: () => {
        if (!proactivityChanged) return
        const previousPreset = this.vibePreset
        this.vibePreset = undefined
        this.vibeProactivityOverride = undefined
        this.defaultPosture = restoreNormalPosturesFromPreset(this.postures, previousPreset)
      },
    })
  }
  savePersonaBaseline(signal?: AbortSignal): Promise<void> {
    return this.serialize(() => saveBaselineRecord(this.db, signal), signal)
  }
  async personaBaseline(signal?: AbortSignal): Promise<PersonaBaseline | null> {
    await this.pending
    signal?.throwIfAborted()
    const baseline = readBaselineFromDb(this.db)
    signal?.throwIfAborted()
    return baseline === undefined ? null : structuredClone(baseline)
  }
  restorePersonaBaseline(signal?: AbortSignal): Promise<PersonaBaseline> {
    return this.serialize(async () => {
      const { next, baseline } = await restoreBaselineRecord(this.db, (candidate) => {
        this.validate(candidate)
        this.assertSnapshot(candidate, decayMood(this.mood, Date.now()))
      }, signal)
      const previousPreset = this.vibePreset
      this.record = next
      this.vibePreset = undefined
      this.vibeProactivityOverride = undefined
      this.defaultPosture = restoreNormalPosturesFromPreset(this.postures, previousPreset)
      this.personaRevision += 1
      return baseline
    }, signal)
  }
  /** 为根会话准备表达姿态，不重置全局心情。
   * @param session - 真实根 Session 身份；省略快照参数时只返回全局域。
   */
  attachSession(session: SessionId): Promise<void> {
    return this.serialize(() => {
      if (!this.postures.has(session)) this.postures.set(session, structuredClone(this.defaultPosture))
    })
  }
  /** 只释放根会话姿态，保留全局心情。
   * @param session - 真实根 Session 身份；省略快照参数时只返回全局域。
   */
  detachSession(session: SessionId): Promise<void> {
    return this.serialize(() => {
      this.postures.delete(session)
      this.learningTrails.delete(session)
      this.learningTrailRevisions.delete(session)
    })
  }
  /**
   * 只读返回供 KV-Cache 前缀稳定性屏蔽层使用的单调状态修订号（零磁盘 I/O，不推进时钟）。
   * @param session - 可选根会话标识，用于附加会话级学习轨迹修订号。
   * @returns 包含人设、显式心情、生活编辑与可选会话学习轨迹版本号的只读对象。
   */
  contextRevisions(session?: SessionId): {
    readonly persona: number
    readonly mood: number
    readonly life: number
    readonly learningTrail: number
  } {
    return {
      persona: this.personaRevision,
      mood: this.moodRevision,
      life: this.lifeRevision,
      learningTrail: session === undefined ? 0 : (this.learningTrailRevisions.get(session) ?? 0),
    }
  }
  /**
   * 只读返回最近一次已提交的原始模拟心情标签与三维值（不含被动时间衰减），供稳定语义指纹判定使用。
   * @returns 脱离内部引用的已提交心情标签与三维数值副本。
   */
  committedMoodSnapshot(): Pick<MoodState, 'label' | 'current'> {
    return {
      label: this.mood.label,
      current: { ...this.mood.current },
    }
  }
  private settledCanonicalVitals(safeNow: number): CanonicalVitals {
    return settleCanonicalVitals(this.vitals, safeNow, this.life.currentSchedule())
  }
  private settledMoodValues(safeNow: number): ReturnType<typeof settledMoodSummary> {
    return settledMoodSummary(this.mood, safeNow)
  }
  private settledMoodLabel(safeNow: number): string {
    return this.settledMoodValues(safeNow).label
  }

  /**
   * 只读读取已结算的模拟心情标签（心情关闭时返回空串，零克隆）。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @returns 当前有效心情标签，关闭心情时为空串。
   */
  settledMoodLabelForService(now = Date.now()): string {
    if (!this.moodEnabled()) return ''
    const safeNow = Number.isFinite(now) ? now : Date.now()
    return this.settledMoodLabel(safeNow)
  }

  /**
   * 只读读取指定已附加根会话的短时姿态副本（跳过完整快照与成长克隆）。
   * @param session - 目标根会话标识。
   * @returns 对应的短时姿态副本，未设定时为 `undefined`。
   */
  postureFor(session: SessionId): SessionPosture | undefined {
    const posture = this.postures.get(session)
    return posture === undefined ? undefined : structuredClone(posture)
  }

  /**
   * 仅获取表达流所需的全局静默状态与已结算心情标签，避免全量 snapshot 克隆。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @returns 当前静默标记与已结算心情标签。
   */
  expressionStatus(now = Date.now()): { readonly silent: boolean; readonly moodLabel: string } {
    const safeNow = Number.isFinite(now) ? now : Date.now()
    return {
      silent: this.record.silent,
      moodLabel: !this.moodEnabled() ? '' : this.settledMoodLabel(safeNow),
    }
  }

  /**
   * 聚合 `avenlo-companion:expression` 所需的轻量零全量历史/零日历快照输入。
   * @param sessionId - 目标根会话标识。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @param sharedMemoryCount - 可选共享客观记忆条数，供关系阶段判定使用。
   * @returns 供表达提示渲染与缓存指纹计算使用的聚合输入。
   */
  expressionSnapshotInputs(
    sessionId: SessionId,
    now = Date.now(),
    sharedMemoryCount?: number,
  ): {
    readonly snapshot: ExpressionSnapshotInput
    readonly customSchedule: boolean
    readonly body: BodyCueSummary
    readonly ambient: CompanionAmbientNow
    readonly relationship?: {
      readonly stageId: CompanionRelationshipSummary['stageId']
      readonly stageLabel: string
      readonly toneHint: string
    }
    readonly recentPetMoment?: CompanionRecentPetMoment
    readonly subjectiveInsights: readonly string[]
    readonly moodLevel: string
    readonly moodLabel: string
  } {
    const safeNow = Number.isFinite(now) ? now : Date.now()
    this.syncIfStale()
    const day = initializationDay(safeNow)
    const schedule = this.life.currentSchedule()
    const customSchedule = schedule.source !== builtinLifeSource
    const moodEnabled = this.moodEnabled()
    const proactivity = this.proactivity()
    const canonical = this.settledCanonicalVitals(safeNow)
    const moodSettled = this.settledMoodValues(safeNow)
    const moodLabel = !moodEnabled ? '' : moodSettled.label.trim()
    const moodLevel = classifyMoodLevel(
      { label: moodSettled.label, current: { ...this.mood.current } },
      moodEnabled,
    )
    const body = this.body.cueSummary(day, canonical, schedule, safeNow)
    const ambient = computeAmbientNow(
      this.life.ambientInput(day, safeNow, sessionId),
      body,
      safeNow,
      sessionId,
    )
    const recentPetMoment = this.getRecentPetMoment(safeNow)
    const relSummary = computeRelationshipSummary({
      body, life: this.life.relationshipDigest(), now: safeNow, ...pickDefined({ sharedMemoryCount }),
    })
    const hasProgressedMilestone = relSummary.milestones.some(
      item => item.achieved && item.id !== 'first-meeting',
    )
    const relationship = relSummary.stageId !== 'acquaintance' || hasProgressedMilestone
      ? { stageId: relSummary.stageId, stageLabel: relSummary.stageLabel, toneHint: relSummary.toneHint }
      : undefined
    const subjectiveInsights = !this.record.silent ? this.activeSubjectiveInsights(3) : []
    const style = this.record.style
    const snapshot: ExpressionSnapshotInput = {
      silent: this.record.silent,
      proactivity,
      moodEnabled,
      mood: { label: moodSettled.label, current: moodSettled.current },
      persona: {
        style: {
          playfulness: style.playfulness, proactivity: style.proactivity, length: style.length,
          cute: style.cute, action: style.action, custom: style.custom,
          swearLevel: style.swearLevel, swearWords: [...style.swearWords], filler: style.filler, selfMock: style.selfMock,
          ...pickDefined({
            userAddresses: style.userAddresses?.length ? style.userAddresses.map(entry => ({ ...entry })) : undefined,
          }),
        },
      },
    }
    return {
      snapshot, customSchedule, body, ambient,
      ...pickDefined({ relationship, recentPetMoment }),
      subjectiveInsights, moodLevel, moodLabel,
    }
  }

  /** 全局投影不含姿态；指定会话时另附该会话的只读姿态。
   * @param session - 真实根 Session 身份；省略快照参数时只返回全局域。
   * @param now - 可选只读取样毫秒时间，默认当前时间。
   * @returns 全局值，指定根会话时另附自身姿态。
   */
  snapshot(session?: SessionId, now = Date.now()): SettledSnapshot {
    this.syncIfStale()
    const safeNow = Number.isFinite(now) ? now : Date.now()
    const schedule = this.life.currentSchedule()
    const value = this.buildSnapshot(
      this.record,
      decayMood(this.mood, safeNow),
      settleVitals(this.vitals, safeNow, schedule),
      safeNow,
    )
    const posture = session === undefined ? undefined : this.postures.get(session)
    return {
      ...value,
      ...pickDefined({
        moodEnabled: this.moodEnabled() ? undefined : false,
        posture: posture === undefined ? undefined : structuredClone(posture),
      }),
    }
  }
  /** 根会话工具改变全局心情；持锁读取最新事件，结算后原子提交。
   * @param session - 真实根 Session 身份；省略快照参数时只返回全局域。
   * @param change - 逻辑模型明确下达的模拟状态变化。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   */
  setMood(session: SessionId, change: MoodChange, signal?: AbortSignal): Promise<void> {
    return this.serialize(() => this.commitMood(session, change, signal), signal)
  }

  private async commitMood(
    session: SessionId | undefined, change: MoodChange, signal?: AbortSignal, checkLive?: () => void, suppressRevision = false,
  ): Promise<void> {
    const { mood, eventNo } = await commitMoodRecord({
      db: this.db, session, change, isSessionAttached: target => this.postures.has(target),
      moodEnabled: () => this.moodEnabled(), nextEventNumber: persisted => this.nextEventNumber(persisted),
      assertBudget: (next) => { this.assertSnapshot(this.record, next) }, signal, checkLive,
    })
    this.mood = mood
    this.eventNo = eventNo
    if (!suppressRevision) this.moodRevision += 1
  }
  private nextEventNumber(persisted = 0): number {
    const next = Math.max(this.eventNo, persisted) + 1
    if (!Number.isSafeInteger(next)) throw new Error('companion: invalid event number')
    return next
  }
  setVitals(session: SessionId, change: VitalsChange, signal?: AbortSignal): Promise<void> {
    return this.serialize(() => this.commitVitals(session, change, signal), signal)
  }

  private async commitVitals(
    session: SessionId | undefined, change: VitalsChange, signal?: AbortSignal, checkLive?: () => void, suppressRevision = false,
  ): Promise<void> {
    const { vitals, eventNo, meal } = await commitVitalsRecord({
      db: this.db, session, change, isSessionAttached: target => this.postures.has(target),
      scheduleAt: () => this.life.currentSchedule(), nextEventNumber: persisted => this.nextEventNumber(persisted),
      assertBudget: (stored, now) => { this.assertSnapshot(this.record, decayMood(this.mood, now), stored) }, signal, checkLive,
    })
    this.vitals = vitals
    this.eventNo = eventNo
    if (!suppressRevision) this.moodRevision += 1
    if (meal !== undefined && this.body.enabled()) {
      await this.body.meal(meal.beforeHunger, meal.current, meal.now, this.life.currentSchedule())
    }
  }

  private recordRecentMoment(kind: CompanionExtendedPetAction, at: number, summary: string, bumpRevision = true): void {
    this.recentPetMoment = { kind, at, expiresAt: at + RECENT_PET_MOMENT_TTL_MS, summary }
    if (bumpRevision) this.moodRevision += 1
  }

  private discretePetState(now: number): { readonly moodKey: string; readonly relStageId: string } {
    const day = currentDay(now), schedule = this.life.currentSchedule()
    const settledVitals = settleVitals(this.vitals, now, schedule)
    const bodyCue = this.body.enabled() ? this.body.cueSummary(day, settledVitals.current, schedule, now) : undefined
    return computeDiscretePetExpressiveState({
      moodEnabled: this.moodEnabled(),
      settledMood: { label: this.settledMoodValues(now).label, current: { ...this.mood.current } },
      settledVitals, bodyCue, recentPetMoment: this.getRecentPetMoment(now),
      relStageId: this.relationshipSummary(now).stageId,
    })
  }

  /**
   * 读取纯内存保留的最近 10 分钟内桌宠互动情绪余韵；过期自动清理并返回 `undefined`，绝不写盘。
   * @param now - 可选判定时间戳（Unix 毫秒），默认当前系统时间。
   * @returns 未过期的桌宠互动余韵副本，或不存在/已过期时的 `undefined`。
   */
  getRecentPetMoment(now = Date.now()): CompanionRecentPetMoment | undefined {
    const current = this.recentPetMoment
    if (current === undefined) return undefined
    const safeNow = Number.isFinite(now) ? now : Date.now()
    if (safeNow >= current.expiresAt) {
      this.recentPetMoment = undefined
      return undefined
    }
    return { ...current }
  }

  /**
   * 记录指定存活根会话的瞬态学习探索信号（`explored` / `aha` / `confused`），仅存于内存并严格按会话隔离。
   * @param session - 已附加的根 Session 身份。
   * @param input - 经客户端校验并待落入教学上下文的学习事件负载。
   * @param now - 可选判定时间戳（Unix 毫秒），默认当前系统时间。
   * @returns 记录成功后的学习信号副本；会话未附加或主题无效时返回 `undefined`。
   */
  recordLearningSignal(
    session: SessionId,
    input: {
      readonly kind: CompanionLearningReactionKind
      readonly topic: string
      readonly title?: string
      readonly detail?: string
      readonly graphFilePath?: string
      readonly sourceDoc?: { readonly path: string; readonly page?: number }
    },
    now = Date.now(),
  ): CompanionLearningSignal | undefined {
    if (!this.postures.has(session)) return undefined
    const validKinds: readonly string[] = ['explored', 'aha', 'confused']
    if (!validKinds.includes(input.kind)) return undefined
    const topic = sanitizeSafeLearningText(input.topic, 32)
    if (topic === undefined) return undefined
    const title = sanitizeSafeLearningText(input.title, 48)
    const detail = sanitizeSafeLearningText(input.detail, 160)
    const graphFilePath = sanitizeSafeLearningText(input.graphFilePath, 256)
    const sourceDoc = sanitizeLearningSourceDoc(input.sourceDoc)
    const safeNow = Number.isFinite(now) ? now : Date.now()
    const signal: CompanionLearningSignal = {
      kind: input.kind, topic, ...pickDefined({ title, detail }),
      at: safeNow, expiresAt: safeNow + LEARNING_SIGNAL_TTL_MS,
    }
    const existing = (this.learningTrails.get(session) ?? []).filter(item => item.expiresAt > safeNow)
    const latest = existing.at(-1)
    if (
      latest !== undefined
      && latest.kind === signal.kind
      && latest.topic === signal.topic
      && (latest.detail ?? '') === (signal.detail ?? '')
      && safeNow - latest.at < LEARNING_TRAIL_DEDUP_MS
    ) {
      const refreshed: CompanionLearningSignal = { ...latest, at: safeNow, expiresAt: signal.expiresAt }
      existing[existing.length - 1] = refreshed
      this.learningTrails.set(session, existing)
      this.learningTrailRevisions.set(session, (this.learningTrailRevisions.get(session) ?? 0) + 1)
      return { ...refreshed }
    }
    const nextTrail = [...existing, signal].slice(-MAX_LEARNING_TRAIL_ENTRIES)
    this.learningTrails.set(session, nextTrail)
    this.learningTrailRevisions.set(session, (this.learningTrailRevisions.get(session) ?? 0) + 1)
    this.recordLearningHighlight(signal, session, { graphFilePath, sourceDoc })
    return { ...signal }
  }

  private recordLearningHighlight(
    signal: CompanionLearningSignal,
    session: SessionId,
    anchors?: {
      readonly graphFilePath?: string | undefined
      readonly sourceDoc?: { readonly path: string; readonly page?: number } | undefined
    },
  ): void {
    const existingIdx = this.learningHighlights.findIndex(item => item.topic === signal.topic)
    const existing = existingIdx >= 0 ? this.learningHighlights[existingIdx] : undefined
    const preserveExistingKind = existing !== undefined
      && signal.kind === 'explored'
      && (existing.kind === 'aha' || existing.kind === 'confused')
    const sessionId = sanitizeSafeLearningText(String(session), 128) ?? existing?.sessionId
    const graphFilePath = anchors?.graphFilePath ?? existing?.graphFilePath
    const sourceDoc = anchors?.sourceDoc ?? existing?.sourceDoc
    const nextEntry: CompanionLearningHighlight = {
      topic: signal.topic,
      kind: preserveExistingKind ? existing.kind : signal.kind,
      at: signal.at,
      ...pickDefined({
        title: signal.title ?? existing?.title,
        sessionId,
        graphFilePath,
        sourceDoc: sourceDoc === undefined ? undefined : { ...sourceDoc },
      }),
    }
    if (existingIdx >= 0) this.learningHighlights.splice(existingIdx, 1)
    this.learningHighlights.unshift(nextEntry)
    if (this.learningHighlights.length > MAX_LEARNING_HIGHLIGHTS) {
      this.learningHighlights.length = MAX_LEARNING_HIGHLIGHTS
    }
    this.scheduleLearningHighlightsPersist()
  }

  private scheduleLearningHighlightsPersist(): void {
    if (this.disposed) return
    this.highlightDirty = true
    if (this.highlightPersistTimer !== undefined) {
      clearTimeout(this.highlightPersistTimer)
    }
    this.highlightPersistTimer = setTimeout(() => {
      this.highlightPersistTimer = undefined
      void this.commitLearningHighlightsPersist()
    }, LEARNING_HIGHLIGHTS_DEBOUNCE_MS)
    this.highlightPersistTimer.unref()
  }

  private commitLearningHighlightsPersist(): Promise<void> {
    if (!this.highlightDirty) return this.lastHighlightPersist
    this.highlightDirty = false
    const snapshot = this.learningHighlights.map(cloneLearningHighlight)
    const task = this.serialize(() => writeLearningHighlightsDb(
      this.db,
      snapshot,
    ))
    this.lastHighlightPersist = task
    // Prevent unhandled rejections when callers invoke recordLearningSignal without awaiting flushLearningHighlights,
    // and restore highlightDirty so a later flush retries persisting the unsaved snapshot after transient I/O errors.
    void task.catch((error: unknown) => {
      if (!this.disposed) {
        this.highlightDirty = true
      }
      if (this.lastHighlightPersist === task) {
        this.lastHighlightPersist = Promise.resolve()
      }
      console.warn('companion: failed to persist learningHighlights', error)
    })
    return task
  }

  /**
   * 立即取消去抖定时器并等待共学亮点原子持久化完成。
   * @param signal - 可选取消信号。
   */
  async flushLearningHighlights(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    if (this.highlightPersistTimer !== undefined) {
      clearTimeout(this.highlightPersistTimer)
      this.highlightPersistTimer = undefined
    }
    const task = this.highlightDirty ? this.commitLearningHighlightsPersist() : this.lastHighlightPersist
    await task
    signal?.throwIfAborted()
  }

  /**
   * 读取持久化且按最近时间倒序排列的共学亮点副本（最多 16 条）。
   * @returns 脱离内部引用的共学亮点数组副本。
   */
  getLearningHighlights(): readonly CompanionLearningHighlight[] {
    return this.learningHighlights.map(cloneLearningHighlight)
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribeDomainChanged()
    if (this.highlightPersistTimer !== undefined) {
      clearTimeout(this.highlightPersistTimer)
      this.highlightPersistTimer = undefined
    }
    if (this.ownsDb) this.db.close()
  }

  /**
   * 读取指定根会话尚未过期的有序学习探索微轨迹（最多 5 条）；过期项自动剔除。
   * @param session - 目标根 Session 身份。
   * @param now - 可选判定时间戳（Unix 毫秒），默认当前系统时间。
   * @returns 按时间升序排列的未过期学习信号副本数组。
   */
  getLearningTrail(session: SessionId, now = Date.now()): readonly CompanionLearningSignal[] {
    const current = this.learningTrails.get(session)
    if (current === undefined || current.length === 0) return []
    const safeNow = Number.isFinite(now) ? now : Date.now()
    const live = current.filter(item => item.expiresAt > safeNow)
    if (live.length === 0) {
      this.learningTrails.delete(session)
      return []
    }
    if (live.length !== current.length) {
      this.learningTrails.set(session, live)
    }
    return live.map(item => ({ ...item }))
  }

  /**
   * 读取指定根会话尚未过期的学习探索反馈信号；过期自动清理并返回 `undefined`。
   * @param session - 目标根 Session 身份。
   * @param now - 可选判定时间戳（Unix 毫秒），默认当前系统时间。
   * @returns 未过期的学习信号副本，或不存在/已过期时的 `undefined`。
   */
  getLearningSignal(session: SessionId, now = Date.now()): CompanionLearningSignal | undefined {
    const trail = this.getLearningTrail(session, now)
    return trail.at(-1)
  }

  /** Reuse the Companion writer and owner switches for an explicit, accepted Pet action.
   * @param session - Active root that received the action, or `null` for sessionless owner pet interactions.
   * @param action - Accepted Pet action.
   * @param live - Revalidates the exact root (or lifetime) before the durable commit.
   * @param signal - Cancellation before durable commit.
   * @returns Whether the action was recorded.
   */
  recordPetInteraction(
    session: SessionId | null,
    action: CompanionExtendedPetAction,
    live: () => boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    return this.serialize(async () => {
      if (!live() || !this.moodEnabled()) return false
      if (session !== null && !this.postures.has(session)) return false
      if (!Object.hasOwn(PET_INTERACTION_SPECS, action)) return false
      const spec = PET_INTERACTION_SPECS[action]
      const now = Date.now()
      if (spec.kind === 'mood' && spec.cooldownMs !== undefined && now - this.lastPettingAt < spec.cooldownMs) {
        return false
      }
      const checkLive = () => {
        if (!live()) throw new Error('companion: root Session changed during the Pet action')
      }
      const sourceSession = session ?? undefined
      const beforeDiscrete = this.discretePetState(now)
      const prevMood = structuredClone(this.mood)
      const prevVitals = structuredClone(this.vitals)
      const prevEventNo = this.eventNo
      const prevMoodRevision = this.moodRevision
      const prevSootheAt = this.lastEffectiveSootheIntimacyAt
      const snapshotBefore = this.db.withRead((_db, prepare) => ({
        mood: prepare("SELECT value_json FROM companion_kv WHERE key = 'mood'").get() as { value_json?: string } | undefined,
        vitals: prepare("SELECT value_json FROM companion_kv WHERE key = 'vitals'").get() as { value_json?: string } | undefined,
        body: prepare("SELECT value_json FROM companion_kv WHERE key = 'body'").get() as { value_json?: string } | undefined,
        physiology: prepare("SELECT value_json FROM companion_kv WHERE key = 'physiology'").get() as { value_json?: string } | undefined,
      }), { mood: undefined, vitals: undefined, body: undefined, physiology: undefined })
      try {
        if (spec.kind === 'mood') {
          await this.commitMood(sourceSession, spec.mood, signal, checkLive, true)
          if (spec.bodyReaction !== undefined && this.body.enabled()) {
            const day = currentDay(now), schedule = this.life.currentSchedule(), canonical = this.settledCanonicalVitals(now)
            const isComfortSoothe = spec.bodyReaction.action === 'comfort' && spec.bodyReaction.persistSoothe
            const persistSoothe = isComfortSoothe
              ? canPersistSootheIntimacy({
                now, lastEffectiveSootheIntimacyAt: this.lastEffectiveSootheIntimacyAt,
                beforeBodyState: this.body.snapshot(canonical, schedule, now),
                beforeBodyOverview: this.body.cueSummary(day, canonical, schedule, now),
              })
              : false
            await this.body.act(spec.bodyReaction.action, signal, canonical, schedule, persistSoothe)
            if (isComfortSoothe && persistSoothe) this.lastEffectiveSootheIntimacyAt = now
          }
        } else {
          await this.commitVitals(sourceSession, { event: spec.event }, signal, checkLive, true)
        }
        if (spec.counterKind !== undefined) {
          await this.body.recordInteractionCount(spec.counterKind, signal)
        }
      } catch (error) {
        restoreCompanionKvSnapshot(this.db, snapshotBefore)
        this.body.resyncFromDb()
        this.mood = prevMood
        this.vitals = prevVitals
        this.eventNo = prevEventNo
        this.moodRevision = prevMoodRevision
        this.lastEffectiveSootheIntimacyAt = prevSootheAt
        throw error
      }
      if (action === 'petting') this.lastPettingAt = now
      this.recordRecentMoment(action, now, spec.summary, false)
      const afterDiscrete = this.discretePetState(now)
      const moodChanged = afterDiscrete.moodKey !== beforeDiscrete.moodKey
      if (moodChanged) this.moodRevision += 1
      if (moodChanged || afterDiscrete.relStageId !== beforeDiscrete.relStageId) this.lifeRevision += 1
      return true
    }, signal)
  }
  /** 只修改已附加根会话的短时表达约束；完整域超限时保留旧值。
   * @param session - 真实根 Session 身份；省略快照参数时只返回全局域。
   * @param posture - 仅本根会话的标签和有界约束。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   */
  setPosture(session: SessionId, posture: SessionPosture, signal?: AbortSignal): Promise<void> {
    return this.serialize(() => {
      if (!this.postures.has(session)) throw new Error('companion: root Session is not attached')
      assertPostureValid(session, posture, this.maxSnapshotBytes)
      this.postures.set(session, structuredClone(posture))
    }, signal)
  }
  /** 读取当前全局静默免打扰开关状态。
   * @returns 开启免打扰时为 true，否则为 false。
   */
  silent(): boolean { return this.record.silent }
  /** 读取当前全局主动程度（0–100），若有瞬态氛围预设则优先返回调制值。
   * @returns 0 至 100 的整数主动程度。
   */
  proactivity(): number { return this.vibeProactivityOverride ?? this.record.style.proactivity }

  /**
   * 读取当前生效的瞬态氛围档位预设。
   * @returns 当前档位或未设置时的 undefined。
   */
  currentVibePreset(): CompanionVibePreset | undefined { return this.vibePreset }

  /**
   * 按 4 档相处氛围预设调制运行期默认主动度与所有已附加根会话的瞬态姿态（posture），
   * 不修改持久化全局静默开关 `record.silent`（`focus-silent` 仅通过 `proactivity = 0` 抑制主动打扰与语音播报）。
   * @param preset - 用户选择的氛围档位。
   * @param signal - 可选取消信号。
   * @param _options - 兼容保留的可选控制项。
   */
  setVibePreset(
    preset: CompanionVibePreset,
    signal?: AbortSignal,
    _options?: { readonly preserveSilent?: boolean },
  ): Promise<void> {
    return this.serialize(() => {
      if (!Object.hasOwn(VIBE_PRESET_SPECS, preset)) {
        throw new Error('companion: invalid vibe preset')
      }
      const spec = VIBE_PRESET_SPECS[preset]
      writeVibeStateDb(this.db, { vibePreset: preset, defaultPosture: spec.posture }, signal)
      this.vibePreset = preset
      this.vibeProactivityOverride = spec.proactivity
      this.defaultPosture = structuredClone(spec.posture)
      for (const sessionId of this.postures.keys()) {
        this.postures.set(sessionId, structuredClone(spec.posture))
      }
      this.personaRevision += 1
      this.lastDbStamp = this.db.getChangeStamp()
    }, signal)
  }
  /** 用户一键控制全局静默免打扰开关，即时写入并约束所有表达入口；取消静默时同步解除 `focus-silent` 预设覆盖。
   * @param silent - 用户明确选择的免打扰状态。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   */
  setSilent(silent: boolean, signal?: AbortSignal): Promise<void> {
    const nextSilent = boolean(silent)
    const shouldClearFocusSilent = (): boolean =>
      !nextSilent && (this.vibePreset === 'focus-silent' || this.vibeProactivityOverride === 0)
    return this.mutate((next) => { next.silent = nextSilent }, signal, {
      proactivityOverride: () => (shouldClearFocusSilent() ? undefined : this.vibeProactivityOverride),
      inTxAfterWrite: (prepare) => { if (shouldClearFocusSilent()) clearVibeStateInTx(prepare) },
      afterCommit: () => {
        if (!shouldClearFocusSilent()) return
        this.vibePreset = undefined
        this.vibeProactivityOverride = undefined
        this.defaultPosture = restoreNormalPosturesFromFocusSilent(this.postures)
      },
    })
  }
  /** 用户可控制模拟附录是否参与表达；不创建长期记忆。
   * @param enabled - 用户入口明确选择的开关值。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   */
  setGrowthEnabled(enabled: boolean, signal?: AbortSignal): Promise<void> {
    return this.mutate((next) => { next.growthEnabled = enabled }, signal)
  }
  /** 添加模拟成长；完整返回被逐出的身份，避免静默丢弃用户条目。
   * @param input - 调用方准备并标注真实来源的候选值。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @param distinct - 设置页的演化请求跳过同内容条目，其他写入口保留原行为。
   * @returns 新身份、是否保留、被逐出的条目和本次记录修订。
   */
  addGrowth(input: GrowthInput, signal?: AbortSignal, distinct = false): Promise<{
    id: GrowthId
    retained: boolean
    evicted: GrowthId[]
    revision: number
  }> {
    return this.mutate(next => appendGrowthTrait(next, input, this.maxGrowth, distinct), signal)
  }
  /** 用户可更正已有模拟附录，不改基础人设或回写长期事实。
   * @param id - 待操作的稳定条目或演化身份，不接受列表序号。
   * @param update - 仅本次指定的字段，未提供字段保留原值。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   */
  editGrowth(id: GrowthId, update: GrowthUpdate, signal?: AbortSignal): Promise<void> {
    return this.mutate((next) => { applyGrowthEdit(next, id, update) }, signal)
  }
  /** 原子更新跨端自动成长演化配置、轮数计数或最近一次演化结果（不扰动表达 KV-Cache 版本号）。 */
  updateGrowthAutoEvolution(
    updater: (current: GrowthAutoEvolutionState, prepare: (sql: string) => StatementSync) => GrowthAutoEvolutionState | undefined,
    signal?: AbortSignal,
  ): Promise<{ readonly state: GrowthAutoEvolutionState; readonly changed: boolean }> {
    return this.serialize(() => {
      const outcome = mutateGrowthAutoEvolutionDb(this.db, updater, signal)
      if (outcome.changed) {
        this.record = { ...this.record, ...projectAutoEvolutionToPersona(outcome.state) }
        this.lastDbStamp = this.db.getChangeStamp()
      }
      return outcome
    }, signal)
  }
  /** 设置并持久化跨端自动成长演化总开关与触发轮数（夹紧 `10..500`）。 */
  async setGrowthAutoEvolution(
    enabled: boolean,
    everyTurns: number,
    signal?: AbortSignal,
  ): Promise<{ readonly growthAutoEvolveEnabled: boolean; readonly growthAutoEvolveEvery: number }> {
    const nextEnabled = boolean(enabled)
    const clampedEvery = clampGrowthAutoEvolveEvery(everyTurns)
    const { state } = await this.updateGrowthAutoEvolution(
      current => ({ ...current, growthAutoEvolveEnabled: nextEnabled, growthAutoEvolveEvery: clampedEvery }),
      signal,
    )
    return { growthAutoEvolveEnabled: state.growthAutoEvolveEnabled, growthAutoEvolveEvery: state.growthAutoEvolveEvery }
  }
  /** 撤销一个当前模拟特征，并同步解绑指向它的子节点 `parentId`。
   * @param id - 待操作的稳定条目或演化身份，不接受列表序号。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   */
  removeGrowth(id: GrowthId, signal?: AbortSignal): Promise<void> {
    return this.mutate((next) => {
      if (!next.growthEnabled) throw new Error('companion: growth is disabled by the user')
      if (!next.growth.some(entry => entry.id === id)) throw new Error('companion: unknown growth entry')
      next.growth = detachDanglingParents(next.growth.filter(entry => entry.id !== id))
    }, signal)
  }
  /** 拥有者对待复核或已降权成长条目执行确认（恢复 grounded 并清除失效证据）或删除。 */
  resolveGrowthReview(id: GrowthId, action: 'confirm' | 'remove', signal?: AbortSignal): Promise<void> {
    return this.mutate((next) => { next.growth = resolveGrowthReviewInList(next.growth, id, action) }, signal)
  }
  /**
   * 响应 `avenlo/memory-changed` 事件：当绑定客观事实被遗忘/更正/撤销/撤回时，
   * 自动降权或标待复核依赖该证据的 DualMem 主观洞察与 PersonaTree 节点（并向上传播至父节点）。
   * 若当前没有任何成长条目绑定 `evidenceMemoryIds`，直接零磁盘 I/O 短路返回。
   * @param impact - 客观记忆变更事件及可选受影响记忆 ID 列表。
   * @param options - 可选记忆存在性校验回调与取消信号。
   * @returns 本次变更、降权与标待复核的成长条目 ID 集合。
   */
  async reconcileMemoryChange(
    impact: MemoryChangeImpact,
    options?: { readonly exists?: (id: string) => boolean; readonly signal?: AbortSignal },
  ): Promise<{
    readonly changedIds: readonly GrowthId[]
    readonly demotedIds: readonly GrowthId[]
    readonly flaggedIds: readonly GrowthId[]
  }> {
    return this.serialize(() => {
      this.syncIfStale()
      return reconcilePersonaMemoryChangeDb({
        db: this.db,
        currentRecord: this.record,
        hasPendingCascadePersist: this.hasPendingCascadePersist,
        impact,
        ...pickDefined({ exists: options?.exists, signal: options?.signal }),
        validateNext: (next) => {
          validatePersonaRecord(next, this.maxGrowth)
          this.assertSnapshot(next, decayMood(this.mood, Date.now()), this.vitals, [createMood(0)])
        },
        onCommitted: (next, mutated) => {
          this.record = next
          this.hasPendingCascadePersist = false
          if (mutated) this.personaRevision += 1
          this.lastDbStamp = this.db.getChangeStamp()
        },
      })
    }, options?.signal)
  }
  /**
   * 纯只读构建 PersonaTree 三层成长树与 DualMem 主观洞察流总览。
   * @returns 当前人设成长树的层级投影视图。
   */
  personaTree(): PersonaTreeView {
    this.syncIfStale()
    return buildPersonaTree(this.record.growth)
  }
  /**
   * 纯只读按查询主题下钻 PersonaTree，拉取匹配特质/主观洞察及其支撑证据节点。
   * @param query - 检索主题文本。
   * @param maxNodes - 最多返回的主匹配节点数。
   * @returns 匹配节点、支撑证据链及去重合并列表。
   */
  queryPersonaTree(query: string, maxNodes = 6): PersonaTreeQueryResult {
    this.syncIfStale()
    if (!this.record.growthEnabled) return { matched: [], supporting: [], combined: [] }
    return queryPersonaTree(this.record.growth, query, { maxNodes })
  }
  /**
   * 提取当前启用且未被源记忆降权的 DualMem 主观洞察短句（去重后供表达上下文投影）。
   * @param maxItems - 最多返回的主观洞察条数。
   * @returns 去重且处于有效状态的洞察文本列表。
   */
  activeSubjectiveInsights(maxItems = 3): readonly string[] {
    this.syncIfStale()
    if (!this.record.growthEnabled || maxItems <= 0) return []
    return selectActiveSubjectiveInsights(this.record.growth, maxItems)
  }
  /** 清空全部模拟成长条目；保留基础人设、成长开关、心情、生理与生活/身体状态。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 实际删除的条目数量。
   */
  clearGrowth(signal?: AbortSignal): Promise<number> {
    return this.mutate((next) => {
      const removed = next.growth.length
      next.growth = []
      return removed
    }, signal)
  }
  /** 读取指定日完整编辑基线。
   * @param date - 支持历法范围内的目标日期。
   * @param signal - 读取取消信号。
   * @returns 同一生活拥有者的计划副本；缺失时返回null。
   */
  readDayPlan(date: string, signal: AbortSignal): Promise<DayPlan | null> { return this.life.readDayPlan(date, signal) }

  /** 读取当前搭子模拟生活的副本。
   * @param day - 以本地公历键指定日程锚点。
   * @returns 设置、日记、复盘、承诺、作息及相关日程。
   */
  lifeOverview(day: string): LifeOverview { return this.life.overview(day) }

  /**
   * 按需切片读取模拟生活记录，避免在后台生成/任务上下文中克隆多年日计划历史。
   * @param day - 目标本地公历日期键 `YYYY-MM-DD`。
   * @param options - 切片过滤选项（跳过日计划或跳过日记列表等）。
   * @returns 仅含所需字段的生活概览视图。
   */
  lifeOverviewSlice(day: string, options: LifeOverviewSliceOptions): LifeOverview {
    return this.life.overview(day, options)
  }

  /**
   * 只读获取当前生活设置副本，避免通过 `lifeOverview` 克隆整库。
   * @returns 当前生活设置对象副本。
   */
  lifeSettings(): LifeSettings {
    return { ...this.life.currentSettings() }
  }

  /**
   * 仅克隆指定生成目标的当前持久版本，供授权/乐观锁校验使用。
   * @param kind - 生活产物生成类别。
   * @param date - 目标日期键 `YYYY-MM-DD`。
   * @returns 用于持久化比对的期望基线快照。
   */
  lifeTargetExpected(kind: CompanionGenerationKind, date: string): GenerationExpected {
    return this.life.targetExpected(kind, date)
  }

  /**
   * 检查指定 ID 与日期的日记条目是否存在，避免克隆全量历史。
   * @param id - 日记条目 ID。
   * @param date - 目标日期键 `YYYY-MM-DD`。
   * @returns 存在匹配条目时返回 `true`。
   */
  hasDiaryEntryForDate(id: string, date: string): boolean {
    return this.life.hasDiaryEntry(id, date)
  }

  /** 只读获取最新一篇已持久化日记的日期（零克隆，供调度遥测使用）。 */
  latestDiaryDate(): string | null {
    return this.life.latestDiarySummary().latestDiary?.date ?? null
  }

  /** 注册后台生活调度器只读状态读取器，供首屏英雄快照透出真实运行状态。 */
  setLifeSchedulerStatusReader(reader: ((now?: number) => CompanionLifeSchedulerStatus) | undefined): void {
    this.lifeSchedulerStatusReader = reader
  }

  /**
   * 读取自主调度器所需的轻量只读存在性与设置快照。
   * @param day - 今日公历日期键 `YYYY-MM-DD`。
   * @param tomorrowDay - 明日计划检查日期键 `YYYY-MM-DD`，不检查时传 `null`。
   * @returns 轻量调度状态快照。
   */
  lifeSchedulerSnapshot(day: string, tomorrowDay: string | null): LifeSchedulerSnapshot {
    return this.life.schedulerSlice(day, tomorrowDay)
  }

  /** Read the owner's effective simulated mood setting.
   * @returns Whether the owner permits simulated mood changes and projection.
   */
  moodEnabled(): boolean { return this.life.moodEnabled() }

  /** Delete the exact diary or review approved by the owner.
   * @param target - Diary or review version shown in the confirmation.
   * @param signal - Cancellation before persistence.
   */
  removeLifeHistory(target: Parameters<HomeLifeStore['removeHistory']>[0], signal: AbortSignal): Promise<void> {
    const captured = structuredClone(target)
    return this.serialize(async () => {
      await this.life.removeHistory(captured, signal)
      this.lifeRevision += 1
      this.lastDbStamp = this.db.getChangeStamp()
    }, signal)
  }

  /** 将规范饥渴困、周期和搭子的当前心情组合成模拟身体快照。
   * @param month - 日历面板显示的 YYYY-MM。
   * @param day - 本次身体状态的本地日期。
   * @param now - 可选只读取样毫秒时间，默认当前时间。
   * @returns 身体指标、设置及允许展示的全局心情标签。
   */
  bodyOverview(month: string, day: string, now = Date.now()): BodyOverview {
    const safeNow = Number.isFinite(now) ? now : Date.now()
    const schedule = this.life.currentSchedule()
    const settings = this.life.currentSettings()
    const body = this.body.overview(month, day, this.settledCanonicalVitals(safeNow), schedule, safeNow)
    return {
      ...body, moodEnabled: settings.moodEnabled,
      ...pickDefined({ moodLabel: settings.moodEnabled && body.config.enabled ? this.settledMoodLabel(safeNow) : undefined }),
    }
  }

  /**
   * 轻量投影指定日期的模拟体感摘要，跳过整月周期日历与激素曲线计算。
   * @param day - 目标本地公历日期键 `YYYY-MM-DD`。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @returns 紧凑身体体感摘要。
   */
  bodyCueSummary(day: string, now = Date.now()): BodyCueSummary {
    const safeNow = Number.isFinite(now) ? now : Date.now()
    return this.body.cueSummary(day, this.settledCanonicalVitals(safeNow), this.life.currentSchedule(), safeNow)
  }

  /**
   * 纯只读读取当前已结算模拟生理中的基础愤怒度（`0..1`），供同进程桌宠主动行为评估使用。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @returns `0..1` 区间的基础生理愤怒度。
   */
  currentAnger(now = Date.now()): number {
    const safeNow = Number.isFinite(now) ? now : Date.now()
    const schedule = this.life.currentSchedule()
    return this.body.currentAnger(this.settledCanonicalVitals(safeNow), schedule, safeNow)
  }

  /**
   * 纯只读推演搭子此刻的模拟日常状态与临期约定，不写盘或推进生理时钟。
   * @param sessionId - 可选根会话标识，用于按会话可见性过滤计划、作息与约定。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @param precomputed - 可选已取样的生活与身体快照，避免同一回合重复克隆全量历史。
   * @returns 有界且标明 `simulated: true` 的此刻日常视图。
   */
  ambientNow(
    sessionId?: string,
    now = Date.now(),
    precomputed?: { readonly life?: AmbientLifeInput | LifeOverview; readonly body?: AmbientBodyInput | BodyOverview },
  ): CompanionAmbientNow {
    const safeNow = Number.isFinite(now) ? now : Date.now()
    const day = currentDay(safeNow)
    const schedule = this.life.currentSchedule()
    const life = precomputed?.life ?? this.life.ambientInput(day, safeNow, sessionId)
    const body = precomputed?.body ?? this.body.cueSummary(day, this.settledCanonicalVitals(safeNow), schedule, safeNow)
    return computeAmbientNow(life, body, safeNow, sessionId)
  }

  /**
   * 纯只读推演搭子当前 5 阶段关系成长摘要与共同里程碑，不写盘或消耗模型 Token。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @param sharedMemoryCount - 可选跨会话长期记忆摘要条数，用于与 UI/提示词保持同步。
   * @returns 有界的关系阶段、语气提示、分值进度及共同里程碑列表。
   */
  relationshipSummary(
    now = Date.now(),
    sharedMemoryCount?: number,
  ): CompanionRelationshipSummary {
    const safeNow = Number.isFinite(now) ? now : Date.now()
    const day = currentDay(safeNow)
    return computeRelationshipSummary({
      body: { config: this.body.configSnapshot(), day },
      life: this.life.relationshipDigest(),
      now: safeNow,
      ...pickDefined({ sharedMemoryCount }),
    })
  }

  /**
   * 组合搭子主页生命仪表盘首屏所需的纯只读整合快照（0-Token，不落盘）。
   * @param sessionId - 可选根会话标识，用于过滤会话可见日常与临期约定。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @param sharedMemoryCount - 可选跨会话长期记忆摘要条数，用于与表达提示词保持一致。
   * @returns 包含生理、此刻日常、10 分钟桌宠余韵、关系成长与自主调度状态的首屏快照。
   */
  lifeHeroSnapshot(
    sessionId?: string,
    now = Date.now(),
    sharedMemoryCount?: number,
    schedulerStatusOverride?: CompanionLifeSchedulerStatus,
  ): CompanionLifeHeroSnapshot {
    const safeNow = Number.isFinite(now) ? now : Date.now()
    const day = currentDay(safeNow)
    const settings = this.life.currentSettings()
    const schedule = this.life.currentSchedule()
    const vitals = settleVitals(this.vitals, safeNow, schedule)
    const moodLabel = settings.moodEnabled ? this.settledMoodLabel(safeNow) : ''
    const body = this.body.cueSummary(day, vitals.current, schedule, safeNow)
    const ambientNow = computeAmbientNow(this.life.ambientInput(day, safeNow, sessionId), body, safeNow, sessionId)
    const recentPetMoment = this.getRecentPetMoment(safeNow)
    const relationship = computeRelationshipSummary({
      body, life: this.life.relationshipDigest(), now: safeNow, ...pickDefined({ sharedMemoryCount }),
    })
    const { autoScheduleEnabled } = normalizeAutoScheduleSettings(settings)
    const teachingStyle = settings.teachingStyle ?? 'balanced'
    const highlights = this.learningHighlights.map(cloneLearningHighlight)
    const { latestDiary, diaryCount } = this.life.latestDiarySummary()
    const lifeSchedulerStatus = schedulerStatusOverride ?? this.lifeSchedulerStatusReader?.(safeNow)
    return {
      name: this.record.name, silent: this.record.silent, moodLabel,
      vitals: { hunger: vitals.current.hunger, thirst: vitals.current.thirst, sleepiness: vitals.current.sleepiness, label: vitals.label },
      ambientNow, relationship, autoScheduleEnabled, diaryHour: settings.diaryHour,
      vibePreset: this.vibePreset ?? 'normal-buddy', teachingStyle, diaryCount,
      ...pickDefined({
        recentPetMoment,
        recentLearningHighlights: highlights.length > 0 ? highlights : undefined,
        latestDiary,
        lifeSchedulerStatus,
      }),
    }
  }

  /**
   * 读取当前持久化的用户教学风格偏好（默认 `'balanced'`）。
   * @returns 当前生效的教学风格枚举值。
   */
  getTeachingStyle(): CompanionTeachingStyle {
    return this.life.currentSettings().teachingStyle ?? 'balanced'
  }

  /**
   * 校验并持久化用户的教学风格偏好。
   * @param style - 用户明确选择的教学风格枚举值。
   * @param signal - 可选的持久化前取消信号。
   */
  setTeachingStyle(style: CompanionTeachingStyle, signal?: AbortSignal): Promise<void> {
    const validStyles: ReadonlySet<string> = new Set([
      'balanced', 'analogy-first', 'hands-on-lab', 'concise-direct',
    ])
    if (!validStyles.has(style)) {
      throw new Error('companion: invalid teaching style')
    }
    return this.applyLife({ kind: 'settings', settings: { teachingStyle: style } }, { human: true }, signal ?? new AbortController().signal)
  }

  /** 提交搭子的显式生活记录，模型写入前重验对应开关。
   * @param command - 目标记录、待提交值及编辑基线。
   * @param source - Host 核验的拥有者或会话来源。
   * @param signal - 写入前的排队及文件锁取消信号。
   */
  applyLife(command: LifeCommand, source: Parameters<HomeLifeStore['apply']>[1], signal: AbortSignal): Promise<void> {
    return this.serialize(async () => {
      assertLifeCommandAllowed(command, source, () => this.life.currentSettings())
      await this.life.apply(command, source, signal)
      this.lifeRevision += 1
      this.lastDbStamp = this.db.getChangeStamp()
    }, signal)
  }

  /** 持久化语音挂断沉淀的口头承诺（幂等校验 `callId` 与因果结算水位线，命中抑制时零写盘返回 `false`）。 */
  recordVoiceCommitment(input: CompanionVoiceCommitmentInput, signal: AbortSignal): Promise<boolean> {
    return this.serialize(async () => {
      if (this.record.silent || this.proactivity() === 0 || !this.life.currentSettings().promiseEnabled) return false
      const text = typeof input.text === 'string' ? input.text.trim().slice(0, 300) : ''
      if (text.length === 0) return false
      const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim().length > 0 ? input.sessionId.trim() : 'voice'
      const recorded = await this.life.recordVoicePromise({
        text,
        sessionId,
        ...pickDefined({
          source: input.source,
          callId: input.callId,
          at: input.at,
          utteranceStartedAt: input.utteranceStartedAt,
          callStartedAt: input.callStartedAt,
        }),
      }, signal)
      if (recorded) this.lifeRevision += 1
      return recorded
    }, signal)
  }

  /** 持久化拥有者对模拟身体配置的编辑。
   * @param update - 明确提交的身体配置字段。
   * @param signal - 排队及文件锁等待期间的取消信号。
   */
  updateBody(update: BodyUpdate, signal: AbortSignal): Promise<void> {
    return this.serialize(async () => {
      checkNoCredentialRetention([update.note, update.extraPrompt, update.alwaysPrompt].filter((value): value is string => typeof value === 'string'))
      await this.body.update(update, signal)
      this.lifeRevision += 1
      this.lastDbStamp = this.db.getChangeStamp()
    }, signal)
  }

  /** 处理允许的模拟互动：安抚、惹怒和平复同步更新独立身体递质与条件式全局心情，重抽更新模拟周期症状。
   * @param action - 拟执行的模拟动作。
   * @param day - 用于读取当前模拟状态的本地日期。
   * @param signal - 写入前的取消信号。
   * @param session - 模型调用所属的根会话。拥有者直接操作时省略。
   * @returns 本次互动前后心情变化、衍生指标变化、亲密度增量与拟人反馈。
   */
  actBody(action: BodyAction, day: string, signal: AbortSignal, session?: SessionId): Promise<BodyActionOutcome> {
    return this.serialize(async () => {
      const now = Date.now()
      const settings = this.life.currentSettings()
      const schedule = this.life.currentSchedule()
      const beforeSnapshot = this.snapshot(undefined, now)
      const month = day.slice(0, 7)
      const beforeBodyOverview = this.body.overview(month, day, beforeSnapshot.vitals.current, schedule, now)
      if (!settings.moodEnabled || !this.moodEnabled() || !beforeBodyOverview.config.enabled || !this.body.enabled()) {
        throw new Error('companion: simulated body or mood is disabled')
      }
      if (session !== undefined && !this.postures.has(session)) {
        throw new Error('companion: root Session is not attached')
      }
      if (action === 'reroll') {
        await this.body.act(action, signal, beforeSnapshot.vitals.current, schedule)
        this.lifeRevision += 1
        this.lastDbStamp = this.db.getChangeStamp()
        return createRerollOutcome(beforeSnapshot.mood.label)
      }
      if (!['comfort', 'annoy', 'calm'].includes(action)) {
        throw new Error('companion: unknown simulated body action')
      }

      const validateMoodPreconditions = () => {
        if (!this.moodEnabled() || !this.life.currentSettings().moodEnabled) throw new Error('companion: mood is disabled')
        if (session !== undefined && !this.postures.has(session)) throw new Error('companion: root Session is not attached')
        const persistedMood = readMoodFromDb(this.db)
        if (persistedMood === undefined) throw new Error('companion: mood record disappeared')
        this.assertSnapshot(this.record, decayMood(persistedMood, now))
      }

      validateMoodPreconditions()
      const beforeBodyState = this.body.snapshot(beforeSnapshot.vitals.current, schedule, now)
      const pacing = evaluateBodyActionCooldown({
        action, now, lastBodyAction: this.lastBodyAction, lastBodyActionAt: this.lastBodyActionAt,
        bodyActionStreak: this.bodyActionStreak, lastEffectiveSootheIntimacyAt: this.lastEffectiveSootheIntimacyAt,
        beforeBodyState, beforeBodyOverview,
      })

      const snapshotBefore = this.db.withRead((_db, prepare) => ({
        body: prepare("SELECT value_json FROM companion_kv WHERE key = 'body'").get() as { value_json?: string } | undefined,
        physiology: prepare("SELECT value_json FROM companion_kv WHERE key = 'physiology'").get() as { value_json?: string } | undefined,
      }), { body: undefined, physiology: undefined })
      await this.body.act(action, signal, beforeSnapshot.vitals.current, schedule, {
        persistSoothe: pacing.persistSoothe, fatigue: pacing.fatigue, beforeWrite: validateMoodPreconditions,
      })

      let afterBodyOverview!: BodyOverview
      let transition!: ReturnType<typeof buildBodyActionTransition>
      let afterNow = now
      try {
        const afterBodyState = this.body.snapshot()
        afterNow = Math.max(now, afterBodyState.physiology.lastUpdate)
        afterBodyOverview = this.body.overview(month, day, beforeSnapshot.vitals.current, schedule, afterNow)
        transition = buildBodyActionTransition({
          action, fatigue: pacing.fatigue, saturated: pacing.saturated, beforeMood: beforeSnapshot.mood,
          beforeBody: beforeBodyState, beforeIrritability: pacing.beforeIrritability,
          afterBody: afterBodyState, afterIrritability: bodyMetricValue(afterBodyOverview.derived, 'irritability'),
        })
        await this.commitMood(session, {
          ...pickDefined({ label: transition.nextLabel, deltas: transition.deltas }),
          reason: '搭子互动调整模拟心情',
        }, signal)
      } catch (error) {
        restoreCompanionKvSnapshot(this.db, snapshotBefore)
        this.body.resyncFromDb()
        throw error
      }

      this.lastBodyAction = action
      this.lastBodyActionAt = afterNow
      this.bodyActionStreak = pacing.nextStreak
      if (pacing.persistSoothe) {
        this.lastEffectiveSootheIntimacyAt = afterNow
      }

      const moodLabelAfter = this.mood.label
      const reactionLine = transition.reactionLineFor(moodLabelAfter)
      this.recordRecentMoment(transition.momentKind, afterNow, reactionLine)
      this.lifeRevision += 1
      this.lastDbStamp = this.db.getChangeStamp()

      return {
        action,
        moodLabelBefore: beforeSnapshot.mood.label,
        moodLabelAfter,
        deltas: collectBodyMetricDeltas(beforeBodyOverview, afterBodyOverview),
        intimacyDelta: Math.max(0, afterBodyOverview.config.intimacy - beforeBodyOverview.config.intimacy),
        saturated: pacing.saturated,
        reactionLine,
      }
    }, signal)
  }

  /** 等待本实例及其生活和身体存储中的在途写入结算。 */
  async idle(): Promise<void> { await Promise.all([this.pending, this.life.idle(), this.body.idle()]) }
}
