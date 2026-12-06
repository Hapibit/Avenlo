/**
 * Hybrid BM25 + substring lexical tokenizer and ranker for English and CJK workspace documents.
 * Adapts the BM25 scoring constants and IDF formulation from `slow-stack/mneme` (`dsh-mneme/src/search/bm25.js`, MIT;
 * see `THIRD_PARTY_NOTICES.md`), extended with CJK unigrams + bigrams, camelCase/snake_case identifier sub-tokens,
 * pre-tokenized corpus caching, and separated body vs file-path phrase boosting.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/bm25
 */

const BM25_K1 = 1.5
const BM25_B = 0.75
const EXACT_PHRASE_BOOST = 3.0
const ALL_TERMS_SUBSTRING_BOOST = 1.25
const PATH_EXPLICIT_MATCH_BOOST = 1.5
const MAX_SNIPPET_CHARS = 240

function splitCamelAndIdentifierParts(word: string): string[] {
  const expanded = word
    .replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9]+)/g, '$1 $2')
    .replace(/([0-9]+)([A-Za-z])/g, '$1 $2')
  return expanded
    .toLowerCase()
    .split(/\s+/)
    .filter(part => part.length > 0)
}

function stripPathExtension(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const slashIdx = normalized.lastIndexOf('/')
  const dotIdx = normalized.lastIndexOf('.')
  if (dotIdx > slashIdx + 1) {
    return normalized.slice(0, dotIdx)
  }
  return normalized
}

const STOP_HAN_CHARS: ReadonlySet<string> = new Set(
  Array.from('的了是在我有你他她它们这那个和与或都也就还把被让给向从到对为着过得地吗呢吧啊哦呀嘛什么怎哪谁几多少很太更最不没别'),
)
const TECH_OR_WORD_PATTERN = /(?<![a-z0-9_])c\+\+|(?<![a-z0-9_])c#|(?<![a-z0-9_])\.net(?![a-z_])|[a-z0-9_]+/giu
const HAN_RUN_PATTERN = /[\p{Script_Extensions=Han}]+/gu

/**
 * Tokenize English/code identifiers and Chinese CJK runs into normalized lexical terms.
 * ASCII runs keep whole lowercase tokens plus snake_case/camelCase/PascalCase sub-tokens when `splitCompoundIdentifiers` is `true`;
 * CJK runs emit sliding bigrams and non-stopword single characters so single-char and multi-char Chinese queries match accurately.
 * @param text - Raw query or document chunk text.
 * @param splitCompoundIdentifiers - Whether to also emit snake_case/camelCase sub-parts of compound ASCII identifiers (default `true`).
 * @returns Ordered array of lowercase lexical tokens.
 */
export function tokenizeKnowledgeText(text: string, splitCompoundIdentifiers = true): string[] {
  const normalized = text.normalize('NFKC')
  const tokens: string[] = []

  for (const rawWord of normalized.match(TECH_OR_WORD_PATTERN) ?? []) {
    const lowerWord = rawWord.toLowerCase()
    tokens.push(lowerWord)
    if (lowerWord === '.net' && splitCompoundIdentifiers) {
      tokens.push('net')
      continue
    }
    if (lowerWord === 'c++' || lowerWord === 'c#') continue
    if (splitCompoundIdentifiers) {
      const parts = splitCamelAndIdentifierParts(rawWord)
      if (parts.length > 1) {
        for (const part of parts) {
          if (part.length > 0 && part !== lowerWord) {
            tokens.push(part)
          }
        }
      }
    }
  }

  for (const run of normalized.match(HAN_RUN_PATTERN) ?? []) {
    const chars = Array.from(run)
    if (chars.length === 1) {
      if (chars[0] !== undefined) tokens.push(chars[0])
      continue
    }
    for (let i = 0; i + 1 < chars.length; i += 1) {
      const first = chars[i] ?? ''
      const second = chars[i + 1] ?? ''
      if (STOP_HAN_CHARS.has(first) && STOP_HAN_CHARS.has(second)) continue
      tokens.push(`${first}${second}`)
    }
    for (const ch of chars) {
      if (!STOP_HAN_CHARS.has(ch)) {
        tokens.push(ch)
      }
    }
  }

  return tokens
}

