/**
 * Multi-format and PDF document text extraction with page, section, and line-range citations.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/parsers
 */

import { extname } from 'node:path'
import {
  extractDocxLines,
  extractPptxSlides,
  extractScopedXlsxLines,
  extractXlsxLines,
  extractXlsxSheetNames,
  MAX_OFFICE_UNCOMPRESSED_BYTES,
  readPptxSlice,
} from './parsers-office.ts'
import {
  detectVisualDensePdfPage,
  extractPdfOutline,
  extractPdfPages,
  MAX_PDF_INDEX_PAGES,
  MAX_PDF_OUTLINE_DEPTH,
  MAX_PDF_OUTLINE_ENTRIES,
  MAX_PDF_PAGE_CHARS,
  MAX_PDF_TEXT_BYTES,
  PDF_OCR_REQUIRED_DIAGNOSTIC,
  readPdfSlice,
  recognizeBlankPdfPages,
  resolvePdfOutcomeStatusAndDiagnostic,
} from './parsers-pdf.ts'
import type { DetectVisualDensePdfPageOptions, ExtractedPdfPages, ExtractPdfPagesOptions } from './parsers-pdf.ts'
import { isStructuralTocChunk } from './bm25.ts'
import { decodeSourceText, decodeSourceTextAsync } from './shared/decode.ts'
import {
  annotateMarkdownLines,
  annotatePlainTextHeadings,
  detectHeuristicHeadingLine,
  extractCsvLines,
  extractPlainTextLines,
  slicePlainTextLines,
  TEXT_EXTENSIONS,
  yieldToEventLoop,
} from './parsers-tabular.ts'
import type { NumberedLine } from './parsers-tabular.ts'
import type {
  KnowledgeChunk,
  KnowledgeFileFormat,
  KnowledgeFileStatus,
  KnowledgeOcrPage,
  KnowledgeOutlineEntry,
  KnowledgeOutlineResult,
  KnowledgePdfOcr,
} from './types.ts'

export {
  detectVisualDensePdfPage,
  extractCsvLines,
  extractDocxLines,
  extractPdfOutline,
  extractPdfPages,
  extractPlainTextLines,
  extractPptxSlides,
  extractXlsxLines,
  extractXlsxSheetNames,
  MAX_OFFICE_UNCOMPRESSED_BYTES,
  MAX_PDF_INDEX_PAGES,
  MAX_PDF_OUTLINE_DEPTH,
  MAX_PDF_OUTLINE_ENTRIES,
  MAX_PDF_PAGE_CHARS,
  MAX_PDF_TEXT_BYTES,
  PDF_OCR_REQUIRED_DIAGNOSTIC,
  recognizeBlankPdfPages,
  resolvePdfOutcomeStatusAndDiagnostic,
  yieldToEventLoop,
}
export type { DetectVisualDensePdfPageOptions, ExtractedPdfPages, ExtractPdfPagesOptions, NumberedLine }

const DEFAULT_CHUNK_TARGET_CHARS = 1_000
const OVERLAP_RATIO = 0.15
/** Maximum outline entries returned by {@link extractDocumentOutline}. */
export const MAX_DOCUMENT_OUTLINE_ENTRIES = 200
const MAX_PDF_SECTION_CHARS = 200
const OUTLINE_MD_FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/u
const OUTLINE_MD_ATX_HEADING_PATTERN = /^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/u

/** Structured extraction result returned by {@link parseDocumentBytes}. */
export interface ParsedDocumentResult {
  /** Detected format family (falls back to `'text'` metadata tag when `status === 'unsupported'`). */
  readonly format: KnowledgeFileFormat
  /** Extraction outcome status. */
  readonly status: KnowledgeFileStatus
  /** Human-readable extraction diagnostic, including partial OCR. */
  readonly diagnostic?: string
  /** 1-based PDF page numbers without native or recognized text. */
  readonly blankPages?: readonly number[]
  /** Identity of the OCR provider attempted for the blank pages. */
  readonly ocrKey?: string
  /** Verified per-page OCR text used by this extraction. */
  readonly ocrPages?: readonly KnowledgeOcrPage[]
  /** Extracted searchable chunks (`[]` unless `status === 'indexed'`). */
  readonly chunks: readonly KnowledgeChunk[]
}

/** Options controlling chunk sizing during document extraction. */
export interface ParseDocumentOptions {
  /** Target characters per chunk (defaults to `1000`). */
  readonly chunkTargetChars?: number
  /** Cancellation for the owning index operation. */
  readonly signal?: AbortSignal
  /** Recognizer used when PDF text extraction leaves blank pages. */
  readonly pdfOcr?: KnowledgePdfOcr
}

