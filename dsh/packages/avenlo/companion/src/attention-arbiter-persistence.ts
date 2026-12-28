/**
 * Durable daily background-LLM budget persistence helpers for `AttentionArbiter`.
 * Keeps `attention-arbiter.ts` focused on arbitration logic while preserving fail-safe storage I/O.
 */

import type { BackgroundLlmBudgetStorage, EscalationSeverity, PersistedBackgroundLlmBudget } from './attention-arbiter-types.ts'
import { isRecord } from './shared.ts'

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

/** Build a `companion_kv`-backed daily background-LLM budget storage adapter. */
export function createCompanionKvBackgroundBudgetStorage(
  kv: {
    readonly readKvRaw: (key: string) => string | undefined
    readonly writeKvRaw: (key: string, valueJson: string, now?: number) => void
  },
  key = DEFAULT_BG_BUDGET_KV_KEY,
): BackgroundLlmBudgetStorage {
  return {
    load(): PersistedBackgroundLlmBudget | undefined {
      const raw = kv.readKvRaw(key)
      if (raw === undefined || raw.trim().length === 0) return undefined
      try {
        const parsed: unknown = JSON.parse(raw)
        if (!isRecord(parsed)) return undefined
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
