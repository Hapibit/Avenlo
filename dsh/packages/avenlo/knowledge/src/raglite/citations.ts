import type { WorkspaceKnowledgeAccess } from '../access.ts'
import { truncateUtf16Safe } from '../parsers-streaming.ts'
import type {
  KnowledgeFileFormat,
  KnowledgePdfCitation,
  KnowledgeReadResult,
  KnowledgeSearchHit,
  KnowledgeSearchResponse,
} from '../types.ts'
import { type CitationSpanCheckResult, verifyCitationSpans } from './citation-span-check.ts'
import { ragliteReadBatchScope } from './store.ts'

export { type CitationSpanCheckResult, verifyCitationSpans }

/** Verified lightweight preview metadata for non-PDF documents rendered via `CitationPreviewModal`. */
export interface KnowledgePreviewCitation {
  readonly workspaceId: string
  readonly libraryId?: string
  readonly libraryName?: string
  readonly path: string
  readonly sha256: string
  readonly revisionId?: string
  readonly format: KnowledgeFileFormat
  readonly page?: number
  readonly startLine?: number
  readonly endLine?: number
  readonly quote: string
}

/**
 * Issue lightweight preview citation metadata for verified non-PDF documents so UI answer turns
 * can open `CitationPreviewModal` directly without relying on PDF-only page embeds.
 */
export function documentPreviewCitation(
  workspaceId: string | undefined,
  read: KnowledgeReadResult,
  expectedSha256: string | undefined,
  quote: string,
  hitCoords?: { readonly page?: number; readonly startLine?: number; readonly endLine?: number },
): KnowledgePreviewCitation | undefined {
  const effectiveWorkspaceId = workspaceId ?? ''
  const trimmedQuote = quote.trim()
  if ((effectiveWorkspaceId === '' && read.libraryId === undefined)
    || read.stale || read.format === 'pdf' || !expectedSha256 || read.currentSha256 !== expectedSha256
    || trimmedQuote === '' || !read.content.trim()) {
    return undefined
  }
  const page = hitCoords?.page ?? read.page
  const startLine = hitCoords?.startLine ?? read.startLine
  const endLine = hitCoords?.endLine ?? read.endLine
  return {
    workspaceId: effectiveWorkspaceId,
    ...(read.libraryId === undefined ? {} : { libraryId: read.libraryId }),
    ...(read.libraryName === undefined ? {} : { libraryName: read.libraryName }),
    path: read.path,
    sha256: read.currentSha256,
    ...(read.revisionId === undefined ? {} : { revisionId: read.revisionId }),
    format: read.format,
    ...(page === undefined ? {} : { page }),
    ...(startLine === undefined ? {} : { startLine }),
    ...(endLine === undefined ? {} : { endLine }),
    quote: truncateUtf16Safe(trimmedQuote, 280),
  }
}

/**
 * Issue a PDF link only from a successful original-byte read of the requested physical page.
 * @param workspaceId - Registered workspace identity.
 * @param read - Verified read slice from the original store.
 * @param expectedSha256 - Candidate SHA-256 digest from the search hit.
 * @returns Verified PDF citation metadata, or `undefined` when unverifiable.
 */
export function pdfCitation(
  workspaceId: string | undefined, read: KnowledgeReadResult, expectedSha256: string | undefined,
): KnowledgePdfCitation | undefined {
  const effectiveWorkspaceId = workspaceId ?? ''
  if ((effectiveWorkspaceId === '' && read.libraryId === undefined)
    || !read.revisionId || read.stale || read.format !== 'pdf' || read.currentSha256 !== expectedSha256
    || read.page === undefined || !Number.isSafeInteger(read.page) || read.page < 1 || !read.content.trim()) return undefined
  return {
    workspaceId: effectiveWorkspaceId,
    ...(read.libraryId === undefined ? {} : { libraryId: read.libraryId }),
    ...(read.libraryName === undefined ? {} : { libraryName: read.libraryName }),
    path: read.path,
    sha256: read.currentSha256,
    revisionId: read.revisionId,
    page: read.page,
    format: 'pdf',
  }
}

const PRIMARY_CITATION_LEAD_CHARS = 220
const PRIMARY_CITATION_TAIL_CHARS = 280
const MAX_PRIMARY_CITATION_CHARS = 1_100
const SUPPORT_CITATION_LEAD_CHARS = 140
const SUPPORT_CITATION_TAIL_CHARS = 180
const MAX_SUPPORT_CITATION_CHARS = 640

