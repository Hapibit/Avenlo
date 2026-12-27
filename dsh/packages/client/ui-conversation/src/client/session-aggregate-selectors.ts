/**
 * Shared pure selectors for Session Aggregate subagent and memory projections.
 * Kept separate from `SessionAggregateCard.tsx` so synchronous header chrome does not pull the lazy card chunk.
 */
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** One child subagent row derived from live Session projections. */
export interface AggregateSubagentItem {
  readonly id: SessionId
  readonly title: string
  readonly description?: string | undefined
  readonly mode: 'continuable' | 'one-shot' | 'unknown' | 'external'
  readonly status: 'running' | 'completed' | 'error'
  readonly tokens?: number | undefined
  readonly durationMs?: number | undefined
}

/** Aggregated subagent counts and ordered entries for one Session. */
export interface AggregateSubagentSummary {
  readonly runningCount: number
  readonly completedCount: number
  readonly errorCount: number
  readonly items: readonly AggregateSubagentItem[]
}

/** Normalized subagent catalog entry read from Session projections. */
export interface RawSubagentCatalogEntry {
  readonly id: SessionId
  readonly mode: 'continuable' | 'one-shot' | 'unknown' | 'external'
  readonly label?: string | undefined
}

interface RawSubagentTiming {
  readonly settledMs?: number | undefined
  readonly lastTurnCompleted?: boolean | undefined
  readonly active?: { readonly since?: number | undefined; readonly through?: number | undefined } | undefined
}

interface RawTokenUsage {
  readonly uncachedInputTokens?: number | undefined
  readonly outputTokens?: number | undefined
  readonly cacheReadTokens?: number | undefined
  readonly cacheWriteTokens?: number | undefined
}

/** Narrow child summary slice selected per Session to avoid unrelated streaming re-renders. */
export interface ChildSummarySlice {
  readonly running?: boolean | undefined
  readonly displayTitle?: string | undefined
  readonly title?: string | undefined
  readonly timing?: RawSubagentTiming | undefined
  readonly tokens?: number | undefined
}

/** Projected memory counters mirroring the host memory activity projection. */
export interface ProjectedMemoryActivitySlice {
  readonly recalledCount: number
  readonly writtenCount: number
}

const EMPTY_CATALOG: readonly RawSubagentCatalogEntry[] = []
const EMPTY_CHILD_SUMMARIES: ReadonlyMap<SessionId, ChildSummarySlice> = new Map()
const EMPTY_SESSION_IDS: readonly SessionId[] = []
const EMPTY_RUNNING_ENTRIES: ReadonlyMap<SessionId, boolean> = new Map()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined
}

/**
 * Parse optional `avenloMemoryActivity` counters from Session projection values.
 * @param values - raw Session projection values record.
 * @returns parsed memory recall and write counters, or undefined when absent or malformed.
 */
export function parseMemoryActivityProjection(values: unknown): ProjectedMemoryActivitySlice | undefined {
  if (!isRecord(values) || !isRecord(values.avenloMemoryActivity)) return undefined
  const recalledCount = parseNonNegativeInt(values.avenloMemoryActivity.recalledCount)
  const writtenCount = parseNonNegativeInt(values.avenloMemoryActivity.writtenCount)
  if (recalledCount === undefined || writtenCount === undefined) return undefined
  return { recalledCount, writtenCount }
}

/**
 * Compare two memory activity slices for selector stability.
 * @param left - previous projected memory activity slice.
 * @param right - next projected memory activity slice.
 * @returns true when both slices are identical or carry equal counters.
 */
export function equalMemoryActivityProjection(
  left: ProjectedMemoryActivitySlice | undefined,
  right: ProjectedMemoryActivitySlice | undefined,
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.recalledCount === right.recalledCount && left.writtenCount === right.writtenCount
}

/**
 * Parse ordered child subagent catalog entries from Session projection values.
 * @param values - raw Session projection values record.
 * @returns normalized child subagent catalog entries, or a shared empty array.
 */
export function parseSubagentCatalog(values: unknown): readonly RawSubagentCatalogEntry[] {
  if (!isRecord(values) || !Array.isArray(values.subagentCatalog) || values.subagentCatalog.length === 0) {
    return EMPTY_CATALOG
  }
  const result: RawSubagentCatalogEntry[] = []
  for (const item of values.subagentCatalog) {
    if (!isRecord(item) || typeof item.id !== 'string') continue
    const mode = item.mode === 'continuable' || item.mode === 'one-shot' || item.mode === 'external'
      ? item.mode
      : 'unknown'
    const label = typeof item.label === 'string' && item.label.trim().length > 0 ? item.label : undefined
    result.push({ id: item.id as SessionId, mode, label })
  }
  return result.length === 0 ? EMPTY_CATALOG : result
}

/**
 * Compare two subagent catalog arrays for selector stability.
 * @param left - previous subagent catalog entry list.
 * @param right - next subagent catalog entry list.
 * @returns true when both lists contain identical entries in the same order.
 */
