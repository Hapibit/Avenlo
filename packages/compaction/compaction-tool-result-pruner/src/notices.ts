/** Omission notice formatting and recognition helpers for Layer-1 tool-result pruning. */

import { codePointLength, utf16IndexForCodePointOffset } from './config.ts'

/** Inclusive 1-based line interval extracted from a file read or range argument. */
export interface LineRange {
  /** Inclusive 1-based start line. */
  readonly start: number
  /** Inclusive 1-based end line (or `Infinity` when open-ended). */
  readonly end: number
}

const DUPLICATE_NOTICE_PREFIX = '[Duplicate output of '
const DUPLICATE_NOTICE_SUFFIX = ' chars) omitted — identical content appears verbatim later in this conversation]'

const STALE_READ_NOTICE_PREFIX = '[Stale file read of '
const STALE_READ_SUPERSEDED_SUFFIX = ' chars) omitted — superseded by a newer covering read later in this conversation]'
const STALE_READ_MODIFIED_SUFFIX = ' chars) omitted — file was modified later in this conversation]'

const SEARCH_FOLD_NOTICE_PREFIX = '[Superseded search output of '
const SEARCH_FOLD_DUPLICATE_SUFFIX = ' chars) omitted — superseded by a newer identical query later in this conversation]'
const SEARCH_FOLD_OUTLINE_SUFFIX = ' chars) omitted — superseded by a newer outline read later in this conversation]'
const SEARCH_FOLD_MUTATED_SUFFIX = ' chars) omitted — matched or scoped path was modified later in this conversation]'

const SUPERSEDED_OBSERVATION_NOTICE = '[Superseded observation omitted — newer observation available]'

/**
 * Format a compact omission placeholder for a duplicated non-error tool result.
 * @param toolName - resolved tool name.
 * @param charsBefore - original character count in Unicode code points.
 * @returns omission notice string.
 */
export function formatDuplicateNotice(toolName: string, charsBefore: number): string {
  return `${DUPLICATE_NOTICE_PREFIX}${toolName} (${charsBefore}${DUPLICATE_NOTICE_SUFFIX}`
}

/**
 * Determine whether `text` is a duplicate omission notice emitted by deduplication.
 * @param text - tool-result text to inspect.
 * @returns `true` when `text` matches a duplicate omission notice.
 */
export function isDuplicateOmissionNotice(text: string): boolean {
  if (!text.startsWith(DUPLICATE_NOTICE_PREFIX) || !text.endsWith(DUPLICATE_NOTICE_SUFFIX)) {
    return false
  }
  const inner = text.slice(DUPLICATE_NOTICE_PREFIX.length, text.length - DUPLICATE_NOTICE_SUFFIX.length)
  const openParen = inner.lastIndexOf(' (')
  if (openParen <= 0) return false
  return /^[1-9]\d*$/.test(inner.slice(openParen + 2))
}

/**
 * Format an omission placeholder for a superseded or post-mutation stale file read.
 * @param displayPath - original file path or resource display label.
 * @param charsBefore - original character count in Unicode code points.
 * @param reason - folding reason (`'superseded'` or `'modified'`).
 * @param range - optional finite line range read by the folded result.
 * @returns omission notice string.
 */
export function formatStaleReadNotice(
  displayPath: string,
  charsBefore: number,
  reason: 'superseded' | 'modified',
  range?: LineRange,
): string {
  const suffix = reason === 'superseded'
    ? STALE_READ_SUPERSEDED_SUFFIX
    : STALE_READ_MODIFIED_SUFFIX
  const rangePrefix = range !== undefined && Number.isFinite(range.end)
    ? `lines ${range.start}-${range.end}, `
    : ''
  return `${STALE_READ_NOTICE_PREFIX}${displayPath} (${rangePrefix}${charsBefore}${suffix}`
}

/**
 * Determine whether `text` is an omission notice previously emitted by
 * {@link ToolResultPruner.foldSupersededFileReads}.
 * @param text - tool-result text to inspect.
 * @returns `true` when `text` matches a stale-read omission notice.
 */
export function isStaleReadOmissionNotice(text: string): boolean {
  if (!text.startsWith(STALE_READ_NOTICE_PREFIX)) return false
  let suffixLength = 0
  if (text.endsWith(STALE_READ_SUPERSEDED_SUFFIX)) {
    suffixLength = STALE_READ_SUPERSEDED_SUFFIX.length
  } else if (text.endsWith(STALE_READ_MODIFIED_SUFFIX)) {
    suffixLength = STALE_READ_MODIFIED_SUFFIX.length
  } else {
    return false
  }
  const inner = text.slice(STALE_READ_NOTICE_PREFIX.length, text.length - suffixLength)
  const openParen = inner.lastIndexOf(' (')
  if (openParen <= 0) return false
  const meta = inner.slice(openParen + 2)
  if (/^[1-9]\d*$/.test(meta)) return true
  const rangedMatch = /^lines ([1-9]\d*)-([1-9]\d*), ([1-9]\d*)$/.exec(meta)
  if (rangedMatch === null) return false
  const start = Number(rangedMatch[1])
  const end = Number(rangedMatch[2])
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start
}

