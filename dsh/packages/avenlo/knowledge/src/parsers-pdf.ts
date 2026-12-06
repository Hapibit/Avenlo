/**
 * PDF text extraction, per-page slice resolution, and local OCR coordination.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/parsers-pdf
 */

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import type { KnowledgeOcrPage, KnowledgePdfOcr } from './types.ts'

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
/** Maximum number of blank pages sent to a single local PDF OCR invocation. */
const MAX_OCR_BATCH_PAGES = 100
/** Maximum text length accepted from one native or recognized PDF page. */
export const MAX_PDF_PAGE_CHARS = 1_000_000
/** Shared UTF-8 budget for the native and recognized text of one PDF. */
export const MAX_PDF_TEXT_BYTES = 4 * 1024 * 1024

/** Options for {@link extractPdfPages}. */
export interface ExtractPdfPagesOptions {
  /** Optional 1-based page number to read directly without decoding unrelated pages. */
  readonly targetPage?: number
  /** Lower the full-document page budget while preserving direct citation reads. */
  readonly maxPages?: number
  /** Stop decoding when the owning workspace request is cancelled. */
  readonly signal?: AbortSignal
}

/** Result returned by {@link extractPdfPages}. */
export interface ExtractedPdfPages {
  /** Total page count declared by the PDF document. */
  readonly numPages: number
  /** Extracted plain text per requested page (`[targetPage]` when `targetPage` is valid, or all `1..numPages`). */
  readonly pages: readonly string[]
  /** 1-based page numbers among the inspected pages that yielded zero non-whitespace characters. */
  readonly blankPages: readonly number[]
}

