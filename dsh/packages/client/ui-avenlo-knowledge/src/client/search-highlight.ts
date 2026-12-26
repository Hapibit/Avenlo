/**
 * Pure formatting, tokenization, and recent-query helpers for the Knowledge Base Search Pro UI.
 * All highlighting operates on plain-text slices without RegExp execution on snippets or raw HTML injection.
 * @module @deepseek-ai/dsh-client-ui-avenlo-knowledge/client/search-highlight
 */

import type { KnowledgeSearchHit } from '@deepseek-ai/dsh-avenlo-knowledge/types'

/** Hard upper bound on distinct query tokens highlighted per snippet. */
export const MAX_HIGHLIGHT_TOKENS = 16

/** Hard upper bound on in-session recent search queries retained in the quick-pill strip. */
export const MAX_RECENT_SEARCH_QUERIES = 5

const MAX_QUERY_SCAN_CHARS = 512
const MAX_HIGHLIGHT_TOKEN_CACHE = 32
const highlightTokenCache = new Map<string, readonly string[]>()
const CJK_CHAR_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u
const WORD_CHAR_PATTERN = /[\p{L}\p{N}]/u
const WORD_CONNECTOR_PATTERN = /^[-_.]$/u
const ASCII_SINGLE_ALNUM_PATTERN = /^[a-z0-9]$/u

/** One contiguous plain-text slice produced by {@link tokenizeSearchHighlight}. */
export interface SearchHighlightSegment {
  /** Exact original substring from the input snippet. */
  readonly text: string
  /** `true` when this slice matched one or more normalized query tokens. */
  readonly matched: boolean
}

function isCjkChar(char: string): boolean {
  return CJK_CHAR_PATTERN.test(char)
}

function isNonCjkWordChar(char: string): boolean {
  return !isCjkChar(char) && WORD_CHAR_PATTERN.test(char)
}

function isAsciiAlnum(char: string | undefined): boolean {
  return char !== undefined && ASCII_SINGLE_ALNUM_PATTERN.test(char)
}

/**
 * Split a search query into deduplicated, case-normalized English/numeric/Chinese tokens.
 * Uses a bounded linear character scan (zero RegExp backtracking) and caps output at {@link MAX_HIGHLIGHT_TOKENS}.
 * @param query - Raw user search query.
 * @returns Deduplicated lowercase tokens (at most `16`).
 */
export function extractSearchHighlightTokens(query: string): readonly string[] {
  const cached = highlightTokenCache.get(query)
  if (cached !== undefined) {
    highlightTokenCache.delete(query)
    highlightTokenCache.set(query, cached)
    return cached
  }
  const bounded = query.slice(0, MAX_QUERY_SCAN_CHARS)
  const chars = Array.from(bounded)
  const tokens: string[] = []
  const seen = new Set<string>()

  const pushToken = (raw: string): void => {
    const normalized = raw.toLowerCase()
    if (normalized.length === 0 || seen.has(normalized)) return
    seen.add(normalized)
    tokens.push(normalized)
  }

  let index = 0
  while (index < chars.length && tokens.length < MAX_HIGHLIGHT_TOKENS) {
    const ch = chars[index]
    if (ch === undefined) break

    if (isCjkChar(ch)) {
      let end = index + 1
      while (end < chars.length) {
        const next = chars[end]
        if (next === undefined || !isCjkChar(next)) break
        end += 1
      }
      pushToken(chars.slice(index, end).join(''))
      index = end
      continue
    }

    if (isNonCjkWordChar(ch)) {
      let end = index + 1
      while (end < chars.length) {
        const next = chars[end]
        if (next === undefined) break
        if (isNonCjkWordChar(next)) {
          end += 1
          continue
        }
        const after = chars[end + 1]
        if (WORD_CONNECTOR_PATTERN.test(next) && after !== undefined && isNonCjkWordChar(after)) {
          end += 2
          continue
        }
        break
      }
      pushToken(chars.slice(index, end).join(''))
      index = end
      continue
    }

    index += 1
  }

  if (highlightTokenCache.size >= MAX_HIGHLIGHT_TOKEN_CACHE) {
    const oldest = highlightTokenCache.keys().next().value
    if (oldest !== undefined) highlightTokenCache.delete(oldest)
  }
  highlightTokenCache.set(query, tokens)
  return tokens
}

interface ProjectedLowerText {
  readonly lower: string
  readonly mapLowerStartToOrig: (lowerIndex: number) => number
  readonly mapLowerEndToOrig: (lowerEnd: number) => number
}

function projectLowerText(text: string): ProjectedLowerText {
  const simpleLower = text.toLowerCase()
  if (simpleLower.length === text.length) {
    return {
      lower: simpleLower,
      mapLowerStartToOrig: lowerIndex => lowerIndex,
      mapLowerEndToOrig: lowerEnd => lowerEnd,
    }
  }

  const startMap: number[] = []
  const endMap: number[] = []
  let lower = ''
  let origOffset = 0
  for (const ch of text) {
    const origEnd = origOffset + ch.length
    const folded = ch.toLowerCase()
    lower += folded
    for (let i = 0; i < folded.length; i += 1) {
      startMap.push(origOffset)
      endMap.push(origEnd)
    }
    origOffset = origEnd
  }

  return {
    lower,
    mapLowerStartToOrig: lowerIndex => startMap[lowerIndex] ?? text.length,
    mapLowerEndToOrig: lowerEnd => (lowerEnd <= 0 ? 0 : (endMap[lowerEnd - 1] ?? text.length)),
  }
}

