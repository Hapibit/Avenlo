/**
 * Pure local BM25 inverted-index search, bilingual synonym expansion, fuzzy typo matching,
 * parameter summarization, and Turn-1 schema-savings reporting for deferred Avenlo tools.
 */

import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  AVENLO_TOOLS_SEARCH_NAME,
  DEFAULT_EAGER_AVENLO_TOOLS,
  DEFAULT_EAGER_INHERITED_TOOLS,
  SEARCH_SYNONYM_GROUPS,
  SEARCH_TOOL_SCHEMA_BYTES,
} from './tool-deferral-catalog.ts'

/** Indexed metadata for one deferred tool entry. */
export interface IndexedDeferredTool {
  readonly name: string
  readonly category: string
  readonly description: string
  readonly keywords: readonly string[]
  readonly parametersSummary: string
  readonly activated: boolean
}

/** Scored search hit returned by {@link searchDeferredTools}. */
export interface DeferredToolSearchHit {
  readonly name: string
  readonly category: string
  readonly description: string
  readonly parametersSummary: string
  readonly score: number
  readonly activated: boolean
}

/** Measured static Turn-1 schema reduction summary from {@link measureToolDeferralSavings}. */
export interface ToolDeferralSavingsReport {
  readonly totalTools: number
  readonly eagerTools: number
  readonly deferredTools: number
  readonly fullSchemaBytes: number
  readonly deferredTurn1SchemaBytes: number
  readonly savedBytes: number
  readonly savedPercent: number
  readonly estimatedFullTokens: number
  readonly estimatedDeferredTurn1Tokens: number
}

const HAN_RUN_RE = /[\p{Script_Extensions=Han}]+/gu
const ASCII_TOKEN_RE = /[a-z0-9]+/gu
const ASCII_TYPO_CANDIDATE_RE = /^[a-z]{4,}$/u
const SEARCH_CONDITIONAL_STOPWORDS = new Set(['avenlo'])

/**
 * Check whether an unknown value is a non-null plain object record.
 * @param value - Candidate value to inspect.
 * @returns `true` when `value` is a non-null, non-array object.
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Tokenize English words, snake_case/camelCase identifiers, and Chinese bigrams
 * (emitting isolated single-Hanzi tokens only for 1-character Han runs) for local BM25 matching.
 * @param text - Raw bilingual text to tokenize.
 * @returns Normalized search token list.
 */
export function tokenizeToolSearchText(text: string): string[] {
  const normalized = text
    .normalize('NFKC')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replaceAll(/[_./:-]+/g, ' ')
    .toLowerCase()
  const tokens: string[] = []
  for (const match of normalized.matchAll(ASCII_TOKEN_RE)) {
    const token = match[0]
    if (token.length >= 2 || /^\d+$/u.test(token)) tokens.push(token)
  }
  for (const match of normalized.matchAll(HAN_RUN_RE)) {
    const chars = Array.from(match[0])
    if (chars.length === 1) {
      if (chars[0] !== undefined) tokens.push(chars[0])
      continue
    }
    for (let i = 0; i < chars.length - 1; i += 1) {
      const left = chars[i]
      const right = chars[i + 1]
      if (left !== undefined && right !== undefined) tokens.push(`${left}${right}`)
    }
    if (chars.length >= 3 && chars.length <= 4) tokens.push(chars.join(''))
  }
  return tokens
}

function buildSearchSynonymTokenMap(): ReadonlyMap<string, readonly string[]> {
  const map = new Map<string, Set<string>>()
  const registerAlias = (key: string, expandedTokens: readonly string[]): void => {
    let bucket = map.get(key)
    if (bucket === undefined) {
      bucket = new Set<string>()
      map.set(key, bucket)
    }
    for (const tok of expandedTokens) {
      if (tok !== key) bucket.add(tok)
    }
  }
  for (const group of SEARCH_SYNONYM_GROUPS) {
    const allGroupTokens = new Set<string>()
    for (const phrase of group) {
      const lower = phrase.trim().toLowerCase()
      if (lower.length > 0) allGroupTokens.add(lower)
      for (const tok of tokenizeToolSearchText(lower)) allGroupTokens.add(tok)
    }
    const expandedList = [...allGroupTokens]
    for (const phrase of group) {
      const lower = phrase.trim().toLowerCase()
      if (lower.length > 0) registerAlias(lower, expandedList)
      for (const tok of tokenizeToolSearchText(lower)) registerAlias(tok, expandedList)
    }
  }
  const frozen = new Map<string, readonly string[]>()
  for (const [k, v] of map) frozen.set(k, [...v])
  return frozen
}

const SEARCH_SYNONYM_TOKEN_MAP = buildSearchSynonymTokenMap()

type ExtractedToolParameter =
  | { readonly key: string; readonly structured: false; readonly required: boolean }
  | {
    readonly key: string
    readonly structured: true
    readonly kind: string
    readonly required: boolean
    readonly description: string
    readonly enumPreview?: string
    readonly defaultPreview?: string
  }

const UNREADABLE = Symbol('unreadable')
const SCHEMA_WRAPPER_KEYS = new Set(['type', 'properties', 'required', 'additionalProperties', '$schema', 'title', 'description', '$defs', 'definitions'])

