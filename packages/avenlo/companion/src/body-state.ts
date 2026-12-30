/**
 * 大肥鱼身体面板的本地模拟，生理状态归 CompanionStore 拥有。
 * Adapted from dsh-dafeiyu-home@1.3.4 lib/body.mjs and lib/vitals.mjs.
 * Copyright (c) 2026 xingzhu, MIT. 状态输入和持久化由 Avenlo 提供。
 */
import { cycleCalendar, cycleDay, cycleForecast, hormoneLevels, phaseOf } from './body.ts'
import { follow, localDecimalHour, toReferenceCircadianHour } from './model.ts'
import { pickDefined } from './record-guard.ts'
import type { CyclePhase } from './body.ts'

/** 身体面板可由用户修改的完整设置与向后兼容的可选互动计数。 */
export interface HomeBodyConfig {
  enabled: boolean
  cycleStart: string
  cycleDays: number
  periodDays: number
  jitter: number
  intimacy: number
  note: string
  extraPrompt: string
  alwaysPrompt: string
  petCount?: number
  sootheCount?: number
  treatCount?: number
  tailSlapCount?: number
  firstMetAt?: number
}

/** 归一化后的可选身体互动计数与初次相遇时间戳（缺省均为 0）。 */
export interface BodyInteractionCounts {
  readonly petCount: number
  readonly sootheCount: number
  readonly treatCount: number
  readonly tailSlapCount: number
  readonly firstMetAt: number
}

/** 可部分更新的身体设置。 */
export type BodyUpdate = Partial<HomeBodyConfig>
/** 面板明确发起的模拟动作。 */
export type BodyAction = 'comfort' | 'annoy' | 'calm' | 'reroll' | 'feed' | 'drink' | 'rest'
/** 面向三维生理储备照料（喂食、喝水、小憩）的模拟动作子集。 */
export type VitalsCareBodyAction = 'feed' | 'drink' | 'rest'
/** 面板上的模拟百分比值。 */
export interface BodyMetric { key: string; label: string; value: number }
/** 由 CompanionStore 唯一拥有的三项模拟生理值，范围为 0 到 1。 */
export interface CanonicalVitals { hunger: number; thirst: number; sleepiness: number }
/** 主人配置的本地十进制小时作息；入睡 24 表示午夜。 */
export interface BodySchedule { wakeHour: number; sleepHour: number }

/** 一次只读模拟身体投影；激素、递质、症状和体温均不代表真实健康记录。 */
export interface BodyOverview {
  simulated: true
  moodEnabled?: boolean
  moodLabel?: string
  config: HomeBodyConfig
  day: string
  month: string
  calendar: ReturnType<typeof cycleCalendar>
  hormones: ReturnType<typeof hormoneLevels>
  forecast: ReturnType<typeof cycleForecast>
  phase: CyclePhase | null
  neurotransmitters: BodyMetric[]
  derived: BodyMetric[]
  emotionCandidates: string[]
  state: BodyMetric[]
  physical: { hunger: number; thirst: number; sleepiness: number; glucose: number; coreTemp: number; sleeping: boolean; sleepMode: string }
  symptoms: string[]
  flow: number
  pain: number
  dream: boolean
}

/** 轻量只读模拟体感摘要（跳过整月周期日历、激素曲线与未来预测计算，供表达式/日常轮询热路径使用）。 */
export interface BodyCueSummary {
  readonly config: HomeBodyConfig
  readonly day: string
  readonly phase: CyclePhase | null
  readonly derived: BodyMetric[]
  readonly physical: {
    readonly hunger: number
    readonly thirst: number
    readonly sleepiness: number
    readonly sleeping: boolean
    readonly sleepMode: string
  }
  readonly symptoms: string[]
  readonly pain: number
}

/** 保留原件每日字段；未设置周期起点时不生成周期体验。 */
export interface DailyBody {
  flow: number
  pain: number
  symptoms: string[]
  symptomDate: string
  dream: boolean
  dreamDate: string
  extraPromptDate: string
}

/** 这些是独立的模拟递质，不包含 CompanionStore 持有的饥、渴、困。 */
export interface BodyPhysiology {
  dopamine: number
  oxytocin: number
  cortisol: number
  serotonin: number
  noradrenaline: number
  crh: number
  acth: number
  adrenaline: number
  acetylcholine: number
  endorphin: number
  vasopressin: number
  melatonin: number
  ghrelin: number
  leptin: number
  glucose: number
  anger: number
  resentment: number
  soothe: number
  fear: number
  worry: number
  dread: number
  lastUpdate: number
  sleeping: boolean
  sleepMode: '' | 'night' | 'nap'
  sleepSince: number | null
  groggyUntil: number | null
}

/** 身体文件和独立模拟递质文件合成的只读计算输入。 */
export interface HomeBodyState { config: HomeBodyConfig; daily: DailyBody; physiology: BodyPhysiology }

const clamp = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0)
const percent = (value: number) => Math.round(clamp(value) * 100)
const defaultSchedule: BodySchedule = { wakeHour: 9, sleepHour: 1 }

/**
 * 将 `0..1` 生理消耗值（饥饿/口渴/困倦）换算为 `0..100` 整数储备百分比（饱腹度/水分/精力）。
 * 与前端展示口径及流式去重指纹完全一致，避免 `.xx5` 反向舍入漂移。
 * @param value - `0..1` 范围的消耗值。
 * @returns `0..100` 整数储备百分比。
 */
export function vitalReservePercent(value: number): number {
  return Math.round((1 - clamp(value)) * 100)
}

/**
 * 创建原件的模拟基线；起点保持空，不创建文件。
 * @param now - 初次打开时的毫秒时间。
 * @returns 未保存的独立状态。
 */
