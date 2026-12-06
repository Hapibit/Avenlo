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
  MAX_OFFICE_UNCOMPRESSED_BYTES,
  readPptxSlice,
} from './parsers-office.ts'
import {
  extractPdfPages,
  MAX_PDF_INDEX_PAGES,
  MAX_PDF_PAGE_CHARS,
  MAX_PDF_TEXT_BYTES,
  PDF_OCR_REQUIRED_DIAGNOSTIC,
  readPdfSlice,
  recognizeBlankPdfPages,
} from './parsers-pdf.ts'
import type { ExtractedPdfPages, ExtractPdfPagesOptions } from './parsers-pdf.ts'
import {
  annotateMarkdownLines,
  decodeUtf8,
  extractCsvLines,
  extractPlainTextLines,
  TEXT_EXTENSIONS,
  yieldToEventLoop,
} from './parsers-tabular.ts'
import type { NumberedLine } from './parsers-tabular.ts'
import type { KnowledgeChunk, KnowledgeFileFormat, KnowledgeFileStatus, KnowledgeOcrPage, KnowledgePdfOcr } from './types.ts'

export {
  extractCsvLines,
  extractDocxLines,
  extractPdfPages,
  extractPlainTextLines,
  extractPptxSlides,
  extractXlsxLines,
  MAX_OFFICE_UNCOMPRESSED_BYTES,
  MAX_PDF_INDEX_PAGES,
  MAX_PDF_PAGE_CHARS,
  MAX_PDF_TEXT_BYTES,
  PDF_OCR_REQUIRED_DIAGNOSTIC,
  recognizeBlankPdfPages,
  yieldToEventLoop,
}
export type { ExtractedPdfPages, ExtractPdfPagesOptions, NumberedLine }

const DEFAULT_CHUNK_TARGET_CHARS = 1_000
const OVERLAP_RATIO = 0.15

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
        const { numPages, pages, blankPages } = await extractPdfPages(bytes, options.signal === undefined ? {} : { signal: options.signal })
        const provider = options.pdfOcr
        const ocr = provider !== undefined && blankPages.length > 0
          ? await recognizeBlankPdfPages(provider, bytes, blankPages, pages, options.signal)
          : undefined
        const recognized = new Map(ocr?.ocrPages.map(({ page, text }) => [page, text]))
        const unresolvedPages = blankPages.filter(page => !recognized.has(page))
        const chunks: KnowledgeChunk[] = []
        pages.forEach((pageText, idx) => {
          const page = idx + 1
          chunks.push(...chunkPageText(recognized.get(page) ?? pageText, page, targetChars))
        })
        const needsOcr = numPages > 0 && chunks.length === 0
        const diagnostic = ocr?.diagnostic ?? (needsOcr ? PDF_OCR_REQUIRED_DIAGNOSTIC : undefined)
        return {
          format: 'pdf',
          status: needsOcr ? 'ocr_required' : 'indexed',
          ...(diagnostic === undefined ? {} : { diagnostic }),
          ...(unresolvedPages.length > 0 ? { blankPages: unresolvedPages } : {}),
          ...(ocr === undefined || provider === undefined ? {} : { ocrKey: provider.key, ocrPages: ocr.ocrPages }),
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
        const lines = await extractCsvLines(bytes, format, decodeUtf8, options.signal)
        return {
          format,
          status: 'indexed',
          chunks: await chunkNumberedLines(lines, targetChars, false, options.signal),
        }
      }
      case 'text': {
        const rawLines = extractPlainTextLines(bytes)
        const isMarkdown = /\.(?:md|markdown|mdx)$/iu.test(relativePath)
        const lines = isMarkdown ? annotateMarkdownLines(rawLines, Math.max(200, targetChars)) : rawLines
        return {
          format: 'text',
          status: 'indexed',
          chunks: await chunkNumberedLines(lines, targetChars, true),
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
): Promise<DocumentSliceOutput> {
  signal?.throwIfAborted()
  const format = detectKnowledgeFormat(relativePath)
  if (format === undefined) {
    throw new Error(`knowledge: 不支持读取该后缀的知识库文件：${relativePath}`)
  }
  return readSourceSlice(format, relativePath, bytes, slice, signal, ocrPages)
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
 * @returns Extracted text slice and resolved coordinates.
 */
export async function readSourceSlice(
  format: KnowledgeFileFormat,
  relativePath: string,
  bytes: Uint8Array,
  slice: DocumentSliceRequest,
  signal?: AbortSignal,
  ocrPages?: readonly KnowledgeOcrPage[],
  decodeText = decodeUtf8,
): Promise<DocumentSliceOutput> {
  signal?.throwIfAborted()
  if (slice.sheet !== undefined && format !== 'xlsx') {
    throw new Error(`knowledge: sheet 仅适用于 XLSX 表格：${relativePath}`)
  }

  switch (format) {
    case 'pdf':
      return readPdfSlice(relativePath, bytes, slice.page, signal, ocrPages)
    case 'pptx':
      return readPptxSlice(relativePath, bytes, slice.page, signal)
    case 'docx': {
      const lines = await extractDocxLines(bytes, signal)
      return { format: 'docx', ...sliceLinesByRange(lines, slice.startLine, slice.endLine) }
    }
    case 'xlsx': {
      const { lines, sheet } = await extractScopedXlsxLines(relativePath, bytes, slice.sheet, signal)
      return {
        format: 'xlsx',
        ...(sheet === undefined ? {} : { sheet }),
        ...sliceLinesByRange(lines, slice.startLine, slice.endLine),
      }
    }
    case 'csv':
    case 'tsv': {
      const lines = await extractCsvLines(bytes, format, decodeText, signal)
      return { format, ...sliceLinesByRange(lines, slice.startLine, slice.endLine) }
    }
    case 'text': {
      const lines = extractPlainTextLines(bytes, decodeText)
      return { format: 'text', ...sliceLinesByRange(lines, slice.startLine, slice.endLine) }
    }
  }
}
