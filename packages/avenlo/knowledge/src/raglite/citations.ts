import type { WorkspaceKnowledgeAccess } from '../access.ts'
import type { KnowledgePdfCitation, KnowledgeReadResult, KnowledgeSearchHit, KnowledgeSearchResponse } from '../types.ts'
import { ragliteReadBatchScope } from './store.ts'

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
      let start = Math.max(0, anchor - 240)
      if (start && /[\uDC00-\uDFFF]/u.test(source.content.charAt(start))) start--
      let end = Math.min(source.content.length, start + (supporting.has(hit) ? 1600 : 4000))
      if (end < source.content.length && /[\uDC00-\uDFFF]/u.test(source.content.charAt(end))) end--
      const destination = supporting.has(hit) ? nearby : checked
      destination.push({ ...hit, snippet: source.content.slice(anchor, anchor + needle.length), ...(includeSource
        ? { verifiedSource: { ...source, stale: false, content: source.content.slice(start, end), contentOffsetChars: start,
          ...(end < source.content.length ? { nextOffsetChars: end } : {}) } } : {}) })
      const citation = pdfCitation(workspaceId, source, hit.sha256)
      if (citation) citations.set(JSON.stringify(citation), citation)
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
    return { ...result, hits, ...(result.supportingHits === undefined ? {} : { supportingHits }),
      avenloKnowledgeCitations: [...citations.values()].filter(c => kept.some(hit =>
        c.libraryId === hit.libraryId && hit.path === c.path && hit.revisionId === c.revisionId && hit.page === c.page)),
      ...(hits.length < result.hits.length || supportingHits.length < supporting.size ? { sourceVerificationFailed: true } : {}) }
  })
}
