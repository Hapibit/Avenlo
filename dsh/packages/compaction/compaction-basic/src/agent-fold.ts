/**
 * AgentFold (`arXiv:2510.24699`) subtask-granularity proactive context folding.
 *
 * Partitions the non-system session surface into balanced user-initiated subtask spans and
 * selects either:
 * - **Granular condensation** (`foldMode: 'granular'`): folds a single completed tool-heavy
 *   or token-heavy subtask span in place while preserving recent subtasks and prior checkpoints.
 * - **Deep consolidation** (`foldMode: 'deep'`): consolidates an older checkpoint together
 *   with subsequent completed subtasks (or multiple smaller completed subtasks) into one
 *   unified checkpoint before hard pressure threshold is hit.
 *
 * @module @deepseek-ai/dsh-compaction-basic/agent-fold
 */

import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'

/** Summarization directive granularity selected for a compaction transaction. */
export type CompactionFoldMode = 'deep' | 'granular'

/** Opt-in subtask-granularity proactive folding policy (`AgentFold`). */
export interface ProactiveFoldConfig {
  /** Enable automatic proactive folding below the hard pressure threshold. Defaults to `false`. */
  enabled?: boolean
  /** Fraction of `thresholdTokens` where proactive subtask folding activates. Defaults to `0.55`. */
  triggerRatio?: number
  /** Minimum route-priced tokens in a completed subtask span to qualify for folding. Defaults to `1500`. */
  minSpanTokens?: number
  /** Minimum tool calls in a completed span for granular folding (unless tokens >= `2 * minSpanTokens`). Defaults to `2`. */
  minToolCalls?: number
  /** Number of most recent subtask spans kept verbatim outside proactive folding. Defaults to `1`. */
  retainRecentSubtasks?: number
}

/** Validated immutable proactive folding configuration. */
export interface ResolvedProactiveFoldConfig {
  readonly enabled: boolean
  readonly triggerRatio: number
  readonly minSpanTokens: number
  readonly minToolCalls: number
  readonly retainRecentSubtasks: number
}

/** Default thresholds used when `proactiveFold` is configured or invoked explicitly. */
export const DEFAULT_PROACTIVE_FOLD_CONFIG: ResolvedProactiveFoldConfig = Object.freeze({
  enabled: false,
  triggerRatio: 0.55,
  minSpanTokens: 1500,
  minToolCalls: 2,
  retainRecentSubtasks: 1,
})

/** One contiguous, user-initiated subtask span along the current session surface. */
export interface SubtaskSpan {
  /** Zero-based ordinal among detected spans on the non-system surface. */
  readonly index: number
  /** Inclusive start position in `session.surface.nodes`. */
  readonly startIdx: number
  /** Inclusive end position in `session.surface.nodes`. */
  readonly endIdx: number
  /** Inclusive first surface-node seq. */
  readonly start: SessionSeq
  /** Inclusive last surface-node seq. */
  readonly end: SessionSeq
  /** Surface node count covered by this span. */
  readonly nodeCount: number
  /** Total route-priced tokens across the span. */
  readonly tokens: number
  /** Number of assistant tool-call blocks inside the span. */
  readonly toolCallCount: number
  /** True when any node in the span is a prior `compact-checkpoint`. */
  readonly hasCheckpoint: boolean
  /** True when a subsequent subtask span exists and both span boundaries are tool-pair balanced. */
  readonly completed: boolean
}

/** Selection options for {@link selectProactiveFoldRange}. */
export interface SelectProactiveFoldOptions {
  /** Minimum recent tail budget retained verbatim (`0` relies only on `retainRecentSubtasks`). */
  readonly retainTokens: number
  /** Minimum priced tokens for a span to qualify for folding. */
  readonly minSpanTokens?: number
  /** Minimum tool calls for single-span granular folding unless tokens >= `2 * minSpanTokens`. */
  readonly minToolCalls?: number
  /** Number of trailing subtask spans kept verbatim (at least `1`). */
  readonly retainRecentSubtasks?: number
  /** Optional override forcing `'granular'` or `'deep'` selection mode. */
  readonly preferredMode?: CompactionFoldMode
}

