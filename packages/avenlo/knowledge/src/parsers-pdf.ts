/**
 * PDF text extraction, per-page slice resolution, and local OCR coordination.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/parsers-pdf
 */

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import { reportKnowledgeUnexpectedFallback } from './events.ts'
import type { KnowledgeOcrPage, KnowledgeOutlineEntry, KnowledgePdfOcr } from './types.ts'

const require = createRequire(import.meta.url)
const PDFJS_DIST_DIR = dirname(require.resolve('pdfjs-dist/package.json'))

function toPdfFactoryDir(dirPath: string): string {
  // Pass forward-slash filesystem paths (never file:// URLs) because pdfjs-dist's Node loader forwards strings to fs.readFile.
  return `${dirPath.replace(/\\/g, '/').replace(/\/+$/, '')}/`
}

const PDFJS_CMAP_URL = toPdfFactoryDir(join(PDFJS_DIST_DIR, 'cmaps'))
const PDFJS_STANDARD_FONT_URL = toPdfFactoryDir(join(PDFJS_DIST_DIR, 'standard_fonts'))

/** Diagnostic recorded when a valid PDF has pages with zero extractable text characters. */
export const PDF_OCR_REQUIRED_DIAGNOSTIC = 'PDF 无可提取文本层（可能为扫描件），当前未启用 OCR，未入正文索引'

/** Maximum original page count eligible for full PDF indexing and OCR. */
export const MAX_PDF_INDEX_PAGES = 500
/** Maximum number of blank pages sent to a single local PDF OCR invocation checkpoint batch. */
export const MAX_OCR_BATCH_PAGES = 10
/** Maximum text length accepted from one native or recognized PDF page. */
export const MAX_PDF_PAGE_CHARS = 1_000_000
/** Shared UTF-8 budget for the native and recognized text of one PDF. */
export const MAX_PDF_TEXT_BYTES = 4 * 1024 * 1024
/** Maximum recursive nesting depth walked when extracting native PDF bookmarks. */
export const MAX_PDF_OUTLINE_DEPTH = 6
/** Maximum bookmark entries collected from one PDF outline tree. */
export const MAX_PDF_OUTLINE_ENTRIES = 500
const MAX_PDF_OUTLINE_TITLE_CHARS = 200
const DEFAULT_VISUAL_DENSE_MIN_TEXT_CHARS = 60

const VISUAL_CAPTION_PATTERN = new RegExp(
  '(?:^|\\n)\\s*(?:Figure|Fig\\.?|Table|Chart|Diagram|Exhibit|Plate'
  + '|图|表|附图|附表|流程图|架构图|示意图)\\s*[-.:：]?\\s*\\d+(?:[.-]\\d+)?',
  'giu',
)
const MATH_SYMBOL_PATTERN = /[∑∏∫∮∂∇√∞≈≠≤≥±×÷∈∉⊂⊃∪∩∀∃⇒⇔→←↔αβγδεζηθλμνξπρστυφχψωΔΣΩ‖]/gu
const MATH_EXPR_PATTERN = new RegExp(
  '(?:\\\\(?:frac|sum|int|sqrt|alpha|beta|gamma|theta|lambda|sigma|partial|nabla|cdot|times|leq|geq|approx)\\b'
  + '|\\b(?:Eq\\.|Equation)\\s*\\(?\\d+(?:\\.\\d+)?\\)?'
  + '|(?:公式|式)\\s*[（(]?\\d+(?:\\.\\d+)?[）)]?)',
  'giu',
)
const PROSE_SENTENCE_END_PATTERN = /[。！？!?；;.]$/u

/** Options for {@link extractPdfPages}. */
export interface ExtractPdfPagesOptions {
  /** Optional 1-based page number to read directly without decoding unrelated pages. */
  readonly targetPage?: number
  /** Lower the full-document page budget while preserving direct citation reads. */
  readonly maxPages?: number
  /** Stop decoding when the owning workspace request is cancelled. */
  readonly signal?: AbortSignal
}

/** Optional heuristic thresholds for {@link detectVisualDensePdfPage}. */
export interface DetectVisualDensePdfPageOptions {
  /** Pages with fewer non-whitespace characters than this threshold are flagged as sparse/visual-dense (defaults to `60`). */
  readonly minTextChars?: number
  /** When `true`, indicates the page text came from OCR recognition and should be treated as visual-sensitive. */
  readonly ocr?: boolean
}

