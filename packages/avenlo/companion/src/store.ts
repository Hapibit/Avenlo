/** 持久全局人设、心情与独立模拟生理；根会话表达姿态由本实例拥有。 */
import type { StatementSync } from 'node:sqlite'
import { DEFAULT_STUDY_PEDAGOGY_MODE, isStudyPedagogyMode } from '@deepseek-ai/dsh-avenlo-contracts'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { HomeLifeStore, LifeOverviewSliceOptions, LifeSchedulerSnapshot } from './life-store.ts'
import type { AmbientBodyInput, AmbientLifeInput } from './ambient.ts'
import { VIBE_PRESET_SPECS, type PersistedVibeState } from './body-action-transition.ts'
import type { BodyAction, BodyCueSummary, BodyOverview, BodyUpdate, CanonicalVitals } from './body-state.ts'
import type { HomeBodyStore } from './body-store.ts'
import type { CompanionCoreDb } from './core-db-client.ts'
import { buildCompanionExpressionSnapshotInputs, initializationDay, type CompanionExpressionSnapshotInputs } from './store-expression.ts'
import type { GenerationExpected } from './generation.ts'
import { applyGrowthEdit, clampGrowthAutoEvolveEvery, type GrowthAutoEvolutionState } from './growth-evolution-config.ts'
import { checkNoCredentialRetention } from './growth-retention.ts'
import type { DayPlan, LifeCommand, LifeOverview, LifeSettings } from './life.ts'
import { createMood, decayMood, settleCanonicalVitals, settledMoodSummary, settleVitals } from './model.ts'
import {
  buildPersonaTree, queryPersonaTree, resolveGrowthReviewInList, selectActiveSubjectiveInsights,
  type MemoryChangeImpact, type PersonaTreeQueryResult, type PersonaTreeView,
} from './persona-tree.ts'
import { createRelationshipProgressNotifier } from './relationship.ts'
import { createCachedCrossSurfaceMetricsReader } from './relationship-metrics.ts'
import type { AvenloCoreDbPort } from './service-contracts.ts'
import {
  appendGrowthTrait, applyBase, assertPostureValid, assertSnapshotBudget, boolean, buildCompanionSnapshot,
  mutatePersonaDb, openCompanionEnvironment, readBaselineFromDb, saveBaselineRecord, validatePersonaRecord,
  type SettledSnapshot,
} from './store-persistence.ts'
import {
  clearStoreStalePromiseMoodReason, commitStoreMood, commitStoreVitals, computeStoreDiscretePetState,
  type StoreMoodVitalsHost,
} from './store-promise-mood.ts'
import {
  assertValidStudyMode, assertValidTeachingStyle, buildAmbientNow, buildBodyOverview, buildLifeHeroSnapshot, buildRelationshipSummary,
  buildSetSilentMutation, buildUpdatePersonaMutation, executeApplyLife, executeReconcileMemoryChange,
  executeRecordVoiceCommitment, executeRestorePersonaBaseline, executeSetVibePreset, executeUpdateGrowthAutoEvolution,
  removeGrowthEntryInRecord, syncCompanionFromCoreDb, type PromiseFulfilledEvent, type VibeRuntimeRef,
} from './store-growth-ops.ts'
import {
  CompanionLearningTracker, createPetActionRuntimeState, executeActBody, executePetInteraction,
  LEARNING_HIGHLIGHTS_DEBOUNCE_MS, readRecentPetMoment, RECENT_PET_MOMENT_TTL_MS,
  type CompanionPetActionRuntimeState,
} from './store-learning-pet.ts'
import { pickDefined } from './shared.ts'
import type {
  BodyActionOutcome, CompanionAmbientNow, CompanionExtendedPetAction, CompanionGenerationKind,
  CompanionLearningAnchorInput, CompanionLearningHighlight, CompanionLearningReactionKind, CompanionLearningSignal,
  CompanionLifeHeroSnapshot, CompanionLifeSchedulerStatus, CompanionLimits, CompanionRecentPetMoment,
  CompanionRelationshipChangedEvent, CompanionRelationshipSummary, CompanionTeachingStyle, CompanionVibePreset,
  CompanionVoiceCommitmentInput, GrowthId, GrowthInput, GrowthUpdate, MoodChange, MoodState, PersonaBaseline,
  PersonaRecord, PersonaUpdate, SessionPosture, StudyPedagogyMode, VitalsChange, VitalsSnapshot, VitalsState,
} from './types.ts'

export type { CompanionExtendedPetAction, CompanionVibePreset } from './types.ts'
export { MAX_LEARNING_HIGHLIGHTS } from './store-persistence.ts'
export { LEARNING_HIGHLIGHTS_DEBOUNCE_MS, RECENT_PET_MOMENT_TTL_MS }

