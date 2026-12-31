/**
 * 学习助手专属后台子配额（`bg:aux-study` Token + `bg:aux-study-calls` 次数 + 全站共享 `bg:aux`）原子预占与退还。
 * 底层走 `BudgetLedger.reserveBatch` / `refundBatch` 单次 `BEGIN IMMEDIATE` 事务，彻底杜绝半回滚泄露与 `creditId` 重试绕过。
 */
import {
  SHARED_AUX_STUDY_CALLS_WINDOW_PREFIX,
  SHARED_AUX_STUDY_DEFAULT_CALL_LIMIT,
  SHARED_AUX_STUDY_DEFAULT_TOKEN_GRANT,
  SHARED_AUX_STUDY_WINDOW_PREFIX,
  utcDay,
} from '@deepseek-ai/dsh-avenlo-contracts'
import {
  DEFAULT_BACKGROUND_TOKEN_BUDGET,
  resolveActiveBackgroundBudgetLedger,
  resolveDailyAuxBudgetWindow,
  resolveEffectiveBackgroundWindow,
  type BackgroundBudgetLedgerSource,
  type BudgetReserveResult,
} from './budget-ledger.ts'
import { pickDefined } from './internal-helpers.ts'

/** 学习助手专属后台子配额日度 Token 窗口前缀。 */
export const DEFAULT_STUDY_AUX_BUDGET_WINDOW_PREFIX = SHARED_AUX_STUDY_WINDOW_PREFIX
/** 学习助手专属后台子配额默认日度 Token 上限（25k Token）。 */
export const DEFAULT_STUDY_AUX_TOKEN_BUDGET = SHARED_AUX_STUDY_DEFAULT_TOKEN_GRANT
/** 学习助手专属后台子配额日度调用次数窗口前缀。 */
export const DEFAULT_STUDY_AUX_CALLS_WINDOW_PREFIX = SHARED_AUX_STUDY_CALLS_WINDOW_PREFIX
/** 学习助手专属后台子配额默认日度调用次数上限（20 次）。 */
export const DEFAULT_STUDY_AUX_CALL_LIMIT = SHARED_AUX_STUDY_DEFAULT_CALL_LIMIT

/**
 * 解析按 UTC 日期滚动的学习助手子配额 Token 窗口名（`bg:aux-study:YYYY-MM-DD`）。
 * @param now - 可选日期或毫秒时间戳，默认当前时间。
 * @returns 学习助手 Token 子配额窗口名。
 */
export function resolveDailyStudyTokenBudgetWindow(now: Date | number = Date.now()): string {
  return `${SHARED_AUX_STUDY_WINDOW_PREFIX}:${utcDay(now instanceof Date ? now.getTime() : now)}`
}

/**
 * 解析按 UTC 日期滚动的学习助手子配额调用次数窗口名（`bg:aux-study-calls:YYYY-MM-DD`）。
 * @param now - 可选日期或毫秒时间戳，默认当前时间。
 * @returns 学习助手调用次数子配额窗口名。
 */
export function resolveDailyStudyCallsBudgetWindow(now: Date | number = Date.now()): string {
  return `${SHARED_AUX_STUDY_CALLS_WINDOW_PREFIX}:${utcDay(now instanceof Date ? now.getTime() : now)}`
}

/** 学习助手专属后台子配额（Token + 调用次数 + 全站 `bg:aux`）原子预占结果。 */
export interface StudySubBudgetReserveResult {
  readonly allowed: boolean
  readonly deduplicated: boolean
  readonly blockedBy?: 'study-tokens' | 'study-calls' | 'global-aux'
  readonly reason?: string
  readonly tokenWindow: string
  readonly callsWindow: string
  readonly globalWindow: string
  readonly studyTokens: BudgetReserveResult
  readonly studyCalls?: BudgetReserveResult
  readonly globalAux?: BudgetReserveResult
}

/** 学习助手子配额操作共享选项。 */
export interface StudyAuxBudgetOptions extends BackgroundBudgetLedgerSource {
  readonly estimatedTokens: number
  readonly creditId?: string
  readonly tokenGrant?: number
  readonly callLimit?: number
  readonly globalTokenGrant?: number
  readonly tokenWindow?: string
  readonly callsWindow?: string
  readonly globalWindow?: string
  readonly now?: Date | number
}