/** Result returned by {@link extractPdfPages}. */
export interface ExtractedPdfPages {
  /** Total page count declared by the PDF document. */
  readonly numPages: number
  /** Extracted plain text per requested page (`[targetPage]` when `targetPage` is valid, or indexed prefix `1..limit`). */
  readonly pages: readonly string[]
  /** 1-based page numbers among the inspected pages that yielded zero non-whitespace characters. */
  readonly blankPages: readonly number[]
  /** 1-based page numbers whose extraction failed and were skipped without failing healthy pages. */
  readonly failedPages?: readonly number[]
  /** Present when a document exceeded {@link MAX_PDF_INDEX_PAGES} and only the prefix up to this page was indexed. */
  readonly truncatedAtPage?: number
  /** Native PDF bookmark outline mapped to 1-based page numbers when full document extraction runs. */
  readonly outline?: readonly KnowledgeOutlineEntry[]
}

interface RawPdfOutlineNode {
  readonly title?: unknown
  readonly dest?: unknown
  readonly items?: unknown
}

function isRawPdfOutlineNode(value: unknown): value is RawPdfOutlineNode {
  return typeof value === 'object' && value !== null
}

function isPdfRefProxy(value: unknown): value is { num: number; gen: number } {
  if (typeof value !== 'object' || value === null || !('num' in value) || !('gen' in value)) {
    return false
  }
  return typeof value.num === 'number'
    && Number.isSafeInteger(value.num)
    && typeof value.gen === 'number'
    && Number.isSafeInteger(value.gen)
}

const PDF_RANGE_CHUNK_BYTES = 64 * 1024
/** Maximum single byte range serviced by {@link BytesPdfRangeTransport} (4 MiB). */
export const MAX_PDF_RANGE_REQUEST_BYTES = 4 * 1024 * 1024

/**
 * In-memory `PDFDataRangeTransport` serving bounded slices from a shared `Uint8Array`
 * without detaching the caller's underlying `ArrayBuffer`.
 */
export class BytesPdfRangeTransport extends pdfjs.PDFDataRangeTransport {
  private readonly source: Uint8Array

  /**
   * @param bytes - Complete PDF byte buffer kept intact across range requests.
   */
  constructor(bytes: Uint8Array) {
    super(bytes.byteLength, null)
    this.source = bytes
  }

  /**
   * Service a PDF.js byte-range request with strict finite, non-negative, and 4 MiB bounds.
   * @param begin - Requested inclusive start byte offset.
   * @param end - Requested exclusive end byte offset.
   */
  override requestDataRange(begin: number, end: number): void {
    const total = this.source.byteLength
    if (!Number.isFinite(begin)) {
      const clampedStart = begin === Number.POSITIVE_INFINITY ? total : 0
      this.onDataRange(clampedStart, this.source.slice(clampedStart, clampedStart))
      return
    }
    const start = Math.max(0, Math.min(Math.trunc(begin), total))
    const rawStop = Number.isFinite(end)
      ? Math.trunc(end)
      : (end === Number.POSITIVE_INFINITY ? total : start)
    const boundedStop = Math.max(start, Math.min(rawStop, total))
    const stop = Math.min(boundedStop, start + MAX_PDF_RANGE_REQUEST_BYTES)
    this.onDataRange(start, this.source.slice(start, stop))
  }
}

function createPdfInitParams(bytes: Uint8Array) {
  return {
    range: new BytesPdfRangeTransport(bytes),
    length: bytes.byteLength,
    rangeChunkSize: PDF_RANGE_CHUNK_BYTES,
    disableAutoFetch: true,
    disableStream: true,
    useSystemFonts: true,
    isEvalSupported: false,
    disableFontFace: true,
    cMapUrl: PDFJS_CMAP_URL,
    cMapPacked: true,
    standardFontDataUrl: PDFJS_STANDARD_FONT_URL,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  }
}

