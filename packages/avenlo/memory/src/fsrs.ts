/**
 * 学习域 FSRS-6 DSR（21 参数幂律遗忘曲线）人类掌握状态机与跨工作区可迁移性过滤。
 * 遵循 2025–2026 顶刊/顶会共识：AI 侧知识本体零衰减，仅人类掌握态按 FSRS-6 反向紧迫度调度复习。
 */
import { PUBLIC_TECH_ENTITY_TEST_RE } from './slots.ts'
import type { MemoryFsrsState, MemoryKind, MemoryRecord } from './types.ts'

export {
  CANONICAL_ALLERGEN_PATTERNS,
  extractDeterministicSlotKey,
  extractEntityKeys,
  normalizeFactSlotKey,
  normalizeSlotKeyAlias,
  normalizeTechToken,
  TECH_ALIAS_NORMALIZATION,
} from './slots.ts'

/** FSRS-6 默认 21 参数（w0–w20，含 w20 个性化幂律衰减指数）。 */
const FSRS6_DEFAULT_WEIGHTS: readonly number[] = [
  0.212, 1.2931, 2.3065, 8.2956,
  6.4133, 0.8334, 3.0194, 0.001,
  1.8722, 0.1666, 0.796, 1.4835,
  0.0614, 0.2629, 1.6483, 0.6014,
  1.8729, 0.5425, 0.0912, 0.0658,
  0.1542,
] as const

/** 默认目标保持率阈值；人类可提取率跌破此值时复习紧迫度上升。 */
const FSRS_DEFAULT_TARGET_RETENTION = 0.85
/** 晋升 verified_mastered 的最低跨间隔复测次数与稳定性门槛（天）。 */
const FSRS_MASTERY_MIN_VERIFIED_INTERVALS = 2
const FSRS_MASTERY_MIN_STABILITY_DAYS = 21
const MIN_SPACED_INTERVAL_MS = 20 * 3_600_000

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

/**
 * 计算 FSRS-6 幂律可提取率 R(t, S) ∈ [0, 1]（t = S 时 R = 0.9）。
 * @param state - 学习记忆的 FSRS 状态。
 * @param nowMs - 评估时刻（Unix 毫秒时间戳）。
 * @param decayExponent - 幂律衰减指数 w20。
 * @returns `[0, 1]` 范围内的可提取率。
 */
export function computeFsrsRetrievability(
  state: MemoryFsrsState,
  nowMs = Date.now(),
  decayExponent = FSRS6_DEFAULT_WEIGHTS[20] ?? 0.1542,
): number {
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now()
  const lastMs = Date.parse(state.lastReviewedAt)
  if (!Number.isFinite(lastMs)) return 0.5
  const elapsedDays = Math.max(0, (safeNowMs - lastMs) / 86_400_000)
  const stability = Number.isFinite(state.stabilityDays) ? Math.max(0.1, state.stabilityDays) : 1
  const decay = Number.isFinite(decayExponent) ? Math.max(0.05, decayExponent) : (FSRS6_DEFAULT_WEIGHTS[20] ?? 0.1542)
  const factor = Math.pow(0.9, -1 / decay) - 1
  const raw = Math.pow(1 + factor * (elapsedDays / stability), -decay)
  return Number.isFinite(raw) ? clamp(raw, 0, 1) : 0.5
}

/**
 * 计算学习域复习紧迫度（随 R(t) 下跌单调上升）；未达到期阈值前保持温和，跌破后显著抬升。
 * @param state - 学习记忆的 FSRS 状态。
 * @param nowMs - 评估时刻（Unix 毫秒时间戳）。
 * @param targetRetention - 目标保持率阈值（默认 `0.85`）。
 * @returns `[0, 2]` 范围内的复习紧迫度分值。
 */
export function computeStudyReviewUrgency(
  state: MemoryFsrsState,
  nowMs = Date.now(),
  targetRetention = FSRS_DEFAULT_TARGET_RETENTION,
): number {
  const safeTarget = Number.isFinite(targetRetention) ? clamp(targetRetention, 0.5, 0.99) : FSRS_DEFAULT_TARGET_RETENTION
  const retrievability = computeFsrsRetrievability(state, nowMs)
  const deficit = Math.max(0, safeTarget - retrievability)
  const base = 1 - retrievability
  const urgency = base + deficit * 1.5
  return Number.isFinite(urgency) ? clamp(urgency, 0, 2) : 0.5
}

