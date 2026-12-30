/** Validate verified Host citations and fetch immutable originals through the authenticated Host. */
import type { CitationSpanCheckResult } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { isPlainRecord } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'

/** A PDF page verified by the workspace knowledge plugin. */
export interface KnowledgeCitation {
  readonly workspaceId: string
  readonly libraryId?: string
  readonly libraryName?: string
  readonly path: string
  readonly sha256: string
  readonly revisionId: string
  readonly page: number
  readonly format: 'pdf'
}

/** Verified preview citation metadata for non-PDF documents rendered via `CitationPreviewModal`. */
export interface KnowledgePreviewCitationEntry {
  readonly workspaceId: string
  readonly libraryId?: string
  readonly libraryName?: string
  readonly path: string
  readonly sha256: string
  readonly revisionId?: string
  readonly format: string
  readonly page?: number
  readonly startLine?: number
  readonly endLine?: number
  readonly quote: string
}

/** Host-generated RAGLite version identity. */
export const KNOWLEDGE_REVISION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u

/**
 * Read only structured metadata verified by the Host for the owning workspace (or standalone library in settings).
 * @param metadata - Recorded tool result metadata or settings search response.
 * @param workspaceId - Workspace of the original Session or current settings view.
 * @param libraryId - Optional standalone library ID when previewing outside a workspace context.
 * @returns Unique PDF references with one-based physical page numbers.
 */
export function verifiedPdfCitations(
  metadata: unknown,
  workspaceId: string,
  libraryId?: string,
): readonly KnowledgeCitation[] {
  if (!isPlainRecord(metadata) || !Array.isArray(metadata.avenloKnowledgeCitations)) return []
  const citations = new Map<string, KnowledgeCitation>()
  for (const value of metadata.avenloKnowledgeCitations.slice(0, 20) as unknown[]) {
    if (!isPlainRecord(value)) continue
    const { path, sha256, revisionId, page, format } = value
    const entryLibraryId = typeof value.libraryId === 'string' && KNOWLEDGE_REVISION_ID.test(value.libraryId)
      ? value.libraryId
      : undefined
    const entryLibraryName = typeof value.libraryName === 'string' && value.libraryName.trim() !== ''
      ? value.libraryName
      : undefined
    const ownerMatches = (value.workspaceId === workspaceId && (workspaceId !== '' || entryLibraryId !== undefined))
      || (libraryId !== undefined && entryLibraryId !== undefined && entryLibraryId === libraryId)
    if (!ownerMatches || format !== 'pdf' || typeof path !== 'string' || !/\.pdf$/iu.test(path)
      || /[\\:\p{Cc}]/u.test(path) || path.split('/').some(part => part === '' || part === '.' || part === '..')
      || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(sha256)
      || typeof revisionId !== 'string' || !KNOWLEDGE_REVISION_ID.test(revisionId)
      || typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1) continue
    citations.set(JSON.stringify([entryLibraryId ?? '', path, sha256, revisionId, page]), {
      workspaceId: typeof value.workspaceId === 'string' ? value.workspaceId : workspaceId,
      ...(entryLibraryId === undefined ? {} : { libraryId: entryLibraryId }),
      ...(entryLibraryName === undefined ? {} : { libraryName: entryLibraryName }),
      path, sha256, revisionId, page, format,
    })
  }
  return Array.from(citations.values())
}

/**
 * Validate non-PDF citation preview entries attached by the Host for the active workspace or library.
 * @param metadata - Recorded tool result metadata or settings search response.
 * @param workspaceId - Workspace of the original Session or current view.
 * @param libraryId - Optional standalone library ID when previewing outside a workspace context.
 * @returns Unique verified non-PDF citation references carrying bounded quote text and line/page coordinates.
 */