async function resolvePdfOutlineDestPage(
  doc: pdfjs.PDFDocumentProxy,
  dest: string | readonly unknown[] | null,
  wait: <T>(value: Promise<T>) => Promise<T>,
  namedCache: Map<string, number | undefined>,
  refCache: Map<string, number | undefined>,
  signal?: AbortSignal,
): Promise<number | undefined> {
  if (dest === null) return undefined
  signal?.throwIfAborted()

  let explicitDest: readonly unknown[] | null = null
  if (typeof dest === 'string') {
    if (namedCache.has(dest)) return namedCache.get(dest)
    try {
      explicitDest = await wait(doc.getDestination(dest))
    } catch {
      signal?.throwIfAborted()
      namedCache.set(dest, undefined)
      return undefined
    }
  } else if (Array.isArray(dest)) {
    explicitDest = dest
  }

  if (!Array.isArray(explicitDest) || explicitDest.length === 0) {
    if (typeof dest === 'string') namedCache.set(dest, undefined)
    return undefined
  }

  const targetRef: unknown = explicitDest[0]
  let pageNumber: number | undefined
  if (typeof targetRef === 'number') {
    if (Number.isSafeInteger(targetRef) && targetRef >= 0 && targetRef < doc.numPages) {
      pageNumber = targetRef + 1
    }
  } else if (isPdfRefProxy(targetRef)) {
    const cacheKey = `${targetRef.num}:${targetRef.gen}`
    if (refCache.has(cacheKey)) {
      pageNumber = refCache.get(cacheKey)
    } else {
      try {
        const pageIndex = await wait(doc.getPageIndex(targetRef))
        if (Number.isSafeInteger(pageIndex) && pageIndex >= 0 && pageIndex < doc.numPages) {
          pageNumber = pageIndex + 1
        }
      } catch {
        signal?.throwIfAborted()
        pageNumber = undefined
      }
      refCache.set(cacheKey, pageNumber)
    }
  }

  if (typeof dest === 'string') namedCache.set(dest, pageNumber)
  return pageNumber
}

async function extractPdfOutlineFromDoc(
  doc: pdfjs.PDFDocumentProxy,
  wait: <T>(value: Promise<T>) => Promise<T>,
  signal?: AbortSignal,
): Promise<readonly KnowledgeOutlineEntry[]> {
  try {
    signal?.throwIfAborted()
    const rawOutline: unknown = await wait(doc.getOutline())
    if (!Array.isArray(rawOutline) || rawOutline.length === 0) return []

    const entries: KnowledgeOutlineEntry[] = []
    const visited = new WeakSet<object>()
    const namedCache = new Map<string, number | undefined>()
    const refCache = new Map<string, number | undefined>()

    const walk = async (nodes: readonly unknown[], level: number): Promise<void> => {
      if (level > MAX_PDF_OUTLINE_DEPTH || entries.length >= MAX_PDF_OUTLINE_ENTRIES) return
      for (const rawNode of nodes) {
        signal?.throwIfAborted()
        if (entries.length >= MAX_PDF_OUTLINE_ENTRIES) break
        if (!isRawPdfOutlineNode(rawNode) || visited.has(rawNode)) continue
        visited.add(rawNode)

        const title = typeof rawNode.title === 'string'
          ? rawNode.title.replace(/\s+/gu, ' ').trim().slice(0, MAX_PDF_OUTLINE_TITLE_CHARS)
          : ''
        const dest = typeof rawNode.dest === 'string' || Array.isArray(rawNode.dest) ? rawNode.dest : null
        if (title.length > 0) {
          const page = await resolvePdfOutlineDestPage(doc, dest, wait, namedCache, refCache, signal)
          entries.push({
            title,
            level,
            ...(page === undefined ? {} : { page }),
          })
        }
        if (
          level < MAX_PDF_OUTLINE_DEPTH
          && entries.length < MAX_PDF_OUTLINE_ENTRIES
          && Array.isArray(rawNode.items)
          && rawNode.items.length > 0
        ) {
          await walk(rawNode.items, level + 1)
        }
      }
    }

    await walk(rawOutline, 1)
    return entries
  } catch {
    signal?.throwIfAborted()
    return []
  }
}

/**
 * Heuristically detect whether an extracted PDF page is likely visual-dense (charts, figures, equations,
 * dense numeric tables, multi-column fragments, or scanned/OCR pages) with zero external dependencies.
 * @param pageText - Extracted plain text of a single PDF page.
 * @param options - Optional minimum character threshold and OCR marker.
 * @returns `true` when the page likely contains charts, formulas, dense tables, or scanned imagery.
 */