/**
 * Partition plain snippet text into matched and unmatched segments for safe `<mark>` rendering.
 * Case-insensitive, bounded to at most 16 query tokens, immune to regex metacharacters/backtracking,
 * and preserves the original text bit-for-bit without `dangerouslySetInnerHTML`.
 * @param text - Plain-text snippet to highlight.
 * @param query - Active search query string.
 * @returns Ordered non-empty segments whose concatenated `.text` equals `text`.
 */
export function tokenizeSearchHighlight(text: string, query: string): readonly SearchHighlightSegment[] {
  if (text.length === 0) return []
  const tokens = extractSearchHighlightTokens(query)
  if (tokens.length === 0) return [{ text, matched: false }]

  const projected = projectLowerText(text)
  const { lower } = projected
  const intervals: Array<{ readonly start: number; readonly end: number }> = []

  for (const token of tokens) {
    const requireWordBoundary = token.length === 1 && ASCII_SINGLE_ALNUM_PATTERN.test(token)
    let cursor = 0
    while (cursor <= lower.length - token.length) {
      const found = lower.indexOf(token, cursor)
      if (found < 0) break
      const matchEnd = found + token.length
      const boundaryOk = !requireWordBoundary
        || (!isAsciiAlnum(lower[found - 1]) && !isAsciiAlnum(lower[matchEnd]))
      if (boundaryOk) {
        const origStart = projected.mapLowerStartToOrig(found)
        const origEnd = projected.mapLowerEndToOrig(matchEnd)
        if (origEnd > origStart) {
          intervals.push({ start: origStart, end: origEnd })
        }
      }
      cursor = requireWordBoundary ? found + 1 : matchEnd
    }
  }

  if (intervals.length === 0) return [{ text, matched: false }]

  intervals.sort((left, right) => left.start - right.start || right.end - left.end)
  const merged: Array<{ start: number; end: number }> = []
  for (const interval of intervals) {
    const last = merged[merged.length - 1]
    if (last === undefined || interval.start > last.end) {
      merged.push({ start: interval.start, end: interval.end })
    } else if (interval.end > last.end) {
      last.end = interval.end
    }
  }

  const segments: SearchHighlightSegment[] = []
  let offset = 0
  for (const interval of merged) {
    if (interval.start > offset) {
      segments.push({ text: text.slice(offset, interval.start), matched: false })
    }
    segments.push({ text: text.slice(interval.start, interval.end), matched: true })
    offset = interval.end
  }
  if (offset < text.length) {
    segments.push({ text: text.slice(offset), matched: false })
  }

  return segments
}

/**
 * Format a knowledge search hit and optional location summary into a crisp copyable citation block.
 * Produces `[path · location]\nsnippet` (or `[path]\nsnippet` when location text is empty).
 * @param hit - Search hit carrying at least `path` and `snippet`.
 * @param locationText - Optional localized section/page/line location string.
 * @returns Plain-text citation block ready for clipboard copying.
 */
export function formatSearchHitCitation(
  hit: Pick<KnowledgeSearchHit, 'path' | 'snippet'>,
  locationText?: string,
): string {
  const path = hit.path.trim()
  const location = (locationText ?? '').trim()
  const header = location.length > 0 ? `[${path} · ${location}]` : `[${path}]`
  const snippet = hit.snippet.trim()
  return snippet.length > 0 ? `${header}\n${snippet}` : header
}

/** Classified numeric relevance representation distinguishing 0..1 ratios from open-ended rank scores. */
export interface RelevanceBadgeInfo {
  readonly kind: 'ratio' | 'score'
  readonly value: string
}

/**
 * Classify and format a numeric hit score into a normalized ratio percentage (`<= 1`) or bounded rank score (`> 1`).
 * Non-finite or negative values return `null`.
 * @param score - Raw numeric score from lexical, vector, hybrid, or reranked retrieval.
 * @returns Structured relevance badge info, or `null` when unavailable/invalid.
 */
export function describeRelevanceScore(score: number | undefined): RelevanceBadgeInfo | null {
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0) return null
  if (score <= 1) {
    if (score === 0) return { kind: 'ratio', value: '0%' }
    const pct = Math.max(1, Math.min(100, Math.round(score * 100)))
    return { kind: 'ratio', value: `${String(pct)}%` }
  }
  if (score >= 100) return { kind: 'score', value: String(Math.round(score)) }
  if (score >= 10) return { kind: 'score', value: score.toFixed(1).replace(/\.0$/u, '') }
  return { kind: 'score', value: score.toFixed(2).replace(/\.?0+$/u, '') }
}

/**
 * Normalize a numeric hit score into a compact relevance badge value without `NaN` output.
 * Scores in `[0, 1]` format as whole percentages (e.g. `0.86` -> `86%`); positive rank scores `> 1`
 * format cleanly to bounded decimal precision. Non-finite or negative values return `null`.
 * @param score - Raw numeric score from lexical, vector, hybrid, or reranked retrieval.
 * @returns Compact formatted badge value string, or `null` when unavailable/invalid.
 */
export function formatRelevanceBadge(score: number | undefined): string | null {
  return describeRelevanceScore(score)?.value ?? null
}

/**
 * Prepend a non-empty search query into an in-session recent queries list, deduplicating case-insensitively.
 * @param previous - Existing ordered recent query list (most recent first).
 * @param rawQuery - Newly executed search query.
 * @param limit - Maximum number of unique recent queries to retain (defaults to `5`).
 * @returns Updated immutable recent queries list.
 */
export function recordRecentSearchQuery(
  previous: readonly string[],
  rawQuery: string,
  limit = MAX_RECENT_SEARCH_QUERIES,
): readonly string[] {
  const normalized = rawQuery.trim()
  if (normalized.length === 0 || limit <= 0) return previous
  const normalizedLower = normalized.toLowerCase()
  const rest = previous.filter(item => item.trim().toLowerCase() !== normalizedLower)
  return [normalized, ...rest].slice(0, limit)
}
