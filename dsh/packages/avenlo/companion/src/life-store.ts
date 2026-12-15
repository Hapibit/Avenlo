/** 原件生活文件的单实例拥有者；默认只读打开，显式初始化及写入在锁内原子提交。 */
import { mkdir, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readTextStatCached, writeUtf8IfChanged } from './json-io-cache.ts'
import { withCompanionFileLock } from './storage-locks.ts'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { builtinDayPlan, builtinLifeSource, builtinSchedule, calendarDate, defaultLifeSettings, defaultSchedule, initializationDay, nextCalendarDay, normalizeDayPlanItems, periodKey } from './life.ts'
import type { DayPlan, DiaryEntry, HomeSchedule, LifeCommand, LifeHistoryTarget, LifeOverview, LifeSettings, PromiseItem, Review } from './life.ts'
import type { AmbientLifeInput } from './ambient.ts'
import { summarizeRelationshipLife, type RelationshipLifeDigest } from './relationship.ts'
import type { GenerationExpected } from './generation.ts'
import type { CompanionAmbientPromiseItem, CompanionGenerationKind } from './types.ts'

type DiaryDocument = { version: 1; entries: DiaryEntry[]; reviews: Record<string, Review> } & Record<string, unknown>
type PromiseDocument = { version: 1; items: PromiseItem[] } & Record<string, unknown>
type LifeSource = {
  sessionId?: string
  turn?: number
  human: boolean
  autonomous?: boolean
  approvedOverwrite?: boolean
  expected?: GenerationExpected
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('companion life: invalid object')
  return value as Record<string, unknown>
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
  const result = number(value)
  if (result < 0 || !Number.isFinite(new Date(result).getTime())) throw new Error('companion life: invalid timestamp')
  return result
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
  if (typeof source.sessionId !== 'string' || !source.sessionId.trim() || Buffer.byteLength(source.sessionId) > 512) throw new Error('companion life: root Session required')
  if (source.sessionId === 'companion-role') throw new Error('companion life: reserved companion source')
  return source.sessionId
}
function isSharedRoleGeneration(source: LifeSource): boolean {
  return !source.human && source.approvedOverwrite === true
}
function generationSource(source: LifeSource, command: LifeCommand): void {
  if (!source.human && source.approvedOverwrite === true && source.expected === undefined) throw new Error('companion life: overwrite requires expected snapshot')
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
  for (const key of [
    'moodEnabled', 'diaryEnabled', 'reviewEnabled', 'promiseEnabled', 'scheduleEnabled', 'dayplanEnabled',
  ] as const) {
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
  const autoEnabled: unknown = settings.autoScheduleEnabled
  if (autoEnabled !== undefined && typeof autoEnabled !== 'boolean') {
    throw new Error('companion life: invalid autoScheduleEnabled')
  }
  const autoSession: unknown = settings.autoScheduleSessionId
  if (autoSession !== undefined && autoSession !== null) {
    if (
      typeof autoSession !== 'string'
      || autoSession.trim().length === 0
      || autoSession.trim() !== autoSession
      || Buffer.byteLength(autoSession) > 512
      || autoSession === 'owner-ui'
      || autoSession === 'companion-role'
    ) {
      throw new Error('companion life: invalid autoScheduleSessionId')
    }
  }
  const teachingStyle: unknown = settings.teachingStyle
  if (
    teachingStyle !== undefined
    && teachingStyle !== 'balanced'
    && teachingStyle !== 'analogy-first'
    && teachingStyle !== 'hands-on-lab'
    && teachingStyle !== 'concise-direct'
  ) {
    throw new Error('companion life: invalid teachingStyle')
  }
  const proactiveEnabled: unknown = settings.proactiveEnabled
  if (proactiveEnabled !== undefined && typeof proactiveEnabled !== 'boolean') {
    throw new Error('companion life: invalid proactiveEnabled')
  }
  const proactiveVoiceEnabled: unknown = settings.proactiveVoiceEnabled
  if (proactiveVoiceEnabled !== undefined && typeof proactiveVoiceEnabled !== 'boolean') {
    throw new Error('companion life: invalid proactiveVoiceEnabled')
  }
  const proactiveVoiceHotkey: unknown = settings.proactiveVoiceHotkey
  if (
    proactiveVoiceHotkey !== undefined
    && (typeof proactiveVoiceHotkey !== 'string'
      || Array.from(proactiveVoiceHotkey).length > 64
      || /[\x00-\x1f\x7f]/u.test(proactiveVoiceHotkey))
  ) {
    throw new Error('companion life: invalid proactiveVoiceHotkey')
  }
  const proactiveDailyMaxTurns: unknown = settings.proactiveDailyMaxTurns
  if (
    proactiveDailyMaxTurns !== undefined
    && (typeof proactiveDailyMaxTurns !== 'number'
      || !Number.isInteger(proactiveDailyMaxTurns)
      || proactiveDailyMaxTurns < 0
      || proactiveDailyMaxTurns > 100)
  ) {
    throw new Error('companion life: invalid proactiveDailyMaxTurns')
  }
  const proactiveDailyMaxTokens: unknown = settings.proactiveDailyMaxTokens
  if (
    proactiveDailyMaxTokens !== undefined
    && (typeof proactiveDailyMaxTokens !== 'number'
      || !Number.isInteger(proactiveDailyMaxTokens)
      || proactiveDailyMaxTokens < 0
      || proactiveDailyMaxTokens > 500_000)
  ) {
    throw new Error('companion life: invalid proactiveDailyMaxTokens')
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
function parseDiary(value: unknown): DiaryDocument {
  const raw = object(value)
  if (raw.version !== 1) throw new Error('companion life: unsupported diary version')
  const entries = array(raw.entries).map((value) => {
    const entry = object(value), date = string(entry.date)
    calendarDate(date)
    return {
      ...entry, id: string(entry.id), date, text: string(entry.text),
      moodLabel: string(entry.moodLabel), source: string(entry.source), createdAt: timestamp(entry.createdAt),
      ...parseVisibility(entry.visibility),
    }
  })
  const reviews: Record<string, Review> = {}
  for (const [index, value] of Object.entries(object(raw.reviews))) {
    const item = object(value), kind = item.kind, key = string(item.key)
    if (kind !== 'daily' && kind !== 'weekly' && kind !== 'monthly') throw new Error('companion life: invalid review period')
    if (index !== `${kind}:${key}` || !(kind === 'daily' ? /^\d{4}-\d{2}-\d{2}$/ : kind === 'weekly' ? /^\d{4}-W\d{2}$/ : /^\d{4}-\d{2}$/).test(key)) throw new Error('companion life: invalid review key')
    if (kind === 'daily') calendarDate(key)
    reviews[index] = {
      ...item, kind, key, text: string(item.text), createdAt: timestamp(item.createdAt),
      ...parseVisibility(item.visibility), meta: parseReviewMeta(item.meta),
    }
  }
  return { ...raw, version: 1, entries, reviews }
}
function parsePromises(value: unknown): PromiseDocument {
  const raw = object(value)
  if (raw.version !== 1) throw new Error('companion life: unsupported promise version')
  const items = array(raw.items).map((value): PromiseDocument['items'][number] => {
    const item = object(value), status = item.status
    if (status !== 'pending' && status !== 'done' && status !== 'missed') throw new Error('companion life: invalid promise status')
    return {
      ...item, id: string(item.id), text: string(item.text), dueAt: timestamp(item.dueAt), status,
      source: string(item.source), conversation: string(item.conversation), createdAt: timestamp(item.createdAt),
      doneAt: timestamp(item.doneAt), remindedAt: timestamp(item.remindedAt),
    }
  })
  return { ...raw, version: 1, items }
}
function validateBlocks(value: unknown): HomeSchedule['blocks'] {
  return array(value).map((value) => {
    const block = object(value), start = number(block.start), end = number(block.end), text = string(block.text)
    if (start < 0 || start >= 24 || end > 24 || end <= start || Array.from(text).length > 200) throw new Error('companion life: invalid schedule block')
    return { ...block, start, end, text }
  })
}
function validateSchedule(schedule: HomeSchedule): void {
  if (!Number.isFinite(schedule.wakeHour) || schedule.wakeHour < 0 || schedule.wakeHour >= 24 ||
      !Number.isFinite(schedule.sleepHour) || schedule.sleepHour < 0 || schedule.sleepHour > 24) throw new Error('companion life: invalid schedule hour')
  if (typeof schedule.note !== 'string' || Array.from(schedule.note).length > 200) throw new Error('companion life: invalid schedule note')
  validateBlocks(schedule.blocks)
  timestamp(schedule.evolvedAt); timestamp(schedule.updatedAt)
}
function parseSchedule(value: unknown): HomeSchedule {
  const raw = object(value), result = {
    ...raw, wakeHour: number(raw.wakeHour), sleepHour: number(raw.sleepHour), blocks: validateBlocks(raw.blocks),
    note: string(raw.note), evolvedAt: timestamp(raw.evolvedAt), updatedAt: timestamp(raw.updatedAt),
    ...(raw.source === undefined ? {} : { source: string(raw.source) }),
    ...parseVisibility(raw.visibility),
  }
  validateSchedule(result)
  return result
}
function parseDayPlan(value: unknown, expectedDate: string): DayPlan {
  const raw = object(value), date = string(raw.date)
  calendarDate(date)
  if (date !== expectedDate) throw new Error('companion life: dayplan date mismatch')
  const items = array(raw.items).map((value) => {
    const item = object(value)
    return {
      ...item, start: string(item.start), end: string(item.end), activity: string(item.activity),
      location: string(item.location), detail: string(item.detail), with: string(item.with),
    }
  })
  // Validate persisted values without normalizing or rewriting the user's existing plan.
  normalizeDayPlanItems(items)
  const changes = array(raw.changes).map((value) => {
    const change = object(value)
    return { ...change, at: string(change.at), note: string(change.note) }
  })
  return {
    ...raw, date, dayType: string(raw.dayType), hint: string(raw.hint), generatedAt: string(raw.generatedAt),
    changes, title: string(raw.title), mood: string(raw.mood), items,
    ...(raw.source === undefined ? {} : { source: string(raw.source) }),
    ...parseVisibility(raw.visibility),
  }
}
async function read<T>(path: string, parse: (value: unknown) => T): Promise<T | undefined> {
  const text = await readTextStatCached(path)
  if (text === undefined) return undefined
  try {
    const data: unknown = JSON.parse(text)
    return parse(data)
  }
  catch (error) { throw new Error(`companion life: invalid file ${path}`, { cause: error }) }
}
async function readPlans(directory: string): Promise<Map<string, DayPlan>> {
  let names: string[]
  try { names = await readdir(directory) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map()
    throw error
  }
  const plans = new Map<string, DayPlan>()
  for (const name of names.filter(name => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))) {
    const day = name.slice(0, -5)
    calendarDate(day)
    const plan = await read(join(directory, name), value => parseDayPlan(value, day))
    if (plan === undefined) throw new Error('companion life: dayplan disappeared during open')
    plans.set(day, plan)
  }
  return plans
}

// life-settings 为已有的初始化完成标记；持标记锁到所有缺失产物提交完毕。
async function initializeLife(directory: string, now: number): Promise<void> {
  const day = initializationDay(now), tomorrow = nextCalendarDay(day)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const marker = join(directory, 'life-settings.json')
  await withCompanionFileLock(marker, async () => {
    if (await read(marker, parseSettings) !== undefined) return
    const seed = async <T>(path: string, parse: (value: unknown) => T, value: T): Promise<void> => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await withCompanionFileLock(path, async () => {
        if (await read(path, parse) !== undefined) return
        await writeUtf8IfChanged(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      })
    }
    await seed(join(directory, 'schedule.json'), parseSchedule, builtinSchedule(now))
    for (const date of [day, tomorrow]) await seed(join(directory, 'dayplan', `${date}.json`), value => parseDayPlan(value, date), builtinDayPlan(date, now))
    await writeUtf8IfChanged(marker, `${JSON.stringify(defaultLifeSettings(), null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
  })
}

/** `HomeLifeStore.overview` 的按需切片筛选选项，用于避免热点轮询或局部渲染时全量深克隆历史。 */
export interface LifeOverviewSliceOptions {
  readonly includeHistory?: boolean
  readonly historyLimit?: number
  readonly historyFrom?: string
  readonly historyTo?: string
  readonly includeDiary?: boolean
  readonly diaryLimit?: number
  readonly includeReviews?: boolean
}

/** 自主调度器所需的轻量只读生活检查快照，避免全量深克隆日记与多年日计划。 */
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

function localDayKey(ms: number): string {
  const date = new Date(ms)
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** 由 CompanionStore 持有的原件日记、承诺、作息与逐日日程；无独立服务或后台任务。 */
export class HomeLifeStore {
  private pending: Promise<void> = Promise.resolve()

  private constructor(
    private readonly directory: string,
    private settings: LifeSettings,
    private diary: DiaryDocument,
    private promises: PromiseDocument,
    private schedule: HomeSchedule,
    private readonly plans: Map<string, DayPlan>,
  ) {}

  /** 读取各文件；仅显式传入初始化时间时补齐首次默认值，已有标记或文件保留。损坏文件拒绝打开。
   * @param directory - CompanionStore 领域目录。
   * @param initializeAt - 首次默认的毫秒时间；省略时保持只读打开。
   * @returns 持有解析后生活文件和写入队列的存储实例。
   */
  static async open(directory: string, initializeAt?: number): Promise<HomeLifeStore> {
    if (initializeAt !== undefined) await initializeLife(directory, initializeAt)
    const [settings, diary, promises, schedule, plans] = await Promise.all([
      read(join(directory, 'life-settings.json'), parseSettings), read(join(directory, 'diary.json'), parseDiary),
      read(join(directory, 'promises.json'), parsePromises), read(join(directory, 'schedule.json'), parseSchedule),
      readPlans(join(directory, 'dayplan')),
    ])
    return new HomeLifeStore(directory, settings ?? defaultLifeSettings(), diary ?? { version: 1, entries: [], reviews: {} },
      promises ?? { version: 1, items: [] }, schedule ?? defaultSchedule(), plans)
  }

  /** 返回可以独立修改的生活快照；传入切片选项时仅克隆必要历史与日记切片。
   * @param day - 查看的本地日历键。
   * @param options - 可选历史、日记和复盘裁剪参数。
   * @returns 该日、次日、筛选后的历史和生活记录副本。
   */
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
      if (options?.diaryLimit === undefined) {
        diary = this.diary.entries
      } else {
        const limit = Math.max(0, Math.trunc(options.diaryLimit))
        diary = limit === 0 ? [] : this.diary.entries.slice(-limit)
      }
    }
    const reviews: Review[] = options?.includeReviews === false
      ? []
      : Object.values(this.diary.reviews).sort((a, b) => b.createdAt - a.createdAt)
    return structuredClone({
      settings: this.settings,
      diary,
      reviews,
      promises: this.promises.items,
      schedule: this.schedule,
      today: this.plans.get(day) ?? null,
      tomorrow: (tomorrow === null ? null : this.plans.get(tomorrow)) ?? null,
      history,
    })
  }

  /** 构建仅供只读 `computeAmbientNow` 消费的轻量生活输入，零深克隆与全量历史排序。
   * @param day - 当前本地日历日 YYYY-MM-DD。
   * @param now - 取样毫秒时间戳。
   * @param sessionId - 可选根会话标识。
   * @returns 只读实时日常计算输入。
   */
  ambientInput(day: string, now: number, sessionId?: string): AmbientLifeInput {
    calendarDate(day)
    const safeNow = Number.isFinite(now) ? now : Date.now()
    const date = new Date(safeNow)
    const endOfDayMs = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999).getTime()

    let latestDiaryMoodLabel = ''
    let latestDiaryDate = ''
    let latestCreatedAt = -1
    for (const entry of this.diary.entries) {
      if (
        sessionId !== undefined
        && entry.source !== sessionId
        && entry.source !== 'owner-ui'
        && entry.source !== builtinLifeSource
        && entry.source !== 'companion-role'
        && entry.visibility !== 'companion-role'
      ) {
        continue
      }
      if (entry.date > day) continue
      if (entry.date > latestDiaryDate || (entry.date === latestDiaryDate && entry.createdAt > latestCreatedAt)) {
        latestDiaryDate = entry.date
        latestDiaryMoodLabel = entry.moodLabel
        latestCreatedAt = entry.createdAt
      }
    }

    const duePromises: CompanionAmbientPromiseItem[] = this.promises.items
      .filter(item =>
        item.status === 'pending'
        && (item.dueAt === 0 || item.dueAt <= endOfDayMs)
        && (sessionId === undefined || item.source === 'owner-ui' || item.source === sessionId
          || item.conversation === sessionId || item.conversation === ''))
      .sort((a, b) => (a.dueAt === 0 ? Number.MAX_SAFE_INTEGER : a.dueAt)
        - (b.dueAt === 0 ? Number.MAX_SAFE_INTEGER : b.dueAt) || a.createdAt - b.createdAt)
      .slice(0, 2)
      .map(item => ({
        id: item.id,
        text: item.text.slice(0, 80),
        targetDate: item.dueAt > 0 ? localDayKey(item.dueAt) : day,
      }))

    return {
      today: this.plans.get(day) ?? null,
      schedule: this.schedule,
      latestDiaryMoodLabel,
      duePromises,
    }
  }

  /**
   * 纯内存聚合关系成长所需计量摘要，不拷贝日记正文或日计划历史。
   * @returns 关系演进所需的日记、约定与复盘聚合摘要。
   */
  relationshipDigest(): RelationshipLifeDigest {
    return summarizeRelationshipLife({
      diary: this.diary.entries,
      promises: this.promises.items,
      reviews: this.diary.reviews,
    })
  }

  /**
   * 读取自主后台检查所需的轻量存在性与设置快照，跳过全量克隆。
   * @param day - 当前本地公历日期键 `YYYY-MM-DD`。
   * @param tomorrowDay - 明日计划预查日期键 `YYYY-MM-DD`，不检查时传 `null`。
   * @returns 供后台调度判定使用的只读轻量切片。
   */
  schedulerSlice(day: string, tomorrowDay: string | null): LifeSchedulerSnapshot {
    const todayPlan = this.plans.get(day)
    const tomorrowPlan = tomorrowDay === null ? undefined : this.plans.get(tomorrowDay)
    return {
      settings: { ...this.settings },
      schedule: {
        wakeHour: this.schedule.wakeHour,
        sleepHour: this.schedule.sleepHour,
        ...(this.schedule.source === undefined ? {} : { source: this.schedule.source }),
        evolvedAt: this.schedule.evolvedAt,
        updatedAt: this.schedule.updatedAt,
      },
      today: todayPlan === undefined ? null : { date: todayPlan.date, source: todayPlan.source },
      tomorrow: tomorrowPlan === undefined ? null : { date: tomorrowPlan.date, source: tomorrowPlan.source },
      hasDiaryForDate: (targetDate: string) => this.diary.entries.some(entry => entry.date === targetDate),
      hasReview: (kind: 'weekly' | 'monthly', key: string) => this.diary.reviews[`${kind}:${key}`] !== undefined,
    }
  }

  /**
   * 检查指定 ID 与日期的日记条目是否存在（避免克隆全量历史）。
   * @param id - 目标日记条目 ID。
   * @param date - 目标本地日期 `YYYY-MM-DD`。
   * @returns 存在对应日期与 ID 的条目时返回 `true`。
   */
  hasDiaryEntry(id: string, date: string): boolean {
    return this.diary.entries.some(entry => entry.id === id && entry.date === date)
  }

  /**
   * 仅克隆指定生成目标的当前持久版本，供单次授权对比。
   * @param kind - 生活产物生成类别。
   * @param date - 目标日期键 `YYYY-MM-DD`。
   * @returns 用于并发防覆盖比对的期望基线快照。
   */
  targetExpected(kind: CompanionGenerationKind, date: string): GenerationExpected {
    switch (kind) {
      case 'diary':
        return structuredClone({
          kind: 'diary',
          date,
          entries: this.diary.entries.filter(entry => entry.date === date),
        })
      case 'daily':
      case 'weekly':
      case 'monthly': {
        const key = periodKey(kind, date)
        return structuredClone({
          kind: 'review',
          period: kind,
          key,
          value: this.diary.reviews[`${kind}:${key}`] ?? null,
        })
      }
      case 'dayplan':
      case 'tomorrow':
        return structuredClone({
          kind: 'dayplan',
          date,
          value: this.plans.get(date) ?? null,
        })
      case 'schedule':
        return structuredClone({
          kind: 'schedule',
          value: this.schedule,
        })
      default:
        throw new Error('companion: 未知的角色生成类型。')
    }
  }

  /** Read the owner's last loaded simulated mood setting.
   * @returns Whether mood interactions and projection are enabled.
   */
  moodEnabled(): boolean { return this.settings.moodEnabled }

  /** Read the current schedule without cloning full diary and dayplan history.
   * @returns Live read-only schedule reference.
   */
  currentSchedule(): HomeSchedule { return this.schedule }

  /** Read the current life settings without cloning full diary and dayplan history.
   * @returns Live read-only life settings reference.
   */
  currentSettings(): LifeSettings { return this.settings }

  /** Remove a confirmed diary or review version while holding the journal lock.
   * @param target - Exact version shown in the owner confirmation.
   * @param signal - Cancellation before persistence.
   */
  removeHistory(target: LifeHistoryTarget, signal: AbortSignal): Promise<void> {
    const captured = structuredClone(target)
    return this.serialize(() => this.change(join(this.directory, 'diary.json'), parseDiary, (diary) => {
      if (diary === undefined) throw new Error('companion life: journal changed since preview')
      if (captured.kind === 'diary') {
        const { id, date, text, moodLabel, createdAt } = captured.entry
        const current = diary.entries.find(entry => entry.id === id)
        if (current === undefined || current.date !== date || current.text !== text
          || current.moodLabel !== moodLabel || current.createdAt !== createdAt) {
          throw new Error('companion life: diary changed since preview')
        }
        return { value: { ...diary, entries: diary.entries.filter(entry => entry.id !== id) }, write: true }
      }
      const { kind, key, text, createdAt } = captured.entry
      const index = `${kind}:${key}`
      const current = diary.reviews[index]
      if (current === undefined || current.text !== text || current.createdAt !== createdAt) {
        throw new Error('companion life: review changed since preview')
      }
      const { [index]: _removed, ...reviews } = diary.reviews
      return { value: { ...diary, reviews }, write: true }
    }, (value) => { this.diary = value }, signal), signal)
  }

  /** 从相同文件拥有者读取指定日完整基线。
   * @param date - 支持历法范围内的目标日期。
   * @param signal - 读取前后检查的取消信号。
   * @returns 文件中的完整副本；缺失时返回null且保持磁盘只读。
   */
  async readDayPlan(date: string, signal: AbortSignal): Promise<DayPlan | null> {
    calendarDate(date)
    await this.pending
    signal.throwIfAborted()
    const value = await read(join(this.directory, 'dayplan', `${date}.json`), value => parseDayPlan(value, date))
    signal.throwIfAborted()
    return structuredClone(value ?? null)
  }

  private serialize(operation: () => Promise<void>, signal: AbortSignal): Promise<void> {
    const task = this.pending.then(() => { signal.throwIfAborted(); return operation() })
    this.pending = task.then(() => {}, () => {})
    return task
  }
  private async change<T>(
    path: string,
    parse: (value: unknown) => T,
    update: (previous: T | undefined) => { value: T; write: boolean },
    publish: (value: T) => void,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted()
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await withCompanionFileLock(path, async () => {
      const previous = await read(path, parse)
      signal.throwIfAborted()
      const result = update(previous)
      if (result.write) {
        signal.throwIfAborted()
        await writeUtf8IfChanged(path, `${JSON.stringify(result.value, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      }
      publish(result.value)
    }, { signal })
  }

  /** 排队提交显式命令，取消在原子提交前生效。
   * @param command - 操作与待提交值，包括编辑所据的版本。
   * @param source - Host 验证后的操作者和生成授权。
   * @param signal - 停止排队或等待文件锁的信号。
   */
  apply(command: LifeCommand, source: LifeSource, signal: AbortSignal): Promise<void> {
    let capturedCommand: LifeCommand, capturedSource: LifeSource
    try { capturedCommand = structuredClone(command); capturedSource = structuredClone(source) }
    catch (error) { return Promise.reject(error instanceof Error ? error : new Error('companion life: cannot copy command', { cause: error })) }
    return this.serialize(async () => {
      const command = capturedCommand, source = capturedSource
      const label = sourceLabel(source)
      generationSource(source, command)
      switch (command.kind) {
        case 'settings': {
          const patch = object(command.settings), allowed = defaultLifeSettings()
          for (const key of Object.keys(patch)) {
            if (!Object.hasOwn(allowed, key) && !OPTIONAL_SETTING_KEYS.has(key)) {
              throw new Error('companion life: unknown setting')
            }
            if (OPTIONAL_SETTING_KEYS.has(key) && patch[key] === undefined) {
              throw new Error(`companion life: invalid ${key}`)
            }
          }
          validSettings({ ...allowed, ...patch })
          await this.change(join(this.directory, 'life-settings.json'), parseSettings, (previous) => {
            const next = { ...(previous ?? allowed), ...patch }
            validSettings(next)
            return { value: next, write: true }
          }, (value) => { this.settings = value }, signal)
          break
        }
        case 'diary': {
          calendarDate(command.date)
          const text = bounded(command.text, 2000, 'diary'), moodLabel = bounded(command.moodLabel ?? '', 128, 'mood label', true)
          await this.change(join(this.directory, 'diary.json'), parseDiary, (previous) => {
            const diary: DiaryDocument = previous ?? { version: 1, entries: [], reviews: {} }
            checkGenerationExpected(source, { kind: 'diary', date: command.date, entries: diary.entries.filter(entry => entry.date === command.date) })
            const entry: DiaryEntry = {
              id: `d-${randomUUID()}`, date: command.date, text, moodLabel, source: label, createdAt: Date.now(),
              ...(isSharedRoleGeneration(source) ? { visibility: 'companion-role' as const } : {}),
            }
            return { value: { ...diary, entries: [...diary.entries, entry] }, write: true }
          }, (value) => { this.diary = value }, signal)
          break
        }
        case 'diary-edit': {
          const id = bounded(command.id, 256, 'diary id'), expectedText = string(command.expectedText)
          calendarDate(command.date)
          const text = bounded(command.text, 2000, 'diary')
          const moodLabel = command.moodLabel === undefined ? undefined : bounded(command.moodLabel, 128, 'mood label', true)
          await this.change(join(this.directory, 'diary.json'), parseDiary, (previous) => {
            const diary: DiaryDocument = previous ?? { version: 1, entries: [], reviews: {} }
            const current = diary.entries.find(entry => entry.id === id)
            if (current === undefined) throw new Error('companion life: unknown diary entry')
            if (!source.human && current.source !== label) throw new Error('companion life: diary belongs to another source')
            if (current.text !== expectedText
              || (command.expectedDate === undefined ? command.date !== current.date : command.expectedDate !== current.date)
              || (command.expectedMoodLabel === undefined ? moodLabel !== undefined && moodLabel !== current.moodLabel : command.expectedMoodLabel !== current.moodLabel)) throw new Error('companion life: diary changed since editing began')
            const entries = diary.entries.map(entry => entry.id !== id ? entry : {
              ...entry, date: command.date, text, ...(moodLabel === undefined ? {} : { moodLabel }),
            })
            return { value: { ...diary, entries }, write: true }
          }, (value) => { this.diary = value }, signal)
          break
        }
        case 'review': {
          const key = periodKey(command.period, command.date), text = bounded(command.text, 4000, 'review')
          await this.change(join(this.directory, 'diary.json'), parseDiary, (previous) => {
            const diary: DiaryDocument = previous ?? { version: 1, entries: [], reviews: {} }
            const index = `${command.period}:${key}`
            const old = diary.reviews[index]
            checkGenerationExpected(source, { kind: 'review', period: command.period, key, value: old ?? null })
            const crossSource = !source.human && old !== undefined && old.meta.source !== label
            if (crossSource && source.approvedOverwrite !== true) throw new Error('companion life: review belongs to another source')
            const base = crossSource ? undefined : old
            const count = diary.entries.filter(entry =>
              (source.human || entry.source === label) && periodKey(command.period, entry.date) === key).length
            const meta = { ...(base?.meta ?? {}), count, source: label, ...(source.turn === undefined ? {} : { turn: source.turn }) }
            const review: Review = {
              ...(base ?? {}), kind: command.period, key, text, createdAt: Date.now(), meta,
              ...(isSharedRoleGeneration(source) ? { visibility: 'companion-role' as const } : {}),
            }
            if (!isSharedRoleGeneration(source)) delete review.visibility
            return { value: { ...diary, reviews: { ...diary.reviews, [index]: review } }, write: true }
          }, (value) => { this.diary = value }, signal)
          break
        }
        case 'promise': {
          const text = bounded(command.text, 300, 'promise'), dueAt = timestamp(command.dueAt ?? 0), conversation = source.human ? '' : label
          await this.change(join(this.directory, 'promises.json'), parsePromises, (previous) => {
            const data: PromiseDocument = previous ?? { version: 1, items: [] }
            if (data.items.some(item => item.status === 'pending' && item.text === text && item.conversation === conversation && item.source === label)) return { value: data, write: false }
            const item: PromiseItem = { id: `p-${randomUUID()}`, text, dueAt, status: 'pending', source: label, conversation, createdAt: Date.now(), doneAt: 0, remindedAt: 0 }
            return { value: { ...data, items: [...data.items, item] }, write: true }
          }, (value) => { this.promises = value }, signal)
          break
        }
        case 'promise-status':
        case 'promise-remove': {
          const id = bounded(command.id, 256, 'promise id')
          let status: 'done' | 'missed' | undefined
          if (command.kind === 'promise-status') {
            const requested: unknown = command.status
            if (requested !== 'done' && requested !== 'missed') throw new Error('companion life: invalid promise status')
            status = requested
          }
          await this.change(join(this.directory, 'promises.json'), parsePromises, (previous) => {
            const data: PromiseDocument = previous ?? { version: 1, items: [] }, current = data.items.find(item => item.id === id)
            if (current === undefined) throw new Error('companion life: unknown promise')
            if (!source.human && current.conversation !== label) throw new Error('companion life: promise belongs to another Session')
            const items = status === undefined ? data.items.filter(item => item.id !== id) : data.items.map(item =>
              item.id !== id ? item : { ...item, status, doneAt: status === 'done' ? Date.now() : item.doneAt })
            return { value: { ...data, items }, write: true }
          }, (value) => { this.promises = value }, signal)
          break
        }
        case 'schedule': {
          const note = bounded(command.note, 200, 'schedule note', true)
          const blocks = command.blocks === undefined ? undefined : validateBlocks(command.blocks)
          const candidate = {
            ...defaultSchedule(),
            wakeHour: command.wakeHour,
            sleepHour: command.sleepHour,
            note,
            ...(blocks === undefined ? {} : { blocks }),
          }
          validateSchedule(candidate)
          await this.change(join(this.directory, 'schedule.json'), parseSchedule, (previous) => {
            checkGenerationExpected(source, { kind: 'schedule', value: previous ?? defaultSchedule() })
            if (command.expectedBlocks !== undefined
              && (!source.human || !isDeepStrictEqual(command.expectedBlocks, (previous ?? defaultSchedule()).blocks))) {
              throw new Error('companion life: schedule blocks changed since editing began')
            }
            const crossSource = previous !== undefined && !source.human && previous.source !== label
            if (crossSource && previous.source !== builtinLifeSource && source.approvedOverwrite !== true) throw new Error('companion life: schedule belongs to another source')
            const base = crossSource ? { ...defaultSchedule(), blocks: [] } : (previous ?? defaultSchedule())
            const now = Date.now()
            const next: HomeSchedule = {
              ...base, wakeHour: command.wakeHour, sleepHour: command.sleepHour, note,
              ...(blocks === undefined ? {} : { blocks }), ...(!source.human ? { evolvedAt: now } : {}), updatedAt: now, source: label,
              ...(isSharedRoleGeneration(source) ? { visibility: 'companion-role' as const } : {}),
            }
            if (!isSharedRoleGeneration(source)) delete next.visibility
            validateSchedule(next)
            return { value: next, write: true }
          }, (value) => { this.schedule = value }, signal)
          break
        }
        case 'dayplan': {
          calendarDate(command.date)
          const title = bounded(command.title, 80, 'dayplan title', true), mood = bounded(command.mood, 40, 'dayplan mood', true)
          const dayType = command.dayType === undefined ? undefined : boundedExact(command.dayType, 80, 'dayplan type')
          const hint = command.hint === undefined ? undefined : boundedExact(command.hint, 2000, 'dayplan hint')
          const items = normalizeDayPlanItems(command.items)
          const path = join(this.directory, 'dayplan', `${command.date}.json`)
          await this.change(path, value => parseDayPlan(value, command.date), (previous) => {
            checkGenerationExpected(source, { kind: 'dayplan', date: command.date, value: previous ?? null })
            if (source.human && !isDeepStrictEqual(structuredClone(previous ?? null), command.expected ?? null)) throw new Error('companion life: dayplan changed since editing began')
            const crossSource = previous !== undefined && !source.human && previous.source !== label
            if (crossSource && previous.source !== builtinLifeSource && source.approvedOverwrite !== true) throw new Error('companion life: dayplan belongs to another source')
            const base = crossSource ? { date: command.date, dayType: '', hint: '', changes: [] } : (previous ?? { date: command.date, dayType: '', hint: '', changes: [] })
            const next: DayPlan = {
              ...base, date: command.date, generatedAt: new Date(Date.now()).toISOString(), title, mood, items, source: label,
              ...(dayType === undefined ? {} : { dayType }), ...(hint === undefined ? {} : { hint }),
              ...(isSharedRoleGeneration(source) ? { visibility: 'companion-role' as const } : {}),
            }
            if (!isSharedRoleGeneration(source)) delete next.visibility
            return { value: next, write: true }
          }, (value) => { this.plans.set(command.date, value) }, signal)
          break
        }
        default: throw new Error('companion life: unknown command')
      }
    }, signal)
  }

  /** 等待本实例队列中已开始的生活操作，不启动后台工作。 */
  idle(): Promise<void> { return this.pending }
}