export function equalCatalogEntries(
  left: readonly RawSubagentCatalogEntry[],
  right: readonly RawSubagentCatalogEntry[],
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]
    const b = right[i]
    if (a === undefined || b === undefined || a.id !== b.id || a.mode !== b.mode || a.label !== b.label) return false
  }
  return true
}

function readSubagentTiming(summary: SessionSummary | undefined): RawSubagentTiming | undefined {
  const values = summary?.projectionValues as Record<string, unknown> | undefined
  if (!isRecord(values) || !isRecord(values.subagentTiming)) return undefined
  const raw = values.subagentTiming
  const active = isRecord(raw.active)
    ? {
      since: typeof raw.active.since === 'number' ? raw.active.since : undefined,
      through: typeof raw.active.through === 'number' ? raw.active.through : undefined,
    }
    : undefined
  return {
    settledMs: typeof raw.settledMs === 'number' ? raw.settledMs : undefined,
    lastTurnCompleted: typeof raw.lastTurnCompleted === 'boolean' ? raw.lastTurnCompleted : undefined,
    active,
  }
}

function readTokenTotal(summary: SessionSummary | undefined): number | undefined {
  const values = summary?.projectionValues as Record<string, unknown> | undefined
  if (!isRecord(values) || !isRecord(values.tokenUsage)) return undefined
  const usage = values.tokenUsage as RawTokenUsage
  if (
    typeof usage.uncachedInputTokens !== 'number'
    || typeof usage.outputTokens !== 'number'
    || typeof usage.cacheReadTokens !== 'number'
    || typeof usage.cacheWriteTokens !== 'number'
  ) {
    return undefined
  }
  return usage.uncachedInputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
}

function readDurationMs(timing: RawSubagentTiming | undefined, running: boolean): number | undefined {
  if (timing === undefined || typeof timing.settledMs !== 'number') return undefined
  if (timing.active !== undefined && typeof timing.active.since === 'number') {
    const end = running ? Date.now() : (typeof timing.active.through === 'number' ? timing.active.through : timing.active.since)
    return timing.settledMs + Math.max(0, end - timing.active.since)
  }
  return timing.settledMs
}

/**
 * Pick child summary slices referenced by one Session's subagent catalog.
 * @param values - raw Session projection values containing the subagent catalog.
 * @param byId - live session summary lookup table from `SessionListState`.
 * @returns map of cataloged child session IDs to their narrowed summary slices.
 */
export function pickChildSummaries(
  values: unknown,
  byId: SessionListState['byId'],
): ReadonlyMap<SessionId, ChildSummarySlice> {
  const entries = parseSubagentCatalog(values)
  if (entries.length === 0) return EMPTY_CHILD_SUMMARIES
  const map = new Map<SessionId, ChildSummarySlice>()
  for (const entry of entries) {
    const summary = byId[entry.id]
    if (summary === undefined) continue
    map.set(entry.id, {
      running: summary.running,
      displayTitle: summary.displayTitle,
      title: summary.title,
      timing: readSubagentTiming(summary),
      tokens: readTokenTotal(summary),
    })
  }
  return map
}

/**
 * Compare two child summary slice maps for selector stability.
 * @param left - previous child summary slice map.
 * @param right - next child summary slice map.
 * @returns true when both maps have the same keys and field-equal summary slices.
 */
export function equalChildSummaries(
  left: ReadonlyMap<SessionId, ChildSummarySlice>,
  right: ReadonlyMap<SessionId, ChildSummarySlice>,
): boolean {
  if (left === right) return true
  if (left.size !== right.size) return false
  for (const [id, a] of left) {
    const b = right.get(id)
    if (
      b === undefined
      || a.running !== b.running
      || a.displayTitle !== b.displayTitle
      || a.title !== b.title
      || a.tokens !== b.tokens
      || a.timing?.settledMs !== b.timing?.settledMs
      || a.timing?.lastTurnCompleted !== b.timing?.lastTurnCompleted
      || a.timing?.active?.since !== b.timing?.active?.since
      || a.timing?.active?.through !== b.timing?.active?.through
    ) {
      return false
    }
  }
  return true
}

/**
 * Select ordered child subagent IDs from one Session's projection values.
 * @param values - raw Session projection values record.
 * @returns ordered child subagent session IDs, or a shared empty array.
 */
export function selectSubagentCatalogIds(values: unknown): readonly SessionId[] {
  const entries = parseSubagentCatalog(values)
  return entries.length === 0 ? EMPTY_SESSION_IDS : entries.map(entry => entry.id)
}

/**
 * Select child subagent IDs currently marked running in `SessionListState.byId`.
 * @param values - raw Session projection values containing the subagent catalog.
 * @param byId - live session summary lookup table from `SessionListState`.
 * @returns child subagent session IDs whose summary currently reports running.
 */
