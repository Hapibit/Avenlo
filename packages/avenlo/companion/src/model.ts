/**
 * Adapted pure functions from dsh-dafeiyu-home@1.3.4:
 * lib/persona.mjs styleOf; lib/persona-evolve.mjs scoreOf/prune;
 * lib/sc/mood.mjs clamp01/applyMoodEvent; lib/vitals.mjs follow, nightLevel,
 * physiology rates and descriptive thresholds. Copyright (c) 2026 xingzhu, MIT.
 * Removed IO, private generation, automatic detection and mood histories;
 * neutral defaults and explicit current-state dimensions belong to Avenlo.
 */
import type { CompanionStyle, GrowthTrait, MoodChange, MoodDimension, MoodState, UserAddressEntry, UserAddressScene, VitalsDimension, VitalsEvent, VitalsSnapshot, VitalsState } from './types.ts'
import { detachDanglingParents } from './persona-tree.ts'
import { isRecord, pickDefined } from './record-guard.ts'

/** 用户自定义称呼池最大条数。 */
export const MAX_USER_ADDRESSES = 8
/** 单条用户称呼允许的最大 UTF-8 字节数。 */
export const MAX_USER_ADDRESS_BYTES = 32
/** 允许的用户称呼场景枚举。 */
export const USER_ADDRESS_SCENES: readonly UserAddressScene[] = ['default', 'casual', 'focus', 'late_night', 'hype']
/** 允许的搭子回复篇幅枚举。 */
export const COMPANION_STYLE_LENGTHS: readonly CompanionStyle['length'][] = ['short', 'normal', 'long']
/** 允许的搭子粗口程度枚举。 */
export const COMPANION_STYLE_SWEAR_LEVELS: readonly CompanionStyle['swearLevel'][] = ['off', 'light', 'mid', 'custom']
const USER_ADDRESS_SCENE_SET = new Set<string>(USER_ADDRESS_SCENES)
const utf8Encoder = new TextEncoder()

/**
 * 判断未知值是否为合法的用户称呼场景标签。
 * @param value - 待校验的未知场景值。
 * @returns 若为受支持的 {@link UserAddressScene} 枚举值则返回 `true`。
 */
export function isUserAddressScene(value: unknown): value is UserAddressScene {
  return typeof value === 'string' && USER_ADDRESS_SCENE_SET.has(value)
}

function stripAddressControlChars(value: string): string {
  let out = ''
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    out += code <= 0x1f || code === 0x7f ? ' ' : ch
  }
  return out
}

/**
 * 规整用户自定义称呼池：去控制字符、去首尾空白、按大小写无关去重并限制最多 8 条、每条不超过 32 UTF-8 字节；
 * 空列表返回 `undefined` 以保持默认人设零冗余。
 * @param input - 候选称呼条目列表。
 * @returns 规整后的非空称呼池，或空集时的 `undefined`。
 */
export function sanitizeUserAddresses(input: readonly UserAddressEntry[] | undefined): UserAddressEntry[] | undefined {
  if (input === undefined || input.length === 0) return undefined
  const seen = new Set<string>()
  const result: UserAddressEntry[] = []
  for (const entry of input) {
    if (result.length >= MAX_USER_ADDRESSES) break
    if (typeof entry.name !== 'string') continue
    const name = stripAddressControlChars(entry.name).replace(/\s+/gu, ' ').trim()
    if (name.length === 0 || utf8Encoder.encode(name).byteLength > MAX_USER_ADDRESS_BYTES) continue
    const dedupKey = name.toLocaleLowerCase()
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    const scene = entry.scene !== undefined && entry.scene !== 'default' && isUserAddressScene(entry.scene)
      ? entry.scene
      : undefined
    result.push(scene === undefined ? { name } : { name, scene })
  }
  return result.length > 0 ? result : undefined
}