/** Selection options for single-span marathon prefix folding via {@link selectMarathonPrefixFoldRange}. */
export interface SelectMarathonFoldOptions {
  /** Minimum recent tail budget retained verbatim (`0` relies only on `retainRecentSteps`). */
  readonly retainTokens?: number
  /** Minimum priced tokens in the folded prefix to qualify for folding. */
  readonly minSpanTokens?: number
  /** Minimum balanced assistant-tool-call batches required before marathon prefix folding activates. Defaults to `6`. */
  readonly minBatches?: number
  /** Number of trailing balanced assistant-tool-call batches kept verbatim. Defaults to `3`. */
  readonly retainRecentSteps?: number
}

/** Selected proactive subtask fold range ready for {@link compactSurfaceRegion}. */
export interface ProactiveFoldSelection {
  readonly mode: CompactionFoldMode
  readonly start: SessionSeq
  readonly end: SessionSeq
  readonly estimatedTokens: number
  readonly toolCallCount: number
  readonly spanCount: number
}

function isSystemHeadEvent(session: Session, headSeq: SessionSeq): boolean {
  // oxlint-disable-next-line typescript/no-non-null-assertion, typescript/no-deprecated
  return session.eventAt(headSeq)!.type === 'system/message'
}

/** Explicit whitelist of user-authored / user-scheduled turn origins that start a new subtask span. */
const SUBTASK_START_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'user',
  'avenlo-pet',
  'avenlo-voice',
  'goal',
  'schedule',
])

function isCompactCheckpointEvent(event: SessionEvent): boolean {
  if (event.type !== 'user/message') return false
  const source: { readonly kind: string } = event.data.source
  return source.kind === 'compact-checkpoint'
}

function isUserSubtaskStartEvent(event: SessionEvent): boolean {
  if (event.type !== 'user/message') return false
  const source: { readonly kind: string } = event.data.source
  return SUBTASK_START_SOURCE_KINDS.has(source.kind)
}

function isNonSubtaskContextUserEvent(event: SessionEvent): boolean {
  return event.type === 'user/message' && !isCompactCheckpointEvent(event) && !isUserSubtaskStartEvent(event)
}

function isSpanStartEvent(event: SessionEvent): boolean {
  return isUserSubtaskStartEvent(event) || isCompactCheckpointEvent(event)
}

function countToolCallsInEvent(event: SessionEvent): number {
  if (event.type !== 'assistant/message') return 0
  let count = 0
  for (const block of event.data.message.content) {
    if (block.type === 'tool-call') count += 1
  }
  return count
}

/**
 * Partition the non-system session surface into contiguous subtask spans, recording priced
 * token weight, tool-call density, checkpoint presence, and tool-pair boundary balance.
 * @param session - Session supplying the current surface and event log.
 * @param measurement - Unified token measurement matching `session.surface.nodes`.
 * @returns Ordered non-overlapping subtask spans covering all non-system surface nodes.
 */