export function detectVisualDensePdfPage(
  pageText: string,
  options: DetectVisualDensePdfPageOptions = {},
): boolean {
  if (options.ocr === true) return true
  const rawLimit = options.minTextChars
  const minTextChars = rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit >= 0
    ? rawLimit
    : DEFAULT_VISUAL_DENSE_MIN_TEXT_CHARS
  const trimmed = pageText.trim()
  const nonWsChars = trimmed.replace(/\s+/gu, '').length
  if (nonWsChars < minTextChars) return true

  const captionMatches = trimmed.match(VISUAL_CAPTION_PATTERN)?.length ?? 0
  if (captionMatches >= 2 || (captionMatches >= 1 && nonWsChars < 280)) return true

  const mathSymbolCount = trimmed.match(MATH_SYMBOL_PATTERN)?.length ?? 0
  const mathExprCount = trimmed.match(MATH_EXPR_PATTERN)?.length ?? 0
  if (
    mathSymbolCount >= 4
    || mathExprCount >= 2
    || (mathSymbolCount >= 3 && mathSymbolCount / nonWsChars >= 0.03)
  ) {
    return true
  }

  const lines = trimmed.split('\n').map(line => line.trim()).filter(line => line.length > 0)
  let pipeTableRows = 0
  let shortLines = 0
  let proseLines = 0
  for (const line of lines) {
    const pipeCount = (line.match(/\|/gu) ?? []).length
    if (pipeCount >= 2) pipeTableRows += 1
    const compactLen = line.replace(/\s+/gu, '').length
    if (compactLen <= 18) shortLines += 1
    if (compactLen >= 20 && PROSE_SENTENCE_END_PATTERN.test(line)) proseLines += 1
  }
  if (pipeTableRows >= 3) return true

  const numericSymbolCount = (trimmed.match(/[0-9%％.,+-]/gu) ?? []).length
  if (numericSymbolCount / nonWsChars >= 0.35) return true

  if (lines.length >= 12) {
    const avgNonWsPerLine = nonWsChars / lines.length
    if (shortLines / lines.length >= 0.75 && avgNonWsPerLine <= 18 && proseLines / lines.length < 0.2) {
      return true
    }
  }

  return false
}

function createPdfAbortRace(signal?: AbortSignal): {
  readonly wait: <T>(value: Promise<T>) => Promise<T>
  readonly detach: () => void
} {
  const cancelled = signal === undefined ? undefined : Promise.withResolvers<never>()
  cancelled?.promise.catch((error: unknown) => {
    if (signal?.aborted !== true) reportKnowledgeUnexpectedFallback('pdf-abort-sentinel', error)
  })
  const onAbort = (): void => { cancelled?.reject(signal?.reason) }
  signal?.addEventListener('abort', onAbort, { once: true })
  return {
    wait: <T>(value: Promise<T>): Promise<T> => cancelled === undefined ? value : Promise.race([value, cancelled.promise]),
    detach: (): void => { signal?.removeEventListener('abort', onAbort) },
  }
}

async function destroyPdfTaskBestEffort(loadingTask: pdfjs.PDFDocumentLoadingTask, signal?: AbortSignal): Promise<void> {
  try {
    await loadingTask.destroy()
  } catch (error: unknown) {
    // Ignore secondary pdfjs worker teardown errors so primary extraction/abort errors surface cleanly.
    if (signal?.aborted !== true) reportKnowledgeUnexpectedFallback('pdf-task-destroy', error)
  }
}

/**
 * Extract the native PDF bookmark outline tree mapped to 1-based page numbers without decoding page bodies.
 * Bounded to 6 levels deep and 500 entries; silently returns `[]` when no outline exists or bookmark parsing fails.
 * @param bytes - Complete PDF file bytes.
 * @param signal - Optional cancellation signal.
 * @returns Ordered native PDF outline entries.
 */
