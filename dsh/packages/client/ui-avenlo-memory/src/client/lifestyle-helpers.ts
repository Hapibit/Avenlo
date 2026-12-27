/** 搭子身体、生活与日程面板共享的类型、色板常量、日期计算及里程碑派生纯函数。 */
import type {
  BodyAction,
  BodyOverview,
  BodyUpdate,
  DayPlan,
  DayPlanItem,
  LifeCommand,
  LifeHistoryTarget,
  LifeOverview,
} from '@deepseek-ai/dsh-avenlo-companion/types'
import type { LifeKey } from './lifestyle-locales.ts'
import type {
  CompanionBodyActionOutcome,
  CompanionRelationshipMilestone,
  CompanionRootSessionOption,
} from './types.ts'

/** 生活与身体子面板使用的本地化翻译函数。 */
export type Translate = (key: LifeKey, params?: Record<string, string | number>) => string

/** 允许从面板触发的模拟内容生成动作类型。 */
export type Generation = 'diary' | 'daily' | 'weekly' | 'monthly' | 'dayplan' | 'tomorrow' | 'schedule'

/** 面板单飞可取消操作队列执行器。 */
export type Run = (
  operation: (signal: AbortSignal) => Promise<void>,
  queued?: boolean,
  done?: () => void,
  quiet?: boolean,
) => void

/** 进度条组件支持的状态色调标识。 */
export type MeterTone = 'blue' | 'pink' | 'amber' | 'green' | 'orange' | 'rose' | 'violet' | 'slate'

/** 身体、生活、日程页共用的宿主快照及有取消语义的操作。 */
export interface LifestylePanelsProps {
  currentDay?: string | undefined
  active?: boolean
  locale?: string | undefined
  actionSessionId?: string | undefined
  sessionOptions?: readonly CompanionRootSessionOption[] | undefined
  readDayPlan?: (date: string, signal: AbortSignal) => Promise<DayPlan | null>
  tab: 'body' | 'life' | 'schedule' | 'qq'
  qqRemote?: import('./contract/qq-contract.ts').QqCompanionUiRemote | undefined
  qqPane?: import('./contract/qq-contract.ts').QqCompanionPaneComponent | undefined
  life: LifeOverview | undefined
  body: BodyOverview | undefined
  milestones?: readonly CompanionRelationshipMilestone[] | undefined
  loading: boolean
  error?: string | undefined
  t: Translate
  ready: boolean
  canGenerate: boolean
  onLife: (command: LifeCommand, signal: AbortSignal) => Promise<void>
  onConfigureAutoSchedule?: ((enabled: boolean, sessionId: string | null, signal: AbortSignal) => Promise<void>) | undefined
  removeLifeHistory?: (target: LifeHistoryTarget, signal: AbortSignal) => Promise<void>
  onBody: (patch: BodyUpdate, signal: AbortSignal) => Promise<void>
  onBodyAction: (action: BodyAction, signal: AbortSignal) => Promise<CompanionBodyActionOutcome | void>
  onGenerate?: (kind: Generation, date: string, signal: AbortSignal) => Promise<void>
  onRefresh: () => void
  onMonthChange?: ((month: string) => void) | undefined
}

/** 模拟生理周期各阶段对应的本地化键映射。 */
export const phaseKeys = {
  period: 'lifePhasePeriod',
  follicular: 'lifePhaseFollicular',
  ovulation: 'lifePhaseOvulation',
  luteal: 'lifePhaseLuteal',
  pms: 'lifePhasePms',
} as const

/** 复盘周期类型对应的本地化键映射。 */
export const reviewKeys = {
  daily: 'lifeDaily',
  weekly: 'lifeWeekly',
  monthly: 'lifeMonthly',
} as const

/** 身体衍生情绪维度键到中文界面标签键的映射。 */
export const stateLabels: Record<string, LifeKey> = {
  energy: 'lifeEnergy',
  valence: 'lifeValence',
  clinginess: 'lifeCloseness',
  irritability: 'lifeIrritability',
  loneliness: 'lifeLoneliness',
  dominance: 'lifeDominance',
}