/** Requested page or line range for {@link readDocumentSlice}. */
export interface DocumentSliceRequest {
  /** 1-based page or slide number (for PDF and PPTX). */
  readonly page?: number
  /** 1-based starting line, paragraph, or row number. */
  readonly startLine?: number
  /** 1-based ending line, paragraph, or row number (inclusive). */
  readonly endLine?: number
  /** Exact worksheet name for XLSX row ranges. */
  readonly sheet?: string
}

/** Extracted slice content and resolved coordinates returned by {@link readDocumentSlice}. */
export interface DocumentSliceOutput {
  /** Document format family. */
  readonly format: KnowledgeFileFormat
  /** Resolved 1-based page/slide number when sliced by page. */
  readonly page?: number
  /** Worksheet name when the slice targeted a specific XLSX sheet. */
  readonly sheet?: string
  /** Resolved 1-based start line/row/paragraph number when sliced by line range. */
  readonly startLine?: number
  /** Resolved 1-based end line/row/paragraph number when sliced by line range. */
  readonly endLine?: number
  /** Plain-text content of the requested slice. */
  readonly content: string
  /** Present when the slice used saved OCR text rather than the PDF text layer. */
  readonly ocr?: true
}

/**
 * Map a file path's lowercase extension to a supported {@link KnowledgeFileFormat}.
 * @param filePath - Relative or absolute path of a candidate file.
 * @returns Supported format family, or `undefined` when the extension is unsupported.
 */
export function detectKnowledgeFormat(filePath: string): KnowledgeFileFormat | undefined {
  const ext = extname(filePath).toLowerCase()
  switch (ext) {
    case '.pdf':
      return 'pdf'
    case '.docx':
      return 'docx'
    case '.pptx':
      return 'pptx'
    case '.xlsx':
      return 'xlsx'
    case '.csv':
      return 'csv'
    case '.tsv':
      return 'tsv'
    default:
      return TEXT_EXTENSIONS.has(ext) ? 'text' : undefined
  }
}

function splitsSurrogatePair(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1)
  const after = text.charCodeAt(offset)
  return before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF
}

function sliceWholeCharacters(text: string, start: number, end: number): string {
  // Keep the whole character in both windows when a boundary falls inside a pair.
  const first = splitsSurrogatePair(text, start) ? start - 1 : start
  const last = splitsSurrogatePair(text, end) ? end + 1 : end
  return text.slice(first, last)
}

function findSentenceAwareCut(text: string, start: number, hardMax: number): number | undefined {
  const minCut = start + Math.floor((hardMax - start) * 0.55)
  for (let idx = hardMax - 1; idx >= minCut; idx -= 1) {
    if ('。！？!?；;\n'.includes(text.charAt(idx))) {
      return idx + 1
    }
  }
  for (let idx = hardMax - 1; idx >= minCut; idx -= 1) {
    if (text.charAt(idx) === '.' && idx + 1 < text.length && /\s/u.test(text.charAt(idx + 1))) {
      return idx + 1
    }
  }
  for (let idx = hardMax - 1; idx >= minCut; idx -= 1) {
    if (/[\s，,]/u.test(text.charAt(idx))) {
      return idx + 1
    }
  }
  return undefined
}

function advanceNaturalOverlapOffset(text: string, prevOffset: number, cut: number, maxChars: number): number {
  const overlapChars = Math.floor(maxChars * OVERLAP_RATIO)
  let rawNext = Math.max(prevOffset + 1, cut - overlapChars)
  if (splitsSurrogatePair(text, rawNext)) rawNext -= 1
  rawNext = Math.max(prevOffset + 1, rawNext)

  for (let idx = rawNext; idx + 1 < cut; idx += 1) {
    const ch = text.charAt(idx)
    if ('。！？!?；;\n'.includes(ch) || (ch === '.' && /\s/u.test(text.charAt(idx + 1)))) {
      let aligned = idx + 1
      while (aligned < cut && /[ \t]/u.test(text.charAt(aligned))) aligned += 1
      if (aligned > prevOffset && aligned < cut) return aligned
    }
  }
  for (let idx = rawNext; idx + 1 < cut; idx += 1) {
    if (/\s/u.test(text.charAt(idx))) {
      const aligned = idx + 1
      if (aligned > prevOffset && aligned < cut) return aligned
    }
  }
  return rawNext
}

