/** Localized zh/en copy and pure formatting helpers for companion diary, scheduler status, and todo/promise UX. */
import type { CompanionLifeSchedulerReason } from '@deepseek-ai/dsh-avenlo-companion/types'

/** Supported UI locales for companion diary and todo extensions. */
export type DiaryLocale = 'zh' | 'en'

/** Semantic tone category for nightly scheduler telemetry readouts. */
export type SchedulerStatusTone = 'success' | 'info' | 'warn' | 'error' | 'muted'

/** Chinese UI strings owned outside `locales.ts`. */
export const companionDiaryZh = {
  latestDiaryHeading: '最新日记',
  latestDiaryCount: '共 {count} 篇',
  latestDiaryReadAll: '阅读全部日记',
  latestDiaryEmptyTitle: '还没有日记 · 写下今天的第一篇吧',
  latestDiaryEmptyHint: '日常对话与每晚定时安排，都会把有温度的片段留在这里。',
  latestDiaryWriteFirst: '写下第一篇日记',
  latestDiaryWriting: '正在写日记…',
  latestDiaryOpenLife: '前往生活页',
  latestDiaryStoredSummary: '已有 {count} 篇日记保存在「生活」页，随时可以翻阅。',
  schedulerLastDiary: '上次日记 {date}',
  schedulerNextRun: '下次计划 {time}',
  schedulerTomorrowPrefix: '明日 ',
  schedulerSyncing: '正在同步定时状态…',
  schedulerReady: '已开启自动安排',
  schedulerReasonDisabled: '已手动关闭',
  schedulerReasonStartupGrace: '启动准备中',
  schedulerReasonSilentMode: '静默免打扰中已跳过',
  schedulerReasonDnd: '勿扰时段已跳过',
  schedulerReasonL0Focus: '专注时段暂缓',
  schedulerReasonBudgetExhausted: '今日额度已用完',
  schedulerReasonModelError: '上次模型调用失败',
  schedulerReasonNoIdleSession: '等待空闲对话',
  schedulerReasonAlreadyRanToday: '今日日记已完成',
  schedulerReasonCompleted: '自动安排运行正常',
  diaryFilterLabel: '筛选日记',
  diaryFilterPlaceholder: '按日期或关键词筛选日记…',
  diaryFilterClear: '清空筛选',
  diaryFilterEmpty: '没有符合筛选条件的日记。',
  diaryFilterCount: '显示 {shown} / 共 {total} 篇',
  todoOverdueCount: '{count} 项已逾期',
  promiseOverdueBadge: '已逾期',
  promiseManageInLife: '在生活中管理',
} as const

/** Strictly typed locale key union for companion diary/todo UI copy. */
export type CompanionDiaryLocaleKey = keyof typeof companionDiaryZh

/** English UI strings aligned 1:1 with {@link companionDiaryZh}. */
export const companionDiaryEn: Record<CompanionDiaryLocaleKey, string> = {
  latestDiaryHeading: 'Latest diary',
  latestDiaryCount: '{count} entries',
  latestDiaryReadAll: 'Read all diaries',
  latestDiaryEmptyTitle: 'No diaries yet · Write today’s first entry',
  latestDiaryEmptyHint: 'Daily chats and nightly auto-writing keep warm moments here.',
  latestDiaryWriteFirst: 'Write first diary',
  latestDiaryWriting: 'Writing diary…',
  latestDiaryOpenLife: 'Open Life',
  latestDiaryStoredSummary: '{count} diary entries are saved in Life, ready to read anytime.',
  schedulerLastDiary: 'Last diary {date}',
  schedulerNextRun: 'Next run {time}',
  schedulerTomorrowPrefix: 'Tomorrow ',
  schedulerSyncing: 'Syncing schedule…',
  schedulerReady: 'Auto-schedule ready',
  schedulerReasonDisabled: 'Turned off',
  schedulerReasonStartupGrace: 'Starting up',
  schedulerReasonSilentMode: 'Skipped (silent mode)',
  schedulerReasonDnd: 'Skipped (Do Not Disturb)',
  schedulerReasonL0Focus: 'Deferred (focus mode)',
  schedulerReasonBudgetExhausted: 'Daily budget reached',
  schedulerReasonModelError: 'Last model call failed',
  schedulerReasonNoIdleSession: 'Waiting for idle chat',
  schedulerReasonAlreadyRanToday: 'Today’s diary done',
  schedulerReasonCompleted: 'Auto-schedule active',
  diaryFilterLabel: 'Filter diaries',
  diaryFilterPlaceholder: 'Filter diaries by date or keyword…',
  diaryFilterClear: 'Clear filter',
  diaryFilterEmpty: 'No diaries match this filter.',
  diaryFilterCount: 'Showing {shown} of {total}',
  todoOverdueCount: '{count} overdue',
  promiseOverdueBadge: 'Overdue',
  promiseManageInLife: 'Manage in Life',
}

