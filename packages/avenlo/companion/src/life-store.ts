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
  builtinLifeSource,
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
import { summarizeRelationshipLife, type RelationshipLifeDigest } from './relationship.ts'
import type { AvenloCoreDbPort } from './service-contracts.ts'
import {
  dayEndMs,
  isCompanionLifeVisible,
  isCompanionPromiseVisible,
  isRecord,
  isTimestampMs,
  localDay,
  pickDefined,
  QQ_OWNER_LEGACY_CONVERSATION,
  QQ_OWNER_PROMISE_SOURCE,
} from './shared.ts'
import type { CompanionAmbientPromiseItem, CompanionGenerationKind, CompanionHeroLatestDiary } from './types.ts'
import { shouldSuppressVoiceCommitment } from './voice-commitment.ts'

const LIFE_SETTINGS_KV_KEY = 'life_settings'
const SCHEDULE_KV_KEY = 'schedule'

type LifeSource = {
  sessionId?: string
  turn?: number
  human: boolean
  autonomous?: boolean
  approvedOverwrite?: boolean
  expected?: GenerationExpected
}

function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('companion life: invalid object')
  return value
}
function string(value: unknown): string {
  if (typeof value !== 'string') throw new Error('companion life: invalid string')
  return value
}
function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('companion life: invalid number')
  return value
}
function timestamp(value: unknown): number {
  if (!isTimestampMs(value)) throw new Error('companion life: invalid timestamp')
  return value
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('companion life: invalid array')
  return value
}
function bounded(value: unknown, limit: number, field: string, empty = false): string {
  const result = string(value).trim()
  if ((!empty && result.length === 0) || Array.from(result).length > limit) throw new Error(`companion life: invalid ${field}`)
  return result
}
function boundedExact(value: unknown, limit: number, field: string): string {
  const result = string(value)
  if (Array.from(result).length > limit) throw new Error(`companion life: invalid ${field}`)
  return result
}
function sourceLabel(source: LifeSource): string {
  const candidate: unknown = source
  if (typeof candidate !== 'object' || candidate === null || !('human' in candidate) || typeof candidate.human !== 'boolean') {
    throw new Error('companion life: invalid source')
  }
  if (source.turn !== undefined && (!Number.isSafeInteger(source.turn) || source.turn < 0)) throw new Error('companion life: invalid turn')
  if (source.approvedOverwrite !== undefined && typeof source.approvedOverwrite !== 'boolean') throw new Error('companion life: invalid overwrite approval')
  if (source.autonomous !== undefined && typeof source.autonomous !== 'boolean') throw new Error('companion life: invalid autonomous source')
  if (source.human && source.autonomous === true) throw new Error('companion life: invalid autonomous source')
  if (source.human) return 'owner-ui'
  if (source.autonomous === true) {
    if (source.sessionId === undefined) return 'autonomous'
    if (typeof source.sessionId !== 'string' || !source.sessionId.trim() || Buffer.byteLength(source.sessionId) > 512) {
      throw new Error('companion life: root Session required')
    }
    if (source.sessionId === 'companion-role' || source.sessionId === 'owner-ui') throw new Error('companion life: reserved companion source')
    return source.sessionId.trim()
  }
  if (typeof source.sessionId !== 'string' || !source.sessionId.trim() || Buffer.byteLength(source.sessionId) > 512) {
    throw new Error('companion life: root Session required')
  }
  if (source.sessionId === 'companion-role') throw new Error('companion life: reserved companion source')
  return source.sessionId
}
function isSharedRoleGeneration(source: LifeSource): boolean {
  return !source.human && source.approvedOverwrite === true
}
function generationSource(source: LifeSource, command: LifeCommand): void {
  if (!source.human && source.approvedOverwrite === true && source.expected === undefined) {
    throw new Error('companion life: overwrite requires expected snapshot')
  }
  if (source.expected === undefined) return
  if (source.human || source.approvedOverwrite !== true || !['diary', 'review', 'dayplan', 'schedule'].includes(command.kind)) {
    throw new Error('companion life: invalid generation approval')
  }
}
function checkGenerationExpected(source: LifeSource, actual: GenerationExpected): void {
  if (source.expected !== undefined && !isDeepStrictEqual(structuredClone(actual), source.expected)) {
    throw new Error('companion life: target changed since generation was requested')
  }
}