/** 一个持久人设和全局心情；姿态随根会话释放，不包含记忆后端。 */
export class CompanionStore {
  private pending: Promise<void> = Promise.resolve()
  private disposed = false
  private readonly postures = new Map<SessionId, SessionPosture>()
  private readonly learningTracker: CompanionLearningTracker
  private readonly petState: CompanionPetActionRuntimeState = createPetActionRuntimeState()
  private readonly vibe: VibeRuntimeRef = {
    vibePreset: undefined, vibeProactivityOverride: undefined, defaultPosture: { label: '自然' },
  }
  private personaRevision = 0
  private moodRevision = 0
  private lifeRevision = 0
  private lifeSchedulerStatusReader: ((now?: number) => CompanionLifeSchedulerStatus) | undefined
  private promiseFulfilledListener: ((info: PromiseFulfilledEvent) => void) | undefined
  private readonly relationshipNotifier = createRelationshipProgressNotifier()
  private readonly crossSurfaceMetrics: ReturnType<typeof createCachedCrossSurfaceMetricsReader>
  /** 包含domain、scope及value的完整UTF-8字节上限。 */
  readonly maxSnapshotBytes: number
  private readonly maxGrowth: number
  private readonly maxVisible: number
  private eventNo: number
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
    this.learningTracker = new CompanionLearningTracker(
      this.db, (operation, signal) => this.serialize(operation, signal), initialLearningHighlights,
    )
    if (initialVibeState !== undefined) {
      this.vibe.vibePreset = initialVibeState.vibePreset
      this.vibe.vibeProactivityOverride = initialVibeState.vibePreset === undefined
        ? undefined
        : VIBE_PRESET_SPECS[initialVibeState.vibePreset].proactivity
      this.vibe.defaultPosture = structuredClone(initialVibeState.defaultPosture)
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
    this.crossSurfaceMetrics = createCachedCrossSurfaceMetricsReader(this.db)
    this.unsubscribeDomainChanged = this.db.subscribeDomainChanged((event) => {
      if (!this.disposed && (event.domain === 'memory' || event.domain === 'commitments' || event.domain === 'companion' || event.domain === 'qq')) {
        this.crossSurfaceMetrics.invalidate()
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
    const { db, ownsDb, life, body, record, learningHighlights, mood, vitals, vibeState } = await openCompanionEnvironment(
      options?.coreDb ?? targetPathOrDb, limits.maxGrowthEntries ?? 12,
    )
    return new CompanionStore(db, ownsDb, record, mood, vitals, limits, life, body, learningHighlights, vibeState)
  }

  /** 返回当前 Store 绑定的核心 SQLite 数据库客户端。 */
  coreDb(): CompanionCoreDb { return this.db }

  /**
   * 响应跨领域 SQLite 变更（如 `memories` 触发器级联删除孤儿 `persona_insights` 或 `commitments` 更新），
   * 从单一权威数据库重新对齐内存镜像。
   * @param domain - 触发刷新的领域名（`'memory'` / `'commitments'` / `undefined` 全量）。
   * @returns 内存人设或承诺镜像发生实质变化时返回 `true`。
   */
  refreshFromCoreDb(domain?: string): boolean {
    const synced = syncCompanionFromCoreDb({
      db: this.db, life: this.life, crossSurfaceMetrics: this.crossSurfaceMetrics,
      currentRecord: this.record, ...pickDefined({ domain }),
    })
    if (synced.hasPendingCascadePersist !== undefined) this.hasPendingCascadePersist = synced.hasPendingCascadePersist
    if (synced.nextRecord !== undefined) this.record = synced.nextRecord
    if (synced.personaChanged) this.personaRevision += 1
    if (synced.lifeChanged) this.lifeRevision += 1
    if (domain === undefined) this.lastDbStamp = this.db.getChangeStamp()
    if (synced.changed || domain !== undefined) this.notifyRelationshipIfProgressed()
    return synced.changed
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
      db: this.db, change, inTxAfterWrite: hooks?.inTxAfterWrite, signal,
      validateNext: (next) => {
        validatePersonaRecord(next, this.maxGrowth)
        this.assertSnapshot(
          next, decayMood(this.mood, Date.now()), this.vitals, [createMood(0)],
          hooks?.proactivityOverride ? hooks.proactivityOverride() : this.vibe.vibeProactivityOverride,
        )
      },
      onCommitted: (next) => {
        this.record = next; this.hasPendingCascadePersist = false; hooks?.afterCommit?.()
        this.personaRevision += 1; this.lastDbStamp = this.db.getChangeStamp(); this.notifyRelationshipIfProgressed()
      },
    }), signal)
  }

  private validate(record: PersonaRecord): void {
    validatePersonaRecord(record, this.maxGrowth); this.assertSnapshot(record, createMood(0))
  }

  private buildSnapshot(
    record: PersonaRecord, mood: MoodState,
    vitals: VitalsSnapshot = settleVitals(this.vitals, Date.now(), this.life.currentSchedule()), now = Date.now(),
  ): SettledSnapshot {
    return buildCompanionSnapshot({
      record, mood, vitals, proactivityOverride: this.vibe.vibeProactivityOverride, maxVisible: this.maxVisible, now,
    })
  }