/**
 * Return a bounded excerpt around the first matching query term.
 * @param text - Full chunk or document text.
 * @param query - User or tool search query.
 * @returns Trimmed excerpt around the earliest match.
 */
export function buildSnippet(text: string, query: string): string {
  const normalizedText = text.replace(/\s+/g, ' ').trim()
  if (normalizedText.length <= MAX_SNIPPET_CHARS) return normalizedText

  const lowerText = normalizedText.toLowerCase()
  const trimmedQuery = query.trim().toLowerCase()
  let matchIndex = trimmedQuery.length > 0 ? lowerText.indexOf(trimmedQuery) : -1
  if (matchIndex < 0) {
    for (const part of trimmedQuery.split(/\s+/)) {
      if (part.length === 0) continue
      const idx = lowerText.indexOf(part)
      if (idx >= 0) {
        matchIndex = idx
        break
      }
    }
  }
  if (matchIndex < 0) {
    for (const token of tokenizeKnowledgeText(query)) {
      if (token.length < 2) continue
      const idx = lowerText.indexOf(token)
      if (idx >= 0) {
        matchIndex = idx
        break
      }
    }
  }

  if (matchIndex <= 0) {
    return `${normalizedText.slice(0, MAX_SNIPPET_CHARS)}...`
  }

  const halfWindow = Math.floor(MAX_SNIPPET_CHARS / 2)
  const start = Math.max(0, matchIndex - halfWindow)
  const end = Math.min(normalizedText.length, start + MAX_SNIPPET_CHARS)
  const prefix = start > 0 ? '...' : ''
  const suffix = end < normalizedText.length ? '...' : ''
  return `${prefix}${normalizedText.slice(start, end)}${suffix}`
}

/** Pre-tokenized chunk representation cached in memory across repeated `search` calls. */
export interface PreparedKnowledgeChunk<T> {
  /** Underlying candidate chunk item. */
  readonly doc: T
  /** Term frequencies across the document's extensionless path stem and body text. */
  readonly frequency: ReadonlyMap<string, number>
  /** Total token count used for BM25 length normalization. */
  readonly length: number
  /** Lowercase chunk body text used exclusively for body phrase/substring boosting. */
  readonly lowerText: string
  /** Lowercase normalized file path used only when the query explicitly targets a path or filename. */
  readonly lowerPath: string
}

/** Ranked search candidate with hybrid score and contextual snippet. */
export interface RankedKnowledgeItem<T> {
  /** Matched input document item. */
  readonly item: T
  /** Positive hybrid BM25 + substring score rounded to 4 decimal places. */
  readonly score: number
  /** Bounded plain-text snippet centered near the first query match. */
  readonly snippet: string
}

/**
 * Pre-tokenize one candidate chunk, stripping file extensions from `doc.path` so queries like `"ts"`
 * never match or boost unrelated `.ts` source files merely by extension.
 * @param doc - Candidate chunk carrying `path` and `text`.
 * @returns Pre-tokenized representation reusable across queries.
 */
export function prepareKnowledgeChunk<T extends { readonly path: string; readonly text: string }>(
  doc: T,
): PreparedKnowledgeChunk<T> {
  const pathStem = stripPathExtension(doc.path)
  const tokens = [
    ...tokenizeKnowledgeText(pathStem, true),
    ...tokenizeKnowledgeText(doc.text, true),
  ]
  const frequency = new Map<string, number>()
  for (const token of tokens) {
    frequency.set(token, (frequency.get(token) ?? 0) + 1)
  }
  return {
    doc,
    frequency,
    length: tokens.length,
    lowerText: doc.text.toLowerCase(),
    lowerPath: doc.path.replace(/\\/g, '/').toLowerCase(),
  }
}

