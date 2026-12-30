/**
 * Durable daily background-LLM budget persistence helpers for `AttentionArbiter`.
 * Keeps `attention-arbiter.ts` focused on arbitration logic while preserving fail-safe storage I/O.
 */

import { randomUUID } from 'node:crypto'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import {
  AM_BUDGET_TABLE_SQL,
  isPlainRecord,
  SHARED_AUX_BUDGET_WINDOW_PREFIX,
  SHARED_AUX_CALLS_WINDOW_PREFIX,
  SHARED_AUX_COMPANION_WINDOW_PREFIX,
  SHARED_AUX_DEFAULT_TOKEN_GRANT,
  utcDay,
  type AvenloCoreDbPort,
  type AuxiliaryBudgetWindowState,
} from '@deepseek-ai/dsh-avenlo-contracts'
import type {
  AmBudgetBundleReserveResult,
  AmBudgetReconciliationItem,
  AmBudgetReservationItem,
  AttentionFocusLevel,
  BackgroundLlmBudgetSnapshot,
  BackgroundLlmBudgetStorage,
  BackgroundLlmDenyReason,
  BackgroundLlmPermitDecision,
  EscalationSeverity,
  PersistedBackgroundLlmBudget,
  SharedAmBudgetPort,
} from './attention-arbiter-types.ts'

export {
  SHARED_AUX_BUDGET_WINDOW_PREFIX,
  SHARED_AUX_CALLS_WINDOW_PREFIX,
  SHARED_AUX_COMPANION_WINDOW_PREFIX,
  SHARED_AUX_DEFAULT_TOKEN_GRANT,
  utcDay,
}

/** Active in-flight reservation tracked by `AttentionArbiter`. */
export interface ActiveBackgroundReservation {
  readonly day: string
  readonly auxWindow?: string
  readonly companionWindow?: string
  readonly callsWindow?: string
  readonly estimatedTokens: number
  readonly createdAt: number
}

/** Mutable proactive feedback calibration counters per session bucket. */
export interface StoredCalibration {
  cooldownMultiplier: number
  consecutiveNegative: number
  positiveStreak: number
  replied: number
  dismissed: number
  ignored: number
  silencedAfter: number
  lastFeedbackAt?: number
  lastIgnoredRollback?: {
    readonly cooldownMultiplier: number
    readonly consecutiveNegative: number
    readonly positiveStreak: number
  }
}

/** Stored attention escalation record kept in memory. */
export interface StoredEscalation {
  readonly id: string
  readonly sessionId: string | null
  readonly kind: string
  readonly dedupeKey: string
  title: string
  detail?: string
  severity: EscalationSeverity
  readonly createdAt: number
  updatedAt: number
  occurrences: number
  metadata?: Record<string, unknown>
}

/** Registered wakeup task entry for the attention scheduler. */
export interface WakeupTaskEntry {
  readonly id: string
  readonly computeNextDueAt: (nowMs: number) => number | null
  readonly onDue: (nowMs: number) => void | Promise<void>
  running: boolean
  minNextEligibleAt: number
}

/** Create a neutral baseline proactive calibration record. */
export function emptyCalibration(): StoredCalibration {
  return { cooldownMultiplier: 1, consecutiveNegative: 0, positiveStreak: 0, replied: 0, dismissed: 0, ignored: 0, silencedAfter: 0 }
}

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/u
const DEFAULT_BG_BUDGET_KV_KEY = 'attention_arbiter_bg_budget'

function budgetWindowForDay(prefix: string, day: string): string {
  return `${prefix}:${day}`
}

/** 解析按 UTC 日期滚动的全站共享辅助模型 Token 预算窗口名（`bg:aux:YYYY-MM-DD`）。 */
export function resolveSharedAuxBudgetWindow(nowMs: number = Date.now()): string {
  return budgetWindowForDay(SHARED_AUX_BUDGET_WINDOW_PREFIX, utcDay(nowMs))
}