export function detectSubtaskSpans(
  session: Session,
  measurement: TokenMeasurement,
): readonly SubtaskSpan[] {
  const pricedNodes = measurement.nodes
  if (pricedNodes.length === 0) return []

  const surfaceNodes = session.surface.nodes
  if (surfaceNodes.length !== pricedNodes.length
    || surfaceNodes.some((seq, index) => seq !== pricedNodes[index]?.seq)) {
    throw new Error('compaction: token-meter surface does not match the current session surface')
  }

  // oxlint-disable-next-line typescript/no-non-null-assertion
  const firstIdx = isSystemHeadEvent(session, surfaceNodes[0]!) ? 1 : 0
  if (firstIdx >= surfaceNodes.length) return []

  const boundaryStarts: number[] = []
  for (let idx = firstIdx; idx < surfaceNodes.length; idx += 1) {
    // oxlint-disable-next-line typescript/no-non-null-assertion, typescript/no-deprecated
    const event = session.eventAt(surfaceNodes[idx]!)!
    if (isSpanStartEvent(event)) {
      boundaryStarts.push(idx)
    }
  }

  const hasNonTransientNode = (startIdx: number, endIdx: number): boolean => {
    for (let idx = startIdx; idx <= endIdx; idx += 1) {
      // oxlint-disable-next-line typescript/no-non-null-assertion, typescript/no-deprecated
      if (!isNonSubtaskContextUserEvent(session.eventAt(surfaceNodes[idx]!)!)) return true
    }
    return false
  }

  const rawRanges: { readonly startIdx: number; readonly endIdx: number }[] = []
  if (boundaryStarts.length === 0) {
    if (hasNonTransientNode(firstIdx, surfaceNodes.length - 1)) {
      rawRanges.push({ startIdx: firstIdx, endIdx: surfaceNodes.length - 1 })
    }
  } else {
    // oxlint-disable-next-line typescript/no-non-null-assertion
    const firstBoundaryIdx = boundaryStarts[0]!
    if (firstBoundaryIdx > firstIdx && hasNonTransientNode(firstIdx, firstBoundaryIdx - 1)) {
      rawRanges.push({ startIdx: firstIdx, endIdx: firstBoundaryIdx - 1 })
    }
    for (let i = 0; i < boundaryStarts.length; i += 1) {
      // oxlint-disable-next-line typescript/no-non-null-assertion
      const startIdx = boundaryStarts[i]!
      const nextStart = boundaryStarts[i + 1]
      const endIdx = nextStart === undefined ? surfaceNodes.length - 1 : nextStart - 1
      if (startIdx <= endIdx) {
        rawRanges.push({ startIdx, endIdx })
      }
    }
  }

  const spans: SubtaskSpan[] = []
  for (let i = 0; i < rawRanges.length; i += 1) {
    // oxlint-disable-next-line typescript/no-non-null-assertion
    const { startIdx, endIdx } = rawRanges[i]!
    // oxlint-disable-next-line typescript/no-non-null-assertion
    const start = surfaceNodes[startIdx]!
    // oxlint-disable-next-line typescript/no-non-null-assertion
    const end = surfaceNodes[endIdx]!
    let tokens = 0
    let toolCallCount = 0
    let hasCheckpoint = false
    for (let idx = startIdx; idx <= endIdx; idx += 1) {
      // oxlint-disable-next-line typescript/no-non-null-assertion
      tokens += pricedNodes[idx]!.tokens
      // oxlint-disable-next-line typescript/no-non-null-assertion, typescript/no-deprecated
      const event = session.eventAt(surfaceNodes[idx]!)!
      toolCallCount += countToolCallsInEvent(event)
      if (!hasCheckpoint && isCompactCheckpointEvent(event)) {
        hasCheckpoint = true
      }
    }
    const balanced = toolPairingBalancedBefore(session, start) && toolPairingBalancedAfter(session, end)
    spans.push({
      index: i,
      startIdx,
      endIdx,
      start,
      end,
      nodeCount: endIdx - startIdx + 1,
      tokens,
      toolCallCount,
      hasCheckpoint,
      completed: balanced && i < rawRanges.length - 1,
    })
  }
  return spans
}

/**
 * Select a completed subtask span (granular condensation) or multi-span prefix (deep consolidation)
 * eligible for proactive AgentFold compaction without disturbing protected recent subtasks or tail budget.
 * @param session - Session supplying authoritative current surface positions.
 * @param measurement - Unified token measurement matching `session.surface.nodes`.
 * @param options - Tail retention and subtask folding thresholds.
 * @returns Selected proactive fold range and mode, or `null` when nothing qualifies.
 */
