/** 搭子学习探索微轨迹/高亮防抖持久化与桌宠/身体交互状态执行辅助。 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  buildBodyActionTransition, buildVitalsCareOutcome, bodyMetricValue, canPersistSootheIntimacy, collectBodyMetricDeltas,
  createRerollOutcome, evaluateBodyActionCooldown, isVitalsCareBodyAction, PET_INTERACTION_SPECS, VITALS_CARE_ACTION_SPECS,
  type AffectBodyAction,
} from './body-action-transition.ts'
import type { BodyAction, BodyOverview, CanonicalVitals } from './body-state.ts'
import type { HomeBodyStore } from './body-store.ts'
import type { CompanionCoreDb } from './core-db-client.ts'
import type { HomeLifeStore } from './life-store.ts'
import { decayMood } from './model.ts'
import { pickDefined } from './shared.ts'
import {
  currentDay, MAX_LEARNING_HIGHLIGHTS, readMoodFromDb, restoreCompanionKvSnapshot,
  sanitizeLearningSourceDoc, sanitizeLearningSourceRef, sanitizeSafeLearningPath, sanitizeSafeLearningText,
  writeLearningHighlightsDb, type SettledSnapshot,
} from './store-persistence.ts'
import type {
  BodyActionOutcome, CompanionExtendedPetAction, CompanionLearningAnchorInput, CompanionLearningHighlight,
  CompanionLearningReactionKind, CompanionLearningSignal, CompanionRecentPetMoment, MoodChange, MoodState,
  PersonaRecord, StudySourceRef, VitalsChange, VitalsState,
} from './types.ts'

/** 纯内存桌宠瞬态互动情绪余韵保留时长（10 分钟）。 */
export const RECENT_PET_MOMENT_TTL_MS = 10 * 60_000
/** 纯内存会话级学习探索反馈信号保留时长（20 分钟）。 */
const LEARNING_SIGNAL_TTL_MS = 20 * 60_000
/** 每个存活根会话最多保留的近期学习探索微轨迹条数。 */
const MAX_LEARNING_TRAIL_ENTRIES = 5
/** 高频学习信号触发 `companion_kv` 落盘的去抖合并窗口（毫秒）。 */
export const LEARNING_HIGHLIGHTS_DEBOUNCE_MS = 200
const LEARNING_TRAIL_DEDUP_MS = 5_000

function cloneAnchoredLearningItem<T extends {
  readonly sourceDoc?: { readonly path: string; readonly page?: number }
  readonly sourceRef?: StudySourceRef
}>(item: T): T {
  return {
    ...item,
    ...pickDefined({
      sourceDoc: item.sourceDoc === undefined ? undefined : { ...item.sourceDoc },
      sourceRef: item.sourceRef === undefined ? undefined : { ...item.sourceRef },
    }),
  }
}

/**
 * 深拷贝单条共学亮点记录，避免外部修改污染内存镜像。
 * @param item - 待克隆的共学亮点条目。
 * @returns 脱离内部引用的共学亮点副本。
 */
export function cloneLearningHighlight(item: CompanionLearningHighlight): CompanionLearningHighlight {
  return cloneAnchoredLearningItem(item)
}

/** 桌宠瞬态余韵、摸头冷却与身体交互连击的纯内存运行状态。 */
export interface CompanionPetActionRuntimeState {
  lastPettingAt: number
  recentPetMoment: CompanionRecentPetMoment | undefined
  lastBodyAction: AffectBodyAction | undefined
  lastBodyActionAt: number
  bodyActionStreak: number
  lastEffectiveSootheIntimacyAt: number
}

/**
 * 创建初始的桌宠与身体交互纯内存运行状态。
 * @returns 初始交互状态对象。
 */
export function createPetActionRuntimeState(): CompanionPetActionRuntimeState {
  return {
    lastPettingAt: Number.NEGATIVE_INFINITY,
    recentPetMoment: undefined,
    lastBodyAction: undefined,
    lastBodyActionAt: Number.NEGATIVE_INFINITY,
    bodyActionStreak: 0,
    lastEffectiveSootheIntimacyAt: Number.NEGATIVE_INFINITY,
  }
}