export function initialBodyState(now: number): HomeBodyState {
  if (!Number.isFinite(now) || now < 0) throw new Error('companion: invalid body time')
  return {
    config: { enabled: true, cycleStart: '', cycleDays: 28, periodDays: 5, jitter: 0, intimacy: 0, note: '', extraPrompt: '', alwaysPrompt: '' },
    daily: { flow: 0, pain: 0, symptoms: [], symptomDate: '', dream: false, dreamDate: '', extraPromptDate: '' },
    physiology: {
      dopamine: 0.50, oxytocin: 0.45, cortisol: 0.20, serotonin: 0.65, noradrenaline: 0.45,
      crh: 0.15, acth: 0.15, adrenaline: 0.05, acetylcholine: 0.45, endorphin: 0.45, vasopressin: 0.30, melatonin: 0,
      ghrelin: 0.30, leptin: 0.55, glucose: 0.65, anger: 0, resentment: 0, soothe: 0, fear: 0, worry: 0, dread: 0,
      lastUpdate: now, sleeping: false, sleepMode: '', sleepSince: null, groggyUntil: null,
    },
  }
}

const MAX_BODY_INTIMACY = 400
const COMFORT_INTIMACY_DELTA = 2

function nonNegativeIntegerOrZero(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value))
}

/**
 * 读取并归一化可选的身体互动计数与初遇时间戳，缺失字段一律回退为 0。
 * @param config - 身体设置或可选互动计数子集。
 * @returns 非负有界的互动计数快照。
 */
export function readBodyInteractionCounts(
  config: Pick<HomeBodyConfig, 'petCount' | 'sootheCount' | 'treatCount' | 'tailSlapCount' | 'firstMetAt'>,
): BodyInteractionCounts {
  const firstMetAt = typeof config.firstMetAt === 'number' && Number.isFinite(config.firstMetAt) && config.firstMetAt >= 0
    ? Math.min(Number.MAX_SAFE_INTEGER, config.firstMetAt)
    : 0
  return {
    petCount: nonNegativeIntegerOrZero(config.petCount),
    sootheCount: nonNegativeIntegerOrZero(config.sootheCount),
    treatCount: nonNegativeIntegerOrZero(config.treatCount),
    tailSlapCount: nonNegativeIntegerOrZero(config.tailSlapCount),
    firstMetAt,
  }
}

/** 可持久记录的桌面互动细分计数动作。 */
export type BodyInteractionKind = 'petting' | 'soothe' | 'treat' | 'tail-slap'

/**
 * 按具体互动动作增量更新对应计数与有界亲密度（仅 `'soothe'` 累加 `sootheCount`，避免普通轻抚误解锁哄消气里程碑）。
 * @param config - 当前身体设置。
 * @param kind - 互动动作种类。
 * @param now - 可选动作发生的毫秒时间。
 * @returns 更新后的身体设置副本。
 */
const BODY_INTERACTION_SPECS: Record<BodyInteractionKind, {
  readonly field: 'petCount' | 'sootheCount' | 'treatCount' | 'tailSlapCount'
  readonly intimacyDelta: number
}> = {
  petting: { field: 'petCount', intimacyDelta: 1 },
  soothe: { field: 'sootheCount', intimacyDelta: COMFORT_INTIMACY_DELTA },
  treat: { field: 'treatCount', intimacyDelta: 1 },
  'tail-slap': { field: 'tailSlapCount', intimacyDelta: 0 },
}

export function applyBodyInteractionCount(
  config: HomeBodyConfig,
  kind: BodyInteractionKind,
  now?: number,
): HomeBodyConfig {
  const counts = readBodyInteractionCounts(config)
  const spec = BODY_INTERACTION_SPECS[kind]
  const nextFirstMetAt = config.firstMetAt === undefined && typeof now === 'number' && Number.isFinite(now) && now > 0
    ? now
    : config.firstMetAt
  return {
    ...config,
    ...pickDefined({
      petCount: config.petCount !== undefined ? counts.petCount : undefined,
      sootheCount: config.sootheCount !== undefined ? counts.sootheCount : undefined,
      treatCount: config.treatCount !== undefined ? counts.treatCount : undefined,
      tailSlapCount: config.tailSlapCount !== undefined ? counts.tailSlapCount : undefined,
      firstMetAt: nextFirstMetAt,
    }),
    [spec.field]: Math.min(Number.MAX_SAFE_INTEGER, counts[spec.field] + 1),
    intimacy: Math.min(MAX_BODY_INTIMACY, Math.max(0, config.intimacy + spec.intimacyDelta)),
  }
}

/**
 * 在显式安抚动作后累加 `sootheCount`、提升有界 `intimacy`（上限 400），并在缺失时补记首次互动时间。
 * @param config - 当前身体设置。
 * @param now - 可选动作发生的毫秒时间。
 * @returns 更新后的身体设置副本。
 */
export function applyComfortConfigDelta(config: HomeBodyConfig, now?: number): HomeBodyConfig {
  return applyBodyInteractionCount(config, 'soothe', now)
}

/** 首次缺失身体文件时的通用角色模拟设置；默认不伪造生理周期起点（`cycleStart: ''`），由用户按需显式开启。
 * @param now - 首次初始化的 Unix 毫秒时间。
 * @returns 不含虚构周期起点的默认身体状态。
 */
export function builtinBodyState(now: number): HomeBodyState {
  const initial = initialBodyState(now)
  initial.config = {
    ...initial.config,
    cycleStart: '',
    ...pickDefined({ firstMetAt: now > 0 ? now : undefined }),
    note: '平时状态平稳，精神和身体感受随休息、活动与作息节律自然变化。',
    alwaysPrompt: '这些数据描述当前角色的模拟身体状态。回应时自然参考当前精力、饥渴、困倦和作息体感，语气与行动服从逻辑模型的当前安排。',
  }
  return initial
}

