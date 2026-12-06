/**
 * Paragraph splitting, offset spans and greedy packing adapted from
 * CodfishYao/dsh-knowledge-base-local 1.2.6 (e98ccfc3ff9113f2dc686ff6eeec408331c466ee), src/chunk.js.
 * Copyright (c) 2026 CodfishYao (yaohaolin.cn). MIT.
 */

import { type NumberedLine, yieldToEventLoop } from '../parsers.ts'
import type { KnowledgeChunk } from '../types.ts'

const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+|$)/u
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/u
const GFM_DELIMITER_ROW = /^\|?[\s:]*-{3,}[\s:]*(?:\|[\s:]*-{3,}[\s:]*)+\|?$/u
const SENTENCE_END = /[。！？!?；;]/u
const SOFT_BREAK = /[\s，,]/u
const OVERLAP_RATIO = 0.13
const MAX_LABEL_CHARS = 80
const YIELD_EVERY_LINES = 512
const YIELD_EVERY_SPANS = 1024

interface Span {
  readonly start: number
  readonly end: number
}

interface SectionSpan extends Span {
  readonly section?: string
}

function trimSpan(source: string, start: number, end: number): Span {
  const text = source.slice(start, end)
  const from = end - text.trimStart().length
  const to = start + text.trimEnd().length
  return { start: from, end: to }
}

function avoidSurrogateSplit(source: string, offset: number): number {
  const code = source.charCodeAt(offset)
  return code >= 0xdc00 && code <= 0xdfff ? offset - 1 : offset
}

function sourceLabel(value: string): string {
  return value.length <= MAX_LABEL_CHARS ? value : value.slice(0, avoidSurrogateSplit(value, MAX_LABEL_CHARS))
}

function headingTitle(line: string, prefixEnd: number): string {
  const title = line.slice(prefixEnd).trimEnd()
  let closingStart = title.length
  while (closingStart > 0 && title[closingStart - 1] === '#') closingStart -= 1
  const separator = title[closingStart - 1]
  if (closingStart === 0 || separator === ' ' || separator === '\t') {
    return sourceLabel(title.slice(0, closingStart).trimEnd())
  }
  return sourceLabel(title)
}

function splitPoint(source: string, start: number, maximum: number): number {
  const lower = start + Math.floor((maximum - start) * 0.6)
  let softBreak: number | undefined
  for (let index = maximum - 1; index >= lower; index -= 1) {
    const character = source.charAt(index)
    if (SENTENCE_END.test(character)) return index + 1
    if (softBreak === undefined && SOFT_BREAK.test(character)) softBreak = index + 1
  }
  return softBreak ?? avoidSurrogateSplit(source, maximum)
}

class ParagraphPacker {
  readonly spans: SectionSpan[] = []
  private pieces: Span[] = []
  private section: string | undefined
  private readonly overlap: number

  constructor(private readonly source: string, private readonly limit: number, withOverlap: boolean) {
    this.overlap = withOverlap ? Math.floor(limit * OVERLAP_RATIO) : 0
  }

  beginSection(section: string | undefined): void {
    this.flush()
    this.pieces = []
    this.section = section
  }

  add(start: number, end: number): void {
    const span = trimSpan(this.source, start, end)
    let offset = span.start
    while (span.end - offset > this.limit) {
      const cut = splitPoint(this.source, offset, offset + this.limit)
      this.addPiece(offset, cut)
      offset = avoidSurrogateSplit(this.source, cut - this.overlap)
    }
    if (span.end > offset) this.addPiece(offset, span.end)
  }

  finish(): readonly SectionSpan[] {
    this.flush()
    return this.spans
  }

  private addPiece(start: number, end: number): void {
    const first = this.pieces[0]
    if (first !== undefined && end - first.start > this.limit) {
      this.flush()
      const lastEnd = this.pieces.at(-1)?.end ?? start
      // Carry whole prior pieces only when the complete next span fits.
      const firstToKeep = this.pieces.findIndex(piece =>
        piece.start < start && lastEnd - piece.start <= this.overlap && end - piece.start <= this.limit)
      this.pieces = firstToKeep === -1 ? [] : this.pieces.slice(firstToKeep)
    }
    this.pieces.push({ start, end })
  }

