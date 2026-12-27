/**
 * Quote-and-retrieve sub-span citation preview and live SHA-256 staleness verification
 * (following arXiv:2607.24651 and arXiv:2509.20859).
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/citation-grounding
 */

import { createHash } from 'node:crypto'
import { lstat, open } from 'node:fs/promises'
import type { WorkspaceKnowledgeAccess } from '../access.ts'
import { DEFAULT_MAX_FILE_BYTES } from '../access.ts'
import { reportKnowledgeUnexpectedFallback } from '../events.ts'
import {
  detectKnowledgeFormat,
  extractCsvLines,
  extractDocxLines,
  extractPdfPages,
  extractPptxSlides,
  extractXlsxLines,
  type NumberedLine,
} from '../parsers.ts'
import { decodeSourceTextAsync } from '../shared/decode.ts'
import { pickDefined } from '../shared/utils.ts'
import type { CitationPreviewRequest, CitationPreviewResult, KnowledgeFileDetail, KnowledgeFileFormat } from '../types.ts'
import { assertRealpathInsideWorkspace } from '../workspace.ts'
import {
  type CitationQuoteSpanMatch,
  cleanQuoteInput,
  locateCitationQuoteSpan,
} from './citation-span.ts'
import { resolveLinkedDiskFile } from './folder-validation.ts'
import { isMissing, UnavailableOriginalError } from './originals.ts'

const MAX_PREVIEW_TEXT_WINDOW_BYTES = 512 * 1024
const PREVIEW_HASH_CHUNK_BYTES = 64 * 1024
const PREVIEW_LINE_LEAD_LINES = 200

export type { CitationQuoteSpanMatch, CitationQuoteSpanOptions } from './citation-span.ts'
export { locateCitationQuoteSpan } from './citation-span.ts'

/** Dependencies supplied by {@link KnowledgeUiRemote} to serve {@link readCitationPreview}. */
export interface CitationPreviewDeps {
  readonly resolveStoreTarget: (
    request: { readonly libraryId?: string; readonly workspaceId?: string },
    signal: AbortSignal,
  ) => Promise<{
    readonly store: WorkspaceKnowledgeAccess
    readonly validate: () => Promise<void>
    readonly libraryId?: string
    readonly workspaceId?: string
  }>
  readonly resolveLibraryStorage?: (libraryId: string, signal: AbortSignal) => Promise<{
    readonly libraryDir: string
    readonly linkedFolders: readonly string[]
  } | undefined>
  readonly maxFileBytes?: number
}

