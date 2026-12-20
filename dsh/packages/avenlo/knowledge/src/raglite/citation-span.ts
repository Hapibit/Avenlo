/**
 * Deterministic verbatim, whitespace-normalized, and anchor-bounded quote span grounding
 * (following arXiv:2607.24651 and arXiv:2509.20859).
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/citation-span
 */

const DEFAULT_CONTEXT_BEFORE = 220
const DEFAULT_CONTEXT_AFTER = 260
const DEFAULT_MAX_EXCERPT_CHARS = 1_200
const MIN_ANCHOR_QUOTE_CHARS = 24
const ANCHOR_SLICE_CHARS = 28
const MAX_NORMALIZED_SCAN_CHARS = 512 * 1024

/** Options controlling surrounding excerpt boundaries for {@link locateCitationQuoteSpan}. */
export interface CitationQuoteSpanOptions {
  readonly contextCharsBefore?: number
  readonly contextCharsAfter?: number
  readonly maxExcerptChars?: number
  readonly baseLine?: number
}

/** Deterministic sub-span match coordinates inside `content` and its bounded `excerpt` window. */
export interface CitationQuoteSpanMatch {
  readonly found: boolean
  readonly contentStart: number
  readonly contentEnd: number
  readonly excerpt: string
  readonly highlightStart: number
  readonly highlightEnd: number
  readonly startLine: number
  readonly endLine: number
  readonly matchKind: 'exact' | 'whitespace-normalized' | 'anchor-fuzzy' | 'unmatched'
}

/** Strip surrounding search ellipsis before attempting sub-span grounding. */
export function cleanQuoteInput(quote: string): string {
  return quote
    .replace(/^(?:…|\.{3})\s*/gu, '')
    .replace(/\s*(?:…|\.{3})$/gu, '')
    .trim()
}

function countNewlines(text: string, from: number, toExclusive: number): number {
  let count = 0
  const end = Math.min(text.length, Math.max(from, toExclusive))
  for (let i = Math.max(0, from); i < end; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1
  }
  return count
}

function isLowSurrogate(ch: number): boolean {
  return ch >= 0xDC00 && ch <= 0xDFFF
}

function safeExcerptBounds(
  content: string,
  matchStart: number,
  matchEnd: number,
  contextBefore: number,
  contextAfter: number,
  maxExcerptChars: number,
): { readonly start: number; readonly end: number } {
  const matchLen = Math.max(0, matchEnd - matchStart)
  if (matchLen >= maxExcerptChars) {
    let start = matchStart
    let end = Math.min(content.length, start + maxExcerptChars)
    if (start > 0 && isLowSurrogate(content.charCodeAt(start))) start -= 1
    if (end < content.length && isLowSurrogate(content.charCodeAt(end))) end -= 1
    return { start, end: Math.max(start, end) }
  }

  let start = Math.max(0, matchStart - contextBefore)
  if (start > 0) {
    const snapLimit = Math.min(matchStart, start + Math.floor(contextBefore * 0.35))
    for (let i = start; i < snapLimit; i += 1) {
      const ch = content.charAt(i)
      if (ch === '\n' || '。！？!?；;'.includes(ch)) {
        const candidate = i + 1
        if (candidate <= matchStart && matchEnd - candidate <= maxExcerptChars) {
          start = candidate
          while (start < matchStart && /[ \t]/u.test(content.charAt(start))) start += 1
          break
        }
      }
    }
  }
  if (start > 0 && isLowSurrogate(content.charCodeAt(start))) start -= 1

  let end = Math.min(content.length, Math.max(matchEnd, matchEnd + contextAfter), start + maxExcerptChars)
  if (end < content.length) {
    const snapLimit = Math.min(content.length, start + maxExcerptChars, end + 64)
    for (let i = end; i < snapLimit; i += 1) {
      const ch = content.charAt(i)
      if (ch === '\n' || '。！？!?；;'.includes(ch)) {
        end = ch === '\n' ? i : i + 1
        break
      }
    }
  }
  if (end < content.length && isLowSurrogate(content.charCodeAt(end))) end = Math.max(matchEnd, end - 1)
  if (end < matchEnd) end = Math.min(content.length, matchEnd)
  return { start, end }
}

interface NormalizedContentIndex {
  readonly text: string
  readonly lowerText: string
  readonly origStart: Int32Array
  readonly origEnd: Int32Array
  readonly lowerOrigStart: Int32Array
  readonly lowerOrigEnd: Int32Array
}