  private assertSnapshot(
    record: PersonaRecord, mood: MoodState, vitals: VitalsState = this.vitals,
    extraMoods?: readonly MoodState[], proactivityOverride = this.vibe.vibeProactivityOverride,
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
    const next = this.persona(); applyBase(next, update); this.validate(next)
    this.assertSnapshot(next, decayMood(this.mood, Date.now())); return next
  }

  /** 显式编辑唯一基础设定；超限在持久化前拒绝。
   * @param update - 仅本次指定的字段，未提供字段保留原值。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @param expected - 确认时展示的精确内容，持锁后重验。
   */
  updatePersona(update: PersonaUpdate, signal?: AbortSignal, expected?: Pick<PersonaRecord, 'name' | 'description' | 'style'>): Promise<void> {
    const { change, hooks } = buildUpdatePersonaMutation({
      update, postures: this.postures, vibe: this.vibe, ...pickDefined({ expected }),
    })
    return this.mutate(change, signal, hooks)
  }

  savePersonaBaseline(signal?: AbortSignal): Promise<void> {
    return this.serialize(() => saveBaselineRecord(this.db, signal), signal)
  }

  async personaBaseline(signal?: AbortSignal): Promise<PersonaBaseline | null> {
    await this.pending; signal?.throwIfAborted()
    const baseline = readBaselineFromDb(this.db); signal?.throwIfAborted()
    return baseline === undefined ? null : structuredClone(baseline)
  }

  restorePersonaBaseline(signal?: AbortSignal): Promise<PersonaBaseline> {
    return this.serialize(async () => {
      const { next, baseline } = await executeRestorePersonaBaseline({
        db: this.db, mood: this.mood, postures: this.postures, vibe: this.vibe,
        validate: (candidate) => { this.validate(candidate) },
        assertSnapshot: (candidate, mood) => { this.assertSnapshot(candidate, mood) },
        ...pickDefined({ signal }),
      })
      this.record = next; this.personaRevision += 1; return baseline
    }, signal)
  }

  /** 为根会话准备表达姿态，不重置全局心情。
   * @param session - 真实根 Session 身份；省略快照参数时只返回全局域。
   */
  attachSession(session: SessionId): Promise<void> {
    return this.serialize(() => {
      if (!this.postures.has(session)) this.postures.set(session, structuredClone(this.vibe.defaultPosture))
    })
  }