/**
 * 检查输入是否为当前拥有者提供的有效三维状态和作息。
 * @param canonical - 当前饥饿、口渴、困倦值。
 * @param schedule - 可选的本地小时作息。
 * @returns 输入无效时抛错，否则无返回值。
 */
export function validateBodyInputs(
  canonical: CanonicalVitals | null | undefined,
  schedule: BodySchedule | null | undefined = defaultSchedule,
): void {
  for (const value of [canonical?.hunger, canonical?.thirst, canonical?.sleepiness]) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error('companion: invalid canonical vitals')
  }
  const wake = schedule?.wakeHour, sleep = schedule?.sleepHour
  if (typeof wake !== 'number' || !Number.isFinite(wake) || wake < 0 || wake >= 24 ||
      typeof sleep !== 'number' || !Number.isFinite(sleep) || sleep < 0 || sleep > 24) throw new Error('companion: invalid body schedule')
}

const NORADRENALINE_ANCHORS: readonly (readonly [number, number])[] = [
  [0, 0.24], [3, 0.16], [6, 0.28], [8, 0.50], [9, 0.60], [10.5, 0.74],
  [12, 0.64], [13.5, 0.50], [16, 0.72], [18.5, 0.62], [21, 0.48], [22.5, 0.34], [24, 0.24],
]
const MELATONIN_ANCHORS: readonly (readonly [number, number])[] = [
  [0, 0.82], [2.5, 0.98], [5, 0.88], [7, 0.42], [8.5, 0.12], [10, 0.02],
  [13.5, 0.08], [16, 0.03], [19, 0.10], [21, 0.48], [22.5, 0.68], [24, 0.82],
]
const DOPAMINE_ANCHORS: readonly (readonly [number, number])[] = [
  [0, 0.36], [4, 0.33], [8, 0.46], [10.5, 0.56], [13.5, 0.48], [16.5, 0.55], [20, 0.49], [22, 0.42], [24, 0.36],
]
const SEROTONIN_ANCHORS: readonly (readonly [number, number])[] = [
  [0, 0.55], [4, 0.52], [8.5, 0.62], [11, 0.69], [14, 0.63], [17, 0.67], [20.5, 0.61], [24, 0.55],
]

function interpolateCircadian(refHour: number, anchors: readonly (readonly [number, number])[]): number {
  const hour = ((refHour % 24) + 24) % 24
  const first = anchors[0]
  if (first === undefined) return 0
  if (hour <= first[0]) return first[1]
  for (let idx = 1; idx < anchors.length; idx++) {
    const prev = anchors[idx - 1]
    const curr = anchors[idx]
    if (prev === undefined || curr === undefined) continue
    if (hour <= curr[0]) {
      const span = curr[0] - prev[0]
      return span <= 0 ? curr[1] : prev[1] + (curr[1] - prev[1]) * ((hour - prev[0]) / span)
    }
  }
  return anchors[anchors.length - 1]?.[1] ?? first[1]
}

function noradrenalineBase(refHour: number): number {
  return interpolateCircadian(refHour, NORADRENALINE_ANCHORS)
}
function melatoninBase(refHour: number): number {
  return interpolateCircadian(refHour, MELATONIN_ANCHORS)
}
function dopamineBase(refHour: number): number {
  return interpolateCircadian(refHour, DOPAMINE_ANCHORS)
}
function serotoninBase(refHour: number): number {
  return interpolateCircadian(refHour, SEROTONIN_ANCHORS)
}
function sleepState(p: BodyPhysiology, sleepiness: number, now: number, schedule: BodySchedule): void {
  const hour = localDecimalHour(now)
  const sleepHour = schedule.sleepHour === 24 ? 0 : schedule.sleepHour, { wakeHour } = schedule
  const night = sleepHour > wakeHour ? hour >= sleepHour || hour < wakeHour : hour >= sleepHour && hour < wakeHour
  if (!p.sleeping && night && sleepiness > 0.48) {
    p.sleeping = true; p.sleepMode = 'night'; p.sleepSince = now
  } else if (p.sleeping && p.sleepMode === 'night' && !night) {
    p.sleeping = false; p.sleepMode = ''; p.groggyUntil = now + 8 * 60_000
  } else if (!p.sleeping && !night && hour >= 13 && hour < 15 && sleepiness > 0.58) {
    p.sleeping = true; p.sleepMode = 'nap'; p.sleepSince = now
  } else if (p.sleeping && p.sleepMode === 'nap' && (hour < 13 || hour >= 15)) {
    p.sleeping = false; p.sleepMode = ''; p.groggyUntil = now + 5 * 60_000
  }
}

/**
 * 按一阶动力学推进独立模拟递质、代谢激素（ghrelin/leptin/glucose）、HPA 轴与情绪衰减。
 * 昼夜节律与短期代谢按不超过 24 小时有界结算，跨多日情绪与压力递质按真实经过小时数（上限 30 天）向基线指数回归。
 * @param source - 上次保存的模拟递质与激素状态。
 * @param canonical - 当前唯一的饥、渴、困值。
 * @param now - 当前毫秒时间。
 * @param schedule - 可选的本地作息时间。
 * @returns 已结算至当前时刻的模拟递质与激素副本。
 */
