/** 搭子后台生活自主调度器的运行遥测状态、下次唤醒时刻与槽位到期判定辅助。 */
import type { LifeSchedulerSnapshot } from './life-store.ts'
import { builtinLifeSource, periodKey, type LifeSettings } from './life.ts'
import { toIsoWeekday } from './life-scheduler-probes.ts'
import { isRecord, localDay } from './shared.ts'
import type { CompanionGenerationKind, CompanionLifeSchedulerReason, CompanionLifeSchedulerStatus } from './types.ts'

/** 支持受控自主调度的生活槽位标识。 */
export type CompanionScheduleSlot = 'diary' | 'dayplan' | 'review-weekly' | 'review-monthly' | 'schedule'

/** 自主调度触发被守卫静默跳过的原因分类。 */
export type CompanionScheduleSkipReason =
  | 'disposed'
  | 'disabled'
  | 'silent'
  | 'dnd'
  | 'voice-active'
  | 'missing-session'
  | 'model-unavailable'
  | 'enqueue-failed'

/** 单次自主调度触发的执行结果。 */
export interface CompanionScheduleTriggerResult {
  readonly executed: boolean
  readonly slot: CompanionScheduleSlot
  readonly requestId?: string
  readonly reason?: CompanionScheduleSkipReason
}

/** 为晚间日记与睡前记忆巩固保留的每日后台令牌安全底线。 */
export const NIGHTLY_DIARY_DREAM_RESERVED_TOKENS = 4_000

/** 触发月度回顾所需的当月最少真实日记篇数（杜绝 0 日记空跑）。 */
export const MIN_MONTHLY_REVIEW_DIARIES = 3

/** 默认 24h 作息设置在无显著作息漂移时的自主演化最小间隔（72 小时 / 3 天）。 */
export const MIN_AUTONOMOUS_SCHEDULE_EVOLVE_HOURS = 72

/** 根据近 7 天脱敏节律检测是否与当前作息出现 >= 2 小时的真实起居漂移。 */
export function detectScheduleRhythmDrift(
  schedule: { readonly wakeHour: number; readonly sleepHour: number },
  rhythm: {
    readonly sampleDays: number
    readonly activeStartHour: number | null
    readonly activeEndHour: number | null
  } | undefined,
): boolean {
  if (rhythm === undefined || rhythm.sampleDays < 2) return false
  const wakeDrift = rhythm.activeStartHour === null ? 0 : Math.abs(rhythm.activeStartHour - schedule.wakeHour)
  const normSleep = schedule.sleepHour < 6 ? schedule.sleepHour + 24 : schedule.sleepHour
  const sleepDrift = rhythm.activeEndHour === null
    ? 0
    : Math.abs((rhythm.activeEndHour < 6 ? rhythm.activeEndHour + 24 : rhythm.activeEndHour) - normSleep)
  return wakeDrift >= 2 || sleepDrift >= 2
}

function resolveEffectiveScheduleEvolveHours(rawEvolveHours: number, hasScheduleDrift: boolean): number {
  const rawEvolve = Number.isFinite(rawEvolveHours) ? rawEvolveHours : 24
  const clamped = Math.min(168, Math.max(4, Math.trunc(rawEvolve)))
  if (clamped === 24 && !hasScheduleDrift) return MIN_AUTONOMOUS_SCHEDULE_EVOLVE_HOURS
  return clamped
}

function hasScheduleEvolutionSignal(
  overview: LifeSchedulerSnapshot,
  lastScheduleAt: number,
  latestSessionActivityAt: number,
  hasScheduleDrift: boolean,
): boolean {
  if (hasScheduleDrift) return true
  const latestActivityAt = Math.max(overview.latestActivityAt ?? 0, latestSessionActivityAt)
  return latestActivityAt > lastScheduleAt
}

const NON_CRITICAL_ESTIMATED_TOKENS: Readonly<Partial<Record<CompanionScheduleSlot, number>>> = {
  schedule: 1_024,
  dayplan: 2_048,
  'review-weekly': 1_536,
  'review-monthly': 1_536,
}