function int02(value: number | undefined, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(2, Math.trunc(n)))
}
function int0100(value: number | undefined, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(100, Math.trunc(n)))
}
function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}
/** 将旧版 0–2 档位映射为 0–100 调皮度默认值。
 * @param sass - 旧版三档调皮档位（0 温和、1 自然、2 俏皮活泼）。
 * @returns 对应的 15、50 或 85 整数调皮度。
 */
export function playfulnessFromSass(sass: number): number {
  const level = int02(sass, 0)
  return level === 0 ? 15 : level === 1 ? 50 : 85
}
/** 由 0–100 调皮度同步派生兼容的 0–2 档位。
 * @param playfulness - 0 至 100 的调皮度数值。
 * @returns 兼容旧调用方的 0、1 或 2 整数档位。
 */
export function sassFromPlayfulness(playfulness: number): number {
  const value = int0100(playfulness, 50)
  return value < 33 ? 0 : value < 67 ? 1 : 2
}
/** 规整显式口吻字段；不继承上游粗口或亲密默认设置。
 * @param input - 调用方准备并标注真实来源的候选值。
 * @returns 使用产品默认值规整后的表达设置，同步兼容 sass 与 playfulness。
 */
export function styleOf(input: Partial<CompanionStyle>): CompanionStyle {
  const inputPlayfulness = input.playfulness
  const sass = inputPlayfulness !== undefined ? sassFromPlayfulness(inputPlayfulness) : int02(input.sass, 0)
  const playfulness = inputPlayfulness !== undefined ? int0100(inputPlayfulness, playfulnessFromSass(sass)) : playfulnessFromSass(sass)
  const proactivity = int0100(input.proactivity, 50)
  const userAddresses = sanitizeUserAddresses(input.userAddresses)
  return {
    length: input.length ?? 'normal', sass, playfulness, proactivity, cute: int02(input.cute, 0), action: int02(input.action, 0),
    swearLevel: input.swearLevel ?? 'off', swearWords: [...input.swearWords ?? []],
    filler: input.filler ?? false, selfMock: input.selfMock ?? false, custom: input.custom?.trim() ?? '',
    ...pickDefined({ userAddresses }),
  }
}
/** 在既有风格基线上合并局部更新，保持 playfulness 与 sass 双向一致且独立于 proactivity。
 * @param base - 当前已规整的完整风格设定。
 * @param patch - 本次显式提交的局部字段。
 * @returns 合并并规整后的新风格副本。
 */
export function mergeStyle(base: CompanionStyle, patch: Partial<CompanionStyle>): CompanionStyle {
  const next: Partial<CompanionStyle> = { ...base, ...patch }
  if (patch.playfulness === undefined && patch.sass !== undefined) {
    delete next.playfulness
  }
  if (patch.userAddresses === undefined && base.userAddresses !== undefined) {
    next.userAddresses = base.userAddresses
  }
  return styleOf(next)
}
function scoreOf(item: GrowthTrait, now: number): number {
  const ageDays = Math.max(0, (now - item.updatedAt) / 86_400_000)
  const fresh = Math.max(0, 6 - ageDays) / 2
  const base = (item.pinned ? 100 : 0) + Math.max(0, item.weight) * 3 + fresh
  if (item.evidenceStatus === 'demoted') return base * 0.25
  if (item.evidenceStatus === 'needs_review') return base * 0.75
  return base
}
/** 按置顶、权重和新近程度保留完整条目，不截断正文；淘汰后自动清理失联 `parentId`。
 * @param items - 待选择的完整模拟成长条目。
 * @param cap - 最多保留的完整条目数。
 * @param now - 本次取样的毫秒时间，不写回只读状态。
 * @returns 保留身份与完整正文的有界条目集。
 */
export function pruneGrowth(items: readonly GrowthTrait[], cap: number, now: number): GrowthTrait[] {
  if (items.length <= cap) return [...items]
  const retained = new Set([...items].sort((a, b) => scoreOf(b, now) - scoreOf(a, now)).slice(0, cap).map(item => item.id))
  return detachDanglingParents(items.filter(item => retained.has(item.id)))
}
/** 只选择当前启用且未被源记忆遗忘降权的模拟附录，基础人设始终优先。
 * @param items - 待选择的完整模拟成长条目。
 * @param cap - 最多保留的完整条目数。
 * @param now - 本次取样的毫秒时间，不写回只读状态。
 * @returns 当前启用且排序后的可见附录。
 */