const OPTIONAL_SETTING_KEYS = new Set([
  'autoScheduleEnabled',
  'autoScheduleSessionId',
  'teachingStyle',
  'proactiveEnabled',
  'proactiveVoiceEnabled',
  'proactiveVoiceHotkey',
  'proactiveDailyMaxTurns',
  'proactiveDailyMaxTokens',
])

function validSettings(settings: LifeSettings): void {
  for (const key of ['moodEnabled', 'diaryEnabled', 'reviewEnabled', 'promiseEnabled', 'scheduleEnabled', 'dayplanEnabled'] as const) {
    if (typeof settings[key] !== 'boolean') throw new Error(`companion life: invalid ${key}`)
  }
  for (const [key, min, max] of [
    ['diaryHour', 0, 23], ['reviewWeeklyDay', 0, 6], ['reviewMonthlyDay', 1, 28],
    ['scheduleEvolveHours', 4, 168], ['dayplanHour', 0, 23],
  ] as const) {
    if (!Number.isInteger(settings[key]) || settings[key] < min || settings[key] > max) {
      throw new Error(`companion life: invalid ${key}`)
    }
  }
  for (const key of ['autoScheduleEnabled', 'proactiveEnabled', 'proactiveVoiceEnabled'] as const) {
    const val: unknown = settings[key]
    if (val !== undefined && typeof val !== 'boolean') throw new Error(`companion life: invalid ${key}`)
  }
  const autoSession: unknown = settings.autoScheduleSessionId
  if (autoSession !== undefined && autoSession !== null) {
    if (
      typeof autoSession !== 'string' || autoSession.trim().length === 0 || autoSession.trim() !== autoSession
      || Buffer.byteLength(autoSession) > 512 || autoSession === 'owner-ui' || autoSession === 'companion-role'
    ) {
      throw new Error('companion life: invalid autoScheduleSessionId')
    }
  }
  const teachingStyle: unknown = settings.teachingStyle
  if (
    teachingStyle !== undefined && teachingStyle !== 'balanced' && teachingStyle !== 'analogy-first'
    && teachingStyle !== 'hands-on-lab' && teachingStyle !== 'concise-direct'
  ) {
    throw new Error('companion life: invalid teachingStyle')
  }
  const hotkey: unknown = settings.proactiveVoiceHotkey
  if (hotkey !== undefined && (typeof hotkey !== 'string' || Array.from(hotkey).length > 64 || /[\x00-\x1f\x7f]/u.test(hotkey))) {
    throw new Error('companion life: invalid proactiveVoiceHotkey')
  }
  for (const [key, max] of [['proactiveDailyMaxTurns', 100], ['proactiveDailyMaxTokens', 500_000]] as const) {
    const val: unknown = settings[key]
    if (val !== undefined && (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > max)) {
      throw new Error(`companion life: invalid ${key}`)
    }
  }
}

function parseSettings(value: unknown): LifeSettings {
  const raw = object(value), defaults = defaultLifeSettings()
  for (const key of Object.keys(defaults)) {
    if (key in raw && raw[key] === undefined) throw new Error('companion life: invalid settings')
  }
  for (const key of OPTIONAL_SETTING_KEYS) {
    if (key in raw && raw[key] === undefined) throw new Error('companion life: invalid settings')
  }
  const result = { ...defaults, ...raw }
  validSettings(result)
  return result
}

function parseReviewMeta(value: unknown): Review['meta'] {
  const result: Review['meta'] = Object.create(null) as Review['meta']
  for (const [key, entry] of Object.entries(object(value))) {
    if (entry === null || typeof entry === 'string' || typeof entry === 'boolean') result[key] = entry
    else if (typeof entry === 'number' && Number.isFinite(entry)) result[key] = entry
    else throw new Error('companion life: invalid review metadata')
  }
  return result
}

function parseVisibility(value: unknown): { visibility?: 'companion-role' } {
  if (value === undefined) return {}
  if (value === 'companion-role') return { visibility: 'companion-role' }
  throw new Error('companion life: invalid visibility')
}

function compareDiaryNewestFirst(a: DiaryEntry, b: DiaryEntry): number {
  return b.date.localeCompare(a.date) || b.createdAt - a.createdAt
}

