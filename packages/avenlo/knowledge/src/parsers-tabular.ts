/**
 * CSV, TSV, Markdown, and plain-text extraction with table-header, ATX heading, and code-fence annotation.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/parsers-tabular
 */

import { Readable } from 'node:stream'
import Papa from 'papaparse'

/** Batch cadence for yielding back to the Node.js event loop during line/row loops. */
export const YIELD_ROW_BATCH = 500
const CSV_STREAM_CHUNK_CHARS = 32 * 1024

/** Plain-text and source-code file extensions indexed under the `'text'` format family. */
export const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.md', '.markdown', '.mdx', '.txt', '.json', '.yaml', '.yml', '.html',
  '.ts', '.tsx', '.js', '.mjs', '.py', '.go', '.rs', '.java', '.c', '.cpp', '.sql',
])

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

/**
 * Yield control back to the Node.js event loop so timers, I/O, and UI RPC remain responsive.
 * @returns Promise resolved on the next `setImmediate` turn.
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
}

/**
 * Decode UTF-8 bytes tolerantly and strip an optional leading BOM.
 * @param bytes - Raw file bytes.
 * @returns Decoded UTF-8 text without a leading U+FEFF BOM.
 */
export function decodeUtf8(bytes: Uint8Array): string {
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  return decoded.startsWith('\uFEFF') ? decoded.slice(1) : decoded
}

/**
 * Stream-parse CSV or TSV bytes into numbered rows, recording the first non-empty row as `tableHeader` for continuation chunks.
 * @param bytes - Complete CSV/TSV file bytes.
 * @param format - Delimiter format (`'csv'` or `'tsv'`).
 * @param decodeText - Optional byte-to-string text decoder.
 * @param signal - Optional cancellation signal interrupting decoding and streaming parse chunks.
 * @returns Ordered 1-based non-empty rows.
 */
export async function extractCsvLines(
  bytes: Uint8Array,
  format: 'csv' | 'tsv',
  decodeText: (bytes: Uint8Array) => string | Promise<string> = decodeUtf8,
  signal?: AbortSignal,
): Promise<NumberedLine[]> {
  signal?.throwIfAborted()
  const rawText = await decodeText(bytes)
  signal?.throwIfAborted()
  if (rawText.length === 0) return []
  await yieldToEventLoop()
  signal?.throwIfAborted()
  const delimiter = format === 'tsv' ? '\t' : ','
  const lines: NumberedLine[] = []
  let rowIndex = 0
  let csvTableHeader: string | undefined

  async function* chunkSource(): AsyncGenerator<string> {
    let offset = 0
    while (offset < rawText.length) {
      signal?.throwIfAborted()
      let end = Math.min(rawText.length, offset + CSV_STREAM_CHUNK_CHARS)
      // Keep CR+LF pairs and UTF-16 surrogate pairs intact across chunk boundaries.
      if (end < rawText.length && rawText.charCodeAt(end - 1) === 0x0d) {
        end += 1
      }
      if (end < rawText.length) {
        const code = rawText.charCodeAt(end - 1)
        if (code >= 0xd800 && code <= 0xdbff) {
          end += 1
        }
      }
      yield rawText.slice(offset, end).replace(/\r\n/g, '\n')
      offset = end
      await yieldToEventLoop()
      signal?.throwIfAborted()
    }
  }

  await new Promise<void>((resolve, reject) => {
    const stream = Readable.from(chunkSource(), { objectMode: true })
    let settled = false
    let activeParser: Papa.Parser | undefined

    const finish = (cb: () => void): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      cb()
    }

    const onAbort = (): void => {
      activeParser?.abort()
      stream.destroy()
      finish(() => {
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve exact AbortSignal reason.
        reject(signal?.reason)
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
        if (settled || signal?.aborted === true) {
          parser.abort()
          return
        }
        rowIndex += 1
        const cleaned = result.data.map(cell => cell.trim())
        if (cleaned.some(cell => cell.length > 0)) {
          const rowText = cleaned.join(' | ')
          if (csvTableHeader === undefined) {
            csvTableHeader = rowText.slice(0, 300)
            lines.push({
              lineNumber: rowIndex,
              isTableHeaderRow: true,
              text: rowText,
            })
          } else {
            lines.push({
              lineNumber: rowIndex,
              tableHeader: csvTableHeader,
              text: rowText,
            })
          }
        }
      },
      complete() {
        if (signal?.aborted) {
          onAbort()
          return
        }
        finish(resolve)
      },
      error(error: Error) {
        finish(() => {
          if (signal?.aborted) {
            // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve exact AbortSignal reason.
            reject(signal.reason)
            return
          }
          reject(error)
        })
      },
    })
  })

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

function stripTrailingAtxHashes(rawTitle: string): string {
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
 * Split UTF-8 text into 1-based numbered lines without mutating line contents.
 * @param bytes - Complete UTF-8 text file bytes.
 * @param decodeText - Optional byte-to-string decoder.
 * @returns Ordered 1-based lines.
 */
export function extractPlainTextLines(bytes: Uint8Array, decodeText = decodeUtf8): NumberedLine[] {
  const raw = decodeText(bytes)
  return raw.split(/\r?\n/).map((line, idx) => ({
    lineNumber: idx + 1,
    text: line,
  }))
}
