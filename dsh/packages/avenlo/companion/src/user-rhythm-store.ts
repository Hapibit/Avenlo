/** 可选的近 7 天本地脱敏桌面活跃节律聚合器：仅存 4 维宏观计数，绝不存窗口标题、URL 或进程名。 */
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { readTextStatCached } from './json-io-cache.ts'
import { calendarDate } from './life.ts'
import type { UserRhythm7dSummary } from './schedule-forecast.ts'
import { formatDayUtc, isEnoent, isRecord, isTimestampMs, localDay, readServiceRecord, writeJsonAtomic } from './shared.ts'
import { withCompanionFileLock } from './storage-locks.ts'

/** 极粗粒度脱敏节律桶：将所有 L0 类别在落盘前即折叠，无法反推具体软件或内容。 */
export type CoarseRhythmBucket = 'focus' | 'light' | 'relax' | 'idle'

type HourCounts = Partial<Record<CoarseRhythmBucket, number>>

interface DayRhythmRecord {
  weekday: number
  hours: Record<string, HourCounts>
}

interface UserRhythmDocument {
  version: 1
  days: Record<string, DayRhythmRecord>
}

const DAY_MS = 86_400_000
const RETENTION_DAYS = 7
const MIN_SAMPLE_INTERVAL_MS = 15_000
const FLUSH_DEBOUNCE_MS = 120_000
const MAX_COUNT_PER_HOUR_BUCKET = 240
const RHYTHM_FILENAME = 'user-rhythm-7d.json'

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

function emptyDoc(): UserRhythmDocument {
  return { version: 1, days: {} }
}

function parseUserRhythmDocument(raw: unknown): UserRhythmDocument {
  if (!isRecord(raw) || raw['version'] !== 1 || !isRecord(raw['days'])) return emptyDoc()
  const days: Record<string, DayRhythmRecord> = {}
  for (const [dayKey, value] of Object.entries(raw['days'])) {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(dayKey) || !isRecord(value) || !isRecord(value['hours'])) continue
    let weekday: number
    try {
      weekday = calendarDate(dayKey).getUTCDay()
    } catch {
      continue
    }
    const hours: Record<string, HourCounts> = {}
    for (const [hourKey, bucketObj] of Object.entries(value['hours'])) {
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
    if (Object.keys(hours).length > 0) {
      days[dayKey] = { weekday, hours }
    }
  }
  return { version: 1, days }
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
 * 仅存本地脱敏 7 天小时节律计数的轻量存储。
 * 严格遵守：仅在 L0 伴视启用且未暂停/非盲区/非静默时记数，自动裁剪 7 天前数据，零隐私明文落盘。
 */
export class UserRhythmStore {
  private readonly filePath: string
  private readonly onError: ((error: unknown) => void) | undefined
  private doc: UserRhythmDocument
  private dirty = false
  private disposed = false
  private lastSampledAt = 0
  private latestWatermarkAt = 0
  private flushTimer: ReturnType<typeof setTimeout> | undefined
  private writeQueue: Promise<void> = Promise.resolve()

  private constructor(filePath: string, doc: UserRhythmDocument, onError?: (error: unknown) => void) {
    this.filePath = filePath
    this.doc = doc
    this.onError = onError
  }

  /**
   * 打开或初始化本地 7 天脱敏节律文件；文件不存在或损坏时安全回退为空文档，不阻断启动。
   * @param directory - 搭子私有存储目录。
   * @param options - 可选自定义时钟与异步写入错误回调。
   * @returns 可读写的 {@link UserRhythmStore} 实例。
   */
  static async open(
    directory: string,
    options: { readonly now?: () => number; readonly onError?: (error: unknown) => void } = {},
  ): Promise<UserRhythmStore> {
    const filePath = join(directory, RHYTHM_FILENAME)
    const nowMs = options.now?.() ?? Date.now()
    try {
      const text = await readTextStatCached(filePath)
      if (text === undefined) {
        return new UserRhythmStore(filePath, emptyDoc(), options.onError)
      }
      const parsed: unknown = JSON.parse(text)
      const store = new UserRhythmStore(filePath, parseUserRhythmDocument(parsed), options.onError)
      store.pruneBefore(localDay(nowMs))
      return store
    } catch (error: unknown) {
      if (!isEnoent(error)) {
        options.onError?.(error)
      }
      return new UserRhythmStore(filePath, emptyDoc(), options.onError)
    }
  }

  private pruneBefore(anchorDay: string): void {
    const anchorMs = calendarDate(anchorDay).getTime()
    const cutoff = formatDayUtc(anchorMs - RETENTION_DAYS * DAY_MS)
    let pruned = false
    const retained: Record<string, DayRhythmRecord> = {}
    for (const [dayKey, record] of Object.entries(this.doc.days)) {
      if (dayKey < cutoff) {
        pruned = true
      } else {
        retained[dayKey] = record
      }
    }
    if (pruned) {
      this.doc = { version: 1, days: retained }
      this.dirty = true
    }
  }

  private handleAsyncError(error: unknown): void {
    this.onError?.(error)
  }

  private scheduleFlush(): void {
    if (this.disposed || this.flushTimer !== undefined) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined
      void this.flush().catch((error: unknown) => error)
    }, FLUSH_DEBOUNCE_MS)
    this.flushTimer.unref()
  }

  /**
   * 尝试记录一次来自 L0 `avenloDesktopPulse` 的脱敏脉冲快照；非启用、暂停、隐私盲区或免打扰快照直接丢弃。
   * @param snapshot - `avenloDesktopPulse` 推送的原始快照。
   * @param nowMs - 可选当前时间戳（毫秒），默认取快照采样时间或系统时间。
   * @returns 实际记入计数桶时返回 `true`，被过滤或节流时返回 `false`。
   */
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
    const hour = new Date(safeNow).getHours()
    const hourKey = String(hour)
    const existingDay = this.doc.days[day] ?? {
      weekday: calendarDate(day).getUTCDay(),
      hours: {},
    }
    const existingHour = existingDay.hours[hourKey] ?? {}
    const current = existingHour[bucket] ?? 0
    if (current < MAX_COUNT_PER_HOUR_BUCKET) {
      existingHour[bucket] = current + 1
      existingDay.hours[hourKey] = existingHour
      this.doc.days[day] = existingDay
      this.dirty = true
      this.pruneBefore(localDay(this.latestWatermarkAt))
      this.scheduleFlush()
      return true
    }
    return false
  }

  /**
   * 汇总目标日前 7 天（`[D-7, D-1]`）的宏观脱敏节律提示；样本不足 2 天或 6 个活跃小时桶时返回 `undefined`。
   * @param targetDate - 待预测的目标公历日期 `YYYY-MM-DD`。
   * @returns 宏观节律摘要与 1 句克制合拍提示，或样本不足时的 `undefined`。
   */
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

    for (const [dayKey, record] of Object.entries(this.doc.days)) {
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
    if (peakFocusHours.length > 0) {
      parts.push(`多在 ${formatHourSpan(peakFocusHours)} 保持安静专注`)
    }
    if (peakRelaxHours.length > 0) {
      parts.push(`在 ${formatHourSpan(peakRelaxHours)} 偏轻松节奏`)
    }
    if (parts.length === 0 && activeStartHour !== null && activeEndHour !== null) {
      parts.push(`日常活跃大致落在 ${String(activeStartHour).padStart(2, '0')}:00–${String(activeEndHour + 1).padStart(2, '0')}:00`)
    }
    if (parts.length === 0) return undefined

    const dayKind = targetWeekend ? '周末' : '工作日'
    const pacingHint = `近 ${sampleDays} 天${dayKind}${parts.join('，')}，搭子可自然顺着这份节拍在专注时段安静陪伴、松弛时段留出轻互动空档。`
    return {
      sampleDays,
      totalBuckets,
      activeStartHour,
      activeEndHour,
      peakFocusHours,
      peakRelaxHours,
      pacingHint,
    }
  }

  /** 将未落盘的脱敏节律计数原子写入磁盘。 */
  async flush(): Promise<void> {
    if (!this.dirty) return
    const snapshot = structuredClone(this.doc)
    this.dirty = false
    const task = this.writeQueue.then(async () => {
      try {
        await withCompanionFileLock(this.filePath, async () => {
          await writeJsonAtomic(this.filePath, snapshot)
        })
      } catch (error: unknown) {
        this.dirty = true
        throw error
      }
    })
    this.writeQueue = task.catch((error: unknown) => {
      this.handleAsyncError(error)
    })
    await task
  }

  /** 停止定时落盘并刷出最后一批计数。 */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    await this.writeQueue
    if (this.dirty) {
      try {
        await this.flush()
      } catch (error: unknown) {
        this.handleAsyncError(error)
      }
      await this.writeQueue
    }
  }
}