function normalizePreviewPath(rawPath: string): string {
  const normalized = rawPath.trim().replace(/\\/gu, '/').replace(/^\.\//u, '')
  if (
    normalized.length === 0
    || normalized.includes('\0')
    || normalized.startsWith('/')
    || /^[a-zA-Z]:/u.test(normalized)
    || normalized.split('/').some(seg => seg === '' || seg === '.' || seg === '..')
  ) {
    throw new Error('knowledge: 引用预览路径无效。')
  }
  return normalized
}

async function findFileDetailByPath(
  store: WorkspaceKnowledgeAccess,
  cleanPath: string,
  libraryId: string | undefined,
  signal: AbortSignal,
): Promise<KnowledgeFileDetail | undefined> {
  let offset = 0
  let suffixCandidate: KnowledgeFileDetail | undefined
  for (;;) {
    signal.throwIfAborted()
    const page = await store.files(offset, 100, signal)
    for (const item of page.items) {
      if (libraryId !== undefined && item.libraryId !== undefined && item.libraryId !== libraryId) continue
      if (item.path === cleanPath) return item
      if (suffixCandidate === undefined && item.path.endsWith(`/${cleanPath}`)) suffixCandidate = item
    }
    offset += page.items.length
    if (page.items.length === 0 || offset >= page.total) break
  }
  return suffixCandidate
}

function mapNumberedLinesSpan(lines: readonly NumberedLine[], quote: string, baseLine = 1): CitationQuoteSpanMatch & {
  readonly mappedStartLine?: number
  readonly mappedEndLine?: number
} {
  if (lines.length === 0) {
    return locateCitationQuoteSpan('', quote, { baseLine })
  }
  const joined = lines.map(line => line.text).join('\n')
  const span = locateCitationQuoteSpan(joined, quote, { baseLine: 1 })
  const mappedStartLine = lines[span.startLine - 1]?.lineNumber
  const mappedEndLine = lines[span.endLine - 1]?.lineNumber
  return {
    ...span,
    ...pickDefined({
      mappedStartLine: mappedStartLine === undefined ? undefined : mappedStartLine + baseLine - 1,
      mappedEndLine: mappedEndLine === undefined ? undefined : mappedEndLine + baseLine - 1,
    }),
  }
}

class TextWindowAccumulator {
  private readonly targetStartLine: number
  private lineNumber = 1
  private capturing: boolean
  private baseLine = 1
  private readonly parts: Buffer[] = []
  private capturedBytes = 0
  private readonly headParts: Buffer[] = []
  private headBytes = 0

  constructor(startLine?: number, private readonly maxBytes = MAX_PREVIEW_TEXT_WINDOW_BYTES) {
    this.targetStartLine = startLine !== undefined && Number.isFinite(startLine) && startLine >= 1
      ? Math.max(1, Math.trunc(startLine) - PREVIEW_LINE_LEAD_LINES)
      : 1
    this.capturing = this.targetStartLine === 1
  }

  push(chunk: Uint8Array): void {
    if (this.headBytes < this.maxBytes) {
      const room = this.maxBytes - this.headBytes
      const keep = chunk.byteLength <= room ? chunk : chunk.subarray(0, room)
      this.headParts.push(Buffer.from(keep))
      this.headBytes += keep.byteLength
    }
    if (!this.capturing) {
      let pos = 0
      while (pos < chunk.byteLength) {
        const nl = chunk.indexOf(10, pos)
        if (nl === -1) break
        this.lineNumber += 1
        pos = nl + 1
        if (this.lineNumber >= this.targetStartLine) {
          this.capturing = true
          this.baseLine = this.lineNumber
          this.appendCaptured(chunk.subarray(pos))
          return
        }
      }
      return
    }
    this.appendCaptured(chunk)
  }

  private appendCaptured(slice: Uint8Array): void {
    if (slice.byteLength === 0 || this.capturedBytes >= this.maxBytes) return
    const room = this.maxBytes - this.capturedBytes
    const keep = slice.byteLength <= room ? slice : slice.subarray(0, room)
    this.parts.push(Buffer.from(keep))
    this.capturedBytes += keep.byteLength
  }

  finish(): { readonly bytes: Uint8Array; readonly baseLine: number } {
    if (this.parts.length > 0) {
      return { bytes: Buffer.concat(this.parts, this.capturedBytes), baseLine: this.baseLine }
    }
    return { bytes: Buffer.concat(this.headParts, this.headBytes), baseLine: 1 }
  }
}

function boundTextBytesForPreview(
  bytes: Uint8Array,
  format: KnowledgeFileFormat,
  startLine: number | undefined,
): { readonly bytes: Uint8Array; readonly baseLine: number } {
  if ((format !== 'text' && format !== 'csv' && format !== 'tsv') || bytes.byteLength <= MAX_PREVIEW_TEXT_WINDOW_BYTES) {
    return { bytes, baseLine: 1 }
  }
  const acc = new TextWindowAccumulator(startLine)
  for (let offset = 0; offset < bytes.byteLength; offset += PREVIEW_HASH_CHUNK_BYTES) {
    acc.push(bytes.subarray(offset, Math.min(bytes.byteLength, offset + PREVIEW_HASH_CHUNK_BYTES)))
  }
  return acc.finish()
}

async function extractQuoteSpanFromBytes(
  format: KnowledgeFileFormat,
  bytes: Uint8Array,
  quote: string,
  requestedPage: number | undefined,
  baseLine: number,
  signal: AbortSignal,
  readStorePage?: (page: number) => Promise<string | undefined>,
): Promise<{
  readonly span: CitationQuoteSpanMatch
  readonly page?: number
  readonly startLine?: number
  readonly endLine?: number
}> {
  const hasQuote = cleanQuoteInput(quote).length > 0
  switch (format) {
    case 'text': {
      const text = await decodeSourceTextAsync(bytes, signal)
      const span = locateCitationQuoteSpan(text, quote, { baseLine })
      return { span, startLine: span.startLine, endLine: span.endLine }
    }
    case 'pdf': {
      let cachedFallback: { readonly span: CitationQuoteSpanMatch; readonly page: number } | undefined
      if (requestedPage !== undefined && readStorePage !== undefined) {
        const cachedPage = await readStorePage(requestedPage)
        if (cachedPage !== undefined) {
          const span = locateCitationQuoteSpan(cachedPage, quote)
          if (!hasQuote || span.found) {
            return { span, page: requestedPage, startLine: span.startLine, endLine: span.endLine }
          }
          if (cachedPage.trim().length > 0) {
            cachedFallback = { span, page: requestedPage }
          }
        }
      }
      let targetFallback: { readonly span: CitationQuoteSpanMatch; readonly page: number } | undefined
      if (requestedPage !== undefined) {
        try {
          const targetExtracted = await extractPdfPages(bytes, { signal, targetPage: requestedPage })
          if (targetExtracted.pages.length > 0) {
            const targetText = targetExtracted.pages[0] ?? ''
            const targetSpan = locateCitationQuoteSpan(targetText, quote)
            if (!hasQuote || targetSpan.found) {
              return {
                span: targetSpan,
                page: requestedPage,
                startLine: targetSpan.startLine,
                endLine: targetSpan.endLine,
              }
            }
            if (targetText.trim().length > 0) {
              targetFallback = { span: targetSpan, page: requestedPage }
            }
          }
        } catch (error) {
          signal.throwIfAborted()
          reportKnowledgeUnexpectedFallback('citation-preview-pdf-target-page', error)
          if (cachedFallback !== undefined) {
            return {
              span: cachedFallback.span,
              page: cachedFallback.page,
              startLine: cachedFallback.span.startLine,
              endLine: cachedFallback.span.endLine,
            }
          }
          const emptySpan = locateCitationQuoteSpan('', quote)
          return { span: emptySpan, page: requestedPage, startLine: emptySpan.startLine, endLine: emptySpan.endLine }
        }
      }
      let pages: readonly string[] = []
      try {
        const extracted = await extractPdfPages(bytes, { signal })
        pages = extracted.pages
      } catch (error) {
        signal.throwIfAborted()
        reportKnowledgeUnexpectedFallback('citation-preview-pdf-extract', error)
      }
      const candidateOrder: number[] = []
      if (requestedPage !== undefined && requestedPage >= 1 && requestedPage <= pages.length) {
        candidateOrder.push(requestedPage)
      }
      for (let p = 1; p <= pages.length; p += 1) {
        if (p !== requestedPage) candidateOrder.push(p)
      }
      if (hasQuote) {
        for (const p of candidateOrder) {
          const text = pages[p - 1] ?? ''
          const span = locateCitationQuoteSpan(text, quote)
          if (span.found) return { span, page: p, startLine: span.startLine, endLine: span.endLine }
        }
      }
      const preserved = cachedFallback ?? targetFallback
      if (preserved !== undefined) {
        return {
          span: preserved.span,
          page: preserved.page,
          startLine: preserved.span.startLine,
          endLine: preserved.span.endLine,
        }
      }
      const fallbackPage = candidateOrder[0] ?? 1
      const fallbackSpan = locateCitationQuoteSpan(pages[fallbackPage - 1] ?? '', quote)
      return {
        span: fallbackSpan,
        ...(pages.length > 0 ? { page: fallbackPage } : requestedPage !== undefined ? { page: requestedPage } : {}),
        startLine: fallbackSpan.startLine,
        endLine: fallbackSpan.endLine,
      }
    }
    case 'pptx': {
      const slides = await extractPptxSlides(bytes, signal)
      const requested = requestedPage !== undefined ? slides.find(s => s.slideNumber === requestedPage) : undefined
      if (requested !== undefined) {
        const span = locateCitationQuoteSpan(requested.text, quote)
        if (!hasQuote || span.found) {
          return { span, page: requested.slideNumber, startLine: span.startLine, endLine: span.endLine }
        }
      }
      if (hasQuote) {
        for (const slide of slides) {
          const span = locateCitationQuoteSpan(slide.text, quote)
          if (span.found) return { span, page: slide.slideNumber, startLine: span.startLine, endLine: span.endLine }
        }
      }
      const first = requested ?? slides[0]
      const span = locateCitationQuoteSpan(first?.text ?? '', quote)
      return {
        span,
        ...(first === undefined ? {} : { page: first.slideNumber }),
        startLine: span.startLine,
        endLine: span.endLine,
      }
    }
    case 'docx': {
      const lines = await extractDocxLines(bytes, signal)
      const mapped = mapNumberedLinesSpan(lines, quote)
      return {
        span: mapped,
        startLine: mapped.mappedStartLine ?? mapped.startLine,
        endLine: mapped.mappedEndLine ?? mapped.endLine,
      }
    }
    case 'xlsx': {
      const lines = await extractXlsxLines(bytes, signal)
      const mapped = mapNumberedLinesSpan(lines, quote)
      return {
        span: mapped,
        startLine: mapped.mappedStartLine ?? mapped.startLine,
        endLine: mapped.mappedEndLine ?? mapped.endLine,
      }
    }
    case 'csv':
    case 'tsv': {
      const lines = await extractCsvLines(bytes, format, undefined, signal)
      const mapped = mapNumberedLinesSpan(lines, quote, baseLine)
      return {
        span: mapped,
        startLine: mapped.mappedStartLine ?? mapped.startLine,
        endLine: mapped.mappedEndLine ?? mapped.endLine,
      }
    }
  }
}

/**
 * Resolve a cited document (from a linked disk folder or immutable store original), compare its live
 * SHA-256 against `expectedSha256`, and return bounded excerpt + exact highlight coordinates.
 */
export async function readCitationPreview(
  deps: CitationPreviewDeps,
  request: CitationPreviewRequest,
  signal: AbortSignal,
): Promise<CitationPreviewResult> {
  signal.throwIfAborted()
  const cleanPath = normalizePreviewPath(request.path)
  const quote = request.quote ?? ''
  const hasQuote = cleanQuoteInput(quote).length > 0
  const maxFileBytes = deps.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const page = request.page !== undefined && Number.isSafeInteger(request.page) && request.page >= 1
    ? request.page
    : undefined

  const { store, validate, libraryId } = await deps.resolveStoreTarget(
    pickDefined({ libraryId: request.libraryId, workspaceId: request.workspaceId }),
    signal,
  )
  const detail = await findFileDetailByPath(store, cleanPath, libraryId, signal)
  const effectivePath = detail?.path ?? cleanPath
  const effectiveLibraryId = detail?.libraryId ?? libraryId

  let diskMissing = false
  let liveBytes: Uint8Array | undefined
  let liveBaseLine = 1
  let liveFormat: KnowledgeFileFormat | undefined
  let currentSha256: string | undefined

  if (effectiveLibraryId !== undefined && deps.resolveLibraryStorage !== undefined) {
    const storage = await deps.resolveLibraryStorage(effectiveLibraryId, signal)
    if (storage !== undefined && storage.linkedFolders.length > 0) {
      try {
        const resolvedDisk = await resolveLinkedDiskFile(storage.libraryDir, storage.linkedFolders, effectivePath)
        if (resolvedDisk !== undefined) {
          await assertRealpathInsideWorkspace(resolvedDisk.folderPath, resolvedDisk.diskPath)
          const preStat = await lstat(resolvedDisk.diskPath, { bigint: true })
          const handle = await open(resolvedDisk.diskPath, 'r')
          try {
            const fdStat = await handle.stat({ bigint: true })
            const sameTarget = fdStat.isFile()
              && fdStat.dev === preStat.dev
              && fdStat.ino === preStat.ino
              && fdStat.size === preStat.size
              && fdStat.size <= BigInt(maxFileBytes)
            if (!sameTarget) {
              diskMissing = true
            } else {
              const detected = detectKnowledgeFormat(resolvedDisk.diskPath) ?? detail?.format
              const isTextWindow = detected === 'text' || detected === 'csv' || detected === 'tsv'
              const hash = createHash('sha256')
              const chunkBuf = Buffer.allocUnsafe(PREVIEW_HASH_CHUNK_BYTES)
              const windowAcc = isTextWindow ? new TextWindowAccumulator(request.startLine) : undefined
              const binaryParts: Buffer[] | undefined = !isTextWindow ? [] : undefined
              let offset = 0
              for (;;) {
                signal.throwIfAborted()
                const { bytesRead } = await handle.read(chunkBuf, 0, chunkBuf.length, offset)
                if (bytesRead === 0) break
                const slice = chunkBuf.subarray(0, bytesRead)
                hash.update(slice)
                windowAcc?.push(slice)
                binaryParts?.push(Buffer.from(slice))
                offset += bytesRead
              }
              const postStat = await handle.stat({ bigint: true })
              if (postStat.size !== fdStat.size || postStat.mtimeNs !== fdStat.mtimeNs) {
                diskMissing = true
              } else {
                liveFormat = detected
                currentSha256 = hash.digest('hex')
                if (windowAcc !== undefined) {
                  const win = windowAcc.finish()
                  liveBytes = win.bytes
                  liveBaseLine = win.baseLine
                } else if (binaryParts !== undefined) {
                  liveBytes = Buffer.concat(binaryParts, Number(fdStat.size))
                }
              }
            }
          } finally {
            await handle.close()
          }
        }
      } catch (error) {
        if (isMissing(error)) diskMissing = true
        else throw error
      }
    }
  }

  if (diskMissing) {
    return {
      found: false,
      path: effectivePath,
      ...pickDefined({ page }),
      excerpt: '',
      highlightStart: 0,
      highlightEnd: 0,
      stale: true,
    }
  }

  if (liveBytes === undefined && detail !== undefined && store.original !== undefined && detail.sha256 !== undefined) {
    try {
      const opened = await store.original(detail.path, detail.sha256, signal, detail.revisionId, detail.libraryId)
      const bounded = boundTextBytesForPreview(opened.bytes, opened.format, request.startLine)
      liveBytes = bounded.bytes
      liveBaseLine = bounded.baseLine
      liveFormat = opened.format
      currentSha256 = detail.sha256
    } catch (error) {
      if (!(error instanceof UnavailableOriginalError)) throw error
    }
  }

  await validate()

  if (liveBytes !== undefined && liveFormat !== undefined && currentSha256 !== undefined) {
    const resolvedSha = currentSha256
    const stale = request.expectedSha256 !== undefined && resolvedSha !== request.expectedSha256
    const canReadCachedOcr = detail !== undefined && detail.sha256 === resolvedSha && store.read !== undefined
    const extracted = await extractQuoteSpanFromBytes(
      liveFormat,
      liveBytes,
      quote,
      page,
      liveBaseLine,
      signal,
      canReadCachedOcr
        ? async (targetPage) => {
          try {
            const sliced = await store.read?.(
              detail.path,
              {
                page: targetPage,
                expectedSha256: resolvedSha,
                ...pickDefined({ expectedRevisionId: detail.revisionId, libraryId: detail.libraryId }),
              },
              signal,
            )
            return sliced !== undefined && !sliced.stale ? sliced.content : undefined
          } catch (error) {
            signal.throwIfAborted()
            if (!(error instanceof UnavailableOriginalError)) {
              reportKnowledgeUnexpectedFallback('citation-preview-store-page', error)
            }
            return undefined
          }
        }
        : undefined,
    )
    return {
      found: hasQuote ? extracted.span.found : extracted.span.excerpt.trim().length > 0,
      path: effectivePath,
      ...pickDefined({
        page: extracted.page,
        startLine: extracted.startLine,
        endLine: extracted.endLine,
        currentSha256: resolvedSha,
      }),
      excerpt: extracted.span.excerpt,
      highlightStart: extracted.span.highlightStart,
      highlightEnd: extracted.span.highlightEnd,
      stale,
    }
  }

  if (store.read !== undefined) {
    try {
      const sliced = await store.read(
        effectivePath,
        pickDefined({ page, libraryId: effectiveLibraryId }),
        signal,
      )
      await validate()
      const sha = sliced.currentSha256
      const stale = sliced.stale || (request.expectedSha256 !== undefined && sha !== request.expectedSha256)
      const span = locateCitationQuoteSpan(sliced.content, quote, { baseLine: sliced.startLine ?? 1 })
      return {
        found: hasQuote ? span.found : sliced.content.trim().length > 0,
        path: sliced.path,
        ...pickDefined({
          page: sliced.page ?? page,
          startLine: span.startLine,
          endLine: span.endLine,
          currentSha256: sha,
        }),
        excerpt: span.excerpt,
        highlightStart: span.highlightStart,
        highlightEnd: span.highlightEnd,
        stale,
      }
    } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof UnavailableOriginalError)) {
        reportKnowledgeUnexpectedFallback('citation-preview-store-read', error)
      }
    }
  }

  return {
    found: false,
    path: effectivePath,
    ...pickDefined({ page }),
    excerpt: '',
    highlightStart: 0,
    highlightEnd: 0,
    stale: request.expectedSha256 !== undefined,
  }
}

