/**
 * CSV, TSV, Markdown, and plain-text extraction with table-header, ATX heading, and code-fence annotation.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/parsers-tabular
 */

import { Readable } from 'node:stream'
import Papa from 'papaparse'
import { toAbortError } from './abort-error.ts'
import {
  hasDisallowedControlChar,
  hasNonUtf8OrBinaryHeader,
  truncateUtf16Safe,
} from './parsers-streaming.ts'
import {
  createBoundedCsvState,
  feedBoundedCsvPiece,
  MAX_TABULAR_CELLS_PER_ROW,
  SIMPLE_TABULAR_CHUNK_BYTES,
  sliceSimpleTabularBytes,
  TABULAR_TRUNCATED_SUFFIX,
  type NumberedLine,
} from './parsers-tabular-stream.ts'
import { decodeSourceText, decodeSourceTextAsync } from './shared/decode.ts'

export { MAX_TABULAR_CELLS_PER_ROW, sliceSimpleTabularBytes } from './parsers-tabular-stream.ts'
export type { NumberedLine } from './parsers-tabular-stream.ts'

/** Batch cadence for yielding back to the Node.js event loop during line/row loops. */
export const YIELD_ROW_BATCH = 500
const CSV_STREAM_CHUNK_CHARS = 32 * 1024

/** Plain-text and source-code file extensions indexed under the `'text'` format family. */
export const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.md', '.markdown', '.mdx', '.txt', '.json', '.yaml', '.yml', '.html',
  '.ts', '.tsx', '.js', '.mjs', '.py', '.go', '.rs', '.java', '.c', '.cpp', '.sql',
])