/**
 * 读取未过期的近期桌宠互动情绪余韵；过期时就地清理并返回 `undefined`。
 * @param state - 桌宠交互纯内存状态容器。
 * @param now - 判定时间戳（Unix 毫秒）。
 * @returns 未过期的桌宠互动余韵副本或 `undefined`。
 */
export function readRecentPetMoment(
  state: CompanionPetActionRuntimeState,
  now = Date.now(),
): CompanionRecentPetMoment | undefined {
  const current = state.recentPetMoment
  if (current === undefined) return undefined
  const safeNow = Number.isFinite(now) ? now : Date.now()
  if (safeNow >= current.expiresAt) {
    state.recentPetMoment = undefined
    return undefined
  }
  return { ...current }
}

/** 会话级学习微轨迹与持久共学亮点的纯内存防抖管理器。 */
export class CompanionLearningTracker {
  private lastHighlightPersist: Promise<void> = Promise.resolve()
  private highlightPersistTimer: ReturnType<typeof setTimeout> | undefined
  private highlightDirty = false
  private disposed = false
  private readonly learningTrails = new Map<SessionId, CompanionLearningSignal[]>()
  private readonly learningTrailRevisions = new Map<SessionId, number>()
  private readonly learningHighlights: CompanionLearningHighlight[]

  constructor(
    private readonly db: CompanionCoreDb,
    private readonly serialize: <T>(operation: () => T | Promise<T>, signal?: AbortSignal) => Promise<T>,
    initialLearningHighlights: readonly CompanionLearningHighlight[] = [],
  ) {
    this.learningHighlights = initialLearningHighlights.slice(0, MAX_LEARNING_HIGHLIGHTS).map(cloneLearningHighlight)
  }

  /**
   * 释放指定根会话关联的瞬态学习微轨迹与修订号。
   * @param session - 已分离的根会话标识。
   */
  detachSession(session: SessionId): void {
    this.learningTrails.delete(session)
    this.learningTrailRevisions.delete(session)
  }

  /**
   * 读取指定根会话的学习微轨迹单调修订号。
   * @param session - 可选根会话标识。
   * @returns 修订号，未指定或无记录时返回 `0`。
   */
  trailRevision(session?: SessionId): number {
    return session === undefined ? 0 : (this.learningTrailRevisions.get(session) ?? 0)
  }

  /**
   * 记录指定已附加根会话的学习探索信号并同步更新去抖共学亮点。
   * @param session - 目标根会话标识。
   * @param input - 学习探索反应载荷。
   * @param now - 判定时间戳（Unix 毫秒）。
   * @returns 写入后的学习信号副本；负载无效时返回 `undefined`。
   */
  recordSignal(
    session: SessionId,
    input: {
      readonly kind: CompanionLearningReactionKind
      readonly topic: string
      readonly title?: string
      readonly detail?: string
    } & CompanionLearningAnchorInput,
    now = Date.now(),
  ): CompanionLearningSignal | undefined {
    const validKinds: readonly string[] = ['explored', 'aha', 'confused']
    if (!validKinds.includes(input.kind)) return undefined
    const topic = sanitizeSafeLearningText(input.topic, 32)
    if (topic === undefined) return undefined
    const title = sanitizeSafeLearningText(input.title, 48)
    const detail = sanitizeSafeLearningText(input.detail, 160)
    const sourceRef = sanitizeLearningSourceRef(input.sourceRef)
    const graphFilePath = sanitizeSafeLearningPath(input.graphFilePath) ?? sourceRef?.graphFilePath
    const sourceDoc = sanitizeLearningSourceDoc(input.sourceDoc)
      ?? (sourceRef?.path === undefined ? undefined : { path: sourceRef.path, ...pickDefined({ page: sourceRef.page }) })
    const safeNow = Number.isFinite(now) ? now : Date.now()
    const signal: CompanionLearningSignal = {
      kind: input.kind, topic,
      ...pickDefined({ title, detail, graphFilePath, sourceDoc, sourceRef }),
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
      const mergedGraphFilePath = graphFilePath ?? latest.graphFilePath
      const mergedSourceDoc = sourceDoc ?? latest.sourceDoc
      const mergedSourceRef = sourceRef ?? latest.sourceRef
      const refreshed: CompanionLearningSignal = {
        ...latest,
        ...pickDefined({ graphFilePath: mergedGraphFilePath, sourceDoc: mergedSourceDoc, sourceRef: mergedSourceRef }),
        at: safeNow,
        expiresAt: signal.expiresAt,
      }
      existing[existing.length - 1] = refreshed
      this.learningTrails.set(session, existing)
      this.learningTrailRevisions.set(session, (this.learningTrailRevisions.get(session) ?? 0) + 1)
      if (graphFilePath !== undefined || sourceDoc !== undefined || sourceRef !== undefined) {
        this.recordHighlight(refreshed, session, { graphFilePath, sourceDoc, sourceRef })
      }
      return cloneAnchoredLearningItem(refreshed)
    }
    const nextTrail = [...existing, signal].slice(-MAX_LEARNING_TRAIL_ENTRIES)
    this.learningTrails.set(session, nextTrail)
    this.learningTrailRevisions.set(session, (this.learningTrailRevisions.get(session) ?? 0) + 1)
    this.recordHighlight(signal, session, { graphFilePath, sourceDoc, sourceRef })
    return cloneAnchoredLearningItem(signal)
  }