export function verifiedPreviewCitations(
  metadata: unknown,
  workspaceId: string,
  libraryId?: string,
): readonly KnowledgePreviewCitationEntry[] {
  if (!isPlainRecord(metadata) || !Array.isArray(metadata.avenloKnowledgePreviewCitations)) return []
  const citations = new Map<string, KnowledgePreviewCitationEntry>()
  for (const value of metadata.avenloKnowledgePreviewCitations.slice(0, 20) as unknown[]) {
    if (!isPlainRecord(value)) continue
    const { path, sha256, format, quote } = value
    const entryLibraryId = typeof value.libraryId === 'string' && KNOWLEDGE_REVISION_ID.test(value.libraryId)
      ? value.libraryId
      : undefined
    const entryLibraryName = typeof value.libraryName === 'string' && value.libraryName.trim() !== ''
      ? value.libraryName
      : undefined
    const revisionId = typeof value.revisionId === 'string' && KNOWLEDGE_REVISION_ID.test(value.revisionId)
      ? value.revisionId
      : undefined
    const ownerMatches = (value.workspaceId === workspaceId && (workspaceId !== '' || entryLibraryId !== undefined))
      || (libraryId !== undefined && entryLibraryId !== undefined && entryLibraryId === libraryId)
    if (!ownerMatches || typeof format !== 'string' || format === 'pdf' || format.trim() === ''
      || typeof path !== 'string'
      || /[\\:\p{Cc}]/u.test(path) || path.split('/').some(part => part === '' || part === '.' || part === '..')
      || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(sha256)
      || typeof quote !== 'string' || quote.trim() === '') continue
    const page = typeof value.page === 'number' && Number.isSafeInteger(value.page) && value.page >= 1
      ? value.page
      : undefined
    const startLine = typeof value.startLine === 'number' && Number.isSafeInteger(value.startLine) && value.startLine >= 1
      ? value.startLine
      : undefined
    const endLine = typeof value.endLine === 'number' && Number.isSafeInteger(value.endLine) && value.endLine >= 1
      ? value.endLine
      : undefined
    const trimmedQuote = quote.trim().slice(0, 280)
    const key = JSON.stringify([entryLibraryId ?? '', path, sha256, page ?? null, startLine ?? null, trimmedQuote.slice(0, 80)])
    citations.set(key, {
      workspaceId: typeof value.workspaceId === 'string' ? value.workspaceId : workspaceId,
      ...(entryLibraryId === undefined ? {} : { libraryId: entryLibraryId }),
      ...(entryLibraryName === undefined ? {} : { libraryName: entryLibraryName }),
      path,
      sha256,
      ...(revisionId === undefined ? {} : { revisionId }),
      format,
      ...(page === undefined ? {} : { page }),
      ...(startLine === undefined ? {} : { startLine }),
      ...(endLine === undefined ? {} : { endLine }),
      quote: trimmedQuote,
    })
  }
  return Array.from(citations.values())
}

/**
 * Load the immutable original addressed by a verified reference from the same Host as the UI.
 * @param citation - Workspace or library identity, relative path, SHA, and revision verified by the Host.
 * @param sessionId - Original Session for chat access; absent from settings.
 * @param signal - Preview lifetime.
 * @returns PDF bytes from the authenticated response.
 */
export async function fetchKnowledgeOriginal(
  citation: KnowledgeCitation, sessionId: string | undefined, signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const { workspaceId, libraryId, path, sha256, revisionId } = citation
  const query = new URLSearchParams({ path, sha256, revisionId })
  if (workspaceId !== '') query.set('workspaceId', workspaceId)
  if (libraryId !== undefined) query.set('libraryId', libraryId)
  if (sessionId !== undefined) query.set('sessionId', sessionId)
  const response = await fetch(`api/avenlo/knowledge/original?${query}`, {
    signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  })
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (!response.ok || type !== 'application/pdf') {
    await response.body?.cancel()
    throw new Error('Knowledge original unavailable')
  }
  const data = await response.arrayBuffer()
  signal.throwIfAborted()
  return new Uint8Array(data)
}

/** Verify settled assistant reply claims against retained turn KB excerpts on the Host. */
export type VerifyAnswerCitations = (
  sessionId: string,
  answerText: string,
  turn: number,
  signal: AbortSignal,
) => Promise<CitationSpanCheckResult | null>

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

/**
 * Ask the Host to deterministically verify numeric, date, version, and clause tokens in a settled answer
 * against the KB excerpts retrieved during the same turn.
 * @param sessionId - Owning root session identifier.
 * @param answerText - Settled assistant plain-text reply.
 * @param turn - Zero- or one-based turn index from the chat Turn model.
 * @param signal - Abort signal cancelling the verification request.
 * @returns Validated verification summary, or `null` when unavailable or unsupported by the Host.
 */
export async function fetchVerifyAnswerCitations(
  sessionId: string,
  answerText: string,
  turn: number,
  signal: AbortSignal,
): Promise<CitationSpanCheckResult | null> {
  const response = await fetch('api/avenlo/knowledge/verify-citations', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, answerText, turn }),
    signal,
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
  })
  if (!response.ok) {
    await response.body?.cancel()
    return null
  }
  const payload: unknown = await response.json()
  signal.throwIfAborted()
  if (payload === null) return null
  if (
    !isPlainRecord(payload)
    || typeof payload.verified !== 'boolean'
    || !isStringArray(payload.matchedTokens)
    || !isStringArray(payload.unsupportedTokens)
  ) {
    return null
  }
  return {
    verified: payload.verified,
    matchedTokens: payload.matchedTokens,
    unsupportedTokens: payload.unsupportedTokens,
  }
}
