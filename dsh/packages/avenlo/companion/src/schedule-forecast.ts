/** 基于前 7 天历史（双时间流 + 8 维需求衰减 + 冷却豁免）的零 Token 第 8 天日程预测核心。 */
import {
  calendarDate,
  type ActivityDomain,
  type BuiltinDayPlanForecastHint,
  type DayPlan,
  type DiaryEntry,
  type HomeSchedule,
  type PromiseItem,
} from './life.ts'
import {
  classifyCompanionMoodTone,
  formatDayUtc,
  formatHalfHourClock,
  isNapActivityText,
  isNightSleepActivityText,
  isSleepActivityText,
  normalizeComparableText,
  parseClockMinutes,
} from './shared.ts'

export type { ActivityDomain } from './life.ts'

/** 可选的用户近 7 天本地脱敏小时节律摘要（严格不含窗口标题、URL 或进程名）。 */
export interface UserRhythm7dSummary {
  readonly sampleDays: number
  readonly totalBuckets: number
  readonly activeStartHour: number | null
  readonly activeEndHour: number | null
  readonly peakFocusHours: readonly number[]
  readonly peakRelaxHours: readonly number[]
  readonly pacingHint: string
}

/** 轻量模拟身体线索输入（仅用于调节第 8 天负荷与休息建议）。 */
export interface ForecastBodyInput {
  readonly enabled: boolean
  readonly phase: string | null
  readonly symptoms: readonly string[]
  readonly energy?: number | undefined
  readonly valence?: number | undefined
  readonly irritability?: number | undefined
}

/** `forecastDaySchedule` 的纯只读输入。 */
export interface ScheduleForecastInput {
  readonly targetDate: string
  readonly schedule: Pick<HomeSchedule, 'wakeHour' | 'sleepHour' | 'blocks'>
  readonly recentPlans: readonly DayPlan[]
  readonly recentDiaries?: readonly DiaryEntry[] | undefined
  readonly promises?: readonly PromiseItem[] | undefined
  readonly memoryDigest?: readonly string[] | undefined
  readonly body?: ForecastBodyInput | undefined
  readonly userRhythm?: UserRhythm7dSummary | undefined
}

/** 上周同星期几（`D-7`）结构锚点。 */
export interface SameWeekdayAnchor {
  readonly date: string
  readonly title: string
  readonly mood: string
  readonly keyActivities: readonly string[]
  readonly keyLocations: readonly string[]
  readonly weightedByOwnerEdit: boolean
}

/** 第 8 天结构化日程预测画像（继承零 Token 兜底契约）。 */
export interface Day8ScheduleForecast extends BuiltinDayPlanForecastHint {
  readonly targetDate: string
  readonly weekday: number
  readonly isWeekend: boolean
  readonly confidence: number
  readonly predictedWakeClock: string
  readonly predictedSleepClock: string
  readonly sameWeekdayAnchor: SameWeekdayAnchor | null
  readonly preferredDomains: readonly ActivityDomain[]
  readonly domainShares: Readonly<Record<ActivityDomain, number>>
  readonly positiveLocations: readonly string[]
  readonly continuingThreads: readonly string[]
  readonly cooledActivities: readonly string[]
  readonly cooledPairs: readonly string[]
  readonly exemptWeeklyHabits: readonly string[]
  readonly userRhythmHint: string | null
}

const DAY_MS = 86_400_000
const ACTIVE_DOMAINS: readonly Exclude<ActivityDomain, 'rest'>[] = [
  'focus',
  'create',
  'read',
  'outdoor',
  'life_care',
  'social',
  'relax',
]

const DOMAIN_LABELS: Readonly<Record<ActivityDomain, string>> = {
  focus: '专注推进',
  create: '灵感手作',
  read: '阅读输入',
  outdoor: '户外换景',
  life_care: '生活照料',
  social: '轻互动陪伴',
  relax: '放松放空',
  rest: '睡眠休整',
}

const TARGET_DOMAIN_SHARES_WEEKDAY: Readonly<Record<Exclude<ActivityDomain, 'rest'>, number>> = {
  focus: 0.28,
  create: 0.14,
  read: 0.14,
  outdoor: 0.14,
  life_care: 0.14,
  social: 0.06,
  relax: 0.10,
}

