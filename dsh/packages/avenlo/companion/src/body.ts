/**
 * 移植 dsh-dafeiyu-home@1.3.4 lib/body.mjs:144–262 的周期、阶段和激素插值。
 * Copyright (c) 2026 xingzhu, MIT。去掉原文件IO和全局时钟，由现有Store提供状态。
 * Avenlo适配：日期只做日历运算；phaseOf与日历统一使用含jitter的周期长度。
 */

/** 原件周期计算所需字段，不包含用户健康数据或独立持久化拥有者。 */
export interface CycleBody { cycleStart: string; cycleDays: number; periodDays: number; jitter: number }
/** 原件五个模拟阶段。 */
export type CyclePhase = 'period' | 'follicular' | 'ovulation' | 'luteal' | 'pms'

function dateValue(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) throw new Error('companion: invalid cycle date')
  const value = Date.parse(`${date}T00:00:00.000Z`)
  if (!Number.isFinite(value) || new Date(value).toISOString().slice(0, 10) !== date) throw new Error('companion: invalid cycle date')
  return value
}
function daysBetween(first: string, second: string): number { return (dateValue(second) - dateValue(first)) / 86_400_000 }
function shiftDate(date: string, days: number): string { return new Date(dateValue(date) + days * 86_400_000).toISOString().slice(0, 10) }
function validate(body: CycleBody): void {
  if (!Number.isInteger(body.cycleDays) || body.cycleDays < 20 || body.cycleDays > 45) throw new Error('companion: invalid cycle length')
  if (!Number.isInteger(body.jitter) || body.jitter < -2 || body.jitter > 2) throw new Error('companion: invalid cycle jitter')
  if (!Number.isInteger(body.periodDays) || body.periodDays < 1 || body.periodDays > 10) throw new Error('companion: invalid period length')
  if (body.cycleStart !== '') dateValue(body.cycleStart)
}

/**
 * 复用原件基准周期加[-2,2]浮动的计算，下限21天。
 * @param body - 已拥有者提供的模拟配置；无效数值被拒绝。
 * @returns 本轮实际长度。
 */
export function effectiveCycleDays(body: CycleBody): number {
  validate(body)
  return Math.max(21, Math.max(21, body.cycleDays) + body.jitter)
}

/**
 * 按原件计算1起算的周期日；未设置起点返回0。
 * @param body - 模拟周期配置。
 * @param today - 所属界面的YYYY-MM-DD日历日期。
 * @returns 当前周期内从 1 开始的日序。没有起始日时返回 0。
 */
export function cycleDay(body: CycleBody, today: string): number {
  const total = effectiveCycleDays(body)
  dateValue(today)
  if (!body.cycleStart) return 0
  const diff = daysBetween(body.cycleStart, today)
  return diff < 0 ? 1 : diff % total + 1
}

/**
 * 复用原件五阶段划分；修正原件遗漏jitter导致阶段与日历错位的问题。
 * @param day - 1至当前周期长度的日序。
 * @param body - 与日历、激素计算一致的模拟配置。
 * @returns 当前日序对应的模拟周期阶段。
 */
export function phaseOf(day: number, body: CycleBody): CyclePhase {
  const total = effectiveCycleDays(body)
  if (!Number.isInteger(day) || day < 1 || day > total) throw new Error('companion: invalid cycle day')
  if (day <= body.periodDays) return 'period'
  const ovulationStart = Math.max(body.periodDays + 1, total - 14)
  if (day < ovulationStart) return 'follicular'
  if (day <= ovulationStart + 2) return 'ovulation'
  return day <= total - 4 ? 'luteal' : 'pms'
}

/**
 * 复用原件日历标记：下个周期及以后使用预测样式，不把本周期余日标为新周期。
 * @param body - 模拟配置。
 * @param date - 目标日历日期。
 * @param today - 当前日历日期。
 * @returns 日序、阶段和预测标记。没有起始日时返回 null。
 */
export function phaseOnDate(body: CycleBody, date: string, today: string): { day: number; phase: CyclePhase; predicted: boolean } | null {
  const total = effectiveCycleDays(body)
  dateValue(date); dateValue(today)
  if (!body.cycleStart) return null
  const diff = daysBetween(body.cycleStart, date), todayDiff = daysBetween(body.cycleStart, today)
  const day = ((diff % total) + total) % total + 1
  return { day, phase: phaseOf(day, body), predicted: Math.floor(diff / total) > Math.floor(todayDiff / total) }
}

