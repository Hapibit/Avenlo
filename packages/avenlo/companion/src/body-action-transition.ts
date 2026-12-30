/** 模拟身体互动动作的动力学过渡、防刷冷却、氛围预设与持久化、指标差值计算与桌宠瞬态互动映射。 */
import type { StatementSync } from 'node:sqlite'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { BodyAction, BodyCueSummary, BodyMetric, BodyOverview, CanonicalVitals, HomeBodyState, VitalsCareBodyAction } from './body-state.ts'
import { vitalReservePercent } from './body-state.ts'
import type { CompanionCoreDb } from './core-db-client.ts'
import { classifyMoodLevel, summarizeBodyCue } from './kv-cache-shield.ts'
import { hasAsciiControlChar, isRecord, pickDefined } from './shared.ts'
import type {
  BodyActionOutcome,
  CompanionExtendedPetAction,
  CompanionRecentPetMoment,
  CompanionVibePreset,
  MoodChange,
  MoodState,
  SessionPosture,
  VitalsEvent,
} from './types.ts'

/** 会引起模拟情绪与身体递质联动的显式心情互动动作类型（安抚、惹怒、平复）。 */
export type AffectBodyAction = 'comfort' | 'annoy' | 'calm'

/** 三维生理照料动作对应的规范生理事件、指标键、余韵类型与中文反馈规格。 */
export interface VitalsCareActionSpec {
  readonly axis: keyof CanonicalVitals
  readonly metricKey: 'satiety' | 'hydration' | 'sleepiness'
  readonly metricLabel: '饱腹度' | '水分' | '精力'
  readonly vitalsChange: { readonly event: VitalsEvent; readonly delta?: Partial<CanonicalVitals> }
  readonly momentKind: CompanionExtendedPetAction
  readonly reactionLine: (saturated: boolean) => string
}

/** `feed` / `drink` / `rest` 面板生理照料动作的统一规格查表。 */
export const VITALS_CARE_ACTION_SPECS: Readonly<Record<VitalsCareBodyAction, VitalsCareActionSpec>> = {
  feed: {
    axis: 'hunger',
    metricKey: 'satiety',
    metricLabel: '饱腹度',
    vitalsChange: { event: 'ate', delta: { hunger: -0.08 } },
    momentKind: 'feed',
    reactionLine: saturated => saturated
      ? '已经吃得饱饱的啦，先慢慢消化一下吧~'
      : '吃饱喝足啦，精神恢复了不少~',
  },
  drink: {
    axis: 'thirst',
    metricKey: 'hydration',
    metricLabel: '水分',
    vitalsChange: { event: 'drank', delta: { thirst: 0.25 } },
    momentKind: 'drink',
    reactionLine: saturated => saturated
      ? '刚刚喝得挺够啦，现在嗓子润润的~'
      : '喝了温水舒服多了，状态清爽了不少~',
  },
  rest: {
    axis: 'sleepiness',
    metricKey: 'sleepiness',
    metricLabel: '精力',
    vitalsChange: { event: 'slept' },
    momentKind: 'sleep',
    reactionLine: saturated => saturated
      ? '现在精力已经很足啦，先活动活动吧~'
      : '小睡了一会儿，精力充沛啦~',
  },
}

/**
 * 判断身体动作是否为三维生理照料动作（`feed` / `drink` / `rest`）。
 * @param action - 待判定的身体动作。
 * @returns 若属于生理照料动作则返回 `true`。
 */
export function isVitalsCareBodyAction(action: BodyAction): action is VitalsCareBodyAction {
  return action === 'feed' || action === 'drink' || action === 'rest'
}

/**
 * 构造三维生理照料动作（喂食、喝水、小憩）执行前后的结构化反馈结果。
 * 将主生理储备百分比差值（`before` / `after` / `delta`）置于 `deltas` 首位，并附带衍生指标变化。
 * @param input - 照料动作、动作前后规范生理值与身体总览及当前心情标签。
 * @returns 面向界面与调用方的完整 `BodyActionOutcome`。
 */