/** 解析按 UTC 日期滚动的伴侣子配额 Token 预算窗口名（`bg:aux-companion:YYYY-MM-DD`）。 */
export function resolveSharedAuxCompanionWindow(nowMs: number = Date.now()): string {
  return budgetWindowForDay(SHARED_AUX_COMPANION_WINDOW_PREFIX, utcDay(nowMs))
}

/** 解析按 UTC 日期滚动的后台辅助模型调用次数预算窗口名（`bg:aux-calls:YYYY-MM-DD`）。 */
export function resolveSharedAuxCallsWindow(nowMs: number = Date.now()): string {
  return budgetWindowForDay(SHARED_AUX_CALLS_WINDOW_PREFIX, utcDay(nowMs))
}

type SqliteBudgetDbLike = Pick<AvenloCoreDbPort, 'withRead' | 'withImmediateTx'>

function isSqliteBudgetDb(value: unknown): value is SqliteBudgetDbLike {
  return isPlainRecord(value) && typeof value['withRead'] === 'function' && typeof value['withImmediateTx'] === 'function'
}

function toWindowState(
  row: { granted?: unknown; used?: unknown } | undefined,
  defaultGrant: number,
): AuxiliaryBudgetWindowState {
  return {
    granted: typeof row?.granted === 'number' ? row.granted : defaultGrant,
    used: typeof row?.used === 'number' ? row.used : 0,
  }
}