function safeReadProp(obj: object, key: PropertyKey): unknown {
  try { return Reflect.get(obj, key) } catch { return UNREADABLE }
}
const readDefinedProp = (obj: object, key: PropertyKey): unknown => {
  const value = safeReadProp(obj, key)
  return value === UNREADABLE ? undefined : value
}
function safeCallToJson(value: object, toJson: (...args: unknown[]) => unknown): unknown {
  try { return Reflect.apply(toJson, value, []) } catch { return UNREADABLE }
}

const MAX_SAFE_JSON_DEPTH = 64
const MAX_SAFE_ARRAY_ITEMS = 1_000
function safeObjectKeys(obj: object): string[] {
  try { return Object.keys(obj) } catch { return [] }
}
function serializeSafeJson(value: unknown, ancestors: WeakSet<object>, depth: number): string | undefined {
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'bigint') return JSON.stringify(String(value))
  if (typeof value !== 'object') return undefined
  if (ancestors.has(value)) return '"[Circular]"'
  if (depth >= MAX_SAFE_JSON_DEPTH) return '"[MaxDepth]"'
  ancestors.add(value)
  try {
    let target: object = value
    const toJson = safeReadProp(value, 'toJSON')
    if (typeof toJson === 'function') {
      const converted = safeCallToJson(value, toJson as (...args: unknown[]) => unknown)
      if (converted !== UNREADABLE && converted !== value) return serializeSafeJson(converted, ancestors, depth + 1)
      if (converted !== UNREADABLE) target = converted
    }
    let isArr: boolean
    try { isArr = Array.isArray(target) } catch { return 'null' }
    if (isArr) {
      let rawLength: unknown
      try { rawLength = Reflect.get(target, 'length') } catch { return 'null' }
      if (typeof rawLength !== 'number' || !Number.isFinite(rawLength) || rawLength < 0) return 'null'
      const safeLen = Math.min(Math.trunc(rawLength), MAX_SAFE_ARRAY_ITEMS)
      const items: string[] = []
      for (let i = 0; i < safeLen; i += 1) {
        const item = safeReadProp(target, i)
        items.push(item === UNREADABLE ? 'null' : (serializeSafeJson(item, ancestors, depth + 1) ?? 'null'))
      }
      return `[${items.join(',')}]`
    }
    const parts: string[] = []
    for (const key of safeObjectKeys(target)) {
      const propVal = safeReadProp(target, key)
      if (propVal === UNREADABLE) continue
      const encoded = serializeSafeJson(propVal, ancestors, depth + 1)
      if (encoded !== undefined) parts.push(`${JSON.stringify(key)}:${encoded}`)
    }
    return `{${parts.join(',')}}`
  } finally {
    ancestors.delete(value)
  }
}

export function safeJsonStringify(value: unknown): string {
  return serializeSafeJson(value, new WeakSet(), 0) ?? 'null'
}

function formatCompactEnumList(values: unknown): string | undefined {
  if (!Array.isArray(values) || values.length === 0) return undefined
  const preview = values.slice(0, 8).map(safeJsonStringify).join('|')
  return values.length > 8 ? `${preview}|...` : preview
}

function formatCompactScalarDefault(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean' && typeof value !== 'bigint') {
    return undefined
  }
  const serialized = safeJsonStringify(value)
  return serialized.length <= 24 ? serialized : undefined
}

function extractToolParameterEntries(parameters: unknown, maxEntries: number): ExtractedToolParameter[] {
  if (!isPlainRecord(parameters)) return []
  const rawType = readDefinedProp(parameters, 'type')
  const rawProps = readDefinedProp(parameters, 'properties')
  const hasNonSchemaSibling = safeObjectKeys(parameters).some(k => !SCHEMA_WRAPPER_KEYS.has(k))
  const rawPropsIsFlatDesc = isPlainRecord(rawProps)
    && typeof readDefinedProp(rawProps, 'type') === 'string'
    && (readDefinedProp(rawProps, 'type') !== 'object' || !isPlainRecord(readDefinedProp(rawProps, 'properties')))
  const hasWrappedProps = isPlainRecord(rawProps)
    && (rawType === 'object' || rawType === undefined)
    && !(hasNonSchemaSibling && (rawType === undefined || rawPropsIsFlatDesc))
  const props = hasWrappedProps ? rawProps : parameters
  const rawRequired = readDefinedProp(parameters, 'required')
  const requiredList = Array.isArray(rawRequired)
    ? new Set(rawRequired.filter((v): v is string => typeof v === 'string'))
    : new Set<string>()
  const entries: ExtractedToolParameter[] = []
  for (const key of safeObjectKeys(props)) {
    const raw = readDefinedProp(props, key)
    if (!hasWrappedProps && !isPlainRecord(raw) && (key === 'type' || key === 'additionalProperties' || key === 'required' || key === 'properties')) {
      continue
    }
    if (!isPlainRecord(raw)) entries.push({ key, structured: false, required: requiredList.has(key) })
    else {
      const enumPreview = formatCompactEnumList(readDefinedProp(raw, 'enum'))
      const defaultPreview = formatCompactScalarDefault(readDefinedProp(raw, 'default'))
      const rawKind = readDefinedProp(raw, 'type')
      const rawDesc = readDefinedProp(raw, 'description')
      entries.push({
        key, structured: true,
        kind: typeof rawKind === 'string' ? rawKind : 'any',
        required: requiredList.has(key) || readDefinedProp(raw, 'required') === true,
        description: typeof rawDesc === 'string' ? rawDesc.trim() : '',
        ...(enumPreview === undefined ? {} : { enumPreview }),
        ...(defaultPreview === undefined ? {} : { defaultPreview }),
      })
    }
  }
  if (entries.length <= maxEntries) return entries
  return [...entries.filter(e => e.required), ...entries.filter(e => !e.required)].slice(0, maxEntries)
}