export function selectChildByIdRunning(
  values: unknown,
  byId: SessionListState['byId'],
): readonly SessionId[] {
  const entries = parseSubagentCatalog(values)
  if (entries.length === 0) return EMPTY_SESSION_IDS
  const running: SessionId[] = []
  for (const entry of entries) {
    if (byId[entry.id]?.running === true) running.push(entry.id)
  }
  return running.length === 0 ? EMPTY_SESSION_IDS : running
}

/**
 * Compare two SessionId lists element-wise for selector stability.
 * @param left - previous SessionId list.
 * @param right - next SessionId list.
 * @returns true when both lists have the same length and identical IDs at every index.
 */
export function equalSessionIds(left: readonly SessionId[], right: readonly SessionId[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

/**
 * Extract only `running` booleans from the live session-status snapshot.
 * @param statuses - live session status snapshot map.
 * @returns map from SessionId to defined running state, or a shared empty map.
 */
export function selectSessionRunningEntries(statuses: SessionStatusSnapshot): ReadonlyMap<SessionId, boolean> {
  if (statuses.size === 0) return EMPTY_RUNNING_ENTRIES
  const map = new Map<SessionId, boolean>()
  for (const [id, entry] of statuses) {
    if (entry.running !== undefined) map.set(id, entry.running)
  }
  return map.size === 0 ? EMPTY_RUNNING_ENTRIES : map
}

/**
 * Compare two session-running maps by entry keys and booleans.
 * @param left - previous session-running map.
 * @param right - next session-running map.
 * @returns true when both maps contain identical SessionId keys and running booleans.
 */
export function equalSessionRunningEntries(
  left: ReadonlyMap<SessionId, boolean>,
  right: ReadonlyMap<SessionId, boolean>,
): boolean {
  if (left === right) return true
  if (left.size !== right.size) return false
  for (const [id, val] of left) {
    if (right.get(id) !== val) return false
  }
  return true
}

/**
 * Count currently running subagents from narrowed catalog, fallback, and live status slices.
 * @param catalogIds - ordered child subagent IDs from the Session projection.
 * @param byIdRunningIds - fallback running child IDs derived from `SessionListState.byId`.
 * @param runningStatuses - live running flags keyed by SessionId.
 * @returns count of cataloged subagents currently running.
 */
export function countRunningSubagentsFromSlices(
  catalogIds: readonly SessionId[],
  byIdRunningIds: readonly SessionId[],
  runningStatuses: ReadonlyMap<SessionId, boolean>,
): number {
  if (catalogIds.length === 0) return 0
  const fallbackSet = byIdRunningIds.length === 0 ? null : new Set(byIdRunningIds)
  let count = 0
  for (const id of catalogIds) {
    const live = runningStatuses.get(id)
    if (live !== undefined ? live : (fallbackSet?.has(id) === true)) {
      count += 1
    }
  }
  return count
}

/**
 * Build ordered subagent summary items and status counts from narrowed slices.
 * @param entries - normalized child subagent catalog entries.
 * @param childSummaries - narrowed child summary slices keyed by SessionId.
 * @param runningStatuses - live running flags keyed by SessionId.
 * @returns aggregated status counts and items ordered running, completed, then error.
 */
export function buildSubagentSummaryFromSlices(
  entries: readonly RawSubagentCatalogEntry[],
  childSummaries: ReadonlyMap<SessionId, ChildSummarySlice>,
  runningStatuses: ReadonlyMap<SessionId, boolean>,
): AggregateSubagentSummary {
  if (entries.length === 0) {
    return { runningCount: 0, completedCount: 0, errorCount: 0, items: [] }
  }
  const runningItems: AggregateSubagentItem[] = []
  const completedItems: AggregateSubagentItem[] = []
  const errorItems: AggregateSubagentItem[] = []
  for (const entry of entries) {
    const summary = childSummaries.get(entry.id)
    const liveRunning = runningStatuses.get(entry.id)
    const running = (liveRunning !== undefined ? liveRunning : summary?.running) === true
    const timing = summary?.timing
    const status: AggregateSubagentItem['status'] = running
      ? 'running'
      : (entry.mode !== 'external' && timing?.lastTurnCompleted === false ? 'error' : 'completed')
    const title = entry.label ?? summary?.displayTitle ?? summary?.title ?? entry.id
    const rawDescription = summary?.title?.trim()
    const description = rawDescription !== undefined && rawDescription.length > 0 && rawDescription !== title
      ? rawDescription
      : undefined
    const item: AggregateSubagentItem = {
      id: entry.id,
      title,
      ...(description === undefined ? {} : { description }),
      mode: entry.mode,
      status,
      tokens: summary?.tokens,
      durationMs: readDurationMs(timing, running),
    }
    if (status === 'running') runningItems.push(item)
    else if (status === 'completed') completedItems.push(item)
    else errorItems.push(item)
  }
  return {
    runningCount: runningItems.length,
    completedCount: completedItems.length,
    errorCount: errorItems.length,
    items: [...runningItems, ...completedItems, ...errorItems],
  }
}