export function visibleGrowth(items: readonly GrowthTrait[], cap: number, now: number): GrowthTrait[] {
  return [...items]
    .filter(item => item.enabled && (item.pinned || (item.weight >= 1 && item.evidenceStatus !== 'demoted')))
    .sort((a, b) => scoreOf(b, now) - scoreOf(a, now)).slice(0, cap)
}
/** 首次创建全局模拟状态；没有事件时不伪造来源。
 * @param now - 本次取样的毫秒时间，不写回只读状态。
 * @returns 没有伪造事件来源的首次全局基线。
 */
export function createMood(now: number): MoodState {
  return { label: '平静', current: { energy: 0.5, warmth: 0.3, calm: 0.5 }, updatedAt: now, reason: '当前模拟状态，非用户情绪推断', lastSource: null }
}
function settleMoodCore(
  mood: MoodState,
  now: number,
): { readonly label: string; readonly current: Record<MoodDimension, number>; readonly settled: boolean; readonly dt: number } {
  const baseline = createMood(0).current
  const dt = Math.min(Math.max(0, now - mood.updatedAt), 86_400_000)
  const factor = 2 ** (-dt / 21_600_000)
  const current = {
    energy: clamp01(baseline.energy + (mood.current.energy - baseline.energy) * factor),
    warmth: clamp01(baseline.warmth + (mood.current.warmth - baseline.warmth) * factor),
    calm: clamp01(baseline.calm + (mood.current.calm - baseline.calm) * factor),
  }
  const settled = dt >= 86_400_000
    || (Object.keys(current) as (keyof typeof current)[]).every(key => Math.abs(current[key] - baseline[key]) < 0.02)
  return {
    label: settled && dt > 0 ? '平静' : mood.label,
    current,
    settled,
    dt,
  }
}

/** 按六小时半衰期向基线回落，最多结算24小时；只读不推进事件时间。
 * @param mood - 原始事件后的模拟心情，读取回落不改其事件时间。
 * @param now - 本次取样的毫秒时间，不写回只读状态。
 * @returns 已回落的副本，updatedAt与lastSource保持原事件值。
 */
export function decayMood(mood: MoodState, now: number): MoodState {
  const { current, settled, dt } = settleMoodCore(mood, now)
  return {
    ...mood,
    current,
    lastSource: mood.lastSource === null ? null : { ...mood.lastSource },
    ...pickDefined({
      label: settled && dt > 0 ? '平静' : undefined,
      reason: settled && dt > 0 ? '模拟状态随时间回落，非用户情绪推断' : undefined,
    }),
  }
}

/** 仅计算衰减后的模拟心情标签与三维数值（零结构克隆，供只读投影与 `moodLabel()` 使用）。
 * @param mood - 持久心情事件值。
 * @param now - 取样毫秒时间。
 * @returns 已结算的心情标签与三维数值副本。
 */
export function settledMoodSummary(
  mood: MoodState,
  now: number,
): { readonly label: string; readonly current: Record<MoodDimension, number> } {
  const { label, current } = settleMoodCore(mood, now)
  return { label, current }
}
/** 显式逻辑工具指令更新数值；不检测用户文本，不保存情绪历史。
 * @param mood - 原始事件后的模拟心情，读取回落不改其事件时间。
 * @param change - 逻辑模型明确下达的模拟状态变化。
 * @param now - 本次取样的毫秒时间，不写回只读状态。
 * @returns 应用数值变化后的未提交状态，来源由Store记录。
 */
