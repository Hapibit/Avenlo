/** 搭子模拟生活（设置、日记、复盘、作息、日计划、统一因果承诺）的单一权威 SQLite 存储。 */
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { AmbientLifeInput } from './ambient.ts'
import { CompanionCoreDb, openCompanionCoreDb } from './core-db-client.ts'
import type { GenerationExpected } from './generation.ts'
import {
  insertPromiseTombstoneInTx,
  isBlockedByCommitmentTombstone,
  readDayPlanInTx,
  readDayPlansInTx,
  readDiaryEntriesInTx,
  readKvParsed,
  readPromisesInTx,
  readReviewsInTx,
  upsertPromiseInTx,
  writeKvJson,
} from './life-store-sqlite.ts'
import {
  builtinDayPlan,
  builtinSchedule,
  calendarDate,
  defaultLifeSettings,
  defaultSchedule,
  initializationDay,
  nextCalendarDay,
  normalizeDayPlanItems,
  periodKey,
} from './life.ts'
import type { DayPlan, DiaryEntry, HomeSchedule, LifeCommand, LifeHistoryTarget, LifeOverview, LifeSettings, PromiseItem, Review } from './life.ts'
import { inferPromiseDueAt } from './owner-promise-extract.ts'
import { summarizeRelationshipLife, type RelationshipLifeDigest } from './relationship.ts'
import type { AvenloCoreDbPort } from './service-contracts.ts'
import {
  bounded,
  boundedExact,
  checkGenerationExpected,
  compareDiaryNewestFirst,
  generationSource,
  isCrossSourceOverwrite,
  isSharedRoleGeneration,
  object,
  OPTIONAL_SETTING_KEYS,
  parseDayPlan,
  parseDiaryEntry,
  parseReviewEntry,
  parseSchedule,
  parseSettings,
  sourceLabel,
  string,
  summarizeDiarySnippet,
  timestamp,
  validateBlocks,
  validateSchedule,
  validSettings,
  type LifeSource,
} from './life-store-validation.ts'
import {
  DESKTOP_OWNER_PROMISE_SOURCE,
  isCompanionLifeVisible,
  isGlobalOwnerCrossSurfacePromise,
  isGlobalOwnerCrossSurfacePromiseSource,
  localDay,
  pickDefined,
  QQ_OWNER_LEGACY_CONVERSATION,
  QQ_OWNER_PROMISE_SOURCE,
} from './shared.ts'
import type { CompanionAmbientPromiseItem, CompanionGenerationKind, CompanionHeroLatestDiary } from './types.ts'
import { dayEndMs } from './shared.ts'
import { shouldSuppressVoiceCommitment } from './voice-commitment.ts'

const LIFE_SETTINGS_KV_KEY = 'life_settings'
const SCHEDULE_KV_KEY = 'schedule'

/** `HomeLifeStore.overview` 的按需切片筛选选项。 */
export interface LifeOverviewSliceOptions {
  readonly includeHistory?: boolean
  readonly historyLimit?: number
  readonly historyFrom?: string
  readonly historyTo?: string
  readonly includeDiary?: boolean
  readonly diaryLimit?: number
  readonly includeReviews?: boolean
}

/** 自主调度器所需的轻量只读生活检查快照。 */
export interface LifeSchedulerSnapshot {
  readonly settings: LifeSettings
  readonly schedule: Pick<HomeSchedule, 'wakeHour' | 'sleepHour' | 'evolvedAt' | 'updatedAt'> & {
    readonly source?: string | undefined
  }
  readonly today: { readonly date: string; readonly source: string | undefined } | null
  readonly tomorrow: { readonly date: string; readonly source: string | undefined } | null
  /** 最近一次真实互动或主人手动生活活动时间戳（日记、承诺、主人编辑日程）；无记录时为 0。 */
  readonly latestActivityAt?: number | undefined
  hasDiaryForDate(date: string): boolean
  /** 统计指定自然月（`YYYY-MM`）内的真实日记篇数，用于月度回顾准入门控。 */
  countDiariesInMonth?(monthKey: string): number
  hasReview(kind: 'weekly' | 'monthly', key: string): boolean
}

/** 由 `CompanionStore` 持有的单一权威 SQLite 模拟生活存储（含统一因果 `commitments`）。 */
export class HomeLifeStore {
  private pending: Promise<void> = Promise.resolve()

  private constructor(
    private readonly db: CompanionCoreDb,
    private readonly ownsDb: boolean,
    private settings: LifeSettings,
    private diaryEntries: DiaryEntry[],
    private reviews: Record<string, Review>,
    private promises: PromiseItem[],
    private schedule: HomeSchedule,
    private readonly plans: Map<string, DayPlan>,
  ) {}