/**
 * Collapse whitespace and bound descriptor length for safe inline inclusion in omission notices.
 * @param raw - raw descriptor string value.
 * @param maxChars - maximum code-point length before adding an ellipsis.
 * @returns sanitized, length-bounded descriptor value.
 */
export function sanitizeDescriptorValue(raw: string, maxChars = 80): string {
  const collapsed = raw.replace(/\s+/gu, ' ').trim().replaceAll('"', '\'')
  if (codePointLength(collapsed) <= maxChars) return collapsed
  const cut = utf16IndexForCodePointOffset(collapsed, Math.max(1, maxChars - 1))
  return `${collapsed.slice(0, cut)}…`
}

function trimArg(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Format an omission placeholder for a superseded or invalidated search/outline result.
 * @param toolName - search or outline tool name.
 * @param args - parsed call arguments used to build a concise descriptor.
 * @param charsBefore - original character count in Unicode code points.
 * @param reason - folding trigger (`'duplicate'`, `'outline'`, or `'mutated'`).
 * @returns omission notice string.
 */
export function formatSearchFoldNotice(
  toolName: string,
  args: Record<string, unknown>,
  charsBefore: number,
  reason: 'duplicate' | 'outline' | 'mutated',
): string {
  const parts: string[] = []
  const query = trimArg(args['query'])
  if (query !== undefined) parts.push(`query="${sanitizeDescriptorValue(query)}"`)
  const pattern = trimArg(args['pattern'])
  if (pattern !== undefined) parts.push(`pattern="${sanitizeDescriptorValue(pattern)}"`)
  const pathVal = trimArg(args['path']) ?? trimArg(args['path_prefix'])
  if (pathVal !== undefined) parts.push(`path="${sanitizeDescriptorValue(pathVal)}"`)
  const libraryId = trimArg(args['library_id'])
  if (libraryId !== undefined) parts.push(`library_id="${sanitizeDescriptorValue(libraryId, 40)}"`)
  const domain = trimArg(args['domain'])
  if (domain !== undefined) parts.push(`domain="${sanitizeDescriptorValue(domain, 32)}"`)

  const descriptor = parts.length > 0 ? `${parts.join(', ')}, ` : ''
  const suffix = reason === 'duplicate'
    ? SEARCH_FOLD_DUPLICATE_SUFFIX
    : reason === 'outline'
      ? SEARCH_FOLD_OUTLINE_SUFFIX
      : SEARCH_FOLD_MUTATED_SUFFIX
  return `${SEARCH_FOLD_NOTICE_PREFIX}${toolName} (${descriptor}${charsBefore}${suffix}`
}

/**
 * Determine whether `text` is an omission notice previously emitted by
 * {@link ToolResultPruner.foldSupersededSearches}.
 * @param text - tool-result text to inspect.
 * @returns `true` when `text` matches a superseded-search omission notice.
 */
export function isSearchFoldOmissionNotice(text: string): boolean {
  if (!text.startsWith(SEARCH_FOLD_NOTICE_PREFIX)) return false
  let suffixLength = 0
  if (text.endsWith(SEARCH_FOLD_DUPLICATE_SUFFIX)) {
    suffixLength = SEARCH_FOLD_DUPLICATE_SUFFIX.length
  } else if (text.endsWith(SEARCH_FOLD_OUTLINE_SUFFIX)) {
    suffixLength = SEARCH_FOLD_OUTLINE_SUFFIX.length
  } else if (text.endsWith(SEARCH_FOLD_MUTATED_SUFFIX)) {
    suffixLength = SEARCH_FOLD_MUTATED_SUFFIX.length
  } else {
    return false
  }
  const inner = text.slice(SEARCH_FOLD_NOTICE_PREFIX.length, text.length - suffixLength)
  const openParen = inner.lastIndexOf(' (')
  if (openParen <= 0) return false
  const meta = inner.slice(openParen + 2)
  return /^(?:.+,\s*)?[1-9]\d*$/.test(meta)
}

/**
 * Format an omission placeholder for an older GUI observation folded in RAM.
 * @param toolName - observation tool name.
 * @param targetLabel - resolved observation window or screen target label.
 * @param charsBefore - original character count in Unicode code points.
 * @returns omission notice string.
 */
export function formatSupersededObservationNotice(
  toolName: string,
  targetLabel: string,
  charsBefore: number,
): string {
  const safeTarget = sanitizeDescriptorValue(targetLabel, 48)
  return `${SUPERSEDED_OBSERVATION_NOTICE} (${toolName}, target=${safeTarget}, ${charsBefore} chars)`
}

/**
 * Determine whether `text` is an omission notice previously emitted by
 * {@link ToolResultPruner.foldSupersededObservationOutputs}.
 * @param text - tool-result text to inspect.
 * @returns `true` when `text` matches a superseded-observation omission notice.
 */
export function isSupersededObservationNotice(text: string): boolean {
  return text.startsWith(SUPERSEDED_OBSERVATION_NOTICE)
}

/**
 * Determine whether `text` matches any Layer-1 omission notice format.
 * @param text - tool-result text to inspect.
 * @returns `true` if `text` is already an omission placeholder.
 */
export function isOmissionNotice(text: string): boolean {
  return isDuplicateOmissionNotice(text)
    || isStaleReadOmissionNotice(text)
    || isSearchFoldOmissionNotice(text)
    || isSupersededObservationNotice(text)
}