/** Map each backend scheduler skip reason to its localized human-friendly label key. */
export const SCHEDULER_REASON_KEYS: Readonly<Record<CompanionLifeSchedulerReason, CompanionDiaryLocaleKey>> = {
  disabled: 'schedulerReasonDisabled',
  startup_grace: 'schedulerReasonStartupGrace',
  silent_mode: 'schedulerReasonSilentMode',
  dnd: 'schedulerReasonDnd',
  l0_focus: 'schedulerReasonL0Focus',
  budget_exhausted: 'schedulerReasonBudgetExhausted',
  model_error: 'schedulerReasonModelError',
  no_idle_session: 'schedulerReasonNoIdleSession',
  already_ran_today: 'schedulerReasonAlreadyRanToday',
  completed: 'schedulerReasonCompleted',
}

/** Map each backend scheduler skip reason to a restrained semantic tone. */
export const SCHEDULER_REASON_TONES: Readonly<Record<CompanionLifeSchedulerReason, SchedulerStatusTone>> = {
  disabled: 'muted',
  startup_grace: 'info',
  silent_mode: 'muted',
  dnd: 'muted',
  l0_focus: 'info',
  budget_exhausted: 'warn',
  model_error: 'error',
  no_idle_session: 'info',
  already_ran_today: 'success',
  completed: 'success',
}

/**
 * Detect UI locale (`'zh'` or `'en'`) from a sample translated string without touching `locales.ts`.
 * @param probeText - Translated string from a known key such as `t('close')` or `t('lifeCancel')`.
 * @returns `'zh'` when CJK characters are present or key fell back verbatim; otherwise `'en'`.
 */
export function detectDiaryLocale(probeText: string): DiaryLocale {
  const trimmed = probeText.trim()
  if (trimmed === 'close' || trimmed === 'lifeCancel') return 'zh'
  return /[\u4e00-\u9fff]/u.test(trimmed) ? 'zh' : 'en'
}

/**
 * Format a localized companion diary/todo string with safe placeholder interpolation.
 * @param locale - Target locale (`'zh'` or `'en'`).
 * @param key - Dictionary key from {@link companionDiaryZh}.
 * @param params - Optional interpolation parameters.
 * @returns Interpolated localized string.
 */
export function translateDiary(
  locale: DiaryLocale,
  key: CompanionDiaryLocaleKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  const dict = locale === 'en' ? companionDiaryEn : companionDiaryZh
  let output: string = dict[key]
  if (locale === 'en' && key === 'latestDiaryCount' && params?.count === 1) {
    output = '1 entry'
  }
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) {
      output = output.replaceAll(`{${name}}`, String(value))
    }
  }
  return output
}

/**
 * Truncate text by Unicode code points so UTF-16 surrogate pairs are never split.
 * @param raw - Input text to bound.
 * @param maxCodePoints - Maximum number of code points before appending ellipsis.
 * @returns Trimmed, surrogate-safe bounded string.
 */
export function truncateSurrogateSafe(raw: string, maxCodePoints: number): string {
  const cleaned = raw.replace(/\s+/gu, ' ').trim()
  const chars = Array.from(cleaned)
  if (chars.length <= maxCodePoints) return cleaned
  return `${chars.slice(0, Math.max(1, maxCodePoints - 1)).join('')}…`
}

/**
 * Format the scheduler's next wakeup timestamp as a concise local time (`HH:MM`, with day prefix when not today).
 * @param nextWakeupAt - Unix millisecond timestamp or `null`.
 * @param locale - Target UI locale.
 * @param nowMs - Optional reference timestamp for deterministic testing.
 * @returns Formatted schedule time string, or `null` when unavailable.
 */
export function formatSchedulerNextWakeup(
  nextWakeupAt: number | null,
  locale: DiaryLocale,
  nowMs: number = Date.now(),
): string | null {
  if (nextWakeupAt === null || !Number.isFinite(nextWakeupAt) || nextWakeupAt <= 0) return null
  const target = new Date(nextWakeupAt)
  if (Number.isNaN(target.getTime())) return null
  const pad = (value: number): string => String(value).padStart(2, '0')
  const timeText = `${pad(target.getHours())}:${pad(target.getMinutes())}`
  const now = new Date(nowMs)
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startTarget = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime()
  const dayDiff = Math.round((startTarget - startToday) / 86_400_000)
  if (dayDiff === 0) return timeText
  if (dayDiff === 1) return `${translateDiary(locale, 'schedulerTomorrowPrefix')}${timeText}`
  return `${pad(target.getMonth() + 1)}-${pad(target.getDate())} ${timeText}`
}