const TARGET_DOMAIN_SHARES_WEEKEND: Readonly<Record<Exclude<ActivityDomain, 'rest'>, number>> = {
  focus: 0.08,
  create: 0.18,
  read: 0.16,
  outdoor: 0.22,
  life_care: 0.14,
  social: 0.08,
  relax: 0.14,
}

const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const
const STOP_THREAD_RE = /^(?:夜间睡眠|夜间休息|睡前整理|睡前放松|睡前休闲|准备入睡|午餐与小憩|午餐与午休|醒来与早餐|起床与早餐|傍晚散步与晚餐|晚间充电|晚间休闲|还在睡|空档|发呆)$/u

/** 将夜间入睡小时统一映射到连续昼夜轴（`0..5` 点归算为 `24..29`，避免跨午夜被错误钳制到 `21:00`）。 */
export function toCircadianSleepHour(hour: number): number {
  if (!Number.isFinite(hour)) return 23
  const wrapped = ((hour % 24) + 24) % 24
  return wrapped < 6 ? wrapped + 24 : wrapped
}

/** 将连续昼夜轴入睡小时折回 `0..24` 标准小时（`24` 保留为 `24:00`，`24.5..28` 折回 `0.5..4`）。 */
function fromCircadianSleepHour(extendedHour: number): number {
  const rounded = Math.round(extendedHour * 2) / 2
  const clamped = Math.max(21, Math.min(28, rounded))
  return clamped > 24 ? clamped - 24 : clamped
}

/**
 * 将自由文本日常活动归类到 8 个正交生活维度之一。
 * @param activity - 活动标题。
 * @param detail - 可选活动细节。
 * @param location - 可选活动地点。
 * @returns 对应的正交生活维度。
 */
export function classifyActivityDomain(activity: string, detail = '', location = ''): ActivityDomain {
  const text = `${activity} ${detail}`.trim()
  if (isNightSleepActivityText(activity) || isNapActivityText(activity)) return 'rest'
  if (/散步|漫游|逛街|逛公园|外出|出门|骑行|跑步|运动|踏青|沿河走|沿河吹/u.test(text)) return 'outdoor'
  if (/手作|创作|画草图|小工具|小玩具|手工|涂鸦|摄影|写诗|作曲|折腾/u.test(text)) return 'create'
  if (/阅读|读书|看书|翻阅|杂学|绘本|画册|长文|闲书|摘抄|书店/u.test(text)) return 'read'
  if (/专注|工作|学习|项目|代码|架构|研究|梳理|规划|打磨|精修|归档|复盘|实验|排查|测试|调试|重构|写作|推进|钻研|原型/u.test(text)) return 'focus'
  if (/陪|聊|分享|提醒|约定|对话|互动|回应/u.test(text)) return 'social'
  if (/早餐|早饭|午餐|午饭|晚餐|晚饭|吃饭|简餐|做饭|慢炖|厨房|洗漱|整理桌面|收拾|浇花|绿植|家务|食材/u.test(text)) return 'life_care'
  if (/听歌|音乐|短片|电影|唱片|发呆|放空|休闲|放松|电台|充电|歇|拉伸|晒太阳|喝茶|咖啡时光/u.test(text)) return 'relax'
  if (/书店/u.test(location)) return 'read'
  if (/咖啡馆|公园|步道|小径/u.test(location)) return 'outdoor'
  return 'relax'
}

/**
 * 读取中文生活维度名称。
 * @param domain - 生活维度键。
 * @returns 适合提示词与界面展示的中文标签。
 */
export function activityDomainLabel(domain: ActivityDomain): string {
  return DOMAIN_LABELS[domain]
}