/**
 * 将可选的 `avenloDesktopPulse` 服务绑定到 {@link UserRhythmStore}，遵守静默与紧急静音守卫且不阻塞启动。
 * @param ctx - 插件宿主上下文。
 * @param rhythmStore - 本地 7 天脱敏节律存储。
 * @param isSilent - 读取当前搭子是否处于静默免打扰状态。
 * @param lifetime - 插件卸载信号。
 * @returns 清理订阅的回调函数。
 */
export function attachDesktopRhythmTracker(
  ctx: Context,
  rhythmStore: UserRhythmStore,
  isSilent: () => boolean,
  lifetime: AbortSignal,
): () => void {
  let panicSilent = false
  let subscribedService: unknown
  let unsubscribePulse: (() => void) | undefined

  const detachPulse = (): void => {
    if (unsubscribePulse !== undefined) {
      try {
        unsubscribePulse()
      } catch (error: unknown) {
        ctx.logger.debug('companion: detach desktop rhythm listener skipped: %s', error)
      }
      unsubscribePulse = undefined
    }
    subscribedService = undefined
  }

  const handleSample = (snapshot: unknown): void => {
    if (lifetime.aborted || panicSilent || isSilent()) return
    rhythmStore.recordPulseSample(snapshot)
  }

  const syncPulseSubscription = (): void => {
    if (lifetime.aborted) return
    const service = readServiceRecord(ctx, 'avenloDesktopPulse')
    if (service === undefined) {
      detachPulse()
      return
    }
    if (service === subscribedService) return
    detachPulse()
    subscribedService = service
    if (typeof service['current'] === 'function') {
      try {
        handleSample(Reflect.apply(service['current'], service, []))
      } catch (error: unknown) {
        ctx.logger.debug('companion: initial desktop rhythm probe skipped: %s', error)
      }
    }
    if (typeof service['subscribe'] === 'function') {
      try {
        const unsub: unknown = Reflect.apply(service['subscribe'], service, [handleSample])
        if (typeof unsub === 'function') {
          unsubscribePulse = () => { Reflect.apply(unsub, undefined, []) }
        }
      } catch (error: unknown) {
        ctx.logger.debug('companion: desktop rhythm subscribe skipped: %s', error)
      }
    }
  }

  syncPulseSubscription()
  const offPanic = ctx.on('avenlo/panic-silent', (silent) => {
    panicSilent = silent
  }, { global: true })
  const offSilent = ctx.on('avenlo/silent-changed', (silent) => {
    if (!silent) panicSilent = false
  }, { global: true })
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
