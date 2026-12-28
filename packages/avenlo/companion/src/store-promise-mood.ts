/** 搭子心情与生理状态原子提交，以及撤销/删除最后已兑现约定后的过期心情原因回退辅助。 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { computeDiscretePetExpressiveState } from './body-action-transition.ts'
import type { HomeBodyStore } from './body-store.ts'
import type { CompanionCoreDb } from './core-db-client.ts'
import type { HomeLifeStore } from './life-store.ts'
import { applyMoodEvent, createMood, decayMood, settleVitals } from './model.ts'
import { pickDefined } from './shared.ts'
import { bounded, commitVitalsRecord, currentDay, readMoodInTx, writeMoodInTx } from './store-persistence.ts'
import type { CompanionRecentPetMoment, MoodChange, MoodDimension, MoodState, VitalsChange, VitalsState } from './types.ts'

/** 承诺首次兑现时写入心情的原因标签与维度增量。 */
export const PROMISE_FULFILLED_MOOD_REASON = '一起兑现了约定'
export const PROMISE_FULFILLED_MOOD_DELTAS = { warmth: 0.08, calm: 0.05 } as const

/** 事务性提交模拟心情变更并校验单域快照字节预算。 */
export function commitMoodRecord(input: {
  readonly db: CompanionCoreDb
  readonly session: SessionId | undefined
  readonly change: MoodChange
  readonly isSessionAttached: (session: SessionId) => boolean
  readonly moodEnabled: () => boolean
  readonly nextEventNumber: (persisted?: number) => number
  readonly assertBudget: (next: MoodState) => void
  readonly signal?: AbortSignal | undefined
  readonly checkLive?: (() => void) | undefined
}): Promise<{ mood: MoodState; eventNo: number }> {
  const { db, session, change, isSessionAttached, moodEnabled, nextEventNumber, assertBudget, signal, checkLive } = input
  signal?.throwIfAborted()
  const result = db.withImmediateTx((_db, prepare) => {
    if (session !== undefined && !isSessionAttached(session)) throw new Error('companion: root Session is not attached')
    if (!moodEnabled()) throw new Error('companion: mood is disabled')
    const current = readMoodInTx(prepare)
    if (current === undefined) throw new Error('companion: mood record disappeared')
    const now = Date.now()
    const next = applyMoodEvent(decayMood(current, now), change, now)
    const eventNo = nextEventNumber(current.lastSource?.eventNo)
    next.lastSource = session === undefined ? null : { sessionId: session, eventNo }
    bounded(next.label, 128, 'mood label'); bounded(next.reason, 256, 'mood reason')
    if (Object.values(change.deltas ?? {}).some(value => !Number.isFinite(value))) throw new Error('companion: invalid mood delta')
    assertBudget(next)
    signal?.throwIfAborted()
    checkLive?.()
    writeMoodInTx(prepare, next, now)
    return { mood: next, eventNo }
  })
  return Promise.resolve(result)
}

/**
 * 事务性清理已过期的特定心情原因（如撤销/删除最后一个已兑现承诺后残留的「一起兑现了约定」）。
 * 仅当当前持久化心情原因与 `staleReason` 精确匹配时才写回，避免误覆写用户或模型之后写入的其他心情状态。
 */
export function clearStaleMoodReasonRecord(input: {
  readonly db: CompanionCoreDb
  readonly staleReason: string
  readonly nextReason: string
  readonly deltas?: Partial<Record<MoodDimension, number>>
  readonly nextEventNumber: (persisted?: number) => number
  readonly assertBudget: (next: MoodState) => void
  readonly signal?: AbortSignal | undefined
}): Promise<{ readonly changed: boolean; readonly mood?: MoodState; readonly eventNo?: number }> {
  const { db, staleReason, nextReason, deltas, nextEventNumber, assertBudget, signal } = input
  signal?.throwIfAborted()
  const result = db.withImmediateTx((_db, prepare) => {
    const current = readMoodInTx(prepare)
    if (current === undefined || current.reason !== staleReason) {
      return { changed: false }
    }
    const now = Date.now()
    const next = applyMoodEvent(
      decayMood(current, now),
      { reason: nextReason, ...pickDefined({ deltas }) },
      now,
    )
    const eventNo = nextEventNumber(current.lastSource?.eventNo)
    next.lastSource = null
    bounded(next.label, 128, 'mood label'); bounded(next.reason, 256, 'mood reason')
    assertBudget(next)
    signal?.throwIfAborted()
    writeMoodInTx(prepare, next, now)
    return { changed: true, mood: next, eventNo }
  })
  return Promise.resolve(result)
}