export function applyMoodEvent(mood: MoodState, change: MoodChange, now: number): MoodState {
  const current = { ...mood.current }
  for (const key of ['energy', 'warmth', 'calm'] as const) current[key] = clamp01(current[key] + (change.deltas?.[key] ?? 0))
  return { ...mood, label: change.label ?? mood.label, current, updatedAt: now, reason: change.reason }
}

/** dsh-dafeiyu-home@1.3.4 lib/vitals.mjs:103, Copyright (c) 2026 xingzhu, MIT.
 * 按原半衰期公式追踪目标；不读写持久状态。
 * @param x - 起始值。
 * @param target - 目标值。
 * @param hours - 已结算小时数。
 * @param tau - 半衰期小时数，原件最低取0.05。
 * @returns 原公式计算的目标追踪值。
 */
export function follow(x: number, target: number, hours: number, tau: number): number {
  return x + (target - x) * (1 - Math.pow(0.5, hours / Math.max(0.05, tau)))
}
/** 原件lib/vitals.mjs:106-112夜间目标；用于sleepiness属于Avenlo适配。
 * @param hour - 本地小时，0至23。
 * @returns 21点起升高、7点起归零的原夜间程度。
 */
export function nightLevel(hour: number): number {
  if (hour >= 21 || hour < 7) {
    const h = hour >= 21 ? hour - 21 : hour + 3
    return Math.min(1, 0.55 + h * 0.08)
  }
  return 0
}
/** 创建独立模拟生理；默认值复制原件hunger/thirst/adenosine，不表示用户健康。
 * @param now - 初始事件时间，默认当前时间。
 * @returns 没有伪造事件来源的模拟基线。
 */
export function createVitals(now = Date.now()): VitalsState {
  return { current: { hunger: 0.35, thirst: 0.25, sleepiness: 0.20 }, updatedAt: now, lastSource: null }
}

/** 本地十进制小时作息配置，供昼夜节律初始化与困意推进对齐作息相位。 */
export interface CircadianSchedule {
  readonly wakeHour: number
  readonly sleepHour: number
}

const DEFAULT_CIRCADIAN_SCHEDULE: CircadianSchedule = { wakeHour: 9, sleepHour: 1 }

const HUNGER_CIRCADIAN_ANCHORS: readonly (readonly [number, number])[] = [
  [0, 0.44], [3, 0.38], [7, 0.48], [9, 0.54], [10, 0.35], [12, 0.58],
  [13.5, 0.24], [16, 0.40], [18.5, 0.62], [20, 0.26], [22.5, 0.38], [24, 0.44],
]
const THIRST_CIRCADIAN_ANCHORS: readonly (readonly [number, number])[] = [
  [0, 0.22], [4, 0.20], [7, 0.24], [9, 0.28], [10, 0.25], [12, 0.34],
  [13.5, 0.23], [16.5, 0.35], [18.5, 0.34], [20, 0.24], [22, 0.23], [24, 0.22],
]
const SLEEPINESS_CIRCADIAN_ANCHORS: readonly (readonly [number, number])[] = [
  [0, 0.80], [1, 0.86], [1.5, 0.89], [2.5, 0.93], [3, 0.91], [4, 0.85],
  [6, 0.65], [8, 0.36], [9, 0.24], [10, 0.20], [12.5, 0.26], [14, 0.35],
  [15.5, 0.28], [19, 0.38], [21, 0.52], [22, 0.62], [23, 0.72], [24, 0.80],
]

function mod24(value: number): number {
  return ((value % 24) + 24) % 24
}

/** 将 Unix 毫秒时间戳转换为本地十进制小时（0–24）。 */
export function localDecimalHour(ms: number): number {
  const date = new Date(ms)
  return date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600 + date.getMilliseconds() / 3_600_000
}

/**
 * 将本地十进制小时按用户作息映射到参考 `{ wakeHour: 9, sleepHour: 1 }` 相位（0–24）。
 * 默认作息下恒等返回当前小时；自定义早睡早起或晚睡晚起时平滑平移三餐与困意锚点。
 * @param hour - 本地十进制小时（0–24）。
 * @param schedule - 本地作息配置，默认 `{ wakeHour: 9, sleepHour: 1 }`。
 * @returns 对齐到参考昼夜轴的十进制小时（0–24）。
 */