function summarizeDiarySnippet(rawText: string, maxChars = 120): string {
  const normalized = rawText.replace(/\s+/gu, ' ').trim()
  const chars = Array.from(normalized)
  return chars.length <= maxChars ? normalized : `${chars.slice(0, maxChars).join('')}…`
}

function parseDiaryEntry(value: unknown): DiaryEntry {
  const entry = object(value), date = string(entry.date)
  calendarDate(date)
  return {
    ...entry, id: string(entry.id), date, text: string(entry.text),
    moodLabel: string(entry.moodLabel), source: string(entry.source), createdAt: timestamp(entry.createdAt),
    ...parseVisibility(entry.visibility),
  }
}

function parseReviewEntry(index: string, value: unknown): Review {
  const item = object(value), kind = item.kind, key = string(item.key)
  if (kind !== 'daily' && kind !== 'weekly' && kind !== 'monthly') throw new Error('companion life: invalid review period')
  if (index !== `${kind}:${key}` || !(kind === 'daily' ? /^\d{4}-\d{2}-\d{2}$/ : kind === 'weekly' ? /^\d{4}-W\d{2}$/ : /^\d{4}-\d{2}$/).test(key)) {
    throw new Error('companion life: invalid review key')
  }
  if (kind === 'daily') calendarDate(key)
  return {
    ...item, kind, key, text: string(item.text), createdAt: timestamp(item.createdAt),
    ...parseVisibility(item.visibility), meta: parseReviewMeta(item.meta),
  }
}

