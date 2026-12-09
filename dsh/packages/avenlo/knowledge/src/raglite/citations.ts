import type { WorkspaceKnowledgeAccess } from '../access.ts'
import type { KnowledgePdfCitation, KnowledgeReadResult, KnowledgeSearchHit, KnowledgeSearchResponse } from '../types.ts'
import { ragliteReadBatchScope } from './store.ts'

/**
 * Issue a PDF link only from a successful original-byte read of the requested physical page.
 * @param workspaceId - Registered workspace identity.
 * @param read - Verified read slice from the original store.
 * @param expectedSha256 - Candidate SHA-256 digest from the search hit.
 * @returns Verified PDF citation metadata, or `undefined` when unverifiable.
 */
export function pdfCitation(
  workspaceId: string | undefined, read: KnowledgeReadResult, expectedSha256: string | undefined,
): KnowledgePdfCitation | undefined {
  const effectiveWorkspaceId = workspaceId ?? ''
  if ((effectiveWorkspaceId === '' && read.libraryId === undefined)
    || !read.revisionId || read.stale || read.format !== 'pdf' || read.currentSha256 !== expectedSha256
    || read.page === undefined || !Number.isSafeInteger(read.page) || read.page < 1 || !read.content.trim()) return undefined
  return {
    workspaceId: effectiveWorkspaceId,
    ...(read.libraryId === undefined ? {} : { libraryId: read.libraryId }),
    ...(read.libraryName === undefined ? {} : { libraryName: read.libraryName }),
    path: read.path,
    sha256: read.currentSha256,
    revisionId: read.revisionId,
    page: read.page,
    format: 'pdf',
  }
}

type VerifiedHit = KnowledgeSearchHit & {
  readonly verifiedSource?: KnowledgeReadResult & {
    readonly stale: false
    readonly contentOffsetChars: number
    readonly nextOffsetChars?: number
  }
}

interface VerifiedSearch extends KnowledgeSearchResponse {
  readonly hits: readonly VerifiedHit[]
  readonly supportingHits?: readonly VerifiedHit[]
  readonly sourceVerificationFailed?: true
}

/**
 * Reopen each candidate in the owning workspace before exposing evidence or an original link.
 * @param store - Workspace store providing `read` and `currentRevisionIds`.
 * @param workspaceId - Registered workspace identity.
 * @param result - Candidate search response from the index engine.
 * @param signal - Request cancellation signal.
 * @param validate - Callback verifying live workspace ownership.
 * @param includeSource - Whether to attach `verifiedSource` evidence slices.
 * @returns Verified hits, supporting hits, and PDF page citations.
 */
