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
  /** Pre-computed subtask spans from {@link detectSubtaskSpans} to avoid rescanning the surface. */
  readonly spans?: readonly SubtaskSpan[]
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
  /** Pre-computed subtask spans from {@link detectSubtaskSpans} to avoid rescanning the surface. */
  readonly spans?: readonly SubtaskSpan[]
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

function readSurfaceEvent(session: Session, seq: SessionSeq): SessionEvent | undefined {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  return session.eventAt(seq)
}

/** Explicit whitelist of user-authored / user-scheduled turn origins that start a new subtask span. */
const SUBTASK_START_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'user',
  'user-question-reply',
  'im',
  'agent-message',
  'team-message',
  'avenlo-pet',
  'avenlo-voice',
  'goal',
  'schedule',
  'webhook',
])

function countToolCallsInEvent(event: SessionEvent): number {
  if (event.type !== 'assistant/message') return 0
  let count = 0
  for (const block of event.data.message.content) {
    if (block.type === 'tool-call') count += 1
  }
  return count
}

function computeKeepFromIdx(
  pricedNodes: TokenMeasurement['nodes'],
  retainTokens: number,
): number {
  let keepFromIdx = pricedNodes.length
  if (retainTokens <= 0) return keepFromIdx
  let accumulated = 0
  for (let idx = pricedNodes.length - 1; idx >= 0; idx -= 1) {
    const node = pricedNodes[idx]
    if (node === undefined) continue
    accumulated += node.tokens
    keepFromIdx = idx
    if (accumulated >= retainTokens) break
  }
  return keepFromIdx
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
  const nodeCount = pricedNodes.length
  if (nodeCount === 0) return []

  const surfaceNodes = session.surface.nodes
  if (surfaceNodes.length !== nodeCount) {
    throw /* plain-error: surface/measurement mismatch guard matching selectCompactableRange. */ new Error(
      'compaction: token-meter surface does not match the current session surface',
    )
  }
  for (let index = 0; index < nodeCount; index += 1) {
    if (surfaceNodes[index] !== pricedNodes[index]?.seq) {
      throw /* plain-error: surface/measurement mismatch guard matching selectCompactableRange. */ new Error(
        'compaction: token-meter surface does not match the current session surface',
      )
    }
  }

  const headSeq = surfaceNodes[0]
  if (headSeq === undefined) return []
  const headEvent = readSurfaceEvent(session, headSeq)
  const firstIdx = headEvent?.type === 'system/message' ? 1 : 0
  if (firstIdx >= nodeCount) return []

  const spans: SubtaskSpan[] = []
  let spanStartIdx = firstIdx
  let spanStartedByBoundary = false
  let spanHasNonTransient = false
  let spanTokens = 0
  let spanToolCalls = 0
  let spanHasCheckpoint = false

  const flushSpan = (endIdx: number, isFinal: boolean): void => {
    if (endIdx < spanStartIdx || (!spanStartedByBoundary && !spanHasNonTransient)) return
    const start = surfaceNodes[spanStartIdx]
    const end = surfaceNodes[endIdx]
    if (start === undefined || end === undefined) return
    const balanced = toolPairingBalancedBefore(session, start) && toolPairingBalancedAfter(session, end)
    spans.push({
      index: spans.length,
      startIdx: spanStartIdx,
      endIdx,
      start,
      end,
      nodeCount: endIdx - spanStartIdx + 1,
      tokens: spanTokens,
      toolCallCount: spanToolCalls,
      hasCheckpoint: spanHasCheckpoint,
      completed: !isFinal && balanced,
    })
  }

  for (let idx = firstIdx; idx < nodeCount; idx += 1) {
    const seq = surfaceNodes[idx]
    const pricedNode = pricedNodes[idx]
    if (seq === undefined || pricedNode === undefined) continue
    const event = idx === 0 ? headEvent : readSurfaceEvent(session, seq)

    let isCheckpoint = false
    let isSpanStart = false
    let isTransientUser = false
    let toolCalls = 0
    if (event !== undefined) {
      if (event.type === 'user/message') {
        const source: { readonly kind: string } = event.data.source
        isCheckpoint = source.kind === 'compact-checkpoint'
        isSpanStart = isCheckpoint || SUBTASK_START_SOURCE_KINDS.has(source.kind)
        isTransientUser = !isSpanStart
      } else if (event.type === 'assistant/message') {
        toolCalls = countToolCallsInEvent(event)
      }
    }

    if (isSpanStart) {
      if (idx > spanStartIdx) {
        flushSpan(idx - 1, false)
      }
      spanStartIdx = idx
      spanStartedByBoundary = true
      spanHasNonTransient = true
      spanTokens = 0
      spanToolCalls = 0
      spanHasCheckpoint = false
    } else if (!spanStartedByBoundary && !spanHasNonTransient && !isTransientUser) {
      spanHasNonTransient = true
    }

    spanTokens += pricedNode.tokens
    spanToolCalls += toolCalls
    if (isCheckpoint) {
      spanHasCheckpoint = true
    }
  }

  flushSpan(nodeCount - 1, true)
  return spans
}