function sliceOverlappingWindows(
  source: string,
  maxChars: number,
  onChunk: (slice: string) => void,
): void {
  const step = Math.max(200, maxChars - Math.floor(maxChars * OVERLAP_RATIO))
  let offset = 0
  while (offset < source.length) {
    if (offset + maxChars >= source.length) {
      const tail = sliceWholeCharacters(source, offset, source.length).trim()
      if (tail.length > 0) onChunk(tail)
      break
    }
    const naturalCut = findSentenceAwareCut(source, offset, offset + maxChars)
    const end = naturalCut ?? (offset + maxChars)
    const slice = sliceWholeCharacters(source, offset, end).trim()
    if (slice.length > 0) onChunk(slice)
    offset = naturalCut === undefined
      ? offset + step
      : advanceNaturalOverlapOffset(source, offset, naturalCut, maxChars)
  }
}

function splitLongSingleLine(
  line: string,
  lineNumber: number,
  targetChars: number,
  section?: string,
  tableHeader?: string,
): KnowledgeChunk[] {
  const chunks: KnowledgeChunk[] = []
  const maxChars = Math.max(200, targetChars)
  sliceOverlappingWindows(line, maxChars, (slice) => {
    chunks.push({
      startLine: lineNumber,
      endLine: lineNumber,
      ...(section === undefined ? {} : { section }),
      ...(tableHeader === undefined ? {} : { tableHeader }),
      text: slice,
    })
  })
  return chunks
}

async function chunkNumberedLines(
  lines: readonly NumberedLine[],
  targetChars: number,
  withOverlap: boolean,
  signal?: AbortSignal,
): Promise<KnowledgeChunk[]> {
  signal?.throwIfAborted()
  const chunks: KnowledgeChunk[] = []
  const maxChars = Math.max(200, targetChars)
  const overlapBudget = withOverlap ? Math.floor(maxChars * OVERLAP_RATIO) : 0

  let index = 0
  let iterations = 0
  while (index < lines.length) {
    iterations += 1
    if (iterations % 1_000 === 0) {
      await yieldToEventLoop()
      signal?.throwIfAborted()
    }
    const first = lines[index]
    if (first === undefined) break
    if (first.text.trim().length === 0) {
      index += 1
      continue
    }

    if (first.text.length > maxChars * 1.25) {
      const inheritedHeader = first.isTableHeaderRow === true ? undefined : first.tableHeader
      chunks.push(...splitLongSingleLine(first.text, first.lineNumber, maxChars, first.section, inheritedHeader))
      index += 1
      continue
    }

    const activeSection = first.section
    const inTable = first.isTableHeaderRow === true || first.tableHeader !== undefined
    const chunkTableHeader = first.isTableHeaderRow === true ? undefined : first.tableHeader
    let activeTableHeader = first.tableHeader
    let endIndex = index
    let accumulatedChars = 0
    const collected: string[] = []

    while (endIndex < lines.length) {
      const candidate = lines[endIndex]
      if (candidate === undefined) break
      if (candidate.section !== activeSection && collected.length > 0) break

      if (collected.length > 0) {
        if (!inTable) {
          if (candidate.isTableHeaderRow === true || candidate.tableHeader !== undefined) break
        } else {
          if (candidate.isTableHeaderRow === true || candidate.tableHeader === undefined) break
          if (activeTableHeader !== undefined && candidate.tableHeader !== activeTableHeader) break
        }
        if (candidate.fenceGroupId !== undefined) {
          const prevFenceId = lines[endIndex - 1]?.fenceGroupId
          if (
            prevFenceId !== candidate.fenceGroupId
            && candidate.fenceGroupChars !== undefined
            && candidate.fenceGroupChars <= maxChars
            && accumulatedChars + 1 + candidate.fenceGroupChars > maxChars
          ) {
            break
          }
        }
      }

      const nextLen = accumulatedChars + (collected.length > 0 ? 1 : 0) + candidate.text.length
      if (collected.length > 0 && nextLen > maxChars) break
      if (inTable && activeTableHeader === undefined && candidate.tableHeader !== undefined) {
        activeTableHeader = candidate.tableHeader
      }
      collected.push(candidate.text)
      accumulatedChars = nextLen
      endIndex += 1
    }

    let lastNonEmptyOffset = collected.length - 1
    while (lastNonEmptyOffset > 0 && (collected[lastNonEmptyOffset]?.trim().length ?? 0) === 0) {
      lastNonEmptyOffset -= 1
    }
    const trimmedLines = collected.slice(0, lastNonEmptyOffset + 1)
    const lastIncluded = lines[index + lastNonEmptyOffset] ?? first
    const joined = trimmedLines.join('\n').trim()
    if (joined.length > 0) {
      chunks.push({
        startLine: first.lineNumber,
        endLine: lastIncluded.lineNumber,
        ...(activeSection === undefined ? {} : { section: activeSection }),
        ...(chunkTableHeader === undefined ? {} : { tableHeader: chunkTableHeader }),
        text: joined,
      })
    }

    if (endIndex >= lines.length) break

    if (overlapBudget > 0 && !inTable && endIndex - index > 1) {
      let overlapChars = 0
      let rewind = endIndex
      while (rewind - 1 > index) {
        const prev = lines[rewind - 1]
        if (prev === undefined || prev.section !== activeSection) break
        if (prev.isTableHeaderRow === true || prev.tableHeader !== undefined) break
        if (overlapChars + prev.text.length > overlapBudget) break
        overlapChars += prev.text.length
        rewind -= 1
      }
      const boundaryFence = lines[rewind]?.fenceGroupId
      if (boundaryFence !== undefined) {
        while (
          rewind < endIndex
          && lines[rewind]?.fenceGroupId === boundaryFence
          && rewind > index
          && lines[rewind - 1]?.fenceGroupId === boundaryFence
        ) {
          rewind += 1
        }
      }
      index = Math.max(index + 1, rewind)
    } else {
      index = endIndex
    }
  }

  return chunks
}

