/**
 * 单阶段保分 MemRL 效用融合重排与 30 天指数半衰期效用衰减引擎。
 * 严禁丢弃第一阶段 `baseScore` 分差（禁止退化为 `1/(1+0.12*idx)`），亦禁止双重平方效用乘子。
 */

/** 效用分向中性值 `0` 自然衰减的默认半衰期天数。 */
export const DEFAULT_UTILITY_HALF_LIFE_DAYS = 30
/** MemRL 效用乘子下界（防止长期低效条目彻底归零而丧失探索恢复能力）。 */
export const MEMRL_MIN_MULTIPLIER = 0.65
/** MemRL 效用乘子上界（防止高分历史条目无界碾压高相关新候选）。 */
export const MEMRL_MAX_MULTIPLIER = 1.45

const MS_PER_DAY = 86_400_000

/** 单条进入单阶段 MemRL 融合重排的候选输入。 */
export interface MemrlRerankCandidate {
  /** 第一阶段相关性初排得分（正实数；保留真实分差）。 */
  readonly baseScore: number
  /** 原始累计效用分（缺省视为中性 `0`）。 */
  readonly utilityScore?: number | undefined
  /** 最近一次效用更新或检索时间（ISO 字符串或 Unix 毫秒时间戳）。 */
  readonly lastUtilityUpdateAt?: string | number | undefined
}

/** 经单阶段 MemRL 效用融合后的候选输出。 */
export type MemrlRerankedCandidate<T extends MemrlRerankCandidate> = T & {
  /** 经指数半衰期衰减后的有效效用分。 */
  readonly decayedUtilityScore: number
  /** 由衰减效用映射出的有界平滑乘子 `Q_eff`（`[0.65, 1.45]`）。 */
  readonly utilityMultiplier: number
  /** 单阶段保分融合最终得分：`baseScore * utilityMultiplier`。 */
  readonly finalScore: number
}

/** 单阶段 MemRL 重排可选参数。 */
export interface MemrlRerankOptions {
  /** 效用衰减半衰期天数（默认 `30` 天）。 */
  readonly halfLifeDays?: number | undefined
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function parseTimestampMs(raw: string | number | undefined): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : undefined
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/**
 * 按指数半衰期将原始累计效用分向中性值 `0` 衰减，防止陈旧 `+10` 规则永久垄断排序。
 * @param rawUtilityScore - 原始累计效用分。
 * @param lastUtilityUpdateAt - 最近一次效用更新或检索的时间戳（ISO 字符串或 Unix 毫秒）；缺失时不衰减。
 * @param nowMs - 当前 Unix 毫秒时间戳（默认 `Date.now()`）。
 * @param halfLifeDays - 半衰期天数（默认 `30`）。
 * @returns 经半衰期衰减后的有效效用分（保留 4 位小数）。
 */
export function computeDecayedUtilityScore(
  rawUtilityScore: number,
  lastUtilityUpdateAt: string | number | undefined,
  nowMs: number = Date.now(),
  halfLifeDays: number = DEFAULT_UTILITY_HALF_LIFE_DAYS,
): number {
  if (!Number.isFinite(rawUtilityScore) || rawUtilityScore === 0) return 0
  const updatedMs = parseTimestampMs(lastUtilityUpdateAt)
  if (updatedMs === undefined || !Number.isFinite(nowMs) || !Number.isFinite(halfLifeDays) || halfLifeDays <= 0) {
    return round4(rawUtilityScore)
  }
  const elapsedDays = Math.max(0, (nowMs - updatedMs) / MS_PER_DAY)
  if (elapsedDays === 0) return round4(rawUtilityScore)
  const decayFactor = Math.pow(0.5, elapsedDays / halfLifeDays)
  return round4(rawUtilityScore * decayFactor)
}

/**
 * 将衰减后的效用分平滑映射为严格有界的单次 MemRL 乘子 `Q_eff ∈ [0.65, 1.45]`；
 * 中性效用 `0` 严格返回 `1.0`（零冷启动回归）。
 * @param decayedUtilityScore - 经半衰期衰减后的效用分。
 * @returns 严格落在 `[0.65, 1.45]` 内的平滑效用乘子。
 */
export function computeMemrlUtilityMultiplier(decayedUtilityScore: number): number {
  if (!Number.isFinite(decayedUtilityScore) || decayedUtilityScore === 0) return 1
  if (decayedUtilityScore > 0) {
    const gain = (MEMRL_MAX_MULTIPLIER - 1) * Math.tanh(decayedUtilityScore / 4)
    return round4(Math.min(MEMRL_MAX_MULTIPLIER, 1 + gain))
  }
  const drop = (1 - MEMRL_MIN_MULTIPLIER) * Math.tanh(Math.abs(decayedUtilityScore) / 2.5)
  return round4(Math.max(MEMRL_MIN_MULTIPLIER, 1 - drop))
}

/**
 * 执行单阶段保分 MemRL 重排：直接计算 `finalScore = baseScore * Q_eff` 并稳定降序排列，
 * 完整保留第一阶段相关性分差，绝不丢弃 `baseScore` 或二次平方效用乘子。
 * @param candidates - 携带第一阶段 `baseScore` 与可选效用信息的候选列表。
 * @param nowMs - 当前 Unix 毫秒时间戳（默认 `Date.now()`）。
 * @param options - 可选半衰期配置。
 * @returns 附带 `decayedUtilityScore`、`utilityMultiplier` 与 `finalScore` 的降序候选数组。
 */
export function rerankCandidatesWithMemrl<T extends MemrlRerankCandidate>(
  candidates: readonly T[],
  nowMs: number = Date.now(),
  options: MemrlRerankOptions = {},
): MemrlRerankedCandidate<T>[] {
  const halfLifeDays = options.halfLifeDays ?? DEFAULT_UTILITY_HALF_LIFE_DAYS
  const scored = candidates.map((candidate, idx) => {
    const safeBase = Number.isFinite(candidate.baseScore) && candidate.baseScore > 0 ? candidate.baseScore : 0
    const decayedUtilityScore = computeDecayedUtilityScore(
      candidate.utilityScore ?? 0,
      candidate.lastUtilityUpdateAt,
      nowMs,
      halfLifeDays,
    )
    const utilityMultiplier = computeMemrlUtilityMultiplier(decayedUtilityScore)
    const finalScore = round6(safeBase * utilityMultiplier)
    return {
      idx,
      item: {
        ...candidate,
        decayedUtilityScore,
        utilityMultiplier,
        finalScore,
      },
    }
  })
  scored.sort((a, b) => b.item.finalScore - a.item.finalScore || a.idx - b.idx)
  return scored.map(entry => entry.item)
}