interface EligibleRun {
  first: SubtaskSpan
  last: SubtaskSpan
  spanCount: number
  tokens: number
  toolCallCount: number
  checkpointCount: number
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
  const spans = options.spans ?? detectSubtaskSpans(session, measurement)
  if (spans.length < 2) return null

  const minSpanTokens = Math.max(1, Math.trunc(options.minSpanTokens ?? DEFAULT_PROACTIVE_FOLD_CONFIG.minSpanTokens))
  const minToolCalls = Math.max(0, Math.trunc(options.minToolCalls ?? DEFAULT_PROACTIVE_FOLD_CONFIG.minToolCalls))
  const retainRecentSubtasks = Math.max(1, Math.trunc(options.retainRecentSubtasks ?? DEFAULT_PROACTIVE_FOLD_CONFIG.retainRecentSubtasks))
  const retainTokens = Math.max(0, Math.trunc(options.retainTokens))

  const keepFromIdx = computeKeepFromIdx(measurement.nodes, retainTokens)
  const maxCandidateIndex = spans.length - retainRecentSubtasks - 1
  if (maxCandidateIndex < 0) return null

  const meetsGranularThreshold = (span: SubtaskSpan): boolean => (
    !span.hasCheckpoint
    && ((span.tokens >= minSpanTokens && span.toolCallCount >= minToolCalls)
      || span.tokens >= minSpanTokens * 2)
  )

  const granularOnly = options.preferredMode === 'granular'
  let firstGranularPick: SubtaskSpan | undefined
  const runs: EligibleRun[] = []
  let activeRun: EligibleRun | undefined

  for (const span of spans) {
    if (!span.completed || span.index > maxCandidateIndex || span.endIdx >= keepFromIdx) {
      continue
    }
    if (firstGranularPick === undefined && meetsGranularThreshold(span)) {
      firstGranularPick = span
      if (granularOnly) {
        return {
          mode: 'granular',
          start: span.start,
          end: span.end,
          estimatedTokens: span.tokens,
          toolCallCount: span.toolCallCount,
          spanCount: 1,
        }
      }
    }
    if (granularOnly) continue

    if (activeRun !== undefined && activeRun.last.index === span.index - 1) {
      activeRun.last = span
      activeRun.spanCount += 1
      activeRun.tokens += span.tokens
      activeRun.toolCallCount += span.toolCallCount
      if (span.hasCheckpoint) activeRun.checkpointCount += 1
    } else {
      activeRun = {
        first: span,
        last: span,
        spanCount: 1,
        tokens: span.tokens,
        toolCallCount: span.toolCallCount,
        checkpointCount: span.hasCheckpoint ? 1 : 0,
      }
      runs.push(activeRun)
    }
  }

  if (granularOnly || runs.length === 0) return null

  const buildDeepSelection = (run: EligibleRun): ProactiveFoldSelection | null => {
    if (!toolPairingBalancedBefore(session, run.first.start) || !toolPairingBalancedAfter(session, run.last.end)) {
      return null
    }
    if (run.tokens < minSpanTokens) return null
    if (
      run.spanCount === 1
      && !run.first.hasCheckpoint
      && run.toolCallCount < minToolCalls
      && run.tokens < minSpanTokens * 2
    ) {
      return null
    }
    return {
      mode: 'deep',
      start: run.first.start,
      end: run.last.end,
      estimatedTokens: run.tokens,
      toolCallCount: run.toolCallCount,
      spanCount: run.spanCount,
    }
  }