  private recordHighlight(
    signal: CompanionLearningSignal,
    session: SessionId,
    anchors?: {
      readonly graphFilePath?: string | undefined
      readonly sourceDoc?: { readonly path: string; readonly page?: number } | undefined
      readonly sourceRef?: StudySourceRef | undefined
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
    const sourceRef = anchors?.sourceRef ?? existing?.sourceRef
    const nextEntry: CompanionLearningHighlight = {
      topic: signal.topic,
      kind: preserveExistingKind ? existing.kind : signal.kind,
      at: signal.at,
      ...pickDefined({
        title: signal.title ?? existing?.title,
        sessionId,
        graphFilePath,
        sourceDoc: sourceDoc === undefined ? undefined : { ...sourceDoc },
        sourceRef: sourceRef === undefined ? undefined : { ...sourceRef },
      }),
    }
    if (existingIdx >= 0) this.learningHighlights.splice(existingIdx, 1)
    this.learningHighlights.unshift(nextEntry)
    if (this.learningHighlights.length > MAX_LEARNING_HIGHLIGHTS) {
      this.learningHighlights.length = MAX_LEARNING_HIGHLIGHTS
    }
    this.schedulePersist()
  }

  private schedulePersist(): void {
    if (this.disposed) return
    this.highlightDirty = true
    if (this.highlightPersistTimer !== undefined) {
      clearTimeout(this.highlightPersistTimer)
    }
    this.highlightPersistTimer = setTimeout(() => {
      this.highlightPersistTimer = undefined
      void this.commitPersist()
    }, LEARNING_HIGHLIGHTS_DEBOUNCE_MS)
    this.highlightPersistTimer.unref()
  }

  private commitPersist(): Promise<void> {
    if (!this.highlightDirty) return this.lastHighlightPersist
    this.highlightDirty = false
    const snapshot = this.learningHighlights.map(cloneLearningHighlight)
    const task = this.serialize(() => writeLearningHighlightsDb(this.db, snapshot))
    this.lastHighlightPersist = task
    void task.catch((error: unknown) => {
      if (!this.disposed) this.highlightDirty = true
      if (this.lastHighlightPersist === task) this.lastHighlightPersist = Promise.resolve()
      console.warn('companion: failed to persist learningHighlights', error)
    })
    return task
  }

  /**
   * 取消去抖定时器并等待共学亮点原子持久化完成。
   * @param signal - 可选取消信号。
   */
  async flushHighlights(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    if (this.highlightPersistTimer !== undefined) {
      clearTimeout(this.highlightPersistTimer)
      this.highlightPersistTimer = undefined
    }
    const task = this.highlightDirty ? this.commitPersist() : this.lastHighlightPersist
    await task
    signal?.throwIfAborted()
  }

  /**
   * 读取按时间倒序排列的共学亮点副本列表。
   * @returns 脱离内部引用的共学亮点数组副本。
   */
  getHighlights(): readonly CompanionLearningHighlight[] {
    return this.learningHighlights.map(cloneLearningHighlight)
  }

  /**
   * 读取指定根会话尚未过期的有序学习探索微轨迹。
   * @param session - 目标根会话标识。
   * @param now - 判定时间戳（Unix 毫秒）。
   * @returns 按时间升序排列的未过期学习信号副本数组。
   */
  getTrail(session: SessionId, now = Date.now()): readonly CompanionLearningSignal[] {
    const current = this.learningTrails.get(session)
    if (current === undefined || current.length === 0) return []
    const safeNow = Number.isFinite(now) ? now : Date.now()
    const live = current.filter(item => item.expiresAt > safeNow)
    if (live.length === 0) {
      this.learningTrails.delete(session)
      return []
    }
    if (live.length !== current.length) this.learningTrails.set(session, live)
    return live.map(cloneAnchoredLearningItem)
  }

  /** 停止待触发的去抖定时器并标记已释放。 */
  dispose(): void {
    this.disposed = true
    if (this.highlightPersistTimer !== undefined) {
      clearTimeout(this.highlightPersistTimer)
      this.highlightPersistTimer = undefined
    }
  }
}

/** 桌宠互动执行所需的宿主读写回调与存储依赖。 */
export interface PetInteractionHost {
  readonly db: CompanionCoreDb
  readonly life: HomeLifeStore
  readonly body: HomeBodyStore
  readonly state: CompanionPetActionRuntimeState
  readonly isSessionAttached: (session: SessionId) => boolean
  readonly moodEnabled: () => boolean
  readonly settledCanonicalVitals: (now: number) => CanonicalVitals
  readonly discretePetState: (now: number) => { readonly moodKey: string; readonly relStageId: string }
  readonly captureSnapshot: () => {
    readonly mood: MoodState
    readonly vitals: VitalsState
    readonly eventNo: number
    readonly moodRevision: number
  }
  readonly restoreSnapshot: (snap: {
    readonly mood: MoodState
    readonly vitals: VitalsState
    readonly eventNo: number
    readonly moodRevision: number
  }) => void
  readonly commitMood: (
    session: SessionId | undefined,
    change: MoodChange,
    signal: AbortSignal,
    checkLive: () => void,
    suppressRevision: boolean,
  ) => Promise<void>
  readonly commitVitals: (
    session: SessionId | undefined,
    change: VitalsChange,
    signal: AbortSignal,
    checkLive: () => void,
    suppressRevision: boolean,
  ) => Promise<void>
  readonly recordRecentMoment: (kind: CompanionExtendedPetAction, at: number, summary: string, bumpRevision: boolean) => void
  readonly bumpRevisions: (moodChanged: boolean, lifeChanged: boolean) => void
}

/**
 * 在串行队列内原子执行一次桌宠显式互动，失败时回滚 SQLite KV 与内存镜像。
 * @param host - 宿主存储回调与状态句柄。
 * @param session - 触发互动的根会话标识或 `null`。
 * @param action - 已接受的桌宠扩展动作。
 * @param live - 持久化前复核根会话仍存活的回调函数。
 * @param signal - 持久化前取消信号。
 * @returns 实际落盘记录时返回 `true`，被冷却或开关抑制时返回 `false`。
 */
export async function executePetInteraction(
  host: PetInteractionHost,
  session: SessionId | null,
  action: CompanionExtendedPetAction,
  live: () => boolean,
  signal: AbortSignal,
): Promise<boolean> {
  if (!live()) return false
  if (!Object.hasOwn(PET_INTERACTION_SPECS, action)) return false
  const spec = PET_INTERACTION_SPECS[action]
  if (spec.kind === 'mood' && !host.moodEnabled()) return false
  const now = Date.now()
  if (spec.kind === 'mood' && spec.cooldownMs !== undefined && now - host.state.lastPettingAt < spec.cooldownMs) {
    return false
  }
  const checkLive = () => {
    if (!live()) throw new Error('companion: root Session changed during the Pet action')
  }
  const sourceSession = session !== null && host.isSessionAttached(session) ? session : undefined
  const beforeDiscrete = host.discretePetState(now)
  const memBefore = host.captureSnapshot()
  const prevSootheAt = host.state.lastEffectiveSootheIntimacyAt
  const snapshotBefore = host.db.withRead((_db, prepare) => ({
    mood: prepare("SELECT value_json FROM companion_kv WHERE key = 'mood'").get() as { value_json?: string } | undefined,
    vitals: prepare("SELECT value_json FROM companion_kv WHERE key = 'vitals'").get() as { value_json?: string } | undefined,
    body: prepare("SELECT value_json FROM companion_kv WHERE key = 'body'").get() as { value_json?: string } | undefined,
    physiology: prepare("SELECT value_json FROM companion_kv WHERE key = 'physiology'").get() as { value_json?: string } | undefined,
  }), { mood: undefined, vitals: undefined, body: undefined, physiology: undefined })
  try {
    if (spec.kind === 'mood') {
      await host.commitMood(sourceSession, spec.mood, signal, checkLive, true)
      if (spec.bodyReaction !== undefined && host.body.enabled()) {
        const day = currentDay(now), schedule = host.life.currentSchedule(), canonical = host.settledCanonicalVitals(now)
        const isComfortSoothe = spec.bodyReaction.action === 'comfort' && spec.bodyReaction.persistSoothe
        const persistSoothe = isComfortSoothe
          ? canPersistSootheIntimacy({
            now, lastEffectiveSootheIntimacyAt: host.state.lastEffectiveSootheIntimacyAt,
            beforeBodyState: host.body.snapshot(canonical, schedule, now),
            beforeBodyOverview: host.body.cueSummary(day, canonical, schedule, now),
          })
          : false
        await host.body.act(spec.bodyReaction.action, signal, canonical, schedule, persistSoothe)
        if (isComfortSoothe && persistSoothe) host.state.lastEffectiveSootheIntimacyAt = now
      }
    } else {
      await host.commitVitals(sourceSession, { event: spec.event }, signal, checkLive, true)
    }
    if (spec.counterKind !== undefined) {
      await host.body.recordInteractionCount(spec.counterKind, signal)
    }
  } catch (error) {
    restoreCompanionKvSnapshot(host.db, snapshotBefore)
    host.body.resyncFromDb()
    host.restoreSnapshot(memBefore)
    host.state.lastEffectiveSootheIntimacyAt = prevSootheAt
    throw error
  }
  if (action === 'petting') host.state.lastPettingAt = now
  host.recordRecentMoment(action, now, spec.summary, false)
  const afterDiscrete = host.discretePetState(now)
  const moodChanged = afterDiscrete.moodKey !== beforeDiscrete.moodKey
  host.bumpRevisions(moodChanged, moodChanged || afterDiscrete.relStageId !== beforeDiscrete.relStageId)
  return true
}

/** 模拟身体互动执行所需的宿主回调与状态依赖。 */
export interface ActBodyHost {
  readonly db: CompanionCoreDb
  readonly life: HomeLifeStore
  readonly body: HomeBodyStore
  readonly state: CompanionPetActionRuntimeState
  readonly getRecord: () => PersonaRecord
  readonly getMoodLabel: () => string
  readonly moodEnabled: () => boolean
  readonly isSessionAttached: (session: SessionId) => boolean
  readonly snapshot: (now: number) => SettledSnapshot
  readonly assertSnapshot: (record: PersonaRecord, mood: MoodState) => void
  readonly commitMood: (session: SessionId | undefined, change: MoodChange, signal: AbortSignal) => Promise<void>
  readonly commitVitals: (session: SessionId | undefined, change: VitalsChange, signal: AbortSignal) => Promise<void>
  readonly captureVitals: () => { readonly vitals: VitalsState; readonly eventNo: number }
  readonly restoreVitals: (snap: { readonly vitals: VitalsState; readonly eventNo: number }) => void
  readonly recordRecentMoment: (kind: CompanionExtendedPetAction, at: number, summary: string) => void
  readonly markLifeChanged: () => void
}

/**
 * 在串行队列内原子执行模拟身体互动（安抚、惹怒、平复、重抽或喂食/喝水/小憩），提交失败时回滚 KV 与内存镜像。
 * @param host - 宿主存储回调与状态句柄。
 * @param action - 拟执行的模拟身体动作。
 * @param day - 目标本地公历日期键 `YYYY-MM-DD`。
 * @param signal - 写入前取消信号。
 * @param session - 可选触发调用的根会话标识。
 * @returns 本次互动前后心情、指标增量、亲密度增量与反馈文本。
 */
export async function executeActBody(
  host: ActBodyHost,
  action: BodyAction,
  day: string,
  signal: AbortSignal,
  session?: SessionId,
): Promise<BodyActionOutcome> {
  const now = Date.now()
  const settings = host.life.currentSettings()
  const schedule = host.life.currentSchedule()
  const beforeSnapshot = host.snapshot(now)
  const month = day.slice(0, 7)
  const beforeBodyOverview = host.body.overview(month, day, beforeSnapshot.vitals.current, schedule, now)
  if (session !== undefined && !host.isSessionAttached(session)) {
    throw new Error('companion: root Session is not attached')
  }
  if (isVitalsCareBodyAction(action)) {
    if (!beforeBodyOverview.config.enabled || !host.body.enabled()) {
      throw new Error('companion: simulated body is disabled')
    }
    const spec = VITALS_CARE_ACTION_SPECS[action]
    const vitalsBefore = host.captureVitals()
    const snapshotBefore = host.db.withRead((_db, prepare) => ({
      vitals: prepare("SELECT value_json FROM companion_kv WHERE key = 'vitals'").get() as { value_json?: string } | undefined,
      body: prepare("SELECT value_json FROM companion_kv WHERE key = 'body'").get() as { value_json?: string } | undefined,
      physiology: prepare("SELECT value_json FROM companion_kv WHERE key = 'physiology'").get() as { value_json?: string } | undefined,
    }), { vitals: undefined, body: undefined, physiology: undefined })
    try {
      await host.commitVitals(session, spec.vitalsChange, signal)
      const afterCommitNow = Math.max(now, Date.now())
      const afterCommitVitals = host.snapshot(afterCommitNow).vitals.current
      await host.body.act(action, signal, afterCommitVitals, schedule)
    } catch (error) {
      restoreCompanionKvSnapshot(host.db, snapshotBefore)
      host.body.resyncFromDb()
      host.restoreVitals(vitalsBefore)
      throw error
    }
    const afterBodyState = host.body.snapshot()
    const afterNow = Math.max(now, afterBodyState.physiology.lastUpdate)
    const afterVitals = host.snapshot(afterNow).vitals.current
    const afterBodyOverview = host.body.overview(month, day, afterVitals, schedule, afterNow)
    const moodOn = settings.moodEnabled && host.moodEnabled()
    const outcome = buildVitalsCareOutcome({
      action,
      beforeVitals: beforeSnapshot.vitals.current,
      afterVitals,
      beforeBodyOverview,
      afterBodyOverview,
      moodLabel: moodOn ? beforeSnapshot.mood.label : '',
      includeDerivedDeltas: moodOn,
    })
    host.recordRecentMoment(spec.momentKind, afterNow, outcome.reactionLine)
    host.markLifeChanged()
    return outcome
  }
  if (!settings.moodEnabled || !host.moodEnabled() || !beforeBodyOverview.config.enabled || !host.body.enabled()) {
    throw new Error('companion: simulated body or mood is disabled')
  }
  if (action === 'reroll') {
    await host.body.act(action, signal, beforeSnapshot.vitals.current, schedule)
    host.markLifeChanged()
    return createRerollOutcome(beforeSnapshot.mood.label)
  }
  if (!['comfort', 'annoy', 'calm'].includes(action)) {
    throw new Error('companion: unknown simulated body action')
  }

  const validateMoodPreconditions = () => {
    if (!host.moodEnabled() || !host.life.currentSettings().moodEnabled) throw new Error('companion: mood is disabled')
    if (session !== undefined && !host.isSessionAttached(session)) throw new Error('companion: root Session is not attached')
    const persistedMood = readMoodFromDb(host.db)
    if (persistedMood === undefined) throw new Error('companion: mood record disappeared')
    host.assertSnapshot(host.getRecord(), decayMood(persistedMood, now))
  }

  validateMoodPreconditions()
  const beforeBodyState = host.body.snapshot(beforeSnapshot.vitals.current, schedule, now)
  const pacing = evaluateBodyActionCooldown({
    action, now, lastBodyAction: host.state.lastBodyAction, lastBodyActionAt: host.state.lastBodyActionAt,
    bodyActionStreak: host.state.bodyActionStreak, lastEffectiveSootheIntimacyAt: host.state.lastEffectiveSootheIntimacyAt,
    beforeBodyState, beforeBodyOverview,
  })

  const snapshotBefore = host.db.withRead((_db, prepare) => ({
    body: prepare("SELECT value_json FROM companion_kv WHERE key = 'body'").get() as { value_json?: string } | undefined,
    physiology: prepare("SELECT value_json FROM companion_kv WHERE key = 'physiology'").get() as { value_json?: string } | undefined,
  }), { body: undefined, physiology: undefined })
  await host.body.act(action, signal, beforeSnapshot.vitals.current, schedule, {
    persistSoothe: pacing.persistSoothe, fatigue: pacing.fatigue, beforeWrite: validateMoodPreconditions,
  })

  let committed: {
    readonly afterBodyOverview: BodyOverview
    readonly transition: ReturnType<typeof buildBodyActionTransition>
    readonly afterNow: number
  }
  try {
    const afterBodyState = host.body.snapshot()
    const afterNow = Math.max(now, afterBodyState.physiology.lastUpdate)
    const afterBodyOverview = host.body.overview(month, day, beforeSnapshot.vitals.current, schedule, afterNow)
    const transition = buildBodyActionTransition({
      action, fatigue: pacing.fatigue, saturated: pacing.saturated, beforeMood: beforeSnapshot.mood,
      beforeBody: beforeBodyState, beforeIrritability: pacing.beforeIrritability,
      afterBody: afterBodyState, afterIrritability: bodyMetricValue(afterBodyOverview.derived, 'irritability'),
    })
    await host.commitMood(session, {
      ...pickDefined({ label: transition.nextLabel, deltas: transition.deltas }),
      reason: '搭子互动调整模拟心情',
    }, signal)
    committed = { afterBodyOverview, transition, afterNow }
  } catch (error) {
    restoreCompanionKvSnapshot(host.db, snapshotBefore)
    host.body.resyncFromDb()
    throw error
  }

  host.state.lastBodyAction = action
  host.state.lastBodyActionAt = committed.afterNow
  host.state.bodyActionStreak = pacing.nextStreak
  if (pacing.persistSoothe) {
    host.state.lastEffectiveSootheIntimacyAt = committed.afterNow
  }

  const moodLabelAfter = host.getMoodLabel()
  const reactionLine = committed.transition.reactionLineFor(moodLabelAfter)
  host.recordRecentMoment(committed.transition.momentKind, committed.afterNow, reactionLine)
  host.markLifeChanged()

  return {
    action,
    moodLabelBefore: beforeSnapshot.mood.label,
    moodLabelAfter,
    deltas: collectBodyMetricDeltas(beforeBodyOverview, committed.afterBodyOverview),
    intimacyDelta: Math.max(0, committed.afterBodyOverview.config.intimacy - beforeBodyOverview.config.intimacy),
    saturated: pacing.saturated,
    reactionLine,
  }
}
