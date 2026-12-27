/** Pure parsing, formatting, and UTF-16-safe truncation helpers for Avenlo chat tool cards. */
import { isPlainRecord } from '../dynamic-rpc.ts'

/** Structural match for a durable image attachment or preview URL rendered by {@link AvenloVisualCaptureCard}. */
export type AvenloVisualImageSource =
  | {
    readonly kind: 'attachment'
    readonly id: string
    readonly width?: number | undefined
    readonly height?: number | undefined
    readonly name?: string | undefined
  }
  | {
    readonly kind: 'preview'
    readonly url: string
    readonly width?: number | undefined
    readonly height?: number | undefined
    readonly name?: string | undefined
  }

/** Minimal structural shape of a tool-result text content block. */
export interface ToolTextContentBlock {
  readonly type?: unknown
  readonly text?: unknown
}

const COMPACT_TIME_FORMATTER = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

const SAFE_RASTER_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
])

const SAFE_PREVIEW_URL_PREFIX = /^(?:blob:|\/(?![/\\])|data:image\/(?:png|jpeg|webp|gif|avif);base64,)/iu

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/**
 * Check whether an image URL uses an allowed local/inline scheme or root-relative path for visual card rendering.
 * Permits `blob:`, root-relative paths (`/…`), and raster `data:image/*;base64,` URIs; rejects remote `http(s)://` URLs,
 * ASCII control characters, protocol-relative URLs (`//...` or `/\...`), executable schemes (`javascript:`), and SVG data URIs.
 * @param url - Candidate image URL returned by a preview source or image loader.
 * @returns `true` when `url` is non-empty, contains no ASCII control characters, and matches an allowed safe image URL prefix.
 */
export function isSafeVisualImageUrl(url: string): boolean {
  return url.length > 0 && !hasAsciiControlChar(url) && SAFE_PREVIEW_URL_PREFIX.test(url)
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function toAttachmentSource(
  record: Record<string, unknown>,
  fallbackName?: string,
): AvenloVisualImageSource | undefined {
  const id = nonEmptyString(record.id) ?? nonEmptyString(record.attachmentId)
  if (id === undefined) return undefined
  return {
    kind: 'attachment',
    id,
    width: positiveNumber(record.width),
    height: positiveNumber(record.height),
    name: nonEmptyString(record.name) ?? fallbackName,
  }
}

function toPreviewSource(
  record: Record<string, unknown>,
  fallbackName?: string,
): AvenloVisualImageSource | undefined {
  const url = nonEmptyString(record.url)
  if (url === undefined || !isSafeVisualImageUrl(url)) return undefined
  return {
    kind: 'preview',
    url,
    width: positiveNumber(record.width),
    height: positiveNumber(record.height),
    name: nonEmptyString(record.name) ?? fallbackName,
  }
}

function extractOneImageSource(entry: unknown): AvenloVisualImageSource | undefined {
  if (!isPlainRecord(entry)) return undefined
  const label = nonEmptyString(entry.label) ?? nonEmptyString(entry.name)

  if (entry.kind === 'attachment') return toAttachmentSource(entry, label)
  if (entry.kind === 'preview') return toPreviewSource(entry, label)

  if (isPlainRecord(entry.attachment)) {
    const nested = toAttachmentSource(entry.attachment, label)
    if (nested !== undefined) return nested
  }
  if (isPlainRecord(entry.preview)) {
    const nested = toPreviewSource(entry.preview, label)
    if (nested !== undefined) return nested
  }

  if (entry.type !== 'image') return undefined

  const directAttachment = toAttachmentSource(entry, label)
  if (directAttachment !== undefined) return directAttachment

  const directPreview = toPreviewSource(entry, label)
  if (directPreview !== undefined) return directPreview

  const base64 = nonEmptyString(entry.data)
  const mimeType = nonEmptyString(entry.mimeType)?.toLowerCase() ?? 'image/png'
  if (base64 !== undefined && SAFE_RASTER_MIME_TYPES.has(mimeType)) {
    return {
      kind: 'preview',
      url: `data:${mimeType};base64,${base64}`,
      width: positiveNumber(entry.width),
      height: positiveNumber(entry.height),
      name: label,
    }
  }
  return undefined
}

/**
 * Parse a JSON string into a plain key-value object record, returning `null` for invalid JSON or non-object payloads.
 * @param text - Raw serialized JSON string from tool arguments or results.
 * @returns Plain object record when valid, or `null` otherwise.
 */
export function parseToolJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  if (trimmed.length === 0) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isPlainRecord(parsed) ? parsed : null
  } catch (error: unknown) {
    if (error instanceof SyntaxError) return null
    throw error
  }
}

/**
 * Extract the text payload of the first `{ type: 'text', text: string }` entry in a tool content list.
 * @param content - Optional list of tool result content blocks.
 * @returns First matching text string, or an empty string when absent.
 */
export function extractFirstTextContent(content: readonly ToolTextContentBlock[] | undefined): string {
  if (content === undefined) return ''
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      return block.text
    }
  }
  return ''
}

/**
 * Extract normalized image attachment and preview sources from heterogeneous tool content blocks.
 * @param content - Optional list of raw tool content entries.
 * @returns Ordered array of validated {@link AvenloVisualImageSource} values.
 */
export function extractImageAttachments(content: readonly unknown[] | undefined): readonly AvenloVisualImageSource[] {
  if (content === undefined || content.length === 0) return []
  const out: AvenloVisualImageSource[] = []
  for (const entry of content) {
    const image = extractOneImageSource(entry)
    if (image !== undefined) out.push(image)
  }
  return out
}

/**
 * Format an epoch millisecond timestamp as a compact `HH:MM:SS` clock string using a cached `Intl.DateTimeFormat`.
 * @param epochMs - Unix timestamp in milliseconds.
 * @returns Formatted clock string, or an empty string when `epochMs` is not finite.
 */
export function formatCompactTime(epochMs: number): string {
  if (!Number.isFinite(epochMs)) return ''
  return COMPACT_TIME_FORMATTER.format(epochMs)
}

/**
 * Collapse inline whitespace and truncate a string to at most `maxChars` UTF-16 code units without splitting surrogate pairs.
 * @param text - Raw input string.
 * @param maxChars - Maximum allowed UTF-16 code units including the trailing ellipsis.
 * @returns Compact single-line string within `maxChars` code units.
 */
export function truncateInline(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  const normalized = text.replace(/\s+/gu, ' ').trim()
  if (normalized.length <= maxChars) return normalized
  if (maxChars === 1) return '…'
  let end = maxChars - 1
  const lastUnit = normalized.charCodeAt(end - 1)
  if (lastUnit >= 0xD800 && lastUnit <= 0xDBFF) {
    end -= 1
  }
  const prefix = normalized.slice(0, end).trimEnd()
  return `${prefix}…`
}