export async function extractPdfOutline(
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<readonly KnowledgeOutlineEntry[]> {
  signal?.throwIfAborted()
  const loadingTask = pdfjs.getDocument(createPdfInitParams(bytes))
  const { wait, detach } = createPdfAbortRace(signal)
  try {
    const doc = await wait(loadingTask.promise)
    return await extractPdfOutlineFromDoc(doc, wait, signal)
  } catch (error: unknown) {
    signal?.throwIfAborted()
    if (error instanceof Error && error.name === 'PasswordException') {
      throw new Error('PDF 已加密或需要密码，请解锁后重新读取或同步。', { cause: error })
    }
    return []
  } finally {
    detach()
    await destroyPdfTaskBestEffort(loadingTask, signal)
  }
}

async function readSinglePdfPageText(doc: pdfjs.PDFDocumentProxy, pageNumber: number): Promise<string> {
  const page = await doc.getPage(pageNumber)
  try {
    const content = await page.getTextContent()
    const parts: string[] = []
    let characters = 0
    for (const item of content.items) {
      if ('str' in item) {
        characters += item.str.length + 1
        if (characters > MAX_PDF_PAGE_CHARS) throw new Error('PDF 单页正文超过解析上限。')
        parts.push(item.str)
        parts.push(item.hasEOL ? '\n' : ' ')
      }
    }
    return parts
      .join('')
      .split('\n')
      .map(line => line.replace(/[ \t]+/g, ' ').trim())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  } finally {
    try {
      page.cleanup()
    } catch (cleanupError: unknown) {
      // Ignore secondary pdfjs page cleanup failures.
      reportKnowledgeUnexpectedFallback('pdf-page-cleanup', cleanupError)
    }
  }
}

/**
 * Format partial or total PDF page failure warnings together with OCR / blank-page diagnostics.
 * @param failedPages - 1-based page numbers that failed extraction.
 * @param numPages - Declared total page count of the PDF document.
 * @param hasChunks - Whether at least one chunk was extracted from healthy or OCR pages.
 * @param hasUnresolvedBlankPages - Whether blank scan pages remain unresolved.
 * @param ocrDiagnostic - Optional OCR provider diagnostic.
 * @returns Combined status (`'indexed' | 'ocr_required' | 'error'`) and human-readable diagnostic.
 */
export function resolvePdfOutcomeStatusAndDiagnostic(
  failedPages: readonly number[],
  numPages: number,
  hasChunks: boolean,
  hasUnresolvedBlankPages: boolean,
  ocrDiagnostic?: string,
  truncatedAtPage?: number,
): { readonly status: 'indexed' | 'ocr_required' | 'error'; readonly diagnostic?: string } {
  const inspectedPages = truncatedAtPage === undefined
    ? Math.min(numPages, MAX_PDF_INDEX_PAGES)
    : Math.min(numPages, Math.max(0, truncatedAtPage))
  const allPagesFailed = inspectedPages > 0 && !hasChunks && !hasUnresolvedBlankPages && failedPages.length >= inspectedPages
  const pagePreview = failedPages.length <= 6
    ? failedPages.join('、')
    : `${failedPages.slice(0, 6).join('、')} 等共 ${String(failedPages.length)} 页`
  if (allPagesFailed) {
    return {
      status: 'error',
      diagnostic: `解析 PDF 失败：第 ${pagePreview} 页均解析异常，无可用正文。`,
    }
  }
  const truncatedByBytes = truncatedAtPage !== undefined && truncatedAtPage < MAX_PDF_INDEX_PAGES
  const needsOcr = inspectedPages > 0 && !hasChunks && (!truncatedByBytes || hasUnresolvedBlankPages)
  const truncationWarning = truncatedByBytes
    ? (truncatedAtPage > 0
      ? `PDF 共 ${String(numPages)} 页，正文超过全文索引容量上限（${String(MAX_PDF_TEXT_BYTES / (1024 * 1024))} MiB），已在第 ${String(truncatedAtPage)} 页边界截断索引，后续页仍可按页码读取。`
      : `PDF 共 ${String(numPages)} 页，第 1 页正文即超过全文索引容量上限（${String(MAX_PDF_TEXT_BYTES / (1024 * 1024))} MiB），未入全文索引，仍可按页码读取。`)
    : (numPages > MAX_PDF_INDEX_PAGES
      ? `PDF 共 ${String(numPages)} 页，超过全文索引页数上限（${String(MAX_PDF_INDEX_PAGES)} 页），已仅索引前 ${String(MAX_PDF_INDEX_PAGES)} 页，其余页仍可按页码读取。`
      : undefined)
  const failWarning = failedPages.length > 0
    ? `部分 PDF 页面解析失败已隔离跳过（第 ${pagePreview} 页），已保留其余可用页面内容。`
    : undefined
  const baseDiagnostic = ocrDiagnostic ?? (needsOcr ? PDF_OCR_REQUIRED_DIAGNOSTIC : undefined)
  const combined = [baseDiagnostic, truncationWarning, failWarning]
    .filter((part): part is string => part !== undefined)
    .join('；')
  const zeroIndexedAtFirstPage = truncatedAtPage === 0 && !hasChunks
  return {
    status: zeroIndexedAtFirstPage ? 'error' : (needsOcr ? 'ocr_required' : 'indexed'),
    ...(combined.length > 0 ? { diagnostic: combined } : {}),
  }
}

/**
 * Extract normalized plain text from a PDF byte buffer, supporting a fast single-page read path via `options.targetPage`
 * and recording 1-based `blankPages` for scanned or hybrid PDFs.
 * @param bytes - Complete PDF file bytes.
 * @param options - Optional single-page target selector.
 * @returns Total page count, extracted page texts, and 1-based blank page numbers.
 */
export async function extractPdfPages(
  bytes: Uint8Array,
  options: ExtractPdfPagesOptions = {},
): Promise<ExtractedPdfPages> {
  const { signal, targetPage } = options
  signal?.throwIfAborted()
  const loadingTask = pdfjs.getDocument(createPdfInitParams(bytes))
  const { wait, detach } = createPdfAbortRace(signal)
  try {
    const doc = await wait(loadingTask.promise)
    if (targetPage !== undefined) {
      if (doc.numPages === 0 || targetPage < 1 || targetPage > doc.numPages) {
        return { numPages: doc.numPages, pages: [], blankPages: [] }
      }
      const singleText = await wait(readSinglePdfPageText(doc, targetPage))
      return {
        numPages: doc.numPages,
        pages: [singleText],
        blankPages: singleText.length === 0 ? [targetPage] : [],
      }
    }

    const requestedLimit = options.maxPages
    const explicitMaxPages = requestedLimit !== undefined && Number.isSafeInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(MAX_PDF_INDEX_PAGES, requestedLimit)
      : undefined
    if (explicitMaxPages !== undefined && doc.numPages > explicitMaxPages) {
      throw new Error(`PDF 超过全文索引页数上限（${explicitMaxPages} 页），仍可读取指定页。`)
    }
    const pageLimit = explicitMaxPages ?? Math.min(doc.numPages, MAX_PDF_INDEX_PAGES)
    let truncatedAtPage = doc.numPages > pageLimit ? pageLimit : undefined
    const pages: string[] = []
    const blankPages: number[] = []
    const failedPages: number[] = []
    let textBytes = 0
    for (let pageNumber = 1; pageNumber <= pageLimit; pageNumber += 1) {
      signal?.throwIfAborted()
      let normalized: string
      try {
        normalized = await wait(readSinglePdfPageText(doc, pageNumber))
      } catch (pageError: unknown) {
        signal?.throwIfAborted()
        if (pageError instanceof Error && pageError.name === 'PasswordException') {
          throw pageError
        }
        failedPages.push(pageNumber)
        pages.push('')
        continue
      }
      const pageBytes = Buffer.byteLength(normalized, 'utf8')
      if (textBytes + pageBytes > MAX_PDF_TEXT_BYTES) {
        // Gracefully stop indexing at the page boundary; later pages remain directly readable via readPdfSlice.
        truncatedAtPage = pages.length === 0 ? 0 : pageNumber - 1
        break
      }
      textBytes += pageBytes
      if (normalized.length === 0) {
        blankPages.push(pageNumber)
      }
      pages.push(normalized)
    }
    const outline = await extractPdfOutlineFromDoc(doc, wait, signal)
    return {
      numPages: doc.numPages,
      pages,
      blankPages,
      ...(failedPages.length === 0 ? {} : { failedPages }),
      ...(truncatedAtPage === undefined ? {} : { truncatedAtPage }),
      outline,
    }
  } catch (error: unknown) {
    if (error instanceof Error && error.name === 'PasswordException') {
      throw new Error('PDF 已加密或需要密码，请解锁后重新读取或同步。', { cause: error })
    }
    throw error
  } finally {
    detach()
    await destroyPdfTaskBestEffort(loadingTask, signal)
  }
}

function normalizeOcrPage(value: unknown): KnowledgeOcrPage | undefined {
  if (value === null || typeof value !== 'object' || !('page' in value) || !('text' in value)) return undefined
  const { page, text } = value
  if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1
    || typeof text !== 'string' || text.length > MAX_PDF_PAGE_CHARS) return undefined
  const body = text.trim()
  return body.length === 0 ? undefined : { page, text: body }
}