/** 判定非关键生活槽位是否应主动让出剩余后台令牌预算给尚未执行的晚间日记与做梦巩固。 */
export function shouldDeferSlotForNightlyBudget(params: {
  readonly slot: CompanionScheduleSlot
  readonly diaryEnabled: boolean
  readonly hasDiaryToday: boolean
  readonly budget: { readonly maxTokens: number; readonly usedTokens: number } | undefined
}): boolean {
  if (params.slot === 'diary' || !params.diaryEnabled || params.hasDiaryToday || params.budget === undefined) return false
  if (params.budget.maxTokens <= NIGHTLY_DIARY_DREAM_RESERVED_TOKENS) return false
  const estimated = NON_CRITICAL_ESTIMATED_TOKENS[params.slot] ?? 1_024
  return (params.budget.maxTokens - params.budget.usedTokens - estimated) < NIGHTLY_DIARY_DREAM_RESERVED_TOKENS
}

/** 收集并去重晚间睡前巩固的候选会话标识列表。 */
export function collectDreamCandidateIds(params: {
  readonly autoScheduleSessionId: string | null
  readonly liveRootIds: readonly string[]
  readonly fallbackSessionId: string
  readonly pendingPetIds: readonly unknown[]
}): readonly string[] {
  const candidateIds: string[] = []
  const seenIds = new Set<string>()
  const addCandidate = (candidate: string | null | undefined): void => {
    const trimmed = candidate?.trim() ?? ''
    if (trimmed.length === 0 || seenIds.has(trimmed)) return
    seenIds.add(trimmed)
    candidateIds.push(trimmed)
  }
  addCandidate(params.autoScheduleSessionId)
  for (const id of params.liveRootIds) addCandidate(id)
  if (candidateIds.length === 0) addCandidate(params.fallbackSessionId)
  for (const petSid of params.pendingPetIds) {
    if (typeof petSid === 'string') addCandidate(petSid)
  }
  return candidateIds
}

/** 睡前记忆巩固未上报用量时的保守后台令牌估算值。 */
export const DEFAULT_DREAM_ESTIMATED_TOKENS = 1_024

/**
 * 从睡前记忆巩固结果中提取实际消耗令牌数；缺失或非法时回退到保守非零估算。
 * @param outcome - 睡前记忆巩固返回对象。
 * @returns 实际消耗令牌数或保守估算令牌数。
 */
export function extractDreamBilledTokens(outcome: unknown): number {
  if (isRecord(outcome)) {
    for (const key of ['usedTokens', 'tokensUsed', 'billedTokens'] as const) {
      const value = outcome[key]
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return Math.trunc(value)
      }
    }
    const usage = outcome['usage']
    if (isRecord(usage)) {
      const total = usage['totalTokens']
      if (typeof total === 'number' && Number.isFinite(total) && total > 0) {
        return Math.trunc(total)
      }
    }
  }
  return DEFAULT_DREAM_ESTIMATED_TOKENS
}

/** 睡前记忆巩固单日最大重试次数。 */
export const MAX_DREAM_RETRY_ATTEMPTS = 4

/** 睡前记忆巩固属于临时阻塞或可重试失败的跳过原因；仅 `'already-dreamed-today'` 等终态不重置当日门闩。 */
export const RETRYABLE_DREAM_SKIP_REASONS = new Set<string>([
  'missing-session-id',
  'missing-root-session',
  'no-unconsolidated-cues',
  'agent-busy',
  'model-unavailable',
  'llm-failed',
  'parse-failed',
  'in-flight',
  'voice-active',
  'silent',
  'candidates-rejected',
])

/** 睡前记忆巩固未实际调用 LLM 即退出的跳过原因（应释放预留而非扣减后台令牌配额）。 */
export const NON_LLM_DREAM_SKIP_REASONS = new Set<string>([
  'in-flight',
  'no-unconsolidated-cues',
  'agent-busy',
  'silent',
  'voice-active',
])

/** 调度槽位与睡前记忆巩固共享的按日指数退避记录。 */
export interface ScheduleRetryBackoffEntry {
  readonly day: string
  readonly attempts: number
  readonly nextRetryAt: number
}

/** 计算给定本地时间戳次日零点的 Unix 毫秒时间戳。 */
export function nextLocalMidnight(nowMs: number): number {
  const d = new Date(nowMs)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime()
}

function sanitizeTelemetryError(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : String(error)
  const cleaned = raw.replace(/\s+/gu, ' ').trim()
  if (cleaned.length === 0) return 'unknown error'
  const chars = Array.from(cleaned)
  return chars.length <= 200 ? cleaned : `${chars.slice(0, 200).join('')}…`
}