function chunkPageText(pageText: string, pageNumber: number, targetChars: number, section?: string): KnowledgeChunk[] {
  const trimmed = pageText.trim()
  if (trimmed.length === 0) return []
  const maxChars = Math.max(300, targetChars)
  if (trimmed.length <= maxChars * 1.35) {
    return [{
      page: pageNumber,
      ...(section === undefined ? {} : { section }),
      text: trimmed,
    }]
  }
  const chunks: KnowledgeChunk[] = []
  sliceOverlappingWindows(trimmed, maxChars, (windowText) => {
    chunks.push({
      page: pageNumber,
      ...(section === undefined ? {} : { section }),
      text: windowText,
    })
  })
  return chunks
}

function inferPdfHeuristicOutline(pages: readonly string[]): readonly KnowledgeOutlineEntry[] {
  const inferred: KnowledgeOutlineEntry[] = []
  for (let pageIdx = 0; pageIdx < pages.length; pageIdx += 1) {
    const pageText = pages[pageIdx]
    if (pageText === undefined || pageText.trim().length === 0) continue
    if (isStructuralTocChunk(undefined, pageText)) continue
    const lines = pageText.split('\n')
    let matchedOnPage = 0
    for (let i = 0; i < lines.length && matchedOnPage < 3; i += 1) {
      const line = lines[i]
      if (line === undefined) continue
      const heading = detectHeuristicHeadingLine(line)
      if (heading !== undefined) {
        inferred.push({
          title: heading.title,
          level: heading.level,
          page: pageIdx + 1,
        })
        matchedOnPage += 1
      }
    }
  }
  return inferred
}

/**
 * Map a native PDF outline tree (falling back to heuristic chapter/section heading inference when `/Outlines`
 * is absent) to 1-based page-range section breadcrumbs so downstream chunking populates `KnowledgeChunk.section`
 * and unlocks BM25F section-field boosting.
 * @param outline - Native PDF outline entries extracted via `doc.getOutline()`.
 * @param numPages - Total page count of the PDF document.
 * @param pages - Optional extracted per-page texts used for heuristic heading inference when `outline` is empty.
 * @returns Map from 1-based page number to active section breadcrumb string.
 */