/** 创建直连 SQLite `am_budget` 的共享预算适配器（单次事务校验伴侣子配额与全站共享池）。 */
export function createSharedAmBudgetPort(db: SqliteBudgetDbLike): SharedAmBudgetPort {
  let tableEnsured = false

  const ensureTableInTx = (rawDb: DatabaseSync): void => {
    if (!tableEnsured) rawDb.exec(AM_BUDGET_TABLE_SQL)
  }

  const readWindowInTx = (
    prepare: (sql: string) => StatementSync,
    window: string,
  ): AuxiliaryBudgetWindowState | undefined => {
    const row = prepare('SELECT granted, used FROM am_budget WHERE window = ?').get(window) as
      | { granted?: unknown; used?: unknown }
      | undefined
    if (row === undefined || typeof row.granted !== 'number' || typeof row.used !== 'number') {
      return undefined
    }
    return { granted: row.granted, used: row.used }
  }

  const readWindow = (window: string): AuxiliaryBudgetWindowState | undefined => {
    return db.withRead((_rawDb, prepare) => {
      if (!tableEnsured) {
        if (prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'am_budget'").get() === undefined) {
          return undefined
        }
        tableEnsured = true
      }
      return readWindowInTx(prepare, window)
    }, undefined)
  }

  const reserveBudgetBundle = (items: readonly AmBudgetReservationItem[]): AmBudgetBundleReserveResult => {
    if (items.length === 0) return { allowed: true, windows: [] }
    const normalized = items.map(item => ({
      window: item.window,
      amount: Math.max(0, Math.trunc(item.amount)),
      defaultGrant: Math.max(0, Math.trunc(item.defaultGrant)),
      maxCap: item.maxCap === undefined ? undefined : Math.max(0, Math.trunc(item.maxCap)),
    }))
    const result = db.withImmediateTx((rawDb, prepare) => {
      ensureTableInTx(rawDb)
      const windows: AuxiliaryBudgetWindowState[] = []
      const pending: {
        readonly item: (typeof normalized)[number]
        readonly index: number
        readonly state: AuxiliaryBudgetWindowState
        readonly effectiveCap: number
      }[] = []
      let failedIndex: number | undefined
      for (const [i, item] of normalized.entries()) {
        const state = readWindowInTx(prepare, item.window) ?? { granted: item.defaultGrant, used: 0 }
        const effectiveCap = item.maxCap === undefined ? state.granted : Math.min(state.granted, item.maxCap)
        windows.push(state)
        pending.push({ item, index: i, state, effectiveCap })
        if (failedIndex !== undefined) continue
        const exceeds = item.amount === 0
          ? state.used >= effectiveCap
          : state.used >= effectiveCap || effectiveCap - state.used < item.amount
        if (exceeds) failedIndex = i
      }
      if (failedIndex !== undefined) {
        return { allowed: false, failedIndex, windows }
      }
      const insertStmt = prepare('INSERT OR IGNORE INTO am_budget (window, granted, used) VALUES (?, ?, 0)')
      const updateStmt = prepare(
        'UPDATE am_budget SET used = used + ? WHERE window = ? AND granted - used >= ? AND used + ? <= ?',
      )
      for (const { item, index, state, effectiveCap } of pending) {
        insertStmt.run(item.window, item.defaultGrant)
        if (item.amount === 0) continue
        const updated = updateStmt.run(item.amount, item.window, item.amount, item.amount, effectiveCap)
        if (Number(updated.changes) !== 1) {
          throw new Error(`am_budget atomic reserve invariant violated for window "${item.window}"`)
        }
        windows[index] = { granted: state.granted, used: state.used + item.amount }
      }
      return { allowed: true, windows }
    })
    tableEnsured = true
    return result
  }

  const reconcileBudgetBundle = (items: readonly AmBudgetReconciliationItem[]): readonly AuxiliaryBudgetWindowState[] => {
    if (items.length === 0) return []
    const normalized = items.map(item => ({
      window: item.window,
      delta: Math.trunc(item.delta),
      defaultGrant: Math.max(0, Math.trunc(item.defaultGrant)),
    }))
    const result = db.withImmediateTx((rawDb, prepare) => {
      ensureTableInTx(rawDb)
      const insertStmt = prepare('INSERT OR IGNORE INTO am_budget (window, granted, used) VALUES (?, ?, 0)')
      const updateStmt = prepare('UPDATE am_budget SET used = MAX(0, used + ?) WHERE window = ?')
      const selectStmt = prepare('SELECT granted, used FROM am_budget WHERE window = ?')
      const out: AuxiliaryBudgetWindowState[] = []
      for (const item of normalized) {
        insertStmt.run(item.window, item.defaultGrant)
        if (item.delta !== 0) updateStmt.run(item.delta, item.window)
        const row = selectStmt.get(item.window) as { granted?: unknown; used?: unknown } | undefined
        out.push(toWindowState(row, item.defaultGrant))
      }
      return out
    })
    tableEnsured = true
    return result
  }

  return {
    windowPrefix: SHARED_AUX_BUDGET_WINDOW_PREFIX,
    readWindow,
    reserve(window: string, amount: number, defaultGrant: number, maxCap: number) {
      const outcome = reserveBudgetBundle([{ window, amount, defaultGrant, maxCap }])
      const state = outcome.windows[0] ?? { granted: Math.max(0, Math.trunc(defaultGrant)), used: 0 }
      return { allowed: outcome.allowed, granted: state.granted, used: state.used }
    },
    reconcile(window: string, delta: number, defaultGrant: number) {
      const [state] = reconcileBudgetBundle([{ window, delta, defaultGrant }])
      return state ?? { granted: Math.max(0, Math.trunc(defaultGrant)), used: 0 }
    },
    reserveBudgetBundle,
    reconcileBudgetBundle,
  }
}

/**
 * Build a background-LLM budget storage adapter:
 * - When given a `CompanionCoreDb` / `avenlo-core.sqlite` port (`withRead` + `withImmediateTx`),
 *   binds directly to the shared SQLite `am_budget` window `bg:aux:YYYY-MM-DD` (zero `companion_kv` split counter).
 * - Falls back to raw KV only for minimal in-memory KV test doubles lacking SQLite methods.
 */