const MAX_SUMMARY_PARAM_ENTRIES = 24
const MAX_ACTIVATED_PARAM_ENTRIES = 64
const MAX_ACTIVATED_PARAM_SUMMARY_CHARS = 2_800

function formatCompactParam(entry: ExtractedToolParameter): string {
  if (!entry.structured) return entry.key
  const typeText = entry.enumPreview !== undefined && entry.enumPreview.length <= 42 ? entry.enumPreview : entry.kind
  return `${entry.key}${entry.required ? '' : '?'}: ${typeText}`
}

/** Render a compact inline signature summary of a tool's parameter schema. */
export function summarizeToolParameters(parameters: unknown): string {
  const all = extractToolParameterEntries(parameters, MAX_SUMMARY_PARAM_ENTRIES + 1)
  const parts = all.slice(0, MAX_SUMMARY_PARAM_ENTRIES).map(formatCompactParam)
  if (all.length > MAX_SUMMARY_PARAM_ENTRIES) parts.push('...')
  return `(${parts.join(', ')})`
}

/** Format a bounded parameter detail summary shown when a deferred tool activates. */
export function formatActivatedParameterSummary(parameters: unknown): string {
  const extracted = extractToolParameterEntries(parameters, MAX_ACTIVATED_PARAM_ENTRIES)
  if (extracted.length === 0) return '() (no parameters)'
  const formatted = extracted.map((entry) => {
    const compact = formatCompactParam(entry)
    if (!entry.structured) return { key: entry.key, compact, text: entry.key }
    const desc = entry.description.length > 72 ? `${entry.description.slice(0, 69)}...` : entry.description
    const q = [
      entry.kind,
      entry.required ? 'required' : 'optional',
      ...(entry.enumPreview === undefined ? [] : [`enum: ${entry.enumPreview}`]),
      ...(entry.defaultPreview === undefined ? [] : [`default=${entry.defaultPreview}`]),
    ].join(', ')
    return { key: entry.key, compact, text: desc.length > 0 ? `${entry.key} (${q}): ${desc}` : `${entry.key} (${q})` }
  })
  const joined = formatted.map(item => item.text).join('; ')
  if (joined.length <= MAX_ACTIVATED_PARAM_SUMMARY_CHARS) return joined
  const morePrefix = '; more params: '
  const suffixCompactLen = new Array<number>(formatted.length + 1).fill(0)
  for (let i = formatted.length - 1; i >= 0; i -= 1) {
    const tail = suffixCompactLen[i + 1] ?? 0
    suffixCompactLen[i] = (formatted[i]?.compact.length ?? 0) + (tail === 0 ? 0 : 2 + tail)
  }
  const kept: string[] = []
  let used = 0
  let omittedStart = formatted.length
  for (let i = 0; i < formatted.length; i += 1) {
    const item = formatted[i]
    if (item === undefined) continue
    const sep = kept.length === 0 ? 0 : 2
    const tailCost = (suffixCompactLen[i + 1] ?? 0) > 0 ? morePrefix.length + (suffixCompactLen[i + 1] ?? 0) : 0
    if (used + sep + item.text.length + tailCost > MAX_ACTIVATED_PARAM_SUMMARY_CHARS) { omittedStart = i; break }
    kept.push(item.text)
    used += sep + item.text.length
  }
  const restCompact = formatted.slice(omittedStart).map(item => item.compact)
  const fallback = restCompact.length > 0 ? `${kept.join('; ')}${morePrefix}${restCompact.join(', ')}` : kept.join('; ')
  const candidate = kept.length > 0 ? fallback : restCompact.join(', ')
  if (candidate.length <= MAX_ACTIVATED_PARAM_SUMMARY_CHARS) return candidate
  const allKeys = formatted.map(item => item.key).join(', ')
  return allKeys.length <= MAX_ACTIVATED_PARAM_SUMMARY_CHARS
    ? allKeys
    : `${allKeys.slice(0, MAX_ACTIVATED_PARAM_SUMMARY_CHARS - 3)}...`
}

const DL_SCRATCH_MAX_CELLS = 16_384
let dlScratch = new Int32Array(2_048)

/**
 * Compute optimal string alignment (Damerau-Levenshtein) distance capped at `maxDistance`.
 * @param a - First string to compare.
 * @param b - Second string to compare.
 * @param maxDistance - Early-exit maximum edit distance bound.
 * @returns Exact distance when `<= maxDistance`, or `maxDistance + 1` otherwise.
 */