function computeMinimalCitationWindow(
  content: string,
  anchor: number,
  needleLength: number,
  isSupporting: boolean,
): { readonly start: number; readonly end: number } {
  const lead = isSupporting ? SUPPORT_CITATION_LEAD_CHARS : PRIMARY_CITATION_LEAD_CHARS
  const tail = isSupporting ? SUPPORT_CITATION_TAIL_CHARS : PRIMARY_CITATION_TAIL_CHARS
  const maxChars = isSupporting ? MAX_SUPPORT_CITATION_CHARS : MAX_PRIMARY_CITATION_CHARS
  const needleEnd = Math.min(content.length, anchor + needleLength)

  let start = Math.max(0, anchor - lead)
  if (start > 0) {
    const snapSearchLimit = Math.min(anchor, start + 64)
    for (let idx = start; idx < snapSearchLimit; idx += 1) {
      const ch = content.charAt(idx)
      if ('\n。！？!?；;'.includes(ch) || (ch === '.' && idx + 1 < anchor && /\s/u.test(content.charAt(idx + 1)))) {
        const candidate = idx + 1
        if (candidate <= anchor && needleEnd - candidate <= maxChars) {
          start = candidate
          while (start < anchor && /[ \t]/u.test(content.charAt(start))) start += 1
          break
        }
      }
    }
  }
  if (start > 0 && /[\uDC00-\uDFFF]/u.test(content.charAt(start))) start -= 1

  const desiredEnd = Math.min(content.length, Math.max(needleEnd, needleEnd + tail))
  let end = Math.min(desiredEnd, start + maxChars)
  if (end < content.length) {
    const snapForwardLimit = Math.min(content.length, start + maxChars, end + 64)
    let snapped = false
    for (let idx = end; idx < snapForwardLimit; idx += 1) {
      const ch = content.charAt(idx)
      if ('\n。！？!?；;'.includes(ch) || (ch === '.' && (idx + 1 >= content.length || /\s/u.test(content.charAt(idx + 1))))) {
        end = ch === '\n' ? idx : idx + 1
        snapped = true
        break
      }
    }
    if (!snapped) {
      const snapBackMin = Math.max(needleEnd, end - 48)
      for (let idx = end - 1; idx >= snapBackMin; idx -= 1) {
        const ch = content.charAt(idx)
        if ('\n。！？!?；;'.includes(ch) || (ch === '.' && idx + 1 < content.length && /\s/u.test(content.charAt(idx + 1)))) {
          end = ch === '\n' ? idx : idx + 1
          break
        }
      }
    }
  }
  if (end < content.length && /[\uDC00-\uDFFF]/u.test(content.charAt(end))) {
    end = Math.max(needleEnd, end - 1)
  }
  if (end < needleEnd) end = needleEnd
  return { start, end }
}

type VerifiedHit = KnowledgeSearchHit & {
  readonly verifiedSource?: KnowledgeReadResult & {
    readonly stale: false
    readonly contentOffsetChars: number
    readonly nextOffsetChars?: number
  }
}

interface VerifiedSearch extends KnowledgeSearchResponse {
  readonly hits: readonly VerifiedHit[]
  readonly supportingHits?: readonly VerifiedHit[]
  readonly sourceVerificationFailed?: true
  readonly avenloKnowledgePreviewCitations?: readonly KnowledgePreviewCitation[]
}

/**
 * Reopen each candidate in the owning workspace before exposing evidence or an original link.
 * @param store - Workspace store providing `read` and `currentRevisionIds`.
 * @param workspaceId - Registered workspace identity.
 * @param result - Candidate search response from the index engine.
 * @param signal - Request cancellation signal.
 * @param validate - Callback verifying live workspace ownership.
 * @param includeSource - Whether to attach `verifiedSource` evidence slices.
 * @returns Verified hits, supporting hits, and PDF page citations.
 */