export function createCompanionKvBackgroundBudgetStorage(
  kv: {
    readonly readKvRaw: (key: string) => string | undefined
    readonly writeKvRaw: (key: string, valueJson: string, now?: number) => void
  },
  key = DEFAULT_BG_BUDGET_KV_KEY,
): BackgroundLlmBudgetStorage {
  if (isSqliteBudgetDb(kv)) {
    const amBudget = createSharedAmBudgetPort(kv)
    return {
      amBudget,
      load(): PersistedBackgroundLlmBudget | undefined {
        const nowMs = Date.now()
        const day = utcDay(nowMs)
        const tok = amBudget.readWindow(budgetWindowForDay(SHARED_AUX_COMPANION_WINDOW_PREFIX, day))
        const calls = amBudget.readWindow(budgetWindowForDay(SHARED_AUX_CALLS_WINDOW_PREFIX, day))
        if (tok === undefined && calls === undefined) return undefined
        return {
          day,
          usedCalls: Math.max(0, Math.trunc(calls?.used ?? 0)),
          usedTokens: Math.max(0, Math.trunc(tok?.used ?? 0)),
          updatedAt: Math.trunc(nowMs),
        }
      },
      save(): void {
        // Authoritative counters live directly in SQLite `am_budget` (`bg:aux:YYYY-MM-DD`).
      },
    }
  }
  return {
    load(): PersistedBackgroundLlmBudget | undefined {
      const raw = kv.readKvRaw(key)
      if (raw === undefined || raw.trim().length === 0) return undefined
      try {
        const parsed: unknown = JSON.parse(raw)
        if (!isPlainRecord(parsed)) return undefined
        const day = typeof parsed['day'] === 'string' && DAY_KEY_RE.test(parsed['day']) ? parsed['day'] : undefined
        const usedCalls = typeof parsed['usedCalls'] === 'number' && Number.isFinite(parsed['usedCalls']) && parsed['usedCalls'] >= 0
          ? Math.trunc(parsed['usedCalls'])
          : undefined
        const usedTokens = typeof parsed['usedTokens'] === 'number' && Number.isFinite(parsed['usedTokens']) && parsed['usedTokens'] >= 0
          ? Math.trunc(parsed['usedTokens'])
          : undefined
        const updatedAt = typeof parsed['updatedAt'] === 'number' && Number.isFinite(parsed['updatedAt']) && parsed['updatedAt'] >= 0
          ? Math.trunc(parsed['updatedAt'])
          : 0
        if (day === undefined || usedCalls === undefined || usedTokens === undefined) return undefined
        return { day, usedCalls, usedTokens, updatedAt }
      } catch {
        return undefined
      }
    },
    save(state: PersistedBackgroundLlmBudget): void {
      kv.writeKvRaw(key, JSON.stringify({
        day: state.day,
        usedCalls: Math.max(0, Math.trunc(state.usedCalls)),
        usedTokens: Math.max(0, Math.trunc(state.usedTokens)),
        updatedAt: Math.max(0, Math.trunc(state.updatedAt)),
      }), state.updatedAt)
    },
  }
}

/** Fail-safe wrapper reading persisted daily background-LLM counters. */
export function safeLoadPersistedBackgroundBudget(
  storage: BackgroundLlmBudgetStorage | undefined,
  onError: ((taskId: string, error: unknown) => void) | undefined,
): PersistedBackgroundLlmBudget | undefined {
  if (storage === undefined) return undefined
  try {
    return storage.load()
  } catch (error: unknown) {
    onError?.('background-budget-load', error)
    return undefined
  }
}

/** Fail-safe wrapper persisting daily background-LLM counters. */
export function safeSavePersistedBackgroundBudget(
  storage: BackgroundLlmBudgetStorage | undefined,
  day: string | undefined,
  usedCalls: number,
  usedTokens: number,
  nowMs: number,
  onError: ((taskId: string, error: unknown) => void) | undefined,
): void {
  if (storage === undefined || day === undefined) return
  try {
    storage.save({
      day,
      usedCalls,
      usedTokens,
      updatedAt: Number.isFinite(nowMs) ? Math.trunc(nowMs) : Date.now(),
    })
  } catch (error: unknown) {
    onError?.('background-budget-save', error)
  }
}