export function toReferenceCircadianHour(
  hour: number,
  schedule: CircadianSchedule = DEFAULT_CIRCADIAN_SCHEDULE,
): number {
  const safeHour = mod24(Number.isFinite(hour) ? hour : 10)
  const wakeHour = mod24(Number.isFinite(schedule.wakeHour) ? schedule.wakeHour : 9)
  const rawSleep = Number.isFinite(schedule.sleepHour) ? (schedule.sleepHour === 24 ? 0 : schedule.sleepHour) : 1
  const sleepHour = mod24(rawSleep)
  const rawAwakeSpan = mod24(sleepHour - wakeHour)
  const awakeSpan = rawAwakeSpan === 0 ? 16 : rawAwakeSpan
  const sleepSpan = Math.max(0.01, 24 - awakeSpan)
  const sinceWake = mod24(safeHour - wakeHour)
  if (sinceWake < awakeSpan) {
    return mod24(9 + (sinceWake / awakeSpan) * 16)
  }
  return mod24(1 + ((sinceWake - awakeSpan) / sleepSpan) * 8)
}

function interpolateAnchors(hour: number, anchors: readonly (readonly [number, number])[]): number {
  const first = anchors[0]
  if (first === undefined) return 0
  if (hour <= first[0]) return first[1]
  for (let index = 1; index < anchors.length; index++) {
    const prev = anchors[index - 1]
    const curr = anchors[index]
    if (prev === undefined || curr === undefined) continue
    if (hour <= curr[0]) {
      const span = curr[0] - prev[0]
      return span <= 0 ? curr[1] : prev[1] + (curr[1] - prev[1]) * ((hour - prev[0]) / span)
    }
  }
  return anchors[anchors.length - 1]?.[1] ?? first[1]
}

function round2(value: number): number {
  const rounded = Math.round(clamp01(value) * 100) / 100
  return Object.is(rounded, -0) ? 0 : rounded
}

/**
 * 按初始化时刻的本地时间与作息节律推算首次模拟生理值（饥、渴、困），不推翻显式事件日志。
 * 上午 10:00（默认作息）对齐参考舒适基线 `{ 0.35, 0.25, 0.20 }`；深夜（如 00:00）自然处于高困倦且低口渴状态。
 * @param now - 初始化时刻（Unix 毫秒），默认当前系统时间。
 * @param schedule - 本地作息（醒来与入睡十进制小时），默认 `{ wakeHour: 9, sleepHour: 1 }`。
 * @returns 带有对应本地时间稳态值且 `lastSource: null` 的初始生理状态。
 */
export function createCircadianVitals(
  now = Date.now(),
  schedule: CircadianSchedule = DEFAULT_CIRCADIAN_SCHEDULE,
): VitalsState {
  const safeNow = Number.isFinite(now) && now >= 0 ? now : Date.now()
  const refHour = toReferenceCircadianHour(localDecimalHour(safeNow), schedule)
  return {
    current: {
      hunger: round2(interpolateAnchors(refHour, HUNGER_CIRCADIAN_ANCHORS)),
      thirst: round2(interpolateAnchors(refHour, THIRST_CIRCADIAN_ANCHORS)),
      sleepiness: round2(interpolateAnchors(refHour, SLEEPINESS_CIRCADIAN_ANCHORS)),
    },
    updatedAt: safeNow,
    lastSource: null,
  }
}

const MAX_PASSIVE_SLEEPINESS = 0.92

function advancePassiveSleepiness(value: number, rate: number, hours: number): number {
  if (value > MAX_PASSIVE_SLEEPINESS) {
    return follow(value, MAX_PASSIVE_SLEEPINESS, hours, 1.0)
  }
  return Math.min(MAX_PASSIVE_SLEEPINESS, clamp01(value + rate * hours))
}