  private flush(): void {
    const first = this.pieces[0]
    const last = this.pieces.at(-1)
    if (first === undefined || last === undefined) return
    const span = trimSpan(this.source, first.start, last.end)
    if (span.start < span.end) {
      this.spans.push({ ...span, ...(this.section === undefined ? {} : { section: this.section }) })
    }
  }
}

function lineIndex(offsets: readonly number[], sourceOffset: number): number {
  let low = 0
  let high = offsets.length
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2)
    if ((offsets[middle] ?? 0) <= sourceOffset) low = middle
    else high = middle
  }
  return low
}

async function projectLinesAsync(
  spans: readonly SectionSpan[],
  source: string,
  offsets: readonly number[],
  original?: readonly NumberedLine[],
  signal?: AbortSignal,
): Promise<KnowledgeChunk[]> {
  const chunks: KnowledgeChunk[] = []
  let index = 0
  for (const span of spans) {
    if (index > 0 && index % YIELD_EVERY_SPANS === 0) {
      await yieldToEventLoop()
      signal?.throwIfAborted()
    }
    index += 1
    const startIndex = lineIndex(offsets, span.start)
    const endIndex = lineIndex(offsets, span.end - 1)
    const firstLine = original?.[startIndex]
    const inheritedTableHeader = firstLine?.isTableHeaderRow === true ? undefined : firstLine?.tableHeader
    chunks.push({
      text: source.slice(span.start, span.end),
      startLine: firstLine?.lineNumber ?? startIndex + 1,
      endLine: original?.[endIndex]?.lineNumber ?? endIndex + 1,
      ...(span.section === undefined ? {} : { section: span.section }),
      ...(inheritedTableHeader === undefined ? {} : { tableHeader: inheritedTableHeader }),
    })
  }
  return chunks
}

async function packText(
  source: string,
  limit: number,
  markdown: boolean,
  signal?: AbortSignal,
): Promise<{ offsets: readonly number[]; spans: readonly SectionSpan[] }> {
  const packer = new ParagraphPacker(source, limit, true)
  const offsets: number[] = []
  const headings: { level: number; title: string }[] = []
  let paragraphStart: number | undefined
  let paragraphEnd = 0
  let fence: string | undefined

  const completeParagraph = (): void => {
    if (paragraphStart !== undefined) packer.add(paragraphStart, paragraphEnd)
    paragraphStart = undefined
  }
  for (let start = 0; start < source.length;) {
    const newline = source.indexOf('\n', start)
    const end = newline === -1 ? source.length : newline
    const line = source.slice(start, end)
    offsets.push(start)
    const fenceMatch = markdown ? FENCE.exec(line) : null
    const marker = fenceMatch?.[1]
    const heading = markdown && fence === undefined && marker === undefined ? ATX_HEADING.exec(line) : null
    if (marker !== undefined) {
      if (fence === undefined) fence = marker
      else if (marker[0] === fence[0] && marker.length >= fence.length && fenceMatch?.[2]?.trim() === '') fence = undefined
    }
    if (heading !== null) {
      completeParagraph()
      const level = heading[1]?.length ?? 1
      const title = headingTitle(line, heading[0].length)
      while ((headings.at(-1)?.level ?? 0) >= level) headings.pop()
      headings.push({ level, title })
      packer.beginSection(headings.map(item => item.title).filter(Boolean).join(' > ') || undefined)
    }
    if (fence === undefined && line.trim() === '') {
      completeParagraph()
    } else {
      paragraphStart ??= start
      paragraphEnd = end
    }
    start = end + 1
    if (offsets.length % YIELD_EVERY_LINES === 0) {
      await yieldToEventLoop()
      signal?.throwIfAborted()
    }
  }
  completeParagraph()
  return { offsets, spans: packer.finish() }
}