  /** 只释放根会话姿态，保留全局心情。
   * @param session - 真实根 Session 身份；省略快照参数时只返回全局域。
   */
  detachSession(session: SessionId): Promise<void> {
    return this.serialize(() => { this.postures.delete(session); this.learningTracker.detachSession(session) })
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
      persona: this.personaRevision, mood: this.moodRevision, life: this.lifeRevision,
      learningTrail: this.learningTracker.trailRevision(session),
    }
  }

  /**
   * 只读返回最近一次已提交的原始模拟心情标签与三维值（不含被动时间衰减），供稳定语义指纹判定使用。
   * @returns 脱离内部引用的已提交心情标签与三维数值副本。
   */
  committedMoodSnapshot(): Pick<MoodState, 'label' | 'current'> {
    return { label: this.mood.label, current: { ...this.mood.current } }
  }

  private settledCanonicalVitals(safeNow: number): CanonicalVitals {
    return settleCanonicalVitals(this.vitals, safeNow, this.life.currentSchedule())
  }
  private settledMoodValues(safeNow: number): ReturnType<typeof settledMoodSummary> {
    return settledMoodSummary(this.mood, safeNow)
  }
  private settledMoodLabel(safeNow: number): string { return this.settledMoodValues(safeNow).label }

  /**
   * 只读读取已结算的模拟心情标签（心情关闭时返回空串，零克隆）。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @returns 当前有效心情标签，关闭心情时为空串。
   */
  settledMoodLabelForService(now = Date.now()): string {
    if (!this.moodEnabled()) return ''
    return this.settledMoodLabel(Number.isFinite(now) ? now : Date.now())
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
    return { silent: this.record.silent, moodLabel: !this.moodEnabled() ? '' : this.settledMoodLabel(safeNow) }
  }

  /**
   * 聚合 `avenlo-companion:expression` 所需的轻量零全量历史/零日历快照输入。
   * @param sessionId - 目标根会话标识。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @param sharedMemoryCount - 可选共享客观记忆条数，供关系阶段判定使用。
   * @returns 供表达提示渲染与缓存指纹计算使用的聚合输入。
   */
  expressionSnapshotInputs(sessionId: SessionId, now = Date.now(), sharedMemoryCount?: number): CompanionExpressionSnapshotInputs {
    const safeNow = Number.isFinite(now) ? now : Date.now()
    this.syncIfStale()
    const day = initializationDay(safeNow), schedule = this.life.currentSchedule()
    return buildCompanionExpressionSnapshotInputs({
      sessionId, safeNow, record: this.record, mood: this.mood, moodEnabled: this.moodEnabled(),
      moodSettled: this.settledMoodValues(safeNow), proactivity: this.proactivity(),
      scheduleSource: schedule.source, body: this.body.cueSummary(day, this.settledCanonicalVitals(safeNow), schedule, safeNow),
      ambientInput: this.life.ambientInput(day, safeNow, sessionId),
      relationshipDigest: this.life.relationshipDigest(), crossSurfaceMetrics: this.crossSurfaceMetrics.read(safeNow),
      recentPetMoment: this.getRecentPetMoment(safeNow),
      subjectiveInsights: !this.record.silent ? this.activeSubjectiveInsights(3) : [],
      sharedMemoryCount,
    })
  }

  /** 全局投影不含姿态；指定会话时另附该会话的只读姿态。
   * @param session - 真实根 Session 身份；省略快照参数时只返回全局域。
   * @param now - 可选只读取样毫秒时间，默认当前时间。
   * @returns 全局值，指定根会话时另附自身姿态。
   */
  snapshot(session?: SessionId, now = Date.now()): SettledSnapshot {
    this.syncIfStale()
    const safeNow = Number.isFinite(now) ? now : Date.now()
    const value = this.buildSnapshot(
      this.record, decayMood(this.mood, safeNow), settleVitals(this.vitals, safeNow, this.life.currentSchedule()), safeNow,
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
    return this.serialize(() => commitStoreMood(this.moodVitalsHost(), session, change, signal), signal)
  }

  private moodVitalsHost(): StoreMoodVitalsHost {
    return {
      db: this.db, life: this.life, body: this.body,
      isSessionAttached: target => this.postures.has(target), moodEnabled: () => this.moodEnabled(),
      getEventNo: () => this.eventNo, assertMoodBudget: (next) => { this.assertSnapshot(this.record, next) },
      assertVitalsBudget: (stored, now) => { this.assertSnapshot(this.record, decayMood(this.mood, now), stored) },
      applyMoodResult: (mood, eventNo, suppress) => {
        this.mood = mood; this.eventNo = eventNo; if (!suppress) this.moodRevision += 1
      },
      applyVitalsResult: (vitals, eventNo, suppress) => {
        this.vitals = vitals; this.eventNo = eventNo; if (!suppress) this.moodRevision += 1
      },
    }
  }

  setVitals(session: SessionId, change: VitalsChange, signal?: AbortSignal): Promise<void> {
    return this.serialize(() => commitStoreVitals(this.moodVitalsHost(), session, change, signal), signal)
  }

  private recordRecentMoment(kind: CompanionExtendedPetAction, at: number, summary: string, bumpRevision = true): void {
    this.petState.recentPetMoment = { kind, at, expiresAt: at + RECENT_PET_MOMENT_TTL_MS, summary }
    if (bumpRevision) this.moodRevision += 1
  }

  private discretePetState(now: number): { readonly moodKey: string; readonly relStageId: string } {
    return computeStoreDiscretePetState({
      now, life: this.life, body: this.body, vitals: this.vitals, mood: this.mood, moodEnabled: this.moodEnabled(),
      settledMoodLabel: this.settledMoodValues(now).label, recentPetMoment: this.getRecentPetMoment(now),
      relStageId: this.relationshipSummary(now).stageId,
    })
  }

  /**
   * 读取纯内存保留的最近 10 分钟内桌宠互动情绪余韵；过期自动清理并返回 `undefined`，绝不写盘。
   * @param now - 可选判定时间戳（Unix 毫秒），默认当前系统时间。
   * @returns 未过期的桌宠互动余韵副本，或不存在/已过期时的 `undefined`。
   */
  getRecentPetMoment(now = Date.now()): CompanionRecentPetMoment | undefined { return readRecentPetMoment(this.petState, now) }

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
    } & CompanionLearningAnchorInput,
    now = Date.now(),
  ): CompanionLearningSignal | undefined {
    return this.postures.has(session) ? this.learningTracker.recordSignal(session, input, now) : undefined
  }

  /**
   * 立即取消去抖定时器并等待共学亮点原子持久化完成。
   * @param signal - 可选取消信号。
   */
  flushLearningHighlights(signal?: AbortSignal): Promise<void> { return this.learningTracker.flushHighlights(signal) }

  /**
   * 读取持久化且按最近时间倒序排列的共学亮点副本（最多 16 条）。
   * @returns 脱离内部引用的共学亮点数组副本。
   */
  getLearningHighlights(): readonly CompanionLearningHighlight[] { return this.learningTracker.getHighlights() }

  dispose(): void {
    this.disposed = true; this.unsubscribeDomainChanged(); this.learningTracker.dispose()
    if (this.ownsDb) this.db.close()
  }

  /**
   * 读取指定根会话尚未过期的有序学习探索微轨迹（最多 5 条）；过期项自动剔除。
   * @param session - 目标根 Session 身份。
   * @param now - 可选判定时间戳（Unix 毫秒），默认当前系统时间。
   * @returns 按时间升序排列的未过期学习信号副本数组。
   */
  getLearningTrail(session: SessionId, now = Date.now()): readonly CompanionLearningSignal[] {
    return this.learningTracker.getTrail(session, now)
  }

  /**
   * 读取指定根会话尚未过期的学习探索反馈信号；过期自动清理并返回 `undefined`。
   * @param session - 目标根 Session 身份。
   * @param now - 可选判定时间戳（Unix 毫秒），默认当前系统时间。
   * @returns 未过期的学习信号副本，或不存在/已过期时的 `undefined`。
   */
  getLearningSignal(session: SessionId, now = Date.now()): CompanionLearningSignal | undefined {
    return this.learningTracker.getTrail(session, now).at(-1)
  }

  /** Reuse the Companion writer and owner switches for an explicit, accepted Pet action.
   * @param session - Active root that received the action, or `null` for sessionless owner pet interactions.
   * @param action - Accepted Pet action.
   * @param live - Revalidates the exact root (or lifetime) before the durable commit.
   * @param signal - Cancellation before durable commit.
   * @returns Whether the action was recorded.
   */
  recordPetInteraction(
    session: SessionId | null, action: CompanionExtendedPetAction, live: () => boolean, signal: AbortSignal,
  ): Promise<boolean> {
    return this.serialize(() => executePetInteraction({
      db: this.db, life: this.life, body: this.body, state: this.petState,
      isSessionAttached: target => this.postures.has(target), moodEnabled: () => this.moodEnabled(),
      settledCanonicalVitals: now => this.settledCanonicalVitals(now), discretePetState: now => this.discretePetState(now),
      captureSnapshot: () => ({
        mood: structuredClone(this.mood), vitals: structuredClone(this.vitals), eventNo: this.eventNo, moodRevision: this.moodRevision,
      }),
      restoreSnapshot: (snap) => {
        this.mood = snap.mood; this.vitals = snap.vitals; this.eventNo = snap.eventNo; this.moodRevision = snap.moodRevision
      },
      commitMood: (src, ch, sig, liveFn, sup) => commitStoreMood(this.moodVitalsHost(), src, ch, sig, liveFn, sup),
      commitVitals: (src, ch, sig, liveFn, sup) => commitStoreVitals(this.moodVitalsHost(), src, ch, sig, liveFn, sup),
      recordRecentMoment: (kind, at, summary, bump) => { this.recordRecentMoment(kind, at, summary, bump) },
      bumpRevisions: (moodChanged, lifeChanged) => { if (moodChanged) this.moodRevision += 1; if (lifeChanged) this.lifeRevision += 1 },
    }, session, action, live, signal).then((recorded) => {
      if (recorded) this.notifyRelationshipIfProgressed()
      return recorded
    }), signal)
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
  proactivity(): number { return this.vibe.vibeProactivityOverride ?? this.record.style.proactivity }

  /**
   * 读取当前生效的瞬态氛围档位预设。
   * @returns 当前档位或未设置时的 undefined。
   */
  currentVibePreset(): CompanionVibePreset | undefined { return this.vibe.vibePreset }

  /**
   * 按 4 档相处氛围预设调制运行期默认主动度与所有已附加根会话的瞬态姿态（posture），
   * 不修改持久化全局静默开关 `record.silent`（`focus-silent` 仅通过 `proactivity = 0` 抑制主动打扰与语音播报）。
   * @param preset - 用户选择的氛围档位。
   * @param signal - 可选取消信号。
   * @param _options - 兼容保留的可选控制项。
   */
  setVibePreset(preset: CompanionVibePreset, signal?: AbortSignal, _options?: { readonly preserveSilent?: boolean }): Promise<void> {
    return this.serialize(() => {
      executeSetVibePreset({
        db: this.db, preset, postures: this.postures, vibe: this.vibe, ...pickDefined({ signal }),
        markPersonaChanged: () => { this.personaRevision += 1; this.lastDbStamp = this.db.getChangeStamp() },
      })
    }, signal)
  }

  /** 用户一键控制全局静默免打扰开关，即时写入并约束所有表达入口；取消静默时同步解除 `focus-silent` 预设覆盖。
   * @param silent - 用户明确选择的免打扰状态。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   */
  setSilent(silent: boolean, signal?: AbortSignal): Promise<void> {
    const { change, hooks } = buildSetSilentMutation({ silent, postures: this.postures, vibe: this.vibe })
    return this.mutate(change, signal, hooks)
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
  addGrowth(
    input: GrowthInput, signal?: AbortSignal, distinct = false,
  ): Promise<{ id: GrowthId; retained: boolean; evicted: GrowthId[]; revision: number }> {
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
      const outcome = executeUpdateGrowthAutoEvolution({
        db: this.db, currentRecord: this.record, updater, ...pickDefined({ signal }),
      })
      if (outcome.nextRecord !== undefined) {
        this.record = outcome.nextRecord; this.lastDbStamp = this.db.getChangeStamp()
      }
      return { state: outcome.state, changed: outcome.changed }
    }, signal)
  }

  /** 设置并持久化跨端自动成长演化总开关与触发轮数（夹紧 `10..500`）。 */
  async setGrowthAutoEvolution(
    enabled: boolean, everyTurns: number, signal?: AbortSignal,
  ): Promise<{ readonly growthAutoEvolveEnabled: boolean; readonly growthAutoEvolveEvery: number }> {
    const nextEnabled = boolean(enabled), clampedEvery = clampGrowthAutoEvolveEvery(everyTurns)
    const { state } = await this.updateGrowthAutoEvolution(
      current => ({ ...current, growthAutoEvolveEnabled: nextEnabled, growthAutoEvolveEvery: clampedEvery }), signal,
    )
    return { growthAutoEvolveEnabled: state.growthAutoEvolveEnabled, growthAutoEvolveEvery: state.growthAutoEvolveEvery }
  }

  /** 撤销一个当前模拟特征，并同步解绑指向它的子节点 `parentId`。
   * @param id - 待操作的稳定条目或演化身份，不接受列表序号。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   */
  removeGrowth(id: GrowthId, signal?: AbortSignal): Promise<void> {
    return this.mutate((next) => { removeGrowthEntryInRecord(next, id) }, signal)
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
      return executeReconcileMemoryChange({
        db: this.db, currentRecord: this.record, hasPendingCascadePersist: this.hasPendingCascadePersist, impact,
        maxGrowth: this.maxGrowth, mood: this.mood, vitals: this.vitals,
        ...pickDefined({ exists: options?.exists, signal: options?.signal }),
        assertSnapshot: (record, mood, vitals, extra) => { this.assertSnapshot(record, mood, vitals, extra) },
        onCommitted: (next, mutated) => {
          this.record = next; this.hasPendingCascadePersist = false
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
  personaTree(): PersonaTreeView { this.syncIfStale(); return buildPersonaTree(this.record.growth) }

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
    return this.record.growthEnabled && maxItems > 0 ? selectActiveSubjectiveInsights(this.record.growth, maxItems) : []
  }

  /** 清空全部模拟成长条目；保留基础人设、成长开关、心情、生理与生活/身体状态。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 实际删除的条目数量。
   */
  clearGrowth(signal?: AbortSignal): Promise<number> {
    return this.mutate((next) => { const removed = next.growth.length; next.growth = []; return removed }, signal)
  }

  /** 读取指定日完整编辑基线；缺失时返回 `null`。 */
  readDayPlan(date: string, signal: AbortSignal): Promise<DayPlan | null> { return this.life.readDayPlan(date, signal) }

  /** 读取当前搭子模拟生活的副本（以本地公历键指定日程锚点）。 */
  lifeOverview(day: string): LifeOverview { return this.life.overview(day) }

  /** 按需切片读取模拟生活记录，避免在后台生成/任务上下文中克隆多年日计划历史。 */
  lifeOverviewSlice(day: string, options: LifeOverviewSliceOptions): LifeOverview { return this.life.overview(day, options) }

  /** 只读获取当前生活设置副本，避免通过 `lifeOverview` 克隆整库。 */
  lifeSettings(): LifeSettings { return { ...this.life.currentSettings() } }

  /** 仅克隆指定生成目标的当前持久版本，供授权/乐观锁校验使用。 */
  lifeTargetExpected(kind: CompanionGenerationKind, date: string): GenerationExpected { return this.life.targetExpected(kind, date) }

  /** 检查指定 ID 与日期的日记条目是否存在，避免克隆全量历史。 */
  hasDiaryEntryForDate(id: string, date: string): boolean { return this.life.hasDiaryEntry(id, date) }

  /** 只读获取最新一篇已持久化日记的日期（零克隆，供调度遥测使用）。 */
  latestDiaryDate(): string | null { return this.life.latestDiarySummary().latestDiary?.date ?? null }

  /** 注册后台生活调度器只读状态读取器，供首屏英雄快照透出真实运行状态。 */
  setLifeSchedulerStatusReader(reader: ((now?: number) => CompanionLifeSchedulerStatus) | undefined): void {
    this.lifeSchedulerStatusReader = reader
  }

  /** 注册承诺兑现一次性广播回调（由 Host 桥接至 `avenlo/promise-fulfilled`）。 */
  setPromiseFulfilledListener(listener: ((info: PromiseFulfilledEvent) => void) | undefined): void {
    this.promiseFulfilledListener = listener
  }

  /** 注册关系阶段/里程碑进阶去重广播回调（由 Host 桥接至 `avenlo/companion-relationship-changed`）。 */
  setRelationshipChangedListener(
    listener: ((event: CompanionRelationshipChangedEvent) => void) | undefined,
    readMem?: (now: number) => number,
  ): void {
    const now = Date.now()
    const seed = listener === undefined ? undefined : this.relationshipSummary(now, readMem?.(now))
    this.relationshipNotifier.setListener(listener, seed, readMem)
  }

  private notifyRelationshipIfProgressed(now = Date.now()): void {
    if (!this.relationshipNotifier.hasListener()) return
    const sharedCount = this.relationshipNotifier.readSharedMemoryCount(now)
    this.relationshipNotifier.checkAndEmit(this.relationshipSummary(now, sharedCount))
  }

  private markLifeMutated(invalidateMetrics = false): void {
    this.lifeRevision += 1
    if (invalidateMetrics) this.crossSurfaceMetrics.invalidate()
    this.lastDbStamp = this.db.getChangeStamp()
    this.notifyRelationshipIfProgressed()
  }

  /** 读取自主调度器所需的轻量只读存在性与设置快照。 */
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
      this.lifeRevision += 1; this.lastDbStamp = this.db.getChangeStamp()
    }, signal)
  }

  /** 将规范饥渴困、周期和搭子的当前心情组合成模拟身体快照。
   * @param month - 日历面板显示的 YYYY-MM。
   * @param day - 本次身体状态的本地日期。
   * @param now - 可选只读取样毫秒时间，默认当前时间。
   * @returns 身体指标、设置及允许展示的全局心情标签。
   */
  bodyOverview(month: string, day: string, now = Date.now()): BodyOverview {
    return buildBodyOverview({
      month, day, now, life: this.life, body: this.body,
      settledCanonicalVitals: ts => this.settledCanonicalVitals(ts), settledMoodLabel: ts => this.settledMoodLabel(ts),
    })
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
    return this.body.currentAnger(this.settledCanonicalVitals(safeNow), this.life.currentSchedule(), safeNow)
  }

  /**
   * 纯只读推演搭子此刻的模拟日常状态与临期约定，不写盘或推进生理时钟。
   * @param sessionId - 可选根会话标识，用于按会话可见性过滤计划、作息与约定。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @param precomputed - 可选已取样的生活与身体快照，避免同一回合重复克隆全量历史。
   * @returns 有界且标明 `simulated: true` 的此刻日常视图。
   */
  ambientNow(
    sessionId?: string, now = Date.now(),
    precomputed?: { readonly life?: AmbientLifeInput | LifeOverview; readonly body?: AmbientBodyInput | BodyOverview },
  ): CompanionAmbientNow {
    return buildAmbientNow({
      now, life: this.life, body: this.body, settledCanonicalVitals: ts => this.settledCanonicalVitals(ts),
      ...pickDefined({ sessionId, precomputed }),
    })
  }

  /**
   * 纯只读推演搭子当前 5 阶段关系成长摘要与共同里程碑，不写盘或消耗模型 Token。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @param sharedMemoryCount - 可选跨会话长期记忆摘要条数，用于与 UI/提示词保持同步。
   * @returns 有界的关系阶段、语气提示、分值进度及共同里程碑列表。
   */
  relationshipSummary(now = Date.now(), sharedMemoryCount?: number): CompanionRelationshipSummary {
    return buildRelationshipSummary({
      now, life: this.life, body: this.body, crossSurfaceMetrics: this.crossSurfaceMetrics,
      ...pickDefined({ sharedMemoryCount }),
    })
  }

  /**
   * 组合搭子主页生命仪表盘首屏所需的纯只读整合快照（0-Token，不落盘）。
   * @param sessionId - 可选根会话标识，用于过滤会话可见日常与临期约定。
   * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
   * @param sharedMemoryCount - 可选跨会话长期记忆摘要条数，用于与表达提示词保持一致。
   * @param schedulerStatusOverride - 可选后台调度器状态覆写。
   * @returns 包含生理、此刻日常、10 分钟桌宠余韵、关系成长与自主调度状态的首屏快照。
   */
  lifeHeroSnapshot(
    sessionId?: string, now = Date.now(), sharedMemoryCount?: number,
    schedulerStatusOverride?: CompanionLifeSchedulerStatus,
  ): CompanionLifeHeroSnapshot {
    return buildLifeHeroSnapshot({
      record: this.record, vitals: this.vitals, life: this.life, body: this.body, vibePreset: this.vibe.vibePreset,
      learningHighlights: this.learningTracker.getHighlights(), crossSurfaceMetrics: this.crossSurfaceMetrics,
      settledMoodLabel: ts => this.settledMoodLabel(ts), recentPetMoment: ts => this.getRecentPetMoment(ts), now,
      ...pickDefined({ schedulerStatusReader: this.lifeSchedulerStatusReader, sessionId, sharedMemoryCount, schedulerStatusOverride }),
    })
  }

  /** 读取当前持久化的用户教学风格偏好（默认 `'balanced'`）。 */
  getTeachingStyle(): CompanionTeachingStyle { return this.life.currentSettings().teachingStyle ?? 'balanced' }

  /** 校验并持久化用户的教学风格偏好。 */
  setTeachingStyle(style: CompanionTeachingStyle, signal?: AbortSignal): Promise<void> {
    assertValidTeachingStyle(style)
    return this.applyLife({ kind: 'settings', settings: { teachingStyle: style } }, { human: true }, signal ?? new AbortController().signal)
  }

  /** 读取当前持久化的伴学互动脚手架模式（默认 `'gentle-scaffold'`）。 */
  studyMode(): StudyPedagogyMode {
    const persisted = this.life.currentSettings().studyMode
    return isStudyPedagogyMode(persisted) ? persisted : DEFAULT_STUDY_PEDAGOGY_MODE
  }

  /** 校验并持久化用户的伴学互动脚手架模式。 */
  async setStudyMode(mode: StudyPedagogyMode, signal?: AbortSignal): Promise<void> {
    assertValidStudyMode(mode)
    return this.applyLife({ kind: 'settings', settings: { studyMode: mode } }, { human: true }, signal ?? new AbortController().signal)
  }

  /** 提交搭子的显式生活记录，模型写入前重验对应开关。
   * @param command - 目标记录、待提交值及编辑基线。
   * @param source - Host 核验的拥有者或会话来源。
   * @param signal - 写入前的排队及文件锁取消信号。
   */
  applyLife(command: LifeCommand, source: Parameters<HomeLifeStore['apply']>[1], signal: AbortSignal): Promise<void> {
    return this.serialize(() => executeApplyLife({
      life: this.life, command, source, signal, moodEnabled: () => this.moodEnabled(),
      commitMood: (change, sig) => commitStoreMood(this.moodVitalsHost(), undefined, change, sig),
      clearStalePromiseMoodReason: sig => clearStoreStalePromiseMoodReason(this.moodVitalsHost(), sig),
      markLifeChanged: () => { this.markLifeMutated(true) },
      ...pickDefined({ promiseFulfilledListener: this.promiseFulfilledListener }),
    }), signal)
  }

  /** 持久化语音挂断沉淀的口头承诺（幂等校验 `callId` 与因果结算水位线，命中抑制时零写盘返回 `false`）。 */
  recordVoiceCommitment(input: CompanionVoiceCommitmentInput, signal: AbortSignal): Promise<boolean> {
    return this.serialize(() => executeRecordVoiceCommitment({
      silent: this.record.silent, proactivity: this.proactivity(), life: this.life, input, signal,
      markLifeChanged: () => { this.markLifeMutated() },
    }), signal)
  }

  /** 持久化拥有者对模拟身体配置的编辑。
   * @param update - 明确提交的身体配置字段。
   * @param signal - 排队及文件锁等待期间的取消信号。
   */
  updateBody(update: BodyUpdate, signal: AbortSignal): Promise<void> {
    return this.serialize(async () => {
      checkNoCredentialRetention([update.note, update.extraPrompt, update.alwaysPrompt].filter((value): value is string => typeof value === 'string'))
      await this.body.update(update, signal)
      this.markLifeMutated()
    }, signal)
  }

  /** 处理允许的模拟互动：安抚、惹怒和平复同步更新独立身体递质与条件式全局心情，喂食/喝水/小憩更新规范生理与递质，重抽更新周期症状。
   * @param action - 拟执行的模拟动作。
   * @param day - 用于读取当前模拟状态的本地日期。
   * @param signal - 写入前的取消信号。
   * @param session - 模型调用所属的根会话。拥有者直接操作时省略。
   * @returns 本次互动前后心情变化、衍生指标变化、亲密度增量与拟人反馈。
   */
  actBody(action: BodyAction, day: string, signal: AbortSignal, session?: SessionId): Promise<BodyActionOutcome> {
    return this.serialize(() => executeActBody({
      db: this.db, life: this.life, body: this.body, state: this.petState,
      getRecord: () => this.record, getMoodLabel: () => this.mood.label, moodEnabled: () => this.moodEnabled(),
      isSessionAttached: target => this.postures.has(target), snapshot: now => this.snapshot(undefined, now),
      assertSnapshot: (record, mood) => { this.assertSnapshot(record, mood) },
      commitMood: (src, change, sig) => commitStoreMood(this.moodVitalsHost(), src, change, sig),
      commitVitals: (src, change, sig) => commitStoreVitals(this.moodVitalsHost(), src, change, sig),
      captureVitals: () => ({ vitals: structuredClone(this.vitals), eventNo: this.eventNo }),
      restoreVitals: (snap) => { this.vitals = snap.vitals; this.eventNo = snap.eventNo },
      recordRecentMoment: (kind, at, summary) => { this.recordRecentMoment(kind, at, summary) },
      markLifeChanged: () => { this.markLifeMutated() },
    }, action, day, signal, session), signal)
  }

  /** 等待本实例及其生活和身体存储中的在途写入结算。 */
  async idle(): Promise<void> { await Promise.all([this.pending, this.life.idle(), this.body.idle()]) }
}