function resolveStudyBudgetContext(options: StudyAuxBudgetOptions) {
  const ledger = resolveActiveBackgroundBudgetLedger(pickDefined({
    ledger: options.ledger, storeDirectory: options.storeDirectory, store: options.store, ctx: options.ctx,
  }))
  const now = options.now ?? Date.now()
  const explicitGlobal = options.now === undefined ? undefined : resolveDailyAuxBudgetWindow(now)
  return {
    ledger,
    tokenWindow: options.tokenWindow ?? resolveDailyStudyTokenBudgetWindow(now),
    callsWindow: options.callsWindow ?? resolveDailyStudyCallsBudgetWindow(now),
    globalWindow: options.globalWindow ?? resolveEffectiveBackgroundWindow(ledger, explicitGlobal),
  }
}

/**
 * 在单一原子 `BEGIN IMMEDIATE` 事务中同时预占学习子配额（默认 25k Token / 20 次/UTC日）与全站 `bg:aux`；
 * 任一层不足即零写入拒绝且不留孤儿 `am_credit` 键，严禁回退主模型。
 * @param options - 账本来源、预估 Token 数及可选窗口覆盖参数。
 * @returns 含放行标志、阻断层与各窗口回执的原子预占结果。
 */
export function reserveStudyAuxBudget(options: StudyAuxBudgetOptions): StudySubBudgetReserveResult {
  const { ledger, tokenWindow, callsWindow, globalWindow } = resolveStudyBudgetContext(options)
  const cost = Math.max(1, Math.ceil(Number.isFinite(options.estimatedTokens) ? options.estimatedTokens : 1))
  const batch = ledger.reserveBatch([
    { window: tokenWindow, cost, defaultGrant: options.tokenGrant ?? SHARED_AUX_STUDY_DEFAULT_TOKEN_GRANT },
    { window: callsWindow, cost: 1, defaultGrant: options.callLimit ?? SHARED_AUX_STUDY_DEFAULT_CALL_LIMIT },
    { window: globalWindow, cost, defaultGrant: options.globalTokenGrant ?? DEFAULT_BACKGROUND_TOKEN_BUDGET },
  ], options.creditId)
  const resultFor = (window: string): BudgetReserveResult =>
    batch.results.find(r => r.window === window)
    ?? { allowed: false, deduplicated: false, window, granted: 0, used: 0, remaining: 0, backend: batch.backend }
  const studyTokens = resultFor(tokenWindow)
  const studyCalls = resultFor(callsWindow)
  const globalAux = resultFor(globalWindow)
  if (batch.allowed) {
    return {
      allowed: true,
      deduplicated: batch.deduplicated,
      tokenWindow,
      callsWindow,
      globalWindow,
      studyTokens,
      studyCalls,
      globalAux,
    }
  }
  const failedIndex = batch.failedIndex ?? 0
  const failedResult = batch.results[failedIndex]
  const failedWindow = failedResult?.window ?? tokenWindow
  const blockedBy: 'study-tokens' | 'study-calls' | 'global-aux' = failedWindow === globalWindow
    ? 'global-aux'
    : failedWindow === callsWindow
      ? 'study-calls'
      : 'study-tokens'
  const reasonLabel = blockedBy === 'global-aux'
    ? 'Global aux budget exhausted'
    : blockedBy === 'study-calls'
      ? 'Study call limit exhausted'
      : 'Study token budget exhausted'
  const reason = batch.reason ?? failedResult?.reason ?? `${reasonLabel} (${failedWindow})`
  return {
    allowed: false,
    deduplicated: false,
    blockedBy,
    reason,
    tokenWindow,
    callsWindow,
    globalWindow,
    studyTokens,
    ...(blockedBy !== 'study-tokens' ? { studyCalls } : {}),
    ...(blockedBy === 'global-aux' ? { globalAux } : {}),
  }
}

/**
 * 在单一原子 `BEGIN IMMEDIATE` 事务中退还已成功预占但未实际发出的学习助手后台子配额；
 * 若对应 `creditId` 未曾成功预占或已被退还，则返回 `false` 且零变更。
 * @param options - 账本来源、预估 Token 数及可选窗口覆盖参数。
 * @returns 实际完成原子退还时返回 `true`。
 */
export function refundStudyAuxBudget(options: StudyAuxBudgetOptions): boolean {
  if (!Number.isFinite(options.estimatedTokens) || options.estimatedTokens <= 0) return false
  const { ledger, tokenWindow, callsWindow, globalWindow } = resolveStudyBudgetContext(options)
  const cost = Math.ceil(options.estimatedTokens)
  return ledger.refundBatch([
    { window: tokenWindow, amount: cost },
    { window: callsWindow, amount: 1 },
    { window: globalWindow, amount: cost },
  ], options.creditId)
}