function applyRecognizedBatch(
  response: readonly unknown[],
  requested: readonly number[],
  byPage: Map<number, KnowledgeOcrPage>,
  duplicates: Set<number>,
): boolean {
  let invalid = false
  const requestedPages = new Set(requested)
  for (const value of response) {
    const recognized = normalizeOcrPage(value)
    if (recognized === undefined || !requestedPages.has(recognized.page)) {
      invalid = true
      continue
    }
    if (byPage.delete(recognized.page)) duplicates.add(recognized.page)
    if (duplicates.has(recognized.page)) {
      invalid = true
      continue
    }
    byPage.set(recognized.page, recognized)
  }
  return invalid
}

/**
 * Run local PDF OCR on blank pages in 10-page checkpoint batches within cumulative text budget limits.
 * When a multi-page batch fails or returns an invalid payload, retries each page in that batch once
 * so healthy pages are preserved and checkpointed immediately.
 * @param provider - Configured local PDF OCR provider.
 * @param bytes - Raw PDF file bytes.
 * @param blankPages - 1-based page numbers without extractable text layers.
 * @param nativePages - Already extracted native page strings.
 * @param signal - Optional cancellation signal.
 * @returns Verified OCR page results and optional partial-OCR diagnostic.
 */
export async function recognizeBlankPdfPages(
  provider: KnowledgePdfOcr,
  bytes: Uint8Array,
  blankPages: readonly number[],
  nativePages: readonly string[],
  signal?: AbortSignal,
): Promise<{ readonly ocrPages: readonly KnowledgeOcrPage[]; readonly diagnostic?: string }> {
  signal?.throwIfAborted()
  if (blankPages.length === 0) return { ocrPages: [] }

  const byPage = new Map<number, KnowledgeOcrPage>()
  const duplicates = new Set<number>()
  let invalid = false
  let batchFailed = false
  let batchInvalidCount = false
  let batchRetried = false
  const totalBatches = Math.ceil(blankPages.length / MAX_OCR_BATCH_PAGES)

  for (let start = 0; start < blankPages.length; start += MAX_OCR_BATCH_PAGES) {
    signal?.throwIfAborted()
    const batch = blankPages.slice(start, start + MAX_OCR_BATCH_PAGES)
    let response: unknown
    let hadBatchError = false
    let retryPages: readonly number[] = []
    try {
      response = await provider.recognizePages(bytes, [...batch], signal)
    } catch (_error) {
      signal?.throwIfAborted()
      hadBatchError = true
      batchFailed = true
      if (batch.length > 1) retryPages = batch
    }
    signal?.throwIfAborted()
    if (!hadBatchError) {
      if (!Array.isArray(response) || response.length > batch.length) {
        batchInvalidCount = true
        if (batch.length > 1) retryPages = batch
      } else if (applyRecognizedBatch(response, batch, byPage, duplicates)) {
        invalid = true
        if (batch.length > 1) {
          retryPages = batch.filter(page => !byPage.has(page))
        }
      }
    }

    if (retryPages.length > 0) {
      batchRetried = true
      for (const page of retryPages) {
        signal?.throwIfAborted()
        let singleResponse: unknown
        try {
          singleResponse = await provider.recognizePages(bytes, [page], signal)
        } catch (_error) {
          signal?.throwIfAborted()
          batchFailed = true
          continue
        }
        signal?.throwIfAborted()
        if (!Array.isArray(singleResponse) || singleResponse.length > 1) {
          batchInvalidCount = true
          continue
        }
        duplicates.delete(page)
        if (applyRecognizedBatch(singleResponse, [page], byPage, duplicates)) {
          invalid = true
        }
      }
    }
  }

  if (totalBatches === 1 && byPage.size === 0) {
    if (batchFailed) {
      return { ocrPages: [], diagnostic: 'PDF OCR 执行失败，已保留可用的原生正文。' }
    }
    if (batchInvalidCount) {
      return { ocrPages: [], diagnostic: 'PDF OCR 返回的页数无效，已保留可用的原生正文。' }
    }
  }

  let remaining = MAX_PDF_TEXT_BYTES - nativePages.reduce((total, text) => total + Buffer.byteLength(text, 'utf8'), 0)
  let truncatedByBudget = false
  const ocrPages: KnowledgeOcrPage[] = []
  for (const page of blankPages) {
    const recognized = byPage.get(page)
    if (recognized === undefined) continue
    const pageBytes = Buffer.byteLength(recognized.text, 'utf8')
    if (pageBytes <= remaining) {
      remaining -= pageBytes
      ocrPages.push(recognized)
    } else {
      truncatedByBudget = true
    }
  }
  if (ocrPages.length === 0 && batchFailed) {
    return { ocrPages: [], diagnostic: 'PDF OCR 执行失败，已保留可用的原生正文。' }
  }
  if (ocrPages.length === 0 && batchInvalidCount) {
    return { ocrPages: [], diagnostic: 'PDF OCR 返回的页数无效，已保留可用的原生正文。' }
  }
  if (invalid || batchFailed || batchInvalidCount || truncatedByBudget || ocrPages.length !== blankPages.length) {
    const notes: string[] = []
    if (batchRetried) notes.push('部分批次已降级逐页重试')
    if (truncatedByBudget) notes.push(`已达全文索引容量上限（${String(MAX_PDF_TEXT_BYTES / (1024 * 1024))} MiB）`)
    const suffix = notes.length > 0 ? `（${notes.join('；')}）` : ''
    return {
      ocrPages,
      diagnostic: `PDF OCR 提取了 ${ocrPages.length}/${blankPages.length} 个空白页的正文${suffix}，已保留可用内容。`,
    }
  }
  return { ocrPages }
}

