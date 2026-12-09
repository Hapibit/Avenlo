/**
 * Deterministic step-budget and runaway identical-tool loop circuit breaker
 * for local subagent activations.
 *
 * Each local child receives an isolated {@link SubagentRunGuard} attached to
 * its child-scoped Cordis context so runaway step loops or consecutive
 * identical tool invocations halt cleanly without crashing the parent.
 *
 * @module @deepseek-ai/dsh-subagent/guardrails
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { SubagentCostTier } from './cost-tier.ts'

/** Default consecutive identical `(toolName, canonicalArgs)` invocation threshold. */
export const DEFAULT_MAX_IDENTICAL_TOOL_REPEATS = 6

/** Default step-budget ceilings by delegated task cost tier. */
export const DEFAULT_MAX_STEPS_BY_TIER: Readonly<Record<SubagentCostTier, number>> = Object.freeze({
  light: 16,
  standard: 32,
  heavy: 64,
})

/** Optional per-activation guardrail limits for a local child run. */
export interface SubagentGuardOptions {
  /**
   * Optional maximum number of agent steps permitted in this activation.
   * Omitted leaves step count unbounded so existing callers remain unaffected.
   */
  readonly maxSteps?: number | undefined
  /**
   * Maximum consecutive identical `(toolName, canonicalArgs)` tool invocations
   * permitted before tripping the loop circuit breaker (default `6`).
   */
  readonly maxIdenticalToolRepeats?: number | undefined
}

/** Structured diagnostic describing why {@link SubagentRunGuard} halted a child run. */
export type SubagentGuardTrip =
  | {
    readonly kind: 'step_limit'
    readonly steps: number
    readonly maxSteps: number
    readonly message: string
  }
  | {
    readonly kind: 'identical_tool_loop'
    readonly toolName: string
    readonly repeats: number
    readonly maxRepeats: number
    readonly message: string
  }

/** Live attachment linking one child activation to its scoped {@link SubagentRunGuard}. */
export interface SubagentGuardrailAttachment {
  /** Underlying deterministic guardrail state machine. */
  readonly guard: SubagentRunGuard
  /** First recorded trip reason, or `null` if the run did not trip a guardrail. */
  trip(): SubagentGuardTrip | null
}

/**
 * Resolve the default step budget for a cost-tier-routed subagent.
 * Returns `undefined` when no tier is supplied so untiered delegations remain unbounded.
 *
 * @param tier - Optional delegated task cost tier (`'light'`, `'standard'`, or `'heavy'`).
 * @returns Tier-appropriate step cap (`16`, `32`, `64`), or `undefined` when omitted.
 */
export function defaultMaxStepsForTier(tier: SubagentCostTier | undefined): number | undefined {
  if (tier === undefined) return undefined
  switch (tier) {
    case 'light':
      return DEFAULT_MAX_STEPS_BY_TIER.light
    case 'standard':
      return DEFAULT_MAX_STEPS_BY_TIER.standard
    case 'heavy':
      return DEFAULT_MAX_STEPS_BY_TIER.heavy
    /* v8 ignore next 2 -- Closed union handled exhaustively above. */
    default:
      return assertNever(tier)
  }
}

/**
 * Validate an optional subagent step budget at service or tool configuration boundaries.
 *
 * @param maxSteps - Candidate step cap (`undefined` or positive safe integer).
 */
export function assertSubagentMaxSteps(maxSteps: unknown): void {
  if (maxSteps !== undefined && (
    typeof maxSteps !== 'number'
    || !Number.isSafeInteger(maxSteps)
    || maxSteps < 1
  )) {
    throw new TypeError('subagent maxSteps must be a positive safe integer')
  }
}

/**
 * Validate an optional identical-tool repeat threshold at service or tool configuration boundaries.
 *
 * @param maxIdenticalToolRepeats - Candidate repeat limit (`undefined` or positive safe integer).
 */