function settleActiveSleepiness(
  value: number,
  start: number,
  end: number,
  schedule: CircadianSchedule = DEFAULT_CIRCADIAN_SCHEDULE,
): number {
  // 按作息对齐后的相位逐小时推进：10..20点醒着累积（被动上限 0.92 避免白日 0% 冻结），21..5点只向上追夜间目标（不反向提神且封顶 0.92），6..9点平滑过渡至清醒基线。
  for (let cursor = start; cursor < end;) {
    const date = new Date(cursor)
    const refHour = toReferenceCircadianHour(localDecimalHour(cursor), schedule)
    date.setMinutes(60, 0, 0)
    const next = Math.min(end, date.getTime())
    const hours = (next - cursor) / 3_600_000
    const rate = refHour >= 23 || refHour < 7 ? 0.020 : 0.042
    value = advancePassiveSleepiness(value, rate, hours)
    if (refHour >= 21 || refHour < 6) {
      const nightTarget = Math.min(MAX_PASSIVE_SLEEPINESS, nightLevel(Math.floor(refHour)))
      value = Math.max(value, follow(value, nightTarget, hours, 0.7))
    } else if (refHour < 8) {
      const preWakeTarget = 0.85 - ((refHour - 6) / 2) * 0.30
      value = follow(value, preWakeTarget, hours, 1.1)
    } else if (refHour < 10) {
      const wakeTarget = 0.35 - ((refHour - 8) / 2) * 0.15
      value = follow(value, wakeTarget, hours, 0.7)
    }
    cursor = next
  }
  return clamp01(value)
}

function vitalsPresentation(current: VitalsState['current']): Pick<VitalsSnapshot, 'label' | 'hints'> {
  const hints: string[] = []
  // 原件renderMoodPrompt:538-548身体形容词阈值；补充中度困意提示，不复制energy句或缩短、走神、拒绝任务指令。
  if (current.hunger > 0.7) hints.push('饿得慌')
  else if (current.hunger > 0.5) hints.push('有点饿')
  if (current.thirst > 0.82) hints.push('渴得厉害，嗓子发干')
  else if (current.thirst > 0.62) hints.push('有点渴，想喝点凉的')
  else if (current.thirst > 0.45) hints.push('嗓子有点干，想喝口水')
  else if (current.thirst > 0.30) hints.push('嘴里有点干')
  if (current.sleepiness > 0.7) hints.push('太困了')
  else if (current.sleepiness > 0.48) hints.push('有点犯困')
  return { label: hints.length ? hints.join('；') : '舒适', hints }
}

/** 惰性结算副本，最多结算最近 24 小时窗口 [now - 24h, now]；保留事件时间和来源，昼夜节律按实际采样时间结算。
 * 饥渴困前 6 小时按各经过小时的实际餐点/夜间倍率与清醒累积规则逐段积分；超过 6 小时后三项均以 2 小时半衰期跟随当日的昼夜节律锚点（睡前晚间困意不反向下降、被动上限 0.92），使空闲期间自然随昼夜变化。
 * @param state - 最近持久化事件值。
 * @param now - 本次只读取样时间，默认当前时间。
 * @param schedule - 可选本地作息配置，默认 `{ wakeHour: 9, sleepHour: 1 }`。
 * @returns 带固定有界描述的模拟副本，不修改传入状态或心情。
 */