function maxCalendarDate(a: string | null, b: string | null): string | null {
  if (a === null) return b
  if (b === null) return a
  return a >= b ? a : b
}

/** `LifeSchedulerTelemetry.snapshot()` 评估实时守卫状态的只读输入。 */
export interface LifeSchedulerStatusProbe {
  readonly nowMs: number
  readonly autoEnabled: boolean
  readonly silentMode: boolean
  readonly bootGraceUntil: number
  readonly dndActive: boolean
  readonly l0FocusActive: boolean
  readonly persistedLatestDiaryDate: string | null
  readonly hasDiaryToday: boolean
  readonly latestDreamDay: string | null
  readonly nextWakeupAt: number | null
}

const LIVE_GUARD_SKIP_REASONS = new Set<CompanionLifeSchedulerReason>([
  'disabled',
  'silent_mode',
  'dnd',
  'l0_focus',
  'startup_grace',
])

/** 轻量可观测遥测状态容器：记录最近运行、日记/梦境日期、跳过原因（按本地日历日生效）与最近错误。 */
export class LifeSchedulerTelemetry {
  private lastRunAt: number | null = null
  private lastDiaryDate: string | null = null
  private lastDreamDate: string | null = null
  private lastSkipReason: CompanionLifeSchedulerReason | null = null
  private lastSkipDay: string | null = null
  private lastError: string | null = null

  /** 记录一次检查开始时间。 */
  markRun(nowMs: number): void {
    if (Number.isFinite(nowMs) && nowMs >= 0) {
      this.lastRunAt = nowMs
    }
  }

  /** 记录最近一次静默跳过原因、所属本地日历日及可选错误摘要。 */
  recordSkip(reason: CompanionLifeSchedulerReason, nowMs: number, error?: unknown): void {
    this.lastSkipReason = reason
    this.lastSkipDay = localDay(Number.isFinite(nowMs) ? nowMs : Date.now())
    if (error !== undefined) {
      this.lastError = sanitizeTelemetryError(error)
    } else if (reason !== 'model_error' && reason !== 'budget_exhausted') {
      this.lastError = null
    }
  }

  /** 记录最近一次静默生活槽位成功落盘。 */
  recordCompleted(nowMs: number, diaryDate?: string): void {
    const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now()
    this.markRun(safeNow)
    if (diaryDate !== undefined && diaryDate.length > 0) {
      this.lastDiaryDate = maxCalendarDate(this.lastDiaryDate, diaryDate)
    }
    this.lastSkipReason = 'completed'
    this.lastSkipDay = localDay(safeNow)
    this.lastError = null
  }

  /** 仅记录外部或事件回调确认的日记日期，不覆盖已有错误状态。 */
  recordDiaryDate(date: string): void {
    if (date.length > 0) {
      this.lastDiaryDate = maxCalendarDate(this.lastDiaryDate, date)
    }
  }

  /** 记录最近一次睡前记忆巩固完成日期。 */
  recordDreamDate(date: string): void {
    if (date.length > 0) {
      this.lastDreamDate = maxCalendarDate(this.lastDreamDate, date)
    }
  }

  /** 同步或无错空闲检查后清理已过期的跳过原因与错误标记。 */
  clearSkipState(): void {
    this.lastSkipReason = null
    this.lastSkipDay = null
    this.lastError = null
  }

  /** 同步或模型配置恢复时清理旧的模型错误标记。 */
  clearTransientError(): void {
    if (this.lastSkipReason === 'model_error') {
      this.clearSkipState()
    }
  }