function computeRemainingTokens(
  companion: AuxiliaryBudgetWindowState | undefined,
  sharedAux: AuxiliaryBudgetWindowState | undefined,
  maxDailyTokens: number,
): number {
  const compGranted = companion === undefined ? maxDailyTokens : Math.min(maxDailyTokens, Math.max(0, companion.granted))
  const compUsed = companion === undefined ? 0 : Math.max(0, companion.used)
  const auxGranted = sharedAux === undefined ? SHARED_AUX_DEFAULT_TOKEN_GRANT : Math.max(0, sharedAux.granted)
  const auxUsed = sharedAux === undefined ? 0 : Math.max(0, sharedAux.used)
  return Math.min(Math.max(0, compGranted - compUsed), Math.max(0, auxGranted - auxUsed))
}

/** Shared SQLite `am_budget` atomic multi-window permit reservation (`bg:aux-calls`, `bg:aux-companion`, `bg:aux`). */
export function acquireSharedAmBudgetPermit(params: {
  readonly shared: SharedAmBudgetPort
  readonly nowMs: number
  readonly day: string
  readonly focusLevel: AttentionFocusLevel
  readonly estimated: number
  readonly maxDailyCalls: number
  readonly maxDailyTokens: number
  readonly denyReason: BackgroundLlmDenyReason | undefined
  readonly activeReservations: Map<string, ActiveBackgroundReservation>
}): BackgroundLlmPermitDecision {
  const { shared, nowMs, day, focusLevel, estimated, maxDailyCalls, maxDailyTokens, denyReason, activeReservations } = params
  const callsWindow = budgetWindowForDay(SHARED_AUX_CALLS_WINDOW_PREFIX, day)
  const companionWindow = budgetWindowForDay(SHARED_AUX_COMPANION_WINDOW_PREFIX, day)
  const auxWindow = budgetWindowForDay(SHARED_AUX_BUDGET_WINDOW_PREFIX, day)
  const deny = (
    reason: BackgroundLlmDenyReason,
    callsState: AuxiliaryBudgetWindowState | undefined,
    compState: AuxiliaryBudgetWindowState | undefined,
    auxState: AuxiliaryBudgetWindowState | undefined,
  ): BackgroundLlmPermitDecision => ({
    allowed: false,
    reason,
    focusLevel,
    remainingCalls: Math.max(0, maxDailyCalls - Math.max(0, callsState?.used ?? 0)),
    remainingTokens: computeRemainingTokens(compState, auxState, maxDailyTokens),
  })
  if (denyReason !== undefined) {
    return deny(
      denyReason,
      shared.readWindow(callsWindow),
      shared.readWindow(companionWindow),
      shared.readWindow(auxWindow),
    )
  }
  const bundle = shared.reserveBudgetBundle([
    { window: callsWindow, amount: 1, defaultGrant: maxDailyCalls, maxCap: maxDailyCalls },
    { window: companionWindow, amount: estimated, defaultGrant: maxDailyTokens, maxCap: maxDailyTokens },
    { window: auxWindow, amount: estimated, defaultGrant: SHARED_AUX_DEFAULT_TOKEN_GRANT },
  ])
  const [callsState, compState, auxState] = bundle.windows
  if (!bundle.allowed) {
    const reason: BackgroundLlmDenyReason = bundle.failedIndex === 0
      ? 'daily_call_budget_exceeded'
      : 'daily_token_budget_exceeded'
    return deny(reason, callsState, compState, auxState)
  }
  const reservationId = `bg-${day}-${randomUUID()}`
  activeReservations.set(reservationId, {
    day, auxWindow, companionWindow, callsWindow, estimatedTokens: estimated, createdAt: nowMs,
  })
  return {
    allowed: true,
    focusLevel,
    remainingCalls: Math.max(0, maxDailyCalls - Math.max(0, callsState?.used ?? 0)),
    remainingTokens: computeRemainingTokens(compState, auxState, maxDailyTokens),
    reservationId,
  }
}

