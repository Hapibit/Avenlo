/**
 * Replay-safe, model-free tool-result pruning service.
 *
 * @module @deepseek-ai/dsh-compaction-tool-result-pruner
 */

import { createHash } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { freezeMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, ToolResultMessage } from '@deepseek-ai/dsh-session'
// Type-only: the `compaction/*` SessionEventMap merges (the shadow-price event).
import type {} from '@deepseek-ai/dsh-compaction'
// Type-only: the `ctx.tokenMeter` Context merge for the declared injection.
import type {} from '@deepseek-ai/dsh-token-meter'
import {
  codePointLength,
  DEFAULTS,
  PRUNE_MARKER,
  resolveAgedPruneOptions,
  resolveConfig,
  resolveDuplicatePruneOptions,
} from './config.ts'
import type {
  AgedPruneOptions,
  DuplicatePruneOptions,
  PrunedEntry,
  PruneResult,
  ResolvedConfig,
  ToolResultPruneConfig,
} from './types.ts'

export {
  AGED_PRUNE_DEFAULTS,
  codePointLength,
  DEFAULTS,
  DUPLICATE_PRUNE_DEFAULTS,
  PRUNE_MARKER,
  resolveAgedPruneOptions,
  resolveConfig,
  resolveDuplicatePruneOptions,
} from './config.ts'
export type {
  AgedPruneOptions,
  DuplicatePruneOptions,
  PrunedEntry,
  PruneResult,
  ResolvedAgedPruneOptions,
  ResolvedConfig,
  ResolvedDuplicatePruneOptions,
  ToolResultPruneConfig,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    toolResultPruner: ToolResultPruner
  }
}

interface SnapshotCandidate {
  readonly seq: SessionSeq
  readonly event: SessionEvent<'tool/result'>
}

interface DuplicateCandidate {
  readonly surfaceIdx: number
  readonly seq: SessionSeq
  readonly event: SessionEvent<'tool/result'>
  readonly original: ToolResultMessage
  readonly toolName: string
  readonly charsBefore: number
}

const DUPLICATE_NOTICE_PREFIX = '[Duplicate output of '
const DUPLICATE_NOTICE_SUFFIX = ' chars) omitted — identical content appears verbatim later in this conversation]'

function formatDuplicateNotice(toolName: string, charsBefore: number): string {
  return `${DUPLICATE_NOTICE_PREFIX}${toolName} (${charsBefore}${DUPLICATE_NOTICE_SUFFIX}`
}

function isDuplicateOmissionNotice(text: string): boolean {
  if (!text.startsWith(DUPLICATE_NOTICE_PREFIX) || !text.endsWith(DUPLICATE_NOTICE_SUFFIX)) {
    return false
  }
  const inner = text.slice(DUPLICATE_NOTICE_PREFIX.length, text.length - DUPLICATE_NOTICE_SUFFIX.length)
  const openParen = inner.lastIndexOf(' (')
  if (openParen <= 0) return false
  return /^[1-9]\d*$/.test(inner.slice(openParen + 2))
}

/** Explicit whitelist of user-authored / user-scheduled turn origins that open a user turn. */
const USER_TURN_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'user',
  'avenlo-pet',
  'avenlo-voice',
  'goal',
  'schedule',
])

/** Deterministic head/middle/tail pruning for current tool-result surface nodes. */
export class ToolResultPruner extends Service {
  // The token meter prices each shadowed node for its logged shadow-price
  // event, so pruning genuinely requires the pricing capability.
  static inject = ['tokenMeter']

  static Config: z<ToolResultPruneConfig> = z.object({
    thresholdChars: z.number().step(1).min(1).default(DEFAULTS.thresholdChars),
    headChars: z.number().step(1).min(0).default(DEFAULTS.headChars),
    tailChars: z.number().step(1).min(0).default(DEFAULTS.tailChars),
  })

  /** Resolved and immutable character budgets. */
  readonly config: ResolvedConfig

  constructor(ctx: Context, config: ToolResultPruneConfig = {}) {
    super(ctx, 'toolResultPruner')
    this.config = resolveConfig(config)
  }

  /**
   * Measure text content in Unicode code points; non-text blocks cost zero.
   * @param blocks - tool-result content to measure.
   * @returns total Unicode code points across text blocks.
   */
  measureContent(blocks: readonly ContentBlock[]): number {
    let chars = 0
    for (const block of blocks) {
      if (block.type === 'text') chars += codePointLength(block.text)
    }
    return chars
  }

