/**
 * Bounded streaming CSV/TSV framing and unquoted UTF-8 fast-path row slicing helpers.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/parsers-tabular-stream
 */

import { toAbortError } from './abort-error.ts'
import {
  hasDisallowedControlChar,
  hasNonUtf8OrBinaryHeader,
  MAX_STREAMING_LINE_CHARS,
  truncateUtf16Safe,
} from './parsers-streaming.ts'

/** Maximum number of cells retained per CSV/TSV row before truncation. */
export const MAX_TABULAR_CELLS_PER_ROW = 4096
/** Byte chunk size (64 KiB) used for incremental UTF-8 CSV/TSV decoding. */
export const SIMPLE_TABULAR_CHUNK_BYTES = 64 * 1024
/** Suffix appended to CSV/TSV rows truncated by line-length or cell-count caps. */
export const TABULAR_TRUNCATED_SUFFIX = '[...truncated]'

/** One extracted logical line, paragraph, or spreadsheet row with 1-based source coordinates. */
export interface NumberedLine {
  readonly lineNumber: number
  readonly section?: string
  readonly tableHeader?: string
  readonly isTableHeaderRow?: true
  readonly fenceGroupId?: number
  readonly fenceGroupChars?: number
  readonly text: string
}

function throwIfTabularAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw toAbortError(signal)
}

function formatBoundedTabularRow(line: string, delimiter: string, lineTruncated: boolean): string | null {
  const cells: string[] = []
  let hasContent = false
  let truncated = lineTruncated
  let pos = 0
  while (pos <= line.length) {
    if (cells.length >= MAX_TABULAR_CELLS_PER_ROW) {
      truncated = true
      break
    }
    const sepIdx = line.indexOf(delimiter, pos)
    const end = sepIdx === -1 ? line.length : sepIdx
    const cell = line.slice(pos, end).trim()
    if (cell.length > 0) hasContent = true
    cells.push(cell)
    if (sepIdx === -1) break
    pos = sepIdx + 1
  }
  if (!hasContent) return null
  const joined = cells.join(' | ')
  return truncated ? `${joined}${TABULAR_TRUNCATED_SUFFIX}` : joined
}

interface SimpleTabularStreamState {
  readonly delimiter: string
  readonly maxLine: number | ((firstLine: number) => number)
  readonly minLine: number
  readonly lines: NumberedLine[]
  rowIndex: number
  csvTableHeader: string | undefined
  resolvedMaxLine: number | undefined
  carry: string
  carryDelimiters: number
  lineTruncated: boolean
  pendingCr: boolean
  strippedLeadingBom: boolean
}

function shouldBufferTabularRow(state: SimpleTabularStreamState): boolean {
  return state.csvTableHeader === undefined || state.rowIndex + 1 >= state.minLine
}

function appendBoundedTabularText(state: SimpleTabularStreamState, text: string): void {
  if (!shouldBufferTabularRow(state) || state.lineTruncated || text.length === 0) return
  const remainingChars = MAX_STREAMING_LINE_CHARS - state.carry.length
  let candidate = text
  let truncated = false
  if (candidate.length > remainingChars) {
    candidate = truncateUtf16Safe(candidate, remainingChars)
    truncated = true
  }
  let pos = 0
  while (pos < candidate.length) {
    const sepIdx = candidate.indexOf(state.delimiter, pos)
    if (sepIdx === -1) break
    state.carryDelimiters += 1
    if (state.carryDelimiters >= MAX_TABULAR_CELLS_PER_ROW) {
      candidate = truncateUtf16Safe(candidate, sepIdx)
      truncated = true
      break
    }
    pos = sepIdx + 1
  }
  if (candidate.length > 0) state.carry += candidate
  if (truncated) state.lineTruncated = true
}

function emitSimpleTabularRow(
  state: SimpleTabularStreamState,
  piece: string,
  start: number,
  end: number,
): 'continue' | 'stopped' | 'fallback' {
  const crIdx = piece.indexOf('\r', start)
  if (crIdx !== -1 && crIdx < end - 1) return 'fallback'
  const contentEnd = crIdx === end - 1 ? end - 1 : end
  if (state.pendingCr && end > start) return 'fallback'
  state.pendingCr = false
  if (contentEnd > start) {
    appendBoundedTabularText(state, piece.slice(start, contentEnd))
  }
  const buffered = shouldBufferTabularRow(state)
  state.rowIndex += 1
  let status: 'continue' | 'stopped' = 'continue'
  if (buffered) {
    const rowText = formatBoundedTabularRow(state.carry, state.delimiter, state.lineTruncated)
    if (rowText !== null) {
      if (state.csvTableHeader === undefined) {
        state.csvTableHeader = truncateUtf16Safe(rowText, 300)
        if (state.rowIndex >= state.minLine) {
          state.lines.push({ lineNumber: state.rowIndex, isTableHeaderRow: true, text: rowText })
        }
      } else {
        state.lines.push({ lineNumber: state.rowIndex, tableHeader: state.csvTableHeader, text: rowText })
      }
      if (state.resolvedMaxLine === undefined) {
        state.resolvedMaxLine = typeof state.maxLine === 'function' ? state.maxLine(state.rowIndex) : state.maxLine
      }
      if (state.rowIndex >= state.resolvedMaxLine) status = 'stopped'
    }
  }
  state.carry = ''
  state.carryDelimiters = 0
  state.lineTruncated = false
  return status
}