/** Reconcile actual background token spend atomically across `bg:aux-companion` and `bg:aux`. */
export function recordSharedAmBudgetUsage(params: {
  readonly shared: SharedAmBudgetPort
  readonly nowMs: number
  readonly today: string
  readonly safeTokens: number
  readonly maxDailyCalls: number
  readonly maxDailyTokens: number
  readonly reservationId: string | undefined
  readonly reservationDayRe: RegExp
  readonly activeReservations: Map<string, ActiveBackgroundReservation>
  readonly settledIds: Set<string>
}): void {
  const {
    shared, today, safeTokens, maxDailyCalls, maxDailyTokens,
    reservationId, reservationDayRe, activeReservations, settledIds,
  } = params
  if (reservationId !== undefined) {
    if (settledIds.has(reservationId)) return
    const entry = activeReservations.get(reservationId)
    if (entry !== undefined) {
      activeReservations.delete(reservationId)
      settledIds.add(reservationId)
      const delta = safeTokens - entry.estimatedTokens
      if (delta === 0) return
      const items: AmBudgetReconciliationItem[] = []
      if (entry.companionWindow !== undefined) {
        items.push({ window: entry.companionWindow, delta, defaultGrant: maxDailyTokens })
      }
      if (entry.auxWindow !== undefined) {
        items.push({ window: entry.auxWindow, delta, defaultGrant: SHARED_AUX_DEFAULT_TOKEN_GRANT })
      }
      shared.reconcileBudgetBundle(items)
      return
    }
    const embeddedDay = reservationDayRe.exec(reservationId)?.[1]
    if (embeddedDay !== undefined && embeddedDay !== today) return
    settledIds.add(reservationId)
  }
  const items: AmBudgetReconciliationItem[] = [
    { window: budgetWindowForDay(SHARED_AUX_CALLS_WINDOW_PREFIX, today), delta: 1, defaultGrant: maxDailyCalls },
  ]
  if (safeTokens > 0) {
    items.push(
      { window: budgetWindowForDay(SHARED_AUX_COMPANION_WINDOW_PREFIX, today), delta: safeTokens, defaultGrant: maxDailyTokens },
      {
        window: budgetWindowForDay(SHARED_AUX_BUDGET_WINDOW_PREFIX, today),
        delta: safeTokens,
        defaultGrant: SHARED_AUX_DEFAULT_TOKEN_GRANT,
      },
    )
  }
  shared.reconcileBudgetBundle(items)
}

/** Refund an unused shared `am_budget` reservation atomically on failure or cancellation. */
export function refundSharedAmBudgetEntry(
  shared: SharedAmBudgetPort,
  entry: ActiveBackgroundReservation,
  maxDailyCalls: number,
  maxDailyTokens: number,
): void {
  const items: AmBudgetReconciliationItem[] = []
  if (entry.companionWindow !== undefined && entry.estimatedTokens > 0) {
    items.push({ window: entry.companionWindow, delta: -entry.estimatedTokens, defaultGrant: maxDailyTokens })
  }
  if (entry.auxWindow !== undefined && entry.estimatedTokens > 0) {
    items.push({ window: entry.auxWindow, delta: -entry.estimatedTokens, defaultGrant: SHARED_AUX_DEFAULT_TOKEN_GRANT })
  }
  if (entry.callsWindow !== undefined) {
    items.push({ window: entry.callsWindow, delta: -1, defaultGrant: maxDailyCalls })
  }
  shared.reconcileBudgetBundle(items)
}

/** Sum active in-flight in-memory budget reservations for the given day. */
export function sumReservedCountsForDay(
  activeReservations: ReadonlyMap<string, ActiveBackgroundReservation>,
  day: string | undefined,
): { readonly calls: number; readonly tokens: number } {
  let calls = 0
  let tokens = 0
  for (const entry of activeReservations.values()) {
    if (day !== undefined && entry.day !== day) continue
    calls += 1
    tokens += entry.estimatedTokens
  }
  return { calls, tokens }
}