  /**
   * Replace an over-budget text middle while retaining rich-block order.
   * Text slicing is by Unicode code point, not UTF-16 code unit, so a retained
   * boundary cannot split a surrogate pair. Grapheme clusters may still split.
   * @param blocks - original tool-result content.
   * @returns pruned content, or `null` when the text is within budget.
   */
  pruneContent(blocks: readonly ContentBlock[]): ContentBlock[] | null {
    return this._pruneContentWithBudget(blocks, this.config)
  }

  /**
   * Prune every over-budget tool result from one stable current-surface snapshot.
   * Each replacement preserves the complete event data except for `content`,
   * cites the shadowed node so replay can recover the replacement input, and is
   * immediately preceded by a `compaction/prune` shadow-price event pricing the
   * shadowed node through the injected token meter, so pure consumers can
   * subtract it without per-node state.
   * @param session - session whose current surface is rewritten.
   * @returns landed replacements and aggregate Unicode-code-point savings.
   * @throws when the session rejects a replacement; replacements committed
   * earlier in the pass remain durable.
   */
  pruneSession(session: Session): PruneResult {
    const candidates: SnapshotCandidate[] = []
    for (const seq of [...session.surface.nodes]) {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const event = session.eventAt(seq)
      /* v8 ignore next -- surface seqs are validated contiguous log references. */
      if (event?.type === 'tool/result') candidates.push({ seq, event })
    }
    return this._pruneCandidates(session, candidates, this.config)
  }

  /**
   * Progressively mask oversized tool results older than the most recent
   * `protectRecentUserTurns` user turns using tighter aged character budgets,
   * while keeping recent working context 100% verbatim. Uses the exact same
   * `compaction/prune` shadow-price and `surfaceOp: replace` protocol as
   * {@link pruneSession}, preserving rich non-text blocks and Unicode code-point
   * boundaries.
   * @param session - session whose aged tool-result surface nodes are rewritten.
   * @param options - optional overrides for recent-turn protection and aged budgets.
   * @returns landed replacements and aggregate Unicode-code-point savings.
   */
  pruneAgedToolResults(session: Session, options: AgedPruneOptions = {}): PruneResult {
    const aged = resolveAgedPruneOptions(options)
    const surfaceNodes = [...session.surface.nodes]
    const userTurnStartIndices: number[] = []
    const fallbackTurnStartIndices: number[] = []
    let lastFallbackTurn: number | undefined

    for (let idx = 0; idx < surfaceNodes.length; idx += 1) {
      const seq = surfaceNodes[idx]
      /* v8 ignore next -- index bounded by surfaceNodes.length. */
      if (seq === undefined) continue
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const event = session.eventAt(seq)
      /* v8 ignore next -- surface seqs are validated contiguous log references. */
      if (event === undefined) continue
      if (event.type === 'user/message') {
        const source: { readonly kind: string } = event.data.source
        if (USER_TURN_SOURCE_KINDS.has(source.kind)) {
          userTurnStartIndices.push(idx)
        }
      } else if (event.type === 'assistant/message' || event.type === 'tool/result') {
        if (event.data.turn !== lastFallbackTurn) {
          lastFallbackTurn = event.data.turn
          fallbackTurnStartIndices.push(idx)
        }
      }
    }

    const turnStartIndices = userTurnStartIndices.length > 0
      ? userTurnStartIndices
      : fallbackTurnStartIndices

    let protectedFromIdx: number
    if (aged.protectRecentUserTurns === 0) {
      protectedFromIdx = surfaceNodes.length
    } else if (turnStartIndices.length < aged.protectRecentUserTurns) {
      return { pruned: [], charsRemoved: 0 }
    } else {
      const boundaryIdx = turnStartIndices[turnStartIndices.length - aged.protectRecentUserTurns]
      /* v8 ignore next -- length guard above guarantees an in-bounds index. */
      if (boundaryIdx === undefined) return { pruned: [], charsRemoved: 0 }
      protectedFromIdx = boundaryIdx
    }

    const candidates: SnapshotCandidate[] = []
    for (let idx = 0; idx < protectedFromIdx; idx += 1) {
      const seq = surfaceNodes[idx]
      /* v8 ignore next -- index bounded by protectedFromIdx <= surfaceNodes.length. */
      if (seq === undefined) continue
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const event = session.eventAt(seq)
      if (event?.type === 'tool/result') candidates.push({ seq, event })
    }

    return this._pruneCandidates(session, candidates, {
      thresholdChars: aged.agedThresholdChars,
      headChars: aged.agedHeadChars,
      tailChars: aged.agedTailChars,
    })
  }