function buildNormalizedContentIndex(rawContent: string): NormalizedContentIndex {
  const content = rawContent.length > MAX_NORMALIZED_SCAN_CHARS ? rawContent.slice(0, MAX_NORMALIZED_SCAN_CHARS) : rawContent
  const normChunks: string[] = []
  const origStart = new Int32Array(content.length)
  const origEnd = new Int32Array(content.length)
  let normLength = 0

  let i = 0
  while (i < content.length) {
    if (/\s/u.test(content[i] ?? '')) {
      const wsStart = i
      while (i < content.length && /\s/u.test(content[i] ?? '')) i += 1
      if (normLength > 0 && i < content.length) {
        normChunks.push(' ')
        origStart[normLength] = wsStart
        origEnd[normLength] = i
        normLength += 1
      }
      continue
    }
    const runStart = i
    while (i < content.length && !/\s/u.test(content[i] ?? '')) {
      origStart[normLength] = i
      origEnd[normLength] = i + 1
      normLength += 1
      i += 1
    }
    normChunks.push(content.slice(runStart, i))
  }

  let text = normChunks.join('')
  while (normLength > 0 && text.charCodeAt(normLength - 1) === 32) {
    normLength -= 1
  }
  if (normLength < text.length) text = text.slice(0, normLength)

  const trimmedStart = origStart.subarray(0, normLength)
  const trimmedEnd = origEnd.subarray(0, normLength)
  const lowerText = text.toLowerCase()
  if (lowerText.length === text.length) {
    return {
      text,
      lowerText,
      origStart: trimmedStart,
      origEnd: trimmedEnd,
      lowerOrigStart: trimmedStart,
      lowerOrigEnd: trimmedEnd,
    }
  }

  const lowerChunks: string[] = []
  const lowerStartArr: number[] = []
  const lowerEndArr: number[] = []
  for (let idx = 0; idx < normLength; idx += 1) {
    const ch = text[idx] ?? ''
    const lowered = ch.toLowerCase()
    const s = trimmedStart[idx] ?? 0
    const e = trimmedEnd[idx] ?? s + 1
    lowerChunks.push(lowered)
    for (let k = 0; k < lowered.length; k += 1) {
      lowerStartArr.push(s)
      lowerEndArr.push(e)
    }
  }
  return {
    text,
    lowerText: lowerChunks.join(''),
    origStart: trimmedStart,
    origEnd: trimmedEnd,
    lowerOrigStart: Int32Array.from(lowerStartArr),
    lowerOrigEnd: Int32Array.from(lowerEndArr),
  }
}

function matchAnchorWindow(
  lowerText: string,
  lowerQuote: string,
): { readonly startIdx: number; readonly endIdxExclusive: number } | undefined {
  if (lowerQuote.length < MIN_ANCHOR_QUOTE_CHARS) return undefined
  const head = lowerQuote.slice(0, ANCHOR_SLICE_CHARS).trim()
  const tail = lowerQuote.slice(-ANCHOR_SLICE_CHARS).trim()
  if (head.length < 10 || tail.length < 10) return undefined
  const maxSpan = Math.ceil(lowerQuote.length * 1.65) + 48
  let searchFrom = 0
  while (searchFrom < lowerText.length) {
    const headIdx = lowerText.indexOf(head, searchFrom)
    if (headIdx < 0) return undefined
    const minTailStart = headIdx + head.length
    const maxTailEnd = Math.min(lowerText.length, headIdx + maxSpan)
    const tailIdx = lowerText.indexOf(tail, minTailStart)
    if (tailIdx >= minTailStart && tailIdx + tail.length <= maxTailEnd) {
      return { startIdx: headIdx, endIdxExclusive: tailIdx + tail.length }
    }
    searchFrom = headIdx + 1
  }
  return undefined
}

/**
 * Deterministically locate a verbatim or whitespace-normalized quote inside `content`, returning
 * exact character highlight offsets within a bounded excerpt window and 1-based line coordinates.
 */