/** 从单日计划提取起床小时与连续昼夜轴入睡小时（原生支持 `00:00–01:00` 熬夜跨午夜日程）。 */
export function extractPlanWakeSleepHours(plan: Pick<DayPlan, 'items'>): {
  readonly wakeHour: number | null
  readonly sleepExtendedHour: number | null
} {
  let wakeHour: number | null = null
  let sleepExtendedHour: number | null = null
  let morningSleepStartMin: number | null = null
  for (const item of plan.items) {
    const startMin = parseClockMinutes(item.start, false)
    const endMin = parseClockMinutes(item.end, true)
    if (startMin === null || endMin === null) continue
    if (isNightSleepActivityText(item.activity) && startMin > 0 && startMin < 6 * 60 && morningSleepStartMin === null) {
      morningSleepStartMin = startMin
    }
    if (wakeHour === null && !isNightSleepActivityText(item.activity) && startMin >= 4 * 60 && startMin <= 13 * 60) {
      wakeHour = startMin / 60
    }
    if (isNightSleepActivityText(item.activity) && startMin >= 19 * 60) {
      sleepExtendedHour = startMin / 60
    }
  }
  if (sleepExtendedHour === null && morningSleepStartMin !== null) {
    sleepExtendedHour = 24 + morningSleepStartMin / 60
  }
  if (sleepExtendedHour === null) {
    for (let i = plan.items.length - 1; i >= 0; i -= 1) {
      const item = plan.items[i]
      if (item === undefined) continue
      const endMin = parseClockMinutes(item.end, true)
      if (endMin !== null && !isNightSleepActivityText(item.activity) && !isNapActivityText(item.activity) && endMin >= 19 * 60) {
        sleepExtendedHour = endMin / 60
        break
      }
    }
  }
  return { wakeHour, sleepExtendedHour }
}

function weightedMedian(entries: readonly { readonly value: number; readonly weight: number }[]): number | null {
  if (entries.length === 0) return null
  const sorted = [...entries].sort((a, b) => a.value - b.value)
  const totalWeight = sorted.reduce((sum, item) => sum + item.weight, 0)
  if (totalWeight <= 0) return null
  let acc = 0
  for (const item of sorted) {
    acc += item.weight
    if (acc >= totalWeight / 2) return item.value
  }
  return sorted.at(-1)?.value ?? null
}

/** 从历史日程截取 `[targetDate - 7d, targetDate - 1d]` 窗口并按日期降序去重，最多返回 `maxDays` 天。 */
export function sliceRecentWindowPlans(recentPlans: readonly DayPlan[], targetDate: string, maxDays = 7): DayPlan[] {
  const windowFrom = formatDayUtc(calendarDate(targetDate).getTime() - 7 * DAY_MS)
  const byDate = new Map<string, DayPlan>()
  for (const plan of recentPlans) {
    if (plan.date < windowFrom || plan.date >= targetDate) continue
    if (!byDate.has(plan.date)) byDate.set(plan.date, plan)
  }
  return [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, maxDays)
}

function analyzeMoodAndEnergy(
  diaries: readonly DiaryEntry[],
  windowFromDate: string,
  targetDate: string,
  targetMs: number,
  body: ForecastBodyInput | undefined,
): { readonly positiveDiaryDates: ReadonlySet<string>; readonly lowEnergyDay: boolean } {
  const positiveDiaryDates = new Set<string>()
  const recent3Boundary = formatDayUtc(targetMs - 3 * DAY_MS)
  let recentFatigueDays = 0
  for (const entry of diaries) {
    if (entry.date < windowFromDate || entry.date >= targetDate) continue
    const tone = classifyCompanionMoodTone(`${entry.moodLabel} ${entry.text.slice(0, 80)}`)
    if (tone === 'positive') positiveDiaryDates.add(entry.date)
    if (tone === 'fatigue' && entry.date >= recent3Boundary) recentFatigueDays += 1
  }
  const lowEnergyDay =
    (body?.energy !== undefined && body.energy < 38)
    || (body?.irritability !== undefined && body.irritability >= 60)
    || (body?.enabled === true && (body.phase === 'period' || body.phase === 'pms') && body.symptoms.length > 0)
    || recentFatigueDays >= 2
  return { positiveDiaryDates, lowEnergyDay }
}