/**
 * Yield control back to the Node.js event loop so timers, I/O, and UI RPC remain responsive.
 * @returns Promise resolved on the next `setImmediate` turn.
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
}

async function parseCsvChunkStream(
  source: AsyncIterable<string>,
  delimiter: string,
  truncatedRows: Set<number>,
  stopFlag: { stopped: boolean },
  signal?: AbortSignal,
  maxLine?: number | ((firstLine: number) => number),
): Promise<NumberedLine[]> {
  const lines: NumberedLine[] = []
  let rowIndex = 0
  let csvTableHeader: string | undefined
  let resolvedMaxLine: number | undefined

  await new Promise<void>((resolve, reject) => {
    const stream = Readable.from(source, { objectMode: true, highWaterMark: 1 })
    let settled = false
    let activeParser: Papa.Parser | undefined

    const finish = (cb: () => void): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      cb()
    }
    const onAbort = (): void => {
      finish(() => {
        stopFlag.stopped = true
        activeParser?.abort()
        stream.destroy()
        reject(toAbortError(signal))
      })
    }
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    Papa.parse<string[]>(stream, {
      delimiter,
      skipEmptyLines: false,
      step(result, parser) {
        activeParser = parser
        if (stopFlag.stopped || settled || signal?.aborted === true) {
          parser.abort()
          return
        }
        rowIndex += 1
        const cellCount = result.data.length
        const wasTruncated = truncatedRows.delete(rowIndex) || cellCount > MAX_TABULAR_CELLS_PER_ROW
        const limited = cellCount > MAX_TABULAR_CELLS_PER_ROW
          ? result.data.slice(0, MAX_TABULAR_CELLS_PER_ROW)
          : result.data
        const cleaned = limited.map(cell => cell.trim())
        if (cleaned.some(cell => cell.length > 0)) {
          const baseText = cleaned.join(' | ')
          const rowText = wasTruncated ? `${baseText}${TABULAR_TRUNCATED_SUFFIX}` : baseText
          if (csvTableHeader === undefined) {
            csvTableHeader = truncateUtf16Safe(rowText, 300)
            lines.push({ lineNumber: rowIndex, isTableHeaderRow: true, text: rowText })
          } else {
            lines.push({ lineNumber: rowIndex, tableHeader: csvTableHeader, text: rowText })
          }
          if (resolvedMaxLine === undefined && maxLine !== undefined) {
            resolvedMaxLine = typeof maxLine === 'function' ? maxLine(rowIndex) : maxLine
          }
          if (resolvedMaxLine !== undefined && rowIndex >= resolvedMaxLine) {
            stopFlag.stopped = true
            parser.abort()
            stream.destroy()
            finish(resolve)
          }
        }
      },
      complete() {
        if (settled) return
        if (stopFlag.stopped) {
          finish(resolve)
          return
        }
        if (signal?.aborted) {
          onAbort()
          return
        }
        finish(resolve)
      },
      error(error: Error) {
        if (stopFlag.stopped) {
          finish(resolve)
          return
        }
        finish(() => { reject(signal?.aborted ? toAbortError(signal) : error) })
      },
    })
  })
  return lines
}

async function tryParseStreamingUtf8Csv(
  bytes: Uint8Array,
  delimiter: string,
  signal?: AbortSignal,
  maxLine?: number | ((firstLine: number) => number),
): Promise<NumberedLine[] | null> {
  if (hasNonUtf8OrBinaryHeader(bytes)) return null
  const truncatedRows = new Set<number>()
  const stopFlag = { stopped: false }
  const isStopped = (): boolean => stopFlag.stopped
  const utf8State = { failed: false }
  const recordState = createBoundedCsvState(delimiter)

  async function* utf8ChunkSource(): AsyncGenerator<string> {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let chunksSinceYield = 0
    for (let offset = 0; offset < bytes.byteLength && !isStopped(); offset += SIMPLE_TABULAR_CHUNK_BYTES) {
      signal?.throwIfAborted()
      const end = Math.min(bytes.byteLength, offset + SIMPLE_TABULAR_CHUNK_BYTES)
      let decoded: string
      try {
        decoded = decoder.decode(bytes.subarray(offset, end), { stream: end < bytes.byteLength })
      } catch {
        utf8State.failed = true
        return
      }
      if (hasDisallowedControlChar(decoded)) {
        utf8State.failed = true
        return
      }
      const bounded = feedBoundedCsvPiece(recordState, decoded, truncatedRows)
      if (bounded.length > 0) yield bounded
      chunksSinceYield += 1
      if (chunksSinceYield >= 8 || bounded.length > 0) {
        chunksSinceYield = 0
        if (isStopped()) break
        await yieldToEventLoop()
        signal?.throwIfAborted()
      }
    }
    if (!isStopped() && !utf8State.failed) {
      let tail: string
      try {
        tail = decoder.decode()
      } catch {
        utf8State.failed = true
        return
      }
      if (hasDisallowedControlChar(tail)) {
        utf8State.failed = true
        return
      }
      const boundedTail = feedBoundedCsvPiece(recordState, tail, truncatedRows)
      if (boundedTail.length > 0) yield boundedTail
    }
  }

  const lines = await parseCsvChunkStream(utf8ChunkSource(), delimiter, truncatedRows, stopFlag, signal, maxLine)
  return utf8State.failed ? null : lines
}

/**
 * Stream-parse CSV or TSV bytes into numbered rows, recording the first non-empty row as `tableHeader` for continuation chunks.
 * Enforces {@link MAX_STREAMING_LINE_CHARS} and {@link MAX_TABULAR_CELLS_PER_ROW} bounds across both fast and `Papa.parse` paths.
 * @param bytes - Complete CSV/TSV file bytes.
 * @param format - Delimiter format (`'csv'` or `'tsv'`).
 * @param decodeText - Optional byte-to-string text decoder.
 * @param signal - Optional cancellation signal interrupting decoding and streaming parse chunks.
 * @param maxLine - Optional maximum parsed line count or resolver returning the stop line from `firstLine`.
 * @returns Ordered 1-based non-empty rows.
 */