export function locateCitationQuoteSpan(
  content: string,
  quote: string,
  options: CitationQuoteSpanOptions = {},
): CitationQuoteSpanMatch {
  const contextBefore = Math.max(0, Math.trunc(options.contextCharsBefore ?? DEFAULT_CONTEXT_BEFORE))
  const contextAfter = Math.max(0, Math.trunc(options.contextCharsAfter ?? DEFAULT_CONTEXT_AFTER))
  const maxExcerptChars = Math.max(120, Math.trunc(options.maxExcerptChars ?? DEFAULT_MAX_EXCERPT_CHARS))
  const baseLine = Math.max(1, Math.trunc(options.baseLine ?? 1))

  if (content.length === 0) {
    return {
      found: false,
      contentStart: 0,
      contentEnd: 0,
      excerpt: '',
      highlightStart: 0,
      highlightEnd: 0,
      startLine: baseLine,
      endLine: baseLine,
      matchKind: 'unmatched',
    }
  }

  const cleaned = cleanQuoteInput(quote)
  const fallbackExcerpt = (() => {
    let end = Math.min(content.length, maxExcerptChars)
    if (end < content.length && isLowSurrogate(content.charCodeAt(end))) end -= 1
    return content.slice(0, Math.max(0, end))
  })()
  const fallbackEndLine = baseLine + countNewlines(fallbackExcerpt, 0, Math.max(0, fallbackExcerpt.length - 1))

  if (cleaned.length === 0) {
    return {
      found: false,
      contentStart: 0,
      contentEnd: 0,
      excerpt: fallbackExcerpt,
      highlightStart: 0,
      highlightEnd: 0,
      startLine: baseLine,
      endLine: fallbackEndLine,
      matchKind: 'unmatched',
    }
  }

  let matchStart = -1
  let matchEnd = -1
  let matchKind: CitationQuoteSpanMatch['matchKind'] = 'unmatched'

  const exactIdx = content.indexOf(cleaned)
  if (exactIdx >= 0) {
    matchStart = exactIdx
    matchEnd = exactIdx + cleaned.length
    matchKind = 'exact'
  } else {
    const norm = buildNormalizedContentIndex(content)
    const normQuote = cleaned.replace(/\s+/gu, ' ').trim()
    const normIdx = normQuote.length > 0 ? norm.text.indexOf(normQuote) : -1
    if (normIdx >= 0) {
      const start = norm.origStart[normIdx]
      const end = norm.origEnd[normIdx + normQuote.length - 1]
      if (start !== undefined && end !== undefined) {
        matchStart = start
        matchEnd = end
        matchKind = 'whitespace-normalized'
      }
    } else {
      const lowerQuote = normQuote.toLowerCase()
      const lowerIdx = lowerQuote.length > 0 ? norm.lowerText.indexOf(lowerQuote) : -1
      if (lowerIdx >= 0) {
        const start = norm.lowerOrigStart[lowerIdx]
        const end = norm.lowerOrigEnd[lowerIdx + lowerQuote.length - 1]
        if (start !== undefined && end !== undefined) {
          matchStart = start
          matchEnd = end
          matchKind = 'whitespace-normalized'
        }
      } else {
        const anchored = matchAnchorWindow(norm.lowerText, lowerQuote)
        if (anchored !== undefined) {
          const start = norm.lowerOrigStart[anchored.startIdx]
          const end = norm.lowerOrigEnd[anchored.endIdxExclusive - 1]
          if (start !== undefined && end !== undefined) {
            matchStart = start
            matchEnd = end
            matchKind = 'anchor-fuzzy'
          }
        }
      }
    }
  }

  if (matchStart < 0 || matchEnd <= matchStart) {
    return {
      found: false,
      contentStart: 0,
      contentEnd: 0,
      excerpt: fallbackExcerpt,
      highlightStart: 0,
      highlightEnd: 0,
      startLine: baseLine,
      endLine: fallbackEndLine,
      matchKind: 'unmatched',
    }
  }

  const startLine = baseLine + countNewlines(content, 0, matchStart)
  const endLine = startLine + countNewlines(content, matchStart, Math.max(matchStart, matchEnd - 1))
  const windowBounds = safeExcerptBounds(content, matchStart, matchEnd, contextBefore, contextAfter, maxExcerptChars)
  const excerpt = content.slice(windowBounds.start, windowBounds.end)
  const highlightStart = Math.max(0, matchStart - windowBounds.start)
  const highlightEnd = Math.min(excerpt.length, Math.max(highlightStart, matchEnd - windowBounds.start))

  return {
    found: true,
    contentStart: matchStart,
    contentEnd: matchEnd,
    excerpt,
    highlightStart,
    highlightEnd,
    startLine,
    endLine,
    matchKind,
  }
}