export function boundedDamerauLevenshtein(a: string, b: string, maxDistance = 2): number {
  if (a === b) return 0
  const m = a.length
  const n = b.length
  if (Math.abs(m - n) > maxDistance) return maxDistance + 1
  if (m === 0) return n <= maxDistance ? n : maxDistance + 1
  if (n === 0) return m <= maxDistance ? m : maxDistance + 1
  if (maxDistance === 1 && m >= 2 && n >= 2) {
    const a0 = a.charCodeAt(0), b0 = b.charCodeAt(0), a1 = a.charCodeAt(1), b1 = b.charCodeAt(1)
    if (a0 !== b0 && a1 !== b1 && a0 !== b1 && a1 !== b0) return 2
  }

  const width = n + 1
  const needed = (m + 1) * width
  let dp: Int32Array
  if (needed <= DL_SCRATCH_MAX_CELLS) {
    if (dlScratch.length < needed) {
      dlScratch = new Int32Array(Math.min(DL_SCRATCH_MAX_CELLS, Math.max(needed, dlScratch.length * 2)))
    }
    dp = dlScratch
  } else {
    dp = new Int32Array(needed)
  }

  for (let i = 0; i <= m; i += 1) dp[i * width] = i
  for (let j = 0; j <= n; j += 1) dp[j] = j

  let prevRowMin = 0
  for (let i = 1; i <= m; i += 1) {
    const rowOff = i * width
    const prevOff = rowOff - width
    const prev2Off = prevOff - width
    const chA = a.charCodeAt(i - 1)
    const prevChA = i > 1 ? a.charCodeAt(i - 2) : -1
    let rowMin = i

    for (let j = 1; j <= n; j += 1) {
      const chB = b.charCodeAt(j - 1)
      const cost = chA === chB ? 0 : 1
      const up = (dp[prevOff + j] ?? 0) + 1
      const left = (dp[rowOff + j - 1] ?? 0) + 1
      const diag = (dp[prevOff + j - 1] ?? 0) + cost
      let best = up < left ? up : left
      if (diag < best) best = diag
      if (i > 1 && j > 1 && chA === b.charCodeAt(j - 2) && prevChA === chB) {
        const trans = (dp[prev2Off + j - 2] ?? 0) + cost
        if (trans < best) best = trans
      }
      dp[rowOff + j] = best
      if (best < rowMin) rowMin = best
    }
    if (rowMin > maxDistance && prevRowMin > maxDistance) {
      return maxDistance + 1
    }
    prevRowMin = rowMin
  }
  const dist = dp[m * width + n] ?? (maxDistance + 1)
  return dist <= maxDistance ? dist : maxDistance + 1
}

/**
 * Join plain text content blocks into a single newline-delimited string.
 * @param blocks - Optional content block array from a message or tool result.
 * @returns Concatenated text from all `type: 'text'` blocks.
 */