async function readSinglePdfPageText(doc: pdfjs.PDFDocumentProxy, pageNumber: number): Promise<string> {
  const page = await doc.getPage(pageNumber)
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
  const initParams = {
    data: new Uint8Array(bytes),
    useSystemFonts: true,
    isEvalSupported: false,
    disableFontFace: true,
    cMapUrl: PDFJS_CMAP_URL,
    cMapPacked: true,
    standardFontDataUrl: PDFJS_STANDARD_FONT_URL,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  }
  const loadingTask = pdfjs.getDocument(initParams)
  const cancelled = signal === undefined ? undefined : Promise.withResolvers<never>()
  cancelled?.promise.catch(() => {})
  const onAbort = (): void => { cancelled?.reject(signal?.reason) }
  signal?.addEventListener('abort', onAbort, { once: true })
  const wait = <T>(value: Promise<T>): Promise<T> => cancelled === undefined ? value : Promise.race([value, cancelled.promise])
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
    const maxPages = requestedLimit !== undefined && Number.isSafeInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(MAX_PDF_INDEX_PAGES, requestedLimit)
      : MAX_PDF_INDEX_PAGES
    if (doc.numPages > maxPages) throw new Error(`PDF 超过全文索引页数上限（${maxPages} 页），仍可读取指定页。`)
    const pages: string[] = []
    const blankPages: number[] = []
    let textBytes = 0
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      signal?.throwIfAborted()
      const normalized = await wait(readSinglePdfPageText(doc, pageNumber))
      textBytes += Buffer.byteLength(normalized, 'utf8')
      if (textBytes > MAX_PDF_TEXT_BYTES) throw new Error('PDF 正文超过全文索引容量上限。')
      if (normalized.length === 0) {
        blankPages.push(pageNumber)
      }
      pages.push(normalized)
    }
    return { numPages: doc.numPages, pages, blankPages }
  } catch (error: unknown) {
    if (error instanceof Error && error.name === 'PasswordException') {
      throw new Error('PDF 已加密或需要密码，请解锁后重新读取或同步。', { cause: error })
    }
    throw error
  } finally {
    signal?.removeEventListener('abort', onAbort)
    try {
      await loadingTask.destroy()
    } catch {
      // Ignore secondary pdfjs worker teardown errors so primary extraction/abort errors surface cleanly.
    }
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

/**
 * Run local PDF OCR on blank pages within cumulative text budget limits.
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
  const totalBatches = Math.ceil(blankPages.length / MAX_OCR_BATCH_PAGES)

  for (let start = 0; start < blankPages.length; start += MAX_OCR_BATCH_PAGES) {
    signal?.throwIfAborted()
    const batch = blankPages.slice(start, start + MAX_OCR_BATCH_PAGES)
    let response: unknown
    try {
      response = await provider.recognizePages(bytes, [...batch], signal)
    } catch (_error) {
      signal?.throwIfAborted()
      // The OCR provider failed on this batch; preserve native extraction and any earlier batches.
      batchFailed = true
      continue
    }
    signal?.throwIfAborted()
    if (!Array.isArray(response) || response.length > batch.length) {
      batchInvalidCount = true
      continue
    }

    const requestedPages = new Set(batch)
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
  const ocrPages: KnowledgeOcrPage[] = []
  for (const page of blankPages) {
    const recognized = byPage.get(page)
    if (recognized === undefined) continue
    const pageBytes = Buffer.byteLength(recognized.text, 'utf8')
    if (pageBytes <= remaining) {
      remaining -= pageBytes
      ocrPages.push(recognized)
    }
  }
  if (ocrPages.length === 0 && batchFailed) {
    return { ocrPages: [], diagnostic: 'PDF OCR 执行失败，已保留可用的原生正文。' }
  }
  if (ocrPages.length === 0 && batchInvalidCount) {
    return { ocrPages: [], diagnostic: 'PDF OCR 返回的页数无效，已保留可用的原生正文。' }
  }
  return invalid || batchFailed || batchInvalidCount || ocrPages.length !== blankPages.length
    ? { ocrPages, diagnostic: `PDF OCR 提取了 ${ocrPages.length}/${blankPages.length} 个空白页的正文，已保留可用内容。` }
    : { ocrPages }
}

/**
 * Read a single cited page from PDF bytes, falling back to verified cached OCR pages when the native text layer is blank.
 * @param relativePath - Workspace-relative PDF path used in diagnostics.
 * @param bytes - Raw PDF bytes.
 * @param requestedPage - Optional 1-based target page (defaults to `1`).
 * @param signal - Optional cancellation signal.
 * @param ocrPages - Saved OCR pages already verified for this source revision.
 * @returns Resolved page slice payload (`format: 'pdf'`).
 */
export async function readPdfSlice(
  relativePath: string,
  bytes: Uint8Array,
  requestedPage?: number,
  signal?: AbortSignal,
  ocrPages?: readonly KnowledgeOcrPage[],
): Promise<{ readonly format: 'pdf'; readonly page?: number; readonly content: string; readonly ocr?: true }> {
  const targetPage = requestedPage ?? 1
  const fast = await extractPdfPages(bytes, { targetPage, ...(signal === undefined ? {} : { signal }) })
  if (fast.numPages === 0) {
    return { format: 'pdf', content: '' }
  }
  if (targetPage < 1 || targetPage > fast.numPages) {
    throw new Error(`knowledge: PDF 页码超出范围（请求第 ${targetPage} 页，共 ${fast.numPages} 页）：${relativePath}`)
  }
  const pageContent = fast.pages[0] ?? ''
  if (pageContent.trim().length === 0) {
    if (fast.numPages > MAX_PDF_INDEX_PAGES) {
      throw new Error(`knowledge: 此页没有可提取的正文，请对第 ${targetPage} 页进行 OCR：${relativePath}`)
    }
    if (ocrPages !== undefined && ocrPages.length <= fast.numPages) {
      const matches = ocrPages.filter(({ page }) => page === targetPage)
      const cached = matches.length === 1 ? normalizeOcrPage(matches[0]) : undefined
      if (cached !== undefined && Buffer.byteLength(cached.text, 'utf8') <= MAX_PDF_TEXT_BYTES) {
        return { format: 'pdf', page: targetPage, content: cached.text, ocr: true }
      }
    }
    if (fast.numPages === 1) {
      throw new Error(`knowledge: ${PDF_OCR_REQUIRED_DIAGNOSTIC}（${relativePath}）`)
    }
    const full = await extractPdfPages(bytes, signal === undefined ? {} : { signal })
    if (full.pages.every(p => p.trim().length === 0)) {
      throw new Error(`knowledge: ${PDF_OCR_REQUIRED_DIAGNOSTIC}（${relativePath}）`)
    }
  }
  return {
    format: 'pdf',
    page: targetPage,
    content: pageContent,
  }
}