export async function verifyRagliteSearch(
  store: Pick<WorkspaceKnowledgeAccess, 'read' | 'currentRevisionIds'>, workspaceId: string | undefined, result: KnowledgeSearchResponse,
  signal: AbortSignal, validate: () => Promise<void>, includeSource: boolean,
): Promise<VerifiedSearch> {
  const readFn = store.read
  if (!readFn) throw new Error('knowledge: 当前后端无法核验原件。')
  return ragliteReadBatchScope.run({ originals: new Map() }, async () => {
    const checked: VerifiedHit[] = []
    const nearby: VerifiedHit[] = []
    const citations = new Map<string, KnowledgePdfCitation>()
    const previewCitations = new Map<string, KnowledgePreviewCitation>()
    const supporting = new Set(result.supportingHits)
    const sliceCache = new Map<string, KnowledgeReadResult | null>()
    for (const hit of [...result.hits, ...supporting]) {
      signal.throwIfAborted()
      if (!hit.sha256) continue
      const sliceKey = JSON.stringify([
        hit.libraryId ?? '',
        hit.path,
        hit.sha256,
        hit.revisionId ?? '',
        hit.page ?? null,
        hit.format === 'xlsx' ? (hit.section ?? null) : null,
        hit.startLine ?? null,
        hit.endLine ?? null,
      ])
      let source: KnowledgeReadResult
      const cached = sliceCache.get(sliceKey)
      if (cached === null) continue
      if (cached !== undefined) {
        source = cached
      } else {
        try {
          source = await readFn.call(store, hit.path, {
            expectedSha256: hit.sha256,
            ...(hit.libraryId === undefined ? {} : { libraryId: hit.libraryId }),
            ...(hit.revisionId === undefined ? {} : { expectedRevisionId: hit.revisionId }),
            ...(hit.page === undefined ? {} : { page: hit.page }),
            ...(hit.format === 'xlsx' && hit.section !== undefined ? { sheet: hit.section } : {}),
            ...(hit.startLine === undefined ? {} : { startLine: hit.startLine }),
            ...(hit.endLine === undefined ? {} : { endLine: hit.endLine }),
          }, signal)
          sliceCache.set(sliceKey, source)
        } catch {
          signal.throwIfAborted()
          sliceCache.set(sliceKey, null)
          await validate()
          continue
        }
      }
      if (source.stale || source.path !== hit.path || source.currentSha256 !== hit.sha256 || source.revisionId !== hit.revisionId
        || (hit.libraryId !== undefined && source.libraryId !== hit.libraryId)
        || source.page !== hit.page || source.format !== hit.format || !source.content.trim()) continue
      const needle = hit.snippet.replace(/^…|…$/gu, '').trim()
      const anchor = needle ? source.content.indexOf(needle) : -1
      if (anchor < 0) continue
      const isSupportingHit = supporting.has(hit)
      const { start, end } = computeMinimalCitationWindow(source.content, anchor, needle.length, isSupportingHit)
      const destination = isSupportingHit ? nearby : checked
      destination.push({ ...hit, snippet: source.content.slice(anchor, anchor + needle.length), ...(includeSource
        ? { verifiedSource: { ...source, stale: false, content: source.content.slice(start, end), contentOffsetChars: start,
          ...(end < source.content.length ? { nextOffsetChars: end } : {}) } } : {}) })
      const citation = pdfCitation(workspaceId, source, hit.sha256)
      if (citation) citations.set(JSON.stringify(citation), citation)
      const preview = documentPreviewCitation(
        workspaceId,
        source,
        hit.sha256,
        source.content.slice(anchor, anchor + needle.length),
        {
          ...(hit.page === undefined ? {} : { page: hit.page }),
          ...(hit.startLine === undefined ? {} : { startLine: hit.startLine }),
          ...(hit.endLine === undefined ? {} : { endLine: hit.endLine }),
        },
      )
      if (preview !== undefined) {
        previewCitations.set(JSON.stringify([
          preview.libraryId ?? '',
          preview.path,
          preview.sha256,
          preview.page ?? null,
          preview.startLine ?? null,
          preview.endLine ?? null,
        ]), preview)
      }
    }
    await validate()
    const current = await store.currentRevisionIds?.(signal)
    const isCurrent = (hit: VerifiedHit) => hit.revisionId !== undefined && current?.has(hit.revisionId)
    const hits = checked.filter(isCurrent)
    const supportingHits = nearby.filter(hit => isCurrent(hit) && hits.some(anchor =>
      anchor.path === hit.path && anchor.revisionId === hit.revisionId && anchor.libraryId === hit.libraryId))
    const kept = [...hits, ...supportingHits]
    await validate()
    signal.throwIfAborted()
    const keptPreviewCitations = [...previewCitations.values()].filter(pc => kept.some(hit =>
      pc.libraryId === hit.libraryId
      && hit.path === pc.path
      && hit.sha256 === pc.sha256
      && hit.format !== 'pdf'
      && (hit.revisionId === undefined || pc.revisionId === undefined || hit.revisionId === pc.revisionId)
      && (hit.page === undefined || pc.page === hit.page)
      && (hit.startLine === undefined || pc.startLine === hit.startLine)))
    return { ...result, hits, ...(result.supportingHits === undefined ? {} : { supportingHits }),
      avenloKnowledgeCitations: [...citations.values()].filter(c => kept.some(hit =>
        c.libraryId === hit.libraryId && hit.path === c.path && hit.revisionId === c.revisionId && hit.page === c.page)),
      ...(keptPreviewCitations.length > 0 ? { avenloKnowledgePreviewCitations: keptPreviewCitations } : {}),
      ...(hits.length < result.hits.length || supportingHits.length < supporting.size ? { sourceVerificationFailed: true } : {}) }
  })
}