export function buildPdfPageSectionMap(
  outline: readonly KnowledgeOutlineEntry[] | undefined,
  numPages: number,
  pages?: readonly string[],
): ReadonlyMap<number, string> {
  const result = new Map<number, string>()
  if (!Number.isSafeInteger(numPages) || numPages <= 0) {
    return result
  }
  const effectiveOutline = outline !== undefined && outline.length > 0
    ? outline
    : (pages !== undefined && pages.length > 0 ? inferPdfHeuristicOutline(pages) : [])
  if (effectiveOutline.length === 0) {
    return result
  }

  const stack: Array<{ readonly level: number; readonly title: string }> = []
  const pageAnchors = new Map<number, string[]>()

  for (const entry of effectiveOutline) {
    const title = entry.title.trim()
    if (title.length === 0) continue
    const level = Math.max(1, Math.min(MAX_PDF_OUTLINE_DEPTH, Math.trunc(entry.level)))
    while ((stack.at(-1)?.level ?? 0) >= level) stack.pop()
    stack.push({ level, title })

    if (entry.page !== undefined && Number.isSafeInteger(entry.page) && entry.page >= 1 && entry.page <= numPages) {
      const breadcrumb = stack.map(item => item.title).join(' > ').slice(0, MAX_PDF_SECTION_CHARS)
      const list = pageAnchors.get(entry.page)
      if (list === undefined) {
        pageAnchors.set(entry.page, [breadcrumb])
      } else {
        list.push(breadcrumb)
      }
    }
  }

  const sortedPages = [...pageAnchors.keys()].sort((a, b) => a - b)
  for (let i = 0; i < sortedPages.length; i += 1) {
    const startPage = sortedPages[i]
    if (startPage === undefined) continue
    const nextPage = sortedPages[i + 1]
    const endPage = nextPage !== undefined ? nextPage - 1 : numPages
    const rawSections = pageAnchors.get(startPage) ?? []

    const keptOnStartPage: string[] = []
    for (let j = 0; j < rawSections.length; j += 1) {
      const candidate = rawSections[j]
      if (candidate === undefined || keptOnStartPage.includes(candidate)) continue
      const supersededByChild = rawSections.slice(j + 1).some(later => later.startsWith(`${candidate} > `))
      if (!supersededByChild) keptOnStartPage.push(candidate)
    }

    const startPageSection = keptOnStartPage.join(' | ').slice(0, MAX_PDF_SECTION_CHARS)
    const carrySection = (keptOnStartPage.at(-1) ?? rawSections.at(-1) ?? '').slice(0, MAX_PDF_SECTION_CHARS)
    if (startPageSection.length > 0) {
      result.set(startPage, startPageSection)
    }
    if (carrySection.length > 0) {
      for (let page = startPage + 1; page <= endPage; page += 1) {
        result.set(page, carrySection)
      }
    }
  }

  return result
}

function stripOutlineTrailingAtxHashes(rawTitle: string): string {
  const trimmed = rawTitle.trimEnd()
  let end = trimmed.length
  while (end > 0 && trimmed.charAt(end - 1) === '#') end -= 1
  if (end === 0) return ''
  const sep = trimmed.charAt(end - 1)
  if (sep === ' ' || sep === '\t') return trimmed.slice(0, end).trim()
  return trimmed.trim()
}

function extractMarkdownOutline(lines: readonly NumberedLine[]): readonly KnowledgeOutlineEntry[] {
  const rawHeadings: Array<{ readonly title: string; readonly level: number; readonly startLine: number }> = []
  let activeFence: { readonly char: string; readonly len: number } | undefined

  for (const line of lines) {
    const fenceMatch = OUTLINE_MD_FENCE_PATTERN.exec(line.text)
    if (fenceMatch?.[1] !== undefined) {
      const marker = fenceMatch[1]
      const rest = fenceMatch[2] ?? ''
      if (activeFence === undefined) {
        activeFence = { char: marker.charAt(0), len: marker.length }
        continue
      }
      if (marker.charAt(0) === activeFence.char && marker.length >= activeFence.len && rest.trim() === '') {
        activeFence = undefined
        continue
      }
    }
    if (activeFence !== undefined) continue

    const headingMatch = OUTLINE_MD_ATX_HEADING_PATTERN.exec(line.text)
    if (headingMatch?.[1] !== undefined) {
      const level = headingMatch[1].length
      const title = stripOutlineTrailingAtxHashes(headingMatch[2] ?? '').slice(0, 120)
      if (title.length > 0) {
        rawHeadings.push({ title, level, startLine: line.lineNumber })
      }
    }
  }

  const lastLine = lines.at(-1)?.lineNumber ?? 1
  return rawHeadings.map((heading, idx) => {
    let endLine = lastLine
    for (let nextIdx = idx + 1; nextIdx < rawHeadings.length; nextIdx += 1) {
      const next = rawHeadings[nextIdx]
      if (next !== undefined && next.level <= heading.level) {
        endLine = Math.max(heading.startLine, next.startLine - 1)
        break
      }
    }
    return {
      title: heading.title,
      level: heading.level,
      startLine: heading.startLine,
      endLine,
    }
  })
}