/** 生理递质与情绪衍生指标对应的进度条色板映射。 */
export const metricTones: Record<string, MeterTone> = {
  dopamine: 'blue',
  oxytocin: 'pink',
  cortisol: 'amber',
  serotonin: 'green',
  noradrenaline: 'orange',
  energy: 'green',
  valence: 'pink',
  clinginess: 'pink',
  irritability: 'rose',
  loneliness: 'violet',
  dominance: 'violet',
  endorphin: 'green',
  vasopressin: 'violet',
  melatonin: 'violet',
  adrenaline: 'orange',
  acetylcholine: 'blue',
  anger: 'rose',
  resentment: 'amber',
  fear: 'rose',
  worry: 'amber',
  dread: 'violet',
  soothe: 'green',
}

/**
 * 将原始 0–1（或 0–100）耗损数值归一化到 [0, 1] 区间。
 * @param raw - 原始体征数值。
 * @returns 夹逼后的 [0, 1] 耗损比例。
 */
export function clampVitalUnit(raw: number): number {
  if (!Number.isFinite(raw)) return 0
  const scaled = raw > 1 ? raw / 100 : raw
  return Math.max(0, Math.min(1, scaled))
}

/**
 * 将饥饿、口渴、困倦等耗损值统一转换为正向直观的储备百分比（饱腹度、水分、精力）。
 * @param raw - 0–1（或 0–100）耗损值。
 * @returns 0–100 的正向储备百分比，数值越高状态越好。
 */
export function vitalReservePercent(raw: number): number {
  return Math.round((1 - clampVitalUnit(raw)) * 100)
}

/** 活力是情绪衍生指标，告警阈值独立于饱腹度、水分和精力等身体储备。 */
export function energyTone(percent: number): MeterTone {
  return percent < 25 ? 'rose' : percent < 45 ? 'amber' : 'green'
}

/**
 * 将正向身体储备百分比（饱腹度、水分、精力）映射为统一的语义进度条色调。
 * @param percent - 0–100 的正向储备百分比，数值越高状态越好。
 * @returns `< 30` 返回偏低警示 `'rose'`，`30..55` 返回温和提醒 `'amber'`，`> 55` 返回健康 `'green'`。
 */
export function physicalVitalTone(percent: number): MeterTone {
  if (percent < 30) return 'rose'
  if (percent <= 55) return 'amber'
  return 'green'
}

/**
 * 将烦躁、孤独感等负向压力指标映射为克制的语义进度条色调。
 * @param value - 0–100 的压力强度数值。
 * @returns `< 40` 返回平静 `'slate'`，`40..70` 返回中度提醒 `'amber'`，`> 70` 返回高压警示 `'rose'`。
 */
export function stressTone(value: number): MeterTone {
  if (value > 70) return 'rose'
  if (value >= 40) return 'amber'
  return 'slate'
}

// Host 目前只提供情绪名称；按含义着色，排序变化时保留同一外观。
/**
 * 按情绪标签语义映射展示 Tag 色调，避免受排序变动影响外观。
 * @param label - 宿主返回的情绪文本标签。
 * @returns 通用 Tag 状态与更细的情绪分组，供体征和日记共用。
 */
export function emotionTone(label: string): {
  tone: 'info' | 'success' | 'warning' | 'neutral'
  mood: 'calm' | 'safe' | 'happy' | 'warm' | 'sleepy' | 'tender' | 'tense' | 'subdued' | 'unknown'
} {
  switch (label.trim().toLowerCase()) {
    case '平静':
    case '轻松':
    case 'calm':
    case 'peaceful':
      return { tone: 'info', mood: 'calm' }
    case '安心':
    case 'safe':
    case 'reassured':
      return { tone: 'success', mood: 'safe' }
    case '幸福':
    case 'happy':
    case 'happiness':
    case '满足':
    case 'content':
    case 'satisfied':
    case '开心':
    case '愉悦':
    case 'cheerful':
      return { tone: 'warning', mood: 'happy' }
    case '温暖':
    case 'warm':
    case '兴奋':
      return { tone: 'warning', mood: 'warm' }
    case '困倦':
    case '疲惫':
    case 'sleepy':
    case 'tired':
    case '累坏':
      return { tone: 'warning', mood: 'sleepy' }
    case '心动':
    case '害羞':
      return { tone: 'info', mood: 'tender' }
    case '焦虑':
    case '惊慌':
    case '恼火':
    case '饿怒':
    case '生气':
    case '担心':
    case '吃醋':
      return { tone: 'warning', mood: 'tense' }
    case '委屈':
    case '低落':
    case '想哭':
    case '害怕':
    case '恐惧':
    case '冷战':
      return { tone: 'neutral', mood: 'subdued' }
    default:
      return { tone: 'neutral', mood: 'unknown' }
  }
}