function consumeSimpleTabularChunk(
  state: SimpleTabularStreamState,
  rawChunk: string,
): 'continue' | 'stopped' | 'fallback' {
  let chunk = rawChunk
  if (!state.strippedLeadingBom && chunk.length > 0) {
    state.strippedLeadingBom = true
    if (chunk.startsWith('\uFEFF')) chunk = chunk.slice(1)
  }
  if (chunk.length === 0) return 'continue'
  if (state.pendingCr) {
    if (chunk.charCodeAt(0) !== 0x0a) return 'fallback'
    state.pendingCr = false
  }
  if (chunk.includes('"') || hasDisallowedControlChar(chunk)) return 'fallback'

  let pos = 0
  while (pos < chunk.length) {
    const lf = chunk.indexOf('\n', pos)
    if (lf === -1) break
    const rowStatus = emitSimpleTabularRow(state, chunk, pos, lf)
    if (rowStatus !== 'continue') return rowStatus
    pos = lf + 1
  }
  if (pos < chunk.length) {
    const crIdx = chunk.indexOf('\r', pos)
    if (crIdx !== -1 && crIdx < chunk.length - 1) return 'fallback'
    if (crIdx === chunk.length - 1) {
      state.pendingCr = true
      if (crIdx > pos) appendBoundedTabularText(state, chunk.slice(pos, crIdx))
    } else {
      appendBoundedTabularText(state, chunk.slice(pos))
    }
  }
  return 'continue'
}

/**
 * Streaming bounded-slice fast path for simple unquoted UTF-8 CSV/TSV bytes.
 * Decodes 64 KiB byte slices sequentially, skips non-requested rows in O(1) memory, caps any single row
 * at {@link MAX_STREAMING_LINE_CHARS} chars and {@link MAX_TABULAR_CELLS_PER_ROW} cells, and stops immediately
 * once `maxLine` is reached. Returns `null` when quotes, standalone CR, non-UTF-8 bytes, or control characters
 * require the full `Papa.parse` / `decodeSourceText` fallback.
 * @param bytes - Complete CSV/TSV byte buffer.
 * @param format - Delimiter format (`'csv'` or `'tsv'`).
 * @param maxLine - Stop line number or resolver invoked with the first non-empty row number.
 * @param signal - Optional cancellation signal checked before each 64 KiB chunk.
 * @param startLine - Optional 1-based start line (defaults to `1`); earlier non-header rows are skipped in O(1) RAM.
 * @returns Ordered 1-based non-empty rows up to `maxLine`, or `null` when fallback parsing is needed.
 */
export function sliceSimpleTabularBytes(
  bytes: Uint8Array,
  format: 'csv' | 'tsv',
  maxLine: number | ((firstLine: number) => number),
  signal?: AbortSignal,
  startLine?: number,
): NumberedLine[] | null {
  throwIfTabularAborted(signal)
  if (bytes.byteLength === 0) return []
  if (hasNonUtf8OrBinaryHeader(bytes)) return null

  const decoder = new TextDecoder('utf-8', { fatal: true })
  const state: SimpleTabularStreamState = {
    delimiter: format === 'tsv' ? '\t' : ',',
    maxLine,
    minLine: startLine === undefined ? 1 : Math.max(1, startLine),
    lines: [],
    rowIndex: 0,
    csvTableHeader: undefined,
    resolvedMaxLine: undefined,
    carry: '',
    carryDelimiters: 0,
    lineTruncated: false,
    pendingCr: false,
    strippedLeadingBom: false,
  }
  let stopped = false

  for (let offset = 0; offset < bytes.byteLength && !stopped; offset += SIMPLE_TABULAR_CHUNK_BYTES) {
    throwIfTabularAborted(signal)
    const end = Math.min(bytes.byteLength, offset + SIMPLE_TABULAR_CHUNK_BYTES)
    let decoded: string
    try {
      decoded = decoder.decode(bytes.subarray(offset, end), { stream: end < bytes.byteLength })
    } catch {
      return null
    }
    const status = consumeSimpleTabularChunk(state, decoded)
    if (status === 'fallback') return null
    if (status === 'stopped') stopped = true
  }

  if (!stopped) {
    throwIfTabularAborted(signal)
    let tail: string
    try {
      tail = decoder.decode()
    } catch {
      return null
    }
    if (tail.length > 0) {
      const tailStatus = consumeSimpleTabularChunk(state, tail)
      if (tailStatus === 'fallback') return null
      if (tailStatus === 'stopped') stopped = true
    }
    if (!stopped && (state.carry.length > 0 || state.lineTruncated)) {
      state.pendingCr = false
      if (emitSimpleTabularRow(state, '', 0, 0) === 'fallback') return null
    }
  }

  throwIfTabularAborted(signal)
  return state.lines
}

