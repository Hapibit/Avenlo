/**
 * Per-agent tool-call error classification and 1-hop self-healing reliability
 * telemetry for `@deepseek-ai/dsh-avenlo-explain`.
 *
 * Pure, instance-owned, and bounded (zero global mutable state): tracks first-try
 * success rates, error taxonomy counts, and immediate recovery rates across tool calls.
 *
 * @module @deepseek-ai/dsh-avenlo-explain/tool-call-telemetry
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'

/** Machine-readable taxonomy for observed tool-call failures. */
export type ToolCallErrorKind = 'malformed_json' | 'unknown_tool' | 'deferred_auto_activated' | 'invalid_args' | 'domain_error' | 'aborted'

/** Per-agent tool-call reliability & self-healing recovery snapshot. */
export interface ToolCallReliabilitySnapshot {
  readonly totalCalls: number
  readonly succeededCalls: number
  readonly failedCalls: number
  readonly firstTrySuccessRate: number
  readonly selfHealedRecoveries: number
  readonly recoveryOpportunities: number
  readonly selfHealRate: number
  readonly consecutiveSchemaOrUnknownErrors: number
  readonly unresolvedRecoveryCount: number
  readonly byErrorKind: Readonly<Record<ToolCallErrorKind, number>>
  readonly topFailingTools: readonly { readonly name: string; readonly failures: number }[]
}

const MAX_RELIABILITY_TRACKED_AGENTS = 128

interface AgentReliabilityState {
  totalCalls: number
  succeededCalls: number
  failedCalls: number
  firstTrySucceeded: number
  firstTryTotal: number
  selfHealedRecoveries: number
  recoveryOpportunities: number
  consecutiveSchemaOrUnknownErrors: number
  readonly byErrorKind: Record<ToolCallErrorKind, number>
  readonly failuresByTool: Map<string, number>
  readonly pendingRecoveryTools: Set<string>
}

function createZeroErrorCounts(): Record<ToolCallErrorKind, number> {
  return { malformed_json: 0, unknown_tool: 0, deferred_auto_activated: 0, invalid_args: 0, domain_error: 0, aborted: 0 }
}

function createAgentReliabilityState(): AgentReliabilityState {
  return {
    totalCalls: 0, succeededCalls: 0, failedCalls: 0, firstTrySucceeded: 0, firstTryTotal: 0,
    selfHealedRecoveries: 0, recoveryOpportunities: 0, consecutiveSchemaOrUnknownErrors: 0,
    byErrorKind: createZeroErrorCounts(), failuresByTool: new Map(), pendingRecoveryTools: new Set(),
  }
}

const INVALID_ARG_ERROR_CODES: ReadonlySet<string> = new Set([
  'INVALID_ARGS',
  'TOOL_ARGS_INVALID',
  'JSON_SCHEMA_INVALID',
])

const CANONICAL_INVALID_ARG_PREFIX_RE = /^(?:Error:\s*)?invalid arguments:/iu

function hasCanonicalInvalidArgsBlock(result: Readonly<ToolExecutionResult>): boolean {
  if (!result.isError) return false
  for (const block of result.content) {
    if (block.type === 'text' && CANONICAL_INVALID_ARG_PREFIX_RE.test(block.text.trimStart())) {
      return true
    }
  }
  return false
}

/**
 * Determine whether a failed tool execution represents an argument/schema validation error,
 * matching both structured Harness error codes and canonical `invalid arguments:` errors thrown
 * by tools without a direct `HarnessError` dependency.
 * @param result - Settled failed tool execution result.
 * @param renderedText - Optional rendered error text when available in post-execute hooks.
 * @returns `true` when schema-repair diagnostics and `invalid_args` telemetry should apply.
 */
export function isInvalidToolArgsFailure(
  result: Readonly<ToolExecutionResult>,
  renderedText?: string,
): boolean {
  if (!result.isError) return false
  const code = result.error.info?.code
  if (code !== undefined) return INVALID_ARG_ERROR_CODES.has(code)
  if (CANONICAL_INVALID_ARG_PREFIX_RE.test(result.error.message.trimStart())) return true
  if (renderedText !== undefined && CANONICAL_INVALID_ARG_PREFIX_RE.test(renderedText.trimStart())) return true
  return hasCanonicalInvalidArgsBlock(result)
}

/**
 * Classify one settled failed tool outcome into a stable error-taxonomy bucket.
 * @param rawArgs - Raw arguments payload passed to the tool call.
 * @param result - Settled tool execution result to classify.
 * @param options - Optional classification flags such as deferred auto-activation.
 * @returns Machine-readable error bucket for reliability telemetry.
 */
export function classifyToolErrorKind(
  rawArgs: unknown,
  result: Readonly<ToolExecutionResult>,
  options: { readonly deferredAutoActivated?: boolean } = {},
): ToolCallErrorKind {
  if (options.deferredAutoActivated === true) return 'deferred_auto_activated'
  const code = result.isError ? (result.error.info?.code ?? '') : ''
  if (code === 'ABORTED' || code === 'ABORTED_BEFORE_DISPATCH') return 'aborted'
  if (code === 'UNKNOWN_TOOL') return 'unknown_tool'
  if (isInvalidToolArgsFailure(result)) {
    return typeof rawArgs === 'string' ? 'malformed_json' : 'invalid_args'
  }
  return 'domain_error'
}

