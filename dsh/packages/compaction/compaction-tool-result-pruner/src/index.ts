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
  resolveStaleReadPruneOptions,
  utf16IndexForCodePointOffset,
} from './config.ts'
import type {
  AgedPruneOptions,
  DuplicatePruneOptions,
  PrunedEntry,
  PruneResult,
  ResolvedConfig,
  StaleReadPruneOptions,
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
  resolveStaleReadPruneOptions,
  STALE_READ_PRUNE_DEFAULTS,
  utf16IndexForCodePointOffset,
} from './config.ts'
export type {
  AgedPruneOptions,
  DuplicatePruneOptions,
  PrunedEntry,
  PruneResult,
  ResolvedAgedPruneOptions,
  ResolvedConfig,
  ResolvedDuplicatePruneOptions,
  ResolvedStaleReadPruneOptions,
  StaleReadPruneOptions,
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

interface ResolvedToolCall {
  name: string
  args: Record<string, unknown>
  hasNonEmptyArgs: boolean
}

interface LineRange {
  readonly start: number
  readonly end: number
}

interface StaleReadEntry {
  readonly surfaceIdx: number
  readonly seq: SessionSeq
  readonly event: SessionEvent<'tool/result'>
  readonly original: ToolResultMessage
  readonly displayPath: string
  readonly normalizedPath: string
  readonly charsBefore: number
  readonly range: LineRange | undefined
  readonly isIntactWitness: boolean
}

interface StaleReadReplacement {
  readonly read: StaleReadEntry
  readonly noticeText: string
}

const DUPLICATE_NOTICE_PREFIX = '[Duplicate output of '
const DUPLICATE_NOTICE_SUFFIX = ' chars) omitted — identical content appears verbatim later in this conversation]'

const STALE_READ_NOTICE_PREFIX = '[Stale file read of '
const STALE_READ_SUPERSEDED_SUFFIX = ' chars) omitted — superseded by a newer covering read later in this conversation]'
const STALE_READ_MODIFIED_SUFFIX = ' chars) omitted — file was modified later in this conversation]'

const FILE_READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'avenlo_graph_read',
])

const PARTIAL_GRAPH_READ_RE = /"(?:summaryOnly|truncated)"\s*:\s*true/u

const FILE_MUTATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  'edit',
  'write',
  'edit_file',
  'write_file',
  'str_replace_editor',
  'avenlo_graph_write',
  'avenlo_graph_patch',
])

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

function formatStaleReadNotice(
  displayPath: string,
  charsBefore: number,
  reason: 'superseded' | 'modified',
): string {
  const suffix = reason === 'superseded'
    ? STALE_READ_SUPERSEDED_SUFFIX
    : STALE_READ_MODIFIED_SUFFIX
  return `${STALE_READ_NOTICE_PREFIX}${displayPath} (${charsBefore}${suffix}`
}

/**
 * Determine whether `text` is an omission notice previously emitted by
 * {@link ToolResultPruner.foldSupersededFileReads}.
 * @param text - tool-result text to inspect.
 * @returns `true` when `text` matches a stale-read omission notice.
 */
export function isStaleReadOmissionNotice(text: string): boolean {
  if (!text.startsWith(STALE_READ_NOTICE_PREFIX)) return false
  let suffixLength = 0
  if (text.endsWith(STALE_READ_SUPERSEDED_SUFFIX)) {
    suffixLength = STALE_READ_SUPERSEDED_SUFFIX.length
  } else if (text.endsWith(STALE_READ_MODIFIED_SUFFIX)) {
    suffixLength = STALE_READ_MODIFIED_SUFFIX.length
  } else {
    return false
  }
  const inner = text.slice(STALE_READ_NOTICE_PREFIX.length, text.length - suffixLength)
  const openParen = inner.lastIndexOf(' (')
  if (openParen <= 0) return false
  return /^[1-9]\d*$/.test(inner.slice(openParen + 2))
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function trimNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 ? value : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[1-9]\d*$/.test(trimmed)) {
      const parsed = Number(trimmed)
      return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined
    }
  }
  return undefined
}

function parseToolArguments(raw: string): Record<string, unknown> {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed === '{}') return {}
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isPlainRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function recordToolCall(
  map: Map<string, ResolvedToolCall>,
  callId: string,
  name: string,
  rawArgs: string,
): void {
  const parsedArgs = parseToolArguments(rawArgs)
  const hasNonEmptyArgs = Object.keys(parsedArgs).length > 0
  const existing = map.get(callId)
  if (existing === undefined) {
    if (name.length > 0 || hasNonEmptyArgs) {
      map.set(callId, { name, args: parsedArgs, hasNonEmptyArgs })
    }
    return
  }
  if (existing.name.length === 0 && name.length > 0) {
    existing.name = name
  }
  if (!existing.hasNonEmptyArgs && hasNonEmptyArgs) {
    existing.args = parsedArgs
    existing.hasNonEmptyArgs = true
  }
}

