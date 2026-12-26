/**
 * Surface retention selection and the shared log-recorded compaction
 * transaction for automatic open-turn and manual idle-session compaction.
 *
 * Preserves 100% of upstream 0.4 compaction mechanics while enforcing:
 * - Contract 1: `buildSummarizationInput` strictly preserves `runtime-context`
 *   and `avenlo-memory` nodes in exact original order (KV-Cache conservation).
 * - Contract 2: AgentFold mutex sets `quoteTokens = 0` when `foldMode` is active.
 * - Contract 3: `PreCompactionCache` consumes ONLY bare summary text and ALWAYS
 *   re-runs `frameSummary` and `checkpointLimitTokens` validation on hit.
 * - Contract 4: Independent hard quotas on summary+anchors and `<recent-messages>`.
 *
 * @module @deepseek-ai/dsh-compaction-basic/region
 */

import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CompactionId } from '@deepseek-ai/dsh-compaction/types'
import {
  ManualCompactionError,
  compactCheckpointSource,
  isCompactCheckpointSource,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from '@deepseek-ai/dsh-compaction'
import type { CompactionResult } from '@deepseek-ai/dsh-compaction'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError, createUserMessage, errorChain, freezeMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, Message, ToolResultMessage, UserMessage } from '@deepseek-ai/dsh-llm'
import type { TokenMeasurement, TokenMeter, TokenSurfaceNode } from '@deepseek-ai/dsh-token-meter'
import { estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
import { SessionSeq, type EpochHeader, type Session, type SessionEvent, type SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CompactionFoldMode } from './agent-fold.ts'
import { fromCachedBareSummary, type CachedBareSummary } from './precompact.ts'
import { recentMessages } from './recent-messages.ts'
import type { FileText } from './recent-messages.ts'
import { frameSummary, OMISSION_NOTE, OMISSION_NOTE_TOKENS, SummaryTooLargeError } from './summarizer.ts'
import type { SummarizationInput, SummaryResult } from './summarizer.ts'
import type { ToolResultLimits } from './types.ts'

/** Parameters identifying one pre-compaction lookup across all Contract 3 key dimensions. */
export interface PreCompactionLookup {
  readonly start: SessionSeq
  readonly end: SessionSeq
  readonly shadowedSeqs: readonly SessionSeq[]
  readonly omittedSeqs: readonly SessionSeq[]
  readonly toolResultLimits: ToolResultLimits | undefined
  readonly quoteTokens: number
  readonly checkpointLimitTokens: number | undefined
  readonly foldMode: CompactionFoldMode | undefined
  readonly focusInstruction: string | undefined
}

interface RegionDependencies {
  readonly meter: TokenMeter
  readonly fileText: FileText
  summarize(input: SummarizationInput, agent: Agent, signal?: AbortSignal): Promise<SummaryResult>
  recover(error: unknown, agent: Agent, sourceEventSeqs: readonly SessionSeq[], signal?: AbortSignal): boolean
  /** Cut the middle of one tool result's text; `null` when it is within `limits` or no pruner is installed. */
  shorten(content: readonly ContentBlock[], limits: ToolResultLimits): ContentBlock[] | null
  /** Optional Contract 3 cache lookup returning ONLY a bare summary string + audit metadata. */
  consumePreCompaction?(
    session: Session,
    lookup: PreCompactionLookup,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<CachedBareSummary | null>
}

/** One validated inclusive span of current surface positions. */
interface SurfaceSelection {
  readonly start: SessionSeq
  readonly end: SessionSeq
  readonly startIdx: number
  readonly endIdx: number
  readonly shadowedSeqs: readonly SessionSeq[]
}

/** Revision-stamped token measurement captured at one session log and surface state. */
export interface MeasuredSurfaceSnapshot {
  /** Unified token measurement priced at the captured revisions. */
  readonly measurement: TokenMeasurement
  /** Session log offset (`session.seq`) when the measurement was captured. */
  readonly seq: SessionLogOffset
  /** Surface replace generation when the measurement was captured. */
  readonly replaceGeneration: number
  /** Surface content generation when the measurement was captured. */
  readonly contentGeneration: number
  /** Request header override used for pricing, or `undefined` when priced against `session.requestHeader()`. */
  readonly requestHeader: EpochHeader | undefined
}

/**
 * Pair a token measurement with the session's current log and surface revisions.
 * @param session - Session whose current revisions are stamped onto the snapshot.
 * @param measurement - Unified token measurement captured for `session`.
 * @param requestHeader - Optional effective request header override used to price `measurement`.
 * @returns Revision-stamped snapshot safe for unchanged-revision reuse.
 */
export function captureSurfaceMeasurement(
  session: Session,
  measurement: TokenMeasurement,
  requestHeader?: EpochHeader,
): MeasuredSurfaceSnapshot {
  return {
    measurement,
    seq: session.seq,
    replaceGeneration: session.surface.replaceGeneration,
    contentGeneration: session.surface.contentGeneration,
    requestHeader,
  }
}

/** Whether a captured measurement still matches the session's current log, surface revisions, and request header. */
function isSnapshotFresh(
  session: Session,
  snapshot: MeasuredSurfaceSnapshot | undefined,
  requestHeader?: EpochHeader,
): snapshot is MeasuredSurfaceSnapshot {
  return snapshot !== undefined
    && snapshot.seq === session.seq
    && snapshot.measurement.logRevision === session.seq
    && snapshot.replaceGeneration === session.surface.replaceGeneration
    && snapshot.contentGeneration === session.surface.contentGeneration
    && snapshot.requestHeader === requestHeader
}

/**
 * Reuse a revision-checked measurement when the session has not mutated and
 * the request header matches, otherwise measure fresh through `meter`.
 * @param meter - Singleton conversation token meter.
 * @param session - Session to measure.
 * @param cached - Prior revision-stamped measurement captured for the same request header, if any.
 * @param requestHeader - Optional effective request header overriding the latest logged envelope.
 * @returns Fresh or reused revision-stamped measurement snapshot.
 */
export function measureAtCurrentRevision(
  meter: TokenMeter,
  session: Session,
  cached: MeasuredSurfaceSnapshot | undefined,
  requestHeader?: EpochHeader,
): MeasuredSurfaceSnapshot {
  if (isSnapshotFresh(session, cached, requestHeader)) return cached
  const measurement = requestHeader === undefined
    ? meter.measure(session)
    : meter.measure(session, requestHeader)
  return captureSurfaceMeasurement(session, measurement, requestHeader)
}

/** Compare two seq spans element-by-element without allocating copies. */
function sameSeqs(left: readonly SessionSeq[], right: readonly SessionSeq[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

/** Compare priced node slices at `leftOffset` without cloning or deep-equality overhead. */
function samePricedNodeSlice(
  left: readonly TokenSurfaceNode[],
  leftOffset: number,
  right: readonly TokenSurfaceNode[],
): boolean {
  if (leftOffset + right.length > left.length) return false
  for (let i = 0; i < right.length; i += 1) {
    const a = left[leftOffset + i]
    const b = right[i]
    if (a === undefined || b === undefined) return false
    if (a.seq !== b.seq || a.tokens !== b.tokens || a.heuristicTokens !== b.heuristicTokens) {
      return false
    }
  }
  return true
}

/** Compare two complete priced node arrays for exact length and element equality. */
function samePricedNodes(
  left: readonly TokenSurfaceNode[],
  right: readonly TokenSurfaceNode[],
): boolean {
  return left.length === right.length && samePricedNodeSlice(left, 0, right)
}

/** A selection with its priced snapshot and the replay input built from it. */
interface PreparedCompaction extends SurfaceSelection {
  readonly measurement: TokenMeasurement
  readonly selectedNodes: TokenMeasurement['nodes']
  readonly shadowedTokenCount: number
  /** Route-priced total of the selected span; the shrink comparison's unit. */
  readonly shadowedRouteTokenCount: number
  /** Selected nodes left out of the summary request; the replacement still covers them. */
  readonly omittedSeqs: readonly SessionSeq[]
  /** Budgets under which at least one tool result in `input` was cut. */
  readonly toolResultLimits?: ToolResultLimits
  /** Selected nodes the summary request carries, in surface order. */
  readonly inputSeqs: readonly SessionSeq[]
  /** Price of each selected node as the request carries it; a cut tool result costs less than its node. */
  readonly nodeTokens: readonly number[]
  /** Tool schemas and system head, which every request of this compaction carries. */
  readonly fixedTokens: number
  /** The meter's request total over the heuristic size of tools and surface, at least `1`; fixed by the first request. */
  readonly inputScale: number
  /** Session revisions captured when `input` was built, for zero-rework `<recent-messages>` reuse. */
  readonly preparedSeq: SessionLogOffset
  readonly preparedReplaceGeneration: number
  readonly preparedContentGeneration: number
  /** Full unshortened derived messages for `shadowedSeqs` when no nodes were omitted or shortened. */
  readonly replayMessages?: readonly Message[]
  readonly foldMode?: CompactionFoldMode
  readonly focusInstruction?: string
  readonly input: SummarizationInput
}

type SummarizedCompaction = PreparedCompaction & SummaryResult & {
  readonly checkpointMessage: UserMessage
}

/** Options governing ownership, stability, quoting, and folding for one compaction transaction. */
export interface CompactionTransactionOptions {
  /** `current-turn` derives a numbered owner; `null` writes a standalone bracket. */
  readonly owner: 'current-turn' | null
  /** Surface relationship that must survive asynchronous summarization. */
  readonly stability: 'whole-surface' | 'selected-span'
  /** Optional durability checkpoint after a successfully closed bracket. */
  readonly flush?: () => Promise<void>
  /** Manual command that initiated this transaction, when present. */
  readonly sourceCommandId?: CommandId
  /** Most tokens of recent dialogue the checkpoint may quote; `0` quotes none. */
  readonly quoteTokens: number
  /** Whether that quote precedes the summary instead of following it. */
  readonly quoteBeforeSummary: boolean
  /** Whether that quote records tool calls whose result is an error. */
  readonly includeFailedToolCalls: boolean
  /** Checkpoint price at which the next request reaches the pressure threshold, when one applies. */
  readonly checkpointLimitTokens?: number
  /** Most times one summary step may drop its oldest messages after an input rejection; `0` never drops. */
  readonly maxSummaryOmissions: number
  /** Budgets for long tool arguments and results in the quote, and for the one resend that cuts long tool results in the request. */
  readonly toolResultLimits: ToolResultLimits
  /** Optional AgentFold granularity mode (`'granular'` or `'deep'`); forces `quoteTokens = 0` mutex. */
  readonly foldMode?: CompactionFoldMode
  /** Optional user-supplied focus directive prioritizing retained facts in manual compaction. */
  readonly focusInstruction?: string
  /** Optional revision-checked measurement captured immediately before this transaction began. */
  readonly initialMeasurement?: MeasuredSurfaceSnapshot
}

interface CompactionEntryState {
  readonly openTurn: number | null
  readonly unmatchedCompactionStart: SessionEvent<'compaction/start'> | undefined
  readonly latestEndSeedSeq: SessionSeq | undefined
}

/**
 * Rejects a summary whose replacement boundaries are no longer the ones it was
 * built from, distinguished from summarizer and shrink failures so a manual
 * caller can report the two causes differently.
 */
class SurfaceChangedError extends Error {}

/** Fresh surface selection and measurement confirmed by one stability check. */
interface VerifiedSurfaceState {
  readonly selection: SurfaceSelection
  readonly snapshot: MeasuredSurfaceSnapshot
}

/** Whether the summary may still replace the span it was built from. */
type StabilityCheck = (
  dependencies: RegionDependencies,
  session: Session,
  prepared: PreparedCompaction,
) => VerifiedSurfaceState

/** Failure captured after `compaction/start` has committed. */
interface TransactionFailure {
  readonly error: unknown
  readonly stage: 'summary' | 'commit'
}

/**
 * The `system/message` holding surface node 0, or `undefined` when another
 * message-producing event starts the surface.
 * @param session - session supplying the log behind the current surface.
 * @param headSeq - seq at surface node 0 of a non-empty surface.
 * @returns the system head event, or `undefined` without one.
 */
function systemHead(session: Session, headSeq: SessionSeq): SessionEvent<'system/message'> | undefined {
  const head = surfaceEvent(session, headSeq)
  return head.type === 'system/message' ? head : undefined
}

/** The log event behind one current surface node. */
function surfaceEvent(session: Session, seq: SessionSeq): SessionEvent {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  const event = session.eventAt(seq)
  if (event === undefined) {
    throw /* plain-error: surface node seq invariant violation. */ new Error(`compaction: missing event at seq ${seq}`)
  }
  return event
}

/**
 * Whether the event is an assistant message the model request carries. A step
 * that stops at its output cap before any content leaves one the request omits;
 * that message answers no input and reads no tool result.
 */
function isAssistantReply(session: Session, event: SessionEvent): boolean {
  return event.type === 'assistant/message' && session.deriveEventMessage(event) !== null
}

/**
 * Index of the assistant message whose tool results no later assistant message
 * has read, or `undefined` when the surface does not end in such a step. A step
 * with a tool call still lacking its result does not count.
 */
function unreadStepIndex(session: Session, surfaceNodes: readonly SessionSeq[]): number | undefined {
  let resultIdx = -1
  for (let i = surfaceNodes.length - 1; i >= 0; i -= 1) {
    const seq = surfaceNodes[i]
    if (seq === undefined) continue
    const event = surfaceEvent(session, seq)
    if (resultIdx < 0 && event.type === 'tool/result') {
      resultIdx = i
      continue
    }
    if (isAssistantReply(session, event)) {
      if (resultIdx < 0) return undefined
      const resultSeq = surfaceNodes[resultIdx]
      return resultSeq !== undefined && toolPairingBalancedAfter(session, resultSeq) ? i : undefined
    }
  }
  return undefined
}

/**
 * Resolve the answered history: the range from the first non-system surface
 * node through the last assistant message and its tool results, never
 * splitting an assistant tool-call/result pair. Later nodes are input no
 * response has answered yet and stay behind the checkpoint; an assistant
 * message the model request omits is no response. With `keepUnread`,
 * tool results that no assistant message has followed stay behind it too,
 * together with the assistant message that called them: the range ends at the
 * node before that message, or, when that node is a compaction checkpoint, at
 * the last assistant message or tool result before it. A positive
 * `retainTokens` keeps the newest surface nodes, whole, until their route
 * price reaches it; when those reach past the unread results, the range ends
 * at the last assistant message or tool result before them. A
 * `system/message` at surface node 0 is never inside the range; without one
 * the range starts at node 0.
 * @param session - session supplying authoritative current surface positions.
 * @param measurement - unified pressure and surface measurement from the conversation meter.
 * @param retainTokens - route-priced tokens of the newest nodes to keep as messages; `0` keeps none.
 * @param keepUnread - whether tool results no assistant message has followed stay behind the range.
 * @returns the inclusive positional seq range to compact with its route-priced
 *   tokens, or `null` when the surface holds no answered history.
 */
export function selectCompactableRange(
  session: Session,
  measurement: TokenMeasurement,
  retainTokens: number,
  keepUnread: boolean,
): { start: SessionSeq; end: SessionSeq; tokens: number } | null {
  const pricedNodes = measurement.nodes
  if (pricedNodes.length === 0) return null

  const surfaceNodes = session.surface.nodes
  if (surfaceNodes.length !== pricedNodes.length
    || surfaceNodes.some((seq, index) => seq !== pricedNodes[index]?.seq)) {
    throw new Error('compaction: token-meter surface does not match the current session surface')
  }
  const firstSurfaceSeq = surfaceNodes[0]
  if (firstSurfaceSeq === undefined) return null
  const firstIdx = systemHead(session, firstSurfaceSeq) === undefined ? 0 : 1

  const unreadIdx = keepUnread ? unreadStepIndex(session, surfaceNodes) : undefined
  let keepFromIdx = surfaceNodes.length
  let retained = 0
  while (keepFromIdx > firstIdx && (keepFromIdx > (unreadIdx ?? surfaceNodes.length) || retained < retainTokens)) {
    keepFromIdx -= 1
    retained += pricedNodes[keepFromIdx]?.tokens ?? 0
  }
  while (keepFromIdx > firstIdx) {
    const seq = surfaceNodes[keepFromIdx - 1]
    if (seq === undefined) break
    const event = surfaceEvent(session, seq)
    // The unread step's assistant message has answered the node before it, whatever its
    // type. A checkpoint there holds nothing a new summary could add to.
    const answered = isAssistantReply(session, event) || event.type === 'tool/result'
      || (keepFromIdx === unreadIdx && !(event.type === 'user/message' && isCompactCheckpointSource(event.data.source)))
    if (answered && toolPairingBalancedAfter(session, seq)) break
    keepFromIdx -= 1
  }
  if (keepFromIdx <= firstIdx) return null

  const first = surfaceNodes[firstIdx]
  const cutoff = surfaceNodes[keepFromIdx - 1]
  if (first === undefined || cutoff === undefined) return null
  let tokens = 0
  for (let i = firstIdx; i < keepFromIdx; i += 1) {
    const node = pricedNodes[i]
    if (node !== undefined) tokens += node.tokens
  }
  return { start: first, end: cutoff, tokens }
}

/**
 * Run the single compaction transaction over one selected positional span.
 * Selection and validation are read-only. Idle/log validation and
 * `compaction/start` are synchronously adjacent, so the durable opening marker is
 * the compaction lock before summarization yields. Every later failure makes
 * exactly one `compaction/end` attempt; a failed close deliberately leaves the
 * unmatched start detectable.
 * @param dependencies - conversation meter and dynamically dispatched summarizer hook.
 * @param session - session whose surface is mutated.
 * @param start - inclusive first surface-node seq.
 * @param end - inclusive last surface-node seq.
 * @param agent - agent used by the summarizer.
 * @param options - bracket owner, stability rule, and optional durability checkpoint.
 * @param signal - optional summarization cancellation signal.
 * @returns the successful durable compaction result.
 */
export async function compactSurfaceRegion(
  dependencies: RegionDependencies,
  session: Session,
  start: SessionSeq,
  end: SessionSeq,
  agent: Agent,
  options: CompactionTransactionOptions,
  signal?: AbortSignal,
): Promise<CompactionResult> {
  if (options.owner === null) signal?.throwIfAborted()
  const selection = validateSurfaceRegion(session, start, end)
  const entryState = inspectCompactionEntryState(session)
  assertCompactionInactive(
    entryState.unmatchedCompactionStart,
    entryState.latestEndSeedSeq,
    'compaction',
  )

  let owner: number | null
  if (options.owner === null) {
    if (entryState.openTurn !== null) {
      throw new ManualCompactionError('busy', 'manual compaction: the session already has an open turn')
    }
    owner = null
  } else {
    if (entryState.openTurn === null) {
      throw new Error('compactRegion: no open turn — automatic compaction events must be enclosed in a turn')
    }
    owner = entryState.openTurn
  }

  const compactionId = brandString<CompactionId>(randomUUID())
  const lifecycle = {
    compactionId,
    ...options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId },
    turn: owner,
  }
  const preStartHeader = options.initialMeasurement?.requestHeader
  const preStartSnapshot = options.initialMeasurement !== undefined
    && (preStartHeader === undefined || preStartHeader === session.requestHeader())
    && isSnapshotFresh(session, options.initialMeasurement, preStartHeader)
    ? options.initialMeasurement
    : undefined
  const preStartSeq = session.seq
  const preStartReplaceGen = session.surface.replaceGeneration
  const preStartContentGen = session.surface.contentGeneration
  const startEvent = session.append('compaction/start', lifecycle)
  const initialMeasurement = preStartSnapshot !== undefined
    && session.seq === preStartSeq + 1
    && session.surface.replaceGeneration === preStartReplaceGen
    && session.surface.contentGeneration === preStartContentGen
    ? preStartSnapshot
    : undefined
  const assertStable: StabilityCheck = options.stability === 'whole-surface'
    ? assertWholeSurfaceUnchanged
    : assertSelectedSpanStable
  let failure: TransactionFailure | undefined
  let flushFailure: unknown
  let result: CompactionResult | undefined
  let closed = false
  let closing = false
  let stage: TransactionFailure['stage'] = 'summary'

  try {
    const prepared = prepareCompaction(
      dependencies,
      session,
      selection,
      {
        ...(options.foldMode === undefined ? {} : { foldMode: options.foldMode }),
        ...(options.focusInstruction === undefined ? {} : { focusInstruction: options.focusInstruction }),
      },
      initialMeasurement,
    )
    const summarized = await summarizeCompaction(
      dependencies,
      prepared,
      agent,
      compactionId,
      options,
      assertStable,
      signal,
    )
    if (options.owner === null) signal?.throwIfAborted()
    assertStable(dependencies, session, summarized)
    stage = 'commit'
    const pending = commitCompactionBody(session, startEvent, summarized)
    closing = true
    const endEvent = session.append('compaction/end', lifecycle)
    closed = true
    result = completeCompaction(pending, endEvent)
  } catch (error: unknown) {
    failure = { error, stage: closing ? 'commit' : stage }
    if (!closing) {
      closing = true
      try {
        session.append('compaction/end', { ...lifecycle, error: errorChain(error) })
        closed = true
      } catch (closeError: unknown) {
        failure = { error: closeError, stage: 'commit' }
      }
    }
  }

  if (closed && options.flush !== undefined) {
    try {
      await options.flush()
    } catch (error: unknown) {
      flushFailure = error
    }
  }

  if (options.owner === null) signal?.throwIfAborted()
  if (failure !== undefined) {
    if (options.owner === null) throwManualFailure(failure)
    throw failure.error
  }
  if (flushFailure !== undefined) {
    throw new ManualCompactionError(
      'persistence',
      'manual compaction durability checkpoint failed',
      { cause: flushFailure },
    )
  }
  /* v8 ignore next -- every path without a result records and throws a failure above. */
  if (result === undefined) throw new Error('compaction committed without a result')
  return result
}

/** Classify one closed manual attempt without weakening cancellation precedence. */
function throwManualFailure(failure: TransactionFailure): never {
  if (failure.stage === 'commit') {
    throw new ManualCompactionError(
      'commit',
      'manual compaction did not commit cleanly',
      { cause: failure.error },
    )
  }
  if (failure.error instanceof SurfaceChangedError) {
    throw new ManualCompactionError(
      'changed',
      'the compacted history changed during manual compaction',
      { cause: failure.error },
    )
  }
  throw new ManualCompactionError(
    'summary',
    'manual compaction could not produce a smaller summary',
    { cause: failure.error },
  )
}

/**
 * Reject a durable unmatched compaction marker unless a later constructor-seed
 * boundary proves that its owner belongs to an earlier session lifecycle.
 * @param unmatchedCompactionStart - latest unmatched opening marker, if any.
 * @param latestEndSeedSeq - newest constructor-seed boundary, if any.
 * @param stage - operation label included in the busy diagnostic.
 */
function assertCompactionInactive(
  unmatchedCompactionStart: SessionEvent<'compaction/start'> | undefined,
  latestEndSeedSeq: SessionSeq | undefined,
  stage: string,
): void {
  if (unmatchedCompactionStart === undefined
    || (latestEndSeedSeq !== undefined
      && latestEndSeedSeq > unmatchedCompactionStart.seq)) return
  throw new ManualCompactionError(
    'busy',
    `${stage}: compaction already in progress; the session compaction lock is already active`,
  )
}

/**
 * Recheck the durable compaction lock after an asynchronous policy decision.
 * @param session - session whose latest marker state is inspected.
 * @param stage - operation label included in the busy diagnostic.
 */
export function assertNoActiveCompaction(session: Session, stage: string): void {
  const entryState = inspectCompactionEntryState(session)
  assertCompactionInactive(
    entryState.unmatchedCompactionStart,
    entryState.latestEndSeedSeq,
    stage,
  )
}

/** Validate one requested surface-position span before asynchronous work begins. */
function validateSurfaceRegion(session: Session, start: SessionSeq, end: SessionSeq): SurfaceSelection {
  const nodes = session.surface.nodes
  const startIdx = nodes.indexOf(start)
  const endIdx = nodes.indexOf(end)
  if (startIdx === -1) throw new Error(`compactRegion: start seq ${start} not found in surface`)
  if (endIdx === -1) throw new Error(`compactRegion: end seq ${end} not found in surface`)
  if (startIdx > endIdx) {
    throw new Error(
      `compactRegion: start seq ${start} (position ${startIdx}) is after end seq ${end} (position ${endIdx}) on the surface`,
    )
  }
  const headNodeSeq = nodes[0]
  const startNodeSeq = nodes[startIdx]
  const endNodeSeq = nodes[endIdx]
  if (startIdx === 0 && headNodeSeq !== undefined && systemHead(session, headNodeSeq) !== undefined) {
    throw new Error('compactRegion: the selected range includes the protected initial system message')
  }
  if (startNodeSeq === undefined || !toolPairingBalancedBefore(session, startNodeSeq)) {
    throw new Error(`compactRegion: start seq ${start} is not a balanced boundary (would split a step's tool-call/result pair)`)
  }
  if (endNodeSeq === undefined || !toolPairingBalancedAfter(session, endNodeSeq)) {
    throw new Error(`compactRegion: end seq ${end} is not a balanced boundary (would split a step, or the step is still open)`)
  }

  return { start, end, startIdx, endIdx, shadowedSeqs: nodes.slice(startIdx, endIdx + 1) }
}

/** Snapshot pricing and replay input for a validated surface range. */
function prepareCompaction(
  dependencies: RegionDependencies,
  session: Session,
  selection: SurfaceSelection,
  previous: Partial<Pick<PreparedCompaction, 'omittedSeqs' | 'toolResultLimits' | 'inputScale' | 'foldMode' | 'focusInstruction'>> = {},
  initialMeasurement?: MeasuredSurfaceSnapshot,
): PreparedCompaction {
  const measurement = initialMeasurement !== undefined
    && (initialMeasurement.requestHeader === undefined
      || initialMeasurement.requestHeader === session.requestHeader())
    ? initialMeasurement.measurement
    : dependencies.meter.measure(session)
  const selectedNodes = measurement.nodes.slice(selection.startIdx, selection.endIdx + 1)
  if (selectedNodes.length !== selection.shadowedSeqs.length
    || selectedNodes.some((node, index) => node.seq !== selection.shadowedSeqs[index])) {
    throw new SurfaceChangedError('compaction: selected surface changed before summarization began')
  }
  const omittedSeqs = previous.omittedSeqs ?? []
  const hasOmissions = omittedSeqs.length > 0
  const omitted = hasOmissions ? new Set(omittedSeqs) : undefined
  const inputSeqs = omitted === undefined
    ? selection.shadowedSeqs
    : selection.shadowedSeqs.filter(seq => !omitted.has(seq))
  const shortened = new Map<SessionSeq, ToolResultMessage>()
  const nodeTokens: number[] = []
  let shadowedTokenCount = 0
  let shadowedRouteTokenCount = 0
  let inputNodeTokens = 0
  for (const node of selectedNodes) {
    shadowedTokenCount += node.heuristicTokens
    shadowedRouteTokenCount += node.tokens
    const isOmitted = omitted?.has(node.seq) === true
    const cut = previous.toolResultLimits === undefined || isOmitted
      ? undefined
      : shortenedResult(dependencies, session, node.seq, previous.toolResultLimits)
    const tokenCost = cut === undefined
      ? node.tokens
      : node.tokens - node.heuristicTokens + dependencies.meter.estimateMessage(cut)
    if (cut !== undefined) shortened.set(node.seq, cut)
    nodeTokens.push(tokenCost)
    if (!isOmitted) inputNodeTokens += tokenCost
  }
  const toolsTokens = estimateToolsTokens(session.requestHeader())
  const head = measurement.nodes[0]
  const fixedTokens = toolsTokens + (head === undefined || systemHead(session, head.seq) === undefined ? 0 : head.tokens)
  const inputScale = previous.inputScale
    ?? Math.max(1, measurement.totalTokens / (toolsTokens + measurement.surfaceTokens))
  const trimmedFocus = previous.focusInstruction?.trim()
  const focusInstruction = trimmedFocus !== undefined && trimmedFocus.length > 0 ? trimmedFocus : undefined
  const replay = buildSummarizationInput(session, inputSeqs, shortened, previous.foldMode, focusInstruction)
  const regionAt = replay.messages[0]?.role === 'system' ? 1 : 0
  const noted = hasOmissions && replay.messages[regionAt]?.role !== 'user'
  return {
    ...selection,
    measurement,
    selectedNodes,
    // The shadow-price protocol prices replacements with the fixed heuristic
    // so the O(1) projection fold stays in agreement with its own appends;
    // retention, range selection, and the shrink comparison read the
    // route-priced `tokens` instead.
    shadowedTokenCount,
    shadowedRouteTokenCount,
    omittedSeqs,
    ...shortened.size === 0 ? {} : { toolResultLimits: previous.toolResultLimits },
    inputSeqs,
    nodeTokens,
    fixedTokens,
    inputScale,
    preparedSeq: session.seq,
    preparedReplaceGeneration: session.surface.replaceGeneration,
    preparedContentGeneration: session.surface.contentGeneration,
    ...(hasOmissions || shortened.size > 0 ? {} : { replayMessages: replay.messages }),
    ...(previous.foldMode === undefined ? {} : { foldMode: previous.foldMode }),
    ...(focusInstruction === undefined ? {} : { focusInstruction }),
    input: {
      ...replay,
      ...noted
        ? { messages: [...replay.messages.slice(0, regionAt), OMISSION_NOTE, ...replay.messages.slice(regionAt)] }
        : {},
      inputTokens: inputTokens({ fixedTokens, inputScale }, inputNodeTokens + (noted ? OMISSION_NOTE_TOKENS : 0)),
    },
  }
}

/** The tool result at `seq` with its text cut to `limits`, or undefined when the node is no tool result or is within them. */
function shortenedResult(
  dependencies: RegionDependencies,
  session: Session,
  seq: SessionSeq,
  limits: ToolResultLimits,
): ToolResultMessage | undefined {
  const event = surfaceEvent(session, seq)
  const message = event.type === 'tool/result' ? session.deriveEventMessage(event) : null
  if (message?.role !== 'tool') return undefined
  const content = dependencies.shorten(message.content, limits)
  return content === null ? undefined : freezeMessage<ToolResultMessage>({ ...message, content })
}

/** Estimated input of a summary request carrying nodes priced `nodeTokens` in total. */
function inputTokens(prepared: Pick<PreparedCompaction, 'fixedTokens' | 'inputScale'>, nodeTokens: number): number {
  return Math.ceil(prepared.inputScale * (prepared.fixedTokens + nodeTokens))
}

/**
 * Input budget for the next request after a failure for lack of space: the
 * budget the summarizer reported, or half of the estimate a provider rejected,
 * which reports none. Undefined for any other failure.
 */
function inputLimit(error: unknown, prepared: PreparedCompaction): number | undefined {
  if (error instanceof SummaryTooLargeError) return error.inputBudgetTokens
  if (error instanceof LlmError && error.code === CONTEXT_WINDOW_EXCEEDED_CODE) {
    return Math.floor(prepared.input.inputTokens / 2)
  }
  return undefined
}

/**
 * The oldest selected nodes to leave out so that the newest ones fit
 * `limitTokens`. The kept part starts anywhere that keeps each tool call with
 * its result. A leading checkpoint always stays, since it stands for
 * everything before it; without one, the fit reserves the price of
 * `OMISSION_NOTE`. Undefined when nothing needs to go or no allowed start
 * fits.
 */
function oldestToOmit(
  session: Session,
  prepared: PreparedCompaction,
  limitTokens: number,
): SessionSeq[] | undefined {
  const nodes = prepared.selectedNodes
  const first = nodes[0]
  if (first === undefined) return undefined
  const lead = isCheckpoint(session, first.seq) ? 1 : 0
  let keptTokens = lead === 0 ? OMISSION_NOTE_TOKENS : (prepared.nodeTokens[0] ?? 0)
  let keepFrom: number | undefined
  for (let index = nodes.length - 1; index >= lead; index -= 1) {
    keptTokens += prepared.nodeTokens[index] ?? 0
    if (inputTokens(prepared, keptTokens) > limitTokens) break
    const prevNode = nodes[index - 1]
    if (index === lead || (prevNode !== undefined && toolPairingBalancedAfter(session, prevNode.seq))) {
      keepFrom = index
    }
  }
  if (keepFrom === undefined || keepFrom === lead) return undefined
  return nodes.slice(lead, keepFrom).map(node => node.seq)
}

function isCheckpoint(session: Session, seq: SessionSeq): boolean {
  const event = surfaceEvent(session, seq)
  return event.type === 'user/message' && isCompactCheckpointSource(event.data.source)
}

/**
 * Prepare the request again without its oldest nodes. Undefined when that
 * drops no more than before.
 */
function withOldestOmitted(
  dependencies: RegionDependencies,
  session: Session,
  prepared: PreparedCompaction,
  limitTokens: number,
  verified?: VerifiedSurfaceState,
): PreparedCompaction | undefined {
  const omittedSeqs = oldestToOmit(session, prepared, limitTokens)
  if (omittedSeqs === undefined || omittedSeqs.length <= prepared.omittedSeqs.length) return undefined
  const fresh = verified !== undefined && isSnapshotFresh(session, verified.snapshot)
  const selection = fresh ? verified.selection : validateSurfaceRegion(session, prepared.start, prepared.end)
  return prepareCompaction(
    dependencies,
    session,
    selection,
    { ...prepared, omittedSeqs },
    fresh ? verified.snapshot : undefined,
  )
}

/**
 * Run the summarizer (or consume a Contract 3 bare cached summary) and ALWAYS frame
 * its replacement checkpoint with independent hard quotas on summary+anchors and
 * `<recent-messages>`, plus `checkpointLimitTokens` validation.
 */
async function summarizeCompaction(
  dependencies: RegionDependencies,
  prepared: PreparedCompaction,
  agent: Agent,
  compactionId: CompactionResult['compactionId'],
  options: CompactionTransactionOptions,
  assertStable: StabilityCheck,
  signal?: AbortSignal,
): Promise<SummarizedCompaction> {
  // Contract 2 mutex: when AgentFold folding is active, quoteTokens MUST be 0 so
  // quoting recent messages never triggers `framedSummaryTokenCount >= shadowedRouteTokenCount`.
  const effectiveQuoteTokens = options.foldMode !== undefined ? 0 : options.quoteTokens

  let summaryResult: SummaryResult | undefined
  if (dependencies.consumePreCompaction !== undefined) {
    signal?.throwIfAborted()
    const cached = await dependencies.consumePreCompaction(
      agent.session,
      {
        start: prepared.start,
        end: prepared.end,
        shadowedSeqs: prepared.shadowedSeqs,
        omittedSeqs: prepared.omittedSeqs,
        toolResultLimits: prepared.toolResultLimits,
        quoteTokens: effectiveQuoteTokens,
        checkpointLimitTokens: options.checkpointLimitTokens,
        foldMode: prepared.foldMode,
        focusInstruction: prepared.focusInstruction,
      },
      agent,
      signal,
    )
    if (cached !== null) {
      summaryResult = fromCachedBareSummary(cached)
    }
  }

  if (summaryResult === undefined) {
    let toolResultLimits: ToolResultLimits | undefined = options.toolResultLimits
    let omissionsLeft = options.maxSummaryOmissions
    for (;;) {
      signal?.throwIfAborted()
      try {
        summaryResult = await dependencies.summarize(prepared.input, agent, signal)
        break
      } catch (error: unknown) {
        if (signal?.aborted === true) throw error
        const verified = assertStable(dependencies, agent.session, prepared)
        if (dependencies.recover(error, agent, prepared.inputSeqs, signal)) {
          prepared = prepareCompaction(dependencies, agent.session,
            validateSurfaceRegion(agent.session, prepared.start, prepared.end), prepared)
          continue
        }
        const limitTokens = inputLimit(error, prepared)
        if (limitTokens === undefined) throw error
        let smaller: PreparedCompaction | undefined
        if (toolResultLimits !== undefined) {
          const fresh = isSnapshotFresh(agent.session, verified.snapshot)
          const selection = fresh
            ? verified.selection
            : validateSurfaceRegion(agent.session, prepared.start, prepared.end)
          const shortened = prepareCompaction(
            dependencies,
            agent.session,
            selection,
            { ...prepared, toolResultLimits },
            fresh ? verified.snapshot : undefined,
          )
          toolResultLimits = undefined
          if (shortened.input.inputTokens < prepared.input.inputTokens) smaller = shortened
        }
        if (smaller === undefined && omissionsLeft > 0) {
          omissionsLeft -= 1
          smaller = withOldestOmitted(dependencies, agent.session, prepared, limitTokens, verified)
        }
        if (smaller === undefined) throw error
        prepared = smaller
      }
    }
  }

  // Contract 3 & Contract 4: ALWAYS re-run frameSummary and checkpointLimitTokens
  // validation (even on cache hit), with independent hard quotas on summary+anchors
  // and `<recent-messages>`.
  const source = compactCheckpointSource(compactionId, options.sourceCommandId)
  const frame = (recent?: string): UserMessage => createUserMessage({
    content: frameSummary(summaryResult.summary, recent, options),
    source,
  })

  // 1. Validate summary+anchors independently before considering `<recent-messages>`.
  const summaryOnlyMessage = frame()
  const summaryOnlyTokenCount = dependencies.meter.estimateMessage(summaryOnlyMessage)
  if (summaryOnlyTokenCount >= prepared.shadowedRouteTokenCount) {
    throw /* plain-error: shrink invariant violation matching upstream check below. */ new Error(
      `summary is not smaller than the shadowed content (${summaryOnlyTokenCount} estimated framed tokens >= ${prepared.shadowedRouteTokenCount})`,
    )
  }

  // 2. Independently price `<recent-messages>` under effectiveQuoteTokens and limitTokens.
  const limitTokens = Math.min(
    prepared.shadowedRouteTokenCount,
    options.checkpointLimitTokens ?? Number.POSITIVE_INFINITY,
  )
  let checkpointMessage = summaryOnlyMessage
  let framedSummaryTokenCount = summaryOnlyTokenCount

  if (effectiveQuoteTokens > 0) {
    const replaced = prepared.replayMessages !== undefined
      && agent.session.seq === prepared.preparedSeq
      && agent.session.surface.replaceGeneration === prepared.preparedReplaceGeneration
      && agent.session.surface.contentGeneration === prepared.preparedContentGeneration
      ? prepared.replayMessages
      : buildSummarizationInput(agent.session, prepared.shadowedSeqs).messages
    const quote = (budgetTokens: number): string | undefined => {
      if (budgetTokens <= 0) return undefined
      return recentMessages(
        replaced,
        budgetTokens,
        message => dependencies.meter.estimateMessage(message),
        dependencies.fileText,
        options.toolResultLimits,
        options.includeFailedToolCalls,
      )
    }
    const recent = quote(effectiveQuoteTokens)
    if (recent !== undefined) {
      const quoted = frame(recent)
      const quotedTokenCount = dependencies.meter.estimateMessage(quoted)
      if (quotedTokenCount < limitTokens) {
        checkpointMessage = quoted
        framedSummaryTokenCount = quotedTokenCount
      } else if (limitTokens > summaryOnlyTokenCount) {
        // A shorter quote may cost half of the room the summary alone leaves below the limit.
        const shorter = quote(Math.floor((limitTokens - summaryOnlyTokenCount) / 2))
        if (shorter !== undefined) {
          const shortened = frame(shorter)
          const shortenedTokenCount = dependencies.meter.estimateMessage(shortened)
          if (shortenedTokenCount < limitTokens) {
            checkpointMessage = shortened
            framedSummaryTokenCount = shortenedTokenCount
          }
        }
      }
    }
  }

  if (framedSummaryTokenCount >= prepared.shadowedRouteTokenCount) {
    throw new Error(
      `summary is not smaller than the shadowed content (${framedSummaryTokenCount} estimated framed tokens >= ${prepared.shadowedRouteTokenCount})`,
    )
  }
  return {
    ...prepared,
    ...summaryResult,
    checkpointMessage,
  }
}

/** Reject a summary prepared against any earlier surface generation. */
function assertWholeSurfaceUnchanged(
  dependencies: RegionDependencies,
  session: Session,
  prepared: PreparedCompaction,
): VerifiedSurfaceState {
  const current = dependencies.meter.measure(session)
  if (!samePricedNodes(current.nodes, prepared.measurement.nodes)) {
    throw new SurfaceChangedError('compaction: session surface changed during summarization')
  }
  return {
    selection: prepared,
    snapshot: captureSurfaceMeasurement(session, current),
  }
}

/**
 * Require only that the selected span remain the same present, contiguous,
 * equally priced, balanced replacement target. Nodes added outside it remain
 * visible and do not invalidate the summary.
 */
function assertSelectedSpanStable(
  dependencies: RegionDependencies,
  session: Session,
  prepared: PreparedCompaction,
): VerifiedSurfaceState {
  let current: SurfaceSelection
  try {
    current = validateSurfaceRegion(session, prepared.start, prepared.end)
  } catch (error: unknown) {
    throw new SurfaceChangedError(
      'compaction: the selected span is no longer a valid replacement target',
      { cause: error },
    )
  }
  if (!sameSeqs(current.shadowedSeqs, prepared.shadowedSeqs)) {
    throw new SurfaceChangedError('compaction: the selected span changed during summarization')
  }
  const currentMeasurement = dependencies.meter.measure(session)
  if (current.endIdx - current.startIdx + 1 !== prepared.selectedNodes.length
    || !samePricedNodeSlice(currentMeasurement.nodes, current.startIdx, prepared.selectedNodes)) {
    throw new SurfaceChangedError('compaction: the selected span was rewritten during summarization')
  }
  return {
    selection: current,
    snapshot: captureSurfaceMeasurement(session, currentMeasurement),
  }
}

/** Append one completed summary record and replacement body without yielding. */
function commitCompactionBody(
  session: Session,
  startEvent: SessionEvent<'compaction/start'>,
  summarized: SummarizedCompaction,
): Omit<CompactionResult, 'endSeq'> {
  const {
    start,
    end,
    shadowedSeqs,
    omittedSeqs,
    toolResultLimits,
    shadowedTokenCount,
    summary,
    provider,
    model,
    maxTokens,
    usage,
    checkpointMessage,
  } = summarized
  let callRecord:
    | { rawOutput: ContentBlock[]; llmStreamCall: true }
    | { rawOutput?: ContentBlock[]; llmStreamCall?: never }
  if (summarized.llmStreamCall === true) {
    callRecord = { rawOutput: summarized.rawOutput, llmStreamCall: true }
  } else if (summarized.rawOutput !== undefined) {
    callRecord = { rawOutput: summarized.rawOutput }
  } else {
    callRecord = {}
  }
  const summaryEvent = session.append('compaction/summary', {
    compactionId: startEvent.data.compactionId,
    ...startEvent.data.sourceCommandId === undefined
      ? {}
      : { sourceCommandId: startEvent.data.sourceCommandId },
    summary,
    ...callRecord,
    shadowedRange: { start, end },
    shadowedSeqs: [...shadowedSeqs],
    ...omittedSeqs.length === 0 ? {} : { omittedSeqs: [...omittedSeqs] },
    ...toolResultLimits === undefined ? {} : { toolResultLimits: { ...toolResultLimits } },
    shadowedTokenCount,
    provider,
    model,
    ...maxTokens === undefined ? {} : { maxTokens },
    ...usage === undefined ? {} : { usage },
  })
  session.append('user/message', checkpointMessage, {
    surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
    sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...shadowedSeqs],
  })
  return {
    compactionId: startEvent.data.compactionId,
    ...startEvent.data.sourceCommandId === undefined
      ? {}
      : { sourceCommandId: startEvent.data.sourceCommandId },
    startSeq: startEvent.seq,
    summarySeq: summaryEvent.seq,
    summary,
    shadowedRange: { start, end },
    shadowedSeqs: [...shadowedSeqs],
    shadowedTokenCount,
  }
}

/** Attach the successfully appended close event to a pending result. */
function completeCompaction(
  pending: Omit<CompactionResult, 'endSeq'>,
  endEvent: SessionEvent<'compaction/end'>,
): CompactionResult {
  return { ...pending, endSeq: endEvent.seq }
}

/**
 * Reconstruct the last routed request's cacheable prefix for the shadowed
 * region: the system prompt held by the `system/message` at surface node 0,
 * the header's tool schemas, then the region's own derived messages in exact
 * original surface order.
 *
 * Contract 1 (KV-Cache Conservation): STRICTLY preserves `runtime-context` and
 * `avenlo-memory` surface nodes in their exact original order — NEVER strips
 * prefix nodes! The summarizer appends only the compaction instruction in the
 * tail user message, making the auxiliary call a byte-identical prefix of the
 * main conversation up to the compaction boundary.
 *
 * @param session - session supplying the surface head, request header, and per-node projection.
 * @param shadowedSeqs - the surface-node seqs, in order, being compacted.
 * @param shortened - optional map of tool-result messages shortened for overflow resend.
 * @param foldMode - optional AgentFold granularity directive.
 * @param focusInstruction - optional user compaction focus directive.
 * @returns the replayed conversation prefix to condense.
 */
export function buildSummarizationInput(
  session: Session,
  shadowedSeqs: readonly SessionSeq[],
  shortened?: ReadonlyMap<SessionSeq, ToolResultMessage>,
  foldMode?: CompactionFoldMode,
  focusInstruction?: string,
): Pick<SummarizationInput, 'tools' | 'foldMode' | 'focusInstruction'> & { readonly messages: readonly Message[] } {
  const header = session.requestHeader()
  const firstNode = session.surface.nodes[0]
  const head = firstNode === undefined ? undefined : systemHead(session, firstNode)
  const system = head === undefined ? null : session.deriveEventMessage(head)
  const regionMessages = shadowedSeqs
    .map(seq => shortened?.get(seq) ?? session.deriveEventMessage(surfaceEvent(session, seq)))
    .filter((message): message is Message => message !== null)
  const trimmedFocus = focusInstruction?.trim()
  return {
    ...header?.tools === undefined ? {} : { tools: header.tools },
    messages: system === null ? regionMessages : [system, ...regionMessages],
    ...(foldMode === undefined ? {} : { foldMode }),
    ...(trimmedFocus !== undefined && trimmedFocus.length > 0 ? { focusInstruction: trimmedFocus } : {}),
  }
}

/** Inspect open-turn, unmatched-compaction, and latest seed-boundary state independently. */
function inspectCompactionEntryState(session: Session): CompactionEntryState {
  let openTurn: number | null = null
  let openTurnStateKnown = false
  let unmatchedCompactionStart: SessionEvent<'compaction/start'> | undefined
  let compactionEntryStateKnown = false
  let latestEndSeedSeq: SessionSeq | undefined
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    const event = surfaceEvent(session, SessionSeq(seq))
    if (latestEndSeedSeq === undefined && event.type === 'session/end-seed') {
      latestEndSeedSeq = event.seq
    }
    if (!compactionEntryStateKnown) {
      if (event.type === 'compaction/start') {
        unmatchedCompactionStart = event
        compactionEntryStateKnown = true
      } else if (event.type === 'compaction/end') {
        compactionEntryStateKnown = true
      }
    }
    if (!openTurnStateKnown) {
      if (event.type === 'turn/start') {
        openTurn = event.data.turn
        openTurnStateKnown = true
      } else if (event.type === 'turn/end') {
        openTurnStateKnown = true
      }
    }
    if (openTurnStateKnown
      && compactionEntryStateKnown
      && latestEndSeedSeq !== undefined) break
  }
  return { openTurn, unmatchedCompactionStart, latestEndSeedSeq }
}