function fitWeightedWakeSleep(params: {
  readonly windowPlans: readonly DayPlan[]
  readonly schedule: Pick<HomeSchedule, 'wakeHour' | 'sleepHour'>
  readonly targetMs: number
  readonly windowFromDate: string
  readonly isWeekend: boolean
  readonly lowEnergyDay: boolean
}): { readonly predictedWakeHour: number; readonly predictedSleepHour: number } {
  const { windowPlans, schedule, targetMs, windowFromDate, isWeekend, lowEnergyDay } = params
  const sampleDays = windowPlans.length
  const baseWake = isWeekend ? Math.min(10.5, schedule.wakeHour + 0.5) : schedule.wakeHour
  const baseSleepExt = toCircadianSleepHour(schedule.sleepHour) + (isWeekend ? 0.5 : 0)
  const priorWeight = sampleDays >= 4 ? 0.6 : 1.2
  const wakeSamples: { value: number; weight: number }[] = [{ value: baseWake, weight: priorWeight }]
  const sleepSamples: { value: number; weight: number }[] = [{ value: baseSleepExt, weight: priorWeight }]

  for (const plan of windowPlans) {
    const planUtc = calendarDate(plan.date)
    const daysAgo = Math.max(1, Math.round((targetMs - planUtc.getTime()) / DAY_MS))
    const planWeekend = planUtc.getUTCDay() === 0 || planUtc.getUTCDay() === 6
    const weight = (plan.date === windowFromDate ? 1.6 : planWeekend === isWeekend ? 1.15 : 0.35)
      * (plan.source === 'owner-ui' ? 2.0 : 1.0)
      * Math.exp(-0.22 * (daysAgo - 1))
    const { wakeHour, sleepExtendedHour } = extractPlanWakeSleepHours(plan)
    if (wakeHour !== null && wakeHour >= 5 && wakeHour <= 12) wakeSamples.push({ value: wakeHour, weight })
    if (sleepExtendedHour !== null && sleepExtendedHour >= 20 && sleepExtendedHour <= 29) {
      sleepSamples.push({ value: sleepExtendedHour, weight })
    }
  }

  let wake = weightedMedian(wakeSamples) ?? baseWake
  if (lowEnergyDay && wake < 9.5) wake = Math.min(9.5, wake + 0.5)
  const predictedWakeHour = Math.max(6, Math.min(11, Math.round(wake * 2) / 2))
  const predictedSleepHour = fromCircadianSleepHour(weightedMedian(sleepSamples) ?? baseSleepExt)
  return { predictedWakeHour, predictedSleepHour }
}