function extractDocxOutline(lines: readonly NumberedLine[]): readonly KnowledgeOutlineEntry[] {
  const rawHeadings: Array<{ readonly title: string; readonly level: number; readonly startLine: number }> = []
  let lastSection: string | undefined

  for (const line of lines) {
    if (line.section === undefined || line.section === lastSection) continue
    lastSection = line.section
    const segments = line.section.split(' > ').map(seg => seg.trim()).filter(Boolean)
    const title = segments.at(-1)
    if (title !== undefined && title.length > 0) {
      rawHeadings.push({
        title: title.slice(0, 120),
        level: Math.max(1, Math.min(6, segments.length)),
        startLine: line.lineNumber,
      })
    }
  }

  const lastLine = lines.at(-1)?.lineNumber ?? 1
  return rawHeadings.map((heading, idx) => {
    let endLine = lastLine
    for (let nextIdx = idx + 1; nextIdx < rawHeadings.length; nextIdx += 1) {
      const next = rawHeadings[nextIdx]
      if (next !== undefined && next.level <= heading.level) {
        endLine = Math.max(heading.startLine, next.startLine - 1)
        break
      }
    }
    return {
      title: heading.title,
      level: heading.level,
      startLine: heading.startLine,
      endLine,
    }
  })
}

/**
 * Extract a unified, bounded structural outline (max 200 entries) from raw document bytes.
 * Supports native PDF TOC bookmarks, Markdown `#` heading trees, PPTX slide titles, XLSX worksheet lists, and DOCX headings.
 * @param relativePath - Workspace- or library-relative path used for format detection and result labeling.
 * @param bytes - Complete raw document bytes.
 * @param signal - Optional cancellation signal.
 * @returns Structured outline with capped entries and total count.
 */