export function settleCanonicalVitals(
  state: VitalsState,
  now = Date.now(),
  schedule: CircadianSchedule = DEFAULT_CIRCADIAN_SCHEDULE,
): VitalsState['current'] {
  const dt = Math.min(Math.max(0, now - state.updatedAt), 86_400_000)
  const effectiveNow = Math.max(state.updatedAt, now)
  const windowStart = effectiveNow - dt
  const activeEnd = Math.min(effectiveNow, windowStart + 6 * 3_600_000)
  let hunger = state.current.hunger
  let thirst = state.current.thirst
  for (let cursor = windowStart; cursor < activeEnd;) {
    const date = new Date(cursor)
    const refHour = Math.floor(toReferenceCircadianHour(localDecimalHour(cursor), schedule))
    const night = refHour >= 23 || refHour < 7
    date.setMinutes(60, 0, 0)
    const next = Math.min(activeEnd, date.getTime())
    const sliceHours = (next - cursor) / 3_600_000
    let rate = 0.055
    if ([6, 7, 11, 12, 17, 18].includes(refHour)) rate *= 1.30
    rate *= Math.max(0.25, 1 - 0.75 * hunger)
    if (night) rate *= 0.25
    hunger = clamp01(hunger + sliceHours * rate)
    thirst = clamp01(thirst + 0.070 * sliceHours * (night ? 0.30 : 1.0) * 0.60)
    cursor = next
  }
  let sleepiness = settleActiveSleepiness(state.current.sleepiness, windowStart, activeEnd, schedule)
  for (let cursor = windowStart + 6 * 3_600_000; cursor < effectiveNow;) {
    const date = new Date(cursor)
    const refHour = toReferenceCircadianHour(localDecimalHour(cursor), schedule)
    date.setMinutes(60, 0, 0)
    const next = Math.min(effectiveNow, date.getTime())
    const sliceHours = (next - cursor) / 3_600_000
    hunger = follow(hunger, interpolateAnchors(refHour, HUNGER_CIRCADIAN_ANCHORS), sliceHours, 2)
    thirst = follow(thirst, interpolateAnchors(refHour, THIRST_CIRCADIAN_ANCHORS), sliceHours, 2)
    const sleepTarget = Math.min(MAX_PASSIVE_SLEEPINESS, interpolateAnchors(refHour, SLEEPINESS_CIRCADIAN_ANCHORS))
    const sleepTau = refHour >= 6 && refHour < 10 ? 1.0 : (refHour >= 21 || refHour < 3 ? 1.2 : 2)
    const followedSleep = follow(sleepiness, sleepTarget, sliceHours, sleepTau)
    if (refHour >= 21 || refHour < 2.5) {
      const eveningFloor = sleepiness > MAX_PASSIVE_SLEEPINESS
        ? follow(sleepiness, MAX_PASSIVE_SLEEPINESS, sliceHours, 1.0)
        : sleepiness
      sleepiness = Math.max(eveningFloor, followedSleep)
    } else {
      sleepiness = followedSleep
    }
    cursor = next
  }
  return {
    hunger,
    thirst,
    sleepiness: clamp01(sleepiness),
  }
}

/**
 * 按指定时间与作息节律结算模拟生理只读快照（不写盘或推进真实来源）。
 * @param state - 持久生理状态。
 * @param now - 可选计算时刻（Unix 毫秒），默认当前系统时间。
 * @param schedule - 可选昼夜节律配置。
 * @returns 结算后附带描述标签、体感提示与 `simulated: true` 的生理快照。
 */
export function settleVitals(
  state: VitalsState,
  now = Date.now(),
  schedule: CircadianSchedule = DEFAULT_CIRCADIAN_SCHEDULE,
): VitalsSnapshot {
  const current = settleCanonicalVitals(state, now, schedule)
  return {
    ...state,
    current,
    lastSource: state.lastSource === null ? null : { ...state.lastSource },
    ...vitalsPresentation(current),
    simulated: true,
  }
}
/** 显式事件只修改搭子模拟生理，不解析用户健康或闲聊正文。
 * 原件ate=-.22、drank=-.55、stayed_up=+.05；slept=-.35取原夜间醒来幅度，属Avenlo适配。
 * @param state - Store已结算的事件前值。
 * @param event - 四种明确事件之一。
 * @param delta - 可选三维附加变化，每维有限且在[-.25,.25]内。
 * @returns 未提交副本，事件时间与真实来源由Store统一填写。
 * @throws 事件或附加变化不在允许范围时拒绝。
 */