export function settlePhysiology(
  source: BodyPhysiology,
  canonical: CanonicalVitals,
  now: number,
  schedule: BodySchedule = defaultSchedule,
): BodyPhysiology {
  const p = { ...source }
  const rawHours = Math.max(0, (now - p.lastUpdate) / 3_600_000)
  const circadianHours = Math.min(24, rawHours)
  const decayHours = Math.min(24 * 30, Math.max(0, rawHours))
  const refHour = toReferenceCircadianHour(localDecimalHour(now), schedule)
  const night = melatoninBase(refHour)
  if (decayHours > 0.001) {
    const ghrelinTarget = clamp(0.05 + 0.90 * canonical.hunger)
    p.ghrelin = clamp(follow(p.ghrelin, ghrelinTarget, circadianHours, 1.5))
    const leptinTarget = clamp(0.85 - 0.45 * canonical.hunger - 0.35 * p.ghrelin)
    p.leptin = clamp(follow(p.leptin, leptinTarget, circadianHours, 2.0))
    const glucoseTarget = clamp(0.78 - 0.80 * canonical.hunger)
    p.glucose = clamp(follow(p.glucose, glucoseTarget, circadianHours, 2.0))
    const half = night >= 0.6 ? 0.45 : 0.75
    p.dopamine = clamp(follow(p.dopamine, dopamineBase(refHour), circadianHours, half))
    p.oxytocin = clamp(follow(p.oxytocin, 0.45 + 0.04 * night, circadianHours, half))
    p.serotonin = clamp(follow(p.serotonin, serotoninBase(refHour), circadianHours, half))
    p.noradrenaline = clamp(follow(p.noradrenaline, clamp(noradrenalineBase(refHour) - 0.10 * night), circadianHours, half))
    const lowGlucose = clamp((0.42 - p.glucose) / 0.42)
    const highHunger = clamp((canonical.hunger - 0.5) / 0.5)
    const buffer = 1 - 0.35 * clamp((p.oxytocin - 0.40) / 0.60)
    const settleHpaStep = (stepHours: number): void => {
      const load = clamp(0.55 * p.cortisol + 0.25 * lowGlucose + 0.20 * highHunger)
      const feedback = 1 - 0.70 * clamp((p.cortisol - 0.55) / 0.45)
      p.crh = clamp(follow(p.crh, clamp(load * feedback), stepHours, 0.15))
      p.acth = clamp(follow(p.acth, p.crh, stepHours, 0.45))
      p.cortisol = clamp(follow(p.cortisol, clamp(0.15 + 0.80 * p.acth) * buffer, stepHours, 1.2))
      p.adrenaline = clamp(follow(p.adrenaline, clamp(0.05 + 0.85 * load), stepHours, 0.06))
    }
    settleHpaStep(Math.min(24, decayHours))
    let remainingHpaHours = decayHours - 24
    while (remainingHpaHours > 0) {
      const step = Math.min(4, remainingHpaHours)
      settleHpaStep(step)
      remainingHpaHours -= step
    }
    const paraWave = 0.03 * Math.cos(((refHour - 14) / 24) * Math.PI * 2)
    const paraTarget = clamp(0.22 + 0.35 * (1 - p.adrenaline) + 0.22 * p.leptin + 0.18 * night + paraWave)
    p.acetylcholine = clamp(follow(p.acetylcholine, paraTarget, circadianHours, 0.55))
    const want = clamp(0.70 * p.dopamine + 0.30 * p.oxytocin - 0.25 * p.cortisol)
    p.endorphin = clamp(follow(p.endorphin, clamp(0.20 + 0.65 * want), circadianHours, 0.8))
    const clinginess = clamp(0.2 + 0.75 * (p.oxytocin - 0.3) + 0.15 * (p.endorphin - 0.4))
    const avp = clamp(0.16 + 0.58 * clinginess + 0.35 * p.cortisol + 0.25 * Math.max(0, canonical.thirst - 0.40))
    p.vasopressin = clamp(follow(p.vasopressin, avp, circadianHours, 1.5))
    p.melatonin = clamp(follow(p.melatonin, night, circadianHours, 0.7))
    p.anger = clamp(p.anger * 0.5 ** (decayHours / 0.50))
    p.resentment = clamp(p.resentment * 0.5 ** (decayHours / 48))
    p.soothe = clamp(p.soothe * 0.5 ** (decayHours / 2))
    p.fear = clamp(p.fear * 0.5 ** (decayHours / (5 / 60)))
    p.worry = clamp(p.worry * 0.5 ** (decayHours / 0.8))
    p.dread = clamp(p.dread * 0.5 ** (decayHours / 8))
    p.lastUpdate = now
  }
  sleepState(p, canonical.sleepiness, now, schedule)
  return p
}

/**
 * 推算指定时刻与作息下的稳态模拟递质与激素基线（不写盘、不改变既有持久文件）。
 * 用于尚未产生独立 `physiology.json` 事件记录时的只读投影与首次动作基线，使深夜/清晨褪黑素与精力自然对齐当前时刻。
 * @param canonical - 当前唯一的饥、渴、困三维状态。
 * @param now - 当前毫秒时间。
 * @param schedule - 本地作息配置，默认 `{ wakeHour: 9, sleepHour: 1 }`。
 * @returns 对齐当前昼夜相位与生理输入的独立递质副本。
 */
export function circadianBodyPhysiology(
  canonical: CanonicalVitals,
  now: number,
  schedule: BodySchedule = defaultSchedule,
): BodyPhysiology {
  validateBodyInputs(canonical, schedule)
  if (!Number.isFinite(now) || now < 0) throw new Error('companion: invalid body time')
  const seed: BodyPhysiology = {
    ...initialBodyState(0).physiology,
    lastUpdate: Math.max(0, now - 6 * 3_600_000),
  }
  if (now === 0) {
    const refHour = toReferenceCircadianHour(localDecimalHour(0), schedule)
    const night = melatoninBase(refHour)
    const zeroState: BodyPhysiology = {
      ...seed,
      dopamine: clamp(dopamineBase(refHour)),
      oxytocin: clamp(0.45 + 0.04 * night),
      serotonin: clamp(serotoninBase(refHour)),
      noradrenaline: clamp(noradrenalineBase(refHour) - 0.10 * night),
      melatonin: clamp(night),
      lastUpdate: 0,
    }
    sleepState(zeroState, canonical.sleepiness, 0, schedule)
    return zeroState
  }
  return settlePhysiology(seed, canonical, now, schedule)
}