  /**
   * Losslessly deduplicate identical text-only non-error tool results on the
   * current surface. Whenever two or more eligible surface nodes come from the
   * same tool and contain byte-identical concatenated text of at least
   * `minDuplicateChars` Unicode code points, the latest occurrence is retained
   * 100% verbatim while every older identical occurrence is replaced via the
   * replay-safe `compaction/prune` shadow-price + `surfaceOp: replace` protocol
   * whenever the omission notice strictly reduces character count.
   * @param session - session whose current surface is inspected and rewritten.
   * @param options - optional overrides for the minimum duplicate code-point threshold.
   * @returns landed replacements in surface order and aggregate Unicode-code-point savings.
   */
  deduplicateRepeatedToolResults(
    session: Session,
    options: DuplicatePruneOptions = {},
  ): PruneResult {
    const resolved = resolveDuplicatePruneOptions(options)
    const surfaceNodes = [...session.surface.nodes]
    const toolNameByCallId = new Map<string, string>()
    let scannedFullLog = false

    const populateToolNamesFromLog = (): void => {
      if (scannedFullLog) return
      scannedFullLog = true
      for (let rawSeq = 0; rawSeq < session.seq; rawSeq += 1) {
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        const logEvent = session.eventAt(SessionSeq(rawSeq))
        /* v8 ignore next -- seqs in [0, session.seq) are contiguous log entries. */
        if (logEvent === undefined) continue
        if (logEvent.type === 'tool/call') {
          if (logEvent.data.name.length > 0 && !toolNameByCallId.has(logEvent.data.callId)) {
            toolNameByCallId.set(logEvent.data.callId, logEvent.data.name)
          }
        } else if (logEvent.type === 'assistant/message') {
          for (const block of logEvent.data.message.content) {
            if (block.type === 'tool-call' && block.name.length > 0 && !toolNameByCallId.has(block.id)) {
              toolNameByCallId.set(block.id, block.name)
            }
          }
        }
      }
    }

    const resolveToolName = (event: SessionEvent<'tool/result'>): string | undefined => {
      const callId = event.data.message.source.callId
      const fromSurface = toolNameByCallId.get(callId)
      if (fromSurface !== undefined) return fromSurface
      populateToolNamesFromLog()
      return toolNameByCallId.get(callId)
    }

    const groups = new Map<string, DuplicateCandidate[]>()
    for (let surfaceIdx = 0; surfaceIdx < surfaceNodes.length; surfaceIdx += 1) {
      const seq = surfaceNodes[surfaceIdx]
      /* v8 ignore next -- index bounded by surfaceNodes.length. */
      if (seq === undefined) continue
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const event = session.eventAt(seq)
      /* v8 ignore next -- surface seqs are validated contiguous log references. */
      if (event === undefined) continue

      if (event.type === 'assistant/message') {
        for (const block of event.data.message.content) {
          if (block.type === 'tool-call' && block.name.length > 0) {
            toolNameByCallId.set(block.id, block.name)
          }
        }
        continue
      }
      if (event.type !== 'tool/result') continue
      if (event.data.message.isError === true) continue

      const derived = session.deriveEventMessage(event)
      /* v8 ignore next -- tool/result surface events derive tool-role messages. */
      if (derived?.role !== 'tool') continue
      if (derived.isError === true) continue
      if (derived.content.length === 0 || !derived.content.every(block => block.type === 'text')) {
        continue
      }

      let concatenated = ''
      for (const block of derived.content) {
        concatenated += block.text
      }
      if (isDuplicateOmissionNotice(concatenated)) continue

      const charsBefore = this.measureContent(derived.content)
      if (charsBefore < resolved.minDuplicateChars) continue

      const toolName = resolveToolName(event)
      if (toolName === undefined || toolName.length === 0) continue

      const contentHash = createHash('sha256').update(concatenated, 'utf8').digest('hex')
      const fingerprint = `${toolName}\u0000${contentHash}`
      const candidate: DuplicateCandidate = {
        surfaceIdx,
        seq,
        event,
        original: derived,
        toolName,
        charsBefore,
      }
      const bucket = groups.get(fingerprint)
      if (bucket === undefined) {
        groups.set(fingerprint, [candidate])
      } else {
        bucket.push(candidate)
      }
    }

    const olderDuplicates: DuplicateCandidate[] = []
    for (const bucket of groups.values()) {
      if (bucket.length < 2) continue
      for (let i = 0; i < bucket.length - 1; i += 1) {
        const entry = bucket[i]
        /* v8 ignore next -- index bounded by bucket.length - 1. */
        if (entry !== undefined) olderDuplicates.push(entry)
      }
    }

    if (olderDuplicates.length === 0) {
      return { pruned: [], charsRemoved: 0 }
    }

    olderDuplicates.sort((a, b) => a.surfaceIdx - b.surfaceIdx)

    const pruned: PrunedEntry[] = []
    let charsRemoved = 0
    for (const candidate of olderDuplicates) {
      const noticeText = formatDuplicateNotice(candidate.toolName, candidate.charsBefore)
      const charsAfter = codePointLength(noticeText)
      if (charsAfter >= candidate.charsBefore) continue
      const entry = this._commitReplacement(
        session,
        candidate.seq,
        candidate.event,
        candidate.original,
        [{ type: 'text', text: noticeText }],
        candidate.charsBefore,
        charsAfter,
      )
      pruned.push(entry)
      charsRemoved += candidate.charsBefore - charsAfter
    }

    return { pruned, charsRemoved }
  }

