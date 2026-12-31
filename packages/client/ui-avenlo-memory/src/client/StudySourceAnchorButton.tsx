/**
 * Shared clickable knowledge source anchor button reused by Study Concept Deck,
 * Study Misconception Book, and Memory Book rows.
 */
import type React from 'react'
import { useCallback } from 'react'
import {
  AVENLO_OPEN_KNOWLEDGE_EVENT,
  pickDefined,
  sanitizeClientStudySourceRef,
  type StudyOpenKnowledgeDetail,
  type StudySourceRef,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'

/** Format callbacks used by {@link formatStudySourceRefLabel}. */
export interface StudySourceLabelFormatters {
  readonly defaultName: string
  readonly formatPage: (name: string, page: number) => string
  readonly formatLine: (name: string, line: number) => string
}

/**
 * Extract the readable filename segment from a POSIX or Windows path.
 * @param rawPath - Raw path string.
 * @returns Trailing filename segment, or empty string when blank.
 */
export function extractStudyFileBasename(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) return ''
  const parts = trimmed.split(/[/\\]+/u).filter(part => part.length > 0)
  return parts.at(-1) ?? trimmed
}

/**
 * Return true when `sourceRef` carries an actionable knowledge document reference.
 * @param sourceRef - Candidate source anchor.
 * @returns Whether `path`, `libraryId`, or `title` is non-empty.
 */
export function hasStudyKnowledgeAnchor(sourceRef: StudySourceRef | undefined): sourceRef is StudySourceRef {
  if (sourceRef === undefined) return false
  return (typeof sourceRef.path === 'string' && sourceRef.path.trim().length > 0)
    || (typeof sourceRef.libraryId === 'string' && sourceRef.libraryId.trim().length > 0)
    || (typeof sourceRef.title === 'string' && sourceRef.title.trim().length > 0)
}

/**
 * Format a compact display label for a {@link StudySourceRef} badge (e.g. `notes.pdf P.12`).
 * @param sourceRef - Validated or raw source anchor.
 * @param formatters - Localized label templates.
 * @returns Compact human-readable badge text.
 */
export function formatStudySourceRefLabel(
  sourceRef: StudySourceRef,
  formatters: StudySourceLabelFormatters,
): string {
  const rawName = (typeof sourceRef.title === 'string' && sourceRef.title.trim().length > 0)
    ? sourceRef.title.trim()
    : (typeof sourceRef.path === 'string' ? extractStudyFileBasename(sourceRef.path) : '')
  const name = rawName.length > 0 ? rawName : formatters.defaultName
  if (typeof sourceRef.page === 'number' && Number.isInteger(sourceRef.page) && sourceRef.page >= 1) {
    return formatters.formatPage(name, sourceRef.page)
  }
  if (typeof sourceRef.startLine === 'number' && Number.isInteger(sourceRef.startLine) && sourceRef.startLine >= 1) {
    return formatters.formatLine(name, sourceRef.startLine)
  }
  return name
}

/** Props accepted by {@link StudySourceAnchorButton}. */
export interface StudySourceAnchorButtonProps {
  readonly sourceRef: StudySourceRef
  readonly label: string
  readonly ariaLabel: string
  readonly className?: string | undefined
  readonly fallbackQuery?: string | undefined
  readonly sessionId?: string | undefined
  readonly onOpen?: ((sourceRef: StudySourceRef, fallbackQuery?: string) => void) | undefined
}

/**
 * Render a clickable source anchor button that delegates to `onOpen` when provided,
 * or dispatches a cancelable `AVENLO_OPEN_KNOWLEDGE_EVENT` deep link directly.
 * @param props - Sanitized source anchor metadata, display copy, and optional click handler.
 * @returns Source anchor button element.
 */
export function StudySourceAnchorButton({
  sourceRef,
  label,
  ariaLabel,
  className,
  fallbackQuery,
  sessionId,
  onOpen,
}: StudySourceAnchorButtonProps): React.JSX.Element {
  const handleClick = useCallback((): void => {
    if (onOpen !== undefined) {
      onOpen(sourceRef, fallbackQuery)
      return
    }
    if (typeof window === 'undefined' || typeof CustomEvent !== 'function') return
    const clean = sanitizeClientStudySourceRef(sourceRef)
    if (clean === undefined) return
    const query = (fallbackQuery?.trim() ?? '') !== '' ? fallbackQuery?.trim() : (clean.path ?? clean.title)
    const detail: StudyOpenKnowledgeDetail = pickDefined({
      sessionId,
      open: true,
      query,
      libraryId: clean.libraryId,
      workspaceId: clean.workspaceId,
      path: clean.path,
      title: clean.title,
      page: clean.page,
      startLine: clean.startLine,
      expectedSha256: clean.expectedSha256,
    })
    window.dispatchEvent(new CustomEvent<StudyOpenKnowledgeDetail>(AVENLO_OPEN_KNOWLEDGE_EVENT, {
      detail,
      cancelable: true,
    }))
  }, [fallbackQuery, onOpen, sessionId, sourceRef])

  return (
    <button
      type="button"
      className={className}
      data-avenlo-study-source=""
      aria-label={ariaLabel}
      onClick={handleClick}
    >
      {label}
    </button>
  )
}