  /** 打开生活表；仅显式传入 `initializeAt` 时在单事务内补齐首次默认值，否则只读零落盘打开。 */
  static open(
    targetPathOrDb: string | AvenloCoreDbPort | CompanionCoreDb,
    initializeAt?: number,
  ): Promise<HomeLifeStore> {
    const ownsDb = !(targetPathOrDb instanceof CompanionCoreDb)
    const db = openCompanionCoreDb(targetPathOrDb)
    try {
      if (initializeAt !== undefined) {
        const day = initializationDay(initializeAt), tomorrow = nextCalendarDay(day)
        db.withImmediateTx((_db, prepare) => {
          if (readKvParsed(prepare, LIFE_SETTINGS_KV_KEY, parseSettings) !== undefined) return
          if (readKvParsed(prepare, SCHEDULE_KV_KEY, parseSchedule) === undefined) {
            writeKvJson(prepare, SCHEDULE_KV_KEY, builtinSchedule(initializeAt), initializeAt)
          }
          for (const date of [day, tomorrow]) {
            if (readDayPlanInTx(prepare, date, parseDayPlan) === undefined) {
              const plan = builtinDayPlan(date, initializeAt)
              prepare(
                `INSERT INTO companion_dayplans (date, updated_at, payload_json)
                 VALUES (?, ?, ?)
                 ON CONFLICT(date) DO UPDATE SET updated_at = excluded.updated_at, payload_json = excluded.payload_json`,
              ).run(date, initializeAt, JSON.stringify(plan))
            }
          }
          writeKvJson(prepare, LIFE_SETTINGS_KV_KEY, defaultLifeSettings(), initializeAt)
        })
      }
      const loaded = db.withRead((_db, prepare) => ({
        settings: readKvParsed(prepare, LIFE_SETTINGS_KV_KEY, parseSettings),
        diaryEntries: readDiaryEntriesInTx(prepare, parseDiaryEntry),
        reviews: readReviewsInTx(prepare, parseReviewEntry),
        promises: readPromisesInTx(prepare),
        schedule: readKvParsed(prepare, SCHEDULE_KV_KEY, parseSchedule),
        plans: readDayPlansInTx(prepare, parseDayPlan),
      }), {
        settings: undefined,
        diaryEntries: [] as DiaryEntry[],
        reviews: {},
        promises: [] as PromiseItem[],
        schedule: undefined,
        plans: new Map<string, DayPlan>(),
      })
      return Promise.resolve(new HomeLifeStore(
        db,
        ownsDb,
        loaded.settings ?? defaultLifeSettings(),
        loaded.diaryEntries,
        loaded.reviews,
        loaded.promises,
        loaded.schedule ?? defaultSchedule(),
        loaded.plans,
      ))
    } catch (error: unknown) {
      if (ownsDb) db.close()
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /** 从 SQLite 重新加载统一 `commitments` (`kind = 'promise'`) 内存镜像。 */
  refreshPromisesFromDb(): void {
    this.promises = this.db.withRead((_db, prepare) => readPromisesInTx(prepare), this.promises)
  }

  overview(day: string, options?: LifeOverviewSliceOptions): LifeOverview {
    calendarDate(day)
    const tomorrow = day === '9999-12-31' ? null : nextCalendarDay(day)
    let history: DayPlan[] = []
    if (options?.includeHistory !== false) {
      for (const plan of this.plans.values()) {
        if (plan.date >= day) continue
        if (options?.historyFrom !== undefined && plan.date < options.historyFrom) continue
        if (options?.historyTo !== undefined && plan.date > options.historyTo) continue
        history.push(plan)
      }
      history.sort((a, b) => b.date.localeCompare(a.date))
      if (options?.historyLimit !== undefined) {
        const limit = Math.max(0, Math.trunc(options.historyLimit))
        if (history.length > limit) history = history.slice(0, limit)
      }
    }
    let diary: DiaryEntry[] = []
    if (options?.includeDiary !== false) {
      if (options?.diaryLimit === undefined) diary = this.diaryEntries
      else {
        const limit = Math.max(0, Math.trunc(options.diaryLimit))
        diary = limit === 0 ? [] : this.diaryEntries.slice(0, limit)
      }
    }
    const reviews: Review[] = options?.includeReviews === false
      ? []
      : Object.values(this.reviews).sort((a, b) => b.createdAt - a.createdAt)
    return structuredClone({
      settings: this.settings,
      diary,
      reviews,
      promises: this.promises,
      schedule: this.schedule,
      today: this.plans.get(day) ?? null,
      tomorrow: (tomorrow === null ? null : this.plans.get(tomorrow)) ?? null,
      history,
    })
  }

  ambientInput(day: string, now: number, sessionId?: string): AmbientLifeInput {
    calendarDate(day)
    const safeNow = Number.isFinite(now) ? now : Date.now()
    const endOfDayMs = dayEndMs(safeNow)
    let latestDiaryMoodLabel = '', latestDiaryDate = '', latestCreatedAt = -1
    for (const entry of this.diaryEntries) {
      if (!isCompanionLifeVisible(entry.source, entry.visibility, sessionId) || entry.date > day) continue
      if (entry.date > latestDiaryDate || (entry.date === latestDiaryDate && entry.createdAt > latestCreatedAt)) {
        latestDiaryDate = entry.date
        latestDiaryMoodLabel = entry.moodLabel
        latestCreatedAt = entry.createdAt
      }
    }
    const isVisiblePromise = (item: PromiseItem): boolean =>
      item.source === 'owner-ui' || item.conversation === '' || isGlobalOwnerCrossSurfacePromise(item)
      || (sessionId !== undefined && (item.source === sessionId || item.conversation === sessionId))
    const duePromises: CompanionAmbientPromiseItem[] = this.promises
      .filter(item => item.status === 'pending' && (item.dueAt === 0 || item.dueAt <= endOfDayMs) && isVisiblePromise(item))
      .sort((a, b) => (a.dueAt > 0 ? 0 : 1) - (b.dueAt > 0 ? 0 : 1) || a.dueAt - b.dueAt || a.createdAt - b.createdAt)
      .slice(0, 2)
      .map(item => ({
        id: item.id,
        text: item.text.slice(0, 80),
        dueAt: item.dueAt,
        ...pickDefined({ targetDate: item.dueAt > 0 ? localDay(item.dueAt) : undefined }),
      }))

    const rawToday = this.plans.get(day) ?? null
    const todayPlan = rawToday !== null && isCompanionLifeVisible(rawToday.source, rawToday.visibility, sessionId) ? rawToday : null
    let history: readonly DayPlan[] | undefined
    if (todayPlan === null && this.plans.size > 0) {
      const prior: DayPlan[] = []
      for (const candidate of this.plans.values()) {
        if (candidate.date < day && isCompanionLifeVisible(candidate.source, candidate.visibility, sessionId)) prior.push(candidate)
      }
      if (prior.length > 0) {
        prior.sort((a, b) => b.date.localeCompare(a.date))
        history = prior.slice(0, 7)
      }
    }
    return { today: todayPlan, ...(history === undefined ? {} : { history }), schedule: this.schedule, latestDiaryMoodLabel, duePromises }
  }

  relationshipDigest(): RelationshipLifeDigest {
    return summarizeRelationshipLife({ diary: this.diaryEntries, promises: this.promises, reviews: this.reviews })
  }

  /** 只读检查当前是否仍存在任意已兑现（`status === 'done'`）承诺。 */
  hasFulfilledPromise(): boolean {
    return this.promises.some(item => item.status === 'done')
  }

  schedulerSlice(day: string, tomorrowDay: string | null): LifeSchedulerSnapshot {
    const todayPlan = this.plans.get(day)
    const tomorrowPlan = tomorrowDay === null ? undefined : this.plans.get(tomorrowDay)
    let latestActivityAt = 0
    for (const entry of this.diaryEntries) {
      if (Number.isFinite(entry.createdAt) && entry.createdAt > latestActivityAt) {
        latestActivityAt = entry.createdAt
      }
    }
    for (const item of this.promises) {
      const ts = item.updatedAt ?? item.createdAt
      if (Number.isFinite(ts) && ts > latestActivityAt) {
        latestActivityAt = ts
      }
    }
    for (const plan of this.plans.values()) {
      if (plan.source !== 'owner-ui') continue
      const parsed = Date.parse(plan.generatedAt)
      if (Number.isFinite(parsed) && parsed > latestActivityAt) {
        latestActivityAt = parsed
      }
    }
    return {
      settings: { ...this.settings },
      schedule: {
        wakeHour: this.schedule.wakeHour, sleepHour: this.schedule.sleepHour,
        ...pickDefined({ source: this.schedule.source }), evolvedAt: this.schedule.evolvedAt, updatedAt: this.schedule.updatedAt,
      },
      today: todayPlan === undefined ? null : { date: todayPlan.date, source: todayPlan.source },
      tomorrow: tomorrowPlan === undefined ? null : { date: tomorrowPlan.date, source: tomorrowPlan.source },
      latestActivityAt,
      hasDiaryForDate: (targetDate: string) => this.diaryEntries.some(entry => entry.date === targetDate),
      countDiariesInMonth: (monthKey: string) => {
        const prefix = `${monthKey}-`
        let count = 0
        for (const entry of this.diaryEntries) {
          if (entry.date.startsWith(prefix)) count += 1
        }
        return count
      },
      hasReview: (kind: 'weekly' | 'monthly', key: string) => this.reviews[`${kind}:${key}`] !== undefined,
    }
  }

  hasDiaryEntry(id: string, date: string): boolean {
    return this.diaryEntries.some(entry => entry.id === id && entry.date === date)
  }

  /** 只读返回最新一篇日记摘要与日记总数（零历史克隆，供首屏英雄快照与调度状态使用）。 */
  latestDiarySummary(): { readonly latestDiary?: CompanionHeroLatestDiary; readonly diaryCount: number } {
    const diaryCount = this.diaryEntries.length
    const newest = this.diaryEntries[0]
    if (newest === undefined) return { diaryCount }
    return {
      diaryCount,
      latestDiary: {
        id: newest.id,
        date: newest.date,
        moodLabel: newest.moodLabel,
        snippet: summarizeDiarySnippet(newest.text),
        createdAt: newest.createdAt,
      },
    }
  }

  targetExpected(kind: CompanionGenerationKind, date: string): GenerationExpected {
    switch (kind) {
      case 'diary': return structuredClone({ kind: 'diary', date, entries: this.diaryEntries.filter(entry => entry.date === date) })
      case 'daily':
      case 'weekly':
      case 'monthly': {
        const key = periodKey(kind, date)
        return structuredClone({ kind: 'review', period: kind, key, value: this.reviews[`${kind}:${key}`] ?? null })
      }
      case 'dayplan':
      case 'tomorrow': return structuredClone({ kind: 'dayplan', date, value: this.plans.get(date) ?? null })
      case 'schedule': return structuredClone({ kind: 'schedule', value: this.schedule })
      default: throw new Error('companion: 未知的角色生成类型。')
    }
  }

  moodEnabled(): boolean { return this.settings.moodEnabled }
  currentSchedule(): HomeSchedule { return this.schedule }
  currentSettings(): LifeSettings { return this.settings }

  removeHistory(target: LifeHistoryTarget, signal: AbortSignal): Promise<void> {
    const captured = structuredClone(target)
    return this.serialize(() => {
      signal.throwIfAborted()
      const committed = this.db.withImmediateTx((_db, prepare) => {
        if (captured.kind === 'diary') {
          const { id, date, text, moodLabel, createdAt } = captured.entry
          const entries = readDiaryEntriesInTx(prepare, parseDiaryEntry)
          const current = entries.find(entry => entry.id === id)
          if (current === undefined || current.date !== date || current.text !== text
            || current.moodLabel !== moodLabel || current.createdAt !== createdAt) {
            throw new Error('companion life: diary changed since preview')
          }
          signal.throwIfAborted()
          prepare('DELETE FROM companion_diary WHERE id = ?').run(id)
          return { kind: 'diary' as const, diaryEntries: entries.filter(entry => entry.id !== id) }
        }
        const { kind, key, text, createdAt } = captured.entry
        const index = `${kind}:${key}`
        const reviews = readReviewsInTx(prepare, parseReviewEntry)
        const current = reviews[index]
        if (current === undefined || current.text !== text || current.createdAt !== createdAt) {
          throw new Error('companion life: review changed since preview')
        }
        signal.throwIfAborted()
        prepare('DELETE FROM companion_reviews WHERE period_key = ?').run(index)
        const { [index]: _removed, ...rest } = reviews
        return { kind: 'review' as const, reviews: rest }
      })
      if (committed.kind === 'diary') this.diaryEntries = committed.diaryEntries
      else this.reviews = committed.reviews
    }, signal)
  }

  async readDayPlan(date: string, signal: AbortSignal): Promise<DayPlan | null> {
    calendarDate(date)
    await this.pending
    signal.throwIfAborted()
    const value = this.db.withRead((_db, prepare) => readDayPlanInTx(prepare, date, parseDayPlan), undefined)
    signal.throwIfAborted()
    return structuredClone(value ?? null)
  }

  private serialize<T>(operation: () => Promise<T> | T, signal: AbortSignal): Promise<T> {
    const task = this.pending.then(() => { signal.throwIfAborted(); return operation() })
    this.pending = task.then(() => {}, () => {})
    return task
  }

  apply(command: LifeCommand, source: LifeSource, signal: AbortSignal): Promise<{
    readonly previousPromiseStatus?: PromiseItem['status']
    readonly fulfilledPromise?: { readonly id: string; readonly source: string; readonly text: string; readonly settledAt: number }
  }> {
    let capturedCommand: LifeCommand, capturedSource: LifeSource
    try { capturedCommand = structuredClone(command); capturedSource = structuredClone(source) }
    catch (error) { return Promise.reject(error instanceof Error ? error : new Error('companion life: cannot copy command', { cause: error })) }
    return this.serialize(() => {
      const cmd = capturedCommand, src = capturedSource
      const label = sourceLabel(src)
      generationSource(src, cmd)
      signal.throwIfAborted()
      const txOutcome = this.db.withImmediateTx((_db, prepare) => {
        switch (cmd.kind) {
          case 'settings': {
            const patch = object(cmd.settings), allowed = defaultLifeSettings()
            for (const key of Object.keys(patch)) {
              if (!Object.hasOwn(allowed, key) && !OPTIONAL_SETTING_KEYS.has(key)) throw new Error('companion life: unknown setting')
              if (OPTIONAL_SETTING_KEYS.has(key) && patch[key] === undefined) throw new Error(`companion life: invalid ${key}`)
            }
            validSettings({ ...allowed, ...patch })
            const previous = readKvParsed(prepare, LIFE_SETTINGS_KV_KEY, parseSettings)
            const next = { ...(previous ?? allowed), ...patch }
            validSettings(next)
            signal.throwIfAborted()
            writeKvJson(prepare, LIFE_SETTINGS_KV_KEY, next)
            return { mirror: { kind: 'settings' as const, settings: next } }
          }
          case 'diary': {
            calendarDate(cmd.date)
            const text = bounded(cmd.text, 2000, 'diary'), moodLabel = bounded(cmd.moodLabel ?? '', 128, 'mood label', true)
            const entries = readDiaryEntriesInTx(prepare, parseDiaryEntry)
            checkGenerationExpected(src, { kind: 'diary', date: cmd.date, entries: entries.filter(entry => entry.date === cmd.date) })
            const entry: DiaryEntry = {
              id: `d-${randomUUID()}`, date: cmd.date, text, moodLabel, source: label, createdAt: Date.now(),
              ...pickDefined({ visibility: isSharedRoleGeneration(src) ? ('companion-role' as const) : undefined }),
            }
            signal.throwIfAborted()
            prepare('INSERT INTO companion_diary (id, date, created_at, payload_json) VALUES (?, ?, ?, ?)').run(
              entry.id, entry.date, entry.createdAt, JSON.stringify(entry),
            )
            return { mirror: { kind: 'diary' as const, diaryEntries: [entry, ...entries].sort(compareDiaryNewestFirst) } }
          }
          case 'diary-edit': {
            const id = bounded(cmd.id, 256, 'diary id'), expectedText = string(cmd.expectedText)
            calendarDate(cmd.date)
            const text = bounded(cmd.text, 2000, 'diary')
            const moodLabel = cmd.moodLabel === undefined ? undefined : bounded(cmd.moodLabel, 128, 'mood label', true)
            const entries = readDiaryEntriesInTx(prepare, parseDiaryEntry)
            const current = entries.find(entry => entry.id === id)
            if (current === undefined) throw new Error('companion life: unknown diary entry')
            if (!src.human && current.source !== label) throw new Error('companion life: diary belongs to another source')
            if (cmd.expectedDate === undefined && cmd.date !== current.date) {
              throw new Error('companion life: diary-edit changing date requires expectedDate')
            }
            if (cmd.expectedMoodLabel === undefined && moodLabel !== undefined && current.moodLabel !== '' && moodLabel !== current.moodLabel) {
              throw new Error('companion life: diary-edit changing moodLabel requires expectedMoodLabel')
            }
            if (current.text !== expectedText
              || (cmd.expectedDate !== undefined && cmd.expectedDate !== current.date)
              || (cmd.expectedMoodLabel !== undefined && cmd.expectedMoodLabel !== current.moodLabel)) {
              throw new Error('companion life: diary changed since editing began')
            }
            const updated: DiaryEntry = { ...current, date: cmd.date, text, ...pickDefined({ moodLabel }) }
            signal.throwIfAborted()
            prepare('UPDATE companion_diary SET date = ?, payload_json = ? WHERE id = ?').run(updated.date, JSON.stringify(updated), id)
            return {
              mirror: {
                kind: 'diary' as const,
                diaryEntries: entries.map(entry => (entry.id === id ? updated : entry)).sort(compareDiaryNewestFirst),
              },
            }
          }
          case 'review': {
            const key = periodKey(cmd.period, cmd.date), text = bounded(cmd.text, 4000, 'review')
            const entries = readDiaryEntriesInTx(prepare, parseDiaryEntry)
            const reviews = readReviewsInTx(prepare, parseReviewEntry)
            const index = `${cmd.period}:${key}`, old = reviews[index]
            checkGenerationExpected(src, { kind: 'review', period: cmd.period, key, value: old ?? null })
            const crossSource = !src.human && old !== undefined && old.meta.source !== label
            if (crossSource && src.approvedOverwrite !== true) throw new Error('companion life: review belongs to another source')
            const base = crossSource ? undefined : old
            const count = entries.filter(entry => (src.human || entry.source === label) && periodKey(cmd.period, entry.date) === key).length
            const meta = { ...(base?.meta ?? {}), count, source: label, ...pickDefined({ turn: src.turn }) }
            const review: Review = {
              ...(base ?? {}), kind: cmd.period, key, text, createdAt: Date.now(), meta,
              ...pickDefined({ visibility: isSharedRoleGeneration(src) ? ('companion-role' as const) : undefined }),
            }
            if (!isSharedRoleGeneration(src)) delete review.visibility
            signal.throwIfAborted()
            prepare(
              `INSERT INTO companion_reviews (period_key, payload_json) VALUES (?, ?)
               ON CONFLICT(period_key) DO UPDATE SET payload_json = excluded.payload_json`,
            ).run(index, JSON.stringify(review))
            return { mirror: { kind: 'reviews' as const, reviews: { ...reviews, [index]: review } } }
          }
          case 'promise': {
            const text = bounded(cmd.text, 300, 'promise'), dueAt = timestamp(cmd.dueAt ?? 0)
            const isGlobalNonIsolatedAi = !src.human && src.verifiedNonIsolatedRoot === true && src.isolatedRoot !== true
            const itemSource = isGlobalNonIsolatedAi ? DESKTOP_OWNER_PROMISE_SOURCE : label
            const conversation = (src.human || isGlobalNonIsolatedAi) ? '' : label
            const items = readPromisesInTx(prepare)
            if (items.some(item => (
              item.status === 'pending'
              && item.text === text
              && item.conversation === conversation
              && (conversation === '' ? (item.source === itemSource || isGlobalOwnerCrossSurfacePromise(item)) : item.source === itemSource)
            ))) {
              return { mirror: { kind: 'promises' as const, promises: items } }
            }
            const now = Date.now()
            const item: PromiseItem = {
              id: `p-${randomUUID()}`, text, dueAt, status: 'pending', source: itemSource, conversation,
              createdAt: now, updatedAt: now, doneAt: 0, remindedAt: 0,
            }
            signal.throwIfAborted()
            upsertPromiseInTx(prepare, item)
            return {
              mirror: { kind: 'promises' as const, promises: [...items, item] },
              notifyCommitments: { kind: 'promise', action: 'create', id: item.id },
            }
          }
          case 'promise-status':
          case 'promise-remove': {
            if (!src.human) {
              throw new Error('companion life: 承诺的完成状态只能由用户在界面点击确认，AI 仅负责记录与提醒')
            }
            const id = bounded(cmd.id, 256, 'promise id')
            let status: PromiseItem['status'] | undefined
            if (cmd.kind === 'promise-status') {
              const requested: unknown = cmd.status
              if (requested !== 'done' && requested !== 'missed' && requested !== 'pending') {
                throw new Error('companion life: invalid promise status')
              }
              status = requested
            }
            const items = readPromisesInTx(prepare)
            const current = items.find(item => item.id === id)
            if (current === undefined) throw new Error('companion life: unknown promise')
            const prevStatus = current.status
            const now = Date.now()
            signal.throwIfAborted()
            if (status === undefined) {
              prepare("DELETE FROM commitments WHERE id = ? AND kind = 'promise'").run(id)
              insertPromiseTombstoneInTx(prepare, current, now, 'removed', label)
              return {
                mirror: { kind: 'promises' as const, promises: items.filter(item => item.id !== id) },
                notifyCommitments: { kind: 'promise', action: cmd.kind, id },
                previousPromiseStatus: prevStatus,
              }
            }
            if (status === 'pending') {
              const { resolvedAt: _clearedResolvedAt, ...restCurrent } = current
              const updated: PromiseItem = { ...restCurrent, status: 'pending', doneAt: 0, updatedAt: now }
              upsertPromiseInTx(prepare, updated)
              prepare('DELETE FROM commitment_tombstones WHERE commitment_id = ?').run(id)
              return {
                mirror: { kind: 'promises' as const, promises: items.map(item => (item.id === id ? updated : item)) },
                notifyCommitments: { kind: 'promise', action: cmd.kind, id },
                previousPromiseStatus: prevStatus,
              }
            }
            const updated: PromiseItem = { ...current, status, doneAt: status === 'done' ? now : current.doneAt, resolvedAt: now, updatedAt: now }
            upsertPromiseInTx(prepare, updated)
            insertPromiseTombstoneInTx(prepare, updated, now, status, label)
            const fulfilled = status === 'done' && prevStatus !== 'done'
              ? { id: updated.id, source: updated.source, text: updated.text, settledAt: now }
              : undefined
            return {
              mirror: { kind: 'promises' as const, promises: items.map(item => (item.id === id ? updated : item)) },
              notifyCommitments: { kind: 'promise', action: cmd.kind, id },
              previousPromiseStatus: prevStatus,
              fulfilledPromise: fulfilled,
            }
          }
          case 'schedule': {
            const note = bounded(cmd.note, 200, 'schedule note', true)
            const blocks = cmd.blocks === undefined ? undefined : validateBlocks(cmd.blocks)
            validateSchedule({ ...defaultSchedule(), wakeHour: cmd.wakeHour, sleepHour: cmd.sleepHour, note, ...pickDefined({ blocks }) })
            const previous = readKvParsed(prepare, SCHEDULE_KV_KEY, parseSchedule)
            checkGenerationExpected(src, { kind: 'schedule', value: previous ?? defaultSchedule() })
            const prevBlocks = (previous ?? defaultSchedule()).blocks
            if (cmd.expectedBlocks !== undefined && (!src.human || !isDeepStrictEqual(cmd.expectedBlocks, prevBlocks))) {
              throw new Error('companion life: schedule blocks changed since editing began')
            }
            const crossSource = isCrossSourceOverwrite(previous, src, label, 'schedule')
            const base = crossSource ? { ...defaultSchedule(), blocks: [] } : (previous ?? defaultSchedule())
            const now = Date.now()
            const next: HomeSchedule = {
              ...base, wakeHour: cmd.wakeHour, sleepHour: cmd.sleepHour, note,
              ...pickDefined({
                blocks,
                evolvedAt: src.human ? undefined : now,
                visibility: isSharedRoleGeneration(src) ? ('companion-role' as const) : undefined,
              }),
              updatedAt: now, source: label,
            }
            if (!isSharedRoleGeneration(src)) delete next.visibility
            validateSchedule(next)
            signal.throwIfAborted()
            writeKvJson(prepare, SCHEDULE_KV_KEY, next, now)
            return { mirror: { kind: 'schedule' as const, schedule: next } }
          }
          case 'dayplan': {
            calendarDate(cmd.date)
            const title = bounded(cmd.title, 80, 'dayplan title', true), mood = bounded(cmd.mood, 40, 'dayplan mood', true)
            const dayType = cmd.dayType === undefined ? undefined : boundedExact(cmd.dayType, 80, 'dayplan type')
            const hint = cmd.hint === undefined ? undefined : boundedExact(cmd.hint, 2000, 'dayplan hint')
            const items = normalizeDayPlanItems(cmd.items)
            const previous = readDayPlanInTx(prepare, cmd.date, parseDayPlan)
            checkGenerationExpected(src, { kind: 'dayplan', date: cmd.date, value: previous ?? null })
            if (src.human && !isDeepStrictEqual(structuredClone(previous ?? null), cmd.expected ?? null)) {
              throw new Error('companion life: dayplan changed since editing began')
            }
            const crossSource = isCrossSourceOverwrite(previous, src, label, 'dayplan')
            const base = crossSource ? { date: cmd.date, dayType: '', hint: '', changes: [] } : (previous ?? { date: cmd.date, dayType: '', hint: '', changes: [] })
            const now = Date.now()
            const next: DayPlan = {
              ...base, date: cmd.date, generatedAt: new Date(now).toISOString(), title, mood, items, source: label,
              ...pickDefined({
                dayType, hint,
                visibility: isSharedRoleGeneration(src) ? ('companion-role' as const) : undefined,
              }),
            }
            if (!isSharedRoleGeneration(src)) delete next.visibility
            signal.throwIfAborted()
            prepare(
              `INSERT INTO companion_dayplans (date, updated_at, payload_json) VALUES (?, ?, ?)
               ON CONFLICT(date) DO UPDATE SET updated_at = excluded.updated_at, payload_json = excluded.payload_json`,
            ).run(cmd.date, now, JSON.stringify(next))
            return { mirror: { kind: 'dayplan' as const, date: cmd.date, plan: next } }
          }
          default: throw new Error('companion life: unknown command')
        }
      })
      switch (txOutcome.mirror.kind) {
        case 'settings': this.settings = txOutcome.mirror.settings; break
        case 'diary': this.diaryEntries = txOutcome.mirror.diaryEntries; break
        case 'reviews': this.reviews = txOutcome.mirror.reviews; break
        case 'promises': this.promises = txOutcome.mirror.promises; break
        case 'schedule': this.schedule = txOutcome.mirror.schedule; break
        case 'dayplan': this.plans.set(txOutcome.mirror.date, txOutcome.mirror.plan); break
      }
      if (txOutcome.notifyCommitments !== undefined) this.db.notifyDomainChanged('commitments', txOutcome.notifyCommitments)
      return pickDefined({
        previousPromiseStatus: txOutcome.previousPromiseStatus,
        fulfilledPromise: txOutcome.fulfilledPromise,
      })
    }, signal)
  }

  /** 在单一 `withImmediateTx` 中检查 `commitments` 与 `commitment_tombstones` 因果水位线并幂等落盘语音承诺。 */
  recordVoicePromise(
    input: {
      readonly text: string
      readonly sessionId: string
      readonly source?: string
      readonly callId?: string
      readonly at?: number
      readonly utteranceStartedAt?: number
      readonly callStartedAt?: number
      readonly dueAt?: number
    },
    signal: AbortSignal,
  ): Promise<boolean> {
    const raw = { ...input }
    const optMs = (v?: number): number | undefined => (v !== undefined && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : undefined)
    return this.serialize(() => {
      const text = bounded(raw.text, 300, 'promise'), label = sourceLabel({ human: false, sessionId: raw.sessionId })
      const rawSource = typeof raw.source === 'string' ? raw.source.trim() : ''
      const isQqOwnerGlobal = rawSource === QQ_OWNER_PROMISE_SOURCE || label === QQ_OWNER_LEGACY_CONVERSATION
      const isCrossSurfaceOwnerGlobal = isQqOwnerGlobal || isGlobalOwnerCrossSurfacePromiseSource(rawSource)
      const itemSource = isQqOwnerGlobal
        ? QQ_OWNER_PROMISE_SOURCE
        : (rawSource.length > 0 && rawSource !== 'owner-ui' && rawSource !== 'companion-role' && Buffer.byteLength(rawSource) <= 128
          ? rawSource
          : label)
      const conversation = isCrossSurfaceOwnerGlobal ? '' : label
      const callId = raw.callId !== undefined && raw.callId.trim().length > 0 ? bounded(raw.callId, 128, 'promise callId') : undefined
      const at = optMs(raw.at) ?? Date.now(), utteranceStartedAt = optMs(raw.utteranceStartedAt)
      const callStartedAt = optMs(raw.callStartedAt)
      const dueAt = raw.dueAt === undefined ? inferPromiseDueAt(text, at) : timestamp(raw.dueAt)
      signal.throwIfAborted()
      const txResult = this.db.withImmediateTx((_db, prepare) => {
        const existing = readPromisesInTx(prepare)
        if (shouldSuppressVoiceCommitment(existing, {
          text,
          at,
          conversation,
          ...pickDefined({ callId, utteranceStartedAt, callStartedAt }),
        })) {
          return { created: undefined as PromiseItem | undefined, nextPromises: existing }
        }
        if (isBlockedByCommitmentTombstone(prepare, {
          text,
          at,
          ...pickDefined({ utteranceStartedAt, callStartedAt }),
        })) {
          return { created: undefined as PromiseItem | undefined, nextPromises: existing }
        }
        const item: PromiseItem = {
          id: `p-${randomUUID()}`, text, dueAt, status: 'pending', source: itemSource, conversation,
          createdAt: at, doneAt: 0, remindedAt: 0, ...pickDefined({ callId }),
        }
        signal.throwIfAborted()
        upsertPromiseInTx(prepare, item, utteranceStartedAt)
        return { created: item, nextPromises: [...existing, item] }
      })
      this.promises = txResult.nextPromises
      if (txResult.created !== undefined) {
        this.db.notifyDomainChanged('commitments', { kind: 'promise', action: 'voice-create', id: txResult.created.id })
        return true
      }
      return false
    }, signal)
  }

  idle(): Promise<void> { return this.pending }

  dispose(): void {
    if (this.ownsDb) this.db.close()
  }
}