export function extractTextFromBlocks(blocks: readonly { readonly type: string; readonly text?: string }[] | undefined): string {
  if (blocks === undefined) return ''
  return blocks
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

interface CompiledIndexDoc {
  readonly docIdx: number
  readonly name: string
  readonly lowerName: string
  readonly shortName: string
  readonly category: string
  readonly lowerCategory: string
  readonly description: string
  readonly parametersSummary: string
  readonly docLength: number
}
interface PostingEntry { readonly docIdx: number; readonly tf: number }
interface CompiledBm25Index {
  readonly fingerprint: string
  readonly docs: readonly CompiledIndexDoc[]
  readonly avgDocLen: number
  readonly postings: ReadonlyMap<string, readonly PostingEntry[]>
  readonly idfByTerm: ReadonlyMap<string, number>
  readonly asciiVocab: readonly string[]
}
interface EntryFieldSnapshot {
  readonly ref: IndexedDeferredTool
  readonly name: string
  readonly category: string
  readonly description: string
  readonly keywords: readonly string[]
  readonly keywordsLen: number
  readonly parametersSummary: string
}
interface RefCachedBm25Index { readonly index: CompiledBm25Index; readonly snapshots: readonly EntryFieldSnapshot[] }

const MAX_COMPILED_INDEX_CACHE_ENTRIES = 24
const compiledIndexByFingerprint = new Map<string, CompiledBm25Index>()
let compiledIndexByEntriesRef = new WeakMap<readonly IndexedDeferredTool[], RefCachedBm25Index>()
let compiledIndexCacheHits = 0
let compiledIndexCacheMisses = 0

/** Clear the cached compiled BM25 inverted index and reset cache counters (used in unit tests). */
export function clearToolSearchIndexCache(): void {
  compiledIndexByFingerprint.clear()
  compiledIndexByEntriesRef = new WeakMap()
  compiledIndexCacheHits = 0
  compiledIndexCacheMisses = 0
}

/**
 * Return BM25 inverted-index cache hit/miss counters and live cache entry count.
 * @returns Current cache hit/miss counters and cached index count.
 */
export function getToolSearchIndexCacheStats(): {
  readonly hits: number
  readonly misses: number
  readonly size: number
} {
  return { hits: compiledIndexCacheHits, misses: compiledIndexCacheMisses, size: compiledIndexByFingerprint.size }
}

function computeCatalogFingerprint(entries: readonly IndexedDeferredTool[]): string {
  return entries
    .map(e => `${e.name}\0${e.category}\0${e.description}\0${e.keywords.join('\u0001')}\0${e.parametersSummary}`)
    .join('\u0002')
}

function compileBm25Index(entries: readonly IndexedDeferredTool[], fingerprint: string): CompiledBm25Index {
  const docs: CompiledIndexDoc[] = []
  const postingsBuilder = new Map<string, PostingEntry[]>()
  const asciiVocabSet = new Set<string>()
  let totalDocLen = 0

  for (let docIdx = 0; docIdx < entries.length; docIdx += 1) {
    const entry = entries[docIdx]
    if (entry === undefined) continue
    const counts = new Map<string, number>()
    const addWeighted = (text: string, weight: number): void => {
      for (const tok of tokenizeToolSearchText(text)) {
        counts.set(tok, (counts.get(tok) ?? 0) + weight)
        if (ASCII_TYPO_CANDIDATE_RE.test(tok)) asciiVocabSet.add(tok)
      }
    }
    addWeighted(entry.name, 5)
    addWeighted(entry.category, 3)
    for (const kw of entry.keywords) addWeighted(kw, 3)
    addWeighted(entry.description, 1.5)
    addWeighted(entry.parametersSummary, 1)

    let length = 0
    for (const tf of counts.values()) length += tf
    const docLength = Math.max(1, length)
    totalDocLen += docLength

    const lowerName = entry.name.toLowerCase()
    const shortName = lowerName.startsWith('avenlo_') ? lowerName.slice('avenlo_'.length) : lowerName
    docs.push({
      docIdx, name: entry.name, lowerName, shortName, category: entry.category,
      lowerCategory: entry.category.toLowerCase(), description: entry.description, parametersSummary: entry.parametersSummary, docLength,
    })

    for (const [term, tf] of counts) {
      let bucket = postingsBuilder.get(term)
      if (bucket === undefined) {
        bucket = []
        postingsBuilder.set(term, bucket)
      }
      bucket.push({ docIdx, tf })
    }
  }

  const docCount = Math.max(1, docs.length)
  const postings = new Map<string, readonly PostingEntry[]>()
  const idfByTerm = new Map<string, number>()
  for (const [term, list] of postingsBuilder) {
    postings.set(term, list)
    const df = list.length
    idfByTerm.set(term, Math.log(1 + (docCount - df + 0.5) / (df + 0.5)))
  }

  return { fingerprint, docs, avgDocLen: Math.max(1, totalDocLen / docCount), postings, idfByTerm, asciiVocab: [...asciiVocabSet] }
}

function toSearchHit(
  src: Pick<IndexedDeferredTool, 'name' | 'category' | 'description' | 'parametersSummary'>,
  score: number,
  activated: boolean,
): DeferredToolSearchHit {
  return {
    name: src.name, category: src.category, description: src.description,
    parametersSummary: src.parametersSummary, score, activated,
  }
}

function snapshotEntries(entries: readonly IndexedDeferredTool[]): EntryFieldSnapshot[] {
  return entries.map(e => ({
    ref: e, name: e.name, category: e.category, description: e.description,
    keywords: e.keywords, keywordsLen: e.keywords.length, parametersSummary: e.parametersSummary,
  }))
}

function matchesEntrySnapshots(entries: readonly IndexedDeferredTool[], snapshots: readonly EntryFieldSnapshot[]): boolean {
  return entries.length === snapshots.length && entries.every((e, i) => {
    const s = snapshots[i]
    return s !== undefined && e === s.ref && e.name === s.name && e.category === s.category
      && e.description === s.description && e.keywords === s.keywords && e.keywords.length === s.keywordsLen
      && e.parametersSummary === s.parametersSummary
  })
}

function getOrCompileBm25Index(entries: readonly IndexedDeferredTool[]): CompiledBm25Index {
  const refCached = compiledIndexByEntriesRef.get(entries)
  if (refCached !== undefined && matchesEntrySnapshots(entries, refCached.snapshots)) {
    compiledIndexCacheHits += 1
    return refCached.index
  }

  const fingerprint = computeCatalogFingerprint(entries)
  const byFingerprint = compiledIndexByFingerprint.get(fingerprint)
  if (byFingerprint !== undefined) {
    compiledIndexCacheHits += 1
    compiledIndexByFingerprint.delete(fingerprint)
    compiledIndexByFingerprint.set(fingerprint, byFingerprint)
    compiledIndexByEntriesRef.set(entries, { index: byFingerprint, snapshots: snapshotEntries(entries) })
    return byFingerprint
  }

  compiledIndexCacheMisses += 1
  const compiled = compileBm25Index(entries, fingerprint)
  compiledIndexByFingerprint.set(fingerprint, compiled)
  while (compiledIndexByFingerprint.size > MAX_COMPILED_INDEX_CACHE_ENTRIES) {
    const oldest = compiledIndexByFingerprint.keys().next().value
    if (oldest === undefined) break
    compiledIndexByFingerprint.delete(oldest)
  }
  compiledIndexByEntriesRef.set(entries, { index: compiled, snapshots: snapshotEntries(entries) })
  return compiled
}

function collectWeightedQueryTerms(
  trimmedQuery: string,
  directTokens: readonly string[],
  index: CompiledBm25Index,
): ReadonlyMap<string, number> {
  const termWeights = new Map<string, number>()
  const addWeight = (term: string, weight: number): void => {
    const existing = termWeights.get(term)
    if (existing === undefined || weight > existing) termWeights.set(term, weight)
  }

  const hasNonStopwordToken = directTokens.some(tok => !SEARCH_CONDITIONAL_STOPWORDS.has(tok))
  for (const token of directTokens) {
    if (hasNonStopwordToken && SEARCH_CONDITIONAL_STOPWORDS.has(token)) continue
    addWeight(token, 1)
    for (const syn of SEARCH_SYNONYM_TOKEN_MAP.get(token) ?? []) addWeight(syn, 0.65)
    if (!index.postings.has(token) && ASCII_TYPO_CANDIDATE_RE.test(token)) {
      for (const vocabTok of index.asciiVocab) {
        if (Math.abs(vocabTok.length - token.length) <= 1 && boundedDamerauLevenshtein(token, vocabTok, 1) === 1) {
          addWeight(vocabTok, 0.55)
        }
      }
    }
  }
  for (const rawPart of trimmedQuery.split(/[\s_/:-]+/u)) {
    if (rawPart.length === 0) continue
    for (const syn of SEARCH_SYNONYM_TOKEN_MAP.get(rawPart) ?? []) addWeight(syn, 0.65)
  }
  return termWeights
}

/**
 * Extract lowercased tool names from an explicit `select:a,b` query, or `undefined` for normal search queries.
 * @param query - Raw search query string.
 * @returns Deduplicated lowercased tool names for `select:` queries, or `undefined`.
 */
export function parseDirectSelectQuery(query: string): readonly string[] | undefined {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed.startsWith('select:')) return undefined
  const body = trimmed.slice('select:'.length).trim()
  if (body.length === 0) return []
  return [...new Set(body.split(/[\s,，;；]+/u).map(part => part.trim()).filter(part => part.length > 0))]
}