function computeDomainBalance(params: {
  readonly windowPlans: readonly DayPlan[]
  readonly targetMs: number
  readonly windowFromDate: string
  readonly isWeekend: boolean
  readonly lowEnergyDay: boolean
  readonly positiveDiaryDates: ReadonlySet<string>
}) {
  const { windowPlans, targetMs, windowFromDate, isWeekend, lowEnergyDay, positiveDiaryDates } = params
  const rawMinutes: Record<ActivityDomain, number> = {
    focus: 0, create: 0, read: 0, outdoor: 0, life_care: 0, social: 0, relax: 0, rest: 0,
  }
  const affinity: Record<Exclude<ActivityDomain, 'rest'>, number> = {
    focus: 0, create: 0, read: 0, outdoor: 0, life_care: 0, social: 0, relax: 0,
  }
  const daysSinceSeen: Record<Exclude<ActivityDomain, 'rest'>, number> = {
    focus: 8, create: 8, read: 8, outdoor: 8, life_care: 8, social: 8, relax: 8,
  }
  const domainsByDaysAgo = new Map<number, Set<Exclude<ActivityDomain, 'rest'>>>()
  const positiveLocationScores = new Map<string, number>()

  for (const plan of windowPlans) {
    const daysAgo = Math.max(1, Math.round((targetMs - calendarDate(plan.date).getTime()) / DAY_MS))
    const ownerWeight = plan.source === 'owner-ui' ? 2.0 : 1.0
    const diaryBoost = positiveDiaryDates.has(plan.date) ? 1.45 : 1.0
    const weeklyBoost = plan.date === windowFromDate ? 1.6 : 1.0
    const seenToday = new Set<Exclude<ActivityDomain, 'rest'>>()

    for (const item of plan.items) {
      const startMin = parseClockMinutes(item.start, false) ?? 0
      const endMin = parseClockMinutes(item.end, true) ?? startMin + 60
      const durationMin = Math.max(30, endMin - startMin)
      const domain = classifyActivityDomain(item.activity, item.detail, item.location)
      rawMinutes[domain] += durationMin
      if (domain === 'rest') continue
      seenToday.add(domain)
      if (daysAgo < daysSinceSeen[domain]) daysSinceSeen[domain] = daysAgo
      affinity[domain] += (durationMin / 60) * ownerWeight * diaryBoost * weeklyBoost
      const loc = item.location.trim()
      if (loc.length > 0 && (plan.source === 'owner-ui' || positiveDiaryDates.has(plan.date) || plan.date === windowFromDate)) {
        positiveLocationScores.set(loc, (positiveLocationScores.get(loc) ?? 0) + ownerWeight * diaryBoost * weeklyBoost)
      }
    }
    domainsByDaysAgo.set(daysAgo, seenToday)
  }

  const totalActive = ACTIVE_DOMAINS.reduce((sum, domain) => sum + rawMinutes[domain], 0)
  const totalAll = totalActive + rawMinutes.rest
  const domainShares: Record<ActivityDomain, number> = {
    focus: 0, create: 0, read: 0, outdoor: 0, life_care: 0, social: 0, relax: 0, rest: 0,
  }
  for (const domain of ACTIVE_DOMAINS) {
    domainShares[domain] = totalActive > 0 ? Math.round((rawMinutes[domain] / totalActive) * 100) / 100 : 0
  }
  domainShares.rest = totalAll > 0 ? Math.round((rawMinutes.rest / totalAll) * 100) / 100 : 0

  const targets = isWeekend ? TARGET_DOMAIN_SHARES_WEEKEND : TARGET_DOMAIN_SHARES_WEEKDAY
  const deficitScored: { domain: Exclude<ActivityDomain, 'rest'>; score: number }[] = []
  const saturatedScored: { domain: Exclude<ActivityDomain, 'rest'>; score: number }[] = []

  if (windowPlans.length >= 2 && totalActive > 0) {
    for (const domain of ACTIVE_DOMAINS) {
      let streak = 0
      for (let d = 1; d <= 3; d += 1) {
        if (domainsByDaysAgo.get(d)?.has(domain) === true) streak += 1
        else break
      }
      const share = domainShares[domain]
      const target = targets[domain]
      const missed = daysSinceSeen[domain]
      const sampleScale = Math.min(1, windowPlans.length / 4)
      const deficit = (target - share) + (missed >= 3 ? Math.min(0.28, (missed - 2) * 0.06) * sampleScale : 0)
      if (deficit >= 0.08) deficitScored.push({ domain, score: deficit })
      const satiation = (share - target) + (streak >= 3 && domain === 'focus' ? 0.1 : 0)
      if (satiation >= 0.14 && domain !== 'life_care') saturatedScored.push({ domain, score: satiation })
    }
  }
  if (lowEnergyDay) {
    const existingRelax = deficitScored.find(item => item.domain === 'relax')
    if (existingRelax === undefined) deficitScored.push({ domain: 'relax', score: 0.48 })
    else existingRelax.score += 0.25
    const existingFocus = saturatedScored.find(item => item.domain === 'focus')
    if (existingFocus === undefined) saturatedScored.push({ domain: 'focus', score: 0.25 })
    else existingFocus.score += 0.15
  }

  return {
    domainShares,
    preferredDomains: [...ACTIVE_DOMAINS].filter(d => affinity[d] > 0).sort((a, b) => affinity[b] - affinity[a]).slice(0, 3),
    deficitDomains: deficitScored.sort((a, b) => b.score - a.score).slice(0, 3).map(item => item.domain),
    saturatedDomains: saturatedScored.sort((a, b) => b.score - a.score).slice(0, 2).map(item => item.domain),
    positiveLocations: [...positiveLocationScores.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([loc]) => loc),
  }
}