const transmitterLabels = {
  dopamine: '多巴胺', oxytocin: '催产素', cortisol: '皮质醇', serotonin: '血清素', noradrenaline: '去甲肾上腺素',
  endorphin: '内啡肽', vasopressin: '加压素', melatonin: '褪黑素', adrenaline: '肾上腺素', acetylcholine: '乙酰胆碱',
} as const
const stateLabels = { anger: '愤怒', resentment: '记仇', fear: '害怕', worry: '担心', dread: '恐惧', soothe: '安抚' } as const

function affect(p: BodyPhysiology, v: CanonicalVitals): { derived: BodyMetric[]; candidates: string[] } {
  const { dopamine: da, oxytocin: ot, cortisol: c, serotonin: s, noradrenaline: na, adrenaline: adr,
    acetylcholine: ach, endorphin: end, vasopressin: avp, melatonin: mel, anger, resentment, soothe, fear, worry, dread, glucose } = p
  const ade = v.sleepiness, { hunger, thirst } = v
  const dHunger = hunger - 0.35
  const dThirst = thirst - 0.25
  const dSleep = ade - 0.20
  const energy = clamp(0.38 + 0.42 * na + 0.22 * adr + 0.10 * da + 0.08 * ach - 0.14 * c - 0.45 * mel
    - 0.08 * dHunger - 0.08 * dThirst - 0.14 * dSleep
    - 0.06 * Math.max(0, hunger - 0.50) - 0.06 * Math.max(0, thirst - 0.40) - 0.14 * Math.max(0, ade - 0.45))
  const valence = clamp(0.50 + 0.30 * (da - 0.5) + 0.22 * (s - 0.65) - 0.28 * (c - 0.2) + 0.12 * (end - 0.4)
    - 0.10 * Math.max(0, adr - 0.2) - 0.18 * dread - 0.08 * worry
    - 0.06 * dHunger - 0.05 * dThirst - 0.07 * dSleep
    - 0.06 * Math.max(0, hunger - 0.60) - 0.06 * Math.max(0, thirst - 0.60) - 0.06 * Math.max(0, ade - 0.65)
    - 0.15 * anger + 0.12 * soothe)
  const irritability = clamp(0.08 + 0.9 * (c - 0.2) - 0.2 * (s - 0.65) + 0.30 * Math.max(0, (0.35 - glucose) / 0.35)
    + 0.15 * Math.max(0, avp - 0.50) + 0.18 * Math.max(0, adr - 0.35)
    + 0.08 * dHunger + 0.08 * dThirst + 0.10 * dSleep
    + 0.18 * Math.max(0, hunger - 0.55) + 0.24 * Math.max(0, thirst - 0.55) + 0.24 * Math.max(0, ade - 0.55)
    + 0.45 * anger - 0.10 * soothe)
  const clinginess = clamp(0.2 + 0.75 * (ot - 0.3) + 0.15 * (end - 0.4) + 0.10 * soothe)
  const loneliness = clamp(0.15 + 0.7 * (ot - 0.35) + 0.2 * (c - 0.2) + 0.15 * Math.max(0, avp - 0.40)
    - 0.10 * Math.max(0, end - 0.55) + 0.10 * resentment)
  const dominance = Math.max(-1, Math.min(1, 0.5 + 0.35 * (da - 0.5) - 0.3 * (c - 0.2) + 0.2 * (s - 0.65)
    + 0.12 * (na - 0.45) - 0.06 * dHunger - 0.05 * dThirst - 0.10 * dSleep))
  const hotPos = Math.max(0, valence - 0.5) * 2, hotNeg = Math.max(0, 0.5 - valence) * 2
  const score = {
    幸福: 0.32 * da + 0.25 * ot + 0.22 * s + 0.16 * end - 0.28 * c - 0.15 * adr + 0.10 * hotPos,
    开心: 0.34 * da + 0.18 * ot + 0.18 * s + 0.12 * end - 0.16 * c - 0.10 * adr,
    安心: 0.35 * ach + 0.28 * end + 0.22 * ot + 0.18 * s - 0.28 * c - 0.18 * adr,
    满足: 0.32 * end + 0.24 * ach + 0.20 * ot + 0.18 * p.leptin - 0.20 * c,
    心动: 0.30 * da + 0.22 * adr + 0.20 * ot + 0.13 * s - 0.12 * c,
    兴奋: 0.34 * da + 0.28 * adr + 0.18 * na - 0.12 * c,
    害羞: 0.32 * (1 - (dominance + 1) / 2) + 0.22 * ot + 0.15 * adr + 0.10 * (1 - da),
    吃醋: 0.55 * Math.max(0, avp - 0.45) + 0.25 * ot + 0.20 * c - 0.15 * s + 0.15 * clinginess,
    委屈: 0.30 * Math.max(0, c - 0.30) + 0.25 * (1 - (dominance + 1) / 2) + 0.18 * (1 - ot) + 0.16 * hotNeg - 0.10 * da,
    低落: 0.32 * (1 - s) + 0.26 * c + 0.18 * (1 - ot) - 0.18 * da,
    焦虑: 0.30 * p.crh + 0.28 * p.acth + 0.22 * adr + 0.18 * c + 0.18 * (1 - s) - 0.12 * ach,
    惊慌: 0.38 * adr + 0.28 * p.crh + 0.18 * p.acth + 0.16 * na - 0.15 * ach,
    恼火: 0.30 * adr + 0.28 * c + 0.24 * (1 - s) + 0.12 * Math.max(0, avp - 0.50) - 0.12 * ach,
    饿怒: 0.42 * Math.max(0, p.ghrelin - 0.45) + 0.38 * Math.max(0, (0.42 - glucose) / 0.42) + 0.24 * irritability,
    困倦: 0.50 * mel + 0.28 * ach + 0.20 * (1 - energy) - 0.15 * adr,
    想哭: 0.34 * (1 - s) + 0.30 * c + 0.18 * (1 - ot) + 0.18 * hotNeg - 0.15 * end,
    害怕: 0.85 * fear + 0.18 * adr + 0.10 * (1 - s) + 0.05 * na,
    担心: 0.80 * worry + 0.14 * c + 0.10 * p.acth + 0.08 * ot - 0.08 * ach,
    恐惧: 0.85 * dread + 0.18 * (c - 0.2) + 0.12 * Math.max(0, avp - 0.40) - 0.06 * s,
    生气: 0.95 * anger + 0.10 * adr, 冷战: 0.75 * resentment - 0.35 * anger,
    渴: 0.85 * Math.max(0, thirst - 0.25), 累坏: 0.60 * Math.max(0, ade - 0.45),
    平静: 0.60 * (1 - Math.abs(valence - 0.5) * 2) - 0.30 * Math.max(irritability, fear, dread),
  }
  if (fear > 0.45) { score.安心 *= 0.55; score.幸福 *= 0.80 }
  if (worry > 0.45) { score.安心 *= 1 - 0.55 * worry; score.开心 *= 1 - 0.30 * worry; score.幸福 *= 1 - 0.35 * worry }
  if (dread > 0.50) { score.安心 *= 0.50; score.幸福 *= 0.70 }
  if (anger > 0.35) { score.安心 *= 1 - 0.6 * anger; score.满足 *= 1 - 0.4 * anger }
  if (thirst > 0.45) { score.安心 *= 1 - 0.35 * thirst; score.满足 *= 1 - 0.25 * thirst }
  if (hunger > 0.60) score.安心 *= 1 - 0.30 * hunger
  if (ade > 0.65) { score.满足 *= 0.7; score.兴奋 *= 0.6 }
  const candidates = Object.entries(score).filter(([, value]) => value > 0.40).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([key]) => key)
  return { derived: [
    { key: 'energy', label: '活力', value: percent(energy) }, { key: 'valence', label: '愉悦度', value: percent(valence) },
    { key: 'clinginess', label: '黏人', value: percent(clinginess) }, { key: 'irritability', label: '易怒', value: percent(irritability) },
    { key: 'loneliness', label: '孤独', value: percent(loneliness) }, { key: 'dominance', label: '从容感', value: Math.round((dominance + 1) * 50) },
  ], candidates: candidates.length ? candidates : ['平静'] }
}