/**
 * 按目标保持率（默认 0.85）与幂律衰减指数 w20 反解 FSRS-6 下次复习间隔（天）。
 */
function invertFsrsIntervalDays(
  stabilityDays: number,
  targetRetention = FSRS_DEFAULT_TARGET_RETENTION,
  decayExponent = FSRS6_DEFAULT_WEIGHTS[20] ?? 0.1542,
): number {
  const decay = Number.isFinite(decayExponent) ? Math.max(0.05, decayExponent) : (FSRS6_DEFAULT_WEIGHTS[20] ?? 0.1542)
  const factor = Math.pow(0.9, -1 / decay) - 1
  const safeTarget = Number.isFinite(targetRetention) ? clamp(targetRetention, 0.5, 0.99) : FSRS_DEFAULT_TARGET_RETENTION
  const safeStability = Number.isFinite(stabilityDays) ? Math.max(0.1, stabilityDays) : 1
  const raw = (safeStability / factor) * (Math.pow(safeTarget, -1 / decay) - 1)
  return Number.isFinite(raw) ? clamp(Math.round(raw * 10) / 10, 0.5, 365) : 1
}

/**
 * 创建学习域新错题/薄弱点的初始 FSRS-6 状态（基于 w0–w5 初始化 D/S，首次复习至少 24 小时后验证，杜绝“当下懂了=已掌握”）。
 * @param nowIso - 建卡时刻的 ISO 时间戳。
 * @param weak - 是否按薄弱点/错题（rating=1）初始化。
 * @returns 初始化的 FSRS-6 状态对象。
 */
export function createInitialFsrsState(nowIso = new Date().toISOString(), weak = true): MemoryFsrsState {
  const w = FSRS6_DEFAULT_WEIGHTS
  const nowMs = Date.parse(nowIso)
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now()
  const initialRating = weak ? 1 : 3
  const w0 = w[0] ?? 0.212
  const w2 = w[2] ?? 2.3065
  const w4 = w[4] ?? 6.4133
  const w5 = w[5] ?? 0.8334
  const stabilityDays = Math.round(clamp(weak ? Math.max(1.0, w0) : Math.max(2.3, w2), 0.5, 30) * 100) / 100
  const difficulty = Math.round(clamp(w4 - Math.exp(w5 * (initialRating - 1)) + 1, 1, 10) * 100) / 100
  const intervalDays = invertFsrsIntervalDays(stabilityDays)
  const nextReviewAt = new Date(safeNowMs + intervalDays * 86_400_000).toISOString()
  return {
    difficulty,
    stabilityDays,
    lastReviewedAt: new Date(safeNowMs).toISOString(),
    nextReviewAt,
    reps: 0,
    lapses: weak ? 1 : 0,
    verifiedIntervals: 0,
  }
}

/**
 * 按 4 档评分（1=Again 错/忘, 2=Hard 提示后对, 3=Good 独立做对, 4=Easy 迅速变式做对）推进完整 21 参数 FSRS-6 DSR 状态，
 * 并按目标保持率 0.85 反解下次复习间隔。
 * 仅当经历 >=2 次跨间隔（>=20h）独立成功复测且稳定性 >=21 天时才允许晋升 `mastered`。
 * @param previous - 先前 FSRS-6 状态；冷启动时为 `undefined`。
 * @param rating - 本次复测自评等级（`1`–`4`）。
 * @param nowIso - 复测时刻的 ISO 时间戳。
 * @param targetRetention - 目标保持率阈值（默认 `0.85`）。
 * @returns 更新后的 FSRS 状态及是否满足 `mastered` 晋升条件标志。
 */