function matchDirectToolSelection(
  entries: readonly IndexedDeferredTool[],
  trimmedQuery: string,
  categoryFilter: string | undefined,
  limit: number,
): DeferredToolSearchHit[] | undefined {
  const isExplicitSelect = trimmedQuery.startsWith('select:')
  const body = isExplicitSelect ? trimmedQuery.slice('select:'.length).trim() : trimmedQuery
  if (body.length === 0) return isExplicitSelect ? [] : undefined
  const rawNames = body.split(/[\s,，;；]+/u).map(part => part.trim()).filter(part => part.length > 0)
  if (rawNames.length === 0) return isExplicitSelect ? [] : undefined
  if (!isExplicitSelect && rawNames.length < 2) return undefined

  const byLower = new Map<string, IndexedDeferredTool>()
  const byShort = new Map<string, IndexedDeferredTool>()
  for (const entry of entries) {
    if (categoryFilter !== undefined && categoryFilter.length > 0 && entry.category.toLowerCase() !== categoryFilter) {
      continue
    }
    const lower = entry.name.toLowerCase()
    byLower.set(lower, entry)
    if (lower.startsWith('avenlo_')) byShort.set(lower.slice('avenlo_'.length), entry)
  }

  const hits: DeferredToolSearchHit[] = []
  const seen = new Set<string>()
  for (const rawName of rawNames) {
    const candidate = byLower.get(rawName) ?? byShort.get(rawName)
    if (candidate === undefined) {
      if (!isExplicitSelect) return undefined
      continue
    }
    if (seen.has(candidate.name)) continue
    seen.add(candidate.name)
    hits.push(toSearchHit(candidate, 100 - hits.length * 0.01, candidate.activated))
    if (hits.length >= limit) break
  }
  return isExplicitSelect ? hits : (hits.length > 0 ? hits : undefined)
}

/**
 * Rank deferred tool entries against a user/model query using deterministic `select:a,b`
 * batch selection, a cached compiled BM25 inverted index, bilingual CN/EN synonym expansion,
 * ASCII edit-distance-<=1 typo tolerance, and exact-name boosting.
 * @param entries - Indexed deferred tool catalog to search.
 * @param query - Keyword query or explicit `select:a,b` batch selector.
 * @param options - Optional category filter and result limit.
 * @returns Ranked matching deferred tool hits.
 */