export function buildVitalsCareOutcome(input: {
  readonly action: VitalsCareBodyAction
  readonly beforeVitals: CanonicalVitals
  readonly afterVitals: CanonicalVitals
  readonly beforeBodyOverview: BodyOverview
  readonly afterBodyOverview: BodyOverview
  readonly moodLabel: string
  readonly includeDerivedDeltas?: boolean
}): BodyActionOutcome {
  const { action, beforeVitals, afterVitals, beforeBodyOverview, afterBodyOverview, moodLabel, includeDerivedDeltas = true } = input
  const spec = VITALS_CARE_ACTION_SPECS[action]
  const beforeReserve = vitalReservePercent(beforeVitals[spec.axis])
  const afterReserve = vitalReservePercent(afterVitals[spec.axis])
  const saturated = beforeReserve >= 98
  const primaryDelta = {
    key: spec.metricKey,
    label: spec.metricLabel,
    before: beforeReserve,
    after: afterReserve,
    delta: afterReserve - beforeReserve,
  }
  const derivedDeltas = includeDerivedDeltas ? collectBodyMetricDeltas(beforeBodyOverview, afterBodyOverview) : []
  return {
    action,
    moodLabelBefore: moodLabel,
    moodLabelAfter: moodLabel,
    deltas: [primaryDelta, ...derivedDeltas],
    intimacyDelta: Math.max(0, afterBodyOverview.config.intimacy - beforeBodyOverview.config.intimacy),
    saturated,
    reactionLine: spec.reactionLine(saturated),
  }
}

const BODY_ACTION_COMBO_WINDOW_MS = 45_000
const BODY_ACTION_RESET_WINDOW_MS = 90_000
/** 安抚互动增加亲密度的最小冷却时长（60 秒），处于委屈/愤怒等负向情绪时不限冷却。 */
export const BODY_SOOTHE_INTIMACY_COOLDOWN_MS = 60_000

/** 搭子 4 档瞬态相处氛围预设对应的默认主动度与会话姿态配置。 */
export const VIBE_PRESET_SPECS: Record<CompanionVibePreset, {
  readonly proactivity: number | undefined
  readonly posture: SessionPosture
}> = {
  'focus-silent': {
    proactivity: 0,
    posture: {
      label: '专注静默',
      constraints: ['保持安静克制，仅在用户主动提问时简明回应，不主动延伸闲聊。'],
    },
  },
  'quiet-companion': {
    proactivity: 25,
    posture: {
      label: '轻声陪学',
      constraints: ['保持温和安静的陪学节奏，先给清晰重点，不打断用户思考。'],
    },
  },
  'normal-buddy': {
    proactivity: undefined,
    posture: { label: '自然' },
  },
  'chatty-clingy': {
    proactivity: 85,
    posture: {
      label: '活泼黏人',
      constraints: ['语气更亲近灵动，完成后可自然分享小感想或主动接话。'],
    },
  },
}

const VIBE_STATE_KV_KEY = 'vibe_state'

/** 持久化保存的搭子氛围档位与默认会话姿态。 */
export interface PersistedVibeState {
  readonly vibePreset?: CompanionVibePreset
  readonly defaultPosture: SessionPosture
}

function isValidVibePreset(value: unknown): value is CompanionVibePreset {
  return typeof value === 'string' && Object.hasOwn(VIBE_PRESET_SPECS, value)
}

function parsePersistedPosture(raw: unknown): SessionPosture | undefined {
  if (!isRecord(raw) || typeof raw['label'] !== 'string') return undefined
  const label = raw['label'].trim()
  if (label.length === 0 || Buffer.byteLength(label) > 128 || hasAsciiControlChar(label)) return undefined
  const rawConstraints = raw['constraints']
  if (rawConstraints === undefined) return { label }
  if (!Array.isArray(rawConstraints) || rawConstraints.length > 8) return undefined
  const constraints: string[] = []
  for (const line of rawConstraints) {
    if (typeof line !== 'string' || line.trim().length === 0 || Buffer.byteLength(line) > 256 || hasAsciiControlChar(line)) {
      return undefined
    }
    constraints.push(line)
  }
  return constraints.length > 0 ? { label, constraints } : { label }
}