export function selectProactiveFoldRange(
  session: Session,
  measurement: TokenMeasurement,
  options: SelectProactiveFoldOptions,
): ProactiveFoldSelection | null {
  const spans = detectSubtaskSpans(session, measurement)
  if (spans.length < 2) return null

  const minSpanTokens = Math.max(1, Math.trunc(options.minSpanTokens ?? DEFAULT_PROACTIVE_FOLD_CONFIG.minSpanTokens))
  const minToolCalls = Math.max(0, Math.trunc(options.minToolCalls ?? DEFAULT_PROACTIVE_FOLD_CONFIG.minToolCalls))
  const retainRecentSubtasks = Math.max(1, Math.trunc(options.retainRecentSubtasks ?? DEFAULT_PROACTIVE_FOLD_CONFIG.retainRecentSubtasks))
  const retainTokens = Math.max(0, Math.trunc(options.retainTokens))

  const pricedNodes = measurement.nodes
  let keepFromIdx = pricedNodes.length
  if (retainTokens > 0) {
    let accumulated = 0
    for (let idx = pricedNodes.length - 1; idx >= 0; idx -= 1) {
      // oxlint-disable-next-line typescript/no-non-null-assertion
      accumulated += pricedNodes[idx]!.tokens
      keepFromIdx = idx
      if (accumulated >= retainTokens) break
    }
  }

  const maxCandidateIndex = spans.length - retainRecentSubtasks - 1
  if (maxCandidateIndex < 0) return null

  const eligible = spans.filter(span => (
    span.completed
    && span.index <= maxCandidateIndex
    && span.endIdx < keepFromIdx
  ))
  if (eligible.length === 0) return null

  const meetsGranularThreshold = (span: SubtaskSpan): boolean => (
    !span.hasCheckpoint
    && ((span.tokens >= minSpanTokens && span.toolCallCount >= minToolCalls)
      || span.tokens >= minSpanTokens * 2)
  )

  const buildDeepSelection = (slice: readonly SubtaskSpan[]): ProactiveFoldSelection | null => {
    if (slice.length === 0) return null
    for (let i = 1; i < slice.length; i += 1) {
      // oxlint-disable-next-line typescript/no-non-null-assertion
      if (slice[i]!.index !== slice[i - 1]!.index + 1) return null
    }
    // oxlint-disable-next-line typescript/no-non-null-assertion
    const first = slice[0]!
    // oxlint-disable-next-line typescript/no-non-null-assertion
    const last = slice[slice.length - 1]!
    if (!toolPairingBalancedBefore(session, first.start) || !toolPairingBalancedAfter(session, last.end)) {
      return null
    }
    const estimatedTokens = slice.reduce((sum, item) => sum + item.tokens, 0)
    const toolCallCount = slice.reduce((sum, item) => sum + item.toolCallCount, 0)
    if (estimatedTokens < minSpanTokens) return null
    if (slice.length === 1 && !first.hasCheckpoint && toolCallCount < minToolCalls && estimatedTokens < minSpanTokens * 2) {
      return null
    }
    return {
      mode: 'deep',
      start: first.start,
      end: last.end,
      estimatedTokens,
      toolCallCount,
      spanCount: slice.length,
    }
  }

  // Partition eligible spans into contiguous index runs so deep consolidation never swallows an unbalanced gap.
  const contiguousRuns: SubtaskSpan[][] = []
  for (const span of eligible) {
    const currentRun = contiguousRuns.at(-1)
    if (currentRun !== undefined && currentRun.at(-1)?.index === span.index - 1) {
      currentRun.push(span)
    } else {
      contiguousRuns.push([span])
    }
  }

  if (options.preferredMode === 'granular') {
    const pick = eligible.find(meetsGranularThreshold)
    if (pick === undefined) return null
    return {
      mode: 'granular',
      start: pick.start,
      end: pick.end,
      estimatedTokens: pick.tokens,
      toolCallCount: pick.toolCallCount,
      spanCount: 1,
    }
  }

  if (options.preferredMode === 'deep') {
    for (const run of contiguousRuns) {
      const deep = buildDeepSelection(run)
      if (deep !== null) return deep
    }
    return null
  }

  // Auto mode:
  // 1. Consolidate any contiguous run that starts with a prior checkpoint or accumulates >= 2 checkpoints
  //    (prevents checkpoint fragmentation after repeated granular folds).
  for (const run of contiguousRuns) {
    if (run.length < 2) continue
    const checkpointCount = run.filter(item => item.hasCheckpoint).length
    if (run[0]?.hasCheckpoint === true || checkpointCount >= 2) {
      const deep = buildDeepSelection(run)
      if (deep !== null) return deep
    }
  }

  // 2. Otherwise prefer single-span granular condensation for a heavy completed subtask.
  const granularPick = eligible.find(meetsGranularThreshold)
  if (granularPick !== undefined) {
    return {
      mode: 'granular',
      start: granularPick.start,
      end: granularPick.end,
      estimatedTokens: granularPick.tokens,
      toolCallCount: granularPick.toolCallCount,
      spanCount: 1,
    }
  }

  // 3. Fall back to multi-span deep consolidation over a contiguous run of smaller completed subtasks.
  for (const run of contiguousRuns) {
    if (run.length < 2) continue
    const combinedTokens = run.reduce((sum, item) => sum + item.tokens, 0)
    const combinedTools = run.reduce((sum, item) => sum + item.toolCallCount, 0)
    if ((combinedTokens >= minSpanTokens && combinedTools >= minToolCalls) || combinedTokens >= minSpanTokens * 2) {
      const deep = buildDeepSelection(run)
      if (deep !== null) return deep
    }
  }

  return null
}

/**
 * Select a tool-pairing-balanced prefix within the latest long-running subtask span (`spans.at(-1)`)
 * when at least `minBatches` balanced assistant-tool-call batches exist, folding from `span.start`
 * while keeping `minSpanTokens`, `retainTokens`, and the trailing `retainRecentSteps` balanced batches verbatim.
 * @param session - Session supplying authoritative current surface positions.
 * @param measurement - Unified token measurement matching `session.surface.nodes`.
 * @param options - Marathon batch thresholds and trailing step-retention settings.
 * @returns Selected marathon prefix fold range (`'deep'` when continuing a prior checkpoint, `'granular'` otherwise), or `null`.
 */
