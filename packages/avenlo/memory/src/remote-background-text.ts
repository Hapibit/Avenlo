/** 后台记忆整理与巩固专用的有界临时模型调用封装。 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  estimateMemoryTokenCount,
  refundBackgroundExtraCall,
  reserveBackgroundExtraCall,
  type BudgetLedger,
} from './budget-ledger.ts'
import {
  pickLowReasoningEffort,
  runBoundedEphemeralLlmCall,
  type MemoryBackgroundCallPurpose,
} from './ephemeral-llm-call.ts'
import { pickDefined } from './internal-helpers.ts'

export { pickLowReasoningEffort }

/** 后台记忆整理流式回退的最大字符数硬顶，阻断失控长输出占用内存。 */
export const MAX_BACKGROUND_REVIEW_CHARS = 4_096

/** 后台记忆整理流式回退的单次超时上限（毫秒）。 */
export const BACKGROUND_REVIEW_TIMEOUT_MS = 30_000

/** 后台生成不写 Session：优先官方临时调用，路由不支持时用同一 provider/model 有界流式生成。 */
async function backgroundTextInternal(
  ctx: Context,
  agent: Agent,
  prompt: string,
  signal: AbortSignal,
  softStreamFailure: boolean,
  options?: {
    readonly system?: string
    readonly purpose?: MemoryBackgroundCallPurpose
    readonly reserveFallback?: () => boolean
    readonly onDispatched?: () => void
    readonly budgetEstimatedTokens?: number
    readonly budgetCreditId?: string
  },
): Promise<string | undefined> {
  const outcome = await runBoundedEphemeralLlmCall({
    ctx,
    agent,
    prompt,
    maxOutputTokens: 1024,
    maxResponseChars: MAX_BACKGROUND_REVIEW_CHARS,
    timeoutMs: BACKGROUND_REVIEW_TIMEOUT_MS,
    signal,
    allowDuringActiveTurn: false,
    requireIdleInbox: true,
    catchEphemeralError: softStreamFailure,
    trimEphemeralText: false,
    throwOnUnavailable: !softStreamFailure,
    throwOnStreamError: !softStreamFailure,
    checkBudgetBeforeAvailability: true,
    allowPrimaryFallback: !softStreamFailure,
    overflowBehavior: 'throw',
    ...pickDefined({
      system: options?.system,
      purpose: options?.purpose,
      onBeforeFallback: options?.reserveFallback,
      onDispatched: options?.onDispatched,
      budgetEstimatedTokens: options?.budgetEstimatedTokens,
      budgetCreditId: options?.budgetCreditId,
    }),
  })
  return outcome.status === 'ok' ? outcome.text : undefined
}

/** 严格后台文本生成（空返回或超时抛出可读错误；仅用户显式触发允许 `allowPrimaryFallback: true`）。 */
export async function backgroundText(
  ctx: Context,
  agent: Agent,
  prompt: string,
  signal: AbortSignal,
  options?: {
    readonly system?: string
    readonly purpose?: MemoryBackgroundCallPurpose
    readonly onDispatched?: () => void
    readonly budgetEstimatedTokens?: number
    readonly budgetCreditId?: string
  },
): Promise<string> {
  const result = await backgroundTextInternal(ctx, agent, prompt, signal, false, options)
  if (result === undefined) throw new Error('memory: 后台整理没有返回文本。')
  return result
}

/**
 * 软失败后台文本生成（流式失败、配额耗尽或超时返回 `undefined`）。
 * @param ctx - Cordis 运行时上下文。
 * @param agent - 所属主会话或隔离后台代理实例。
 * @param prompt - 发送给模型的动态用户消息内容。
 * @param signal - 外部中止信号。
 * @param budgetOptions - 可选后台额外调用预算 ledger、目录、窗口覆写与静态系统前缀/用途分桶参数。
 * @returns 模型返回的清洗文本；受预算上限拦截、流失败或超时时返回 `undefined`。
 */
export async function tryBackgroundText(
  ctx: Context,
  agent: Agent,
  prompt: string,
  signal: AbortSignal,
  budgetOptions?: {
    readonly ledger?: BudgetLedger
    readonly storeDirectory?: string
    readonly store?: object
    readonly window?: string
    readonly creditId?: string
    readonly system?: string
    readonly purpose?: MemoryBackgroundCallPurpose
  },
): Promise<string | undefined> {
  const estimatedCost =
    estimateMemoryTokenCount(budgetOptions?.system ?? '')
    + estimateMemoryTokenCount(prompt)
    + 1_024
  const reserveAttempt = (creditId: string | undefined) => reserveBackgroundExtraCall({
    ctx,
    estimatedCost,
    ...pickDefined({
      ledger: budgetOptions?.ledger,
      storeDirectory: budgetOptions?.storeDirectory,
      store: budgetOptions?.store,
      window: budgetOptions?.window,
      creditId,
    }),
  })
  const effectiveCreditId = budgetOptions?.creditId ?? `bg-text:${randomUUID()}`
  const reservation = reserveAttempt(effectiveCreditId)
  if (!reservation.allowed) return undefined
  const dispatchState = { dispatched: false }
  try {
    // 后台静默调用始终保持 softStreamFailure=true（即 allowPrimaryFallback: false）；
    // NO_ADAPTER 回落复用同一 creditId，依赖 BudgetLedger 幂等去重避免单次调用双倍扣费。
    return await backgroundTextInternal(ctx, agent, prompt, signal, true, {
      ...pickDefined({
        system: budgetOptions?.system,
        purpose: budgetOptions?.purpose,
      }),
      budgetEstimatedTokens: estimatedCost,
      budgetCreditId: effectiveCreditId,
      onDispatched: () => { dispatchState.dispatched = true },
      reserveFallback: () => reserveBackgroundExtraCall({
        ctx,
        estimatedCost,
        window: reservation.window,
        creditId: effectiveCreditId,
        ...pickDefined({
          ledger: budgetOptions?.ledger,
          storeDirectory: budgetOptions?.storeDirectory,
          store: budgetOptions?.store,
        }),
      }).allowed,
    })
  } finally {
    if (!dispatchState.dispatched && !reservation.deduplicated) {
      refundBackgroundExtraCall({
        ctx,
        window: reservation.window,
        amount: estimatedCost,
        creditId: `${effectiveCreditId}:refund`,
        ...pickDefined({
          ledger: budgetOptions?.ledger,
          storeDirectory: budgetOptions?.storeDirectory,
          store: budgetOptions?.store,
        }),
      })
    }
  }
}