/**
 * Score and rank pre-tokenized workspace chunks against `query` using BM25 plus separated body vs path boosting.
 * @param prepared - Pre-tokenized candidate chunks.
 * @param query - User or model search query.
 * @param precomputedStats - Optional precomputed corpus `documentFrequency` and `averageLength` when unfiltered.
 * @returns Ranked matches with `score > 0`, ordered by descending score.
 */
export function rankPreparedKnowledgeChunks<T extends { readonly path: string; readonly text: string }>(
  prepared: readonly PreparedKnowledgeChunk<T>[],
  query: string,
  precomputedStats?: {
    readonly documentFrequency: ReadonlyMap<string, number>
    readonly averageLength: number
  },
): RankedKnowledgeItem<T>[] {
  const trimmedQuery = query.trim()
  if (trimmedQuery.length === 0 || prepared.length === 0) return []

  const queryTokens = tokenizeKnowledgeText(trimmedQuery, false)
  const lowerQuery = trimmedQuery.toLowerCase()
  const queryParts = lowerQuery.split(/\s+/).filter(part => part.length > 0)
  const queryTargetsPath = /[./\\]/u.test(lowerQuery)

  const count = prepared.length
  let documentFrequency: ReadonlyMap<string, number>
  let averageLength: number

  if (precomputedStats !== undefined) {
    documentFrequency = precomputedStats.documentFrequency
    averageLength = precomputedStats.averageLength
  } else {
    const dfMap = new Map<string, number>()
    let totalLen = 0
    for (const row of prepared) {
      totalLen += row.length
      for (const token of row.frequency.keys()) {
        dfMap.set(token, (dfMap.get(token) ?? 0) + 1)
      }
    }
    documentFrequency = dfMap
    averageLength = (count > 0 ? totalLen / count : 0) || 1
  }

  const results: RankedKnowledgeItem<T>[] = []

  for (const row of prepared) {
    let score = 0
    for (const token of queryTokens) {
      const freq = row.frequency.get(token)
      if (freq === undefined || freq === 0) continue
      const df = documentFrequency.get(token) ?? 0
      const idf = Math.log((count - df + 0.5) / (df + 0.5) + 1)
      const norm = row.length > 0 ? BM25_K1 * (1 - BM25_B + BM25_B * (row.length / averageLength)) : BM25_K1
      const weight = /^[\p{Script_Extensions=Han}]$/u.test(token) ? 0.35 : 1.0
      score += weight * idf * ((freq * (BM25_K1 + 1)) / (freq + norm))
    }

    if (lowerQuery.length >= 2 && row.lowerText.includes(lowerQuery)) {
      score += EXACT_PHRASE_BOOST
    } else if (queryParts.length > 1 && queryParts.every(part => row.lowerText.includes(part))) {
      score += ALL_TERMS_SUBSTRING_BOOST
    }

    if (queryTargetsPath && lowerQuery.length >= 2 && row.lowerPath.includes(lowerQuery)) {
      score += PATH_EXPLICIT_MATCH_BOOST
    }

    if (score > 0) {
      results.push({
        item: row.doc,
        score: Math.round(score * 10_000) / 10_000,
        snippet: buildSnippet(row.doc.text, trimmedQuery),
      })
    }
  }

  results.sort((left, right) => right.score - left.score || left.item.path.localeCompare(right.item.path))
  return results
}

/**
 * Score and rank workspace chunks against `query` using BM25 plus normalized phrase/substring boosting.
 * @param documents - Candidate chunk entries carrying `path` and `text`.
 * @param query - User or model search query.
 * @returns Ranked matches with `score > 0`, ordered by descending score.
 */
export function rankKnowledgeChunks<T extends { readonly path: string; readonly text: string }>(
  documents: readonly T[],
  query: string,
): RankedKnowledgeItem<T>[] {
  if (query.trim().length === 0 || documents.length === 0) return []
  const prepared = documents.map(prepareKnowledgeChunk)
  return rankPreparedKnowledgeChunks(prepared, query)
}