function validateBlocks(value: unknown): HomeSchedule['blocks'] {
  return array(value).map((entry) => {
    const block = object(entry), start = number(block.start), end = number(block.end), text = string(block.text)
    if (start < 0 || start >= 24 || end > 24 || end <= start || text.trim().length === 0 || Array.from(text).length > 200) {
      throw new Error('companion life: invalid schedule block')
    }
    return { ...block, start, end, text }
  })
}
function validateSchedule(schedule: HomeSchedule): void {
  if (!Number.isFinite(schedule.wakeHour) || schedule.wakeHour < 0 || schedule.wakeHour >= 24
    || !Number.isFinite(schedule.sleepHour) || schedule.sleepHour < 0 || schedule.sleepHour > 24) {
    throw new Error('companion life: invalid schedule hour')
  }
  if (typeof schedule.note !== 'string' || Array.from(schedule.note).length > 200) throw new Error('companion life: invalid schedule note')
  validateBlocks(schedule.blocks)
  timestamp(schedule.evolvedAt); timestamp(schedule.updatedAt)
}
function parseSourceAndVisibility(raw: Record<string, unknown>): { source?: string; visibility?: 'companion-role' } {
  return {
    ...pickDefined({ source: raw.source === undefined ? undefined : string(raw.source) }),
    ...parseVisibility(raw.visibility),
  }
}
function isCrossSourceOverwrite(
  previous: { readonly source?: string } | undefined,
  source: LifeSource,
  label: string,
  kind: 'schedule' | 'dayplan',
): boolean {
  const crossSource = previous !== undefined && !source.human && previous.source !== label
  if (crossSource && previous.source !== builtinLifeSource && source.approvedOverwrite !== true) {
    throw new Error(`companion life: ${kind} belongs to another source`)
  }
  return crossSource
}
function parseSchedule(value: unknown): HomeSchedule {
  const raw = object(value)
  const result: HomeSchedule = {
    ...raw, wakeHour: number(raw.wakeHour), sleepHour: number(raw.sleepHour), blocks: validateBlocks(raw.blocks),
    note: string(raw.note), evolvedAt: timestamp(raw.evolvedAt), updatedAt: timestamp(raw.updatedAt),
    ...parseSourceAndVisibility(raw),
  }
  validateSchedule(result)
  return result
}
function parseDayPlan(value: unknown, expectedDate: string): DayPlan {
  const raw = object(value), date = string(raw.date)
  calendarDate(date)
  if (date !== expectedDate) throw new Error('companion life: dayplan date mismatch')
  const items = array(raw.items).map((entry) => {
    const item = object(entry)
    return {
      ...item, start: string(item.start), end: string(item.end), activity: string(item.activity),
      location: string(item.location), detail: string(item.detail), with: string(item.with),
    }
  })
  normalizeDayPlanItems(items)
  const changes = array(raw.changes).map((entry) => {
    const change = object(entry)
    return { ...change, at: string(change.at), note: string(change.note) }
  })
  return {
    ...raw, date, dayType: string(raw.dayType), hint: string(raw.hint), generatedAt: string(raw.generatedAt),
    changes, title: string(raw.title), mood: string(raw.mood), items,
    ...parseSourceAndVisibility(raw),
  }
}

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
  hasDiaryForDate(date: string): boolean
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
    const duePromises: CompanionAmbientPromiseItem[] = this.promises
      .filter(item => item.status === 'pending' && (item.dueAt === 0 || item.dueAt <= endOfDayMs) && isCompanionPromiseVisible(item, sessionId))
      .sort((a, b) => (
        (a.dueAt === 0 ? Number.MAX_SAFE_INTEGER : a.dueAt)
        - (b.dueAt === 0 ? Number.MAX_SAFE_INTEGER : b.dueAt)
        || a.createdAt - b.createdAt
      ))
      .slice(0, 2)
      .map(item => ({ id: item.id, text: item.text.slice(0, 80), targetDate: item.dueAt > 0 ? localDay(item.dueAt) : day }))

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

  schedulerSlice(day: string, tomorrowDay: string | null): LifeSchedulerSnapshot {
    const todayPlan = this.plans.get(day)
    const tomorrowPlan = tomorrowDay === null ? undefined : this.plans.get(tomorrowDay)
    return {
      settings: { ...this.settings },
      schedule: {
        wakeHour: this.schedule.wakeHour, sleepHour: this.schedule.sleepHour,
        ...pickDefined({ source: this.schedule.source }), evolvedAt: this.schedule.evolvedAt, updatedAt: this.schedule.updatedAt,
      },
      today: todayPlan === undefined ? null : { date: todayPlan.date, source: todayPlan.source },
      tomorrow: tomorrowPlan === undefined ? null : { date: tomorrowPlan.date, source: tomorrowPlan.source },
      hasDiaryForDate: (targetDate: string) => this.diaryEntries.some(entry => entry.date === targetDate),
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
      this.db.withImmediateTx((_db, prepare) => {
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
          this.diaryEntries = entries.filter(entry => entry.id !== id)
          return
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
        this.reviews = rest
      })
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

  apply(command: LifeCommand, source: LifeSource, signal: AbortSignal): Promise<void> {
    let capturedCommand: LifeCommand, capturedSource: LifeSource
    try { capturedCommand = structuredClone(command); capturedSource = structuredClone(source) }
    catch (error) { return Promise.reject(error instanceof Error ? error : new Error('companion life: cannot copy command', { cause: error })) }
    return this.serialize(() => {
      const cmd = capturedCommand, src = capturedSource
      const label = sourceLabel(src)
      generationSource(src, cmd)
      signal.throwIfAborted()
      let notifyCommitments: Record<string, unknown> | undefined
      this.db.withImmediateTx((_db, prepare) => {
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
            this.settings = next
            break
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
            this.diaryEntries = [entry, ...entries].sort(compareDiaryNewestFirst)
            break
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
            if (current.text !== expectedText
              || (cmd.expectedDate === undefined ? cmd.date !== current.date : cmd.expectedDate !== current.date)
              || (cmd.expectedMoodLabel === undefined
                ? moodLabel !== undefined && current.moodLabel !== '' && moodLabel !== current.moodLabel
                : cmd.expectedMoodLabel !== current.moodLabel)) {
              throw new Error('companion life: diary changed since editing began')
            }
            const updated: DiaryEntry = { ...current, date: cmd.date, text, ...pickDefined({ moodLabel }) }
            signal.throwIfAborted()
            prepare('UPDATE companion_diary SET date = ?, payload_json = ? WHERE id = ?').run(updated.date, JSON.stringify(updated), id)
            this.diaryEntries = entries.map(entry => (entry.id === id ? updated : entry)).sort(compareDiaryNewestFirst)
            break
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
            this.reviews = { ...reviews, [index]: review }
            break
          }
          case 'promise': {
            const text = bounded(cmd.text, 300, 'promise'), dueAt = timestamp(cmd.dueAt ?? 0), conversation = src.human ? '' : label
            const items = readPromisesInTx(prepare)
            if (items.some(item => item.status === 'pending' && item.text === text && item.conversation === conversation && item.source === label)) {
              this.promises = items
              break
            }
            const now = Date.now()
            const item: PromiseItem = {
              id: `p-${randomUUID()}`, text, dueAt, status: 'pending', source: label, conversation,
              createdAt: now, updatedAt: now, doneAt: 0, remindedAt: 0,
            }
            signal.throwIfAborted()
            upsertPromiseInTx(prepare, item)
            this.promises = [...items, item]
            notifyCommitments = { kind: 'promise', action: 'create', id: item.id }
            break
          }
          case 'promise-status':
          case 'promise-remove': {
            const id = bounded(cmd.id, 256, 'promise id')
            let status: 'done' | 'missed' | undefined
            if (cmd.kind === 'promise-status') {
              const requested: unknown = cmd.status
              if (requested !== 'done' && requested !== 'missed') throw new Error('companion life: invalid promise status')
              status = requested
            }
            const items = readPromisesInTx(prepare)
            const current = items.find(item => item.id === id)
            if (current === undefined) throw new Error('companion life: unknown promise')
            if (!src.human && current.conversation !== label) throw new Error('companion life: promise belongs to another Session')
            const now = Date.now()
            signal.throwIfAborted()
            if (status === undefined) {
              prepare("DELETE FROM commitments WHERE id = ? AND kind = 'promise'").run(id)
              insertPromiseTombstoneInTx(prepare, current, now, 'removed', label)
              this.promises = items.filter(item => item.id !== id)
            } else {
              const updated: PromiseItem = {
                ...current, status, doneAt: status === 'done' ? now : current.doneAt, resolvedAt: now, updatedAt: now,
              }
              upsertPromiseInTx(prepare, updated)
              insertPromiseTombstoneInTx(prepare, updated, now, status, label)
              this.promises = items.map(item => (item.id === id ? updated : item))
            }
            notifyCommitments = { kind: 'promise', action: cmd.kind, id }
            break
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
            this.schedule = next
            break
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
            this.plans.set(cmd.date, next)
            break
          }
          default: throw new Error('companion life: unknown command')
        }
      })
      if (notifyCommitments !== undefined) this.db.notifyDomainChanged('commitments', notifyCommitments)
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
      const itemSource = isQqOwnerGlobal
        ? QQ_OWNER_PROMISE_SOURCE
        : (rawSource.length > 0 && rawSource !== 'owner-ui' && rawSource !== 'companion-role' && Buffer.byteLength(rawSource) <= 128
          ? rawSource
          : label)
      const conversation = isQqOwnerGlobal ? '' : label
      const callId = raw.callId !== undefined && raw.callId.trim().length > 0 ? bounded(raw.callId, 128, 'promise callId') : undefined
      const at = optMs(raw.at) ?? Date.now(), utteranceStartedAt = optMs(raw.utteranceStartedAt)
      const callStartedAt = optMs(raw.callStartedAt), dueAt = timestamp(raw.dueAt ?? 0)
      signal.throwIfAborted()
      const created = this.db.withImmediateTx((_db, prepare) => {
        const existing = readPromisesInTx(prepare)
        if (shouldSuppressVoiceCommitment(existing, {
          text,
          at,
          conversation,
          ...pickDefined({ callId, utteranceStartedAt, callStartedAt }),
        })) {
          this.promises = existing
          return undefined
        }
        if (isBlockedByCommitmentTombstone(prepare, {
          text,
          at,
          ...pickDefined({ utteranceStartedAt, callStartedAt }),
        })) {
          this.promises = existing
          return undefined
        }
        const item: PromiseItem = {
          id: `p-${randomUUID()}`, text, dueAt, status: 'pending', source: itemSource, conversation,
          createdAt: at, doneAt: 0, remindedAt: 0, ...pickDefined({ callId }),
        }
        signal.throwIfAborted()
        upsertPromiseInTx(prepare, item, utteranceStartedAt)
        this.promises = [...existing, item]
        return item
      })
      if (created !== undefined) {
        this.db.notifyDomainChanged('commitments', { kind: 'promise', action: 'voice-create', id: created.id })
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