/** `CompanionStore` 委托执行心情/生理落盘与承诺心情回退所需的宿主回调接口。 */
export interface StoreMoodVitalsHost {
  readonly db: CompanionCoreDb
  readonly life: HomeLifeStore
  readonly body: HomeBodyStore
  readonly isSessionAttached: (session: SessionId) => boolean
  readonly moodEnabled: () => boolean
  readonly getEventNo: () => number
  readonly assertMoodBudget: (next: MoodState) => void
  readonly assertVitalsBudget: (stored: VitalsState, now: number) => void
  readonly applyMoodResult: (mood: MoodState, eventNo: number, suppressRevision: boolean) => void
  readonly applyVitalsResult: (vitals: VitalsState, eventNo: number, suppressRevision: boolean) => void
}

function nextStoreEventNumber(currentEventNo: number, persisted = 0): number {
  const next = Math.max(currentEventNo, persisted) + 1
  if (!Number.isSafeInteger(next)) throw new Error('companion: invalid event number')
  return next
}

/** 执行全局模拟心情原子提交并同步更新内存态与修订号。 */
export async function commitStoreMood(
  host: StoreMoodVitalsHost,
  session: SessionId | undefined,
  change: MoodChange,
  signal?: AbortSignal,
  checkLive?: () => void,
  suppressRevision = false,
): Promise<void> {
  const { mood, eventNo } = await commitMoodRecord({
    db: host.db,
    session,
    change,
    isSessionAttached: host.isSessionAttached,
    moodEnabled: host.moodEnabled,
    nextEventNumber: persisted => nextStoreEventNumber(host.getEventNo(), persisted),
    assertBudget: host.assertMoodBudget,
    signal,
    checkLive,
  })
  host.applyMoodResult(mood, eventNo, suppressRevision)
}

/** 当撤销或删除最后一个已兑现约定时，回退残留的「一起兑现了约定」心情原因与维度增量。 */
export async function clearStoreStalePromiseMoodReason(
  host: StoreMoodVitalsHost,
  signal?: AbortSignal,
): Promise<void> {
  const result = await clearStaleMoodReasonRecord({
    db: host.db,
    staleReason: PROMISE_FULFILLED_MOOD_REASON,
    nextReason: createMood(0).reason,
    deltas: {
      warmth: -PROMISE_FULFILLED_MOOD_DELTAS.warmth,
      calm: -PROMISE_FULFILLED_MOOD_DELTAS.calm,
    },
    nextEventNumber: persisted => nextStoreEventNumber(host.getEventNo(), persisted),
    assertBudget: host.assertMoodBudget,
    signal,
  })
  if (result.changed && result.mood !== undefined && result.eventNo !== undefined) {
    host.applyMoodResult(result.mood, result.eventNo, false)
  }
}

/** 执行全局模拟生理原子提交，并在进食事件生效时联动更新模拟身体存储。 */
export async function commitStoreVitals(
  host: StoreMoodVitalsHost,
  session: SessionId | undefined,
  change: VitalsChange,
  signal?: AbortSignal,
  checkLive?: () => void,
  suppressRevision = false,
): Promise<void> {
  const { vitals, eventNo, meal } = await commitVitalsRecord({
    db: host.db,
    session,
    change,
    isSessionAttached: host.isSessionAttached,
    scheduleAt: () => host.life.currentSchedule(),
    nextEventNumber: persisted => nextStoreEventNumber(host.getEventNo(), persisted),
    assertBudget: host.assertVitalsBudget,
    signal,
    checkLive,
  })
  host.applyVitalsResult(vitals, eventNo, suppressRevision)
  if (meal !== undefined && host.body.enabled()) {
    await host.body.meal(meal.beforeHunger, meal.current, meal.now, host.life.currentSchedule())
  }
}

/** 计算供桌宠互动判定使用的离散表达状态键（心情档位与关系阶段）。 */
export function computeStoreDiscretePetState(params: {
  readonly now: number
  readonly life: HomeLifeStore
  readonly body: HomeBodyStore
  readonly vitals: VitalsState
  readonly mood: MoodState
  readonly moodEnabled: boolean
  readonly settledMoodLabel: string
  readonly recentPetMoment: CompanionRecentPetMoment | undefined
  readonly relStageId: string
}): { readonly moodKey: string; readonly relStageId: string } {
  const day = currentDay(params.now)
  const schedule = params.life.currentSchedule()
  const settledVitals = settleVitals(params.vitals, params.now, schedule)
  const bodyCue = params.body.enabled() ? params.body.cueSummary(day, settledVitals.current, schedule, params.now) : undefined
  return computeDiscretePetExpressiveState({
    moodEnabled: params.moodEnabled,
    settledMood: { label: params.settledMoodLabel, current: { ...params.mood.current } },
    settledVitals,
    bodyCue,
    recentPetMoment: params.recentPetMoment,
    relStageId: params.relStageId,
  })
}