export async function extractDocumentOutline(
  relativePath: string,
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<KnowledgeOutlineResult> {
  signal?.throwIfAborted()
  const format = detectKnowledgeFormat(relativePath)
  if (format === undefined) {
    throw new Error(`knowledge: 不支持提取该后缀文档的目录：${relativePath}`)
  }

  let allEntries: readonly KnowledgeOutlineEntry[]
  switch (format) {
    case 'pdf':
      allEntries = await extractPdfOutline(bytes, signal)
      break
    case 'text': {
      const isMarkdown = /\.(?:md|markdown|mdx)$/iu.test(relativePath)
      allEntries = isMarkdown
        ? extractMarkdownOutline(extractPlainTextLines(bytes))
        : extractDocxOutline(annotatePlainTextHeadings(extractPlainTextLines(bytes)))
      break
    }
    case 'pptx': {
      const slides = await extractPptxSlides(bytes, signal)
      allEntries = slides.map((slide) => {
        const firstLine = slide.text.split('\n')[0]?.trim()
        const title = firstLine !== undefined && firstLine.length > 0 ? firstLine.slice(0, 120) : `Slide ${slide.slideNumber}`
        return {
          title,
          level: 1,
          page: slide.slideNumber,
        }
      })
      break
    }
    case 'xlsx': {
      const sheets = await extractXlsxSheetNames(bytes, signal)
      allEntries = sheets.map(sheet => ({
        title: sheet,
        level: 1,
        sheet,
      }))
      break
    }
    case 'docx': {
      const lines = await extractDocxLines(bytes, signal)
      allEntries = extractDocxOutline(lines)
      break
    }
    case 'csv':
    case 'tsv':
      allEntries = []
      break
  }

  const totalEntries = allEntries.length
  const truncated = totalEntries > MAX_DOCUMENT_OUTLINE_ENTRIES
  const entries = truncated ? allEntries.slice(0, MAX_DOCUMENT_OUTLINE_ENTRIES) : allEntries
  return {
    path: relativePath,
    format,
    entries,
    ...(truncated ? { truncated: true } : {}),
    totalEntries,
  }
}

/**
 * Extract structured text chunks with page, section, or line-range citations from raw file bytes.
 * PDFs with neither native text nor accepted OCR text return `status: 'ocr_required'` with no chunks.
 * @param relativePath - Workspace-relative file path used for extension detection.
 * @param bytes - Complete file content bytes.
 * @param options - Optional chunk target character sizing.
 * @returns Structured parse outcome with status, optional diagnostic, and chunks.
 */
export async function parseDocumentBytes(
  relativePath: string,
  bytes: Uint8Array,
  options: ParseDocumentOptions = {},
): Promise<ParsedDocumentResult> {
  options.signal?.throwIfAborted()
  const format = detectKnowledgeFormat(relativePath)
  if (format === undefined) {
    return {
      format: 'text',
      status: 'unsupported',
      diagnostic: `不支持的知识库文件后缀：${extname(relativePath) || '(无后缀)'}`,
      chunks: [],
    }
  }

  const targetChars = options.chunkTargetChars ?? DEFAULT_CHUNK_TARGET_CHARS

  try {
    switch (format) {
      case 'pdf': {
        const pdfOpts = options.signal === undefined ? {} : { signal: options.signal }
        const { numPages, pages, blankPages, failedPages = [], outline } = await extractPdfPages(bytes, pdfOpts)
        const pageSections = buildPdfPageSectionMap(outline, numPages, pages)
        const provider = options.pdfOcr
        const ocr = provider !== undefined && blankPages.length > 0
          ? await recognizeBlankPdfPages(provider, bytes, blankPages, pages, options.signal)
          : undefined
        const recognized = new Map(ocr?.ocrPages.map(({ page, text }) => [page, text]))
        const unresolvedPages = blankPages.filter(page => !recognized.has(page))
        const chunks: KnowledgeChunk[] = []
        pages.forEach((pageText, idx) => {
          const page = idx + 1
          chunks.push(...chunkPageText(recognized.get(page) ?? pageText, page, targetChars, pageSections.get(page)))
        })
        const outcome = resolvePdfOutcomeStatusAndDiagnostic(
          failedPages,
          numPages,
          chunks.length > 0,
          unresolvedPages.length > 0,
          ocr?.diagnostic,
        )
        return {
          format: 'pdf',
          status: outcome.status,
          ...(outcome.diagnostic === undefined ? {} : { diagnostic: outcome.diagnostic }),
          ...(unresolvedPages.length > 0 ? { blankPages: unresolvedPages } : {}),
          ...(ocr === undefined || provider === undefined || outcome.status === 'error'
            ? {}
            : { ocrKey: provider.key, ocrPages: ocr.ocrPages }),
          chunks,
        }
      }
      case 'docx': {
        const lines = await extractDocxLines(bytes, options.signal)
        return {
          format: 'docx',
          status: 'indexed',
          chunks: await chunkNumberedLines(lines, targetChars, false, options.signal),
        }
      }
      case 'pptx': {
        const slides = await extractPptxSlides(bytes, options.signal)
        const chunks: KnowledgeChunk[] = []
        for (const slide of slides) {
          options.signal?.throwIfAborted()
          const firstLine = slide.text.split('\n')[0]?.trim()
          const section = firstLine !== undefined && firstLine.length > 0 ? firstLine.slice(0, 80) : `Slide ${slide.slideNumber}`
          chunks.push(...chunkPageText(slide.text, slide.slideNumber, targetChars, section))
        }
        return { format: 'pptx', status: 'indexed', chunks }
      }
      case 'xlsx': {
        const lines = await extractXlsxLines(bytes, options.signal)
        return {
          format: 'xlsx',
          status: 'indexed',
          chunks: await chunkNumberedLines(lines, targetChars, false, options.signal),
        }
      }
      case 'csv':
      case 'tsv': {
        const lines = await extractCsvLines(
          bytes,
          format,
          raw => decodeSourceTextAsync(raw, options.signal),
          options.signal,
        )
        return {
          format,
          status: 'indexed',
          chunks: await chunkNumberedLines(lines, targetChars, false, options.signal),
        }
      }
      case 'text': {
        const decoded = await decodeSourceTextAsync(bytes, options.signal)
        const linesRaw = decoded.split(/\r?\n/).map((line, idx) => ({ lineNumber: idx + 1, text: line }))
        const isMarkdown = /\.(?:md|markdown|mdx)$/iu.test(relativePath)
        let lines: readonly { readonly lineNumber: number; readonly text: string; readonly section?: string }[] = isMarkdown
          ? annotateMarkdownLines(linesRaw, Math.max(200, targetChars))
          : linesRaw
        if (!isMarkdown || !lines.some(line => line.section !== undefined)) {
          lines = annotatePlainTextHeadings(lines)
        }
        return {
          format: 'text',
          status: 'indexed',
          chunks: await chunkNumberedLines(lines, targetChars, true, options.signal),
        }
      }
    }
  } catch (error) {
    options.signal?.throwIfAborted()
    const message = error instanceof Error ? error.message : String(error)
    return {
      format,
      status: 'error',
      diagnostic: `解析 ${format.toUpperCase()} 失败：${message}`,
      chunks: [],
    }
  }
}

function sliceLinesByRange(
  lines: readonly NumberedLine[],
  startLine?: number,
  endLine?: number,
): { readonly startLine: number; readonly endLine: number; readonly content: string } {
  if (lines.length === 0) {
    return { startLine: 1, endLine: 1, content: '' }
  }
  const minLine = lines[0]?.lineNumber ?? 1
  const maxLine = lines[lines.length - 1]?.lineNumber ?? lines.length
  const resolvedStart = startLine === undefined ? minLine : Math.max(1, startLine)
  const resolvedEnd = endLine === undefined
    ? (startLine === undefined ? Math.min(maxLine, resolvedStart + 199) : resolvedStart + 49)
    : Math.max(resolvedStart, endLine)
  const selected = lines.filter(line => line.lineNumber >= resolvedStart && line.lineNumber <= resolvedEnd)
  return {
    startLine: resolvedStart,
    endLine: Math.min(resolvedEnd, maxLine),
    content: selected.map(line => line.text).join('\n'),
  }
}

/**
 * Read a cited `page` (for PDF or PPTX) or `startLine`–`endLine` slice directly from a workspace document's bytes.
 * @param relativePath - Workspace-relative file path.
 * @param bytes - Current raw bytes of the file on disk.
 * @param slice - Optional 1-based `page` or `startLine`–`endLine` range.
 * @param signal - Cancellation for the owning workspace request.
 * @param ocrPages - Saved OCR text already verified against the same PDF source revision.
 * @returns Extracted text slice and resolved page/line coordinates.
 */
export async function readDocumentSlice(
  relativePath: string,
  bytes: Uint8Array,
  slice: DocumentSliceRequest = {},
  signal?: AbortSignal,
  ocrPages?: readonly KnowledgeOcrPage[],
  knownBlankPages?: readonly number[],
): Promise<DocumentSliceOutput> {
  signal?.throwIfAborted()
  const format = detectKnowledgeFormat(relativePath)
  if (format === undefined) throw new Error(`knowledge: 不支持读取该后缀的知识库文件：${relativePath}`)
  return readSourceSlice(format, relativePath, bytes, slice, signal, ocrPages, decodeSourceText, knownBlankPages)
}

/**
 * Read the original file at the cited coordinates using the selected text decoder.
 * @param format - Detected document format.
 * @param relativePath - Workspace-relative path for diagnostics.
 * @param bytes - Raw file bytes.
 * @param slice - Requested page, worksheet, or line range.
 * @param signal - Optional cancellation signal.
 * @param ocrPages - Saved OCR pages verified for this revision.
 * @param decodeText - UTF-8 text decoder function.
 * @param knownBlankPages - Optional 1-based blank page numbers cached in manifest metadata.
 * @returns Extracted text slice and resolved coordinates.
 */
export async function readSourceSlice(
  format: KnowledgeFileFormat,
  relativePath: string,
  bytes: Uint8Array,
  slice: DocumentSliceRequest,
  signal?: AbortSignal,
  ocrPages?: readonly KnowledgeOcrPage[],
  decodeText: (bytes: Uint8Array) => string | Promise<string> = decodeSourceText,
  knownBlankPages?: readonly number[],
): Promise<DocumentSliceOutput> {
  signal?.throwIfAborted()
  if (slice.sheet !== undefined && format !== 'xlsx') throw new Error(`knowledge: sheet 仅适用于 XLSX 表格：${relativePath}`)

  const maxLine = slice.endLine !== undefined
    ? Math.max(slice.startLine === undefined ? 1 : Math.max(1, slice.startLine), slice.endLine)
    : (slice.startLine !== undefined
      ? Math.max(1, slice.startLine) + 49
      : (firstLine: number) => firstLine + 199)

  switch (format) {
    case 'pdf':
      return readPdfSlice(relativePath, bytes, slice.page, signal, ocrPages, knownBlankPages)
    case 'pptx':
      return readPptxSlice(relativePath, bytes, slice.page, signal)
    case 'docx': {
      const lines = await extractDocxLines(bytes, signal, maxLine)
      return { format: 'docx', ...sliceLinesByRange(lines, slice.startLine, slice.endLine) }
    }
    case 'xlsx': {
      const { lines, sheet } = await extractScopedXlsxLines(relativePath, bytes, slice.sheet, signal, maxLine)
      return {
        format: 'xlsx',
        ...(sheet === undefined ? {} : { sheet }),
        ...sliceLinesByRange(lines, slice.startLine, slice.endLine),
      }
    }
    case 'csv':
    case 'tsv': {
      const lines = await extractCsvLines(bytes, format, decodeText, signal, maxLine)
      return { format, ...sliceLinesByRange(lines, slice.startLine, slice.endLine) }
    }
    case 'text': {
      const textDecoder = (raw: Uint8Array): string => {
        const decoded = decodeText(raw)
        if (typeof decoded !== 'string') {
          throw new Error('knowledge: 文本切片解码器必须同步返回字符串。')
        }
        return decoded
      }
      return {
        format: 'text',
        ...slicePlainTextLines(bytes, slice.startLine, slice.endLine, textDecoder),
      }
    }
  }
}
