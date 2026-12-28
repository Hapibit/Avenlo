import { LiveVoiceError } from './failure.js'

/** 非预期 ASR 连接中断的默认有界指数退避毫秒序列。 */
export const ASR_RECONNECT_DELAYS_MS = [250, 1_000, 3_000] as const

/** ASR 重连成功后需持续稳定的最小毫秒数，满足后才重置退避重试预算。 */
export const ASR_RECONNECT_STABLE_MS = 10_000

/** ASR 指数退避正向随机抖动上限比例（`[0, 25%]`）。 */
const ASR_RECONNECT_JITTER_RATIO = 0.25

const FATAL_AUTH_CODES = new Set([
  'API_KEY_INVALID',
  'API_KEY_REQUIRED',
  'WORKSPACE_ID_REQUIRED',
  'REGION_MISMATCH',
  'INVALID_BASE_URL',
])
const FATAL_UPSTREAM_CODES = new Set(['InvalidApiKey', 'InvalidApiKeyFormat', 'MissingApiKey'])
const FATAL_AUTH_MESSAGE_RE = /\b(?:API_KEY_INVALID|InvalidApiKey|InvalidApiKeyFormat)\b|Unexpected server response: (?:401|403)\b/u

/**
 * 判断 ASR 连接或任务错误是否属于不可通过重连自愈的致命认证/配置失败。
 * @param error - 待判定的异常对象。
 * @returns 命中认证失败、HTTP 401/403 或 `API_KEY_INVALID`/`InvalidApiKey` 时返回 `true`。
 */
function isFatalAsrError(error: Error): boolean {
  if (error instanceof LiveVoiceError) {
    if (error.kind === 'auth' || error.status === 401 || error.status === 403
      || error.upstreamStatus === 401 || error.upstreamStatus === 403) {
      return true
    }
    if (error.code !== undefined && FATAL_AUTH_CODES.has(error.code)) return true
    if (error.upstreamCode !== undefined && FATAL_UPSTREAM_CODES.has(error.upstreamCode)) return true
  }
  return FATAL_AUTH_MESSAGE_RE.test(error.message)
}

/**
 * 计算带正向均匀抖动的 ASR 重连退避毫秒数（`[baseDelayMs, baseDelayMs * (1 + jitterRatio)]`）。
 * @param delaysMs - 退避延迟毫秒序列。
 * @param attempt - 当前重连序号（从 1 开始）。
 * @param random - 可选 `[0, 1)` 随机数源，默认使用 `Math.random`。
 * @returns 抖动后的非负整数延迟毫秒数。
 */
function computeAsrReconnectDelayMs(
  delaysMs: readonly number[],
  attempt: number,
  random: () => number = Math.random,
): number {
  const index = Math.max(0, Math.min(attempt - 1, delaysMs.length - 1))
  const rawBase = delaysMs[index] ?? 3_000
  const base = Number.isFinite(rawBase) && rawBase > 0 ? Math.trunc(rawBase) : 0
  if (base === 0) return 0
  const sample = random()
  const clamped = Number.isFinite(sample) ? Math.max(0, Math.min(1, sample)) : 0
  return base + Math.floor(base * ASR_RECONNECT_JITTER_RATIO * clamped)
}

/**
 * 管理 ASR 连接稳定窗口与有界抖动退避预算的状态机，防止闪断触发无限重连风暴。
 */
export class AsrReconnectBudget {
  #attempt = 0
  #connectedAt: number | undefined

  /** 当前已消耗的连续重连次数。 */
  get attempt(): number {
    return this.#attempt
  }

  /**
   * 记录 ASR 会话就绪的时间点；仅在稳定时长达到 {@link ASR_RECONNECT_STABLE_MS} 后才于下次异常时重置预算。
   * @param now - 当前时间戳（毫秒，默认 `Date.now()`）。
   */
  markReady(now = Date.now()): void {
    this.#connectedAt = now
  }

  /**
   * 根据错误致命性、稳定窗口与退避表决定是否允许安排下一次重连。
   * @param error - 触发本次断连的错误对象。
   * @param delaysMs - 配置的退避延迟表。
   * @param now - 当前时间戳（毫秒，默认 `Date.now()`）。
   * @param random - 可选 `[0, 1)` 随机数源。
   * @returns 允许重连时返回本次尝试号与抖动后退避毫秒数；不可重试或预算耗尽时返回 `undefined`。
   */
  nextRetry(
    error: Error,
    delaysMs: readonly number[],
    now = Date.now(),
    random: () => number = Math.random,
  ): { readonly attempt: number; readonly delayMs: number } | undefined {
    if (delaysMs.length === 0 || isFatalAsrError(error)) return undefined
    if (this.#connectedAt !== undefined && now - this.#connectedAt >= ASR_RECONNECT_STABLE_MS) {
      this.#attempt = 0
    }
    this.#connectedAt = undefined
    if (this.#attempt >= delaysMs.length) return undefined
    this.#attempt += 1
    return {
      attempt: this.#attempt,
      delayMs: computeAsrReconnectDelayMs(delaysMs, this.#attempt, random),
    }
  }

  /**
   * 重置重连预算与稳定起点状态。
   */
  reset(): void {
    this.#attempt = 0
    this.#connectedAt = undefined
  }
}