export function assertSubagentMaxIdenticalToolRepeats(maxIdenticalToolRepeats: unknown): void {
  if (maxIdenticalToolRepeats !== undefined && (
    typeof maxIdenticalToolRepeats !== 'number'
    || !Number.isSafeInteger(maxIdenticalToolRepeats)
    || maxIdenticalToolRepeats < 1
  )) {
    throw new TypeError('subagent maxIdenticalToolRepeats must be a positive safe integer')
  }
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function canonicalizeValue(value: unknown, active: WeakSet<object>): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'undefined':
      return 'undefined'
    case 'boolean':
    case 'string':
      return JSON.stringify(value)
    case 'number':
      if (Object.is(value, -0)) return '0'
      return Number.isFinite(value) ? JSON.stringify(value) : JSON.stringify(String(value))
    case 'bigint':
      return JSON.stringify(`${value.toString()}n`)
    case 'symbol':
      return JSON.stringify(String(value))
    case 'function':
      return '"[Function]"'
    case 'object': {
      if (active.has(value)) return '"[Circular]"'
      if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? '"[Invalid Date]"' : JSON.stringify(value.toISOString())
      }
      if (value instanceof RegExp) {
        return JSON.stringify(value.toString())
      }
      active.add(value)
      try {
        if (Array.isArray(value)) {
          const items: readonly unknown[] = value
          return `[${items.map(item => (item === undefined ? 'null' : canonicalizeValue(item, active))).join(',')}]`
        }
        if (value instanceof Map) {
          const entries: string[] = []
          for (const [entryKey, entryValue] of value.entries()) {
            entries.push(`[${canonicalizeValue(entryKey, active)},${canonicalizeValue(entryValue, active)}]`)
          }
          entries.sort(compareCodeUnits)
          return `Map(${entries.join(',')})`
        }
        if (value instanceof Set) {
          const entries: string[] = []
          for (const entryValue of value.values()) {
            entries.push(canonicalizeValue(entryValue, active))
          }
          entries.sort(compareCodeUnits)
          return `Set(${entries.join(',')})`
        }
        const entries = Object.entries(value).sort(([left], [right]) => compareCodeUnits(left, right))
        const parts: string[] = []
        for (const [key, fieldValue] of entries) {
          if (fieldValue === undefined) continue
          parts.push(`${JSON.stringify(key)}:${canonicalizeValue(fieldValue, active)}`)
        }
        return `{${parts.join(',')}}`
      } finally {
        active.delete(value)
      }
    }
    /* v8 ignore next 2 -- All JavaScript typeof tags are handled above. */
    default:
      return '"[Unknown]"'
  }
}

/**
 * Build a deterministic, key-order-insensitive canonical key for one tool invocation.
 *
 * Object keys are sorted recursively using locale-independent UTF-16 code-unit order,
 * while array element order is preserved. Semantically identical argument objects
 * always produce the exact same key.
 *
 * @param toolName - Invoked tool name.
 * @param args - Parsed or raw tool argument payload.
 * @returns Deterministic canonical key combining tool name and normalized arguments.
 */
export function canonicalToolCallKey(toolName: string, args: unknown): string {
  return `${JSON.stringify(toolName)}:${canonicalizeValue(args, new WeakSet())}`
}

/**
 * Pure deterministic circuit breaker tracking one subagent run's step count
 * and consecutive identical tool invocations.
 */
export class SubagentRunGuard {
  /** Optional step budget ceiling; `undefined` leaves step count unbounded. */
  readonly maxSteps: number | undefined
  /** Consecutive identical tool call threshold before tripping (default `6`). */
  readonly maxIdenticalToolRepeats: number

  private _steps = 0
  private _lastToolKey: string | undefined
  private _consecutiveIdenticalCalls = 0
  private _trip: SubagentGuardTrip | null = null

  /**
   * Create one guardrail instance for a subagent run.
   *
   * @param options - Optional step budget and identical-tool repeat threshold.
   */
  constructor(options: SubagentGuardOptions = {}) {
    assertSubagentMaxSteps(options.maxSteps)
    assertSubagentMaxIdenticalToolRepeats(options.maxIdenticalToolRepeats)
    this.maxSteps = options.maxSteps
    this.maxIdenticalToolRepeats = options.maxIdenticalToolRepeats ?? DEFAULT_MAX_IDENTICAL_TOOL_REPEATS
  }

  /** Total steps observed so far in this run. */
  get steps(): number {
    return this._steps
  }

  /** Current streak length of consecutive identical `(toolName, canonicalArgs)` calls. */
  get consecutiveIdenticalCalls(): number {
    return this._consecutiveIdenticalCalls
  }

  /** First trip recorded by this guard, or `null` if still within limits. */
  get trip(): SubagentGuardTrip | null {
    return this._trip
  }

