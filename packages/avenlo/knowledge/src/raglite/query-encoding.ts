/**
 * Pure query-plan construction, FTS5 hex token encoding, Han n-gram expansion,
 * and bounded LRU/digest helpers for the RAGLite SQLite index.
 *
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/query-encoding
 */

import { createHash } from 'node:crypto'
import {
  buildBilingualQueryConcepts,
  detectExactQueryIntent,
  expandBilingualEngineeringSynonyms,
  extractCompoundIdentifiers,
  isTocQuery,
} from '../bm25.ts'
import { pickDefined } from '../shared/utils.ts'
import type { KnowledgeFileFormat } from '../types.ts'

const MAX_FTS_QUERY_TOKENS = 128
const MAX_DOC_ID_CACHE_ENTRIES = 16_384
const QUERY_PLAN_CACHE_MAX = 64

/** Pattern matching a contiguous run of Han script characters. */
export const HAN_RUN = /^[\p{Script_Extensions=Han}]+$/u

/** Tokenization pattern matching technical tokens (`C++`, `C#`, `.NET`), Han runs, and alphanumeric words. */
export const RAW_TOKEN_PATTERN =
  /(?<![a-z0-9_])c\+\+|(?<![a-z0-9_])c#|(?<![a-z0-9_])\.net(?![a-z_])|[\p{Script_Extensions=Han}]+|[\p{L}\p{N}_]+/giu

/** Pattern matching compound multi-condition queries that benefit from adjacent supporting chunks. */
export const COMPOUND_QUERY = /例外|但书|分别|同时|以及|还需|还要|并且|一并|两种情况|\b(?:exception|exceptions|unless|both|and also)\b/iu

/** Pattern matching forward-reference cues indicating relevant context continues on the next chunk. */
export const FORWARD_REFERENCE = /下(?:一)?页|下一段|下段|\bnext (?:page|paragraph)\b/iu

/** Pattern matching backward-reference cues indicating relevant context continues from the previous chunk. */
export const BACKWARD_REFERENCE = /上(?:一)?页|上一段|上段|\bprevious (?:page|paragraph)\b/iu

const FULLWIDTH_OR_COMPAT_RE = /[\uFF00-\uFFEF\u3000\u00A0\u2000-\u206F]/u
const FORMAT_BY_NAME: ReadonlyMap<string, KnowledgeFileFormat> = new Map([
  ['pdf', 'pdf'],
  ['docx', 'docx'],
  ['pptx', 'pptx'],
  ['xlsx', 'xlsx'],
  ['csv', 'csv'],
  ['tsv', 'tsv'],
  ['text', 'text'],
])

/** High-frequency Chinese function characters excluded from single-character `u<hex>` fallback tokens. */
const STOP_HAN_CHARS: ReadonlySet<string> = new Set(
  Array.from('的了是在我有你他她它们这那个和与或都也就还把被让给向从到对为着过得地吗呢吧啊哦呀嘛什么怎哪谁几多少很太更最不没别'),
)

/**
 * Read an entry from an insertion-ordered `Map` and promote it to most-recently-used position.
 * @param map - Bounded LRU cache map.
 * @param key - Cache lookup key.
 * @returns Cached value when present, or `undefined`.
 */
export function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const existing = map.get(key)
  if (existing !== undefined && map.size > 1) {
    map.delete(key)
    map.set(key, existing)
  }
  return existing
}

/**
 * Insert or refresh an entry in an insertion-ordered `Map`, evicting oldest keys once `maxEntries` is reached.
 * @param map - Bounded LRU cache map.
 * @param key - Cache key to store.
 * @param value - Cache value to store.
 * @param maxEntries - Maximum number of entries retained in `map`.
 */
export function lruSet<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key)
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  map.set(key, value)
}

const docIdCache = new Map<string, string>()

/** Clear the in-memory memoized `(path, sha256) -> docId` cache. */
export function clearDocIdCache(): void {
  docIdCache.clear()
}

/**
 * Compute the lowercase hexadecimal SHA-256 digest of a UTF-8 string.
 * @param value - Input UTF-8 string.
 * @returns 64-character hex SHA-256 digest.
 */