const phaseSymptoms: Record<CyclePhase, readonly (readonly [string, number])[]> = {
  period: [['疲劳', 0.85], ['嗜睡', 0.65], ['情绪低落', 0.5], ['皮肤差', 0.45], ['长痘', 0.35], ['食欲不振', 0.4], ['失眠', 0.2], ['点滴出血', 0.15], ['腹泻', 0.15], ['头痛', 0.1]],
  follicular: [['精神好', 0.7], ['皮肤好', 0.6], ['开心', 0.55], ['放松', 0.4], ['食欲大振', 0.3], ['想吃甜的', 0.15]],
  ovulation: [['开心', 0.7], ['皮肤好', 0.5], ['食欲大振', 0.45], ['乳房胀痛', 0.35], ['小腹一侧刺痛', 0.3], ['内心平静', 0.3]],
  luteal: [['乳房胀痛', 0.5], ['食欲大振', 0.5], ['想吃甜的', 0.5], ['腹胀', 0.45], ['脸出油', 0.35], ['疲劳', 0.25], ['皮肤干燥', 0.2]],
  pms: [['敏感', 0.75], ['焦虑', 0.55], ['生气', 0.5], ['容易哭', 0.4], ['长痘', 0.45], ['食欲大振', 0.55], ['想吃甜的', 0.5], ['乳房胀痛', 0.45], ['腹胀', 0.4], ['失眠', 0.3]],
}

function dailyRandom(seed: string): () => number {
  let value = 2166136261
  for (const char of seed) value = Math.imul(value ^ (char.codePointAt(0) ?? 0), 16777619) >>> 0
  return () => { value = (Math.imul(value, 1664525) + 1013904223) >>> 0; return value / 4_294_967_296 }
}
function rollSymptoms(config: HomeBodyConfig, day: string, random: () => number): Pick<DailyBody, 'symptoms' | 'flow' | 'pain'> {
  const n = cycleDay(config, day)
  if (!n) return { symptoms: [], flow: 0, pain: 0 }
  const phase = phaseOf(n, config), pool = phaseSymptoms[phase]
  const picked = pool.filter(([, probability]) => random() < probability).map(([name]) => name)
  const shuffled = [...pool]
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const item = shuffled[i], other = shuffled[j]
    if (item === undefined || other === undefined) throw new Error('companion: invalid symptom shuffle index')
    shuffled[i] = other; shuffled[j] = item
  }
  while (picked.length < 2) {
    const entry = shuffled.pop()
    if (entry === undefined) break
    const [name] = entry
    if (!picked.includes(name)) picked.push(name)
  }
  const symptoms = [...new Set(picked)].slice(0, 4)
  if (phase === 'period') {
    const flow = n <= 2 ? 2 + Number(random() < 0.45) : n <= 4 ? 1 + Number(random() < 0.5) : 1
    return { symptoms, flow, pain: 0 }
  }
  const pain = phase === 'pms' && random() < 0.3 ? 1 : 0
  const spotting = phase === 'follicular' && n - config.periodDays >= 1 && n - config.periodDays <= 2 && random() < 0.08
  if (spotting && !symptoms.includes('点滴出血')) symptoms.splice(Math.min(3, symptoms.length), 1, '点滴出血')
  return { symptoms, flow: Number(spotting), pain }
}

