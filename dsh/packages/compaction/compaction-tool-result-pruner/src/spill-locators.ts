/** Pure linear-time spill-locator parsing, formatting, and payload naming utilities (zero filesystem I/O). */

import { createHash, randomUUID } from 'node:crypto'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionSeq } from '@deepseek-ai/dsh-session'

/** Maximum UTF-16 code-unit length retained for a matched spill locator before normalization. */
export const MAX_SPILL_LOCATOR_CHARS = 2048

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

function countLines(text: string): number {
  let lines = 1
  let pos = 0
  for (;;) {
    const next = text.indexOf('\n', pos)
    if (next === -1) return lines
    lines += 1
    pos = next + 1
  }
}

/**
 * Format a cap-exceeded notice when an oversized tool output cannot be spilled to disk.
 * @param byteLength - UTF-8 byte length of the original text payload.
 * @param capBytes - enforced byte cap that was exceeded.
 * @returns human- and model-readable cap notice line.
 */
export function formatSpillCapExceededNotice(byteLength: number, capBytes: number): string {
  return `[Original output (${formatBytes(byteLength)}) exceeded ${formatBytes(capBytes)} spill cap and was NOT saved to disk; `
    + 'head/tail excerpts retained below]'
}

/**
 * Format the standard locator line injected into pruned output after spilling to disk.
 * @param finalPath - absolute filesystem path of the written spill file.
 * @param fullText - full spilled UTF-8 text payload used to count lines.
 * @param byteLength - UTF-8 byte length of `fullText`.
 * @returns normalized locator line referencing `finalPath`.
 */
export function formatSpillLocatorLine(finalPath: string, fullText: string, byteLength: number): string {
  const lineCount = countLines(fullText)
  const normalizedPath = finalPath.replaceAll('\\', '/')
  return `Full tool output saved at: ${normalizedPath} (${lineCount} lines, ${byteLength} bytes; `
    + 'use `read` with offset/limit to inspect omitted lines).'
}

/**
 * Derive a collision-free, traversal-safe directory segment for a session spill folder
 * by combining a sanitized readable prefix with a 12-hex-char SHA-256 digest of `raw`.
 * @param raw - raw session identifier.
 * @returns bounded filesystem-safe segment string.
 */
export function sanitizeSpillSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 48)
  const prefix = cleaned.length > 0 ? cleaned : 'session'
  const hash = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12)
  return `${prefix}-${hash}`
}

/**
 * Concatenate all text blocks from a tool result and compute their UTF-8 byte length.
 * @param blocks - tool-result content blocks.
 * @returns full UTF-8 text and byte length, or `undefined` when no non-empty text is present.
 */
export function collectTextPayload(
  blocks: readonly ContentBlock[],
): { readonly fullText: string; readonly byteLength: number } | undefined {
  let singleText: string | undefined
  let textParts: string[] | undefined
  for (const block of blocks) {
    if (block.type !== 'text') continue
    if (singleText === undefined && textParts === undefined) {
      singleText = block.text
    } else if (textParts === undefined) {
      textParts = [singleText ?? '', block.text]
      singleText = undefined
    } else {
      textParts.push(block.text)
    }
  }
  const fullText = textParts !== undefined ? textParts.join('\n') : singleText
  if (fullText === undefined) return undefined
  const byteLength = Buffer.byteLength(fullText, 'utf8')
  return byteLength === 0 ? undefined : { fullText, byteLength }
}

/**
 * Build deterministic final and unique temporary spill filenames for a validated sequence number.
 * @param seq - tool-result sequence number (must be a non-negative safe integer).
 * @returns final and temporary filename pair.
 * @throws when `seq` is not a non-negative safe integer.
 */
export function formatSpillFileNames(seq: SessionSeq): { readonly finalName: string; readonly tmpName: string } {
  const numericSeq: number = seq
  if (!Number.isSafeInteger(numericSeq) || numericSeq < 0) {
    throw /* plain-error: reject malformed sequence numbers before building spill filenames. */ new RangeError(
      `spill: invalid sequence number (${String(numericSeq)}); expected a non-negative safe integer`,
    )
  }
  return { finalName: `seq-${numericSeq}.txt`, tmpName: `.seq-${numericSeq}.${randomUUID()}.tmp` }
}

/** Matches preserved spill locator lines and cap-exceeded notices in tool-result text blocks. */
export const SPILL_LOCATOR_RE = new RegExp(
  [
    'Full (?:formatted|grep|sorted) result stored at:[ \\t]*([^\\r\\n]+)',
    'Full tool output saved at:[ \\t]*([^\\r\\n]+)',
    '\\[Original output \\([^)\\r\\n]{1,64}\\) exceeded [^)\\r\\n]{1,64} spill cap and was NOT saved to disk;[^\\r\\n]{0,512}\\]',
  ].join('|'),
  'gu',
)

const SAVED_STATS_ANCHORED_RE = /^\d+\s+lines?,\s*\d+\s+bytes;/u
const STORED_PREFIX_RE = /^Full (?:formatted|grep|sorted) result stored at:/u
const STORED_GUIDANCE_ANCHORED_RE = /^\s+(?:Use|Run|Call|Inspect|Read|Grep)\b/iu
const CAP_NOTICE_TAIL = 'head/tail excerpts retained below]'
const CAP_NOTICE_MID = 'and was NOT saved to disk;'

function isWhitespaceAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index)
  if (code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12) {
    return true
  }
  return code > 127 && /\s/u.test(text.charAt(index))
}