export function sha256Text(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/**
 * Derive and memoize the deterministic document revision identifier for a `(path, sha256)` pair.
 * @param path - Logical workspace document path.
 * @param sha256 - Content SHA-256 hex digest.
 * @returns Deterministic SHA-256 document revision identifier.
 */
export function resolveDocId(path: string, sha256: string): string {
  const key = `${path}\0${sha256}`
  const cached = docIdCache.get(key)
  if (cached !== undefined) return cached
  const docId = sha256Text(key)
  lruSet(docIdCache, key, docId, MAX_DOC_ID_CACHE_ENTRIES)
  return docId
}

/**
 * Validate and normalize a raw persisted format string into a known {@link KnowledgeFileFormat}.
 * @param value - Unknown persisted format field value.
 * @returns Recognized {@link KnowledgeFileFormat}, or `undefined` when unknown.
 */
export function parseFormat(value: unknown): KnowledgeFileFormat | undefined {
  return typeof value === 'string' ? FORMAT_BY_NAME.get(value) : undefined
}

/**
 * Encode one normalized term into an ASCII hex FTS5 token prefixed by role (`t` whole/bigram, `s` subword, `u` Han unigram).
 * @param prefix - Token family prefix (`'t'`, `'s'`, or `'u'`).
 * @param raw - Term text to UTF-8 hex-encode.
 * @returns ASCII-safe FTS5 token string.
 */
export function hexEncodeTerm(prefix: 't' | 's' | 'u', raw: string): string {
  return `${prefix}${Buffer.from(raw, 'utf8').toString('hex')}`
}

function fastLowerNfkcRaw(text: string): string {
  return FULLWIDTH_OR_COMPAT_RE.test(text) ? text.normalize('NFKC') : text
}

/**
 * Fast-path NFKC normalization and lowercasing that avoids `normalize('NFKC')` when no fullwidth/compatibility codepoints appear.
 * @param text - Raw input string.
 * @returns NFKC-normalized lowercase string.
 */
export function fastLowerNfkc(text: string): string {
  return FULLWIDTH_OR_COMPAT_RE.test(text) ? text.normalize('NFKC').toLowerCase() : text.toLowerCase()
}

function splitDelimitedParts(compound: string): string[] {
  if (!compound.includes('.') && !compound.includes('-') && !compound.includes('/')) return []
  return compound.split(/[.\-/]/u).filter(part => part.length >= 2 && part !== compound)
}

/**
 * Split a snake_case, camelCase, PascalCase, or alpha-numeric identifier into unique lowercase subword components.
 * @param rawWord - Identifier token prior to lowercasing.
 * @returns Unique subword components distinct from the full lowercased word.
 */
function splitCompoundSubparts(rawWord: string): string[] {
  const underscoreSegs = rawWord.split('_').map(s => s.toLowerCase()).filter(s => s.length > 0)
  const expanded = rawWord
    .replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9]+)/g, '$1 $2')
    .replace(/([0-9]+)([A-Za-z])/g, '$1 $2')
    .toLowerCase()
    .split(/\s+/)
    .filter(p => p.length > 0)
  const lowerWhole = rawWord.toLowerCase()
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of [...underscoreSegs, ...expanded]) {
    if (part !== lowerWhole && !seen.has(part)) {
      seen.add(part)
      out.push(part)
    }
  }
  return out
}

/**
 * Iterate single Han characters, sliding Han bigrams, and optional multi-char unigrams while flagging Chinese stop characters.
 * @param raw - Contiguous run of Han script characters.
 * @param onSingle - Callback invoked when `raw` has length 1.
 * @param onBigram - Callback invoked for each adjacent 2-character Han bigram.
 * @param onMultiChar - Optional callback invoked for each character when `raw` has length >= 2.
 */
export function forEachHanNgram(
  raw: string,
  onSingle: (ch: string, isStop: boolean) => void,
  onBigram: (bigram: string, bothStop: boolean) => void,
  onMultiChar?: (ch: string, isStop: boolean) => void,
): void {
  const chars = Array.from(raw)
  if (chars.length === 1) {
    const ch = chars[0]
    if (ch !== undefined) onSingle(ch, STOP_HAN_CHARS.has(ch))
    return
  }
  for (let i = 0; i + 1 < chars.length; i += 1) {
    const first = chars[i] ?? ''
    const second = chars[i + 1] ?? ''
    onBigram(`${first}${second}`, STOP_HAN_CHARS.has(first) && STOP_HAN_CHARS.has(second))
  }
  if (onMultiChar !== undefined) {
    for (const ch of chars) onMultiChar(ch, STOP_HAN_CHARS.has(ch))
  }
}