  /** 结合实时守卫状态与当日有效历史运行记录生成对界面诚实透明的只读调度状态快照。 */
  snapshot(probe: LifeSchedulerStatusProbe): CompanionLifeSchedulerStatus {
    const today = localDay(probe.nowMs)
    const lastDiaryDate = maxCalendarDate(this.lastDiaryDate, probe.persistedLatestDiaryDate)
    const lastDreamDate = maxCalendarDate(this.lastDreamDate, probe.latestDreamDay)
    const cachedReason = this.lastSkipReason
    const cachedStillValid = cachedReason !== null
      && !LIVE_GUARD_SKIP_REASONS.has(cachedReason)
      && (this.lastSkipDay === null || this.lastSkipDay === today)
    const effectiveError = cachedStillValid ? this.lastError : null
    let lastSkipReason: CompanionLifeSchedulerReason | null
    if (!probe.autoEnabled) {
      lastSkipReason = 'disabled'
    } else if (probe.silentMode) {
      lastSkipReason = 'silent_mode'
    } else if (probe.dndActive) {
      lastSkipReason = 'dnd'
    } else if (probe.l0FocusActive) {
      lastSkipReason = 'l0_focus'
    } else if (this.lastRunAt === null && probe.nowMs < probe.bootGraceUntil) {
      lastSkipReason = 'startup_grace'
    } else if (cachedStillValid) {
      lastSkipReason = cachedReason
    } else if (probe.hasDiaryToday) {
      lastSkipReason = 'already_ran_today'
    } else {
      lastSkipReason = null
    }
    return {
      autoEnabled: probe.autoEnabled,
      lastRunAt: this.lastRunAt,
      lastDiaryDate,
      lastDreamDate,
      lastSkipReason,
      lastError: lastSkipReason === 'model_error' || lastSkipReason === 'budget_exhausted' ? effectiveError : null,
      nextWakeupAt: probe.nextWakeupAt,
    }
  }
}

/** 单个后台生活槽位的到期检查候选描述符。 */
export interface DueScheduleCandidate {
  readonly slot: CompanionScheduleSlot
  readonly enabled: boolean
  readonly marker: string
  readonly kind: CompanionGenerationKind
  readonly targetDate: string
  readonly isDue: (snap: LifeSchedulerSnapshot, currentSettings: LifeSettings) => boolean
}