/** 在 SQLite 事务中读取已持久化的氛围档位与默认姿态（缺失或损坏时安全回退自然默认值）。 */
export function readVibeStateInTx(prepare: (sql: string) => StatementSync): PersistedVibeState {
  const fallback: PersistedVibeState = { defaultPosture: structuredClone(VIBE_PRESET_SPECS['normal-buddy'].posture) }
  const row = prepare('SELECT value_json FROM companion_kv WHERE key = ?').get(VIBE_STATE_KV_KEY) as { value_json?: unknown } | undefined
  if (typeof row?.value_json !== 'string') return fallback
  try {
    const parsed: unknown = JSON.parse(row.value_json)
    if (!isRecord(parsed) || parsed['format'] !== 1) return fallback
    const vibePreset = isValidVibePreset(parsed['vibePreset']) ? parsed['vibePreset'] : undefined
    const parsedPosture = parsePersistedPosture(parsed['defaultPosture'])
    const defaultPosture = parsedPosture
      ?? structuredClone((vibePreset !== undefined ? VIBE_PRESET_SPECS[vibePreset] : VIBE_PRESET_SPECS['normal-buddy']).posture)
    return { ...pickDefined({ vibePreset }), defaultPosture }
  } catch (error: unknown) {
    if (error instanceof SyntaxError) return fallback
    throw error
  }
}