const pad = (value: number) => String(value).padStart(2, '0')

/**
 * 格式化给定日期对象为本地公历 YYYY-MM-DD 字符串。
 * @param date - 目标日期实例，默认当前时间。
 * @returns 本地公历日期键。
 */
export function localDay(date = new Date()): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * 将 YYYY-MM-DD 日期字符串按指定天数偏移，超出支持历法范围返回空字符串。
 * @param date - 起始 YYYY-MM-DD 日期。
 * @param days - 偏移天数（可正可负）。
 * @returns 偏移后的本地公历日期，越界时为空字符串。
 */
export function shiftDay(date: string, days: number): string {
  const value = new Date(`${date}T12:00:00`)
  value.setDate(value.getDate() + days)
  return value.getFullYear() < 1 || value.getFullYear() > 9999 ? '' : localDay(value)
}

/**
 * 将 YYYY-MM 月份字符串按指定月数偏移。
 * @param month - 起始 YYYY-MM 月份。
 * @param delta - 偏移月数（可正可负）。
 * @returns 偏移后的 YYYY-MM 字符串。
 */
export function shiftMonth(month: string, delta: number): string {
  const [year, number] = month.split('-').map(Number)
  if (year === undefined || number === undefined) return month
  const date = new Date(year, number - 1 + delta, 1)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`
}

/**
 * 将复盘周期键（日、ISO 周或月）解析为供编辑框预填的 YYYY-MM-DD 日期。
 * @param period - 复盘周期种类。
 * @param key - 存储中的复盘周期键。
 * @param fallback - 无法识别格式时的兜底日期。
 * @returns 对应的 YYYY-MM-DD 日期。
 */
export function reviewDay(period: 'daily' | 'weekly' | 'monthly', key: string, fallback: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/u.test(key)) return key
  if (period === 'monthly' && /^\d{4}-\d{2}$/u.test(key)) return `${key}-01`
  const week = /^(\d{4})-W(\d{2})$/u.exec(key)
  if (period === 'weekly' && week) {
    const date = new Date(Date.UTC(Number(week[1]), 0, 4))
    date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7) + (Number(week[2]) - 1) * 7)
    return date.toISOString().slice(0, 10)
  }
  return fallback
}

/**
 * 解析日程条目的 HH:MM 起止时间为一天内的分钟数，支持结束时间写为 24:00。
 * @param time - 时间字符串。
 * @param end - 是否按结束时间规则解析（允许 24:00）。
 * @returns 有效分钟数，非法格式返回 `null`。
 */
export function planMinute(time: string, end: boolean): number | null {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(time.trim())
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (minute > 59 || hour > 24 || (hour === 24 && (!end || minute !== 0))) return null
  return hour * 60 + minute
}

/**
 * 将以小时计（0–24，支持小数分钟）的作息时间格式化为 `HH:MM` 字符串。
 * @param hour - 0–24 的小时数值。
 * @returns 规范的 `HH:MM` 文本（如 `08:00`、`17:30`、`24:00`）。
 */
export function formatScheduleHour(hour: number): string {
  if (!Number.isFinite(hour)) return '00:00'
  const totalMinutes = Math.max(0, Math.min(24 * 60, Math.round(hour * 60)))
  const hh = Math.floor(totalMinutes / 60)
  const mm = totalMinutes % 60
  return `${pad(hh)}:${pad(mm)}`
}

/**
 * 解析 `HH:MM` 作息时段文本为 0–24 的小时数值，支持结束时间写为 `24:00`。
 * @param time - 待解析的时间字符串。
 * @param allowEndOfDay - 是否允许 `24:00`。
 * @returns 有效小时数值，非法格式返回 `null`。
 */
export function parseScheduleHour(time: string, allowEndOfDay: boolean): number | null {
  const minutes = planMinute(time, allowEndOfDay)
  if (minutes === null) return null
  return Math.round((minutes / 60) * 10000) / 10000
}

const RAW_UUID_SESSION_RE = /^(?:session-)?([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const LONG_OPAQUE_SESSION_RE = /^(?:session[-_:])([a-z0-9]{6})[a-z0-9-]{8,}$/iu

/**
 * 提取会话 ID 的简短可辨识尾标，避免在界面下拉框中裸露冗长 UUID。
 * @param id - 原始会话标识。
 * @returns 适合短标识展示的片段。
 */
export function shortSessionTag(id: string): string {
  const trimmed = id.trim()
  const uuidMatch = RAW_UUID_SESSION_RE.exec(trimmed)
  if (uuidMatch?.[1] !== undefined) return uuidMatch[1].slice(0, 6)
  const opaqueMatch = LONG_OPAQUE_SESSION_RE.exec(trimmed)
  if (opaqueMatch?.[1] !== undefined) return opaqueMatch[1]
  return trimmed.length > 16 ? trimmed.slice(0, 8) : trimmed
}

/**
 * 清理会话下拉项中的 `(<raw-session-id>)` 与裸 UUID 展示文本，保留易读标题。
 * @param id - 会话 ID。
 * @param rawLabel - 上游提供的展示文本。
 * @param shortTemplate - 当无可读标题时使用的短标识模板（含 `{short}`）。
 * @returns 面向用户的友好会话名称。
 */
export function formatFriendlySessionLabel(id: string, rawLabel: string | undefined, shortTemplate: string): string {
  const trimmedId = id.trim()
  let clean = (rawLabel ?? '').trim()
  if (trimmedId.length > 0 && clean.endsWith(`(${trimmedId})`)) {
    clean = clean.slice(0, clean.length - trimmedId.length - 2).trim()
  }
  if (clean.length === 0 || clean === trimmedId || RAW_UUID_SESSION_RE.test(clean) || LONG_OPAQUE_SESSION_RE.test(clean)) {
    const short = shortSessionTag(trimmedId || clean)
    return shortTemplate.replace('{short}', () => short)
  }
  return clean
}

/**
 * 校验单条手工日程活动项的时间顺序与非空活动名称。
 * @param item - 待检验的日程条目。
 * @returns 时间区间合法且活动名非空时为 `true`。
 */
export function validPlanItem(item: DayPlanItem): boolean {
  const start = planMinute(item.start, false)
  const end = planMinute(item.end, true)
  return start !== null
    && end !== null
    && start < end
    && item.activity.trim().length > 0
    && Array.from(item.activity).length <= 40
    && Array.from(item.location).length <= 40
    && Array.from(item.detail).length <= 160
    && Array.from(item.with).length <= 40
}

/**
 * 基于当前生活与身体只读快照派生关系里程碑列表。
 * @param life - 生活概览快照。
 * @param body - 可选身体概览快照。
 * @param t - 本地化文案翻译函数。
 * @returns 用于里程碑时间轴展示的只读里程碑数组。
 */
export function deriveLifeMilestones(
  life: Pick<LifeOverview, 'diary' | 'reviews' | 'promises'>,
  body: BodyOverview | undefined,
  t: Translate,
): readonly CompanionRelationshipMilestone[] {
  const firstDiary = life.diary.length > 0 ? life.diary[life.diary.length - 1] : undefined
  const keptPromises = life.promises.filter(item => item.status === 'done')
  const firstKept = keptPromises[0]
  const intimacy = body?.config.intimacy ?? 0
  return [
    {
      id: 'milestone-first-meet',
      title: t('lifeMilestoneFirstMeetTitle'),
      detail: t('lifeMilestoneFirstMeetDetail'),
      achieved: true,
    },
    {
      id: 'milestone-first-diary',
      title: t('lifeMilestoneFirstDiaryTitle'),
      detail: t('lifeMilestoneFirstDiaryDetail'),
      achieved: life.diary.length > 0,
      ...(firstDiary !== undefined && firstDiary.createdAt > 0 ? { achievedAt: firstDiary.createdAt } : {}),
    },
    {
      id: 'milestone-first-promise',
      title: t('lifeMilestoneFirstPromiseTitle'),
      detail: t('lifeMilestoneFirstPromiseDetail'),
      achieved: keptPromises.length > 0,
      ...(firstKept !== undefined && firstKept.doneAt > 0 ? { achievedAt: firstKept.doneAt } : {}),
    },
    {
      id: 'milestone-warm-bond',
      title: t('lifeMilestoneWarmBondTitle'),
      detail: t('lifeMilestoneWarmBondDetail'),
      achieved: intimacy >= 60 || life.diary.length >= 2,
    },
    {
      id: 'milestone-long-companion',
      title: t('lifeMilestoneLongCompanionTitle'),
      detail: t('lifeMilestoneLongCompanionDetail'),
      achieved: intimacy >= 180 || (life.diary.length >= 3 && life.reviews.length >= 1),
    },
  ]
}