function detectMarkdownTableHeaders(source: string, offsets: readonly number[]): ReadonlyMap<number, string> {
  const result = new Map<number, string>()
  const lineAt = (idx: number): string => {
    const start = offsets[idx]
    if (start === undefined) return ''
    const nextStart = offsets[idx + 1]
    return nextStart === undefined ? source.slice(start) : source.slice(start, nextStart - 1)
  }
  let fence: string | undefined
  for (let i = 0; i < offsets.length; i += 1) {
    const line = lineAt(i)
    const fenceMatch = FENCE.exec(line)
    const marker = fenceMatch?.[1]
    if (marker !== undefined) {
      if (fence === undefined) fence = marker
      else if (marker[0] === fence[0] && marker.length >= fence.length && fenceMatch?.[2]?.trim() === '') fence = undefined
      continue
    }
    if (fence !== undefined || ATX_HEADING.test(line)) continue
    const trimmed = line.trim()
    if (!trimmed.includes('|') || trimmed.replace(/\|/gu, '').trim().length === 0) continue
    const delimiter = lineAt(i + 1).trim()
    if (!GFM_DELIMITER_ROW.test(delimiter)) continue
    const header = trimmed
      .replace(/^\||\|$/gu, '')
      .split('|')
      .map(cell => cell.trim())
      .join(' | ')
      .slice(0, 300)
    if (header.length === 0) continue
    let j = i + 1
    while (j < offsets.length) {
      const row = lineAt(j)
      if (FENCE.test(row) || ATX_HEADING.test(row) || !row.trim().includes('|')) break
      result.set(j, header)
      j += 1
    }
    i = j - 1
  }
  return result
}

/** Chunk decoded text with ATX section boundaries when requested.
 * @param source - Decoded source with normalized line endings.
 * @param limit - Maximum UTF-16 units per chunk.
 * @param markdown - Whether ATX headings and fences are recognized.
 * @param signal - Cancellation for import.
 * @returns Chunks with one-based original source lines.
 */
export async function chunkSourceText(source: string, limit: number, markdown: boolean, signal?: AbortSignal): Promise<KnowledgeChunk[]> {
  const { offsets, spans } = await packText(source, limit, markdown, signal)
  const chunks = await projectLinesAsync(spans, source, offsets, undefined, signal)
  if (!markdown || chunks.length === 0) return chunks
  const tableHeaders = detectMarkdownTableHeaders(source, offsets)
  if (tableHeaders.size === 0) return chunks
  return chunks.map((chunk) => {
    const startIdx = (chunk.startLine ?? 1) - 1
    const header = tableHeaders.get(startIdx)
    return header === undefined ? chunk : { ...chunk, tableHeader: header }
  })
}

/** Chunk one original page or slide without crossing its coordinates.
 * @param source - Extracted page text.
 * @param page - One-based page or slide.
 * @param limit - Maximum UTF-16 units per chunk.
 * @param section - Optional slide title.
 * @param signal - Cancellation for import.
 * @returns Chunks carrying the original page or slide number.
 */
export async function chunkSourcePage(
  source: string,
  page: number,
  limit: number,
  section?: string,
  signal?: AbortSignal,
): Promise<KnowledgeChunk[]> {
  const { spans } = await packText(source, limit, false, signal)
  const label = section === undefined ? undefined : sourceLabel(section)
  return spans.map(({ start, end }) => ({
    text: source.slice(start, end),
    page,
    ...(label === undefined ? {} : { section: label }),
  }))
}

/** Chunk ordered records within the same Word section or worksheet.
 * @param lines - Original paragraphs or rows with coordinates from their decoder.
 * @param limit - Maximum UTF-16 units per chunk.
 * @param signal - Cancellation for import.
 * @returns Chunks carrying original paragraph or row ranges.
 */
export async function chunkSourceLines(
  lines: readonly NumberedLine[],
  limit: number,
  signal?: AbortSignal,
): Promise<KnowledgeChunk[]> {
  const source = lines.map(line => line.text).join('\n')
  await yieldToEventLoop()
  signal?.throwIfAborted()
  const packer = new ParagraphPacker(source, limit, false)
  const offsets: number[] = []
  let offset = 0
  let section: string | undefined
  let previousLine = 0
  for (const line of lines) {
    if (line.section !== section || line.lineNumber <= previousLine) {
      section = line.section
      packer.beginSection(section)
    }
    previousLine = line.lineNumber
    offsets.push(offset)
    packer.add(offset, offset + line.text.length)
    offset += line.text.length + 1
    if (offsets.length % YIELD_EVERY_LINES === 0) {
      await yieldToEventLoop()
      signal?.throwIfAborted()
    }
  }
  await yieldToEventLoop()
  signal?.throwIfAborted()
  return projectLinesAsync(packer.finish(), source, offsets, lines, signal)
}