export function advanceFsrsState(
  previous: MemoryFsrsState | undefined,
  rating: 1 | 2 | 3 | 4,
  nowIso = new Date().toISOString(),
  targetRetention = FSRS_DEFAULT_TARGET_RETENTION,
): { readonly fsrs: MemoryFsrsState; readonly promotedToMastered: boolean } {
  if (!Number.isInteger(rating) || rating < 1 || rating > 4) {
    throw new Error('memory: FSRS rating 必须为 1–4 整数。')
  }
  const w = FSRS6_DEFAULT_WEIGHTS
  const nowMs = Date.parse(nowIso)
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now()
  const base = previous ?? createInitialFsrsState(new Date(safeNowMs).toISOString(), rating === 1)
  const safeBaseD = Number.isFinite(base.difficulty) ? clamp(base.difficulty, 1, 10) : 5
  const safeBaseS = Number.isFinite(base.stabilityDays) ? Math.max(0.1, base.stabilityDays) : 1
  const safeBaseReps = Number.isFinite(base.reps) && base.reps >= 0 ? Math.trunc(base.reps) : 0
  const safeBaseLapses = Number.isFinite(base.lapses) && base.lapses >= 0 ? Math.trunc(base.lapses) : 0
  const safeBaseVerified = Number.isFinite(base.verifiedIntervals) && base.verifiedIntervals >= 0 ? Math.trunc(base.verifiedIntervals) : 0
  const safeBase: MemoryFsrsState = {
    ...base,
    difficulty: safeBaseD,
    stabilityDays: safeBaseS,
    reps: safeBaseReps,
    lapses: safeBaseLapses,
    verifiedIntervals: safeBaseVerified,
  }
  const lastMs = Date.parse(safeBase.lastReviewedAt)
  const elapsedMs = Number.isFinite(lastMs) ? Math.max(0, safeNowMs - lastMs) : 0
  const elapsedDays = elapsedMs / 86_400_000
  const r = computeFsrsRetrievability(safeBase, safeNowMs, w[20] ?? 0.1542)

  // FSRS-6 难度均值回归更新（使用 w4, w5, w6, w7）
  const d0Good = clamp((w[4] ?? 6.4133) - Math.exp((w[5] ?? 0.8334) * 2) + 1, 1, 10)
  const deltaD = -(w[6] ?? 3.0194) * (rating - 3)
  const dampedD = safeBase.difficulty + deltaD * ((10 - safeBase.difficulty) / 9)
  const w7 = w[7] ?? 0.001
  const rawNextD = w7 * d0Good + (1 - w7) * dampedD
  const nextD = Number.isFinite(rawNextD) ? clamp(rawNextD, 1, 10) : 5

  let nextS: number
  let nextLapses = safeBase.lapses
  let nextVerified = safeBase.verifiedIntervals

  if (safeBase.reps === 0 && (previous === undefined || elapsedDays < 1)) {
    // 首次复测（含建卡时预置 reps=0 初始态且未跨日）：按 w0..w3 初始化稳定性，不重复叠加初始 weak lapses
    const initS = w[rating - 1] ?? 1.0
    nextS = clamp(Math.max(0.5, initS), 0.5, 3650)
    if (rating === 1) {
      nextLapses = Math.max(1, safeBase.lapses)
      nextVerified = 0
    }
  } else if (elapsedDays < 1 && safeBase.reps > 0) {
    // 同日短间隔复习（FSRS-6 使用 w17, w18, w19）；严格遵守 20h 跨间隔门槛
    const shortTermFactor = Math.exp((w[17] ?? 0.5425) * (rating - 3 + (w[18] ?? 0.0912)))
      * Math.pow(Math.max(0.1, safeBase.stabilityDays), -(w[19] ?? 0.0658))
    const boundedFactor = rating >= 3 ? Math.max(1, shortTermFactor) : shortTermFactor
    const candidateS = safeBase.stabilityDays * boundedFactor
    nextS = Number.isFinite(candidateS) ? clamp(candidateS, 0.2, 3650) : safeBase.stabilityDays
    if (rating === 1) {
      nextLapses += 1
      nextVerified = 0
    } else if (rating >= 3 && elapsedMs >= MIN_SPACED_INTERVAL_MS) {
      nextVerified += 1
    }
  } else if (rating === 1) {
    // 遗忘后稳定性重置（FSRS-6 使用 w11, w12, w13, w14）
    nextLapses = safeBase.reps === 0 ? Math.max(1, safeBase.lapses) : safeBase.lapses + 1
    nextVerified = 0
    const sForget = (w[11] ?? 1.4835)
      * Math.pow(nextD, -(w[12] ?? 0.0614))
      * (Math.pow(safeBase.stabilityDays + 1, w[13] ?? 0.2629) - 1)
      * Math.exp((w[14] ?? 1.6483) * (1 - r))
    const candidateS = Number.isFinite(sForget)
      ? Math.min(safeBase.stabilityDays, Math.max(w[0] ?? 0.212, sForget))
      : Math.max(0.2, Math.min(safeBase.stabilityDays, 1))
    nextS = clamp(candidateS, 0.2, 3650)
  } else {
    // 跨日回忆成功稳定性增长（FSRS-6 使用 w8, w9, w10, w15, w16）
    const hardPenalty = rating === 2 ? (w[15] ?? 0.6014) : 1
    const easyBonus = rating === 4 ? (w[16] ?? 1.8729) : 1
    const gain = Math.exp(w[8] ?? 1.8722)
      * (11 - nextD)
      * Math.pow(Math.max(0.1, safeBase.stabilityDays), -(w[9] ?? 0.1666))
      * (Math.exp((w[10] ?? 0.796) * (1 - r)) - 1)
      * hardPenalty
      * easyBonus
    const candidateS = Number.isFinite(gain) ? safeBase.stabilityDays * (1 + Math.max(0.15, gain)) : safeBase.stabilityDays * 1.15
    nextS = Number.isFinite(candidateS) ? clamp(candidateS, 0.5, 3650) : 1
    if (rating >= 3 && elapsedMs >= MIN_SPACED_INTERVAL_MS) {
      nextVerified += 1
    }
  }

  const intervalDays = invertFsrsIntervalDays(nextS, targetRetention, w[20] ?? 0.1542)
  const fsrs: MemoryFsrsState = {
    difficulty: Math.round(nextD * 100) / 100,
    stabilityDays: Math.round(nextS * 100) / 100,
    lastReviewedAt: new Date(safeNowMs).toISOString(),
    nextReviewAt: new Date(safeNowMs + intervalDays * 86_400_000).toISOString(),
    reps: safeBase.reps + 1,
    lapses: nextLapses,
    verifiedIntervals: nextVerified,
  }
  const promotedToMastered = rating >= 3
    && fsrs.verifiedIntervals >= FSRS_MASTERY_MIN_VERIFIED_INTERVALS
    && fsrs.stabilityDays >= FSRS_MASTERY_MIN_STABILITY_DAYS
  return { fsrs, promotedToMastered }
}