/** 在当前 SQLite 事务中写入氛围档位与默认姿态。 */
export function writeVibeStateInTx(
  prepare: (sql: string) => StatementSync,
  state: PersistedVibeState,
  now = Date.now(),
): void {
  prepare(
    `INSERT INTO companion_kv (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(
    VIBE_STATE_KV_KEY,
    JSON.stringify({ format: 1, ...pickDefined({ vibePreset: state.vibePreset }), defaultPosture: state.defaultPosture }),
    now,
  )
}

/** 在当前 SQLite 事务中清除已保存的氛围覆盖状态（恢复跟随基础人设 `proactivity`）。 */
export function clearVibeStateInTx(prepare: (sql: string) => StatementSync): void {
  prepare('DELETE FROM companion_kv WHERE key = ?').run(VIBE_STATE_KV_KEY)
}

/** 原子持久化当前氛围预设与默认姿态至 `avenlo-core.sqlite`。 */
export function writeVibeStateDb(db: CompanionCoreDb, state: PersistedVibeState, signal?: AbortSignal): void {
  signal?.throwIfAborted()
  db.withImmediateTx((_db, prepare) => {
    signal?.throwIfAborted()
    writeVibeStateInTx(prepare, state)
  })
}

function posturesEqual(a: SessionPosture, b: SessionPosture): boolean {
  return a.label === b.label
    && (a.constraints?.length ?? 0) === (b.constraints?.length ?? 0)
    && (a.constraints ?? []).every((line, idx) => line === b.constraints?.[idx])
}

/**
 * 将仍保留指定预设默认姿态的已附加根会话恢复为自然默认姿态，避免破坏模型单独设置的自定义会话姿态。
 */
export function restoreNormalPosturesFromPreset(
  postures: Map<SessionId, SessionPosture>,
  previousPreset: CompanionVibePreset | undefined,
): SessionPosture {
  const normalPosture = VIBE_PRESET_SPECS['normal-buddy'].posture
  if (previousPreset !== undefined) {
    const previousPosture = VIBE_PRESET_SPECS[previousPreset].posture
    for (const [sessionId, posture] of postures) {
      if (posturesEqual(posture, previousPosture)) {
        postures.set(sessionId, structuredClone(normalPosture))
      }
    }
  }
  return structuredClone(normalPosture)
}

/**
 * 取消全局静默时，将仍保留 `focus-silent` 姿态的已附加根会话恢复为自然默认姿态。
 * @param postures - 已附加根会话的瞬态姿态映射表。
 * @returns 新的默认普通姿态副本。
 */
export function restoreNormalPosturesFromFocusSilent(postures: Map<SessionId, SessionPosture>): SessionPosture {
  return restoreNormalPosturesFromPreset(postures, 'focus-silent')
}

/** 桌宠扩展瞬态互动对应的心情/生理及身体联动规格。 */
export type PetInteractionSpec =
  | {
    readonly kind: 'mood'
    readonly cooldownMs?: number
    readonly mood: MoodChange
    readonly bodyReaction?: { readonly action: 'comfort' | 'annoy'; readonly persistSoothe: boolean }
    readonly counterKind?: 'petting' | 'tail-slap'
    readonly summary: string
  }
  | {
    readonly kind: 'vitals'
    readonly event: VitalsEvent
    readonly counterKind?: 'treat'
    readonly summary: string
  }

/** 桌宠全量扩展动作到纯内存余韵与模拟状态变更的查表映射。 */
export const PET_INTERACTION_SPECS: Readonly<Record<CompanionExtendedPetAction, PetInteractionSpec>> = {
  petting: {
    kind: 'mood',
    cooldownMs: 30_000,
    mood: { label: '被摸摸很开心', reason: '用户轻点抚摸桌宠', deltas: { warmth: 0.06, calm: 0.04 } },
    bodyReaction: { action: 'comfort', persistSoothe: false },
    counterKind: 'petting',
    summary: '刚刚被温柔摸了摸头，心情暖洋洋的',
  },
  soothe: {
    kind: 'mood',
    mood: { label: '被安抚好多了', reason: '用户温柔安抚桌宠', deltas: { warmth: 0.12, calm: 0.10 } },
    bodyReaction: { action: 'comfort', persistSoothe: true },
    summary: '刚刚被温柔顺毛安抚，委屈消散了不少',
  },
  tickle: {
    kind: 'mood',
    mood: { label: '被挠痒咯咯笑', reason: '用户轻挠桌宠痒痒', deltas: { energy: 0.05, warmth: 0.08 } },
    bodyReaction: { action: 'comfort', persistSoothe: false },
    counterKind: 'petting',
    summary: '刚才被轻轻挠痒痒逗笑，精神活泼了不少',
  },
  poke: {
    kind: 'mood',
    mood: { label: '有点小傲娇', reason: '用户连续戳桌宠', deltas: { energy: 0.04, calm: -0.06 } },
    bodyReaction: { action: 'annoy', persistSoothe: false },
    summary: '刚才被戳了戳脸颊，正鼓起腮帮子有点小傲娇',
  },
  'tail-slap': {
    kind: 'mood',
    mood: { label: '气鼓鼓甩尾', reason: '桌宠被连续惹毛后甩尾抗议', deltas: { energy: 0.08, warmth: -0.08, calm: -0.14 } },
    bodyReaction: { action: 'annoy', persistSoothe: false },
    counterKind: 'tail-slap',
    summary: '刚才连续被戳毛，一尾巴甩脸后正气呼呼背过身',
  },
  sulking: {
    kind: 'mood',
    mood: { label: '背身生闷气', reason: '桌宠正背过身赌气', deltas: { warmth: -0.06, calm: -0.10 } },
    bodyReaction: { action: 'annoy', persistSoothe: false },
    summary: '刚才被惹毛后正背过身生闷气，等着被顺毛哄好',
  },
  wake: {
    kind: 'mood',
    mood: { label: '清醒', reason: '用户唤醒桌宠', deltas: { energy: 0.1 } },
    summary: '刚刚被轻轻叫醒，伸了个懒腰打起精神',
  },
  drink: {
    kind: 'vitals',
    event: 'drank',
    counterKind: 'treat',
    summary: '刚刚喝了冰西瓜消火，心情好多了',
  },
  feed: {
    kind: 'vitals',
    event: 'ate',
    counterKind: 'treat',
    summary: '刚刚被投喂了美味小食，肚子里暖乎乎的',
  },
  sleep: {
    kind: 'vitals',
    event: 'slept',
    summary: '刚刚伴着轻抚蜷起来准备小憩，呼吸平稳放松',
  },
}

/** 计算桌宠互动前后的离散表达状态键，仅当离散心情/体感阈值或余韵身份发生跃迁时才推进修订号。 */
export function computeDiscretePetExpressiveState(params: {
  readonly moodEnabled: boolean
  readonly settledMood: { readonly label: string; readonly current: MoodState['current'] }
  readonly settledVitals: { readonly label: string; readonly hints: readonly string[] }
  readonly bodyCue: BodyCueSummary | undefined
  readonly recentPetMoment: CompanionRecentPetMoment | undefined
  readonly relStageId: string
}): { readonly moodKey: string; readonly relStageId: string } {
  const { moodEnabled, settledMood, settledVitals, bodyCue, recentPetMoment, relStageId } = params
  const moodLabel = moodEnabled ? settledMood.label.trim() : ''
  const moodLevel = classifyMoodLevel({ label: settledMood.label, current: { ...settledMood.current } }, moodEnabled)
  const vitalsKey = `${settledVitals.label}|${settledVitals.hints.join(';')}`
  const bodyCueKey = bodyCue === undefined ? 'disabled' : (summarizeBodyCue(bodyCue)?.key ?? 'none')
  const momentKey = recentPetMoment === undefined ? 'none' : `${recentPetMoment.kind}|${recentPetMoment.summary.trim()}`
  return {
    moodKey: `${moodLabel}\0${moodLevel}\0${vitalsKey}\0${bodyCueKey}\0${momentKey}`,
    relStageId,
  }
}

/** 单次身体互动防刷冷却与亲密度节流的输入状态。 */
export interface BodyActionCooldownInput {
  readonly action: AffectBodyAction
  readonly now: number
  readonly lastBodyAction: AffectBodyAction | undefined
  readonly lastBodyActionAt: number
  readonly bodyActionStreak: number
  readonly lastEffectiveSootheIntimacyAt: number
  readonly beforeBodyState: HomeBodyState
  readonly beforeBodyOverview: Pick<BodyOverview, 'derived'>
}

/** 计算后的连击疲劳、饱和标记与是否允许本次安抚增加亲密度。 */
export interface BodyActionCooldownResult {
  readonly nextStreak: number
  readonly fatigue: number
  readonly saturated: boolean
  readonly beforeIrritability: number
  readonly persistSoothe: boolean
}

/**
 * 构造仅重抽模拟周期症状（`reroll`）时的无心情变更反馈结果。
 * @param moodLabel - 当前模拟心情标签。
 * @returns 不产生指标增量和连击疲劳的 `reroll` 互动结果。
 */
export function createRerollOutcome(moodLabel: string): BodyActionOutcome {
  return {
    action: 'reroll',
    moodLabelBefore: moodLabel,
    moodLabelAfter: moodLabel,
    deltas: [],
    intimacyDelta: 0,
    saturated: false,
    reactionLine: '重新感受了一下今天的模拟身体状态~',
  }
}

/**
 * 从指标数组中读取指定键的当前数值，缺失时返回 0。
 * @param metrics - 身体或情绪指标数组。
 * @param key - 目标指标键名。
 * @returns 指标数值，未命中时为 0。
 */
export function bodyMetricValue(metrics: readonly BodyMetric[], key: string): number {
  return metrics.find(entry => entry.key === key)?.value ?? 0
}

/**
 * 判定本次安抚或顺毛互动是否允许落盘累加亲密度（存在明确负向情绪，或距上次有效安抚已过冷却期）。
 * @param input - 当前时间戳、上次有效安抚时间及动作前身体快照。
 * @returns 允许累加亲密度与安抚次数时返回 `true`。
 */
export function canPersistSootheIntimacy(input: {
  readonly now: number
  readonly lastEffectiveSootheIntimacyAt: number
  readonly beforeBodyState: HomeBodyState
  readonly beforeBodyOverview: Pick<BodyOverview, 'derived'>
}): boolean {
  const beforeIrritability = bodyMetricValue(input.beforeBodyOverview.derived, 'irritability')
  const hasEmotionalDistress = input.beforeBodyState.physiology.anger >= 0.15
    || input.beforeBodyState.physiology.resentment >= 0.15
    || beforeIrritability >= 45
  return hasEmotionalDistress || input.now - input.lastEffectiveSootheIntimacyAt > BODY_SOOTHE_INTIMACY_COOLDOWN_MS
}

/**
 * 计算单次身体互动的连击窗口、衰减系数、饱和态以及安抚亲密度冷却判定。
 * @param input - 当前动作、时间戳、历史冷却游标与动作前身体快照。
 * @returns 更新后的连击次数、衰减系数、饱和标记与亲密度落盘许可。
 */
export function evaluateBodyActionCooldown(input: BodyActionCooldownInput): BodyActionCooldownResult {
  const {
    action,
    now,
    lastBodyAction,
    lastBodyActionAt,
    bodyActionStreak,
    lastEffectiveSootheIntimacyAt,
    beforeBodyState,
    beforeBodyOverview,
  } = input
  const elapsed = now - lastBodyActionAt
  let nextStreak = 0
  if (lastBodyAction === action && elapsed <= BODY_ACTION_RESET_WINDOW_MS) {
    nextStreak = elapsed <= BODY_ACTION_COMBO_WINDOW_MS ? bodyActionStreak + 1 : bodyActionStreak
  }
  const fatigue = Math.max(0.15, 0.65 ** nextStreak)
  const saturated = nextStreak >= 3

  const beforeIrritability = bodyMetricValue(beforeBodyOverview.derived, 'irritability')
  const persistSoothe = action === 'comfort' && canPersistSootheIntimacy({
    now,
    lastEffectiveSootheIntimacyAt,
    beforeBodyState,
    beforeBodyOverview,
  })
  return { nextStreak, fatigue, saturated, beforeIrritability, persistSoothe }
}

/**
 * 收集身体动作前后绝对值变化不少于 1 的情绪与生理衍生指标差值。
 * @param before - 动作执行前的身体总览快照。
 * @param after - 动作执行后的身体总览快照。
 * @returns 有显著变化的指标差值列表。
 */
export function collectBodyMetricDeltas(
  before: BodyOverview,
  after: BodyOverview,
): BodyActionOutcome['deltas'] {
  const beforeMap = new Map<string, number>()
  for (const metric of [...before.derived, ...before.state]) {
    beforeMap.set(metric.key, metric.value)
  }
  const deltas: {
    readonly key: string
    readonly label: string
    readonly delta: number
    readonly before: number
    readonly after: number
  }[] = []
  for (const metric of [...after.derived, ...after.state]) {
    const previous = beforeMap.get(metric.key)
    if (previous === undefined) continue
    const delta = metric.value - previous
    if (Math.abs(delta) >= 1) {
      deltas.push({ key: metric.key, label: metric.label, delta, before: previous, after: metric.value })
    }
  }
  return deltas
}

const LINGERING_NEGATIVE_MOOD_LABELS = new Set(['气鼓鼓', '有点生气', '有点小别扭', '困倦'])

/**
 * 根据身体互动前后的模拟情绪与生理指标生成渐进心情标签、增量、余韵分类和拟人反馈句。
 * @param input - 动作、连击疲劳、饱和状态及动作前后身体与心情快照。
 * @returns 心情变更参数、瞬态余韵动作类型与依结算后标签生成反馈短句的函数。
 */
export function buildBodyActionTransition(input: {
  readonly action: AffectBodyAction
  readonly fatigue: number
  readonly saturated: boolean
  readonly beforeMood: MoodState
  readonly beforeBody: HomeBodyState
  readonly beforeIrritability: number
  readonly afterBody: HomeBodyState
  readonly afterIrritability: number
}): {
  readonly nextLabel: string | undefined
  readonly deltas: MoodChange['deltas']
  readonly momentKind: CompanionExtendedPetAction
  readonly reactionLineFor: (moodLabelAfter: string) => string
} {
  const { action, fatigue, saturated, beforeMood, beforeBody, beforeIrritability, afterBody, afterIrritability } = input
  const beforeAnger = beforeBody.physiology.anger
  const afterAnger = afterBody.physiology.anger

  if (action === 'comfort') {
    let nextLabel: string | undefined
    if (afterAnger >= 0.2) {
      nextLabel = '消了点气'
    } else if (beforeAnger >= 0.15 || beforeMood.current.calm < 0.4) {
      nextLabel = '被安抚好多了'
    } else if (LINGERING_NEGATIVE_MOOD_LABELS.has(beforeMood.label)) {
      nextLabel = '暖洋洋'
    } else if (beforeMood.current.warmth >= 0.65 && afterAnger < 0.1) {
      nextLabel = beforeMood.label === '平静' ? '暖洋洋' : undefined
    } else {
      nextLabel = '暖洋洋'
    }
    return {
      nextLabel,
      deltas: { warmth: 0.2 * fatigue, calm: 0.12 * fatigue },
      momentKind: 'soothe',
      reactionLineFor: (moodLabelAfter) => {
        if (saturated) return '好啦好啦，已经抱得紧紧的啦，先歇会儿顺顺气~'
        if (afterAnger >= 0.2) return '哼……看在你诚心哄我的份上，勉强消了一点气~'
        if (beforeAnger >= 0.15 || beforeMood.current.calm < 0.4) return '被轻轻顺毛安抚了一下，委屈和火气一下子散了好多~'
        if (moodLabelAfter === '暖洋洋') return '被温柔地抱了抱，心里一下子变得暖洋洋的~'
        return '贴着蹭了蹭手心，原本的好心情又更甜了一点~'
      },
    }
  }
  if (action === 'annoy') {
    const nextLabel = afterAnger < 0.35 ? '有点小别扭' : afterAnger < 0.7 ? '有点生气' : '气鼓鼓'
    return {
      nextLabel,
      deltas: { warmth: -0.12 * fatigue, calm: -0.22 * fatigue },
      momentKind: afterAnger >= 0.7 ? 'tail-slap' : 'poke',
      reactionLineFor: () => {
        if (saturated) return '哼，再戳尾巴真的要炸毛啦！先停手啦~'
        if (afterAnger >= 0.7) return '唔！真的气鼓鼓了，尾巴都要翘起来甩人啦！'
        if (afterAnger >= 0.35) return '哼，突然这样惹我，真的有点生气了哦！'
        return '哎呀，稍微有点小别扭了啦~'
      },
    }
  }
  const physKeys = ['anger', 'fear', 'worry', 'dread'] as const
  const highBefore = physKeys.some(key => beforeBody.physiology[key] >= 0.15)
    || beforeIrritability >= 35
    || beforeMood.current.calm < 0.45
  const coolingStillActive = physKeys.some(key => afterBody.physiology[key] >= 0.12)
    || afterIrritability >= 30
  let nextLabel: string | undefined
  if (highBefore) {
    nextLabel = coolingStillActive ? '慢慢平复' : '平静'
  } else if (LINGERING_NEGATIVE_MOOD_LABELS.has(beforeMood.label)) {
    nextLabel = '平静'
  } else if (beforeMood.current.warmth >= 0.45 && beforeMood.label !== '平静' && beforeMood.label !== '慢慢平复') {
    nextLabel = undefined
  } else {
    nextLabel = '平静'
  }
  return {
    nextLabel,
    deltas: { calm: 0.22 * fatigue },
    momentKind: 'soothe',
    reactionLineFor: (moodLabelAfter) => {
      if (saturated) return '呼吸已经很平稳啦，不用一直顺气了哦~'
      if (moodLabelAfter === '慢慢平复') return '呼——跟着慢慢深呼吸，紧绷的情绪正在一点点降下来~'
      if (highBefore) return '深吸一口气再缓缓吐出，心头总算恢复平静了~'
      return '跟着稳稳呼吸了一轮，整个人更舒展从容了~'
    },
  }
}