/**
 * 用当前规范生理值计算身体面板，所有每日随机项和时间漂移只产生副本。
 * @param source - 已持有的身体设置、每日记录和独立模拟递质。
 * @param month - 日历月份，格式 YYYY-MM。
 * @param day - 当前日期，格式 YYYY-MM-DD。
 * @param canonical - 当前唯一的饥、渴、困值。
 * @param now - 当前毫秒时间，决定昼夜漂移。
 * @param schedule - 可选的作息时间。
 * @returns 不修改输入或文件的模拟面板。
 */
function prepareBodyProjection(
  source: HomeBodyState,
  day: string,
  canonical: CanonicalVitals,
  now: number,
  schedule: BodySchedule,
) {
  validateBodyInputs(canonical, schedule)
  if (!Number.isFinite(now) || now < 0) throw new Error('companion: invalid body time')
  const config = { ...source.config }
  if (source.daily.extraPromptDate && source.daily.extraPromptDate !== day) config.extraPrompt = ''
  const n = cycleDay(config, day)
  const phase = n ? phaseOf(n, config) : null
  const selected = !phase
    ? { symptoms: [], flow: 0, pain: 0 }
    : source.daily.symptomDate === day
      ? { symptoms: [...source.daily.symptoms], flow: source.daily.flow, pain: source.daily.pain }
      : rollSymptoms(config, day, dailyRandom(`${day}|${config.cycleStart}|${config.cycleDays}|${config.periodDays}|${config.jitter}`))
  const p = settlePhysiology(source.physiology, canonical, now, schedule)
  return { config, phase, selected, p, current: affect(p, canonical) }
}

/**
 * 在请求时计算身体模拟结果，不写入文件、日志或健康推断。
 * @param source - 已持有的身体设置、每日记录和独立模拟递质。
 * @param month - 日历年月，格式YYYY-MM。
 * @param day - 当前日期，格式YYYY-MM-DD。
 * @param canonical - 当前唯一的饥、渴、困值。
 * @param now - 当前毫秒时间，决定昼夜漂移。
 * @param schedule - 可选的作息时间。
 * @returns 不修改输入或文件的模拟面板。
 */
export function projectBodyState(
  source: HomeBodyState, month: string, day: string, canonical: CanonicalVitals, now: number, schedule: BodySchedule = defaultSchedule,
): BodyOverview {
  const { config, phase, selected, p, current } = prepareBodyProjection(source, day, canonical, now, schedule)
  const calendar = cycleCalendar(config, month, day)
  const dream = source.daily.dreamDate === day ? source.daily.dream : dailyRandom(`${day}|dream`)() < 0.35
  const offsets: Record<CyclePhase, number> = { period: -0.15, follicular: 0, ovulation: 0.1, luteal: 0.35, pms: 0.3 }
  return {
    simulated: true, config, day, month, calendar, hormones: hormoneLevels(config, day), forecast: cycleForecast(config, day), phase,
    neurotransmitters: Object.entries(transmitterLabels).map(([key, label]) => ({
      key, label, value: percent(p[key as keyof typeof transmitterLabels]),
    })),
    derived: current.derived, emotionCandidates: current.candidates,
    state: Object.entries(stateLabels).map(([key, label]) => ({ key, label, value: percent(p[key as keyof typeof stateLabels]) })),
    physical: {
      ...canonical, glucose: p.glucose, coreTemp: Math.round((36.6 + (phase ? offsets[phase] : 0)) * 10) / 10,
      sleeping: p.sleeping, sleepMode: p.sleepMode,
    },
    ...selected, dream,
  }
}

/**
 * 轻量投影当前模拟体感线索（仅含周期阶段、症状、疼痛、衍生指标与睡眠/饥渴困三维，跳过 42 天日历与激素预测）。
 * @param source - 已持有的身体设置、每日记录和独立模拟递质。
 * @param day - 当前日期，格式 YYYY-MM-DD。
 * @param canonical - 当前唯一的饥、渴、困值。
 * @param now - 当前毫秒时间，决定昼夜漂移。
 * @param schedule - 可选的作息时间。
 * @returns 轻量只读体感摘要。
 */
export function projectBodyCueSummary(
  source: HomeBodyState,
  day: string,
  canonical: CanonicalVitals,
  now: number,
  schedule: BodySchedule = defaultSchedule,
): BodyCueSummary {
  const { config, phase, selected, p, current } = prepareBodyProjection(source, day, canonical, now, schedule)
  return {
    config,
    day,
    phase,
    derived: current.derived,
    physical: { ...canonical, sleeping: p.sleeping, sleepMode: p.sleepMode },
    symptoms: selected.symptoms,
    pain: selected.pain,
  }
}

/**
 * 按原件互动反应更新模拟递质与情绪状态；传入的三项生理值不会进入结果。
 * @param source - 当前持久状态。
 * @param action - 明确触发的安抚、惹怒或平复动作。
 * @param canonical - 主拥有者在本次动作提供的最新三维状态。
 * @param now - 动作发生的毫秒时间。
 * @param schedule - 可选的当前作息。
 * @param options - 可选动作控制项；`persistSoothe` 默认为 `true`，`fatigue`（0..1）用于按连击疲劳等比缩放递质脉冲幅度。
 * @returns 未提交的新副本。
 */