function normalizeFilePath(rawPath: string): string {
  let normalized = rawPath.trim()
  if (normalized.length === 0) return ''
  normalized = normalized.replace(/\\/g, '/')
  if (normalized.startsWith('//') && !normalized.startsWith('///')) {
    normalized = `//${normalized.slice(2).replace(/\/{2,}/g, '/')}`
  } else {
    normalized = normalized.replace(/\/{2,}/g, '/')
  }
  while (normalized.startsWith('./') && normalized.length > 2) {
    normalized = normalized.slice(2)
  }
  while (normalized.includes('/./')) {
    normalized = normalized.replace(/\/\.\//g, '/')
  }
  if (/^[A-Z]:\//.test(normalized)) {
    normalized = normalized.charAt(0).toLowerCase() + normalized.slice(1)
  }
  if (
    normalized.length > 1
    && normalized.endsWith('/')
    && normalized !== '//'
    && !/^[a-z]:\/$/.test(normalized)
  ) {
    normalized = normalized.slice(0, -1)
  }
  return normalized
}

function extractFilePath(
  meta: unknown,
  text: string,
  args: Record<string, unknown>,
): { readonly displayPath: string; readonly normalizedPath: string } | undefined {
  const metaPath = isPlainRecord(meta) ? trimNonEmptyString(meta['path']) : undefined
  const tagMatch = /^\s*<path>([^<\r\n]+)<\/path>/.exec(text)
  const tagPath = tagMatch === null ? undefined : trimNonEmptyString(tagMatch[1])
  const argPath = trimNonEmptyString(args['file_path'])
    ?? trimNonEmptyString(args['path'])
    ?? trimNonEmptyString(args['filePath'])

  const rawPath = metaPath ?? tagPath ?? argPath
  if (rawPath === undefined) return undefined
  const normalizedPath = normalizeFilePath(rawPath)
  if (normalizedPath.length === 0) return undefined
  return { displayPath: rawPath, normalizedPath }
}

function hasTruncationFooter(text: string): boolean {
  let trimmed = text.trimEnd()
  if (trimmed.endsWith('</content>')) {
    trimmed = trimmed.slice(0, -'</content>'.length).trimEnd()
  }
  if (trimmed.length === 0) return false
  const tailWindow = trimmed.length > 512 ? trimmed.slice(trimmed.length - 512) : trimmed
  const lines = tailWindow.split(/\r?\n/).filter(line => line.trim().length > 0)
  const footerSample = lines.slice(-2).join('\n')
  return /\boutput capped\b|\btruncated\b/i.test(footerSample)
}

function extractReadLineRange(
  meta: unknown,
  text: string,
  args: Record<string, unknown>,
): LineRange | undefined {
  // Priority A: structured tool-fs read meta (`offset`, `totalLines`, `lines`).
  if (isPlainRecord(meta)) {
    const offset = meta['offset']
    const totalLines = meta['totalLines']
    const lines = meta['lines']
    if (
      typeof offset === 'number'
      && Number.isInteger(offset)
      && offset >= 1
      && typeof totalLines === 'number'
      && Number.isInteger(totalLines)
      && totalLines >= 0
      && Array.isArray(lines)
    ) {
      let valid = true
      let firstLine: number | undefined
      let lastLine: number | undefined
      let previous = offset - 1
      for (const item of lines) {
        if (!isPlainRecord(item)) {
          valid = false
          break
        }
        const lineNumber = item['number']
        if (
          typeof lineNumber !== 'number'
          || !Number.isInteger(lineNumber)
          || lineNumber < 1
          || lineNumber <= previous
          || lineNumber > totalLines
        ) {
          valid = false
          break
        }
        if (firstLine === undefined) firstLine = lineNumber
        lastLine = lineNumber
        previous = lineNumber
      }
      if (valid) {
        if (firstLine !== undefined && lastLine !== undefined) {
          return { start: firstLine, end: lastLine }
        }
        return undefined
      }
    }
  }

  // Priority B: tool-fs read-render footer in concatenated text.
  const cappedMatch = /(?:^|\r?\n)\(Output capped\. Showing lines (\d+)-(\d+)\.[^\r\n]*\)\s*(?:<\/content>\s*)?$/.exec(text)
  if (cappedMatch !== null) {
    const start = parsePositiveInt(cappedMatch[1])
    const end = parsePositiveInt(cappedMatch[2])
    if (start !== undefined && end !== undefined && end >= start) {
      return { start, end }
    }
    return undefined
  }

  const showingMatch = /(?:^|\r?\n)\(Showing lines (\d+)-(\d+) of (\d+)\.[^\r\n]*\)\s*(?:<\/content>\s*)?$/.exec(text)
  if (showingMatch !== null) {
    const start = parsePositiveInt(showingMatch[1])
    const end = parsePositiveInt(showingMatch[2])
    if (start !== undefined && end !== undefined && end >= start) {
      return { start, end }
    }
    return undefined
  }

  const eofMatch = /(?:^|\r?\n)\(End of file - total (\d+) lines\)\s*(?:<\/content>\s*)?$/.exec(text)
  if (eofMatch !== null) {
    const total = parsePositiveInt(eofMatch[1])
    if (total === undefined) return undefined
    const start = parsePositiveInt(args['offset']) ?? 1
    return start <= total ? { start, end: total } : undefined
  }

  // Priority C: fallback when neither structured meta nor read-render footer is present.
  if (text.includes(PRUNE_MARKER) || hasTruncationFooter(text)) {
    return undefined
  }
  const rawStart = args['offset'] ?? args['start_line'] ?? args['startLine']
  const start = rawStart === undefined ? 1 : parsePositiveInt(rawStart)
  if (start === undefined) return undefined

  const rawEnd = args['end_line'] ?? args['endLine']
  if (rawEnd !== undefined) {
    const explicitEnd = parsePositiveInt(rawEnd)
    if (explicitEnd === undefined || explicitEnd < start) return undefined
    return { start, end: explicitEnd }
  }

  const rawLimit = args['limit']
  if (rawLimit !== undefined) {
    const explicitLimit = parsePositiveInt(rawLimit)
    if (explicitLimit === undefined) return undefined
    return { start, end: start + explicitLimit - 1 }
  }
  return { start, end: Number.POSITIVE_INFINITY }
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
    const protectedFromIdx = this._computeProtectedTurnBoundary(
      session,
      surfaceNodes,
      aged.protectRecentUserTurns,
    )
    if (protectedFromIdx === 0) {
      return { pruned: [], charsRemoved: 0 }
    }

    const normalCandidates: SnapshotCandidate[] = []
    const errorCandidates: SnapshotCandidate[] = []
    for (let idx = 0; idx < protectedFromIdx; idx += 1) {
      const seq = surfaceNodes[idx]
      /* v8 ignore next -- index bounded by protectedFromIdx <= surfaceNodes.length. */
      if (seq === undefined) continue
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const event = session.eventAt(seq)
      if (event?.type !== 'tool/result') continue
      if (event.data.message.isError === true || event.data.error !== undefined) {
        errorCandidates.push({ seq, event })
      } else {
        normalCandidates.push({ seq, event })
      }
    }

    const normalBudget: ResolvedConfig = {
      thresholdChars: aged.agedThresholdChars,
      headChars: aged.agedHeadChars,
      tailChars: aged.agedTailChars,
    }
    if (errorCandidates.length === 0) {
      return this._pruneCandidates(session, normalCandidates, normalBudget)
    }

    // Error-preserving observation masking (JetBrains "The Complexity Trap" mitigation):
    // compiler diagnostics, assertion failures, and stack traces concentrate at the tail
    // of error tool outputs, so aged errors receive a tail-heavy preservation budget.
    const markerChars = codePointLength(PRUNE_MARKER)
    const errorBudget: ResolvedConfig = aged.agedThresholdChars >= 1024
      ? {
        thresholdChars: Math.max(aged.agedThresholdChars, 3072),
        headChars: Math.min(aged.agedHeadChars, 512),
        tailChars: Math.min(
          Math.max(aged.agedThresholdChars, 3072) - Math.min(aged.agedHeadChars, 512) - markerChars,
          Math.max(aged.agedTailChars * 3, 1536),
        ),
      }
      : {
        thresholdChars: aged.agedThresholdChars,
        headChars: Math.min(aged.agedHeadChars, aged.agedTailChars),
        tailChars: Math.max(aged.agedHeadChars, aged.agedTailChars),
      }

    const normalSeqs = new Set(normalCandidates.map(c => c.seq))
    const mergedCandidates = [...normalCandidates, ...errorCandidates].sort((a, b) => a.seq - b.seq)
    const pruned: PrunedEntry[] = []
    let charsRemoved = 0
    for (const candidate of mergedCandidates) {
      const budget = normalSeqs.has(candidate.seq) ? normalBudget : errorBudget
      const step = this._pruneCandidates(session, [candidate], budget)
      for (const entry of step.pruned) pruned.push(entry)
      charsRemoved += step.charsRemoved
    }
    return { pruned, charsRemoved }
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
      if (isDuplicateOmissionNotice(concatenated) || isStaleReadOmissionNotice(concatenated)) continue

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

  /**
   * Fold obsolete file reads on the current surface when either:
   * 1. A newer intact verbatim read of the same canonical path covers the
   *    earlier read's entire line interval; or
   * 2. A newer successful file mutation (`edit`, `write`, `edit_file`,
   *    `write_file`, `str_replace_editor`) of the same canonical path occurred
   *    before the protected recent user turns boundary.
   *
   * Replacements use the replay-safe `compaction/prune` shadow-price +
   * `surfaceOp: replace` protocol and only commit when strictly shrinking.
   * @param session - session whose current surface is inspected and rewritten.
   * @param options - optional overrides for minimum read size and recent-turn protection.
   * @returns landed replacements in surface order and aggregate Unicode-code-point savings.
   */
  foldSupersededFileReads(
    session: Session,
    options: StaleReadPruneOptions = {},
  ): PruneResult {
    const resolved = resolveStaleReadPruneOptions(options)
    const surfaceNodes = [...session.surface.nodes]
    const protectedFromIdx = this._computeProtectedTurnBoundary(
      session,
      surfaceNodes,
      resolved.protectRecentUserTurns,
    )

    const toolCallsByCallId = new Map<string, ResolvedToolCall>()
    let scannedFullLog = false

    const populateToolCallsFromLog = (): void => {
      if (scannedFullLog) return
      scannedFullLog = true
      for (let rawSeq = 0; rawSeq < session.seq; rawSeq += 1) {
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        const logEvent = session.eventAt(SessionSeq(rawSeq))
        /* v8 ignore next -- seqs in [0, session.seq) are contiguous log entries. */
        if (logEvent === undefined) continue
        if (logEvent.type === 'tool/call') {
          recordToolCall(
            toolCallsByCallId,
            logEvent.data.callId,
            logEvent.data.name,
            logEvent.data.arguments,
          )
        } else if (logEvent.type === 'assistant/message') {
          for (const block of logEvent.data.message.content) {
            if (block.type === 'tool-call') {
              recordToolCall(toolCallsByCallId, block.id, block.name, block.arguments)
            }
          }
        }
      }
    }

    const resolveToolCall = (callId: string): ResolvedToolCall | undefined => {
      const existing = toolCallsByCallId.get(callId)
      if (
        existing === undefined
        || existing.name.length === 0
        || (
          !existing.hasNonEmptyArgs
          && (FILE_READ_TOOL_NAMES.has(existing.name) || FILE_MUTATION_TOOL_NAMES.has(existing.name))
        )
      ) {
        populateToolCallsFromLog()
      }
      return toolCallsByCallId.get(callId)
    }

    const readsByPath = new Map<string, StaleReadEntry[]>()
    const latestProtectedMutationIdxByPath = new Map<string, number>()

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
          if (block.type === 'tool-call') {
            recordToolCall(toolCallsByCallId, block.id, block.name, block.arguments)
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

      const toolCall = resolveToolCall(event.data.message.source.callId)
      if (toolCall === undefined || toolCall.name.length === 0) continue

      const isRead = FILE_READ_TOOL_NAMES.has(toolCall.name)
      const isMutation = !isRead && FILE_MUTATION_TOOL_NAMES.has(toolCall.name)
      if (!isRead && !isMutation) continue

      let concatenated = ''
      for (const block of derived.content) {
        concatenated += block.text
      }
      if (isRead && (isDuplicateOmissionNotice(concatenated) || isStaleReadOmissionNotice(concatenated))) {
        continue
      }

      const pathInfo = extractFilePath(event.data.meta, concatenated, toolCall.args)
      if (pathInfo === undefined) continue

      if (isMutation) {
        if (surfaceIdx < protectedFromIdx) {
          latestProtectedMutationIdxByPath.set(pathInfo.normalizedPath, surfaceIdx)
        }
        continue
      }

      const isPartialGraphSummary = toolCall.name === 'avenlo_graph_read' && PARTIAL_GRAPH_READ_RE.test(concatenated)
      const isIntactWitness = !concatenated.includes(PRUNE_MARKER) && !isPartialGraphSummary
      const range = extractReadLineRange(event.data.meta, concatenated, toolCall.args)
      const charsBefore = this.measureContent(derived.content)
      const entry: StaleReadEntry = {
        surfaceIdx,
        seq,
        event,
        original: derived,
        displayPath: pathInfo.displayPath,
        normalizedPath: pathInfo.normalizedPath,
        charsBefore,
        range,
        isIntactWitness,
      }
      const bucket = readsByPath.get(pathInfo.normalizedPath)
      if (bucket === undefined) {
        readsByPath.set(pathInfo.normalizedPath, [entry])
      } else {
        bucket.push(entry)
      }
    }

    const replacements: StaleReadReplacement[] = []
    for (const [normalizedPath, reads] of readsByPath.entries()) {
      const latestEligibleMutationIdx = latestProtectedMutationIdxByPath.get(normalizedPath)
      for (let i = 0; i < reads.length; i += 1) {
        const read = reads[i]
        /* v8 ignore next -- index bounded by reads.length. */
        if (read === undefined) continue
        if (read.charsBefore < resolved.minStaleReadChars) continue

        let supersededByCoveringRead = false
        if (read.range !== undefined) {
          for (let j = i + 1; j < reads.length; j += 1) {
            const later = reads[j]
            /* v8 ignore next -- index bounded by reads.length. */
            if (later === undefined) continue
            if (
              later.isIntactWitness
              && later.range !== undefined
              && later.range.start <= read.range.start
              && later.range.end >= read.range.end
            ) {
              supersededByCoveringRead = true
              break
            }
          }
        }

        if (supersededByCoveringRead) {
          replacements.push({
            read,
            noticeText: formatStaleReadNotice(read.displayPath, read.charsBefore, 'superseded'),
          })
          continue
        }

        if (latestEligibleMutationIdx !== undefined && latestEligibleMutationIdx > read.surfaceIdx) {
          replacements.push({
            read,
            noticeText: formatStaleReadNotice(read.displayPath, read.charsBefore, 'modified'),
          })
        }
      }
    }

    if (replacements.length === 0) {
      return { pruned: [], charsRemoved: 0 }
    }

    replacements.sort((a, b) => a.read.surfaceIdx - b.read.surfaceIdx)

    const pruned: PrunedEntry[] = []
    let charsRemoved = 0
    for (const { read, noticeText } of replacements) {
      const charsAfter = codePointLength(noticeText)
      if (charsAfter >= read.charsBefore) continue
      const entry = this._commitReplacement(
        session,
        read.seq,
        read.event,
        read.original,
        [{ type: 'text', text: noticeText }],
        read.charsBefore,
        charsAfter,
      )
      pruned.push(entry)
      charsRemoved += read.charsBefore - charsAfter
    }

    return { pruned, charsRemoved }
  }

  /**
   * Compute the exclusive upper surface index before the protected recent user
   * turns boundary (matching user-originated turns, falling back to distinct
   * `data.turn` boundaries when no user messages appear on the surface).
   */
  private _computeProtectedTurnBoundary(
    session: Session,
    surfaceNodes: readonly SessionSeq[],
    protectRecentUserTurns: number,
  ): number {
    if (protectRecentUserTurns === 0) return surfaceNodes.length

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

    if (turnStartIndices.length < protectRecentUserTurns) {
      return 0
    }
    const boundaryIdx = turnStartIndices[turnStartIndices.length - protectRecentUserTurns]
    /* v8 ignore next -- length guard above guarantees an in-bounds index. */
    return boundaryIdx ?? 0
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

      const blockLen = codePointLength(block.text)
      const blockStart = consumed
      const blockEnd = blockStart + blockLen
      const headEnd = Math.min(blockLen, Math.max(0, removedStart - blockStart))
      const tailStart = Math.min(blockLen, Math.max(0, removedEnd - blockStart))
      const intersectsRemoved = blockStart < removedEnd && blockEnd > removedStart
      const marker = intersectsRemoved && !markerInserted ? PRUNE_MARKER : ''
      if (marker.length > 0) markerInserted = true
      const headText = headEnd === 0
        ? ''
        : headEnd === blockLen
          ? block.text
          : block.text.slice(0, utf16IndexForCodePointOffset(block.text, headEnd))
      const tailText = tailStart === blockLen
        ? ''
        : tailStart === 0
          ? block.text
          : block.text.slice(utf16IndexForCodePointOffset(block.text, tailStart))
      const text = headText + marker + tailText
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
