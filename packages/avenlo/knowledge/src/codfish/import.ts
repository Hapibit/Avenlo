/** Codfish section chunking with original workspace document coordinates. */

import { extname } from 'node:path'
import {
  type DocumentSliceOutput,
  type DocumentSliceRequest,
  type ParseDocumentOptions,
  type ParsedDocumentResult,
  buildPdfPageSectionMap,
  detectKnowledgeFormat as detectNativeFormat,
  extractCsvLines,
  extractDocxLines,
  extractPdfPages,
  extractPptxSlides,
  extractXlsxLines,
  readSourceSlice,
  recognizeBlankPdfPages,
  resolvePdfOutcomeStatusAndDiagnostic,
  yieldToEventLoop,
} from '../parsers.ts'
import type { KnowledgeChunk, KnowledgeFileFormat, KnowledgeOcrPage } from '../types.ts'
import { chunkSourceLines, chunkSourcePage, chunkSourceText } from './chunk.ts'
import { decodeSourceText, decodeSourceTextAsync } from './decode.ts'

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.mdx'])
const EXTRA_TEXT_EXTENSIONS = new Set(['.htm', '.log'])
const DEFAULT_CHUNK_TARGET_CHARS = 1_000
const MIN_CHUNK_TARGET_CHARS = 200
const YIELD_EVERY_PAGES = 16

/** Map a supported original file name to its decoder.
 * @param relativePath - Candidate file's path.
 * @returns File family, or `undefined` for unsupported extensions.
 */
export function detectKnowledgeFormat(relativePath: string): KnowledgeFileFormat | undefined {
  const extension = extname(relativePath).toLowerCase()
  if (MARKDOWN_EXTENSIONS.has(extension) || EXTRA_TEXT_EXTENSIONS.has(extension)) return 'text'
  return detectNativeFormat(relativePath)
}

function decodeLineText(bytes: Uint8Array): string {
  return decodeSourceText(bytes).replace(/\r\n?/g, '\n')
}

async function parsePdf(bytes: Uint8Array, limit: number, options: ParseDocumentOptions): Promise<ParsedDocumentResult> {
  const { signal, pdfOcr } = options
  const { numPages, pages, blankPages, failedPages = [], outline } = await extractPdfPages(
    bytes,
    signal === undefined ? {} : { signal },
  )
  const pageSections = buildPdfPageSectionMap(outline, numPages, pages)
  const ocr = pdfOcr !== undefined && blankPages.length > 0
    ? await recognizeBlankPdfPages(pdfOcr, bytes, blankPages, pages, signal)
    : undefined
  const recognized = new Map(ocr?.ocrPages.map(({ page, text }) => [page, text]))
  const unresolvedPages = blankPages.filter(page => !recognized.has(page))
  const chunks: KnowledgeChunk[] = []
  for (const [index, nativeText] of pages.entries()) {
    const page = index + 1
    chunks.push(...await chunkSourcePage(recognized.get(page) ?? nativeText, page, limit, pageSections.get(page), signal))
    if (page % YIELD_EVERY_PAGES === 0) {
      await yieldToEventLoop()
      signal?.throwIfAborted()
    }
  }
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
    ...(unresolvedPages.length === 0 ? {} : { blankPages: unresolvedPages }),
    ...(ocr === undefined || pdfOcr === undefined || outcome.status === 'error'
      ? {}
      : { ocrKey: pdfOcr.key, ocrPages: ocr.ocrPages }),
    chunks,
  }
}

async function parseSlides(bytes: Uint8Array, limit: number, signal?: AbortSignal): Promise<KnowledgeChunk[]> {
  const slides = await extractPptxSlides(bytes)
  const chunks: KnowledgeChunk[] = []
  for (const [index, { slideNumber, text }] of slides.entries()) {
    const section = text.split('\n', 1)[0]?.trim() || `Slide ${slideNumber}`
    chunks.push(...await chunkSourcePage(text, slideNumber, limit, section, signal))
    if ((index + 1) % YIELD_EVERY_PAGES === 0) {
      await yieldToEventLoop()
      signal?.throwIfAborted()
    }
  }
  return chunks
}

/** Import original document bytes and keep page or line citations with each chunk.
 * @param relativePath - Workspace-relative source path.
 * @param bytes - Current source bytes.
 * @param options - Chunk size, cancellation and optional PDF OCR.
 * @returns Searchable chunks or an extraction status with its diagnostic.
 */
export async function parseDocumentBytes(
  relativePath: string,
  bytes: Uint8Array,
  options: ParseDocumentOptions = {},
): Promise<ParsedDocumentResult> {
  const { signal } = options
  signal?.throwIfAborted()
  const format = detectKnowledgeFormat(relativePath)
  if (format === undefined) {
    return {
      format: 'text',
      status: 'unsupported',
      diagnostic: `不支持的知识库文件后缀：${extname(relativePath) || '(无后缀)'}`,
      chunks: [],
    }
  }
  const limit = Math.max(MIN_CHUNK_TARGET_CHARS, options.chunkTargetChars ?? DEFAULT_CHUNK_TARGET_CHARS)
  try {
    if (format === 'pdf') return await parsePdf(bytes, limit, options)

    let chunks: KnowledgeChunk[]
    switch (format) {
      case 'pptx':
        chunks = await parseSlides(bytes, limit, signal)
        break
      case 'docx':
        chunks = await chunkSourceLines(await extractDocxLines(bytes), limit, signal)
        break
      case 'xlsx':
        chunks = await chunkSourceLines(await extractXlsxLines(bytes), limit, signal)
        break
      case 'csv':
      case 'tsv':
        chunks = await chunkSourceLines(
          await extractCsvLines(bytes, format, raw => decodeSourceTextAsync(raw, signal)),
          limit,
          signal,
        )
        break
      case 'text': {
        const decoded = await decodeSourceTextAsync(bytes, signal)
        const normalized = decoded.includes('\r') ? decoded.replace(/\r\n?/g, '\n') : decoded
        chunks = await chunkSourceText(normalized, limit, MARKDOWN_EXTENSIONS.has(extname(relativePath).toLowerCase()), signal)
        break
      }
    }
    signal?.throwIfAborted()
    return { format, status: 'indexed', chunks }
  } catch (error) {
    signal?.throwIfAborted()
    const message = error instanceof Error ? error.message : String(error)
    return { format, status: 'error', diagnostic: `解析 ${format.toUpperCase()} 失败：${message}`, chunks: [] }
  }
}

/** Resolve a citation from its original file bytes with the same decoder used for import.
 * @param relativePath - Workspace-relative path.
 * @param bytes - Current source bytes.
 * @param slice - Page, slide, line range, or worksheet/row range.
 * @param signal - Cancellation for source reads.
 * @param ocrPages - Cached OCR already verified against this source revision.
 * @returns Readable source and its resolved coordinates.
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
  if (format === undefined) throw new Error(`knowledge: 不支持读取该后缀的知识库文件：${relativePath}`)
  return readSourceSlice(format, relativePath, bytes, slice, signal, ocrPages, format === 'text' ? decodeLineText : decodeSourceText)
}