/** 计算给定生活快照与退避状态下一次需要唤醒的精确毫秒时间戳。 */
export function computeNextLifeWakeupAt(params: {
  readonly safeNow: number
  readonly today: string
  readonly tomorrow: string
  readonly overview: LifeSchedulerSnapshot
  readonly slotFailureCooldowns: ReadonlyMap<CompanionScheduleSlot, { readonly day: string; readonly nextRetryAt: number }>
  readonly dreamRetryBySession?: ReadonlyMap<string, { readonly day: string; readonly attempts: number; readonly nextRetryAt: number }>
  readonly checkCooldownUntil: number
  readonly bootGraceUntil: number
  readonly latestSessionActivityAt?: number
  readonly hasScheduleDrift?: boolean
}): number | null {
  const {
    safeNow, today, tomorrow, overview, slotFailureCooldowns, dreamRetryBySession,
    checkCooldownUntil, bootGraceUntil, latestSessionActivityAt = 0, hasScheduleDrift = false,
  } = params
  const settings = overview.settings
  const d = new Date(safeNow)
  const startOfToday = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime()
  const startOfTomorrow = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime()
  const atLocalHour = (baseDayStart: number, hour: number): number => (
    baseDayStart + Math.max(0, Math.min(23, Math.trunc(hour))) * 3_600_000
  )
  const clampWithCooldown = (slot: CompanionScheduleSlot, targetAt: number): number => {
    const cd = slotFailureCooldowns.get(slot)
    return cd !== undefined && cd.day === today && cd.nextRetryAt > targetAt ? cd.nextRetryAt : targetAt
  }
  const candidates: number[] = []
  if (settings.scheduleEnabled) {
    const evolveHours = resolveEffectiveScheduleEvolveHours(settings.scheduleEvolveHours, hasScheduleDrift)
    const rawWake = Number.isFinite(overview.schedule.wakeHour) ? overview.schedule.wakeHour : 9
    const wakeHour = Math.min(23, Math.max(0, Math.trunc(rawWake)))
    const lastScheduleAt = overview.schedule.source === builtinLifeSource
      ? 0
      : Math.max(overview.schedule.evolvedAt, overview.schedule.updatedAt)
    if (hasScheduleEvolutionSignal(overview, lastScheduleAt, latestSessionActivityAt, hasScheduleDrift)) {
      if (evolveHours < 24) {
        candidates.push(clampWithCooldown('schedule', lastScheduleAt === 0 ? safeNow : Math.max(safeNow, lastScheduleAt + evolveHours * 3_600_000)))
      } else if (evolveHours === 24) {
        const dueAt = lastScheduleAt !== 0 && localDay(lastScheduleAt) === today
          ? atLocalHour(startOfTomorrow, wakeHour)
          : Math.max(safeNow, atLocalHour(startOfToday, wakeHour))
        candidates.push(clampWithCooldown('schedule', dueAt))
      } else {
        const nextInterval = lastScheduleAt === 0 ? safeNow : lastScheduleAt + evolveHours * 3_600_000
        candidates.push(clampWithCooldown('schedule', Math.max(safeNow, nextInterval, atLocalHour(startOfToday, wakeHour))))
      }
    }
  }
  if (settings.dayplanEnabled) {
    const dayplanDate = settings.dayplanHour >= 12 ? tomorrow : today
    const existingPlan = settings.dayplanHour >= 12 ? overview.tomorrow : overview.today
    const needsDayplan = existingPlan === null || existingPlan.date !== dayplanDate || existingPlan.source === builtinLifeSource
    const dueAt = needsDayplan
      ? Math.max(safeNow, atLocalHour(startOfToday, settings.dayplanHour))
      : atLocalHour(startOfTomorrow, settings.dayplanHour)
    candidates.push(clampWithCooldown('dayplan', dueAt))
  }
  if (settings.diaryEnabled) {
    const dueAt = !overview.hasDiaryForDate(today)
      ? Math.max(safeNow, atLocalHour(startOfToday, settings.diaryHour))
      : atLocalHour(startOfTomorrow, settings.diaryHour)
    candidates.push(clampWithCooldown('diary', dueAt))
  }
  if (settings.reviewEnabled) {
    const weeklyKey = periodKey('weekly', today)
    const isoWeekday = toIsoWeekday(d.getDay())
    const targetIsoWeekday = toIsoWeekday(settings.reviewWeeklyDay)
    if (!overview.hasReview('weekly', weeklyKey)) {
      const dayDelta = Math.max(0, targetIsoWeekday - isoWeekday)
      const baseDay = new Date(d.getFullYear(), d.getMonth(), d.getDate() + dayDelta, 0, 0, 0, 0).getTime()
      candidates.push(clampWithCooldown('review-weekly', Math.max(safeNow, atLocalHour(baseDay, settings.diaryHour))))
    }
    const monthlyKey = periodKey('monthly', today)
    const monthlyDiaryCount = overview.countDiariesInMonth?.(monthlyKey) ?? 0
    if (!overview.hasReview('monthly', monthlyKey) && monthlyDiaryCount >= MIN_MONTHLY_REVIEW_DIARIES) {
      const dayDelta = Math.max(0, settings.reviewMonthlyDay - d.getDate())
      const baseDay = new Date(d.getFullYear(), d.getMonth(), d.getDate() + dayDelta, 0, 0, 0, 0).getTime()
      candidates.push(clampWithCooldown('review-monthly', Math.max(safeNow, atLocalHour(baseDay, settings.diaryHour))))
    }
  }
  if (dreamRetryBySession !== undefined) {
    for (const retry of dreamRetryBySession.values()) {
      if (retry.day === today && retry.attempts < MAX_DREAM_RETRY_ATTEMPTS && Number.isFinite(retry.nextRetryAt)) {
        candidates.push(Math.max(safeNow, retry.nextRetryAt))
      }
    }
  }
  if (candidates.length === 0) return null
  return Math.max(Math.min(...candidates), checkCooldownUntil, bootGraceUntil)
}