async function hasOtherNonEmptyPdfPage(
  doc: pdfjs.PDFDocumentProxy,
  targetPage: number,
  wait: <T>(value: Promise<T>) => Promise<T>,
  signal?: AbortSignal,
  knownBlankPages?: readonly number[],
): Promise<boolean> {
  const knownBlank = knownBlankPages !== undefined && knownBlankPages.length > 0
    ? new Set(knownBlankPages)
    : undefined
  for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
    if (pageNumber === targetPage || knownBlank?.has(pageNumber) === true) continue
    signal?.throwIfAborted()
    let text: string
    try {
      text = await wait(readSinglePdfPageText(doc, pageNumber))
    } catch (pageError: unknown) {
      signal?.throwIfAborted()
      if (pageError instanceof Error && pageError.name === 'PasswordException') {
        throw pageError
      }
      continue
    }
    if (text.trim().length > 0) return true
  }
  return false
}

/**
 * Read a single cited page from PDF bytes, falling back to verified cached OCR pages when the native text layer is blank.
 * @param relativePath - Workspace-relative PDF path used in diagnostics.
 * @param bytes - Raw PDF bytes.
 * @param requestedPage - Optional 1-based target page (defaults to `1`).
 * @param signal - Optional cancellation signal.
 * @param ocrPages - Saved OCR pages already verified for this source revision.
 * @param knownBlankPages - Optional known 1-based blank pages from manifest metadata to skip during fallback checks.
 * @returns Resolved page slice payload (`format: 'pdf'`).
 */