  /** Replace an over-budget text middle using explicit code-point budgets. */
  private _pruneContentWithBudget(
    blocks: readonly ContentBlock[],
    budget: ResolvedConfig,
  ): ContentBlock[] | null {
    const totalChars = this.measureContent(blocks)
    if (totalChars <= budget.thresholdChars) return null

    const removedStart = budget.headChars
    const removedEnd = totalChars - budget.tailChars
    const pruned: ContentBlock[] = []
    let consumed = 0
    let markerInserted = false

    for (const block of blocks) {
      if (block.type !== 'text') {
        pruned.push(block)
        continue
      }

      const points = Array.from(block.text)
      const blockStart = consumed
      const blockEnd = blockStart + points.length
      const headEnd = Math.min(points.length, Math.max(0, removedStart - blockStart))
      const tailStart = Math.min(points.length, Math.max(0, removedEnd - blockStart))
      const intersectsRemoved = blockStart < removedEnd && blockEnd > removedStart
      const marker = intersectsRemoved && !markerInserted ? PRUNE_MARKER : ''
      if (marker.length > 0) markerInserted = true
      const text = points.slice(0, headEnd).join('')
        + marker
        + points.slice(tailStart).join('')
      if (text.length > 0) pruned.push({ ...block, text })
      consumed = blockEnd
    }

    /* v8 ignore next -- totalChars > threshold and valid budgets guarantee a removed text span. */
    if (!markerInserted) throw new Error('tool-result prune: failed to locate the removed text span')
    const charsAfter = this.measureContent(pruned)
    /* v8 ignore next -- config validation fixes the emitted head + marker + tail budget. */
    if (charsAfter > budget.thresholdChars || charsAfter >= totalChars) {
      throw new Error('tool-result prune: replacement must be smaller and within threshold')
    }
    return pruned
  }

  /** Commit shadow-priced in-place replacements for one candidate snapshot under a budget. */
  private _pruneCandidates(
    session: Session,
    candidates: readonly SnapshotCandidate[],
    budget: ResolvedConfig,
  ): PruneResult {
    const pruned: PrunedEntry[] = []
    let charsRemoved = 0
    for (const { seq, event } of candidates) {
      const original = session.deriveEventMessage(event) as ToolResultMessage
      const content = this._pruneContentWithBudget(original.content, budget)
      if (content === null) continue
      const charsBefore = this.measureContent(original.content)
      const charsAfter = this.measureContent(content)
      pruned.push(this._commitReplacement(
        session,
        seq,
        event,
        original,
        content,
        charsBefore,
        charsAfter,
      ))
      charsRemoved += charsBefore - charsAfter
    }
    return { pruned, charsRemoved }
  }

  /** Commit one shadow-priced in-place `tool/result` surface replacement. */
  private _commitReplacement(
    session: Session,
    seq: SessionSeq,
    event: SessionEvent<'tool/result'>,
    original: ToolResultMessage,
    content: ContentBlock[],
    charsBefore: number,
    charsAfter: number,
  ): PrunedEntry {
    const message = freezeMessage<ToolResultMessage>({
      ...original,
      content,
    })
    // Shadow-price protocol: the metering event and its replacement are
    // appended synchronously adjacent, so pure consumers subtract the
    // shadowed node's heuristic price without retaining per-node state.
    session.append('compaction/prune', {
      shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq],
      shadowedTokenCount: this.ctx.tokenMeter.estimateMessage(original),
    })
    const replacement = session.append('tool/result', {
      ...event.data,
      message,
    }, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    })
    return {
      originalSeq: seq,
      replacementSeq: replacement.seq,
      callId: event.data.message.source.callId,
      charsBefore,
      charsAfter,
    }
  }
}

export default ToolResultPruner