/** 构造本次后台静默检查的 5 个生活槽位候选及最新状态重验谓词。 */
export function buildDueScheduleCandidates(params: {
  readonly safeNow: number
  readonly today: string
  readonly tomorrow: string
  readonly settings: LifeSettings
  readonly latestSessionActivityAt?: number
  readonly hasScheduleDrift?: boolean
}): readonly DueScheduleCandidate[] {
  const { safeNow, today, tomorrow, settings, latestSessionActivityAt = 0, hasScheduleDrift = false } = params
  const localDate = new Date(safeNow)
  const hour = localDate.getHours()
  const isoWeekday = toIsoWeekday(localDate.getDay())
  const dayOfMonth = localDate.getDate()
  const isScheduleDue = (currentOverview: LifeSchedulerSnapshot, currentSettings: LifeSettings): boolean => {
    const evolveHours = resolveEffectiveScheduleEvolveHours(currentSettings.scheduleEvolveHours, hasScheduleDrift)
    const rawWake = Number.isFinite(currentOverview.schedule.wakeHour) ? currentOverview.schedule.wakeHour : 9
    const wakeHour = Math.min(23, Math.max(0, Math.trunc(rawWake)))
    const lastScheduleAt = currentOverview.schedule.source === builtinLifeSource
      ? 0
      : Math.max(currentOverview.schedule.evolvedAt, currentOverview.schedule.updatedAt)
    if (!hasScheduleEvolutionSignal(currentOverview, lastScheduleAt, latestSessionActivityAt, hasScheduleDrift)) {
      return false
    }
    if (evolveHours < 24) return lastScheduleAt === 0 || safeNow - lastScheduleAt >= evolveHours * 3_600_000
    if (evolveHours === 24) return hour >= wakeHour && (lastScheduleAt === 0 || localDay(lastScheduleAt) !== today)
    return hour >= wakeHour && (lastScheduleAt === 0 || safeNow - lastScheduleAt >= evolveHours * 3_600_000)
  }
  const dayplanDate = settings.dayplanHour >= 12 ? tomorrow : today
  const isDayplanDue = (currentOverview: LifeSchedulerSnapshot, currentSettings: LifeSettings): boolean => {
    if (hour < currentSettings.dayplanHour) return false
    if ((currentSettings.dayplanHour >= 12 ? tomorrow : today) !== dayplanDate) return false
    const existingPlan = currentSettings.dayplanHour >= 12 ? currentOverview.tomorrow : currentOverview.today
    return existingPlan === null || existingPlan.date !== dayplanDate || existingPlan.source === builtinLifeSource
  }
  const isDiaryDue = (currentOverview: LifeSchedulerSnapshot, currentSettings: LifeSettings): boolean => (
    hour >= currentSettings.diaryHour && !currentOverview.hasDiaryForDate(today)
  )
  const weeklyKey = periodKey('weekly', today)
  const isWeeklyReviewDue = (currentOverview: LifeSchedulerSnapshot, currentSettings: LifeSettings): boolean => {
    const targetIsoWeekday = toIsoWeekday(currentSettings.reviewWeeklyDay)
    return (isoWeekday > targetIsoWeekday || (isoWeekday === targetIsoWeekday && hour >= currentSettings.diaryHour))
      && !currentOverview.hasReview('weekly', weeklyKey)
  }
  const monthlyKey = periodKey('monthly', today)
  const isMonthlyReviewDue = (currentOverview: LifeSchedulerSnapshot, currentSettings: LifeSettings): boolean => {
    const windowReached = dayOfMonth > currentSettings.reviewMonthlyDay
      || (dayOfMonth === currentSettings.reviewMonthlyDay && hour >= currentSettings.diaryHour)
    if (!windowReached || currentOverview.hasReview('monthly', monthlyKey)) return false
    const monthlyDiaryCount = currentOverview.countDiariesInMonth?.(monthlyKey) ?? 0
    return monthlyDiaryCount >= MIN_MONTHLY_REVIEW_DIARIES
  }
  const scheduleEvolveHours = resolveEffectiveScheduleEvolveHours(settings.scheduleEvolveHours, hasScheduleDrift)
  const scheduleMarker = scheduleEvolveHours < 24 ? `schedule:${today}:${String(Math.floor(hour / scheduleEvolveHours))}` : `schedule:${today}`
  return [
    { slot: 'schedule', enabled: settings.scheduleEnabled, marker: scheduleMarker, kind: 'schedule', targetDate: today, isDue: isScheduleDue },
    { slot: 'dayplan', enabled: settings.dayplanEnabled && hour >= settings.dayplanHour, marker: `dayplan:${dayplanDate}`, kind: 'dayplan', targetDate: dayplanDate, isDue: isDayplanDue },
    { slot: 'diary', enabled: settings.diaryEnabled, marker: `diary:${today}`, kind: 'diary', targetDate: today, isDue: isDiaryDue },
    { slot: 'review-weekly', enabled: settings.reviewEnabled, marker: `review-weekly:${weeklyKey}`, kind: 'weekly', targetDate: today, isDue: isWeeklyReviewDue },
    { slot: 'review-monthly', enabled: settings.reviewEnabled, marker: `review-monthly:${monthlyKey}`, kind: 'monthly', targetDate: today, isDue: isMonthlyReviewDue },
  ]
}