function buildCooldownAndAnchors(windowPlans: readonly DayPlan[], windowFromDate: string) {
  const sameWeekdayPlan = windowPlans.find(plan => plan.date === windowFromDate) ?? null
  const sameWeekdayActive = sameWeekdayPlan === null
    ? []
    : sameWeekdayPlan.items.filter(item => !isSleepActivityText(item.activity))
  const sameWeekdayAnchor: SameWeekdayAnchor | null = sameWeekdayPlan === null
    ? null
    : {
      date: sameWeekdayPlan.date,
      title: sameWeekdayPlan.title,
      mood: sameWeekdayPlan.mood,
      keyActivities: sameWeekdayActive.map(item => item.activity.trim()).filter(Boolean).slice(0, 4),
      keyLocations: [...new Set(sameWeekdayActive.map(item => item.location.trim()).filter(Boolean))].slice(0, 4),
      weightedByOwnerEdit: sameWeekdayPlan.source === 'owner-ui',
    }

  const exemptSet = new Set<string>()
  const exemptWeeklyHabits: string[] = []
  for (const act of (sameWeekdayAnchor?.keyActivities ?? []).slice(0, 2)) {
    const norm = normalizeComparableText(act)
    if (norm.length > 0 && !exemptSet.has(norm)) {
      exemptSet.add(norm)
      exemptWeeklyHabits.push(act)
    }
  }

  const cooledActivities: string[] = []
  const seenAct = new Set<string>()
  const cooledPairs: string[] = []
  const seenPair = new Set<string>()
  const locationCount3d = new Map<string, number>()

  for (const plan of windowPlans.slice(0, 3)) {
    for (const item of plan.items) {
      if (isSleepActivityText(item.activity)) continue
      const act = item.activity.trim()
      const loc = item.location.trim()
      const normAct = normalizeComparableText(act)
      if (act.length > 0 && !exemptSet.has(normAct) && !seenAct.has(normAct) && cooledActivities.length < 14) {
        seenAct.add(normAct)
        cooledActivities.push(act)
      }
      if (loc.length > 0) locationCount3d.set(loc, (locationCount3d.get(loc) ?? 0) + 1)
      if (act.length > 0 && loc.length > 0 && !exemptSet.has(normAct)) {
        const pairKey = `${normAct}@${normalizeComparableText(loc)}`
        if (!seenPair.has(pairKey) && cooledPairs.length < 10) {
          seenPair.add(pairKey)
          cooledPairs.push(`${act}@${loc}`)
        }
      }
    }
  }

  const exemptLocations = new Set((sameWeekdayAnchor?.keyLocations ?? []).map(normalizeComparableText))
  const cooledLocations: string[] = []
  for (const [loc, count] of [...locationCount3d.entries()].sort((a, b) => b[1] - a[1])) {
    if (cooledLocations.length >= 8) break
    if (count >= 2 && (!exemptLocations.has(normalizeComparableText(loc)) || count >= 3)) {
      cooledLocations.push(loc)
    }
  }
  return { sameWeekdayAnchor, exemptWeeklyHabits, cooledActivities, cooledLocations, cooledPairs }
}