/**
 * 判定工作区记忆是否属于安全可跨项目迁移的通用技术经验（白名单公共技术词 + 工作区私有标识拒绝表）。
 * @param input - 记忆正文、种类与当前工作区保密/标签上下文。
 * @returns `'portable'` 或 `'workspace_bound'`。
 */
export function classifyTransferability(input: {
  readonly text: string
  readonly kind?: MemoryKind
  readonly workspaceLabel?: string
  readonly confidentialWorkspace?: boolean
}): 'portable' | 'workspace_bound' {
  if (input.confidentialWorkspace) return 'workspace_bound'
  if (input.kind !== 'pitfall' && input.kind !== 'template') return 'workspace_bound'
  const norm = input.text.normalize('NFKC')
  if (!PUBLIC_TECH_ENTITY_TEST_RE.test(norm)) return 'workspace_bound'
  // 含具体本地端口、盘符路径、仓库内路径或专有内部域名一律绑定当前工作区，防 NDA 静默外泄。
  if (/(?:[a-z]:\\|\/Users\/|\/home\/|127\.0\.0\.1:\d+|localhost:\d+|\bpackages\/|\bapps\/|\.internal\b|\.corp\b|\.local\b)/iu.test(norm)) {
    return 'workspace_bound'
  }
  if (input.workspaceLabel !== undefined) {
    const cleanWs = input.workspaceLabel.trim().toLowerCase()
    if (cleanWs.length >= 3 && norm.toLowerCase().includes(cleanWs)) {
      return 'workspace_bound'
    }
  }
  return 'portable'
}

/**
 * 判断一条记录是否属于学习域需 FSRS-6 复习追踪的概念/薄弱/错题/误区条目。
 * @param record - 待判定的记忆记录字段切片。
 * @returns 属于尚未掌握的学习域追踪条目时返回 `true`。
 */
export function isFsrsTrackedStudyRecord(record: Pick<MemoryRecord, 'domain' | 'kind' | 'mastery'>): boolean {
  return record.domain === 'study'
    && (
      record.kind === 'mistake'
      || record.kind === 'weak_concept'
      || record.kind === 'misconception'
      || record.kind === 'reviewed_concept'
    )
    && record.mastery !== 'mastered'
    && record.mastery !== 'resolved'
}