export async function extractCsvLines(
  bytes: Uint8Array,
  format: 'csv' | 'tsv',
  decodeText?: (bytes: Uint8Array) => string | Promise<string>,
  signal?: AbortSignal,
  maxLine?: number | ((firstLine: number) => number),
): Promise<NumberedLine[]> {
  signal?.throwIfAborted()
  if (bytes.byteLength === 0) return []
  const isDefaultDecoder = decodeText === undefined || decodeText === decodeSourceText
  if (maxLine !== undefined && isDefaultDecoder) {
    const fastSliced = sliceSimpleTabularBytes(bytes, format, maxLine, signal)
    if (fastSliced !== null) return fastSliced
  }
  const delimiter = format === 'tsv' ? '\t' : ','
  if (isDefaultDecoder) {
    const streamedUtf8 = await tryParseStreamingUtf8Csv(bytes, delimiter, signal, maxLine)
    if (streamedUtf8 !== null) {
      signal?.throwIfAborted()
      return streamedUtf8
    }
  }
  const rawText = decodeText === undefined
    ? await decodeSourceTextAsync(bytes, signal)
    : await decodeText(bytes)
  signal?.throwIfAborted()
  if (rawText.length === 0) return []
  await yieldToEventLoop()
  signal?.throwIfAborted()

  const truncatedRows = new Set<number>()
  const stopFlag = { stopped: false }
  const isStopped = (): boolean => stopFlag.stopped
  const recordState = createBoundedCsvState(delimiter)

  async function* decodedChunkSource(): AsyncGenerator<string> {
    let offset = 0
    while (offset < rawText.length && !isStopped()) {
      signal?.throwIfAborted()
      let end = Math.min(rawText.length, offset + CSV_STREAM_CHUNK_CHARS)
      // Keep CR+LF pairs and UTF-16 surrogate pairs intact across chunk boundaries.
      if (end < rawText.length && rawText.charCodeAt(end - 1) === 0x0d) end += 1
      if (end < rawText.length) {
        const code = rawText.charCodeAt(end - 1)
        if (code >= 0xd800 && code <= 0xdbff) end += 1
      }
      const bounded = feedBoundedCsvPiece(recordState, rawText.slice(offset, end), truncatedRows)
      if (bounded.length > 0) yield bounded
      offset = end
      if (isStopped()) break
      await yieldToEventLoop()
      signal?.throwIfAborted()
    }
  }

  const lines = await parseCsvChunkStream(decodedChunkSource(), delimiter, truncatedRows, stopFlag, signal, maxLine)
  signal?.throwIfAborted()
  return lines
}

const MD_FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/u
const MD_ATX_HEADING_PATTERN = /^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/u
const MD_GFM_DELIMITER_ROW = /^\|?[\s:]*-{3,}[\s:]*(?:\|[\s:]*-{3,}[\s:]*)+\|?$/u
const HEURISTIC_L1_CN_PATTERN = /^第\s*(?:\d+|[一二三四五六七八九十百千万零〇]+)\s*[编篇部章](?:[\s:：、-]+.*)?$/u
const HEURISTIC_L1_EN_PATTERN = /^(?:Chapter|Part)\s+(?:\d+|[IVXLCDM]+)(?:[:.\s-]+.+)?$/iu
const HEURISTIC_L2_CN_PATTERN = /^第\s*(?:\d+|[一二三四五六七八九十百千万零〇]+)\s*[节条](?:[\s:：、-]+.*)?$/u
const HEURISTIC_L2_EN_PATTERN = /^(?:Article|Section|Clause)\s+\d+(?:\.\d+)*(?:[:.\s-]+.+)?$/iu
const HEURISTIC_NUM_L2_PATTERN = /^(\d+\.\d+)(?:\.?(?:\s+|、))([A-Za-z\p{Script_Extensions=Han}].{1,72})$/u
const HEURISTIC_NUM_L3_PATTERN = /^(\d+\.\d+\.\d+(?:\.\d+)?)(?:\.?(?:\s+|、))([A-Za-z\p{Script_Extensions=Han}].{1,72})$/u
const HEURISTIC_TOC_SKIP_PATTERN = /(?:\.{3,}|·{3,}|…{2,}|-{4,}|_{4,})\s*\d{1,5}\s*$|[。！？；，,.;]\s*$/u
const HEURISTIC_TOC_HEADER_PATTERN = /^(?:目录|目\s*录|table\s+of\s+contents|contents)\s*$/iu

