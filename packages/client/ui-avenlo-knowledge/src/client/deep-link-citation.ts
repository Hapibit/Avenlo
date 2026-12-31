/**
 * Safe parser for `avenlo:open-knowledge-entry` deep-link payloads targeting exact page/line
 * citation previews inside `CitationPreviewModal`.
 */
import type { CitationPreviewRequest } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import {
  isSafeClientRelativeStudyPath,
  pickDefined,
  sanitizeClientStudySourceRef,
  type StudyOpenKnowledgeDetail,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'

/** Validated deep-link preview target derived from a {@link StudyOpenKnowledgeDetail} event. */
export interface DeepLinkCitationPreview {
  readonly request: CitationPreviewRequest
  readonly title?: string
}

/**
 * Parse an `AVENLO_OPEN_KNOWLEDGE_EVENT` detail into a {@link DeepLinkCitationPreview} when
 * it carries a safe relative `path`, or return `null` to fall back to popover search.
 * @param detail - Raw deep-link event detail from `avenlo:open-knowledge-entry`.
 * @param citationWorkspaceId - Optional workspace id used to scope local preview reads.
 * @returns Validated citation preview target, or `null` when missing or unsafe.
 */
export function parseDeepLinkCitationPreview(
  detail: StudyOpenKnowledgeDetail | undefined,
  citationWorkspaceId?: string,
): DeepLinkCitationPreview | null {
  if (detail === undefined) return null
  const sanitized = sanitizeClientStudySourceRef(detail)
  if (sanitized?.path === undefined || !isSafeClientRelativeStudyPath(sanitized.path)) {
    return null
  }
  const workspaceId = sanitized.workspaceId
    ?? (citationWorkspaceId !== undefined && citationWorkspaceId !== '' ? citationWorkspaceId : undefined)
  const request: CitationPreviewRequest = {
    path: sanitized.path,
    ...pickDefined({
      libraryId: sanitized.libraryId,
      workspaceId,
      page: sanitized.page,
      startLine: sanitized.startLine,
      expectedSha256: sanitized.expectedSha256,
    }),
  }
  return {
    request,
    ...(sanitized.title === undefined ? {} : { title: sanitized.title }),
  }
}

/**
 * Extract the fallback search query when `CitationPreviewModal` cannot open directly
 * (missing `path`, unavailable local preview RPC, or remote RAGFlow mode).
 * @param detail - Raw deep-link event detail from `avenlo:open-knowledge-entry`.
 * @returns Non-empty search query fallback, or an empty string.
 */
export function extractFallbackKnowledgeQuery(detail: StudyOpenKnowledgeDetail | undefined): string {
  if (typeof detail?.query === 'string' && detail.query.trim() !== '') {
    return detail.query
  }
  if (typeof detail?.path === 'string' && detail.path.trim() !== '') {
    return detail.path.trim()
  }
  if (typeof detail?.title === 'string' && detail.title.trim() !== '') {
    return detail.title.trim()
  }
  return ''
}