/** Acquire a background-LLM permit against in-memory fallback daily counters. */
export function acquireInMemoryBudgetPermit(params: {
  readonly nowMs: number
  readonly day: string
  readonly focusLevel: AttentionFocusLevel
  readonly estimated: number
  readonly usedCalls: number
  readonly usedTokens: number
  readonly maxDailyCalls: number
  readonly maxDailyTokens: number
  readonly denyReason: BackgroundLlmDenyReason | undefined
  readonly activeReservations: Map<string, ActiveBackgroundReservation>
}): BackgroundLlmPermitDecision {
  const { nowMs, day, focusLevel, estimated, usedCalls, usedTokens, maxDailyCalls, maxDailyTokens, denyReason, activeReservations } = params
  const reserved = sumReservedCountsForDay(activeReservations, day)
  const effectiveCalls = usedCalls + reserved.calls
  const effectiveTokens = usedTokens + reserved.tokens
  const remainingCalls = Math.max(0, maxDailyCalls - effectiveCalls)
  const remainingTokens = Math.max(0, maxDailyTokens - effectiveTokens)
  const deny = (reason: BackgroundLlmDenyReason): BackgroundLlmPermitDecision => ({
    allowed: false, reason, focusLevel, remainingCalls, remainingTokens,
  })
  if (denyReason !== undefined) return deny(denyReason)
  if (effectiveCalls >= maxDailyCalls) return deny('daily_call_budget_exceeded')
  if (effectiveTokens >= maxDailyTokens || effectiveTokens + estimated > maxDailyTokens) {
    return deny('daily_token_budget_exceeded')
  }
  const reservationId = `bg-${day}-${randomUUID()}`
  activeReservations.set(reservationId, { day, estimatedTokens: estimated, createdAt: nowMs })
  return {
    allowed: true,
    focusLevel,
    remainingCalls: Math.max(0, maxDailyCalls - (effectiveCalls + 1)),
    remainingTokens: Math.max(0, maxDailyTokens - (effectiveTokens + estimated)),
    reservationId,
  }
}

/** Settle an in-memory reservation id and return whether counters should increment. */
export function settleInMemoryReservation(
  reservationId: string | undefined,
  today: string,
  reservationDayRe: RegExp,
  activeReservations: Map<string, ActiveBackgroundReservation>,
  settledIds: Set<string>,
): boolean {
  if (reservationId === undefined) return true
  if (settledIds.has(reservationId)) return false
  const entry = activeReservations.get(reservationId)
  if (entry !== undefined) {
    activeReservations.delete(reservationId)
    if (entry.day !== today) return false
    settledIds.add(reservationId)
    return true
  }
  const embeddedDay = reservationDayRe.exec(reservationId)?.[1]
  if (embeddedDay !== undefined && embeddedDay !== today) return false
  settledIds.add(reservationId)
  return true
}

/** Read current daily snapshot from the shared SQLite `am_budget` windows (`bg:aux-companion` constrained by `bg:aux`). */
export function readSharedAmBudgetSnapshot(
  shared: SharedAmBudgetPort,
  _nowMs: number,
  day: string,
  maxDailyCalls: number,
  maxDailyTokens: number,
): BackgroundLlmBudgetSnapshot {
  const compRow = shared.readWindow(budgetWindowForDay(SHARED_AUX_COMPANION_WINDOW_PREFIX, day))
  const auxRow = shared.readWindow(budgetWindowForDay(SHARED_AUX_BUDGET_WINDOW_PREFIX, day))
  const callsRow = shared.readWindow(budgetWindowForDay(SHARED_AUX_CALLS_WINDOW_PREFIX, day))
  const usedTokens = Math.max(0, Math.trunc(compRow?.used ?? 0))
  const remaining = computeRemainingTokens(compRow, auxRow, maxDailyTokens)
  return {
    day,
    usedCalls: Math.max(0, Math.trunc(callsRow?.used ?? 0)),
    maxCalls: maxDailyCalls,
    usedTokens,
    maxTokens: Math.min(maxDailyTokens, usedTokens + remaining),
  }
}
