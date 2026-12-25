/** 可选的近 7 天本地脱敏桌面活跃节律聚合器：持久化至 `avenlo-core.sqlite`（`companion_rhythm_days`），零隐私明文。 */
import type { Context } from '@deepseek-ai/cordis'
import { CompanionCoreDb, openCompanionCoreDb } from './core-db-client.ts'
import { calendarDate, nextCalendarDay } from './life.ts'
import type { UserRhythm7dSummary } from './schedule-forecast.ts'
import { readDesktopPulseService, type AvenloCoreDbPort } from './service-contracts.ts'
import { formatDayUtc, isRecord, isTimestampMs, localDay } from './shared.ts'
import type { CompanionUserRhythmSummary } from './types.ts'

/** 极粗粒度脱敏节律桶：将所有 L0 类别在落盘前即折叠，无法反推具体软件或内容。 */
export type CoarseRhythmBucket = 'focus' | 'light' | 'relax' | 'idle'

type HourCounts = Partial<Record<CoarseRhythmBucket, number>>

interface DayRhythmRecord {
  weekday: number
  hours: Record<string, HourCounts>
}

const DAY_MS = 86_400_000
const RETENTION_DAYS = 7
const MIN_SAMPLE_INTERVAL_MS = 15_000
const BATCH_FLUSH_DELAY_MS = 5_000
const MAX_COUNT_PER_HOUR_BUCKET = 240

const CATEGORY_TO_BUCKET: Readonly<Record<string, CoarseRhythmBucket>> = {
  coding: 'focus',
  terminal: 'focus',
  docs: 'focus',
  browser: 'light',
  chat: 'light',
  other: 'light',
  video: 'relax',
  game: 'relax',
  idle: 'idle',
}

function parseHoursRecord(raw: unknown): Record<string, HourCounts> {
  if (!isRecord(raw)) return {}
  const hours: Record<string, HourCounts> = {}
  for (const [hourKey, bucketObj] of Object.entries(raw)) {
    const hour = Number(hourKey)
    if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !isRecord(bucketObj)) continue
    const parsed: HourCounts = {}
    let hasAny = false
    for (const bucket of ['focus', 'light', 'relax', 'idle'] as const) {
      const count = bucketObj[bucket]
      if (typeof count === 'number' && Number.isInteger(count) && count > 0) {
        parsed[bucket] = Math.min(MAX_COUNT_PER_HOUR_BUCKET, count)
        hasAny = true
      }
    }
    if (hasAny) hours[String(hour)] = parsed
  }
  return hours
}

function formatHourSpan(hours: readonly number[]): string {
  const sorted = [...new Set(hours)].sort((a, b) => a - b)
  const first = sorted[0]
  if (first === undefined) return ''
  const ranges: string[] = []
  let start = first
  let prev = first
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]
    if (cur === undefined) continue
    if (cur === prev + 1) {
      prev = cur
      continue
    }
    ranges.push(`${String(start).padStart(2, '0')}:00–${String(prev + 1).padStart(2, '0')}:00`)
    start = cur
    prev = cur
  }
  ranges.push(`${String(start).padStart(2, '0')}:00–${String(prev + 1).padStart(2, '0')}:00`)
  return ranges.slice(0, 2).join('、')
}

/**
 * 仅存本地脱敏 7 天小时节律计数的轻量 SQLite 存储（`companion_rhythm_days`）。
 * 严格遵守：仅在 L0 伴视启用且未暂停/非盲区/非静默时记数，自动裁剪 7 天前数据，零隐私明文落盘。
 */
export class UserRhythmStore {
  private readonly db: CompanionCoreDb
  private readonly ownsDb: boolean
  private readonly onError: ((error: unknown) => void) | undefined
  private readonly days = new Map<string, DayRhythmRecord>()
  private readonly dirtyDays = new Set<string>()
  private pruneCutoffPending: string | undefined
  private disposed = false
  private lastSampledAt = 0
  private latestWatermarkAt = 0
  private flushTimer: ReturnType<typeof setTimeout> | undefined