export function selectMarathonPrefixFoldRange(
  session: Session,
  measurement: TokenMeasurement,
  options: SelectMarathonFoldOptions = {},
): ProactiveFoldSelection | null {
  const spans = detectSubtaskSpans(session, measurement)
  if (spans.length === 0) return null

  const span = spans.at(-1)
  if (span === undefined) return null
  const minSpanTokens = Math.max(1, Math.trunc(options.minSpanTokens ?? DEFAULT_PROACTIVE_FOLD_CONFIG.minSpanTokens))
  const retainRecentSteps = Math.max(1, Math.trunc(options.retainRecentSteps ?? 3))
  const minBatches = Math.max(retainRecentSteps + 1, Math.trunc(options.minBatches ?? 6))
  const retainTokens = Math.max(0, Math.trunc(options.retainTokens ?? 0))

  const surfaceNodes = session.surface.nodes
  const pricedNodes = measurement.nodes
  const batches: { readonly startIdx: number; readonly endIdx: number; readonly toolCallCount: number }[] = []

  let idx = span.startIdx
  while (idx <= span.endIdx) {
    // oxlint-disable-next-line typescript/no-non-null-assertion
    const seq = surfaceNodes[idx]!
    // oxlint-disable-next-line typescript/no-non-null-assertion, typescript/no-deprecated
    const event = session.eventAt(seq)!
    const toolCallCount = countToolCallsInEvent(event)
    if (toolCallCount > 0 && toolPairingBalancedBefore(session, seq)) {
      let batchEndIdx = -1
      for (let j = idx; j <= span.endIdx; j += 1) {
        // oxlint-disable-next-line typescript/no-non-null-assertion
        if (toolPairingBalancedAfter(session, surfaceNodes[j]!)) {
          batchEndIdx = j
          break
        }
      }
      if (batchEndIdx !== -1) {
        batches.push({ startIdx: idx, endIdx: batchEndIdx, toolCallCount })
        idx = batchEndIdx + 1
        continue
      }
    }
    idx += 1
  }

  if (batches.length < minBatches) return null

  let keepFromIdx = pricedNodes.length
  if (retainTokens > 0) {
    let accumulated = 0
    for (let nodeIdx = pricedNodes.length - 1; nodeIdx >= 0; nodeIdx -= 1) {
      // oxlint-disable-next-line typescript/no-non-null-assertion
      accumulated += pricedNodes[nodeIdx]!.tokens
      keepFromIdx = nodeIdx
      if (accumulated >= retainTokens) break
    }
  }

  let foldBatchEnd = batches.length - retainRecentSteps - 1
  while (foldBatchEnd >= 0) {
    // oxlint-disable-next-line typescript/no-non-null-assertion
    if (batches[foldBatchEnd]!.endIdx < keepFromIdx) break
    foldBatchEnd -= 1
  }
  if (foldBatchEnd < 0) return null

  // oxlint-disable-next-line typescript/no-non-null-assertion
  const lastFoldedBatch = batches[foldBatchEnd]!
  const start = span.start
  // oxlint-disable-next-line typescript/no-non-null-assertion
  const end = surfaceNodes[lastFoldedBatch.endIdx]!
  if (!toolPairingBalancedBefore(session, start) || !toolPairingBalancedAfter(session, end)) {
    return null
  }

  let estimatedTokens = 0
  for (let nodeIdx = span.startIdx; nodeIdx <= lastFoldedBatch.endIdx; nodeIdx += 1) {
    // oxlint-disable-next-line typescript/no-non-null-assertion
    estimatedTokens += pricedNodes[nodeIdx]!.tokens
  }
  if (estimatedTokens < minSpanTokens) return null

  let foldedToolCalls = 0
  for (let b = 0; b <= foldBatchEnd; b += 1) {
    // oxlint-disable-next-line typescript/no-non-null-assertion
    foldedToolCalls += batches[b]!.toolCallCount
  }

  return {
    mode: span.hasCheckpoint ? 'deep' : 'granular',
    start,
    end,
    estimatedTokens,
    toolCallCount: foldedToolCalls,
    spanCount: 1,
  }
}
