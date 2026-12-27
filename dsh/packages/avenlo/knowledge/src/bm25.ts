/**
 * Hybrid BM25 + substring lexical tokenizer and ranker for English and CJK workspace documents.
 * Adapts the BM25 scoring constants and IDF formulation from `slow-stack/mneme` (`dsh-mneme/src/search/bm25.js`, MIT;
 * see `THIRD_PARTY_NOTICES.md`), extended with CJK unigrams + bigrams, compound identifier & clause preservation,
 * camelCase/snake_case identifier sub-tokens, precision-safe EN<->ZH synonym expansion, structural TOC damping,
 * and separated body vs file-path phrase boosting.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/bm25
 */

const BM25_K1 = 1.5
const BM25_B = 0.75
const EXACT_PHRASE_BOOST = 3.0
const EXACT_COMPOUND_BOOST = 2.6
const ALL_TERMS_SUBSTRING_BOOST = 1.25
const PATH_EXPLICIT_MATCH_BOOST = 1.5
const MAX_SNIPPET_CHARS = 240
const MAX_COMPOUND_LENGTH = 64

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
const COMPOUND_ID_PATTERN = /(?<![a-z0-9_])(?:[a-z0-9_]+(?:[.\-/][a-z0-9_]+)+)(?![a-z0-9_])/giu
const CN_CLAUSE_UNIT = '第\\s*(?:\\d+(?:\\.\\d+)*|[一二三四五六七八九十百千万零〇]+)\\s*[章节条款项目篇编]'
const CN_CLAUSE_PATTERN = new RegExp(`${CN_CLAUSE_UNIT}(?:\\s*${CN_CLAUSE_UNIT})*`, 'gu')
const CN_CLAUSE_SINGLE_PATTERN = new RegExp(CN_CLAUSE_UNIT, 'gu')
const EN_CLAUSE_PATTERN = /(?<![a-z0-9_])(article|clause|section|chapter)\s+(\d+(?:\.\d+)*)(?![a-z0-9_.])/giu
const TOC_QUERY_PATTERN = /\b(?:toc|table\s+of\s+contents|contents\s+page)\b|目录|章节列表|目次/iu
const TOC_TITLE_LINE_PATTERN = /^(?:#{1,6}\s*)?(?:目录|目\s*录|table\s+of\s+contents|contents|overview|index)\s*$/iu
const TOC_DOT_LEADER_PAGE_PATTERN = /(?:\.{3,}|·{3,}|…{2,}|-{4,}|_{4,}|—{3,})\s*\d{1,5}\s*$/u
const TOC_EXPLICIT_INDEX_PREFIX_PATTERN =
  /^\s*(?:第[一二三四五六七八九十百千万\d]+[章节编篇条款]|\d+\.\d+(?:\.\d+)*|chapter\s+\d+|article\s+\d+|section\s+\d+)\s+/iu
const TOC_INDEX_LINE_PATTERN = new RegExp(
  '^\\s*(?:第[一二三四五六七八九十百千万\\d]+[章节编篇条款]|\\d+(?:\\.\\d+)*|chapter\\s+\\d+|article\\s+\\d+|section\\s+\\d+)'
  + '\\s+[^|]{1,80}?\\s+(\\d{1,4})\\s*$',
  'iu',
)
const EXACT_INTENT_QUOTED_PATTERN = /["'`“”‘’][^"'`“”‘’]{2,80}["'`“”‘’]/u
const EXACT_INTENT_SNAKE_OR_CAMEL_PATTERN = new RegExp(
  '(?<![a-z0-9_])(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|[a-z][a-z0-9]*(?:_[a-z0-9]+)+|[a-z]+[A-Z][A-Za-z0-9]*)(?![a-z0-9_])',
  'u',
)
const EXACT_INTENT_SHORT_ENTITY_PATTERN = /[A-Z]{2,}\d*|\d+[A-Z]{2,}/u

interface BilingualSynonymEntry {
  readonly zh: readonly string[]
  readonly en: readonly string[]
}

interface CompiledBilingualSynonymEntry {
  readonly zh: readonly string[]
  readonly en: readonly string[]
  readonly enPatterns: readonly RegExp[]
}

const RAW_BILINGUAL_SYNONYMS: readonly BilingualSynonymEntry[] = [
  { zh: ['数据库'], en: ['database', 'sqlite'] },
  { zh: ['锁冲突', '锁竞争'], en: ['lock contention', 'lock'] },
  { zh: ['重试'], en: ['retry', 'backoff'] },
  { zh: ['熔断'], en: ['circuit breaker'] },
  { zh: ['降级'], en: ['fallback', 'degradation'] },
  { zh: ['限流'], en: ['rate limit', 'throttle'] },
  { zh: ['缓存失效'], en: ['cache invalidation'] },
  { zh: ['缓存'], en: ['cache'] },
  { zh: ['失效'], en: ['invalidation', 'expiration'] },
  { zh: ['鉴权', '认证'], en: ['auth', 'authentication'] },
  { zh: ['令牌'], en: ['token', 'jwt'] },
  { zh: ['过期'], en: ['expiration', 'expired'] },
  { zh: ['连接池'], en: ['connection pool'] },
  { zh: ['耗尽'], en: ['exhaustion', 'exhausted'] },
  { zh: ['无停机', '零停机'], en: ['zero-downtime'] },
  { zh: ['回滚'], en: ['rollback'] },
  { zh: ['超时'], en: ['timeout'] },
  { zh: ['延迟'], en: ['latency'] },
  { zh: ['事务'], en: ['transaction'] },
  { zh: ['快照'], en: ['snapshot'] },
  { zh: ['配额'], en: ['quota'] },
  { zh: ['日志压缩'], en: ['log compaction'] },
  { zh: ['检查点'], en: ['checkpoint'] },
  { zh: ['健康检查'], en: ['health check'] },
  { zh: ['集群'], en: ['cluster'] },
  { zh: ['并发'], en: ['concurrency'] },
  { zh: ['配置'], en: ['configuration', 'config'] },
  { zh: ['错误', '报错'], en: ['error'] },
  { zh: ['异常'], en: ['exception'] },
]

const BILINGUAL_ENGINEERING_SYNONYMS: readonly CompiledBilingualSynonymEntry[] = RAW_BILINGUAL_SYNONYMS.map(entry => ({
  ...entry,
  enPatterns: entry.en.map((term) => {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, 'iu')
  }),
}))

const EXACT_INTENT_MEASUREMENT_PATTERN = /(?<![a-z0-9_.])\d+(?:\.\d+)?\s*(?:ms|kb|mb|gb|tb|kib|mib|gib|hz|khz|mhz|ghz|rps|px|%)\b/iu
const FULLWIDTH_OR_COMPAT_RE = /[\uFF00-\uFFEF\u3000\u00A0\u2000-\u206F]/u
const HAS_ASCII_LETTER_RE = /[A-Za-z]/u
const HAS_HAN_CHAR_RE = /[\u4E00-\u9FFF]/u
const HAS_DIGIT_RE = /\d/u
const HAS_EN_CLAUSE_KEYWORD_RE = /(?:article|clause|section|chapter)/iu

function fastNfkc(text: string): string {
  return FULLWIDTH_OR_COMPAT_RE.test(text) ? text.normalize('NFKC') : text
}

/**
 * Extract compound technical identifiers (`err-504`, `v2.4.1-rc3`, `tsconfig.client.json`, `3.2.1`)
 * and Chinese/English clause references (`第12条`, `第3款`, `第12条第3款`, `article:5`) from NFKC-normalized text.
 * @param normalizedText - NFKC-normalized text string.
 * @returns Ordered compound tokens (may repeat if occurring multiple times).
 */
export function extractCompoundIdentifiers(normalizedText: string): string[] {
  const out: string[] = []
  if (normalizedText.includes('.') || normalizedText.includes('-') || normalizedText.includes('/')) {
    COMPOUND_ID_PATTERN.lastIndex = 0
    for (const match of normalizedText.matchAll(COMPOUND_ID_PATTERN)) {
      const raw = match[0].toLowerCase()
      if (raw.length >= 3 && raw.length <= MAX_COMPOUND_LENGTH) {
        out.push(raw)
      }
    }
  }
  if (normalizedText.includes('第')) {
    CN_CLAUSE_PATTERN.lastIndex = 0
    for (const match of normalizedText.matchAll(CN_CLAUSE_PATTERN)) {
      const compact = match[0].replace(/\s+/gu, '')
      if (compact.length >= 3 && compact.length <= MAX_COMPOUND_LENGTH) {
        out.push(compact)
      }
      CN_CLAUSE_SINGLE_PATTERN.lastIndex = 0
      const singles = [...match[0].matchAll(CN_CLAUSE_SINGLE_PATTERN)].map(m => m[0].replace(/\s+/gu, ''))
      if (singles.length > 1) {
        for (const single of singles) {
          if (single.length >= 3) out.push(single)
        }
      }
    }
  }
  if (HAS_DIGIT_RE.test(normalizedText) && HAS_EN_CLAUSE_KEYWORD_RE.test(normalizedText)) {
    EN_CLAUSE_PATTERN.lastIndex = 0
    for (const match of normalizedText.matchAll(EN_CLAUSE_PATTERN)) {
      const kind = match[1]?.toLowerCase()
      const num = match[2]
      if (kind !== undefined && num !== undefined) {
        out.push(`${kind}:${num}`)
      }
    }
  }
  return out
}

/**
 * Detect whether a query explicitly asks for a table of contents or document outline.
 * @param query - Raw query text.
 * @returns `true` when TOC/outline terms are explicitly requested.
 */
export function isTocQuery(query: string): boolean {
  return TOC_QUERY_PATTERN.test(fastNfkc(query))
}

/**
 * Detect whether all `orderedTerms` appear in sequence within `maxSpan` characters in `lowerText`.
 * @param lowerText - NFKC-normalized lowercase text.
 * @param orderedTerms - Ordered query concepts or sub-terms.
 * @param maxSpan - Maximum total character window from first to last term (defaults to `160`).
 * @returns `true` when at least two ordered terms co-occur tightly in order.
 */
export function hasOrderedProximity(
  lowerText: string,
  orderedTerms: readonly string[],
  maxSpan = 160,
): boolean {
  if (orderedTerms.length < 2) return false
  const first = orderedTerms[0]
  if (first === undefined) return false
  let start = lowerText.indexOf(first)
  while (start >= 0) {
    let cursor = start + first.length
    let ok = true
    for (let i = 1; i < orderedTerms.length; i += 1) {
      const term = orderedTerms[i]
      if (term === undefined) continue
      const next = lowerText.indexOf(term, cursor)
      if (next < 0 || next - start > maxSpan) {
        ok = false
        break
      }
      cursor = next + term.length
    }
    if (ok) return true
    start = lowerText.indexOf(first, start + 1)
  }
  return false
}

/**
 * Detect whether a chunk is structurally a Table of Contents (`目录` / `Table of Contents` with dot leaders or page-number listings).
 * @param section - Optional chunk section breadcrumb.
 * @param body - Chunk body text.
 * @returns `true` when the chunk exhibits structural TOC patterns.
 */
export function isStructuralTocChunk(section: string | null | undefined, body: string): boolean {
  const hasSectionToc = typeof section === 'string' && TOC_TITLE_LINE_PATTERN.test(section.trim())
  if (!hasSectionToc && !HAS_DIGIT_RE.test(body)) {
    return false
  }
  const lines = body.split('\n')
  let nonEmpty = 0
  let hasTocTitle = hasSectionToc
  let dotLeaderPageLines = 0
  let trailingPageNumLines = 0
  let explicitTocIndexLines = 0
  const trailingPageNums: number[] = []

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    nonEmpty += 1
    if (nonEmpty <= 4 && TOC_TITLE_LINE_PATTERN.test(line)) {
      hasTocTitle = true
      continue
    }
    if (line.includes('|')) continue
    if (TOC_DOT_LEADER_PAGE_PATTERN.test(line)) {
      dotLeaderPageLines += 1
      continue
    }
    const indexMatch = TOC_INDEX_LINE_PATTERN.exec(line)
    if (indexMatch !== null) {
      trailingPageNumLines += 1
      if (TOC_EXPLICIT_INDEX_PREFIX_PATTERN.test(line)) {
        explicitTocIndexLines += 1
      }
      const parsedPage = Number.parseInt(indexMatch[1] ?? '', 10)
      if (Number.isFinite(parsedPage)) {
        trailingPageNums.push(parsedPage)
      }
    }
  }

  if (nonEmpty === 0) return false
  if (hasTocTitle && (dotLeaderPageLines >= 1 || trailingPageNumLines >= 2)) return true
  if (dotLeaderPageLines >= 2 && dotLeaderPageLines / nonEmpty >= 0.35) return true
  const totalTocLines = dotLeaderPageLines + trailingPageNumLines
  if (nonEmpty >= 5 && totalTocLines / nonEmpty >= 0.55) return true
  if (nonEmpty >= 3 && totalTocLines >= 3 && totalTocLines / nonEmpty >= 0.75) {
    if (dotLeaderPageLines >= 1 || explicitTocIndexLines >= 2) return true
    if (trailingPageNums.length >= 3) {
      let monotonic = true
      for (let i = 1; i < trailingPageNums.length; i += 1) {
        if ((trailingPageNums[i] ?? 0) < (trailingPageNums[i - 1] ?? 0)) {
          monotonic = false
          break
        }
      }
      if (monotonic) return true
    }
  }
  return false
}

/**
 * Detect whether a query targets exact technical identifiers, error codes, versions, clauses, or quoted phrases.
 * Used to adapt hybrid RRF weighting toward exact/lexical precision over noisy dense similarity.
 * @param query - Raw user or model query text.
 * @returns `true` when exact lexical matching should be prioritized.
 */
export function detectExactQueryIntent(query: string): boolean {
  const normalized = fastNfkc(query).trim()
  if (normalized.length === 0) return false
  if (EXACT_INTENT_QUOTED_PATTERN.test(normalized)) return true
  if (extractCompoundIdentifiers(normalized).length > 0) return true
  if (EXACT_INTENT_SNAKE_OR_CAMEL_PATTERN.test(normalized)) return true
  if (EXACT_INTENT_MEASUREMENT_PATTERN.test(normalized)) return true
  const words = normalized.split(/\s+/u).filter(Boolean)
  if (words.length <= 3 && EXACT_INTENT_SHORT_ENTITY_PATTERN.test(normalized)) return true
  return false
}

/**
 * Expand a query with bounded, precision-safe cross-lingual EN<->ZH engineering synonyms.
 * @param query - Raw query text.
 * @returns Unique cross-lingual expansion phrases not already verbatim in `query`.
 */
export function expandBilingualEngineeringSynonyms(query: string): string[] {
  const normalized = fastNfkc(query)
  const lower = normalized.toLowerCase()
  const hasCjk = HAS_HAN_CHAR_RE.test(normalized)
  const hasAscii = HAS_ASCII_LETTER_RE.test(lower)
  if (!hasCjk && !hasAscii) return []
  const expansions: string[] = []
  const seen = new Set<string>()

  const addExpansion = (phrase: string): void => {
    const pLower = phrase.toLowerCase()
    if (!lower.includes(pLower) && !seen.has(pLower)) {
      seen.add(pLower)
      expansions.push(phrase)
    }
  }

  for (const entry of BILINGUAL_ENGINEERING_SYNONYMS) {
    const matchedZh = hasCjk && entry.zh.some(term => normalized.includes(term))
    const matchedEn = hasAscii && entry.enPatterns.some(pattern => pattern.test(lower))
    if (matchedZh) {
      for (const enTerm of entry.en) addExpansion(enTerm)
    }
    if (matchedEn) {
      for (const zhTerm of entry.zh) addExpansion(zhTerm)
    }
  }

  return expansions.slice(0, 8)
}

/**
 * Partition a query into distinct concept groups (`[primaryTerm, ...matchingSynonyms]`),
 * ensuring each term's bilingual synonyms stay scoped to that concept without cross-pollination.
 * @param query - Raw query string.
 * @returns Array of concept variant lists (all lowercase).
 */
export function buildBilingualQueryConcepts(query: string): readonly (readonly string[])[] {
  const normalized = fastNfkc(query)
  const lower = normalized.toLowerCase()
  const hasCjk = HAS_HAN_CHAR_RE.test(normalized)
  const hasAscii = HAS_ASCII_LETTER_RE.test(lower)
  const concepts: string[][] = []
  const seenPrimary = new Set<string>()

  const pushConcept = (primary: string, extraVariants: readonly string[] = []): void => {
    const pLower = primary.toLowerCase()
    if (pLower.length < 2 || seenPrimary.has(pLower)) return
    seenPrimary.add(pLower)
    const variants = new Set<string>([pLower])
    for (const v of extraVariants) {
      const vl = v.toLowerCase()
      if (vl.length >= 2) variants.add(vl)
    }
    concepts.push([...variants])
  }

  for (const cid of extractCompoundIdentifiers(normalized)) {
    pushConcept(cid)
  }

  const matchedSynEntries: CompiledBilingualSynonymEntry[] = []
  for (const entry of BILINGUAL_ENGINEERING_SYNONYMS) {
    const matchedZh = hasCjk && entry.zh.some(term => normalized.includes(term))
    const matchedEn = hasAscii && entry.enPatterns.some(pattern => pattern.test(lower))
    if (matchedZh || matchedEn) {
      matchedSynEntries.push(entry)
      const allForms = [...entry.zh, ...entry.en]
      const primary = matchedZh
        ? (entry.zh.find(t => normalized.includes(t)) ?? allForms[0])
        : (entry.en[0] ?? allForms[0])
      if (primary !== undefined) {
        pushConcept(primary, allForms)
      }
    }
  }

  for (const raw of normalized.match(TECH_OR_WORD_PATTERN) ?? []) {
    const w = raw.toLowerCase()
    if (w.length < 2) continue
    const coveredBySyn = matchedSynEntries.some(e => e.en.some(en => en.toLowerCase().includes(w)))
    const coveredByCompound = [...seenPrimary].some(p => p.includes(w))
    if (!coveredBySyn && !coveredByCompound) {
      pushConcept(w)
    }
  }

  for (const run of normalized.match(HAN_RUN_PATTERN) ?? []) {
    const chars = Array.from(run)
    let segment: string[] = []
    const flushSegment = (): void => {
      if (segment.length >= 2) {
        const seg = segment.join('')
        const coveredBySyn = matchedSynEntries.some(e => e.zh.some(zh => seg.includes(zh) || zh.includes(seg)))
        const coveredByCompound = [...seenPrimary].some(p => p.includes(seg))
        if (!coveredBySyn && !coveredByCompound) {
          pushConcept(seg)
        }
      }
      segment = []
    }
    for (const ch of chars) {
      if (STOP_HAN_CHARS.has(ch)) {
        flushSegment()
      } else {
        segment.push(ch)
      }
    }
    flushSegment()
  }

  return concepts
}

/**
 * Tokenize English/code identifiers, compound versions/error codes, Chinese clauses, and CJK runs into normalized lexical terms.
 * ASCII runs keep whole lowercase tokens plus snake_case/camelCase/PascalCase sub-tokens when `splitCompoundIdentifiers` is `true`;
 * CJK runs emit sliding bigrams and non-stopword single characters so single-char and multi-char Chinese queries match accurately.
 * @param text - Raw query or document chunk text.
 * @param splitCompoundIdentifiers - Whether to also emit snake_case/camelCase sub-parts of compound ASCII identifiers (default `true`).
 * @returns Ordered array of lowercase lexical tokens.
 */
export function tokenizeKnowledgeText(text: string, splitCompoundIdentifiers = true): string[] {
  const normalized = text.normalize('NFKC')
  const tokens: string[] = []

  for (const compound of extractCompoundIdentifiers(normalized)) {
    tokens.push(compound)
  }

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

function sliceUtf16Safe(text: string, rawStart: number, rawEnd: number): { readonly start: number; readonly end: number } {
  let start = Math.max(0, Math.min(text.length, Math.trunc(rawStart)))
  let end = Math.max(start, Math.min(text.length, Math.trunc(rawEnd)))
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start)
    const prev = text.charCodeAt(start - 1)
    if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
      start -= 1
    }
  }
  while (end > start) {
    const lastCode = text.charCodeAt(end - 1)
    if (lastCode < 0xd800 || lastCode > 0xdbff) break
    end -= 1
  }
  return { start, end }
}

/**
 * Return a bounded excerpt around the highest-priority matching query term or compound identifier.
 * @param text - Full chunk or document text.
 * @param query - User or tool search query.
 * @returns Trimmed excerpt around the best match.
 */
export function buildSnippet(text: string, query: string): string {
  const normalizedText = text.replace(/\s+/g, ' ').trim()
  if (normalizedText.length <= MAX_SNIPPET_CHARS) return normalizedText

  const lowerText = normalizedText.normalize('NFKC').toLowerCase()
  const trimmedQuery = query.normalize('NFKC').trim().toLowerCase()
  let matchIndex = trimmedQuery.length > 0 ? lowerText.indexOf(trimmedQuery) : -1
  if (matchIndex < 0) {
    for (const compound of extractCompoundIdentifiers(trimmedQuery)) {
      const idx = lowerText.indexOf(compound.toLowerCase())
      if (idx >= 0) {
        matchIndex = idx
        break
      }
    }
  }
  if (matchIndex < 0) {
    for (const part of trimmedQuery.split(/\s+/)) {
      if (part.length < 2) continue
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
  if (matchIndex < 0) {
    for (const syn of expandBilingualEngineeringSynonyms(query)) {
      const idx = lowerText.indexOf(syn.toLowerCase())
      if (idx >= 0) {
        matchIndex = idx
        break
      }
    }
  }

  if (matchIndex <= 0) {
    const { end } = sliceUtf16Safe(normalizedText, 0, MAX_SNIPPET_CHARS)
    return `${normalizedText.slice(0, end)}...`
  }

  const halfWindow = Math.floor(MAX_SNIPPET_CHARS / 2)
  const rawStart = Math.max(0, matchIndex - halfWindow)
  const rawEnd = Math.min(normalizedText.length, rawStart + MAX_SNIPPET_CHARS)
  const { start, end } = sliceUtf16Safe(normalizedText, rawStart, rawEnd)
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
  /** Whether the chunk exhibits structural Table-of-Contents formatting. */
  readonly isToc: boolean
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
    lowerText: doc.text.normalize('NFKC').toLowerCase(),
    lowerPath: doc.path.replace(/\\/g, '/').toLowerCase(),
    isToc: isStructuralTocChunk(undefined, doc.text),
  }
}

/**
 * Score and rank pre-tokenized workspace chunks against `query` using BM25 plus separated body vs path boosting,
 * compound identifier preservation, cross-lingual engineering synonym expansion, and structural TOC damping.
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

  const normalizedQuery = trimmedQuery.normalize('NFKC')
  const lowerQuery = normalizedQuery.toLowerCase()
  const queryTokens = tokenizeKnowledgeText(trimmedQuery, false)
  const compoundIds = extractCompoundIdentifiers(normalizedQuery)
  const synonymPhrases = expandBilingualEngineeringSynonyms(normalizedQuery)
  const synonymTokens = synonymPhrases.flatMap(phrase => tokenizeKnowledgeText(phrase, false))
  const queryConcepts = buildBilingualQueryConcepts(normalizedQuery)
  const queryParts = lowerQuery.split(/\s+/).filter(part => part.length > 0)
  const queryTargetsPath = /[./\\]/u.test(lowerQuery)
  const tocRequested = isTocQuery(trimmedQuery)

  const tokenWeights = new Map<string, number>()
  for (const token of queryTokens) {
    const baseWeight = /^[\p{Script_Extensions=Han}]$/u.test(token) ? 0.35 : 1.0
    const prev = tokenWeights.get(token) ?? 0
    if (baseWeight > prev) tokenWeights.set(token, baseWeight)
  }
  for (const token of synonymTokens) {
    const synWeight = /^[\p{Script_Extensions=Han}]$/u.test(token) ? 0.2 : 0.55
    if (!tokenWeights.has(token)) {
      tokenWeights.set(token, synWeight)
    }
  }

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
    let matchedPrimaryTokens = 0
    let totalPrimaryTokens = 0

    for (const [token, weight] of tokenWeights.entries()) {
      const isPrimary = weight >= 0.9
      if (isPrimary) totalPrimaryTokens += 1
      const freq = row.frequency.get(token)
      if (freq === undefined || freq === 0) continue
      if (isPrimary) matchedPrimaryTokens += 1
      const df = documentFrequency.get(token) ?? 0
      const idf = Math.log((count - df + 0.5) / (df + 0.5) + 1)
      const norm = row.length > 0 ? BM25_K1 * (1 - BM25_B + BM25_B * (row.length / averageLength)) : BM25_K1
      score += weight * idf * ((freq * (BM25_K1 + 1)) / (freq + norm))
    }

    if (score > 0 && queryConcepts.length > 1) {
      let matchedConcepts = 0
      for (const variants of queryConcepts) {
        if (variants.some(v => row.lowerText.includes(v) || row.lowerPath.includes(v))) {
          matchedConcepts += 1
        }
      }
      score *= 0.45 + 0.55 * (matchedConcepts / queryConcepts.length)
    } else if (score > 0 && totalPrimaryTokens > 1) {
      const coverage = matchedPrimaryTokens / totalPrimaryTokens
      score *= 0.55 + 0.45 * coverage
    }

    if (compoundIds.length > 0) {
      let matchedCompounds = 0
      for (const cid of compoundIds) {
        if (row.frequency.has(cid) || row.lowerText.includes(cid)) {
          matchedCompounds += 1
        }
      }
      if (matchedCompounds > 0) {
        score += EXACT_COMPOUND_BOOST * (matchedCompounds / compoundIds.length)
      }
    }

    if (lowerQuery.length >= 2 && row.lowerText.includes(lowerQuery)) {
      score += EXACT_PHRASE_BOOST
    } else if (queryParts.length > 1 && queryParts.every(part => row.lowerText.includes(part))) {
      score += ALL_TERMS_SUBSTRING_BOOST
    }

    if (synonymPhrases.length > 0) {
      let synPhraseMatches = 0
      for (const phrase of synonymPhrases) {
        if (phrase.length >= 2 && row.lowerText.includes(phrase.toLowerCase())) {
          synPhraseMatches += 1
        }
      }
      if (synPhraseMatches > 0) {
        score += Math.min(1.5, synPhraseMatches * 0.65)
      }
    }

    if (queryTargetsPath && lowerQuery.length >= 2 && row.lowerPath.includes(lowerQuery)) {
      score += PATH_EXPLICIT_MATCH_BOOST
    }

    if (row.isToc) {
      score *= tocRequested ? 1.8 : 0.2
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