export function searchDeferredTools(
  entries: readonly IndexedDeferredTool[],
  query: string,
  options: { readonly category?: string; readonly limit?: number } = {},
): DeferredToolSearchHit[] {
  if (entries.length === 0) return []
  const limit = Math.max(1, Math.min(12, options.limit ?? 5))
  const categoryFilter = options.category?.trim().toLowerCase()
  const hasCategoryFilter = categoryFilter !== undefined && categoryFilter.length > 0

  const trimmedQuery = query.trim().toLowerCase()
  const directSelected = matchDirectToolSelection(entries, trimmedQuery, categoryFilter, limit)
  if (directSelected !== undefined) return directSelected

  const index = getOrCompileBm25Index(entries)
  const directTokens = [...new Set(tokenizeToolSearchText(trimmedQuery))]
  if (directTokens.length === 0) {
    const out: DeferredToolSearchHit[] = []
    for (const doc of index.docs) {
      if (hasCategoryFilter && doc.lowerCategory !== categoryFilter) continue
      out.push(toSearchHit(doc, 1, entries[doc.docIdx]?.activated ?? false))
      if (out.length >= limit) break
    }
    return out
  }

  const termWeights = collectWeightedQueryTerms(trimmedQuery, directTokens, index)
  const scoresByDoc = new Float64Array(index.docs.length)
  const k1 = 1.2
  const b = 0.75

  for (const [term, queryWeight] of termWeights) {
    const postings = index.postings.get(term)
    const idf = index.idfByTerm.get(term) ?? 0
    if (postings === undefined || idf <= 0) continue
    for (const { docIdx, tf } of postings) {
      const doc = index.docs[docIdx]
      if (doc === undefined || (hasCategoryFilter && doc.lowerCategory !== categoryFilter)) continue
      const denom = tf + k1 * (1 - b + b * (doc.docLength / index.avgDocLen))
      scoresByDoc[docIdx] = (scoresByDoc[docIdx] ?? 0) + queryWeight * idf * ((tf * (k1 + 1)) / denom)
    }
  }

  const scored: DeferredToolSearchHit[] = []
  const isSingleAsciiQuery = ASCII_TYPO_CANDIDATE_RE.test(trimmedQuery.replaceAll('_', ''))
  for (let docIdx = 0; docIdx < index.docs.length; docIdx += 1) {
    const doc = index.docs[docIdx]
    if (doc === undefined || (hasCategoryFilter && doc.lowerCategory !== categoryFilter)) continue
    let score = scoresByDoc[docIdx] ?? 0
    if (doc.lowerName === trimmedQuery) {
      score += 20
    } else if (trimmedQuery.length >= 3 && doc.lowerName.includes(trimmedQuery)) {
      score += 8
    } else if (
      isSingleAsciiQuery
      && trimmedQuery.length >= 4
      && (boundedDamerauLevenshtein(trimmedQuery, doc.lowerName, 1) === 1
        || boundedDamerauLevenshtein(trimmedQuery, doc.shortName, 1) === 1)
    ) {
      score += 6
    }

    if (score > 0) {
      scored.push(toSearchHit(doc, Number(score.toFixed(4)), entries[docIdx]?.activated ?? false))
    }
  }

  scored.sort((aHit, bHit) => bHit.score - aHit.score || aHit.name.localeCompare(bHit.name))
  return scored.slice(0, limit)
}

/**
 * Measure exact Turn-1 JSON schema byte and estimated token savings when deferring non-core tools.
 * @param definitions - Full tool definition list to measure.
 * @param options - Optional eager allowlist and search-tool overhead overrides.
 * @returns Byte and estimated token reduction report.
 */
export function measureToolDeferralSavings(
  definitions: readonly Pick<ToolDefinition, 'name' | 'description' | 'parameters'>[],
  options: {
    readonly eagerTools?: readonly string[]
    readonly searchToolSchemaBytes?: number
    readonly includeDefaultInheritedEager?: boolean
  } = {},
): ToolDeferralSavingsReport {
  const includeInherited = options.includeDefaultInheritedEager ?? true
  const eagerSet = new Set<string>([
    ...DEFAULT_EAGER_AVENLO_TOOLS,
    ...(includeInherited ? DEFAULT_EAGER_INHERITED_TOOLS : []),
    ...(options.eagerTools ?? []),
  ])
  const searchOverhead = options.searchToolSchemaBytes ?? SEARCH_TOOL_SCHEMA_BYTES
  let fullSchemaBytes = 0
  let deferredTurn1SchemaBytes = 0
  let eagerCount = 0
  let deferredCount = 0

  for (const def of definitions) {
    const bytes = Buffer.byteLength(
      safeJsonStringify({ name: def.name, description: def.description, parameters: def.parameters }),
      'utf8',
    )
    fullSchemaBytes += bytes
    if (eagerSet.has(def.name)) {
      eagerCount += 1
      deferredTurn1SchemaBytes += bytes
    } else {
      deferredCount += 1
    }
  }
  if (deferredCount > 0 && !definitions.some(def => def.name === AVENLO_TOOLS_SEARCH_NAME)) {
    deferredTurn1SchemaBytes += searchOverhead
  }
  const savedBytes = Math.max(0, fullSchemaBytes - deferredTurn1SchemaBytes)
  const savedPercent = fullSchemaBytes > 0 ? Number(((savedBytes / fullSchemaBytes) * 100).toFixed(1)) : 0
  return {
    totalTools: definitions.length, eagerTools: eagerCount, deferredTools: deferredCount,
    fullSchemaBytes, deferredTurn1SchemaBytes, savedBytes, savedPercent,
    estimatedFullTokens: Math.ceil(fullSchemaBytes / 3.5),
    estimatedDeferredTurn1Tokens: Math.ceil(deferredTurn1SchemaBytes / 3.5),
  }
}

/**
 * Locate up to 3 closest deferred tools in a scoped catalog for an unknown/misspelled tool name
 * using suffix matching, camelCase/separator normalization, bounded Damerau-Levenshtein <= 2,
 * token-order-independent overlap (e.g. `remember_memory` -> `avenlo_memory_remember`), and BM25 fallback.
 * @param indexed - Scoped deferred tool catalog entries.
 * @param rawName - Unknown or misspelled tool name attempted by the model.
 * @returns Up to three closest matching deferred tool entries.
 */