/**
 * Extract the extensionless basename stem of a file path so directory prefixes and file extensions
 * do not pollute BM25F `path_tokens`.
 * @param filePath - Logical or workspace-relative file path.
 * @returns Basename without its trailing file extension.
 */
export function stripPathBasenameStem(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/g, '')
  const slashIdx = normalized.lastIndexOf('/')
  const base = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized
  const dotIdx = base.lastIndexOf('.')
  return dotIdx > 0 ? base.slice(0, dotIdx) : base
}

/**
 * Encode normalized index-side FTS5 tokens (`t<hex>` whole/bigram, `s<hex>` subword, `u<hex>` non-stop Han char).
 * @param value - Text of one field (`path` stem, `section + tableHeader`, or `body`).
 * @returns Space-delimited FTS5 token string compatible with `unicode61`.
 */
export function encodeRagliteIndexTokens(value: string): string {
  const normalized = value.normalize('NFKC')
  if (normalized.trim().length === 0) return ''
  const primary: string[] = []
  const pureStopBigrams: string[] = []

  for (const compound of extractCompoundIdentifiers(normalized)) {
    primary.push(hexEncodeTerm('t', compound))
    for (const part of splitDelimitedParts(compound)) primary.push(hexEncodeTerm('s', part))
    const cut = Math.max(compound.lastIndexOf('.'), compound.lastIndexOf('-'))
    if (cut > 1) {
      const prefix = compound.slice(0, cut)
      if (prefix.length >= 3 && prefix !== compound) primary.push(hexEncodeTerm('s', prefix))
    }
  }

  for (const raw of normalized.match(RAW_TOKEN_PATTERN) ?? []) {
    const lower = raw.toLowerCase()
    if (lower === 'c++' || lower === 'c#') {
      primary.push(hexEncodeTerm('t', lower))
    } else if (lower === '.net') {
      primary.push(hexEncodeTerm('t', '.net'), hexEncodeTerm('s', 'net'))
    } else if (HAN_RUN.test(raw)) {
      forEachHanNgram(
        raw,
        (ch, isStop) => {
          primary.push(hexEncodeTerm('t', ch))
          if (!isStop) primary.push(hexEncodeTerm('u', ch))
        },
        (bg, bothStop) => (bothStop ? pureStopBigrams : primary).push(hexEncodeTerm('t', bg)),
        (ch, isStop) => { if (!isStop) primary.push(hexEncodeTerm('u', ch)) },
      )
    } else {
      primary.push(hexEncodeTerm('t', lower))
      for (const subpart of splitCompoundSubparts(raw)) primary.push(hexEncodeTerm('s', subpart))
    }
  }

  return (primary.length > 0 ? primary : pureStopBigrams).join(' ')
}

/**
 * Encode a document path's extensionless basename stem into BM25F `path_tokens`.
 * @param filePath - Logical or workspace-relative file path.
 * @returns Space-delimited FTS5 token string for the path field.
 */
export function encodePathTokens(filePath: string): string {
  return encodeRagliteIndexTokens(stripPathBasenameStem(filePath))
}

/**
 * Encode optional section heading and table header text into BM25F `section_tokens`.
 * @param section - Optional chunk section heading.
 * @param tableHeader - Optional chunk table header line.
 * @returns Space-delimited FTS5 token string for the section field.
 */
export function encodeSectionTokens(section: string | null | undefined, tableHeader: string | null | undefined): string {
  const combined = [section, tableHeader].filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  return encodeRagliteIndexTokens(combined.join('\n'))
}

/** Tiered FTS5 query weights, boolean AND expression, concept groups, and highlight metadata for one search query. */
export interface RagliteQueryPlan {
  readonly weights: ReadonlyMap<string, number>
  readonly tier1Weights: ReadonlyMap<string, number>
  readonly tier2Weights: ReadonlyMap<string, number>
  readonly andFtsExpr?: string
  readonly exactCompounds: readonly string[]
  readonly queryConcepts: readonly (readonly string[])[]
  readonly orderedTerms: readonly string[]
  readonly isExactIntent: boolean
  readonly isTocIntent: boolean
  readonly normalizedQuery: string
  readonly highlightTerms: readonly string[]
}