/** Sibling-plugin passage request shape shared with {@link KnowledgeUiRemote.readSourceForSession}. */
export interface SessionSourcePassageRequest {
  readonly path?: string
  readonly libraryId?: string
  readonly label?: string
  readonly page?: number
  readonly line?: number
  readonly maxChars?: number
}

/** Sibling-plugin passage lookup result returned by {@link readSourcePassageFromStore}. */
export interface SessionSourcePassageResult {
  readonly found: boolean
  readonly path?: string
  readonly content?: string
  readonly page?: number
  readonly startLine?: number
  readonly endLine?: number
  readonly section?: string
  readonly libraryName?: string
  readonly truncated?: boolean
  readonly reason?: string
}

/** Sibling-plugin passage lookup helper extracted from {@link KnowledgeUiRemote.readSourceForSession}. */
export async function readSourcePassageFromStore(
  store: WorkspaceKnowledgeAccess,
  request: SessionSourcePassageRequest,
  signal: AbortSignal,
  onDirectReadError: (error: unknown) => void,
): Promise<SessionSourcePassageResult> {
  const maxChars = Math.max(256, Math.min(32_000, Math.trunc(request.maxChars ?? 16_000)))
  const cleanPath = typeof request.path === 'string' ? request.path.trim() : ''
  const cleanLibraryId = typeof request.libraryId === 'string' && request.libraryId.trim() !== ''
    ? request.libraryId.trim()
    : undefined
  const cleanLabel = typeof request.label === 'string' ? request.label.trim() : ''
  const normalizePassagePath = (raw: string): string => raw.replace(/\\/gu, '/').replace(/^\.\//u, '')
  const formatFound = (
    path: string,
    raw: string,
    meta: {
      readonly page?: number
      readonly startLine?: number
      readonly endLine?: number
      readonly section?: string
      readonly libraryName?: string
    },
  ) => {
    const truncated = raw.length > maxChars
    return {
      found: true,
      path,
      content: truncated ? raw.slice(0, maxChars) : raw,
      ...pickDefined({
        page: meta.page,
        startLine: meta.startLine,
        endLine: meta.endLine,
        section: meta.section,
        libraryName: meta.libraryName,
        truncated: truncated ? true : undefined,
      }),
    }
  }

  let directReadStatus: 'skipped' | 'empty' | 'unavailable' | 'failed' = 'skipped'
  if (cleanPath !== '' && typeof store.read === 'function') {
    const hasValidNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 1
    try {
      const readResult = await store.read(cleanPath, {
        ...pickDefined({
          libraryId: cleanLibraryId,
          page: hasValidNum(request.page) ? Math.trunc(request.page) : undefined,
          startLine: hasValidNum(request.line) ? Math.max(1, Math.trunc(request.line) - 10) : undefined,
          endLine: hasValidNum(request.line) ? Math.trunc(request.line) + 30 : undefined,
        }),
      }, signal)
      if (readResult.stale) {
        return { found: false, path: readResult.path, reason: 'stale' }
      }
      if (readResult.content.trim() !== '') {
        return formatFound(readResult.path, readResult.content, readResult)
      }
      directReadStatus = 'empty'
    } catch (error: unknown) {
      signal.throwIfAborted()
      onDirectReadError(error)
      directReadStatus = error instanceof UnavailableOriginalError ? 'unavailable' : 'failed'
    }
  }

  const normalizedPath = normalizePassagePath(cleanPath)
  const requireExactPath = normalizedPath.includes('/') || directReadStatus === 'empty' || directReadStatus === 'failed'
  const queryText = (cleanLabel !== '' ? cleanLabel : normalizedPath).slice(0, 256).trim()
  if (queryText === '') return { found: false, reason: 'empty-source' }
  try {
    const searchRes = await store.search(queryText, {
      topK: 5,
      ...pickDefined({
        libraryId: cleanLibraryId,
        pathPrefix: normalizedPath !== '' ? normalizedPath : undefined,
      }),
      signal,
    })
    const filterPathMatches = (hits: typeof searchRes.hits) => {
      if (normalizedPath === '') return hits
      const exact = hits.filter(hit => normalizePassagePath(hit.path) === normalizedPath)
      if (exact.length > 0 || requireExactPath) return exact
      const suffix = hits.filter(hit => normalizePassagePath(hit.path).endsWith(`/${normalizedPath}`))
      const uniqueSuffixPaths = new Set(suffix.map(hit => normalizePassagePath(hit.path)))
      return uniqueSuffixPaths.size === 1 ? suffix : []
    }
    let pathMatches = filterPathMatches(searchRes.hits)
    if (pathMatches.length === 0 && normalizedPath !== '' && searchRes.hits.length === 0) {
      const broadened = await store.search(queryText, {
        topK: 5,
        ...pickDefined({ libraryId: cleanLibraryId }),
        signal,
      })
      pathMatches = filterPathMatches(broadened.hits)
    }
    const targetPage = typeof request.page === 'number' && Number.isFinite(request.page) && request.page >= 1
      ? Math.trunc(request.page)
      : undefined
    const best = pathMatches.find(hit =>
      (targetPage === undefined || hit.page === targetPage) && hit.snippet.trim() !== '',
    )
    return best === undefined ? { found: false, reason: 'not-found' } : formatFound(best.path, best.snippet, best)
  } catch (error) {
    signal.throwIfAborted()
    onDirectReadError(error)
    return { found: false, reason: 'search-failed' }
  }
}