export async function verifyRagliteSearch(
  store: Pick<WorkspaceKnowledgeAccess, 'read' | 'currentRevisionIds'>, workspaceId: string | undefined, result: KnowledgeSearchResponse,
  signal: AbortSignal, validate: () => Promise<void>, includeSource: boolean,
): Promise<VerifiedSearch> {
  const readFn = store.read
  if (!readFn) throw new Error('knowledge: 当前后端无法核验原件。')
  return ragliteReadBatchScope.run({ originals: new Map() }, async () => {
    const checked: VerifiedHit[] = []
    const nearby: VerifiedHit[] = []
    const citations = new Map<string, KnowledgePdfCitation>()
    const supporting = new Set(result.supportingHits)
    const sliceCache = new Map<string, KnowledgeReadResult | null>()
    for (const hit of [...result.hits, ...supporting]) {
      signal.throwIfAborted()
      if (!hit.sha256) continue
      const sliceKey = JSON.stringify([
        hit.libraryId ?? '',
        hit.path,
        hit.sha256,
        hit.revisionId ?? '',
        hit.page ?? null,
        hit.format === 'xlsx' ? (hit.section ?? null) : null,
        hit.startLine ?? null,
        hit.endLine ?? null,
      ])
      let source: KnowledgeReadResult
      const cached = sliceCache.get(sliceKey)
      if (cached === null) continue
      if (cached !== undefined) {
        source = cached
      } else {
        try {
          source = await readFn.call(store, hit.path, {
            expectedSha256: hit.sha256,
            ...(hit.libraryId === undefined ? {} : { libraryId: hit.libraryId }),
            ...(hit.revisionId === undefined ? {} : { expectedRevisionId: hit.revisionId }),
            ...(hit.page === undefined ? {} : { page: hit.page }),
            ...(hit.format === 'xlsx' && hit.section !== undefined ? { sheet: hit.section } : {}),
            ...(hit.startLine === undefined ? {} : { startLine: hit.startLine }),
            ...(hit.endLine === undefined ? {} : { endLine: hit.endLine }),
          }, signal)
          sliceCache.set(sliceKey, source)
        } catch {
          signal.throwIfAborted()
          sliceCache.set(sliceKey, null)
          await validate()
          continue
        }
      }
      if (source.stale || source.path !== hit.path || source.currentSha256 !== hit.sha256 || source.revisionId !== hit.revisionId
        || (hit.libraryId !== undefined && source.libraryId !== hit.libraryId)
        || source.page !== hit.page || source.format !== hit.format || !source.content.trim()) continue
      const needle = hit.snippet.replace(/^…|…$/gu, '').trim()
      const anchor = needle ? source.content.indexOf(needle) : -1
      if (anchor < 0) continue
      let start = Math.max(0, anchor - 240)
      if (start && /[\uDC00-\uDFFF]/u.test(source.content.charAt(start))) start--
      let end = Math.min(source.content.length, start + (supporting.has(hit) ? 1600 : 4000))
      if (end < source.content.length && /[\uDC00-\uDFFF]/u.test(source.content.charAt(end))) end--
      const destination = supporting.has(hit) ? nearby : checked
      destination.push({ ...hit, snippet: source.content.slice(anchor, anchor + needle.length), ...(includeSource
        ? { verifiedSource: { ...source, stale: false, content: source.content.slice(start, end), contentOffsetChars: start,
          ...(end < source.content.length ? { nextOffsetChars: end } : {}) } } : {}) })
      const citation = pdfCitation(workspaceId, source, hit.sha256)
      if (citation) citations.set(JSON.stringify(citation), citation)
    }
    await validate()
    const current = await store.currentRevisionIds?.(signal)
    const isCurrent = (hit: VerifiedHit) => hit.revisionId !== undefined && current?.has(hit.revisionId)
    const hits = checked.filter(isCurrent)
    const supportingHits = nearby.filter(hit => isCurrent(hit) && hits.some(anchor =>
      anchor.path === hit.path && anchor.revisionId === hit.revisionId && anchor.libraryId === hit.libraryId))
    const kept = [...hits, ...supportingHits]
    await validate()
    signal.throwIfAborted()
    return { ...result, hits, ...(result.supportingHits === undefined ? {} : { supportingHits }),
      avenloKnowledgeCitations: [...citations.values()].filter(c => kept.some(hit =>
        c.libraryId === hit.libraryId && hit.path === c.path && hit.revisionId === c.revisionId && hit.page === c.page)),
      ...(hits.length < result.hits.length || supportingHits.length < supporting.size ? { sourceVerificationFailed: true } : {}) }
  })
}

/** Deterministic span-level grounding check result returned by {@link verifyCitationSpans}. */
export interface CitationSpanCheckResult {
  /** `true` when every extracted critical value and identifier in `answerText` is supported by `evidenceTexts`. */
  readonly verified: boolean
  /** Distinct extracted values and identifiers supported by at least one evidence passage. */
  readonly matchedTokens: readonly string[]
  /** Distinct extracted values and identifiers missing from all provided evidence passages. */
  readonly unsupportedTokens: readonly string[]
}

type SpanTokenKind = 'date' | 'clause' | 'version' | 'money' | 'percent' | 'code' | 'number'

interface ExtractedSpanToken {
  readonly raw: string
  readonly kind: SpanTokenKind
}