/**
 * Detect a heuristic numbered or Chinese/English chapter heading from a standalone line,
 * rejecting TOC dot-leader lines and prose sentences.
 * @param rawLine - Single line of text.
 * @returns Normalized heading level (`1..3`) and title, or `undefined`.
 */
export function detectHeuristicHeadingLine(
  rawLine: string,
): { readonly level: number; readonly title: string } | undefined {
  const trimmed = rawLine.trim()
  if (trimmed.length === 0 || trimmed.length > 88 || trimmed.includes('|')) return undefined
  if (HEURISTIC_TOC_SKIP_PATTERN.test(trimmed)) return undefined
  if (/\s{2,}\d{1,4}\s*$/u.test(trimmed)) return undefined

  if (HEURISTIC_L1_CN_PATTERN.test(trimmed) || HEURISTIC_L1_EN_PATTERN.test(trimmed)) {
    return { level: 1, title: trimmed.slice(0, 80) }
  }
  if (HEURISTIC_NUM_L3_PATTERN.test(trimmed)) {
    return { level: 3, title: trimmed.slice(0, 80) }
  }
  if (HEURISTIC_NUM_L2_PATTERN.test(trimmed) || HEURISTIC_L2_CN_PATTERN.test(trimmed) || HEURISTIC_L2_EN_PATTERN.test(trimmed)) {
    return { level: 2, title: trimmed.slice(0, 80) }
  }
  return undefined
}

/**
 * Annotate plain-text lines with hierarchical chapter/section breadcrumbs when numbered or Chinese/English
 * headings (`第一章 ...`, `3.2.1 ...`, `Article N`, `Section N`) appear outside Table-of-Contents blocks.
 * @param rawLines - Raw 1-based text lines.
 * @returns Annotated lines with `section` populated on body lines under detected headings.
 */
export function annotatePlainTextHeadings(rawLines: readonly NumberedLine[]): NumberedLine[] {
  const headingStack: Array<{ readonly level: number; readonly title: string }> = []
  let currentSection: string | undefined
  let inTocBlock = false
  let hasAnyHeading = false
  const sections: Array<string | undefined> = new Array<string | undefined>(rawLines.length)

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]
    if (line === undefined) continue
    const trimmed = line.text.trim()
    if (HEURISTIC_TOC_HEADER_PATTERN.test(trimmed)) {
      inTocBlock = true
      sections[i] = currentSection
      continue
    }
    if (inTocBlock) {
      const next = rawLines[i + 1]?.text.trim() ?? ''
      const isTocEntry = /(?:\.{3,}|·{3,}|…{2,}|-{4,})\s*\d{1,5}\s*$/u.test(trimmed) || /\s{2,}\d{1,4}\s*$/u.test(trimmed)
      if (isTocEntry || trimmed.length === 0) {
        sections[i] = currentSection
        if (trimmed.length === 0 && !/(?:\.{3,}|·{3,}|…{2,})\s*\d{1,5}\s*$/u.test(next)) {
          inTocBlock = false
        }
        continue
      }
      inTocBlock = false
    }

    const detected = detectHeuristicHeadingLine(trimmed)
    if (detected !== undefined) {
      hasAnyHeading = true
      while ((headingStack.at(-1)?.level ?? 0) >= detected.level) headingStack.pop()
      headingStack.push(detected)
      currentSection = headingStack.map(item => item.title).join(' > ')
    }
    sections[i] = currentSection
  }

  if (!hasAnyHeading) {
    return [...rawLines]
  }
  return rawLines.map((line, i) => {
    const sec = sections[i]
    return sec === undefined ? line : { ...line, section: sec }
  })
}

function isGfmPipeRow(lineText: string): boolean {
  const trimmed = lineText.trim()
  if (trimmed.length === 0 || !trimmed.includes('|')) return false
  return trimmed.replace(/\|/gu, '').trim().length > 0
}