export function applyVitalsEvent(state: VitalsState, event: VitalsEvent, delta?: Partial<Record<VitalsDimension, number>>): VitalsState {
  const events: Record<VitalsEvent, Partial<Record<VitalsDimension, number>>> = {
    ate: { hunger: -0.22 }, drank: { thirst: -0.55 }, slept: { sleepiness: -0.35 }, stayed_up: { sleepiness: 0.05 },
  }
  if (!Object.hasOwn(events, event)) throw new Error('companion: invalid vitals event')
  const suppliedDelta: unknown = delta
  if (suppliedDelta !== undefined && !isRecord(suppliedDelta)) {
    throw new Error('companion: invalid vitals delta')
  }
  for (const [key, value] of Object.entries(delta ?? {})) {
    if (!['hunger', 'thirst', 'sleepiness'].includes(key) || typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 0.25) throw new Error('companion: invalid vitals delta')
  }
  const current = { ...state.current }
  for (const key of ['hunger', 'thirst', 'sleepiness'] as const) current[key] = clamp01(current[key] + (events[event][key] ?? 0) + (delta?.[key] ?? 0))
  return { current, updatedAt: state.updatedAt, lastSource: structuredClone(state.lastSource) }
}

/**
 * 严格校验并反序列化持久化的搭子说话风格配置。
 * @param value - 待解析的未知风格对象。
 * @returns 校验通过的 {@link CompanionStyle} 对象。
 */
export function parseStyle(value: unknown): CompanionStyle {
  if (!isRecord(value)) throw new Error('companion: invalid JSON object')
  const asString = (v: unknown): string => { if (typeof v !== 'string') throw new Error('companion: invalid string'); return v }
  const asBoolean = (v: unknown): boolean => { if (typeof v !== 'boolean') throw new Error('companion: invalid boolean'); return v }
  const asNumber = (v: unknown): number => { if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('companion: invalid number'); return v }
  const length = value.length, swearLevel = value.swearLevel
  if (length !== 'short' && length !== 'normal' && length !== 'long') throw new Error('companion: invalid style length')
  if (swearLevel !== 'off' && swearLevel !== 'light' && swearLevel !== 'mid' && swearLevel !== 'custom') throw new Error('companion: invalid swear policy')
  if (!Array.isArray(value.swearWords)) throw new Error('companion: invalid arrays')
  const rawSass = value.sass === undefined && value.playfulness !== undefined
    ? sassFromPlayfulness(asNumber(value.playfulness))
    : asNumber(value.sass)
  if (!Number.isInteger(rawSass) || rawSass < 0 || rawSass > 2) throw new Error('companion: invalid durable style level')
  const playfulness = value.playfulness === undefined ? playfulnessFromSass(rawSass) : asNumber(value.playfulness)
  const proactivity = value.proactivity === undefined ? 50 : asNumber(value.proactivity)
  let userAddresses: CompanionStyle['userAddresses']
  if (value.userAddresses !== undefined) {
    if (!Array.isArray(value.userAddresses)) throw new Error('companion: invalid userAddresses')
    if (value.userAddresses.length > MAX_USER_ADDRESSES) throw new Error('companion: too many user addresses')
    const rawEntries = value.userAddresses.map((entry) => {
      if (!isRecord(entry)) throw new Error('companion: invalid JSON object')
      const name = asString(entry.name)
      const scene = entry.scene
      if (scene !== undefined && !isUserAddressScene(scene)) throw new Error('companion: invalid user address scene')
      return { name, ...pickDefined({ scene }) }
    })
    userAddresses = sanitizeUserAddresses(rawEntries)
  }
  return {
    length, sass: rawSass, playfulness, proactivity, cute: asNumber(value.cute), action: asNumber(value.action), swearLevel,
    swearWords: value.swearWords.map(asString), filler: asBoolean(value.filler),
    selfMock: asBoolean(value.selfMock), custom: asString(value.custom),
    ...pickDefined({ userAddresses }),
  }
}
