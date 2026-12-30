/**
 * Shared pure utility functions for `@deepseek-ai/dsh-avenlo-explain`
 * (plain-record guards, edit distance, block text extraction, and Plan Mode checks).
 *
 * @module @deepseek-ai/dsh-avenlo-explain/shared-utils
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'

interface OptionalServiceLookup {
  get(name: string): unknown
}

interface SessionProjectionReader {
  stateOf?(session: Session, key: string): unknown
}

interface PlanModeGuardLookup {
  isRestricted?(agent: Agent): boolean
  get?(agent: Agent): { readonly active?: boolean; readonly pending?: boolean } | undefined
}

interface PresetServiceLookup {
  serviceFor?(agent: Agent, name: string): unknown
}

/**
 * Check whether an unknown value is a non-null plain object record.
 * @param value - Candidate value to inspect.
 * @returns `true` when `value` is a non-null, non-array object.
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const DL_SCRATCH_MAX_CELLS = 16_384
let dlScratch = new Int32Array(2_048)

/**
 * Compute optimal string alignment (Damerau-Levenshtein) distance capped at `maxDistance`.
 * @param a - First string to compare.
 * @param b - Second string to compare.
 * @param maxDistance - Early-exit maximum edit distance bound.
 * @returns Exact distance when `<= maxDistance`, or `maxDistance + 1` otherwise.
 */
export function boundedDamerauLevenshtein(a: string, b: string, maxDistance = 2): number {
  if (a === b) return 0
  const m = a.length
  const n = b.length
  if (Math.abs(m - n) > maxDistance) return maxDistance + 1
  if (m === 0) return n <= maxDistance ? n : maxDistance + 1
  if (n === 0) return m <= maxDistance ? m : maxDistance + 1
  if (maxDistance === 1 && m >= 2 && n >= 2) {
    const a0 = a.charCodeAt(0)
    const b0 = b.charCodeAt(0)
    const a1 = a.charCodeAt(1)
    const b1 = b.charCodeAt(1)
    if (a0 !== b0 && a1 !== b1 && a0 !== b1 && a1 !== b0) return 2
  }

  const width = n + 1
  const needed = (m + 1) * width
  let dp: Int32Array
  if (needed <= DL_SCRATCH_MAX_CELLS) {
    if (dlScratch.length < needed) {
      dlScratch = new Int32Array(Math.min(DL_SCRATCH_MAX_CELLS, Math.max(needed, dlScratch.length * 2)))
    }
    dp = dlScratch
  } else {
    dp = new Int32Array(needed)
  }

  for (let i = 0; i <= m; i += 1) dp[i * width] = i
  for (let j = 0; j <= n; j += 1) dp[j] = j

  let prevRowMin = 0
  for (let i = 1; i <= m; i += 1) {
    const rowOff = i * width
    const prevOff = rowOff - width
    const prev2Off = prevOff - width
    const chA = a.charCodeAt(i - 1)
    const prevChA = i > 1 ? a.charCodeAt(i - 2) : -1
    let rowMin = i

    for (let j = 1; j <= n; j += 1) {
      const chB = b.charCodeAt(j - 1)
      const cost = chA === chB ? 0 : 1
      const up = (dp[prevOff + j] ?? 0) + 1
      const left = (dp[rowOff + j - 1] ?? 0) + 1
      const diag = (dp[prevOff + j - 1] ?? 0) + cost
      let best = up < left ? up : left
      if (diag < best) best = diag
      if (i > 1 && j > 1 && chA === b.charCodeAt(j - 2) && prevChA === chB) {
        const trans = (dp[prev2Off + j - 2] ?? 0) + cost
        if (trans < best) best = trans
      }
      dp[rowOff + j] = best
      if (best < rowMin) rowMin = best
    }
    if (rowMin > maxDistance && prevRowMin > maxDistance) {
      return maxDistance + 1
    }
    prevRowMin = rowMin
  }
  const dist = dp[m * width + n] ?? (maxDistance + 1)
  return dist <= maxDistance ? dist : maxDistance + 1
}

/**
 * Join plain text content blocks into a single newline-delimited string.
 * @param blocks - Optional content block array from a message or tool result.
 * @returns Concatenated text from all `type: 'text'` blocks.
 */
export function extractTextFromBlocks(
  blocks: readonly { readonly type: string; readonly text?: string }[] | undefined,
): string {
  if (blocks === undefined) return ''
  return blocks
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/**
 * Read an optional session projection state slice from `ctx.sessionProjections`.
 * @param ctx - Cordis context providing optional `sessionProjections`.
 * @param session - Target session to query.
 * @param key - Projection registration key.
 * @returns Projection state value, or `undefined` when unavailable.
 */
export function readSessionProjectionState(ctx: Context, session: Session, key: string): unknown {
  const projections = (ctx as OptionalServiceLookup).get('sessionProjections')
  if (!isPlainRecord(projections)) return undefined
  const reader: SessionProjectionReader = projections
  return typeof reader.stateOf === 'function' ? reader.stateOf(session, key) : undefined
}

/** Check whether a resolved `planMode` service marks plan mode active or pending for `agent`. */
export function checkPlanModeService(candidate: unknown, agent: Agent): boolean {
  if (!isPlainRecord(candidate)) return false
  const planService: PlanModeGuardLookup = candidate
  if (typeof planService.isRestricted === 'function' && planService.isRestricted(agent)) {
    return true
  }
  if (typeof planService.get === 'function') {
    const state = planService.get(agent)
    if (isPlainRecord(state) && (state['active'] === true || state['pending'] === true)) {
      return true
    }
  }
  return false
}

/**
 * Resolve the effective `planMode` service for `agent`, preferring preset-isolated
 * `agentPresets.serviceFor(agent, 'planMode')` before falling back to `ctx.get('planMode')`.
 * @param ctx - Cordis context to query.
 * @param agent - Target root agent.
 * @returns Resolved `planMode` service candidate, or `undefined`.
 */
export function resolvePlanModeService(ctx: Context, agent: Agent): unknown {
  const lookup: OptionalServiceLookup = ctx
  const agentPresets = lookup.get('agentPresets') as PresetServiceLookup | undefined
  return agentPresets?.serviceFor?.(agent, 'planMode') ?? lookup.get('planMode')
}

/**
 * Check whether `/plan` mode is active or pending for `agent`.
 * @param ctx - Host Cordis context.
 * @param agent - Target root agent.
 * @returns `true` when plan mode is active or pending on `agent`.
 */
export function isPlanModeActiveForAgent(ctx: Context, agent: Agent): boolean {
  if (checkPlanModeService(resolvePlanModeService(agent.ctx, agent), agent)) return true
  const raw = readSessionProjectionState(ctx, agent.session, 'plan')
  if (!isPlainRecord(raw)) return false
  if (raw['active'] === true || raw['wanted'] === true || raw['ownActive'] === true || raw['ownWanted'] === true) {
    return true
  }
  const running = raw['running']
  return isPlainRecord(running) && running['wanted'] === true
}