  private constructor(
    db: CompanionCoreDb,
    ownsDb: boolean,
    initialDays: Map<string, DayRhythmRecord>,
    onError?: (error: unknown) => void,
  ) {
    this.db = db
    this.ownsDb = ownsDb
    this.onError = onError
    for (const [k, v] of initialDays) this.days.set(k, v)
  }

  /**
   * 打开或初始化本地 7 天脱敏节律表（`companion_rhythm_days`）；库缺失时零落盘返回空存储。
   * @param targetPathOrDb - `avenlo-core.sqlite` 路径、目录或已打开的 {@link CompanionCoreDb}。
   * @param options - 可选自定义时钟与异步写入错误回调。
   */
  static open(
    targetPathOrDb: string | AvenloCoreDbPort | CompanionCoreDb,
    options: { readonly now?: () => number; readonly onError?: (error: unknown) => void } = {},
  ): Promise<UserRhythmStore> {
    const ownsDb = !(targetPathOrDb instanceof CompanionCoreDb)
    const db = openCompanionCoreDb(targetPathOrDb)
    const nowMs = options.now?.() ?? Date.now()
    const loaded = new Map<string, DayRhythmRecord>()
    try {
      const rows = db.withRead((_db, prepare) => (
        prepare('SELECT day, weekday, hours_json FROM companion_rhythm_days').all() as {
          day?: unknown
          weekday?: unknown
          hours_json?: unknown
        }[]
      ), [])
      for (const row of rows) {
        if (typeof row.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(row.day) || typeof row.hours_json !== 'string') continue
        let weekday: number
        try { weekday = calendarDate(row.day).getUTCDay() }
        catch { continue }
        let parsedJson: unknown
        try { parsedJson = JSON.parse(row.hours_json) }
        catch (parseErr: unknown) { options.onError?.(parseErr); continue }
        const hours = parseHoursRecord(parsedJson)
        if (Object.keys(hours).length > 0) loaded.set(row.day, { weekday, hours })
      }
      const store = new UserRhythmStore(db, ownsDb, loaded, options.onError)
      store.pruneBefore(localDay(nowMs))
      return Promise.resolve(store)
    } catch (error: unknown) {
      options.onError?.(error)
      return Promise.resolve(new UserRhythmStore(db, ownsDb, new Map(), options.onError))
    }
  }

  private pruneBefore(anchorDay: string): void {
    const anchorMs = calendarDate(anchorDay).getTime()
    const cutoff = formatDayUtc(anchorMs - RETENTION_DAYS * DAY_MS)
    let pruned = false
    for (const dayKey of [...this.days.keys()]) {
      if (dayKey < cutoff) {
        this.days.delete(dayKey)
        this.dirtyDays.delete(dayKey)
        pruned = true
      }
    }
    if (pruned) this.pruneCutoffPending = cutoff
  }