type HormonePoint = readonly [number, number]

function lerpSeg(day: number, points: readonly [HormonePoint, ...HormonePoint[]]): number {
  let previous = points[0]
  if (day <= previous[0]) return previous[1]
  for (const current of points.slice(1)) {
    const [d1, v1] = previous, [d2, v2] = current
    if (day <= d2) return v1 + (v2 - v1) * (d2 === d1 ? 0 : (day - d1) / (d2 - d1))
    previous = current
  }
  return previous[1]
}

/**
 * 保留原件分段插值锚点；这些0–100模拟估值只供面板展示。
 * @param body - 同一份模拟周期配置。
 * @param today - 目标日历日期。
 * @returns 未设置起点时为null，不伪造当前阶段。
 */
export function hormoneLevels(body: CycleBody, today: string): {
  day: number
  cycleDays: number
  ovulationAt: number
  estrogen: number
  progesterone: number
  lh: number
} | null {
  const total = effectiveCycleDays(body), day = cycleDay(body, today)
  if (!day) return null
  const periodDays = body.periodDays, ovul = Math.max(periodDays + 1, total - 14)
  const estrogen = lerpSeg(day, [
    [1, 18], [periodDays, 25], [Math.max(periodDays + 1, ovul - 4), 55],
    [ovul, 88], [ovul + 1, 95], [ovul + 3, 62], [total - 8, 58], [total - 3, 35], [total, 22],
  ])
  const progesterone = lerpSeg(day, [
    [1, 8], [Math.max(periodDays, ovul - 1), 8], [ovul + 1, 16], [ovul + 4, 48], [total - 7, 85], [total - 3, 45], [total, 15],
  ])
  const lh = lerpSeg(day, [
    [1, 10], [Math.max(periodDays, ovul - 2), 12], [ovul - 1, 35], [ovul, 95], [ovul + 1, 25], [ovul + 2, 8], [total, 8],
  ])
  const rounded = (value: number) => Math.round(Math.max(0, Math.min(100, value)))
  return { day, cycleDays: total, ovulationAt: ovul, estrogen: rounded(estrogen), progesterone: rounded(progesterone), lh: rounded(lh) }
}

/**
 * 复用原件forecast输出及实际采用的前后一天窗口。
 * @param body - 模拟周期配置。
 * @param today - 当前日历日期。
 * @returns 未设置时为null；无文件写入或随机变更。
 */
export function cycleForecast(body: CycleBody, today: string): {
  cycleDay: number
  cycleDays: number
  baseCycleDays: number
  jitter: number
  daysToNext: number
  nextStart: string
  nextStartEarly: string
  nextStartLate: string
  avgPeriodDays: number
} | null {
  const day = cycleDay(body, today), total = effectiveCycleDays(body)
  if (!day) return null
  const left = total - day + 1
  return {
    cycleDay: day, cycleDays: total, baseCycleDays: Math.max(21, body.cycleDays), jitter: body.jitter, daysToNext: left,
    nextStart: shiftDate(today, left), nextStartEarly: shiftDate(today, left - 1),
    nextStartLate: shiftDate(today, left + 1), avgPeriodDays: body.periodDays,
  }
}

/**
 * 将原件phaseOnDate逐日展开为所选月份，供原生月历呈现。
 * @param body - 原件模拟周期字段。
 * @param month - YYYY-MM；只展开该月实际存在的日期。
 * @param today - 当前日历日期，用于预测标记。
 * @returns 按日期升序排列的当月日历。未设起始日的单元保留日期，日序与阶段均为 null。
 */
export function cycleCalendar(
  body: CycleBody,
  month: string,
  today: string,
): { date: string; day: number | null; phase: CyclePhase | null; predicted: boolean }[] {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/u.test(month)) throw new Error('companion: invalid cycle month')
  dateValue(today)
  const start = dateValue(`${month}-01`), result = []
  for (let offset = 0; offset < 31; offset++) {
    const date = new Date(start + offset * 86_400_000).toISOString().slice(0, 10)
    if (!date.startsWith(month)) break
    const phase = phaseOnDate(body, date, today)
    result.push({ date, day: phase?.day ?? null, phase: phase?.phase ?? null, predicted: phase?.predicted ?? false })
  }
  return result
}
