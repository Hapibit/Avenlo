/** 搭子人设成长、首屏生命快照、氛围档位、生活指令与跨领域数据库刷新辅助。 */
import type { StatementSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { DEFAULT_STUDY_PEDAGOGY_MODE, isStudyPedagogyMode } from '@deepseek-ai/dsh-avenlo-contracts'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { computeAmbientNow, type AmbientBodyInput, type AmbientLifeInput } from './ambient.ts'
import {
  clearVibeStateInTx, restoreNormalPosturesFromFocusSilent, restoreNormalPosturesFromPreset, VIBE_PRESET_SPECS,
  writeVibeStateDb,
} from './body-action-transition.ts'
import type { BodyOverview, CanonicalVitals } from './body-state.ts'
import type { HomeBodyStore } from './body-store.ts'
import type { CompanionCoreDb } from './core-db-client.ts'
import {
  mutateGrowthAutoEvolutionDb, projectAutoEvolutionToPersona, type GrowthAutoEvolutionState,
} from './growth-evolution-config.ts'
import { normalizeAutoScheduleSettings, type LifeCommand, type LifeOverview } from './life.ts'
import type { HomeLifeStore } from './life-store.ts'
import { createMood, decayMood, settleVitals } from './model.ts'
import { detachDanglingParents, type MemoryChangeImpact } from './persona-tree.ts'
import { computeRelationshipSummary } from './relationship.ts'
import type { createCachedCrossSurfaceMetricsReader } from './relationship-metrics.ts'
import { pickDefined, sliceUtf16Safe } from './shared.ts'
import { cloneLearningHighlight } from './store-learning-pet.ts'
import {
  applyBase, assertLifeCommandAllowed, boolean, currentDay, readPersonaDocumentFromDb,
  reconcilePersonaMemoryChangeDb, restoreBaselineRecord, validatePersonaRecord,
} from './store-persistence.ts'
import { PROMISE_FULFILLED_MOOD_DELTAS, PROMISE_FULFILLED_MOOD_REASON } from './store-promise-mood.ts'
import type {
  CompanionAmbientNow, CompanionLearningHighlight, CompanionLifeHeroSnapshot, CompanionLifeSchedulerStatus,
  CompanionRecentPetMoment, CompanionRelationshipSummary, CompanionTeachingStyle, CompanionVibePreset,
  CompanionVoiceCommitmentInput, GrowthId, MoodChange, MoodState, PersonaBaseline, PersonaRecord, PersonaUpdate,
  SessionPosture, StudyPedagogyMode, VitalsState,
} from './types.ts'

/** 承诺首次兑现时一次性广播的载荷。 */
export type PromiseFulfilledEvent = {
  readonly id: string
  readonly source: string
  readonly text: string
  readonly settledAt: number
}

/** 合法的教学风格白名单集合。 */
const VALID_TEACHING_STYLES: ReadonlySet<string> = new Set([
  'balanced', 'analogy-first', 'hands-on-lab', 'concise-direct',
])

/**
 * 校验教学风格枚举值合法性，非法时抛出错误。
 * @param style - 待校验的教学风格枚举值。
 */
export function assertValidTeachingStyle(style: CompanionTeachingStyle): void {
  if (!VALID_TEACHING_STYLES.has(style)) {
    throw new Error('companion: invalid teaching style')
  }
}

/**
 * 校验伴学互动脚手架模式枚举值合法性，非法时抛出错误。
 * @param mode - 待校验的伴学互动模式。
 */
export function assertValidStudyMode(mode: StudyPedagogyMode): void {
  if (!isStudyPedagogyMode(mode)) {
    throw /* plain-error: Validates studyMode enum before persisting companion life settings. */ new Error('companion: invalid study mode')
  }
}

/**
 * 从权威核心 SQLite 刷新内存人设与承诺镜像，返回是否发生实质变化及更新后的元数据。
 * @param params - 刷新所需的数据库、生活存储、跨面指标缓存及当前内存人设镜像。
 * @returns 刷新结果（包含是否变更、新人设记录与是否仍存在待落盘级联状态）。
 */
export function syncCompanionFromCoreDb(params: {
  readonly db: CompanionCoreDb
  readonly life: HomeLifeStore
  readonly crossSurfaceMetrics: ReturnType<typeof createCachedCrossSurfaceMetricsReader>
  readonly currentRecord: PersonaRecord
  readonly domain?: string
}): {
  readonly changed: boolean
  readonly nextRecord?: PersonaRecord
  readonly hasPendingCascadePersist?: boolean
  readonly personaChanged: boolean
  readonly lifeChanged: boolean
} {
  let personaChanged = false
  let lifeChanged = false
  let nextRecord: PersonaRecord | undefined
  let hasPendingCascadePersist: boolean | undefined
  const { domain } = params
  if (domain === undefined || domain === 'memory' || domain === 'qq' || domain === 'companion' || domain === 'commitments') {
    params.crossSurfaceMetrics.invalidate()
  }
  if (domain === undefined || domain === 'memory' || domain === 'companion') {
    const latestDoc = readPersonaDocumentFromDb(params.db)
    if (latestDoc !== undefined) {
      hasPendingCascadePersist = latestDoc.cascadeReconciled !== undefined
      if (!isDeepStrictEqual(params.currentRecord, latestDoc.persona)) {
        nextRecord = latestDoc.persona
        personaChanged = true
      }
    }
  }
  if (domain === undefined || domain === 'commitments' || domain === 'companion') {
    const opts = { includeHistory: false, includeDiary: false, includeReviews: false } as const
    const day = currentDay(Date.now())
    const before = params.life.overview(day, opts).promises
    params.life.refreshPromisesFromDb()
    const after = params.life.overview(day, opts).promises
    if (!isDeepStrictEqual(before, after)) {
      lifeChanged = true
    }
  }
  return {
    changed: personaChanged || lifeChanged,
    personaChanged,
    lifeChanged,
    ...pickDefined({ nextRecord, hasPendingCascadePersist }),
  }
}

/**
 * 组合搭子主页生命仪表盘首屏所需的纯只读整合快照（0-Token，不落盘）。
 * @param params - 聚合快照所需的人设、生理、生活/身体存储、近期余韵与亮点等输入。
 * @returns 首屏整合生命快照。
 */
export function buildLifeHeroSnapshot(params: {
  readonly record: PersonaRecord
  readonly vitals: VitalsState
  readonly life: HomeLifeStore
  readonly body: HomeBodyStore
  readonly vibePreset: CompanionVibePreset | undefined
  readonly learningHighlights: readonly CompanionLearningHighlight[]
  readonly crossSurfaceMetrics: ReturnType<typeof createCachedCrossSurfaceMetricsReader>
  readonly settledMoodLabel: (now: number) => string
  readonly recentPetMoment: (now: number) => CompanionRecentPetMoment | undefined
  readonly schedulerStatusReader?: (now?: number) => CompanionLifeSchedulerStatus
  readonly sessionId?: string
  readonly now: number
  readonly sharedMemoryCount?: number
  readonly schedulerStatusOverride?: CompanionLifeSchedulerStatus
}): CompanionLifeHeroSnapshot {
  const safeNow = Number.isFinite(params.now) ? params.now : Date.now()
  const day = currentDay(safeNow)
  const settings = params.life.currentSettings()
  const schedule = params.life.currentSchedule()
  const vitals = settleVitals(params.vitals, safeNow, schedule)
  const moodLabel = settings.moodEnabled ? params.settledMoodLabel(safeNow) : ''
  const body = params.body.cueSummary(day, vitals.current, schedule, safeNow)
  const ambientNow = computeAmbientNow(
    params.life.ambientInput(day, safeNow, params.sessionId),
    body,
    safeNow,
    params.sessionId,
  )
  const recentPetMoment = params.recentPetMoment(safeNow)
  const relationship = computeRelationshipSummary({
    body,
    life: params.life.relationshipDigest(),
    now: safeNow,
    ...params.crossSurfaceMetrics.read(safeNow),
    ...pickDefined({ sharedMemoryCount: params.sharedMemoryCount }),
  })
  const { autoScheduleEnabled } = normalizeAutoScheduleSettings(settings)
  const teachingStyle = settings.teachingStyle ?? 'balanced'
  const studyMode: StudyPedagogyMode = isStudyPedagogyMode(settings.studyMode)
    ? settings.studyMode
    : DEFAULT_STUDY_PEDAGOGY_MODE
  const highlights = params.learningHighlights.map(cloneLearningHighlight)
  const { latestDiary, diaryCount } = params.life.latestDiarySummary()
  const lifeSchedulerStatus = params.schedulerStatusOverride ?? params.schedulerStatusReader?.(safeNow)
  return {
    name: params.record.name,
    silent: params.record.silent,
    moodLabel,
    vitals: {
      hunger: vitals.current.hunger,
      thirst: vitals.current.thirst,
      sleepiness: vitals.current.sleepiness,
      label: vitals.label,
    },
    ambientNow,
    relationship,
    autoScheduleEnabled,
    diaryHour: settings.diaryHour,
    vibePreset: params.vibePreset ?? 'normal-buddy',
    teachingStyle,
    studyMode,
    diaryCount,
    bodyEnabled: params.body.enabled(),
    moodEnabled: settings.moodEnabled,
    ...pickDefined({
      recentPetMoment,
      recentLearningHighlights: highlights.length > 0 ? highlights : undefined,
      latestDiary,
      lifeSchedulerStatus,
    }),
  }
}

export { PROMISE_FULFILLED_MOOD_DELTAS, PROMISE_FULFILLED_MOOD_REASON } from './store-promise-mood.ts'

/**
 * 在串行队列内执行显式生活记录命令、条件式承诺兑现心情奖励与兑现事件通知。
 * 当撤销或删除最后一个已兑现承诺后，若当前心情原因仍为「一起兑现了约定」且已兑现数为零，同步清理过期心情原因。
 * @param params - 生活指令、来源、信号与宿主回调集合。
 */
export async function executeApplyLife(params: {
  readonly life: HomeLifeStore
  readonly command: LifeCommand
  readonly source: Parameters<HomeLifeStore['apply']>[1]
  readonly signal: AbortSignal
  readonly moodEnabled: () => boolean
  readonly commitMood: (change: MoodChange, signal: AbortSignal) => Promise<void>
  readonly clearStalePromiseMoodReason?: (signal: AbortSignal) => Promise<void>
  readonly markLifeChanged: () => void
  readonly promiseFulfilledListener?: (info: PromiseFulfilledEvent) => void
}): Promise<void> {
  assertLifeCommandAllowed(params.command, params.source, () => params.life.currentSettings())
  const outcome = await params.life.apply(params.command, params.source, params.signal)
  try {
    if (
      params.command.kind === 'promise-status'
      && params.command.status === 'done'
      && outcome.previousPromiseStatus !== 'done'
      && params.moodEnabled()
    ) {
      await params.commitMood({ deltas: PROMISE_FULFILLED_MOOD_DELTAS, reason: PROMISE_FULFILLED_MOOD_REASON }, params.signal)
    } else if (
      outcome.previousPromiseStatus === 'done'
      && (
        params.command.kind === 'promise-remove'
        || (params.command.kind === 'promise-status' && params.command.status !== 'done')
      )
      && !params.life.hasFulfilledPromise()
    ) {
      await params.clearStalePromiseMoodReason?.(params.signal)
    }
  } finally {
    params.markLifeChanged()
  }
  if (outcome.fulfilledPromise !== undefined) {
    try {
      params.promiseFulfilledListener?.(outcome.fulfilledPromise)
    } catch (err: unknown) {
      console.warn('companion: promise-fulfilled listener failed', err)
    }
  }
}

/**
 * 校验并持久化语音挂断沉淀的口头承诺。
 * @param params - 语音承诺负载、静默/主动度开关与生活存储句柄。
 * @returns 实际落盘写入时返回 `true`，被开关或幂等去重抑制时返回 `false`。
 */
export async function executeRecordVoiceCommitment(params: {
  readonly silent: boolean
  readonly proactivity: number
  readonly life: HomeLifeStore
  readonly input: CompanionVoiceCommitmentInput & { readonly dueAt?: number }
  readonly signal: AbortSignal
  readonly markLifeChanged: () => void
}): Promise<boolean> {
  if (params.silent || params.proactivity === 0 || !params.life.currentSettings().promiseEnabled) return false
  const text = typeof params.input.text === 'string' ? sliceUtf16Safe(params.input.text.trim(), 300).trimEnd() : ''
  if (text.length === 0) return false
  const sessionId = typeof params.input.sessionId === 'string' && params.input.sessionId.trim().length > 0
    ? params.input.sessionId.trim()
    : 'voice'
  const rawDueAt = params.input.dueAt
  const dueAt = typeof rawDueAt === 'number' && Number.isFinite(rawDueAt) && rawDueAt > 0
    ? Math.trunc(rawDueAt)
    : undefined
  const recorded = await params.life.recordVoicePromise({
    text,
    sessionId,
    ...pickDefined({
      source: params.input.source,
      callId: params.input.callId,
      at: params.input.at,
      utteranceStartedAt: params.input.utteranceStartedAt,
      callStartedAt: params.input.callStartedAt,
      dueAt,
    }),
  }, params.signal)
  if (recorded) params.markLifeChanged()
  return recorded
}

/** 氛围档位与默认姿态的可变运行态引用。 */
export interface VibeRuntimeRef {
  vibePreset: CompanionVibePreset | undefined
  vibeProactivityOverride: number | undefined
  defaultPosture: SessionPosture
}

/**
 * 校验并写入氛围预设档位，同步刷新全部已附加根会话的瞬态姿态。
 * @param params - 目标档位、数据库句柄、会话姿态映射与运行态引用。
 */
export function executeSetVibePreset(params: {
  readonly db: CompanionCoreDb
  readonly preset: CompanionVibePreset
  readonly postures: Map<SessionId, SessionPosture>
  readonly vibe: VibeRuntimeRef
  readonly signal?: AbortSignal
  readonly markPersonaChanged: () => void
}): void {
  if (!Object.hasOwn(VIBE_PRESET_SPECS, params.preset)) throw new Error('companion: invalid vibe preset')
  const spec = VIBE_PRESET_SPECS[params.preset]
  writeVibeStateDb(params.db, { vibePreset: params.preset, defaultPosture: spec.posture }, params.signal)
  params.vibe.vibePreset = params.preset
  params.vibe.vibeProactivityOverride = spec.proactivity
  params.vibe.defaultPosture = structuredClone(spec.posture)
  for (const sessionId of params.postures.keys()) params.postures.set(sessionId, structuredClone(spec.posture))
  params.markPersonaChanged()
}

/**
 * 构造基础人设更新的变更函数与提交钩子（变更主动度时原子清理氛围预设覆盖）。
 * @param params - 更新载荷、期望基线、会话姿态映射与运行态引用。
 * @returns 供 `CompanionStore.mutate` 调用的变更回调与提交钩子。
 */
export function buildUpdatePersonaMutation(params: {
  readonly update: PersonaUpdate
  readonly expected?: Pick<PersonaRecord, 'name' | 'description' | 'style'>
  readonly postures: Map<SessionId, SessionPosture>
  readonly vibe: VibeRuntimeRef
}): {
  readonly change: (next: PersonaRecord) => void
  readonly hooks: {
    readonly proactivityOverride: () => number | undefined
    readonly inTxAfterWrite: (prepare: (sql: string) => StatementSync) => void
    readonly afterCommit: () => void
  }
} {
  let proactivityChanged = false
  return {
    change: (next) => {
      const currentBase = { name: next.name, description: next.description, style: next.style }
      if (params.expected !== undefined && !isDeepStrictEqual(currentBase, params.expected)) {
        throw new Error('companion: 基础人设已变化，请重新确认。')
      }
      const beforeProactivity = next.style.proactivity
      applyBase(next, params.update)
      proactivityChanged = params.update.style?.proactivity !== undefined && next.style.proactivity !== beforeProactivity
    },
    hooks: {
      proactivityOverride: () => (proactivityChanged ? undefined : params.vibe.vibeProactivityOverride),
      inTxAfterWrite: (prepare) => { if (proactivityChanged) clearVibeStateInTx(prepare) },
      afterCommit: () => {
        if (!proactivityChanged) return
        const previousPreset = params.vibe.vibePreset
        params.vibe.vibePreset = undefined
        params.vibe.vibeProactivityOverride = undefined
        params.vibe.defaultPosture = restoreNormalPosturesFromPreset(params.postures, previousPreset)
      },
    },
  }
}

/**
 * 构造全局静默开关更新的变更函数与提交钩子（取消静默时同步解除 `focus-silent` 预设覆盖）。
 * @param params - 目标静默值、会话姿态映射与运行态引用。
 * @returns 供 `CompanionStore.mutate` 调用的变更回调与提交钩子。
 */
export function buildSetSilentMutation(params: {
  readonly silent: boolean
  readonly postures: Map<SessionId, SessionPosture>
  readonly vibe: VibeRuntimeRef
}): {
  readonly change: (next: PersonaRecord) => void
  readonly hooks: {
    readonly proactivityOverride: () => number | undefined
    readonly inTxAfterWrite: (prepare: (sql: string) => StatementSync) => void
    readonly afterCommit: () => void
  }
} {
  const nextSilent = boolean(params.silent)
  const shouldClearFocusSilent = (): boolean =>
    !nextSilent && (params.vibe.vibePreset === 'focus-silent' || params.vibe.vibeProactivityOverride === 0)
  return {
    change: (next) => { next.silent = nextSilent },
    hooks: {
      proactivityOverride: () => (shouldClearFocusSilent() ? undefined : params.vibe.vibeProactivityOverride),
      inTxAfterWrite: (prepare) => { if (shouldClearFocusSilent()) clearVibeStateInTx(prepare) },
      afterCommit: () => {
        if (!shouldClearFocusSilent()) return
        params.vibe.vibePreset = undefined
        params.vibe.vibeProactivityOverride = undefined
        params.vibe.defaultPosture = restoreNormalPosturesFromFocusSilent(params.postures)
      },
    },
  }
}

/**
 * 恢复基础人设基线并清理运行期氛围预设覆盖。
 * @param params - 数据库句柄、校验回调、会话姿态映射与运行态引用。
 * @returns 已恢复的基线对象与更新后的人设记录。
 */
export async function executeRestorePersonaBaseline(params: {
  readonly db: CompanionCoreDb
  readonly mood: MoodState
  readonly postures: Map<SessionId, SessionPosture>
  readonly vibe: VibeRuntimeRef
  readonly validate: (candidate: PersonaRecord) => void
  readonly assertSnapshot: (candidate: PersonaRecord, mood: MoodState) => void
  readonly signal?: AbortSignal
}): Promise<{ readonly next: PersonaRecord; readonly baseline: PersonaBaseline }> {
  const { next, baseline } = await restoreBaselineRecord(params.db, (candidate) => {
    params.validate(candidate)
    params.assertSnapshot(candidate, decayMood(params.mood, Date.now()))
  }, params.signal)
  const previousPreset = params.vibe.vibePreset
  params.vibe.vibePreset = undefined
  params.vibe.vibeProactivityOverride = undefined
  params.vibe.defaultPosture = restoreNormalPosturesFromPreset(params.postures, previousPreset)
  return { next, baseline }
}

/**
 * 原子更新自动成长演化状态并将投影合并到内存人设记录。
 * @param params - 数据库句柄、当前人设记录、更新函数与取消信号。
 * @returns 演化状态更新结果及可选更新后的人设记录。
 */
export function executeUpdateGrowthAutoEvolution(params: {
  readonly db: CompanionCoreDb
  readonly currentRecord: PersonaRecord
  readonly updater: (current: GrowthAutoEvolutionState, prepare: (sql: string) => StatementSync) => GrowthAutoEvolutionState | undefined
  readonly signal?: AbortSignal
}): { readonly state: GrowthAutoEvolutionState; readonly changed: boolean; readonly nextRecord?: PersonaRecord } {
  const outcome = mutateGrowthAutoEvolutionDb(params.db, params.updater, params.signal)
  if (!outcome.changed) return outcome
  return {
    ...outcome,
    nextRecord: { ...params.currentRecord, ...projectAutoEvolutionToPersona(outcome.state) },
  }
}

/**
 * 从人设成长列表中移除指定条目并解绑悬空子节点的 `parentId`。
 * @param next - 待就地修改的人设记录。
 * @param id - 待移除的成长条目 ID。
 */
export function removeGrowthEntryInRecord(next: PersonaRecord, id: GrowthId): void {
  if (!next.growthEnabled) throw new Error('companion: growth is disabled by the user')
  if (!next.growth.some(entry => entry.id === id)) throw new Error('companion: unknown growth entry')
  next.growth = detachDanglingParents(next.growth.filter(entry => entry.id !== id))
}

/**
 * 响应客观记忆变更事件，在锁内重算并持久化受影响的主观洞察与 PersonaTree 节点。
 * @param params - 记忆变更负载、数据库与校验/提交回调。
 * @returns 变更、降权与标待复核的成长条目 ID 集合。
 */
export function executeReconcileMemoryChange(params: {
  readonly db: CompanionCoreDb
  readonly currentRecord: PersonaRecord
  readonly hasPendingCascadePersist: boolean
  readonly impact: MemoryChangeImpact
  readonly maxGrowth: number
  readonly mood: MoodState
  readonly vitals: VitalsState
  readonly exists?: (id: string) => boolean
  readonly signal?: AbortSignal
  readonly assertSnapshot: (record: PersonaRecord, mood: MoodState, vitals: VitalsState, extraMoods: readonly MoodState[]) => void
  readonly onCommitted: (next: PersonaRecord, mutated: boolean) => void
}): Promise<{
  readonly changedIds: readonly GrowthId[]
  readonly demotedIds: readonly GrowthId[]
  readonly flaggedIds: readonly GrowthId[]
}> {
  return reconcilePersonaMemoryChangeDb({
    db: params.db,
    currentRecord: params.currentRecord,
    hasPendingCascadePersist: params.hasPendingCascadePersist,
    impact: params.impact,
    ...pickDefined({ exists: params.exists, signal: params.signal }),
    validateNext: (next) => {
      validatePersonaRecord(next, params.maxGrowth)
      params.assertSnapshot(next, decayMood(params.mood, Date.now()), params.vitals, [createMood(0)])
    },
    onCommitted: params.onCommitted,
  })
}

/**
 * 组合指定月份与日期的模拟身体与心情概览。
 * @param params - 月份、日期、时间、生活/身体存储与心情计算回调。
 * @returns 组合后的模拟身体概览对象。
 */
export function buildBodyOverview(params: {
  readonly month: string
  readonly day: string
  readonly now: number
  readonly life: HomeLifeStore
  readonly body: HomeBodyStore
  readonly settledCanonicalVitals: (now: number) => CanonicalVitals
  readonly settledMoodLabel: (now: number) => string
}): BodyOverview {
  const safeNow = Number.isFinite(params.now) ? params.now : Date.now()
  const schedule = params.life.currentSchedule()
  const settings = params.life.currentSettings()
  const body = params.body.overview(params.month, params.day, params.settledCanonicalVitals(safeNow), schedule, safeNow)
  return {
    ...body,
    moodEnabled: settings.moodEnabled,
    ...pickDefined({ moodLabel: settings.moodEnabled && body.config.enabled ? params.settledMoodLabel(safeNow) : undefined }),
  }
}

/**
 * 推演搭子此刻的模拟日常状态与临期约定。
 * @param params - 会话标识、时刻、生活/身体存储及可选预计算快照。
 * @returns 有界的此刻模拟日常视图。
 */
export function buildAmbientNow(params: {
  readonly sessionId?: string
  readonly now: number
  readonly life: HomeLifeStore
  readonly body: HomeBodyStore
  readonly settledCanonicalVitals: (now: number) => CanonicalVitals
  readonly precomputed?: { readonly life?: AmbientLifeInput | LifeOverview; readonly body?: AmbientBodyInput | BodyOverview }
}): CompanionAmbientNow {
  const safeNow = Number.isFinite(params.now) ? params.now : Date.now()
  const day = currentDay(safeNow)
  const schedule = params.life.currentSchedule()
  const life = params.precomputed?.life ?? params.life.ambientInput(day, safeNow, params.sessionId)
  const body = params.precomputed?.body ?? params.body.cueSummary(day, params.settledCanonicalVitals(safeNow), schedule, safeNow)
  return computeAmbientNow(life, body, safeNow, params.sessionId)
}

/**
 * 推演搭子当前 5 阶段关系成长摘要与共同里程碑。
 * @param params - 时刻、生活/身体存储、跨面指标缓存与可选共享记忆计数。
 * @returns 关系成长摘要对象。
 */
export function buildRelationshipSummary(params: {
  readonly now: number
  readonly life: HomeLifeStore
  readonly body: HomeBodyStore
  readonly crossSurfaceMetrics: ReturnType<typeof createCachedCrossSurfaceMetricsReader>
  readonly sharedMemoryCount?: number
}): CompanionRelationshipSummary {
  const safeNow = Number.isFinite(params.now) ? params.now : Date.now()
  const day = currentDay(safeNow)
  return computeRelationshipSummary({
    body: { config: params.body.configSnapshot(), day },
    life: params.life.relationshipDigest(),
    now: safeNow,
    ...params.crossSurfaceMetrics.read(safeNow),
    ...pickDefined({ sharedMemoryCount: params.sharedMemoryCount }),
  })
}