  /**
   * Record one proposed or executed agent step and check the optional step budget.
   *
   * A configured `maxSteps` of `N` permits steps `1..N` and trips on step `N + 1`
   * so the child never starts an LLM request past its budget.
   *
   * @returns Structured trip reason when the limit is exceeded, otherwise `null`.
   */
  recordStep(): SubagentGuardTrip | null {
    if (this._trip !== null) return this._trip
    this._steps += 1
    if (this.maxSteps !== undefined && this._steps > this.maxSteps) {
      this._trip = {
        kind: 'step_limit',
        steps: this._steps,
        maxSteps: this.maxSteps,
        message: `Subagent halted by step-budget guardrail: exceeded maximum of ${this.maxSteps} step(s) (attempted step ${this._steps}).`,
      }
      return this._trip
    }
    return null
  }

  /**
   * Record one tool call and check for consecutive identical `(toolName, canonicalArgs)` loops.
   *
   * Any distinct tool name or canonical argument change resets the consecutive streak to `1`.
   *
   * @param toolName - Invoked tool name.
   * @param args - Parsed or raw tool arguments.
   * @returns Structured trip reason when the repeat threshold is reached, otherwise `null`.
   */
  recordToolCall(toolName: string, args: unknown): SubagentGuardTrip | null {
    if (this._trip !== null) return this._trip
    const key = canonicalToolCallKey(toolName, args)
    if (key === this._lastToolKey) {
      this._consecutiveIdenticalCalls += 1
    } else {
      this._lastToolKey = key
      this._consecutiveIdenticalCalls = 1
    }
    if (this._consecutiveIdenticalCalls >= this.maxIdenticalToolRepeats) {
      this._trip = {
        kind: 'identical_tool_loop',
        toolName,
        repeats: this._consecutiveIdenticalCalls,
        maxRepeats: this.maxIdenticalToolRepeats,
        message: `Subagent halted by identical-tool loop guardrail: tool "${toolName}" was invoked ${this._consecutiveIdenticalCalls} consecutive times with identical arguments (limit: ${this.maxIdenticalToolRepeats}).`,
      }
      return this._trip
    }
    return null
  }
}

/** Parse raw `tool/call` JSON arguments identically to the agent-loop tool scheduler. */
function parseToolCallArguments(raw: string): unknown {
  if (raw.length === 0) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/**
 * Attach step-budget and identical-tool loop guardrails to one local child Agent's scope.
 * Disposing the child context automatically removes every registered listener.
 *
 * @param childCtx - Child-scoped Cordis context from `agents.create` / `agents.resume` setup.
 * @param child - Exact live local child Agent governed by this guard.
 * @param options - Optional step cap and repeat threshold for this activation.
 * @returns Attachment handle exposing the guard state and any recorded trip.
 */
export function attachSubagentGuardrail(
  childCtx: Context,
  child: Agent,
  options: SubagentGuardOptions = {},
): SubagentGuardrailAttachment {
  const guard = new SubagentRunGuard(options)
  let activeTurnSignal: AbortSignal | undefined
  let cancelRequested = false
  let disposed = false

  childCtx.effect(() => () => {
    disposed = true
  }, 'subagents.guardrail()')

  const haltChild = (): void => {
    if (disposed || cancelRequested) return
    cancelRequested = true
    if (child.status !== 'idle') {
      child.cancel({ kind: 'parent' })
    }
  }

  childCtx.on('agent/pre-step', (payload, next) => {
    if (payload.agent !== child) return next()
    activeTurnSignal = payload.signal
    const trip = guard.trip ?? guard.recordStep()
    if (trip !== null) {
      haltChild()
      return Promise.resolve({ kind: 'reject' as const })
    }
    return next()
  })

  childCtx.on('session/event', (session, event) => {
    if (session !== child.session || event.type !== 'tool/call') return
    if (activeTurnSignal?.aborted === true || guard.trip !== null) return
    const trip = guard.recordToolCall(event.data.name, parseToolCallArguments(event.data.arguments))
    if (trip !== null) {
      // Cancel outside session.append so inbox clearing never re-enters an open append boundary.
      // Registered tools also observe guard.trip synchronously in tools/pre-execute right below.
      queueMicrotask(haltChild)
    }
  })

  childCtx.on('tools/pre-execute', (exec, next) => {
    if (exec.agent !== child) return next()
    if (guard.trip !== null) {
      haltChild()
      return Promise.resolve({ kind: 'cancel' as const })
    }
    return next()
  })

  return {
    guard,
    trip: () => guard.trip,
  }
}