function encodeConceptFtsAtoms(variant: string): readonly string[] {
  const normalized = variant.normalize('NFKC').trim()
  if (normalized.length === 0) return []
  const compoundTokens: string[] = []
  for (const compound of extractCompoundIdentifiers(normalized)) {
    const tok = hexEncodeTerm('t', compound)
    if (!compoundTokens.includes(tok)) compoundTokens.push(tok)
  }
  if (compoundTokens.length === 1 && compoundTokens[0] !== undefined) {
    return [compoundTokens[0], hexEncodeTerm('s', normalized.toLowerCase())]
  }
  if (compoundTokens.length > 1) return [`(${compoundTokens.slice(0, 6).join(' AND ')})`]

  const parts: string[] = []
  let singleAsciiSubword: string | undefined
  for (const raw of normalized.match(RAW_TOKEN_PATTERN) ?? []) {
    const lower = raw.toLowerCase()
    if (lower === 'c++' || lower === 'c#' || lower === '.net') {
      parts.push(hexEncodeTerm('t', lower))
    } else if (HAN_RUN.test(raw)) {
      forEachHanNgram(
        raw,
        (ch, isStop) => { if (!isStop) parts.push(hexEncodeTerm('t', ch)) },
        (bg, bothStop) => { if (!bothStop && parts.length < 6) parts.push(hexEncodeTerm('t', bg)) },
      )
    } else if (lower.length >= 2) {
      parts.push(hexEncodeTerm('t', lower))
      singleAsciiSubword = parts.length === 1 ? hexEncodeTerm('s', lower) : undefined
    }
    if (parts.length >= 6) break
  }
  if (parts.length === 0) return []
  if (parts.length === 1 && parts[0] !== undefined) {
    return singleAsciiSubword !== undefined ? [parts[0], singleAsciiSubword] : [parts[0]]
  }
  return [`(${parts.slice(0, 6).join(' AND ')})`]
}

function formatConceptGroup(variants: readonly string[]): string | undefined {
  const atoms: string[] = []
  for (const variant of variants) {
    for (const atom of encodeConceptFtsAtoms(variant)) {
      if (!atoms.includes(atom)) atoms.push(atom)
      if (atoms.length >= 8) break
    }
    if (atoms.length >= 8) break
  }
  if (atoms.length === 0) return undefined
  return atoms.length === 1 ? atoms[0] : `(${atoms.join(' OR ')})`
}

function pushUniqueGroups(items: Iterable<string | readonly string[]>, max: number): string[] {
  const groups: string[] = []
  for (const item of items) {
    const grp = formatConceptGroup(typeof item === 'string' ? [item] : item)
    if (grp !== undefined && !groups.includes(grp)) groups.push(grp)
    if (groups.length >= max) break
  }
  return groups
}

function buildAndFtsExpression(
  conceptList: readonly (readonly string[])[],
  exactCompounds: readonly string[],
  orderedTerms: ReadonlySet<string>,
): string | undefined {
  const compoundSet = new Set(exactCompounds.map(item => item.toLowerCase()))
  const prioritized = [...conceptList].sort((a, b) => {
    const diff = (b.some(v => compoundSet.has(v.toLowerCase())) ? 1 : 0)
      - (a.some(v => compoundSet.has(v.toLowerCase())) ? 1 : 0)
    return diff !== 0 ? diff : a.length - b.length
  })
  if (exactCompounds.length >= 2 && conceptList.length > 5) {
    const compoundGroups = pushUniqueGroups(exactCompounds.slice(0, 4), 4)
    if (compoundGroups.length >= 2) return compoundGroups.join(' AND ')
  }
  let groupExprs = pushUniqueGroups(prioritized.slice(0, 5), 5)
  if (groupExprs.length < 2 && orderedTerms.size >= 2) groupExprs = pushUniqueGroups(orderedTerms, 5)
  return groupExprs.length >= 2 ? groupExprs.join(' AND ') : undefined
}

const queryPlanCache = new Map<string, RagliteQueryPlan>()