export function findNearMissDeferredToolsInCatalog(
  indexed: readonly IndexedDeferredTool[],
  rawName: string,
): IndexedDeferredTool[] {
  const queryLower = rawName.trim().toLowerCase()
  if (queryLower.length === 0 || indexed.length === 0) return []
  const queryCompact = queryLower.replaceAll(/[^a-z0-9]+/gu, '')
  const queryTokens = tokenizeToolSearchText(rawName).filter(tok => tok !== 'avenlo')

  const ranked: { readonly hit: IndexedDeferredTool; readonly rank: number }[] = []
  for (const item of indexed) {
    const nameLower = item.name.toLowerCase()
    const shortLower = nameLower.startsWith('avenlo_') ? nameLower.slice('avenlo_'.length) : nameLower
    const nameCompact = nameLower.replaceAll(/[^a-z0-9]+/gu, '')
    const shortCompact = shortLower.replaceAll(/[^a-z0-9]+/gu, '')

    if (queryCompact.length >= 3 && (queryCompact === nameCompact || queryCompact === shortCompact)) {
      ranked.push({ hit: item, rank: 0.25 }); continue
    }
    if (queryLower.length >= 4 && (nameLower.endsWith(`_${queryLower}`) || queryLower.endsWith(`_${nameLower}`))) {
      ranked.push({ hit: item, rank: 0.5 }); continue
    }
    if (queryLower.length >= 3) {
      const dist = boundedDamerauLevenshtein(queryLower, nameLower, 2)
      if (dist <= 2) { ranked.push({ hit: item, rank: dist }); continue }
      if (nameLower.startsWith('avenlo_') && !queryLower.startsWith('avenlo_') && queryLower.length >= 4) {
        const suffixDist = boundedDamerauLevenshtein(queryLower, shortLower, 2)
        if (suffixDist <= 2) { ranked.push({ hit: item, rank: suffixDist + 0.5 }); continue }
      }
      if (queryCompact.length >= 4) {
        const compactDist = Math.min(
          boundedDamerauLevenshtein(queryCompact, nameCompact, 2),
          boundedDamerauLevenshtein(queryCompact, shortCompact, 2),
        )
        if (compactDist <= 2) { ranked.push({ hit: item, rank: compactDist + 0.6 }); continue }
      }
    }
    // Verb-noun transposition match (e.g. `remember_memory` vs `avenlo_memory_remember`).
    if (queryTokens.length >= 2) {
      const itemNameTokens = new Set(tokenizeToolSearchText(shortLower))
      const matchedNameTokens = queryTokens.filter(tok => itemNameTokens.has(tok)).length
      if (matchedNameTokens >= 2 && matchedNameTokens === queryTokens.length) {
        ranked.push({ hit: item, rank: 0.75 })
      }
    }
  }
  ranked.sort((a, b) => a.rank - b.rank || a.hit.name.localeCompare(b.hit.name))

  const picked = new Map<string, IndexedDeferredTool>()
  for (const { hit } of ranked) {
    picked.set(hit.name, hit)
    if (picked.size >= 3) break
  }
  if (picked.size < 3) {
    for (const hit of searchDeferredTools(indexed, rawName, { limit: 3 })) {
      if (picked.has(hit.name)) continue
      const entry = indexed.find(item => item.name === hit.name)
      if (entry === undefined) continue
      if (queryTokens.length > 0) {
        const entryTokens = new Set(tokenizeToolSearchText([entry.name, entry.category, ...entry.keywords, entry.description].join(' ')))
        if (!queryTokens.some(tok => entryTokens.has(tok))) continue
      }
      picked.set(entry.name, entry)
      if (picked.size >= 3) break
    }
  }
  return [...picked.values()]
}

/**
 * Collect MCP `search_tools` redirect hints and deferred MCP stubs matching a tool-search query.
 * @param schemas - Visible tool schemas registered on the agent.
 * @param query - Raw query passed to `avenlo_tools_search`.
 * @returns Matching MCP search tool names and deferred MCP tool names.
 */
export function findDeferredMcpSearchHintsFromSchemas(
  schemas: readonly { readonly name: string; readonly description: string; readonly deferLoading?: boolean }[],
  query: string,
): { readonly mcpSearchTools: string[]; readonly matchedDeferredMcpTools: string[] } {
  const mcpSearchTools = schemas.filter(s => s.name.startsWith('mcp__') && s.name.endsWith('__search_tools')).map(s => s.name).sort()
  const queryTokens = tokenizeToolSearchText(query)
  const queryLower = query.trim().toLowerCase()
  const matchedDeferredMcpTools = schemas.filter((s) => {
    if (!s.name.startsWith('mcp__') || s.deferLoading !== true) return false
    const haystack = `${s.name} ${s.description}`.toLowerCase()
    return (queryLower.length >= 2 && haystack.includes(queryLower)) || queryTokens.some(tok => haystack.includes(tok))
  }).map(s => s.name)
  return { mcpSearchTools, matchedDeferredMcpTools }
}