export function applyBodyStateAction(
  source: HomeBodyState,
  action: unknown,
  canonical: CanonicalVitals,
  now: number,
  schedule: BodySchedule = defaultSchedule,
  options: { readonly persistSoothe?: boolean; readonly fatigue?: number } = {},
): HomeBodyState {
  validateBodyInputs(canonical, schedule)
  if (!Number.isFinite(now) || now < 0) throw new Error('companion: invalid body time')
  const fatigue = options.fatigue ?? 1
  if (!Number.isFinite(fatigue) || fatigue <= 0 || fatigue > 1) {
    throw new Error('companion: invalid body action fatigue')
  }
  const result = structuredClone(source), p = settlePhysiology(result.physiology, canonical, now, schedule)
  const stepRatio = (value: number, ratio: number, offset = 0): number => (
    fatigue === 1
      ? clamp(value * ratio + offset)
      : clamp(value + (value * (ratio - 1) + offset) * fatigue)
  )
  const stepRise = (value: number, delta: number): number => (
    clamp(value + (fatigue === 1 ? delta : delta * fatigue))
  )
  if (action === 'comfort') {
    p.anger = stepRatio(p.anger, 0.45, -0.08)
    p.resentment = stepRatio(p.resentment, 0.72, -0.04)
    const distress = Math.min(1, p.anger * 0.7 + p.resentment * 0.5 + p.worry * 0.25)
    p.soothe = stepRise(p.soothe, (0.28 - 0.12 * distress) * (1 - p.soothe))
    p.oxytocin = stepRise(p.oxytocin, 0.045 * (1 - p.oxytocin))
    p.serotonin = stepRise(p.serotonin, 0.03 * (1 - p.serotonin))
    p.cortisol = stepRatio(p.cortisol, 0.88)
    if (options.persistSoothe !== false) {
      result.config = applyComfortConfigDelta(result.config, now)
    }
  } else if (action === 'annoy') {
    p.anger = stepRise(p.anger, 0.36 * (1 - p.anger) + 0.08)
    for (const [key, scale] of [
      ['resentment', 0.14], ['adrenaline', 0.16], ['noradrenaline', 0.14], ['cortisol', 0.06], ['vasopressin', 0.06],
    ] as const) {
      p[key] = stepRise(p[key], scale * (1 - p[key]))
    }
    p.soothe = stepRatio(p.soothe, 0.45)
    p.serotonin = stepRatio(p.serotonin, 0.90)
  } else if (action === 'calm') {
    for (const [key, ratio] of [
      ['anger', 0.35], ['fear', 0.35], ['worry', 0.45], ['dread', 0.50],
      ['resentment', 0.65], ['soothe', 0.55], ['adrenaline', 0.72], ['noradrenaline', 0.72], ['cortisol', 0.72],
    ] as const) {
      p[key] = stepRatio(p[key], ratio)
    }
  } else if (action === 'feed') {
    p.glucose = stepRise(p.glucose, 0.10)
    p.leptin = stepRise(p.leptin, 0.08)
    p.ghrelin = stepRatio(p.ghrelin, 0.82)
    p.endorphin = stepRise(p.endorphin, 0.08 * (1 - p.endorphin))
    p.soothe = stepRise(p.soothe, 0.04 * (1 - p.soothe))
    if (options.persistSoothe !== false) {
      result.config = applyBodyInteractionCount(result.config, 'treat', now)
    }
  } else if (action === 'drink') {
    p.noradrenaline = stepRise(p.noradrenaline, 0.05 * (1 - p.noradrenaline))
    p.soothe = stepRise(p.soothe, 0.06 * (1 - p.soothe))
    p.vasopressin = stepRatio(p.vasopressin, 0.85)
    p.cortisol = stepRatio(p.cortisol, 0.96)
  } else if (action === 'rest') {
    p.cortisol = stepRatio(p.cortisol, 0.82)
    p.adrenaline = stepRatio(p.adrenaline, 0.80)
    p.acetylcholine = stepRise(p.acetylcholine, 0.07 * (1 - p.acetylcholine))
    p.endorphin = stepRise(p.endorphin, 0.05 * (1 - p.endorphin))
    p.soothe = stepRise(p.soothe, 0.08 * (1 - p.soothe))
    p.melatonin = stepRatio(p.melatonin, 0.88)
  } else throw new Error('companion: invalid body action')
  p.lastUpdate = now
  result.physiology = p
  return result
}

/**
 * 响应明确进食动作并更新代谢激素：先按餐前饥饿度结算至当前时刻，再回升血糖与瘦素并回落饥饿素。
 * @param source - 当前身体设置与独立模拟递质状态。
 * @param beforeHunger - 进食前规范饥饿值（0 至 1）。
 * @param canonical - 进食后的最新规范三维生理值。
 * @param now - 进食事件发生的毫秒时间。
 * @param schedule - 可选的本地作息时间。
 * @returns 未提交的新身体状态副本。
 */
export function applyBodyMeal(
  source: HomeBodyState,
  beforeHunger: number,
  canonical: CanonicalVitals,
  now: number,
  schedule: BodySchedule = defaultSchedule,
): HomeBodyState {
  validateBodyInputs(canonical, schedule)
  if (typeof beforeHunger !== 'number' || !Number.isFinite(beforeHunger) || beforeHunger < 0 || beforeHunger > 1) {
    throw new Error('companion: invalid canonical vitals')
  }
  if (!Number.isFinite(now) || now < 0) throw new Error('companion: invalid body time')
  const result = structuredClone(source)
  const p = settlePhysiology(result.physiology, { ...canonical, hunger: beforeHunger }, now, schedule)
  p.glucose = clamp(p.glucose + (beforeHunger > 0.6 ? 0.26 : 0.16))
  p.leptin = clamp(p.leptin + 0.15)
  p.ghrelin = clamp(p.ghrelin - 0.22)
  p.lastUpdate = now
  result.physiology = p
  return result
}

/**
 * 显式重抽指定日的模拟周期感受，不建立周期起点。
 * @param source - 当前身体设置和每日记录。
 * @param day - 本地日期，格式 YYYY-MM-DD。
 * @returns 将由拥有者原子提交的副本。
 */
export function rerollBodyState(source: HomeBodyState, day: string): HomeBodyState {
  if (!cycleDay(source.config, day)) throw new Error('companion: cycle start is not set')
  const result = structuredClone(source), values = rollSymptoms(result.config, day, Math.random)
  result.daily = { ...result.daily, ...values, symptomDate: day }
  return result
}