interface PreparedEvidenceText {
  readonly raw: string
  readonly noNumComma: string
  readonly compact: string
  readonly compactLower: string
  readonly canonicalDates: ReadonlySet<string>
}

const SKIP_CITATION_LOCATOR_PATTERNS: readonly RegExp[] = [
  /第\s*\d+(?:\s*[-~—至]\s*\d+)?\s*[页行]/gu,
  /(?<![a-z0-9_])(?:pages?|pp?\.|lines?|slides?)\s*\d+(?:\s*[-–~]\s*\d+)?(?![a-z0-9_])/giu,
  /(?:^|\n)[ \t]*\d{1,3}[.)、][ \t]+/gu,
  /(?<![a-z0-9_./-])[a-z0-9_./-]+\.(?:pdf|docx|pptx|xlsx|csv|tsv|md|markdown|mdx|txt)(?![a-z0-9_])/giu,
]

const DATE_ISO_PATTERN = /(?<![0-9A-Za-z.])(19\d{2}|20\d{2})([-/.])(0?[1-9]|1[0-2])\2(0?[1-9]|[12]\d|3[01])(?![0-9A-Za-z.])/gu
const DATE_CN_PATTERN = new RegExp(
  '(?<![0-9])(?:(19\\d{2}|20\\d{2})\\s*年\\s*(0?[1-9]|1[0-2])\\s*月'
  + '(?:\\s*(0?[1-9]|[12]\\d|3[01])\\s*[日号])?'
  + '|(0?[1-9]|1[0-2])\\s*月\\s*(0?[1-9]|[12]\\d|3[01])\\s*[日号])',
  'gu',
)
const CLAUSE_CN_PATTERN = /第\s*(?:\d+(?:\.\d+)*|[一二三四五六七八九十百千万零〇]+)\s*[条款项章节]/gu
const CLAUSE_EN_PATTERN = /(?<![a-z0-9_])(?:(?:article|clause|section)\s+\d+(?:\.\d+)*|§\s*\d+(?:\.\d+)*)(?![a-z0-9_.])/giu
const VERSION_PATTERN = new RegExp(
  '(?<![A-Za-z0-9_.])(?:'
  + '[vV]\\d+(?:\\.\\d+)+(?:-[A-Za-z0-9]+(?:\\.[A-Za-z0-9]+)*)?'
  + '|\\d+\\.\\d+\\.\\d+(?:-[A-Za-z0-9]+(?:\\.[A-Za-z0-9]+)*)?'
  + ')(?![A-Za-z0-9_.])',
  'gu',
)
const MONEY_PREFIX_PATTERN = new RegExp(
  '(?:[¥￥$€£]|(?<![A-Za-z])(?:USD|CNY|RMB|EUR|GBP|HKD|JPY)\\s*)'
  + '\\d[\\d,]*(?:\\.\\d+)?(?:\\s*(?:[万亿千百]|(?<![A-Za-z])[kKmMbB](?![A-Za-z])))?',
  'gu',
)
const MONEY_SUFFIX_PATTERN = /(?<![0-9.])\d[\d,]*(?:\.\d+)?\s*(?:[万亿千百]?\s*(?:元|美元|欧元|英镑|港元|日元|人民币|美金))/gu
const PERCENT_PATTERN = /(?<![0-9.])\d[\d,]*(?:\.\d+)?\s*[%％]/gu
const BACKTICK_SPAN_PATTERN = /`([^`\r\n]{2,80})`/gu
const CODE_HYPHEN_ID_PATTERN = new RegExp(
  '(?<![A-Za-z0-9_])(?:'
  + '[A-Za-z]{2,16}(?:[-/][A-Za-z0-9]{1,16}){0,4}[-/]\\d[A-Za-z0-9.-]{0,24}'
  + '|[A-Z]{1,4}-\\d{2,12}[A-Za-z0-9.-]{0,24}'
  + ')(?![A-Za-z0-9_])',
  'gu',
)
const CODE_SCREAMING_SNAKE_PATTERN = /(?<![A-Za-z0-9_])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?![A-Za-z0-9_])/gu
const CODE_SNAKE_PATTERN = /(?<![A-Za-z0-9_])[a-z][a-z0-9]*(?:_[a-z0-9]+)+(?![A-Za-z0-9_])/gu
const CODE_CAMEL_PATTERN = /(?<![A-Za-z0-9_])(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*)(?![A-Za-z0-9_])/gu
const NUMBER_PATTERN = new RegExp(
  '(?<![A-Za-z0-9_.])\\d[\\d,]*(?:\\.\\d+)?'
  + '(?:\\s*(?:ms|Hz|kHz|MHz|GHz|KB|MB|GB|TB|KiB|MiB|GiB|px|km|cm|mm|kg|mg|℃|°C))?'
  + '(?![A-Za-z0-9_.])',
  'gu',
)
const DIGIT_GROUP_COMMA_PATTERN = /(?<=\d),(?=\d{3}(?!\d))/gu

function stripDigitCommas(text: string): string {
  return text.replace(DIGIT_GROUP_COMMA_PATTERN, '')
}

function addCanonicalDateKeys(text: string, target: Set<string>): void {
  DATE_ISO_PATTERN.lastIndex = 0
  for (const match of text.matchAll(DATE_ISO_PATTERN)) {
    const year = Number(match[1])
    const month = Number(match[3])
    const day = Number(match[4])
    if (Number.isSafeInteger(year) && Number.isSafeInteger(month) && Number.isSafeInteger(day)) {
      target.add(`ymd:${year}-${month}-${day}`)
      target.add(`ym:${year}-${month}`)
      target.add(`md:${month}-${day}`)
    }
  }
  DATE_CN_PATTERN.lastIndex = 0
  for (const match of text.matchAll(DATE_CN_PATTERN)) {
    if (match[1] !== undefined && match[2] !== undefined) {
      const year = Number(match[1])
      const month = Number(match[2])
      if (match[3] !== undefined) {
        const day = Number(match[3])
        target.add(`ymd:${year}-${month}-${day}`)
        target.add(`ym:${year}-${month}`)
        target.add(`md:${month}-${day}`)
      } else {
        target.add(`ym:${year}-${month}`)
      }
    } else if (match[4] !== undefined && match[5] !== undefined) {
      const month = Number(match[4])
      const day = Number(match[5])
      target.add(`md:${month}-${day}`)
    }
  }
}

function primaryDateKey(token: string): string | undefined {
  DATE_ISO_PATTERN.lastIndex = 0
  const iso = DATE_ISO_PATTERN.exec(token)
  if (iso?.[1] !== undefined && iso[3] !== undefined && iso[4] !== undefined) {
    return `ymd:${Number(iso[1])}-${Number(iso[3])}-${Number(iso[4])}`
  }
  DATE_CN_PATTERN.lastIndex = 0
  const cn = DATE_CN_PATTERN.exec(token)
  if (cn?.[1] !== undefined && cn[2] !== undefined) {
    return cn[3] !== undefined
      ? `ymd:${Number(cn[1])}-${Number(cn[2])}-${Number(cn[3])}`
      : `ym:${Number(cn[1])}-${Number(cn[2])}`
  }
  if (cn?.[4] !== undefined && cn[5] !== undefined) {
    return `md:${Number(cn[4])}-${Number(cn[5])}`
  }
  return undefined
}

function isRangeFree(occupied: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (occupied[i] !== 0) return false
  }
  return true
}

function markOccupied(occupied: Uint8Array, start: number, end: number): void {
  for (let i = start; i < end; i += 1) {
    occupied[i] = 1
  }
}

function isDigitOrDot(ch: string | undefined): boolean {
  return ch !== undefined && ((ch >= '0' && ch <= '9') || ch === '.')
}

function isIdentifierChar(ch: string | undefined): boolean {
  if (ch === undefined) return false
  return (ch >= 'a' && ch <= 'z')
    || (ch >= 'A' && ch <= 'Z')
    || (ch >= '0' && ch <= '9')
    || ch === '_'
}

function hasNumericMatch(haystack: string, needle: string): boolean {
  if (needle.length === 0) return false
  let pos = haystack.indexOf(needle)
  while (pos >= 0) {
    const before = pos > 0 ? haystack.charAt(pos - 1) : undefined
    const after = pos + needle.length < haystack.length ? haystack.charAt(pos + needle.length) : undefined
    if (!isDigitOrDot(before) && !isDigitOrDot(after)) return true
    pos = haystack.indexOf(needle, pos + 1)
  }
  return false
}

function hasIdentifierMatch(haystack: string, needle: string): boolean {
  if (needle.length === 0) return false
  const allowHyphenBoundary = needle.includes('-')
  let pos = haystack.indexOf(needle)
  while (pos >= 0) {
    const before = pos > 0 ? haystack.charAt(pos - 1) : undefined
    const after = pos + needle.length < haystack.length ? haystack.charAt(pos + needle.length) : undefined
    const beforeBlocked = isIdentifierChar(before) || (allowHyphenBoundary && before === '-')
    const afterBlocked = isIdentifierChar(after) || (allowHyphenBoundary && after === '-')
    if (!beforeBlocked && !afterBlocked) return true
    pos = haystack.indexOf(needle, pos + 1)
  }
  return false
}

function canonicalNumberForms(rawNum: string): readonly string[] {
  const cleaned = stripDigitCommas(rawNum)
  const forms = new Set<string>([cleaned])
  if (cleaned.includes('.')) {
    const trimmedTrailing = cleaned.replace(/\.?0+$/u, '')
    if (trimmedTrailing.length > 0) forms.add(trimmedTrailing)
  }
  return [...forms]
}

const SCALE_MULTIPLIERS: Readonly<Record<string, number>> = {
  百: 100,
  千: 1_000,
  万: 10_000,
  亿: 100_000_000,
  k: 1_000,
  m: 1_000_000,
  b: 1_000_000_000,
}

function isTokenSupportedByEvidence(token: ExtractedSpanToken, evidence: PreparedEvidenceText): boolean {
  switch (token.kind) {
    case 'date': {
      const key = primaryDateKey(token.raw)
      return key !== undefined && evidence.canonicalDates.has(key)
    }
    case 'clause': {
      const compact = token.raw.replace(/\s+/gu, '').toLowerCase()
      let pos = evidence.compactLower.indexOf(compact)
      while (pos >= 0) {
        const after = pos + compact.length < evidence.compactLower.length
          ? evidence.compactLower.charAt(pos + compact.length)
          : undefined
        if (!isDigitOrDot(after)) return true
        pos = evidence.compactLower.indexOf(compact, pos + 1)
      }
      return false
    }
    case 'version': {
      const lowered = token.raw.toLowerCase()
      const core = lowered.startsWith('v') ? lowered.slice(1) : lowered
      for (const candidate of [`v${core}`, core]) {
        let pos = evidence.compactLower.indexOf(candidate)
        while (pos >= 0) {
          const before = pos > 0 ? evidence.compactLower.charAt(pos - 1) : undefined
          const after = pos + candidate.length < evidence.compactLower.length
            ? evidence.compactLower.charAt(pos + candidate.length)
            : undefined
          const beforeOk = !isDigitOrDot(before) && !(candidate === core && before === 'v')
          const afterOk = !isIdentifierChar(after) && after !== '.' && after !== '-'
          if (beforeOk && afterOk) return true
          pos = evidence.compactLower.indexOf(candidate, pos + 1)
        }
      }
      return false
    }
    case 'percent': {
      const compact = stripDigitCommas(token.raw).replace(/\s+/gu, '').replaceAll('％', '%')
      const numPart = compact.slice(0, -1)
      for (const form of canonicalNumberForms(numPart)) {
        const needle = `${form}%`
        let pos = evidence.compact.indexOf(needle)
        while (pos >= 0) {
          const before = pos > 0 ? evidence.compact.charAt(pos - 1) : undefined
          if (!isDigitOrDot(before)) return true
          pos = evidence.compact.indexOf(needle, pos + 1)
        }
      }
      return false
    }
    case 'money': {
      const compact = stripDigitCommas(token.raw).replace(/\s+/gu, '').replaceAll('￥', '¥').toLowerCase()
      if (evidence.compactLower.includes(compact)) return true
      const numMatch = /(\d+(?:\.\d+)?)/u.exec(compact)
      if (numMatch?.[1] === undefined) return false
      const numStr = numMatch[1]
      const afterNum = compact.slice(numMatch.index + numStr.length)
      const scaleChar = afterNum.charAt(0)
      const multiplier = SCALE_MULTIPLIERS[scaleChar]
      if (multiplier !== undefined) {
        for (const form of canonicalNumberForms(numStr)) {
          const scaledNeedle = `${form}${scaleChar}`
          let pos = evidence.compactLower.indexOf(scaledNeedle)
          while (pos >= 0) {
            const before = pos > 0 ? evidence.compactLower.charAt(pos - 1) : undefined
            if (!isDigitOrDot(before)) return true
            pos = evidence.compactLower.indexOf(scaledNeedle, pos + 1)
          }
        }
        const expanded = Number(numStr) * multiplier
        if (Number.isSafeInteger(expanded) && hasNumericMatch(evidence.noNumComma, String(expanded))) {
          return true
        }
        return false
      }
      return canonicalNumberForms(numStr).some(form => hasNumericMatch(evidence.noNumComma, form))
    }
    case 'code':
      return hasIdentifierMatch(evidence.raw, token.raw)
    case 'number': {
      const compact = stripDigitCommas(token.raw).replace(/\s+/gu, '')
      const numUnitMatch = /^(\d+(?:\.\d+)?)(.*)$/u.exec(compact)
      if (numUnitMatch?.[1] === undefined) return false
      const numPart = numUnitMatch[1]
      const unitPart = (numUnitMatch[2] ?? '').toLowerCase()
      if (unitPart.length > 0) {
        for (const form of canonicalNumberForms(numPart)) {
          const needle = `${form}${unitPart}`
          let pos = evidence.compactLower.indexOf(needle)
          while (pos >= 0) {
            const before = pos > 0 ? evidence.compactLower.charAt(pos - 1) : undefined
            const after = pos + needle.length < evidence.compactLower.length
              ? evidence.compactLower.charAt(pos + needle.length)
              : undefined
            if (!isDigitOrDot(before) && !isIdentifierChar(after)) return true
            pos = evidence.compactLower.indexOf(needle, pos + 1)
          }
        }
        return false
      }
      return canonicalNumberForms(numPart).some(form => hasNumericMatch(evidence.noNumComma, form))
    }
  }
}

function isLikelyCodeSpan(inner: string): boolean {
  if (/\s/u.test(inner)) return false
  if (/\.(?:pdf|docx|pptx|xlsx|csv|tsv|md|markdown|mdx|txt)$/iu.test(inner)) return false
  return /[_./:-]|\d/u.test(inner)
    || /[a-z][A-Z]/u.test(inner)
    || /^[A-Z]{3,}$/u.test(inner)
}

function extractAnswerSpanTokens(answerText: string): readonly ExtractedSpanToken[] {
  const occupied = new Uint8Array(answerText.length)
  for (const skipPattern of SKIP_CITATION_LOCATOR_PATTERNS) {
    skipPattern.lastIndex = 0
    for (const match of answerText.matchAll(skipPattern)) {
      const start = match.index
      markOccupied(occupied, start, start + match[0].length)
    }
  }

  const found: Array<{ readonly index: number; readonly token: ExtractedSpanToken }> = []
  const collectPattern = (pattern: RegExp, kind: SpanTokenKind): void => {
    pattern.lastIndex = 0
    for (const match of answerText.matchAll(pattern)) {
      const start = match.index
      const trimmed = match[0].trim()
      const raw = kind === 'code' ? trimmed.replace(/[.,;:]+$/u, '') : trimmed
      const end = start + (kind === 'code' ? raw.length : match[0].length)
      if (raw.length === 0 || !isRangeFree(occupied, start, end)) continue
      markOccupied(occupied, start, end)
      found.push({ index: start, token: { raw, kind } })
    }
  }

  collectPattern(DATE_ISO_PATTERN, 'date')
  collectPattern(DATE_CN_PATTERN, 'date')
  collectPattern(CLAUSE_CN_PATTERN, 'clause')
  collectPattern(CLAUSE_EN_PATTERN, 'clause')
  collectPattern(VERSION_PATTERN, 'version')
  collectPattern(MONEY_PREFIX_PATTERN, 'money')
  collectPattern(MONEY_SUFFIX_PATTERN, 'money')
  collectPattern(PERCENT_PATTERN, 'percent')

  BACKTICK_SPAN_PATTERN.lastIndex = 0
  for (const match of answerText.matchAll(BACKTICK_SPAN_PATTERN)) {
    const start = match.index
    const end = start + match[0].length
    if (!isRangeFree(occupied, start, end)) continue
    const inner = (match[1] ?? '').trim().replace(/\(\)$/u, '')
    if (inner.length > 0 && isLikelyCodeSpan(inner)) {
      markOccupied(occupied, start, end)
      found.push({ index: start, token: { raw: inner, kind: 'code' } })
    }
  }

  collectPattern(CODE_HYPHEN_ID_PATTERN, 'code')
  collectPattern(CODE_SCREAMING_SNAKE_PATTERN, 'code')
  collectPattern(CODE_SNAKE_PATTERN, 'code')
  collectPattern(CODE_CAMEL_PATTERN, 'code')
  collectPattern(NUMBER_PATTERN, 'number')

  found.sort((a, b) => a.index - b.index)

  const seen = new Set<string>()
  const deduped: ExtractedSpanToken[] = []
  for (const { token } of found) {
    const key = `${token.kind}\0${token.raw}`
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(token)
  }
  return deduped
}

/**
 * Deterministically verify that critical numeric values (percentages, dates, versions, monetary amounts, numbers)
 * and code/clause identifiers appearing in an answer are supported by at least one retrieved evidence passage.
 * Runs in milliseconds with zero LLM calls or external dependencies.
 * @param answerText - Candidate answer text to inspect for grounded facts.
 * @param evidenceTexts - Retrieved source evidence passages to verify against.
 * @returns Grounding verification flag along with matched and unsupported distinct tokens.
 */
export function verifyCitationSpans(
  answerText: string,
  evidenceTexts: readonly string[],
): CitationSpanCheckResult {
  const tokens = extractAnswerSpanTokens(answerText)
  if (tokens.length === 0) {
    return { verified: true, matchedTokens: [], unsupportedTokens: [] }
  }

  const prepared: PreparedEvidenceText[] = evidenceTexts.map((raw) => {
    const noNumComma = stripDigitCommas(raw)
    const compact = noNumComma.replace(/\s+/gu, '').replaceAll('％', '%').replaceAll('￥', '¥')
    const canonicalDates = new Set<string>()
    addCanonicalDateKeys(raw, canonicalDates)
    return {
      raw,
      noNumComma,
      compact,
      compactLower: compact.toLowerCase(),
      canonicalDates,
    }
  })

  const matchedTokens: string[] = []
  const unsupportedTokens: string[] = []
  for (const token of tokens) {
    const supported = prepared.some(item => isTokenSupportedByEvidence(token, item))
    if (supported) {
      matchedTokens.push(token.raw)
    } else {
      unsupportedTokens.push(token.raw)
    }
  }

  return {
    verified: unsupportedTokens.length === 0,
    matchedTokens,
    unsupportedTokens,
  }
}