/** Mutable record-framing state for bounded streaming CSV/TSV chunk parsing. */
export interface BoundedCsvRecordState {
  readonly delimiterCode: number
  inQuotes: boolean
  recordChars: number
  recordDelimiters: number
  recordTruncated: boolean
  currentRow: number
  pendingCr: boolean
  strippedLeadingBom: boolean
}

/**
 * Create initial bounded CSV/TSV record-framing state for a single delimiter.
 * @param delimiter - Single-character field delimiter (`','` or `'\t'`).
 * @returns Fresh {@link BoundedCsvRecordState} initialized at row 1.
 */
export function createBoundedCsvState(delimiter: string): BoundedCsvRecordState {
  return {
    delimiterCode: delimiter.charCodeAt(0),
    inQuotes: false,
    recordChars: 0,
    recordDelimiters: 0,
    recordTruncated: false,
    currentRow: 1,
    pendingCr: false,
    strippedLeadingBom: false,
  }
}

function normalizeCsvChunkPiece(state: BoundedCsvRecordState, rawInput: string): string {
  let raw = rawInput
  if (!state.strippedLeadingBom && raw.length > 0) {
    state.strippedLeadingBom = true
    if (raw.startsWith('\uFEFF')) raw = raw.slice(1)
  }
  if (state.pendingCr) {
    state.pendingCr = false
    if (!raw.startsWith('\n')) raw = `\r${raw}`
  }
  if (raw.endsWith('\r')) {
    state.pendingCr = true
    raw = raw.slice(0, -1)
  }
  return raw.length === 0 ? '' : raw.replace(/\r\n/g, '\n')
}

/**
 * Feed a decoded CSV/TSV text chunk through bounded record framing, capping each logical record
 * at {@link MAX_STREAMING_LINE_CHARS} chars and {@link MAX_TABULAR_CELLS_PER_ROW} cells while preserving quote balance.
 * @param state - Mutable bounded CSV/TSV framing state carried across chunks.
 * @param rawInput - Decoded text chunk to frame.
 * @param truncatedRows - Set updated with 1-based row numbers that hit a line or cell cap.
 * @returns Bounded CSV/TSV text slice safe to push into downstream streaming parsers.
 */
export function feedBoundedCsvPiece(
  state: BoundedCsvRecordState,
  rawInput: string,
  truncatedRows: Set<number>,
): string {
  const piece = normalizeCsvChunkPiece(state, rawInput)
  if (piece.length === 0) return ''
  const out: string[] = []
  let keepStart = state.recordTruncated ? -1 : 0

  for (let i = 0; i < piece.length; i += 1) {
    const ch = piece.charCodeAt(i)
    if (state.recordTruncated) {
      if (ch === 0x22) {
        state.inQuotes = !state.inQuotes
      } else if (!state.inQuotes && (ch === 0x0a || ch === 0x0d)) {
        out.push('\n')
        state.recordTruncated = false
        state.recordChars = 0
        state.recordDelimiters = 0
        state.currentRow += 1
        keepStart = i + 1
      }
      continue
    }
    if (!state.inQuotes && (ch === 0x0a || ch === 0x0d)) {
      state.recordChars = 0
      state.recordDelimiters = 0
      state.currentRow += 1
      continue
    }
    const hitsDelimiterCap = !state.inQuotes && ch === state.delimiterCode
      && state.recordDelimiters + 1 >= MAX_TABULAR_CELLS_PER_ROW
    if (hitsDelimiterCap || state.recordChars >= MAX_STREAMING_LINE_CHARS) {
      if (keepStart !== -1 && i > keepStart) {
        out.push(truncateUtf16Safe(piece.slice(keepStart, i), i - keepStart))
      }
      if (state.inQuotes) out.push('"')
      truncatedRows.add(state.currentRow)
      state.recordTruncated = true
      keepStart = -1
      if (ch === 0x22) state.inQuotes = !state.inQuotes
      continue
    }
    state.recordChars += 1
    if (ch === 0x22) {
      state.inQuotes = !state.inQuotes
    } else if (!state.inQuotes && ch === state.delimiterCode) {
      state.recordDelimiters += 1
    }
  }
  if (!state.recordTruncated && keepStart !== -1 && keepStart < piece.length) {
    out.push(piece.slice(keepStart))
  }
  return out.join('')
}