  private scheduleFlush(): void {
    if (this.disposed || this.flushTimer !== undefined) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined
      void this.flush().catch((error: unknown) => { this.onError?.(error) })
    }, BATCH_FLUSH_DELAY_MS)
    this.flushTimer.unref()
  }

  /** 尝试记录一次来自 L0 `avenloDesktopPulse` 的脱敏脉冲快照。 */
  recordPulseSample(snapshot: unknown, nowMs?: number): boolean {
    if (this.disposed || !isRecord(snapshot)) return false
    if (snapshot['enabled'] !== true || snapshot['paused'] === true) return false
    const rawCategory = snapshot['category']
    if (typeof rawCategory !== 'string') return false
    const bucket = CATEGORY_TO_BUCKET[rawCategory.trim().toLowerCase()]
    if (bucket === undefined) return false

    const rawTime = nowMs ?? (typeof snapshot['sampledAt'] === 'number' ? snapshot['sampledAt'] : Date.now())
    if (!isTimestampMs(rawTime)) return false
    const safeNow = rawTime
    if (this.lastSampledAt > 0 && Math.abs(safeNow - this.lastSampledAt) < MIN_SAMPLE_INTERVAL_MS) return false
    if (this.latestWatermarkAt > 0 && safeNow < this.latestWatermarkAt - RETENTION_DAYS * DAY_MS) return false
    this.lastSampledAt = safeNow
    this.latestWatermarkAt = Math.max(this.latestWatermarkAt, safeNow)

    const day = localDay(safeNow)
    const hourKey = String(new Date(safeNow).getHours())
    const existingDay = this.days.get(day) ?? { weekday: calendarDate(day).getUTCDay(), hours: {} }
    const existingHour = existingDay.hours[hourKey] ?? {}
    const current = existingHour[bucket] ?? 0
    if (current < MAX_COUNT_PER_HOUR_BUCKET) {
      existingHour[bucket] = current + 1
      existingDay.hours[hourKey] = existingHour
      this.days.set(day, existingDay)
      this.dirtyDays.add(day)
      this.pruneBefore(localDay(this.latestWatermarkAt))
      this.scheduleFlush()
      return true
    }
    return false
  }

  /** 汇总目标日前 7 天（`[D-7, D-1]`）的宏观脱敏节律提示。 */
  summarizeForTarget(targetDate: string): UserRhythm7dSummary | undefined {
    const targetUtc = calendarDate(targetDate)
    const targetMs = targetUtc.getTime()
    const targetWeekend = targetUtc.getUTCDay() === 0 || targetUtc.getUTCDay() === 6
    const fromDate = formatDayUtc(targetMs - RETENTION_DAYS * DAY_MS)

    const focusByHour = new Array<number>(24).fill(0)
    const relaxByHour = new Array<number>(24).fill(0)
    const activeByHour = new Array<number>(24).fill(0)
    let sampleDays = 0
    let totalBuckets = 0

    for (const [dayKey, record] of this.days.entries()) {
      if (dayKey < fromDate || dayKey >= targetDate) continue
      const dayWeekend = record.weekday === 0 || record.weekday === 6
      const dayWeight = dayWeekend === targetWeekend ? 1.5 : 0.7
      let dayActiveHours = 0
      for (const [hourKey, counts] of Object.entries(record.hours)) {
        const hour = Number(hourKey)
        if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue
        const focus = counts.focus ?? 0
        const light = counts.light ?? 0
        const relax = counts.relax ?? 0
        const active = focus + light + relax
        if (active <= 0) continue
        dayActiveHours += 1
        totalBuckets += 1
        activeByHour[hour] = (activeByHour[hour] ?? 0) + active * dayWeight
        focusByHour[hour] = (focusByHour[hour] ?? 0) + focus * dayWeight
        relaxByHour[hour] = (relaxByHour[hour] ?? 0) + (relax + light * 0.4) * dayWeight
      }
      if (dayActiveHours > 0) sampleDays += 1
    }

    if (sampleDays < 2 || totalBuckets < 6) return undefined

    let activeStartHour: number | null = null
    let activeEndHour: number | null = null
    for (let h = 0; h <= 23; h += 1) {
      if ((activeByHour[h] ?? 0) > 0) {
        if (activeStartHour === null) activeStartHour = h
        activeEndHour = h
      }
    }

    const peakFocusHours = focusByHour
      .map((score, hour) => ({ hour, score }))
      .filter(entry => entry.score >= 3 && (focusByHour[entry.hour] ?? 0) >= (relaxByHour[entry.hour] ?? 0))
      .sort((a, b) => b.score - a.score)
      .slice(0, 4)
      .map(entry => entry.hour)
      .sort((a, b) => a - b)

    const peakRelaxHours = relaxByHour
      .map((score, hour) => ({ hour, score }))
      .filter(entry => entry.score >= 3 && !peakFocusHours.includes(entry.hour))
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map(entry => entry.hour)
      .sort((a, b) => a - b)

    const parts: string[] = []
    if (peakFocusHours.length > 0) parts.push(`多在 ${formatHourSpan(peakFocusHours)} 保持安静专注`)
    if (peakRelaxHours.length > 0) parts.push(`在 ${formatHourSpan(peakRelaxHours)} 偏轻松节奏`)
    if (parts.length === 0 && activeStartHour !== null && activeEndHour !== null) {
      parts.push(`日常活跃大致落在 ${String(activeStartHour).padStart(2, '0')}:00–${String(activeEndHour + 1).padStart(2, '0')}:00`)
    }
    if (parts.length === 0) return undefined

    const dayKind = targetWeekend ? '周末' : '工作日'
    const pacingHint = `近 ${sampleDays} 天${dayKind}${parts.join('，')}，搭子可自然顺着这份节拍在专注时段安静陪伴、松弛时段留出轻互动空档。`
    return { sampleDays, totalBuckets, activeStartHour, activeEndHour, peakFocusHours, peakRelaxHours, pacingHint }
  }

  /**
   * 面向拥有者界面汇总近 7 天（含今日 `[D-6, D]`）的脱敏桌面活跃节律摘要。
   * 样本不足时诚实返回 `hasSummary: false` 及当前已记录天数，绝不虚构时段。
   */
  getSummaryForUi(nowMs = Date.now()): CompanionUserRhythmSummary {
    const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now()
    const today = localDay(safeNow)
    this.pruneBefore(today)
    const targetDate = today === '9999-12-31' ? today : nextCalendarDay(today)
    const summary = this.summarizeForTarget(targetDate)
    if (summary !== undefined) {
      return {
        hasSummary: true,
        recordedDays: this.days.size,
        sampleDays: summary.sampleDays,
        totalBuckets: summary.totalBuckets,
        activeStartHour: summary.activeStartHour,
        activeEndHour: summary.activeEndHour,
        peakFocusHours: [...summary.peakFocusHours],
        peakRelaxHours: [...summary.peakRelaxHours],
        pacingHint: summary.pacingHint,
      }
    }
    let sampleDays = 0
    let totalBuckets = 0
    for (const record of this.days.values()) {
      let activeHours = 0
      for (const counts of Object.values(record.hours)) {
        const active = (counts.focus ?? 0) + (counts.light ?? 0) + (counts.relax ?? 0)
        if (active > 0) {
          activeHours += 1
          totalBuckets += 1
        }
      }
      if (activeHours > 0) sampleDays += 1
    }
    return {
      hasSummary: false,
      recordedDays: this.days.size,
      sampleDays,
      totalBuckets,
      activeStartHour: null,
      activeEndHour: null,
      peakFocusHours: [],
      peakRelaxHours: [],
      pacingHint: null,
    }
  }

  /** 清空内存节律缓存、待刷队列及 SQLite `companion_rhythm_days` 全部脱敏历史记录。 */
  clear(signal?: AbortSignal): Promise<number> {
    try {
      signal?.throwIfAborted()
      if (this.flushTimer !== undefined) {
        clearTimeout(this.flushTimer)
        this.flushTimer = undefined
      }
      const inMemoryCount = this.days.size
      const deletedRows = this.db.withImmediateTx((_db, prepare) => {
        signal?.throwIfAborted()
        const countRow = prepare('SELECT COUNT(*) AS cnt FROM companion_rhythm_days').get() as { cnt?: unknown } | undefined
        const dbCount = typeof countRow?.cnt === 'number' ? countRow.cnt : 0
        prepare('DELETE FROM companion_rhythm_days').run()
        return dbCount
      })
      this.days.clear()
      this.dirtyDays.clear()
      this.pruneCutoffPending = undefined
      this.lastSampledAt = 0
      this.latestWatermarkAt = 0
      return Promise.resolve(Math.max(inMemoryCount, deletedRows))
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /** 将变更的脱敏节律行增量原子写入 `companion_rhythm_days`。 */
  flush(): Promise<void> {
    if (this.dirtyDays.size === 0 && this.pruneCutoffPending === undefined) return Promise.resolve()
    const daysToWrite = [...this.dirtyDays].flatMap((day) => {
      const rec = this.days.get(day)
      return rec === undefined ? [] : [{ day, weekday: rec.weekday, hoursJson: JSON.stringify(rec.hours) }]
    })
    const cutoff = this.pruneCutoffPending
    this.dirtyDays.clear()
    this.pruneCutoffPending = undefined
    try {
      const now = Date.now()
      this.db.withImmediateTx((_db, prepare) => {
        if (cutoff !== undefined) {
          prepare('DELETE FROM companion_rhythm_days WHERE day < ?').run(cutoff)
        }
        const upsert = prepare(
          `INSERT INTO companion_rhythm_days (day, weekday, hours_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(day) DO UPDATE SET
             weekday = excluded.weekday,
             hours_json = excluded.hours_json,
             updated_at = excluded.updated_at`,
        )
        for (const item of daysToWrite) {
          upsert.run(item.day, item.weekday, item.hoursJson, now)
        }
      })
      return Promise.resolve()
    } catch (error: unknown) {
      for (const item of daysToWrite) this.dirtyDays.add(item.day)
      if (cutoff !== undefined) this.pruneCutoffPending = cutoff
      this.onError?.(error)
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /** 停止定时落盘、刷出最后一批计数并释放自有数据库连接。 */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    try {
      await this.flush()
    } catch (error: unknown) {
      this.onError?.(error)
    } finally {
      if (this.ownsDb) this.db.close()
    }
  }
}

/**
 * 将可选的 `avenloDesktopPulse` 服务绑定到 {@link UserRhythmStore}（以及可选的 `onPulse` 回调，用于推送专注信号至 `AttentionArbiter`）。
 */
export function attachDesktopRhythmTracker(
  ctx: Context,
  rhythmStore: UserRhythmStore,
  isSilent: () => boolean,
  lifetime: AbortSignal,
  onPulse?: (snapshot: unknown) => void,
): () => void {
  let panicSilent = false
  let subscribedService: unknown
  let unsubscribePulse: (() => void) | undefined

  const detachPulse = (): void => {
    if (unsubscribePulse !== undefined) {
      try { unsubscribePulse() }
      catch (error: unknown) { ctx.logger.debug('companion: detach desktop rhythm listener skipped: %s', error) }
      unsubscribePulse = undefined
    }
    subscribedService = undefined
  }

  const handleSample = (snapshot: unknown): void => {
    if (lifetime.aborted) return
    onPulse?.(snapshot)
    if (panicSilent || isSilent()) return
    rhythmStore.recordPulseSample(snapshot)
  }

  const syncPulseSubscription = (): void => {
    if (lifetime.aborted) return
    const service = readDesktopPulseService(ctx)
    if (service === undefined) {
      detachPulse()
      return
    }
    if (service === subscribedService) return
    detachPulse()
    subscribedService = service
    try {
      handleSample(service.current())
    } catch (error: unknown) {
      ctx.logger.debug('companion: initial desktop rhythm probe skipped: %s', error)
    }
    if (typeof service.subscribe === 'function') {
      try {
        const unsub: unknown = service.subscribe(handleSample)
        if (typeof unsub === 'function') {
          unsubscribePulse = () => { (unsub as () => void)() }
        }
      } catch (error: unknown) {
        ctx.logger.debug('companion: desktop rhythm subscribe skipped: %s', error)
      }
    }
  }

  syncPulseSubscription()
  const offPanic = ctx.on('avenlo/panic-silent', (silent) => { panicSilent = silent }, { global: true })
  const offSilent = ctx.on('avenlo/silent-changed', (silent) => { if (!silent) panicSilent = false }, { global: true })
  const offRequest = ctx.on('agent/request', async (_payload, next) => {
    syncPulseSubscription()
    return next()
  }, { global: true })

  return () => {
    offPanic()
    offSilent()
    offRequest()
    detachPulse()
  }
}