function normalizeGfmTableHeader(lineText: string): string {
  return lineText
    .trim()
    .replace(/^\||\|$/gu, '')
    .split('|')
    .map(cell => cell.trim())
    .join(' | ')
    .slice(0, 300)
}

/** Strip optional closing `#` sequence from a Markdown ATX heading title per CommonMark. */
export function stripTrailingAtxHashes(rawTitle: string): string {
  const trimmed = rawTitle.trimEnd()
  let end = trimmed.length
  while (end > 0 && trimmed.charAt(end - 1) === '#') end -= 1
  if (end === 0) return ''
  const sep = trimmed.charAt(end - 1)
  if (sep === ' ' || sep === '\t') return trimmed.slice(0, end).trim()
  return trimmed.trim()
}

/**
 * Annotate Markdown lines with heading section breadcrumb paths, GFM table headers, and fenced code block groups.
 * @param rawLines - Raw 1-based text lines extracted from a Markdown document.
 * @param maxChars - Target chunk size used to keep fitting fenced blocks undivided.
 * @returns Annotated lines preserving original line numbers and contents.
 */
export function annotateMarkdownLines(rawLines: readonly NumberedLine[], maxChars: number): NumberedLine[] {
  const sections: Array<string | undefined> = new Array<string | undefined>(rawLines.length)
  const tableHeaders: Array<string | undefined> = new Array<string | undefined>(rawLines.length)
  const headerFlags: boolean[] = new Array<boolean>(rawLines.length).fill(false)
  const fenceIds: Array<number | undefined> = new Array<number | undefined>(rawLines.length)
  const fenceLengths: Array<number | undefined> = new Array<number | undefined>(rawLines.length)

  const headingStack: Array<{ readonly level: number; readonly title: string }> = []
  let currentSection: string | undefined
  let activeFence: { readonly char: string; readonly len: number; readonly startIdx: number } | undefined
  let nextFenceGroupId = 1
  let tableEndExclusive = -1
  let currentTableHeader: string | undefined

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]
    if (line === undefined) continue
    const fenceMatch = MD_FENCE_PATTERN.exec(line.text)
    if (fenceMatch?.[1] !== undefined) {
      const marker = fenceMatch[1]
      const rest = fenceMatch[2] ?? ''
      if (activeFence === undefined) {
        activeFence = { char: marker.charAt(0), len: marker.length, startIdx: i }
        tableEndExclusive = -1
        currentTableHeader = undefined
        sections[i] = currentSection
        continue
      }
      if (marker.charAt(0) === activeFence.char && marker.length >= activeFence.len && rest.trim() === '') {
        let totalFenceChars = 0
        for (let k = activeFence.startIdx; k <= i; k += 1) {
          totalFenceChars += (k > activeFence.startIdx ? 1 : 0) + (rawLines[k]?.text.length ?? 0)
        }
        if (totalFenceChars <= maxChars) {
          const groupId = nextFenceGroupId
          nextFenceGroupId += 1
          for (let k = activeFence.startIdx; k <= i; k += 1) {
            fenceIds[k] = groupId
            fenceLengths[k] = totalFenceChars
          }
        }
        sections[i] = currentSection
        activeFence = undefined
        continue
      }
    }

    if (activeFence !== undefined) {
      sections[i] = currentSection
      continue
    }

    const headingMatch = MD_ATX_HEADING_PATTERN.exec(line.text)
    if (headingMatch?.[1] !== undefined) {
      tableEndExclusive = -1
      currentTableHeader = undefined
      const level = headingMatch[1].length
      const title = stripTrailingAtxHashes(headingMatch[2] ?? '').slice(0, 80)
      while ((headingStack.at(-1)?.level ?? 0) >= level) headingStack.pop()
      if (title.length > 0) {
        headingStack.push({ level, title })
      }
      currentSection = headingStack.map(item => item.title).filter(Boolean).join(' > ') || undefined
      sections[i] = currentSection
      continue
    }

    sections[i] = currentSection

    if (i < tableEndExclusive && currentTableHeader !== undefined) {
      tableHeaders[i] = currentTableHeader
      continue
    }

    const nextLine = rawLines[i + 1]
    if (
      nextLine !== undefined
      && isGfmPipeRow(line.text)
      && MD_GFM_DELIMITER_ROW.test(nextLine.text.trim())
    ) {
      const normalizedHeader = normalizeGfmTableHeader(line.text)
      if (normalizedHeader.length > 0) {
        headerFlags[i] = true
        currentTableHeader = normalizedHeader
        let scan = i + 2
        while (scan < rawLines.length) {
          const candidate = rawLines[scan]
          if (
            candidate === undefined
            || MD_FENCE_PATTERN.test(candidate.text)
            || MD_ATX_HEADING_PATTERN.test(candidate.text)
            || !candidate.text.trim().includes('|')
          ) {
            break
          }
          scan += 1
        }
        tableEndExclusive = scan
      }
    }
  }

  return rawLines.map((line, i) => {
    const sec = sections[i]
    const th = tableHeaders[i]
    const isTh = headerFlags[i] === true
    const fg = fenceIds[i]
    const fgLen = fenceLengths[i]
    return {
      lineNumber: line.lineNumber,
      text: line.text,
      ...(sec === undefined ? {} : { section: sec }),
      ...(isTh ? { isTableHeaderRow: true } : {}),
      ...(th === undefined ? {} : { tableHeader: th }),
      ...(fg === undefined ? {} : { fenceGroupId: fg }),
      ...(fgLen === undefined ? {} : { fenceGroupChars: fgLen }),
    }
  })
}