/**
 * Instance-owned per-agent tool-call reliability & self-healing recovery tracker.
 * Never stores global mutable state; callers dispose entries via `cleanup(agent)` / `clear()`.
 */
export class ToolCallReliabilityTracker {
  private readonly states = new Map<Agent, AgentReliabilityState>()

  private ensureState(agent: Agent): AgentReliabilityState {
    let state = this.states.get(agent)
    if (state === undefined) {
      if (this.states.size >= MAX_RELIABILITY_TRACKED_AGENTS) {
        const oldest = this.states.keys().next().value
        if (oldest !== undefined) this.states.delete(oldest)
      }
      state = createAgentReliabilityState()
      this.states.set(agent, state)
    }
    return state
  }

  /**
   * Record one final settled tool outcome for `agent`.
   * @param agent - Owning root agent instance.
   * @param toolName - Name of the invoked tool.
   * @param rawArgs - Raw arguments passed to the tool call.
   * @param result - Final settled execution result.
   * @param options - Optional classification flags such as deferred auto-activation.
   */
  recordOutcome(
    agent: Agent,
    toolName: string,
    rawArgs: unknown,
    result: Readonly<ToolExecutionResult>,
    options: { readonly deferredAutoActivated?: boolean } = {},
  ): void {
    const state = this.ensureState(agent)
    state.totalCalls += 1
    const wasRecovering = state.pendingRecoveryTools.has(toolName)

    if (!result.isError) {
      state.succeededCalls += 1
      state.consecutiveSchemaOrUnknownErrors = 0
      if (wasRecovering) {
        state.pendingRecoveryTools.delete(toolName)
        state.selfHealedRecoveries += 1
      } else {
        state.firstTryTotal += 1
        state.firstTrySucceeded += 1
      }
      return
    }

    state.failedCalls += 1
    const kind = classifyToolErrorKind(rawArgs, result, options)
    state.byErrorKind[kind] += 1
    state.failuresByTool.set(toolName, (state.failuresByTool.get(toolName) ?? 0) + 1)
    if (kind === 'invalid_args' || kind === 'malformed_json' || kind === 'unknown_tool') {
      state.consecutiveSchemaOrUnknownErrors += 1
    } else if (kind !== 'aborted') {
      state.consecutiveSchemaOrUnknownErrors = 0
    }
    if (kind !== 'aborted') {
      if (!wasRecovering) {
        state.firstTryTotal += 1
        state.recoveryOpportunities += 1
      }
      state.pendingRecoveryTools.add(toolName)
    }
  }

  /**
   * Return a lossless immutable telemetry snapshot for `agent`.
   * @param agent - Owning root agent instance.
   * @returns Immutable per-agent reliability and self-healing metrics snapshot.
   */
  snapshot(agent: Agent): ToolCallReliabilitySnapshot {
    const state = this.states.get(agent)
    if (state === undefined) {
      return {
        totalCalls: 0, succeededCalls: 0, failedCalls: 0, firstTrySuccessRate: 1,
        selfHealedRecoveries: 0, recoveryOpportunities: 0, selfHealRate: 1,
        consecutiveSchemaOrUnknownErrors: 0, unresolvedRecoveryCount: 0,
        byErrorKind: createZeroErrorCounts(), topFailingTools: [],
      }
    }
    const topFailingTools = [...state.failuresByTool.entries()]
      .map(([name, failures]) => ({ name, failures }))
      .sort((a, b) => b.failures - a.failures || a.name.localeCompare(b.name))
      .slice(0, 8)
    const firstTrySuccessRate = state.firstTryTotal > 0
      ? Number((state.firstTrySucceeded / state.firstTryTotal).toFixed(4))
      : 1
    const selfHealRate = state.recoveryOpportunities > 0
      ? Number((state.selfHealedRecoveries / state.recoveryOpportunities).toFixed(4))
      : 1
    return {
      totalCalls: state.totalCalls,
      succeededCalls: state.succeededCalls,
      failedCalls: state.failedCalls,
      firstTrySuccessRate,
      selfHealedRecoveries: state.selfHealedRecoveries,
      recoveryOpportunities: state.recoveryOpportunities,
      selfHealRate,
      consecutiveSchemaOrUnknownErrors: state.consecutiveSchemaOrUnknownErrors,
      unresolvedRecoveryCount: state.pendingRecoveryTools.size,
      byErrorKind: { ...state.byErrorKind },
      topFailingTools,
    }
  }

  /**
   * Remove tracked reliability state for a disposed agent.
   * @param agent - Disposed agent instance to evict.
   */
  cleanup(agent: Agent): void {
    this.states.delete(agent)
  }

  /** Remove all tracked state on service disposal. */
  clear(): void {
    this.states.clear()
  }
}