  if (options.preferredMode === 'deep') {
    for (const run of runs) {
      const deep = buildDeepSelection(run)
      if (deep !== null) return deep
    }
    return null
  }

  for (const run of runs) {
    if (run.spanCount < 2) continue
    if (run.first.hasCheckpoint || run.checkpointCount >= 2) {
      const deep = buildDeepSelection(run)
      if (deep !== null) return deep
    }
  }

  if (firstGranularPick !== undefined) {
    return {
      mode: 'granular',
      start: firstGranularPick.start,
      end: firstGranularPick.end,
      estimatedTokens: firstGranularPick.tokens,
      toolCallCount: firstGranularPick.toolCallCount,
      spanCount: 1,
    }
  }

  for (const run of runs) {
    if (run.spanCount < 2) continue
    if ((run.tokens >= minSpanTokens && run.toolCallCount >= minToolCalls) || run.tokens >= minSpanTokens * 2) {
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
  const spans = options.spans ?? detectSubtaskSpans(session, measurement)
  if (spans.length === 0) return null

  const span = spans.at(-1)
  if (span === undefined) return null
  const minSpanTokens = Math.max(1, Math.trunc(options.minSpanTokens ?? DEFAULT_PROACTIVE_FOLD_CONFIG.minSpanTokens))
  const retainRecentSteps = Math.max(1, Math.trunc(options.retainRecentSteps ?? 3))
  const minBatches = Math.max(retainRecentSteps + 1, Math.trunc(options.minBatches ?? 6))
  const retainTokens = Math.max(0, Math.trunc(options.retainTokens ?? 0))

  if (span.toolCallCount < minBatches || span.tokens < minSpanTokens) return null

  const surfaceNodes = session.surface.nodes
  const pricedNodes = measurement.nodes
  const batches: { readonly endIdx: number; readonly cumulativeToolCalls: number }[] = []

  let idx = span.startIdx
  let cumulativeToolCalls = 0
  while (idx <= span.endIdx) {
    const seq = surfaceNodes[idx]
    if (seq === undefined) break
    const event = readSurfaceEvent(session, seq)
    const toolCallCount = event === undefined ? 0 : countToolCallsInEvent(event)
    if (toolCallCount > 0 && toolPairingBalancedBefore(session, seq)) {
      let batchEndIdx = -1
      for (let j = idx; j <= span.endIdx; j += 1) {
        const candidateSeq = surfaceNodes[j]
        if (candidateSeq !== undefined && toolPairingBalancedAfter(session, candidateSeq)) {
          batchEndIdx = j
          break
        }
      }
      if (batchEndIdx !== -1) {
        cumulativeToolCalls += toolCallCount
        batches.push({ endIdx: batchEndIdx, cumulativeToolCalls })
        idx = batchEndIdx + 1
        continue
      }
    }
    idx += 1
  }

  if (batches.length < minBatches) return null

  const keepFromIdx = computeKeepFromIdx(pricedNodes, retainTokens)

  let foldBatchEnd = batches.length - retainRecentSteps - 1
  while (foldBatchEnd >= 0) {
    const batch = batches[foldBatchEnd]
    if (batch !== undefined && batch.endIdx < keepFromIdx) break
    foldBatchEnd -= 1
  }
  if (foldBatchEnd < 0) return null

  const lastFoldedBatch = batches[foldBatchEnd]
  if (lastFoldedBatch === undefined) return null
  const start = span.start
  const end = surfaceNodes[lastFoldedBatch.endIdx]
  if (end === undefined) return null
  if (!toolPairingBalancedBefore(session, start) || !toolPairingBalancedAfter(session, end)) {
    return null
  }

  let estimatedTokens = 0
  for (let nodeIdx = span.startIdx; nodeIdx <= lastFoldedBatch.endIdx; nodeIdx += 1) {
    const node = pricedNodes[nodeIdx]
    if (node === undefined) return null
    estimatedTokens += node.tokens
  }
  if (estimatedTokens < minSpanTokens) return null

  return {
    mode: span.hasCheckpoint ? 'deep' : 'granular',
    start,
    end,
    estimatedTokens,
    toolCallCount: lastFoldedBatch.cumulativeToolCalls,
    spanCount: 1,
  }
}