/**
 * Decode text bytes with UTF-8 + GB18030 fallback and split into 1-based numbered lines without mutating line contents.
 * @param bytes - Complete text file bytes.
 * @param decodeText - Optional byte-to-string decoder (defaults to {@link decodeSourceText}).
 * @returns Ordered 1-based lines.
 */
export function extractPlainTextLines(
  bytes: Uint8Array,
  decodeText: (bytes: Uint8Array) => string = decodeSourceText,
): NumberedLine[] {
  const raw = decodeText(bytes)
  return raw.split(/\r?\n/).map((line, idx) => ({
    lineNumber: idx + 1,
    text: line,
  }))
}

/**
 * Slice a bounded 1-based line range directly from text bytes without splitting lines beyond `endLine`.
 * @param bytes - Complete text file bytes.
 * @param startLine - Optional 1-based start line (defaults to `1`).
 * @param endLine - Optional 1-based end line (defaults to bounded window).
 * @param decodeText - Optional byte-to-string decoder (defaults to {@link decodeSourceText}).
 * @returns Resolved 1-based range and joined content.
 */
export function slicePlainTextLines(
  bytes: Uint8Array,
  startLine?: number,
  endLine?: number,
  decodeText: (bytes: Uint8Array) => string = decodeSourceText,
): { readonly startLine: number; readonly endLine: number; readonly content: string } {
  const raw = decodeText(bytes)
  const resolvedStart = startLine === undefined ? 1 : Math.max(1, startLine)
  const resolvedEnd = endLine === undefined
    ? (startLine === undefined ? resolvedStart + 199 : resolvedStart + 49)
    : Math.max(resolvedStart, endLine)

  const selected: string[] = []
  let lineNumber = 0
  let pos = 0
  let lastLineNumber = 0

  while (true) {
    lineNumber += 1
    lastLineNumber = lineNumber
    const lf = raw.indexOf('\n', pos)
    const hasNext = lf !== -1
    const rawEnd = hasNext ? lf : raw.length
    const lineEnd = rawEnd > pos && raw.charCodeAt(rawEnd - 1) === 0x0d ? rawEnd - 1 : rawEnd
    if (lineNumber >= resolvedStart && lineNumber <= resolvedEnd) {
      selected.push(raw.slice(pos, lineEnd))
    }
    if (!hasNext || lineNumber >= resolvedEnd) {
      break
    }
    pos = lf + 1
  }

  return {
    startLine: resolvedStart,
    endLine: Math.min(resolvedEnd, lastLineNumber),
    content: selected.join('\n'),
  }
}