export async function readPdfSlice(
  relativePath: string,
  bytes: Uint8Array,
  requestedPage?: number,
  signal?: AbortSignal,
  ocrPages?: readonly KnowledgeOcrPage[],
  knownBlankPages?: readonly number[],
): Promise<{ readonly format: 'pdf'; readonly page?: number; readonly content: string; readonly ocr?: true }> {
  signal?.throwIfAborted()
  const targetPage = requestedPage ?? 1
  const loadingTask = pdfjs.getDocument(createPdfInitParams(bytes))
  const { wait, detach } = createPdfAbortRace(signal)
  try {
    const doc = await wait(loadingTask.promise)
    if (doc.numPages === 0) {
      return { format: 'pdf', content: '' }
    }
    if (targetPage < 1 || targetPage > doc.numPages) {
      throw new Error(`knowledge: PDF 页码超出范围（请求第 ${targetPage} 页，共 ${doc.numPages} 页）：${relativePath}`)
    }
    const pageContent = await wait(readSinglePdfPageText(doc, targetPage))
    if (pageContent.trim().length === 0) {
      if (ocrPages !== undefined && ocrPages.length <= doc.numPages) {
        const matches = ocrPages.filter(({ page }) => page === targetPage)
        const cached = matches.length === 1 ? normalizeOcrPage(matches[0]) : undefined
        if (cached !== undefined && Buffer.byteLength(cached.text, 'utf8') <= MAX_PDF_TEXT_BYTES) {
          return { format: 'pdf', page: targetPage, content: cached.text, ocr: true }
        }
      }
      if (doc.numPages > MAX_PDF_INDEX_PAGES) {
        throw new Error(`knowledge: 此页没有可提取的正文，请对第 ${targetPage} 页进行 OCR：${relativePath}`)
      }
      if (doc.numPages === 1 || !(await hasOtherNonEmptyPdfPage(doc, targetPage, wait, signal, knownBlankPages))) {
        throw new Error(`knowledge: ${PDF_OCR_REQUIRED_DIAGNOSTIC}（${relativePath}）`)
      }
    }
    return {
      format: 'pdf',
      page: targetPage,
      content: pageContent,
    }
  } catch (error: unknown) {
    if (error instanceof Error && error.name === 'PasswordException') {
      throw new Error('PDF 已加密或需要密码，请解锁后重新读取或同步。', { cause: error })
    }
    throw error
  } finally {
    detach()
    await destroyPdfTaskBestEffort(loadingTask, signal)
  }
}