function skipTrailingWhitespace(text: string, end: number): number {
  let cursor = end
  while (cursor > 0 && isWhitespaceAt(text, cursor - 1)) {
    cursor -= 1
  }
  return cursor
}

function truncateUtf16Safe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text
  let end = maxUnits
  if (end > 0) {
    const code = text.charCodeAt(end - 1)
    if (code >= 0xD800 && code <= 0xDBFF) {
      end -= 1
    }
  }
  return text.slice(0, end)
}

/**
 * Trim trailing unmatched closing delimiters (`)` and `]`) from a matched spill locator in O(N) time.
 * Pre-counts delimiter balances in one forward pass and decrements in O(1) while walking backwards.
 * @param rawMatch - raw spill locator substring captured from a tool-result block.
 * @returns normalized locator string with unmatched trailing closing parentheses and brackets removed.
 */
export function cleanMatchedSpillLocator(rawMatch: string): string {
  const trimmed = rawMatch.trim()
  let end = trimmed.length
  if (end === 0) return ''

  let excessParen = 0
  let excessBracket = 0
  for (let i = 0; i < end; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code === 40) excessParen -= 1
    else if (code === 41) excessParen += 1
    else if (code === 91) excessBracket -= 1
    else if (code === 93) excessBracket += 1
  }

  while (end > 0) {
    const code = trimmed.charCodeAt(end - 1)
    if (code === 41 && excessParen > 0) {
      excessParen -= 1
      end = skipTrailingWhitespace(trimmed, end - 1)
    } else if (code === 93 && excessBracket > 0) {
      excessBracket -= 1
      end = skipTrailingWhitespace(trimmed, end - 1)
    } else {
      break
    }
  }
  return end === trimmed.length ? trimmed : trimmed.slice(0, end)
}

function compactSavedOutputLocator(loc: string): string {
  let end = loc.length
  if (end > 0 && loc.charCodeAt(end - 1) === 46) {
    end -= 1
  }
  if (end === 0 || loc.charCodeAt(end - 1) !== 41) return loc

  const openIdx = loc.lastIndexOf('(', end - 2)
  if (openIdx <= 0) return loc
  if (loc.lastIndexOf(')', end - 2) > openIdx) return loc
  if (!isWhitespaceAt(loc, openIdx - 1)) return loc

  const inside = loc.slice(openIdx + 1, end - 1)
  if (!SAVED_STATS_ANCHORED_RE.test(inside)) return loc

  const cutIdx = skipTrailingWhitespace(loc, openIdx)
  return loc.slice(0, cutIdx)
}

function compactStoredResultLocator(loc: string): string {
  let end = loc.length
  if (end > 0 && loc.charCodeAt(end - 1) === 46) {
    end -= 1
  }
  if (end === 0) return loc

  const dotIdx = loc.lastIndexOf('.', end - 1)
  if (dotIdx === -1) return loc

  const tail = loc.slice(dotIdx + 1, end)
  if (!STORED_GUIDANCE_ANCHORED_RE.test(tail)) return loc
  return loc.slice(0, dotIdx).trimEnd()
}

function compactCapNoticeLocator(loc: string): string {
  if (!loc.endsWith(CAP_NOTICE_TAIL)) return loc
  const beforeTail = skipTrailingWhitespace(loc, loc.length - CAP_NOTICE_TAIL.length)
  if (!loc.endsWith(CAP_NOTICE_MID, beforeTail)) return loc

  const midStart = beforeTail - CAP_NOTICE_MID.length
  const cutIdx = skipTrailingWhitespace(loc, midStart)
  if (cutIdx === midStart) return loc
  return `${loc.slice(0, cutIdx)}; NOT saved to disk]`
}

/**
 * Strip trailing guidance prose from a spill locator line in O(N) time when preserving it under a tight budget.
 * @param loc - extracted spill locator string.
 * @returns compacted spill locator preserving the essential file path or cap warning.
 */
export function compactSpillLocator(loc: string): string {
  if (loc.startsWith('Full tool output saved at:')) {
    return compactSavedOutputLocator(loc)
  }
  if (STORED_PREFIX_RE.test(loc)) {
    return compactStoredResultLocator(loc)
  }
  if (loc.startsWith('[Original output (')) {
    return compactCapNoticeLocator(loc)
  }
  return loc
}

/**
 * Extract unique spill locator lines from `blocks` so pruning never drops pre-existing spill handles.
 * Caps individual matched locators at {@link MAX_SPILL_LOCATOR_CHARS} before normalization.
 * @param blocks - tool-result content blocks to scan.
 * @returns ordered unique spill locator strings.
 */
export function extractSpillLocators(blocks: readonly ContentBlock[]): string[] {
  const locators: string[] = []
  const seen = new Set<string>()
  for (const block of blocks) {
    if (block.type !== 'text') continue
    if (!block.text.includes('Full ') && !block.text.includes('[Original output (')) continue
    SPILL_LOCATOR_RE.lastIndex = 0
    for (const match of block.text.matchAll(SPILL_LOCATOR_RE)) {
      const bounded = truncateUtf16Safe(match[0], MAX_SPILL_LOCATOR_CHARS)
      const cleaned = cleanMatchedSpillLocator(bounded)
      if (cleaned.length > 0 && !seen.has(cleaned)) {
        seen.add(cleaned)
        locators.push(cleaned)
      }
    }
  }
  return locators
}