/**
 * Build tiered weighted query-side FTS5 lookup tokens (`1.0` exact/compound/bigram, `0.85` subword, `0.55` bilingual synonym,
 * `0.35` 1-char Han, `0.25` multi-char Han unigram fallback), separating Tier 1 core terms from Tier 2 unigram/subword fallback
 * to prevent `MAX_FTS_QUERY_TOKENS` truncation and `LIMIT` candidate starvation.
 * @param query - Raw user or model query text.
 * @returns Tiered FTS5 token weights, exact/concept metadata, and plain-text highlight substrings.
 */
export function buildRagliteQueryPlan(query: string): RagliteQueryPlan {
  const cached = lruGet(queryPlanCache, query)
  if (cached !== undefined) return cached

  const normalized = fastLowerNfkcRaw(query)
  const tier1Weights = new Map<string, number>()
  const tier1Priorities = new Map<string, number>()
  const hanBigramKeys = new Set<string>()
  const tier2Weights = new Map<string, number>()
  const fallbackStopWeights = new Map<string, number>()
  const exactCompoundSet = new Set<string>()
  const primaryHighlightSet = new Set<string>()
  const subwordHighlightSet = new Set<string>()
  const singleCharHighlightSet = new Set<string>()
  const orderedTermSet = new Set<string>()

  const upsertMax = (target: Map<string, number>, key: string, value: number): void => {
    if (value > (target.get(key) ?? 0)) target.set(key, value)
  }
  const upsertTier1 = (token: string, weight: number, priority: number): void => {
    upsertMax(tier1Weights, token, weight)
    upsertMax(tier1Priorities, token, priority)
  }

  for (const compound of extractCompoundIdentifiers(normalized)) {
    exactCompoundSet.add(compound)
    upsertTier1(hexEncodeTerm('t', compound), 1.0, 4)
    primaryHighlightSet.add(compound)
    orderedTermSet.add(compound)
    for (const part of splitDelimitedParts(compound)) {
      upsertMax(tier2Weights, hexEncodeTerm('s', part), 0.75)
      upsertMax(tier2Weights, hexEncodeTerm('t', part), 0.75)
      subwordHighlightSet.add(part)
    }
  }

  for (const raw of normalized.match(RAW_TOKEN_PATTERN) ?? []) {
    const lower = raw.toLowerCase()
    if (lower === 'c++' || lower === 'c#') {
      upsertTier1(hexEncodeTerm('t', lower), 1.0, 4)
      primaryHighlightSet.add(lower)
      orderedTermSet.add(lower)
    } else if (lower === '.net') {
      upsertTier1(hexEncodeTerm('t', '.net'), 1.0, 4)
      upsertMax(tier2Weights, hexEncodeTerm('t', 'net'), 0.85)
      upsertMax(tier2Weights, hexEncodeTerm('s', 'net'), 0.85)
      primaryHighlightSet.add('.net')
      subwordHighlightSet.add('net')
      orderedTermSet.add('.net')
    } else if (HAN_RUN.test(raw)) {
      let segment: string[] = []
      forEachHanNgram(
        raw,
        (ch, isStop) => {
          if (isStop) upsertMax(fallbackStopWeights, hexEncodeTerm('t', ch), 0.25)
          else {
            upsertTier1(hexEncodeTerm('t', ch), 1.0, 2)
            upsertMax(tier2Weights, hexEncodeTerm('u', ch), 0.35)
            singleCharHighlightSet.add(ch)
          }
        },
        (bg, bothStop) => {
          const key = hexEncodeTerm('t', bg)
          if (bothStop) upsertMax(fallbackStopWeights, key, 0.25)
          else {
            upsertTier1(key, 1.0, 2)
            hanBigramKeys.add(key)
            primaryHighlightSet.add(bg)
          }
        },
        (ch, isStop) => {
          if (isStop) {
            if (segment.length >= 2) orderedTermSet.add(segment.join(''))
            segment = []
          } else {
            segment.push(ch)
            upsertMax(tier2Weights, hexEncodeTerm('u', ch), 0.25)
            singleCharHighlightSet.add(ch)
          }
        },
      )
      if (segment.length >= 2) orderedTermSet.add(segment.join(''))
    } else {
      const hasCamelOrSnake = raw.includes('_') || /[a-z][A-Z]/u.test(raw) || /[A-Z]{2,}[a-z]/u.test(raw)
      const isCompoundAsciiId = hasCamelOrSnake || /[A-Za-z]\d|\d[A-Za-z]/u.test(raw)
      upsertTier1(hexEncodeTerm('t', lower), 1.0, isCompoundAsciiId ? 4 : (lower.length >= 2 ? 3 : 2))
      upsertMax(tier2Weights, hexEncodeTerm('s', lower), 0.85)
      primaryHighlightSet.add(lower)
      if (lower.length >= 2) orderedTermSet.add(lower)
      if (hasCamelOrSnake) exactCompoundSet.add(lower)
      for (const subpart of splitCompoundSubparts(raw)) {
        upsertMax(tier2Weights, hexEncodeTerm('t', subpart), 0.85)
        upsertMax(tier2Weights, hexEncodeTerm('s', subpart), 0.85)
        if (subpart.length >= 2) subwordHighlightSet.add(subpart)
      }
    }
  }

  const synonymHighlightSet = new Set<string>()
  for (const phrase of expandBilingualEngineeringSynonyms(normalized)) {
    synonymHighlightSet.add(phrase.toLowerCase())
    for (const raw of phrase.match(RAW_TOKEN_PATTERN) ?? []) {
      const lower = raw.toLowerCase()
      if (HAN_RUN.test(raw)) {
        forEachHanNgram(raw, () => {}, (bg, bothStop) => {
          if (bothStop) return
          const key = hexEncodeTerm('t', bg)
          if (!tier1Weights.has(key)) upsertTier1(key, 0.55, 1)
        })
      } else if (lower.length >= 2) {
        const key = hexEncodeTerm('t', lower)
        if (!tier1Weights.has(key)) upsertTier1(key, 0.55, 1)
      }
    }
  }

  const conceptList = buildBilingualQueryConcepts(normalized)
  if (hanBigramKeys.size > 12) {
    const damped = Math.max(0.1, Math.min(1.0, 12 / hanBigramKeys.size))
    for (const key of hanBigramKeys) {
      const current = tier1Weights.get(key)
      if (current !== undefined && current > damped) tier1Weights.set(key, damped)
    }
  }

  const boundedTier1Weights: ReadonlyMap<string, number> = tier1Weights.size > MAX_FTS_QUERY_TOKENS
    ? new Map(
      [...tier1Weights.entries()]
        .sort((a, b) => (tier1Priorities.get(b[0]) ?? 0) - (tier1Priorities.get(a[0]) ?? 0) || b[1] - a[1])
        .slice(0, MAX_FTS_QUERY_TOKENS),
    )
    : tier1Weights

  const combinedWeights = new Map<string, number>()
  const addBounded = (source: ReadonlyMap<string, number>, priorities?: ReadonlyMap<string, number>): void => {
    const sorted = [...source.entries()].sort((a, b) =>
      ((priorities?.get(b[0]) ?? 0) - (priorities?.get(a[0]) ?? 0)) || (b[1] - a[1]))
    for (const [k, v] of sorted) {
      if (combinedWeights.size >= MAX_FTS_QUERY_TOKENS) break
      upsertMax(combinedWeights, k, v)
    }
  }
  if (boundedTier1Weights.size > 0 || tier2Weights.size > 0) {
    addBounded(boundedTier1Weights, tier1Priorities)
    addBounded(tier2Weights)
  } else {
    addBounded(fallbackStopWeights)
  }

  const andFtsExpr = buildAndFtsExpression(conceptList, [...exactCompoundSet], orderedTermSet)
  const plan: RagliteQueryPlan = {
    weights: combinedWeights,
    tier1Weights: boundedTier1Weights,
    tier2Weights,
    ...pickDefined({ andFtsExpr }),
    exactCompounds: [...exactCompoundSet],
    queryConcepts: conceptList,
    orderedTerms: [...orderedTermSet],
    isExactIntent: detectExactQueryIntent(normalized),
    isTocIntent: isTocQuery(normalized),
    normalizedQuery: normalized.trim().toLowerCase(),
    highlightTerms: [
      ...exactCompoundSet,
      ...[...primaryHighlightSet].filter(item => !exactCompoundSet.has(item)),
      ...[...subwordHighlightSet].filter(item => !primaryHighlightSet.has(item) && !exactCompoundSet.has(item)),
      ...[...synonymHighlightSet].filter(item => !primaryHighlightSet.has(item)),
      ...singleCharHighlightSet,
    ],
  }
  lruSet(queryPlanCache, query, plan, QUERY_PLAN_CACHE_MAX)
  return plan
}