function extractContinuingThreads(plans: readonly DayPlan[], promises: readonly PromiseItem[], memoryDigest: readonly string[]): string[] {
  const counts = new Map<string, { label: string; score: number }>()
  for (const plan of plans.slice(0, 3)) {
    const seen = new Set<string>()
    for (const item of plan.items) {
      if (isSleepActivityText(item.activity)) continue
      const clean = item.activity.trim().replaceAll(/^["'「《【]|["'」》】]$/gu, '')
      if (clean.length < 2 || STOP_THREAD_RE.test(clean)) continue
      const key = normalizeComparableText(clean)
      if (key.length < 2 || seen.has(key)) continue
      seen.add(key)
      const weight = plan.source === 'owner-ui' ? 1.5 : 1
      const existing = counts.get(key)
      if (existing === undefined) counts.set(key, { label: clean.slice(0, 26), score: weight })
      else existing.score += weight
    }
  }
  const results = promises
    .filter(item => item.status === 'pending')
    .slice(0, 3)
    .map(item => item.text.trim().slice(0, 36))
    .filter(Boolean)
    .map(text => `待兑现约定：${text}`)
  for (const thread of [...counts.values()].filter(v => v.score >= 2).sort((a, b) => b.score - a.score).slice(0, 2)) {
    results.push(`延续近况主线：${thread.label}`)
  }
  for (const digest of memoryDigest.slice(0, 2)) {
    const clean = digest.trim().slice(0, 36)
    if (clean.length > 0 && results.length < 5) results.push(`近 7 天记忆参考：${clean}`)
  }
  return results.slice(0, 5)
}

function buildForecastRationale(params: {
  readonly sampleDays: number
  readonly weekday: number
  readonly sameWeekdayAnchor: SameWeekdayAnchor | null
  readonly deficitDomains: readonly ActivityDomain[]
  readonly saturatedDomains: readonly ActivityDomain[]
  readonly lowEnergyDay: boolean
  readonly predictedWakeClock: string
  readonly userRhythmHint: string | null
  readonly hasPendingPromise: boolean
}): string {
  const {
    sampleDays,
    weekday,
    sameWeekdayAnchor,
    deficitDomains,
    saturatedDomains,
    lowEnergyDay,
    predictedWakeClock,
    userRhythmHint,
    hasPendingPromise,
  } = params
  if (sampleDays === 0) {
    return `${WEEKDAY_ZH[weekday] ?? '今日'}按默认健康作息（约 ${predictedWakeClock} 起床）与季节场景自然排布。`
  }
  const clauses: string[] = [
    sameWeekdayAnchor !== null
      ? `延续${sameWeekdayAnchor.weightedByOwnerEdit ? '你调整过的' : '上周'}${WEEKDAY_ZH[weekday] ?? '同星期'}节奏`
      : `贴合近 ${sampleDays} 天约 ${predictedWakeClock} 起床习惯`,
  ]
  const topSaturated = saturatedDomains[0]
  const topDeficit = deficitDomains[0]
  if (lowEnergyDay) {
    clauses.push('近期偏累放轻负荷')
  } else if (topSaturated !== undefined && topDeficit !== undefined) {
    clauses.push(`近期${DOMAIN_LABELS[topSaturated]}偏多，今日补足${DOMAIN_LABELS[topDeficit]}`)
  } else if (topDeficit !== undefined) {
    clauses.push(`今日顺势补一段${DOMAIN_LABELS[topDeficit]}`)
  }
  if (hasPendingPromise) clauses.push('预留待兑现小约定')
  else if (userRhythmHint !== null) clauses.push('与近期活跃节拍自然合拍')
  return Array.from(`参考近 ${sampleDays} 天：${clauses.join('，')}。`).slice(0, 80).join('')
}

/**
 * 基于前 7 天历史（`D-7 .. D-1`）纯本地推演第 8 天的最贴近作息骨架、延续锚点与多样性/需求平衡策略。
 * @param input - 目标日期、前 7 天日程/日记/约定/记忆/身体与可选用户脱敏节律。
 * @returns 结构化的第 8 天日程预测画像（零外部调用，完全确定性）。
 */
export function forecastDaySchedule(input: ScheduleForecastInput): Day8ScheduleForecast {
  const targetUtc = calendarDate(input.targetDate)
  const targetMs = targetUtc.getTime()
  const weekday = targetUtc.getUTCDay()
  const isWeekend = weekday === 0 || weekday === 6
  const windowFromDate = formatDayUtc(targetMs - 7 * DAY_MS)
  const windowPlans = sliceRecentWindowPlans(input.recentPlans, input.targetDate, 7)
  const sampleDays = windowPlans.length
  const confidence = Math.round((Math.min(7, sampleDays) / 7) * 100) / 100

  const { positiveDiaryDates, lowEnergyDay } = analyzeMoodAndEnergy(
    input.recentDiaries ?? [], windowFromDate, input.targetDate, targetMs, input.body,
  )
  const { predictedWakeHour, predictedSleepHour } = fitWeightedWakeSleep({
    windowPlans, schedule: input.schedule, targetMs, windowFromDate, isWeekend, lowEnergyDay,
  })
  const balance = computeDomainBalance({
    windowPlans, targetMs, windowFromDate, isWeekend, lowEnergyDay, positiveDiaryDates,
  })
  const cooldown = buildCooldownAndAnchors(windowPlans, windowFromDate)
  const pendingPromises = (input.promises ?? []).filter(item => item.status === 'pending')
  const continuingThreads = extractContinuingThreads(windowPlans, pendingPromises, input.memoryDigest ?? [])
  const userRhythmHint = input.userRhythm !== undefined && input.userRhythm.pacingHint.trim().length > 0
    ? input.userRhythm.pacingHint.trim()
    : null
  const predictedWakeClock = formatHalfHourClock(predictedWakeHour)
  const predictedSleepClock = formatHalfHourClock(predictedSleepHour)

  return {
    targetDate: input.targetDate,
    weekday,
    isWeekend,
    sampleDays,
    confidence,
    predictedWakeHour,
    predictedSleepHour,
    predictedWakeClock,
    predictedSleepClock,
    lowEnergyDay,
    ...balance,
    ...cooldown,
    continuingThreads,
    userRhythmHint,
    rationale: buildForecastRationale({
      sampleDays,
      weekday,
      sameWeekdayAnchor: cooldown.sameWeekdayAnchor,
      deficitDomains: balance.deficitDomains,
      saturatedDomains: balance.saturatedDomains,
      lowEnergyDay,
      predictedWakeClock,
      userRhythmHint,
      hasPendingPromise: pendingPromises.length > 0,
    }),
  }
}
