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

const PRIMARY_CITATION_LEAD_CHARS = 220
const PRIMARY_CITATION_TAIL_CHARS = 280
const MAX_PRIMARY_CITATION_CHARS = 1_100
const SUPPORT_CITATION_LEAD_CHARS = 140
const SUPPORT_CITATION_TAIL_CHARS = 180
const MAX_SUPPORT_CITATION_CHARS = 640

function computeMinimalCitationWindow(
  content: string,
  anchor: number,
  needleLength: number,
  isSupporting: boolean,
): { readonly start: number; readonly end: number } {
  const lead = isSupporting ? SUPPORT_CITATION_LEAD_CHARS : PRIMARY_CITATION_LEAD_CHARS
  const tail = isSupporting ? SUPPORT_CITATION_TAIL_CHARS : PRIMARY_CITATION_TAIL_CHARS
  const maxChars = isSupporting ? MAX_SUPPORT_CITATION_CHARS : MAX_PRIMARY_CITATION_CHARS
  const needleEnd = Math.min(content.length, anchor + needleLength)

  let start = Math.max(0, anchor - lead)
  if (start > 0) {
    const snapSearchLimit = Math.min(anchor, start + 64)
    for (let idx = start; idx < snapSearchLimit; idx += 1) {
      const ch = content.charAt(idx)
      if ('\n。！？!?；;'.includes(ch) || (ch === '.' && idx + 1 < anchor && /\s/u.test(content.charAt(idx + 1)))) {
        const candidate = idx + 1
        if (candidate <= anchor && needleEnd - candidate <= maxChars) {
          start = candidate
          while (start < anchor && /[ \t]/u.test(content.charAt(start))) start += 1
          break
        }
      }
    }
  }
  if (start > 0 && /[\uDC00-\uDFFF]/u.test(content.charAt(start))) start -= 1

  const desiredEnd = Math.min(content.length, Math.max(needleEnd, needleEnd + tail))
  let end = Math.min(desiredEnd, start + maxChars)
  if (end < content.length) {
    const snapForwardLimit = Math.min(content.length, start + maxChars, end + 64)
    let snapped = false
    for (let idx = end; idx < snapForwardLimit; idx += 1) {
      const ch = content.charAt(idx)
      if ('\n。！？!?；;'.includes(ch) || (ch === '.' && (idx + 1 >= content.length || /\s/u.test(content.charAt(idx + 1))))) {
        end = ch === '\n' ? idx : idx + 1
        snapped = true
        break
      }
    }
    if (!snapped) {
      const snapBackMin = Math.max(needleEnd, end - 48)
      for (let idx = end - 1; idx >= snapBackMin; idx -= 1) {
        const ch = content.charAt(idx)
        if ('\n。！？!?；;'.includes(ch) || (ch === '.' && idx + 1 < content.length && /\s/u.test(content.charAt(idx + 1)))) {
          end = ch === '\n' ? idx : idx + 1
          break
        }
      }
    }
  }
  if (end < content.length && /[\uDC00-\uDFFF]/u.test(content.charAt(end))) {
    end = Math.max(needleEnd, end - 1)
  }
  if (end < needleEnd) end = needleEnd
  return { start, end }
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
      const isSupportingHit = supporting.has(hit)
      const { start, end } = computeMinimalCitationWindow(source.content, anchor, needle.length, isSupportingHit)
      const destination = isSupportingHit ? nearby : checked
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
  readonly start: number
  readonly end: number
}

interface ParsedMoneyAmount {
  readonly currency: string
  readonly scaledValue: number
}

interface PreparedEvidenceText {
  readonly raw: string
  readonly noNumComma: string
  readonly compact: string
  readonly compactLower: string
  readonly canonicalDates: ReadonlySet<string>
  readonly moneyAmounts: readonly ParsedMoneyAmount[]
}

interface TextSentenceSpan {
  readonly start: number
  readonly end: number
  readonly text: string
}

interface ContextTerm {
  readonly term: string
  readonly strong: boolean
}

interface PreparedEvidenceSentence {
  readonly strictPrepared: PreparedEvidenceText
  readonly contextTerms: ReadonlySet<string>
  readonly strongContextTerms: ReadonlySet<string>
}

const SKIP_CITATION_LOCATOR_PATTERNS: readonly RegExp[] = [
  /第\s*\d+(?:\s*[-~—至]\s*\d+)?\s*[页行]/gu,
  /(?<![a-z0-9_])(?:pages?|pp?\.|lines?|slides?)\s*\d+(?:\s*[-–~]\s*\d+)?(?![a-z0-9_])/giu,
  /(?:^|\n)[ \t]*\d{1,3}[.)、][ \t]+/gu,
  /(?<![a-z0-9_./-])[a-z0-9_./-]+\.(?:pdf|docx|pptx|xlsx|csv|tsv|md|markdown|mdx|txt)(?![a-z0-9_])/giu,
]

const DATE_ISO_PATTERN = /(?<![0-9A-Za-z.])(19\d{2}|20\d{2})([-/.])(0?[1-9]|1[0-2])\2(0?[1-9]|[12]\d|3[01])(?![0-9A-Za-z.])/gu
const DATE_CN_PATTERN = new RegExp(
  '(?<![0-9])(?:'
  + '(19\\d{2}|20\\d{2})\\s*年\\s*(0?[1-9]|1[0-2])\\s*月(?:\\s*(0?[1-9]|[12]\\d|3[01])\\s*[日号])?'
  + '|(0?[1-9]|1[0-2])\\s*月\\s*(0?[1-9]|[12]\\d|3[01])\\s*[日号]'
  + '|(19\\d{2}|20\\d{2})\\s*年'
  + ')',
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
const MONEY_CN_SCALE_PATTERN = '(?:万亿|千亿|百亿|十亿|千万|百万|十万|[万亿千百])'
const MONEY_PREFIX_PATTERN = new RegExp(
  '(?:'
  + '(?<![A-Za-z])(?:(?:HKD?|USD?|NTD?|CAD?|AUD?|SGD?|NZD?)\\$|(?:CNY?|RMB|JPY?)[¥￥]|USD|CNY|RMB|EUR|GBP|HKD|JPY|TWD|CAD|AUD|SGD|NZD)[ \\t]*'
  + '|(?<![A-Za-z])[¥￥$€£][ \\t]*'
  + ')'
  + `\\d+(?:,\\d{3})*(?:\\.\\d+)?(?:[ \\t]*(?:${MONEY_CN_SCALE_PATTERN}|(?<![A-Za-z])[kKmMbB](?![A-Za-z])))?`,
  'gu',
)
const MONEY_SUFFIX_PATTERN = new RegExp(
  `(?<![0-9.])\\d+(?:,\\d{3})*(?:\\.\\d+)?\\s*(?:${MONEY_CN_SCALE_PATTERN}\\s*)?(?:新台币|台币|人民币|美元|美金|欧元|英镑|港元|港币|日元|加元|加币|澳元|澳币|新元|新币|纽元|元)`,
  'gu',
)
const PERCENT_PATTERN = /(?<![0-9.])\d+(?:,\d{3})*(?:\.\d+)?\s*[%％]/gu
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
  '(?<![A-Za-z0-9_.])\\d+(?:,\\d{3})*(?:\\.\\d+)?'
  + '(?:\\s*(?:ms|Hz|kHz|MHz|GHz|KB|MB|GB|TB|KiB|MiB|GiB|px|km|cm|mm|kg|mg|℃|°C))?'
  + '(?![A-Za-z0-9_.])',
  'gu',
)
const DIGIT_GROUP_COMMA_PATTERN = /(?<=\d),(?=\d{3}(?!\d))/gu

function stripDigitCommas(text: string): string {
  return text.replace(DIGIT_GROUP_COMMA_PATTERN, '')
}

function isoDatePrimaryKey(match: RegExpMatchArray): string | undefined {
  if (match[1] === undefined || match[3] === undefined || match[4] === undefined) return undefined
  const year = Number(match[1])
  const month = Number(match[3])
  const day = Number(match[4])
  return Number.isSafeInteger(year) && Number.isSafeInteger(month) && Number.isSafeInteger(day)
    ? `ymd:${year}-${month}-${day}`
    : undefined
}

function cnDatePrimaryKey(match: RegExpMatchArray): string | undefined {
  if (match[1] !== undefined && match[2] !== undefined) {
    const year = Number(match[1])
    const month = Number(match[2])
    return match[3] !== undefined
      ? `ymd:${year}-${month}-${Number(match[3])}`
      : `ym:${year}-${month}`
  }
  if (match[4] !== undefined && match[5] !== undefined) {
    return `md:${Number(match[4])}-${Number(match[5])}`
  }
  if (match[6] !== undefined) {
    return `y:${Number(match[6])}`
  }
  return undefined
}

function primaryDateKey(token: string): string | undefined {
  DATE_ISO_PATTERN.lastIndex = 0
  const iso = DATE_ISO_PATTERN.exec(token)
  if (iso !== null) {
    const key = isoDatePrimaryKey(iso)
    if (key !== undefined) return key
  }
  DATE_CN_PATTERN.lastIndex = 0
  const cn = DATE_CN_PATTERN.exec(token)
  return cn === null ? undefined : cnDatePrimaryKey(cn)
}

function expandCanonicalDateSubKeys(primaryKey: string): readonly string[] {
  if (primaryKey.startsWith('ymd:')) {
    const [year, month, day] = primaryKey.slice(4).split('-')
    if (year !== undefined && month !== undefined && day !== undefined) {
      return [`ym:${year}-${month}`, `md:${month}-${day}`, `y:${year}`]
    }
  } else if (primaryKey.startsWith('ym:')) {
    const [year] = primaryKey.slice(3).split('-')
    if (year !== undefined) {
      return [`y:${year}`]
    }
  }
  return []
}

function addCanonicalDateKeys(text: string, target: Set<string>): void {
  const addWithSubKeys = (key: string | undefined): void => {
    if (key === undefined) return
    target.add(key)
    for (const subKey of expandCanonicalDateSubKeys(key)) {
      target.add(subKey)
    }
  }
  DATE_ISO_PATTERN.lastIndex = 0
  for (const match of text.matchAll(DATE_ISO_PATTERN)) {
    addWithSubKeys(isoDatePrimaryKey(match))
  }
  DATE_CN_PATTERN.lastIndex = 0
  for (const match of text.matchAll(DATE_CN_PATTERN)) {
    addWithSubKeys(cnDatePrimaryKey(match))
  }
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

const SCALE_EXPONENTS: ReadonlyArray<readonly [string, number]> = [
  ['万亿', 12],
  ['千亿', 11],
  ['百亿', 10],
  ['十亿', 9],
  ['千万', 7],
  ['百万', 6],
  ['十万', 5],
  ['亿', 8],
  ['万', 4],
  ['千', 3],
  ['百', 2],
  ['k', 3],
  ['m', 6],
  ['b', 9],
]

function resolveScaleExponent(afterNum: string): number {
  for (const [prefix, exponent] of SCALE_EXPONENTS) {
    if (afterNum.startsWith(prefix)) return exponent
  }
  return 0
}

function detectMoneyCurrency(text: string): string | undefined {
  if (text.includes('hk$') || text.includes('hkd') || text.includes('港元') || text.includes('港币')) return 'hkd'
  if (text.includes('nt$') || text.includes('ntd') || text.includes('twd') || text.includes('新台币') || text.includes('台币')) return 'twd'
  if (text.includes('ca$') || text.includes('cad') || text.includes('加元') || text.includes('加币')) return 'cad'
  if (text.includes('au$') || text.includes('aud') || text.includes('澳元') || text.includes('澳币')) return 'aud'
  if (text.includes('sg$') || text.includes('sgd') || text.includes('新元') || text.includes('新币')) return 'sgd'
  if (text.includes('nz$') || text.includes('nzd') || text.includes('纽元')) return 'nzd'
  if (text.includes('jp¥') || text.includes('jpy') || text.includes('日元')) return 'jpy'
  if (text.includes('cn¥') || text.includes('cny') || text.includes('rmb') || text.includes('人民币')) return 'cny'
  if (text.includes('us$') || text.includes('usd') || text.includes('美元') || text.includes('美金') || text.includes('$')) return 'usd'
  if (text.includes('欧元') || text.includes('eur') || text.includes('€')) return 'eur'
  if (text.includes('英镑') || text.includes('gbp') || text.includes('£')) return 'gbp'
  if (text.includes('¥') || text.includes('元')) return 'cny'
  return undefined
}

function parseMoneyAmount(raw: string): ParsedMoneyAmount | undefined {
  const compact = stripDigitCommas(raw).replace(/\s+/gu, '').replaceAll('￥', '¥').toLowerCase()
  const currency = detectMoneyCurrency(compact)
  if (currency === undefined) return undefined
  const numMatch = /(\d+(?:\.\d+)?)/u.exec(compact)
  if (numMatch?.[1] === undefined) return undefined
  const afterNum = compact.slice(numMatch.index + numMatch[1].length)
  const exponent = resolveScaleExponent(afterNum)
  const scaledValue = Number(`${numMatch[1]}e${String(exponent)}`)
  return Number.isFinite(scaledValue) ? { currency, scaledValue } : undefined
}

function extractEvidenceMoneyAmounts(raw: string): readonly ParsedMoneyAmount[] {
  const occupied = new Uint8Array(raw.length)
  const results: ParsedMoneyAmount[] = []
  for (const pattern of [MONEY_PREFIX_PATTERN, MONEY_SUFFIX_PATTERN]) {
    pattern.lastIndex = 0
    for (const match of raw.matchAll(pattern)) {
      const start = match.index
      const end = start + match[0].length
      if (!isRangeFree(occupied, start, end)) continue
      const parsed = parseMoneyAmount(match[0])
      if (parsed !== undefined) {
        markOccupied(occupied, start, end)
        results.push(parsed)
      }
    }
  }
  return results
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
      const haystack = evidence.raw.toLowerCase()
      for (const candidate of [`v${core}`, core]) {
        let pos = haystack.indexOf(candidate)
        while (pos >= 0) {
          const before = pos > 0 ? haystack.charAt(pos - 1) : undefined
          const after = pos + candidate.length < haystack.length
            ? haystack.charAt(pos + candidate.length)
            : undefined
          const beforeOk = !isIdentifierChar(before) && before !== '.'
          const afterOk = !isIdentifierChar(after) && after !== '.' && after !== '-'
          if (beforeOk && afterOk) return true
          pos = haystack.indexOf(candidate, pos + 1)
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
      const parsed = parseMoneyAmount(token.raw)
      if (parsed !== undefined) {
        return evidence.moneyAmounts.some(
          ev => ev.currency === parsed.currency && Math.abs(ev.scaledValue - parsed.scaledValue) <= 1e-6,
        )
      }
      const compact = stripDigitCommas(token.raw).replace(/\s+/gu, '').replaceAll('￥', '¥').toLowerCase()
      return evidence.compactLower.includes(compact)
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
        const lowerHaystack = evidence.noNumComma.toLowerCase()
        for (const form of canonicalNumberForms(numPart)) {
          let pos = lowerHaystack.indexOf(form)
          while (pos >= 0) {
            const before = pos > 0 ? lowerHaystack.charAt(pos - 1) : undefined
            if (!isDigitOrDot(before)) {
              let unitStart = pos + form.length
              while (unitStart < lowerHaystack.length && /\s/u.test(lowerHaystack.charAt(unitStart))) {
                unitStart += 1
              }
              if (lowerHaystack.startsWith(unitPart, unitStart)) {
                const afterIdx = unitStart + unitPart.length
                const after = afterIdx < lowerHaystack.length ? lowerHaystack.charAt(afterIdx) : undefined
                if (!isIdentifierChar(after)) return true
              }
            }
            pos = lowerHaystack.indexOf(form, pos + 1)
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

function prepareEvidenceText(raw: string): PreparedEvidenceText {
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
    moneyAmounts: extractEvidenceMoneyAmounts(raw),
  }
}

const CONTEXT_EN_STOPWORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'shall', 'should',
  'can', 'could', 'may', 'might', 'must', 'of', 'in', 'on', 'at', 'to', 'from',
  'by', 'for', 'with', 'under', 'above', 'below', 'over', 'into', 'onto', 'as',
  'per', 'via', 'and', 'or', 'but', 'nor', 'if', 'then', 'than', 'not', 'no',
  'it', 'its', 'this', 'that', 'these', 'those', 'they', 'their', 'them', 'we',
  'our', 'you', 'your', 'he', 'his', 'she', 'her', 'which', 'who', 'what',
  'where', 'when', 'why', 'how', 'such', 'each', 'every', 'any', 'all', 'both',
  'according', 'based', 'says', 'state', 'states', 'note', 'notes', 'show', 'shows',
  'while', 'whereas', 'however', 'additionally', 'furthermore', 'total',
  'during', 'before', 'after', 'only', 'also', 'even', 'non', 'between', 'within',
])

const CONTEXT_HAN_STOPCHARS = new Set(Array.from(
  '的了是在为与和及或也就都把被对于中有可能将会自起按由每非共约即较则若如且并而但虽因故从向到至给让得着过地吗呢吧啊',
))

const CONTEXT_HAN_SKIP_WORDS = new Set([
  '根据', '对应', '对于', '触发', '检查', '参见', '详见', '显示', '表明', '说明', '称为',
  '规定', '如下', '以下', '其中', '如果', '但是', '不过', '此外', '另外', '同时', '然而',
  '以及', '因此', '所以', '由于', '因为', '按照', '依据', '针对', '基于', '用于', '属于',
  '关于', '至于', '作为', '成为', '转为', '改为', '设为', '降至', '升至', '达到', '提到',
  '指出', '包括', '涵盖', '涉及', '调用', '完成', '校验', '约为', '高达', '超过', '不超过', '不低于',
])
const CONTEXT_HAN_SKIP_PATTERN = new RegExp([...CONTEXT_HAN_SKIP_WORDS].sort((a, b) => b.length - a.length).join('|'), 'gu')

const ANAPHORIC_SENTENCE_START_RE = /^(?:其|该|此|上述|它|其中|这里|it\b|its\b|this\b|that\b|they\b|their\b|such\b)/iu
const MD_HEADING_LINE_RE = /^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/u
const GFM_DELIM_LINE_RE = /^\|?[\s:]*-{3,}[\s:]*(?:\|[\s:]*-{3,}[\s:]*)+\|?$/u
const ASCII_CONTEXT_WORD_RE = /[A-Za-z][A-Za-z0-9_-]*/gu
const HAN_CONTEXT_RUN_RE = /[\p{Script_Extensions=Han}]+/gu
const CLAUSE_SPLIT_RE = /[,，]|\s+(?:and|or|while|whereas)\s+|(?:以及|同时|且)/giu

function splitTextIntoSentences(text: string): TextSentenceSpan[] {
  const spans: TextSentenceSpan[] = []
  let start = 0
  const pushSpan = (end: number): void => {
    const raw = text.slice(start, end)
    const trimmed = raw.trim()
    if (trimmed.length > 0) {
      const lead = raw.length - raw.trimStart().length
      const trail = raw.length - raw.trimEnd().length
      spans.push({
        start: start + lead,
        end: end - trail,
        text: trimmed,
      })
    }
    start = end + 1
  }

  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i)
    if (ch === '\n' || ch === '\r' || '。！？!?；;'.includes(ch)) {
      pushSpan(i)
      if (ch === '\r' && text.charAt(i + 1) === '\n') {
        i += 1
        start = i + 1
      }
      continue
    }
    if (ch === '.') {
      const prev = i > 0 ? text.charAt(i - 1) : ''
      const next = i + 1 < text.length ? text.charAt(i + 1) : ''
      const prevDigit = prev >= '0' && prev <= '9'
      const nextDigit = next >= '0' && next <= '9'
      const atBoundary = next === '' || /\s/u.test(next)
      if (atBoundary && !(prevDigit && nextDigit)) {
        pushSpan(i + 1)
      }
    }
  }
  if (start < text.length) {
    pushSpan(text.length)
  }
  return spans
}

function maskRangesWithSpaces(source: string, ranges: ReadonlyArray<readonly [number, number]>): string {
  if (ranges.length === 0) return source
  const chars = Array.from(source)
  for (const [rawStart, rawEnd] of ranges) {
    const s = Math.max(0, rawStart)
    const e = Math.min(source.length, rawEnd)
    for (let i = s; i < e; i += 1) {
      chars[i] = ' '
    }
  }
  return chars.join('')
}

type AnchorTokenKind = 'date' | 'clause' | 'version' | 'code'

interface ContextAnalysis {
  readonly terms: readonly ContextTerm[]
  readonly lexicalTerms: readonly ContextTerm[]
  readonly entityStrongTerms: ReadonlySet<string>
  readonly anchorsByKind: Readonly<Record<AnchorTokenKind, ReadonlySet<string>>>
  readonly hasMeasuredValue: boolean
  readonly tokens: readonly ExtractedSpanToken[]
}

const ANCHOR_TOKEN_KINDS: readonly AnchorTokenKind[] = ['date', 'clause', 'version', 'code']

const PLAIN_CODE_ANCHOR_PATTERNS: readonly RegExp[] = [
  /^[A-Za-z]{2,16}(?:[-/][A-Za-z0-9]{1,16}){0,4}[-/]\d[A-Za-z0-9.-]{0,24}$/u,
  /^[A-Z]{1,4}-\d{2,12}[A-Za-z0-9.-]{0,24}$/u,
  /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/u,
  /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/u,
  /^(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*)$/u,
  /^[A-Z]{3,}$/u,
]

function isAnchorTokenKind(kind: SpanTokenKind): kind is AnchorTokenKind {
  return kind === 'date' || kind === 'clause' || kind === 'version' || kind === 'code'
}

function isMeasuredValueKind(kind: SpanTokenKind): boolean {
  return kind === 'money' || kind === 'percent' || kind === 'number'
}

function canonicalAnchorTerm(token: ExtractedSpanToken): string | undefined {
  switch (token.kind) {
    case 'date': {
      const key = primaryDateKey(token.raw)
      return key === undefined ? undefined : `\u001fdate:${key}`
    }
    case 'clause':
      return `\u001fclause:${token.raw.replace(/\s+/gu, '').toLowerCase()}`
    case 'version': {
      const lowered = token.raw.toLowerCase()
      const core = lowered.startsWith('v') ? lowered.slice(1) : lowered
      return `\u001fver:${core}`
    }
    case 'code':
      return PLAIN_CODE_ANCHOR_PATTERNS.some(pattern => pattern.test(token.raw))
        ? token.raw.toLowerCase()
        : undefined
    case 'money':
    case 'percent':
    case 'number':
      return undefined
  }
}

function analyzeContextTerms(
  rawSlice: string,
  options?: {
    readonly extraExclude?: readonly [number, number]
    readonly includeDateSubKeys?: boolean
  },
): ContextAnalysis {
  const extraExclude = options?.extraExclude
  const includeDateSubKeys = options?.includeDateSubKeys === true
  const tokens = extractAnswerSpanTokens(rawSlice)
  const maskRanges: Array<readonly [number, number]> = []

  for (const skipPattern of SKIP_CITATION_LOCATOR_PATTERNS) {
    skipPattern.lastIndex = 0
    for (const match of rawSlice.matchAll(skipPattern)) {
      maskRanges.push([match.index, match.index + match[0].length])
    }
  }

  const seen = new Map<string, boolean>()
  const lexicalSeen = new Map<string, boolean>()
  const entityStrongTerms = new Set<string>()
  const anchorsByKind: Record<AnchorTokenKind, Set<string>> = {
    date: new Set(),
    clause: new Set(),
    version: new Set(),
    code: new Set(),
  }
  const addTerm = (target: Map<string, boolean>, term: string, strong: boolean): void => {
    const prev = target.get(term)
    if (prev === undefined || (strong && !prev)) {
      target.set(term, strong)
    }
  }

  let hasMeasuredValue = false
  for (const token of tokens) {
    const overlapsExclude = extraExclude !== undefined
      && token.start < extraExclude[1]
      && token.end > extraExclude[0]
    if (isMeasuredValueKind(token.kind)) {
      maskRanges.push([token.start, token.end])
      if (!overlapsExclude) hasMeasuredValue = true
      continue
    }
    if (isAnchorTokenKind(token.kind)) {
      const anchorTerm = canonicalAnchorTerm(token)
      if (anchorTerm === undefined) continue
      maskRanges.push([token.start, token.end])
      if (overlapsExclude) continue
      addTerm(seen, anchorTerm, true)
      anchorsByKind[token.kind].add(anchorTerm)
      if (token.kind === 'code') entityStrongTerms.add(anchorTerm)
      if (token.kind === 'date' && includeDateSubKeys) {
        const key = primaryDateKey(token.raw)
        if (key !== undefined) {
          for (const subKey of expandCanonicalDateSubKeys(key)) {
            addTerm(seen, `\u001fdate:${subKey}`, false)
          }
        }
      }
    }
  }

  if (extraExclude !== undefined) maskRanges.push(extraExclude)
  const masked = maskRangesWithSpaces(rawSlice, maskRanges)

  const addLexicalTerm = (term: string, strong: boolean): void => {
    addTerm(seen, term, strong)
    addTerm(lexicalSeen, term, strong)
    if (strong) entityStrongTerms.add(term)
  }

  ASCII_CONTEXT_WORD_RE.lastIndex = 0
  for (const match of masked.matchAll(ASCII_CONTEXT_WORD_RE)) {
    const rawWord = match[0]
    if (rawWord.length === 1) {
      if (rawWord >= 'A' && rawWord <= 'Z') {
        addLexicalTerm(rawWord.toLowerCase(), true)
      }
      continue
    }
    const lower = rawWord.toLowerCase()
    if (CONTEXT_EN_STOPWORDS.has(lower)) continue
    const strong = /[A-Z]/u.test(rawWord) || /[_-]|\d/u.test(rawWord)
    addLexicalTerm(lower, strong)
  }

  HAN_CONTEXT_RUN_RE.lastIndex = 0
  for (const match of masked.matchAll(HAN_CONTEXT_RUN_RE)) {
    const strippedRun = match[0].replace(CONTEXT_HAN_SKIP_PATTERN, ' ')
    for (const piece of strippedRun.split(' ')) {
      if (piece.length === 0) continue
      const chars = Array.from(piece)
      const standaloneSingleRun = match[0].length === 1 && chars.length === 1
      let segment: string[] = []
      const flushSegment = (): void => {
        if (segment.length === 1 && standaloneSingleRun) {
          const ch = segment[0]
          if (ch !== undefined && !'元页条款项年月日号时分秒次个名位倍折'.includes(ch)) {
            addLexicalTerm(ch, false)
          }
        } else if (segment.length >= 2) {
          const full = segment.join('')
          if (!CONTEXT_HAN_SKIP_WORDS.has(full)) {
            for (let i = 0; i + 1 < segment.length; i += 1) {
              const bg = `${segment[i] ?? ''}${segment[i + 1] ?? ''}`
              if (!CONTEXT_HAN_SKIP_WORDS.has(bg)) {
                addLexicalTerm(bg, false)
              }
            }
          }
        }
        segment = []
      }
      for (const ch of chars) {
        if (CONTEXT_HAN_STOPCHARS.has(ch)) {
          flushSegment()
        } else {
          segment.push(ch)
        }
      }
      flushSegment()
    }
  }

  return {
    terms: [...seen.entries()].map(([term, strong]) => ({ term, strong })),
    lexicalTerms: [...lexicalSeen.entries()].map(([term, strong]) => ({ term, strong })),
    entityStrongTerms,
    anchorsByKind,
    hasMeasuredValue,
    tokens,
  }
}

function isBareAnchorFragment(analysis: ContextAnalysis): boolean {
  return analysis.tokens.length === 1
    && !analysis.hasMeasuredValue
    && analysis.lexicalTerms.length === 0
    && analysis.tokens[0] !== undefined
    && isAnchorTokenKind(analysis.tokens[0].kind)
}

function areKeySetsDistinct(sets: ReadonlyArray<ReadonlySet<string>>): boolean {
  const first = sets[0]
  if (first === undefined) return false
  const firstKey = [...first].sort().join('\0')
  return sets.some(set => [...set].sort().join('\0') !== firstKey)
}

function shouldSplitEvidenceSubClauses(subClauses: readonly string[]): boolean {
  if (subClauses.length < 2) return false
  const analyses = subClauses.map(clause => analyzeContextTerms(clause))

  if (analyses.every(item => item.entityStrongTerms.size > 0)) {
    if (areKeySetsDistinct(analyses.map(item => item.entityStrongTerms))) {
      return true
    }
  }

  for (const kind of ANCHOR_TOKEN_KINDS) {
    const allSubstantiveWithKind = analyses.every(
      item => item.anchorsByKind[kind].size > 0 && !isBareAnchorFragment(item),
    )
    if (allSubstantiveWithKind && areKeySetsDistinct(analyses.map(item => item.anchorsByKind[kind]))) {
      return true
    }
    const valueBoundWithKind = analyses.filter(
      item => item.anchorsByKind[kind].size > 0 && item.hasMeasuredValue,
    )
    if (
      valueBoundWithKind.length >= 2
      && areKeySetsDistinct(valueBoundWithKind.map(item => item.anchorsByKind[kind]))
    ) {
      return true
    }
  }

  const clauseTokenKinds = analyses.map(item => new Set(item.tokens.map(token => token.kind)))
  const firstKinds = clauseTokenKinds[0]
  const allSingleSameKind = firstKinds !== undefined
    && firstKinds.size === 1
    && clauseTokenKinds.every(set => set.size === 1 && [...set][0] === [...firstKinds][0])
  if (allSingleSameKind) {
    const termSets = analyses.map(item => new Set(item.terms.map(term => term.term)))
    if (termSets.every(set => set.size > 0) && areKeySetsDistinct(termSets)) {
      return true
    }
  }

  const termSets = analyses.map(item => new Set(item.terms.map(term => term.term)))
  for (let a = 0; a < termSets.length; a += 1) {
    const setA = termSets[a]
    if (setA === undefined || setA.size === 0) continue
    for (let b = a + 1; b < termSets.length; b += 1) {
      const setB = termSets[b]
      if (setB === undefined || setB.size === 0) continue
      let shared = false
      let diffA = false
      for (const term of setA) {
        if (setB.has(term)) shared = true
        else diffA = true
      }
      let diffB = false
      for (const term of setB) {
        if (!setA.has(term)) {
          diffB = true
          break
        }
      }
      if (shared && diffA && diffB) return true
    }
  }

  return false
}

function buildPreparedEvidenceSentences(evidenceTexts: readonly string[]): {
  readonly sentences: readonly PreparedEvidenceSentence[]
  readonly allTerms: ReadonlySet<string>
} {
  const sentences: PreparedEvidenceSentence[] = []
  const allTerms = new Set<string>()

  for (const raw of evidenceTexts) {
    const rawSentences = splitTextIntoSentences(raw)
    const headingStack: Array<{ readonly level: number; readonly title: string }> = []
    let activeTableHeader: string | undefined

    for (let i = 0; i < rawSentences.length; i += 1) {
      const span = rawSentences[i]
      if (span === undefined) continue
      const headingMatch = MD_HEADING_LINE_RE.exec(span.text)
      if (headingMatch?.[1] !== undefined) {
        const level = headingMatch[1].length
        const title = (headingMatch[2] ?? '').trim()
        while ((headingStack.at(-1)?.level ?? 0) >= level) headingStack.pop()
        if (title.length > 0) headingStack.push({ level, title })
        activeTableHeader = undefined
      }
      const nextText = rawSentences[i + 1]?.text
      if (span.text.includes('|') && nextText !== undefined && GFM_DELIM_LINE_RE.test(nextText)) {
        activeTableHeader = span.text
      } else if (!span.text.includes('|') && !GFM_DELIM_LINE_RE.test(span.text)) {
        activeTableHeader = undefined
      }

      const sharedContextParts: string[] = []
      for (const h of headingStack) sharedContextParts.push(h.title)
      if (activeTableHeader !== undefined && activeTableHeader !== span.text) {
        sharedContextParts.push(activeTableHeader)
      }
      if (i > 0 && ANAPHORIC_SENTENCE_START_RE.test(span.text)) {
        const prev = rawSentences[i - 1]
        if (prev !== undefined) sharedContextParts.push(prev.text)
      }

      const spanTokens = extractAnswerSpanTokens(span.text)
      const subClauses: string[] = []
      if (spanTokens.length >= 2) {
        CLAUSE_SPLIT_RE.lastIndex = 0
        let lastCut = 0
        for (const m of span.text.matchAll(CLAUSE_SPLIT_RE)) {
          const splitAt = m.index
          const splitAfter = splitAt + m[0].length
          if (spanTokens.some(t => t.start < splitAfter && t.end > splitAt)) continue
          const hasLeft = spanTokens.some(t => t.start >= lastCut && t.end <= splitAt)
          const hasRight = spanTokens.some(t => t.start >= splitAfter)
          if (hasLeft && hasRight) {
            const left = span.text.slice(lastCut, splitAt).trim()
            if (left.length === 0 || isBareAnchorFragment(analyzeContextTerms(left))) continue
            subClauses.push(left)
            lastCut = splitAfter
          }
        }
        if (lastCut > 0) {
          const tail = span.text.slice(lastCut).trim()
          if (tail.length > 0) subClauses.push(tail)
        }
      }

      const splitIntoClauses = shouldSplitEvidenceSubClauses(subClauses)
      const targets = splitIntoClauses ? subClauses : [span.text]
      for (const unitText of targets) {
        const { terms } = analyzeContextTerms([unitText, ...sharedContextParts].join('\n'), {
          includeDateSubKeys: true,
        })
        const contextTerms = new Set<string>()
        const strongContextTerms = new Set<string>()
        for (const item of terms) {
          contextTerms.add(item.term)
          allTerms.add(item.term)
          if (item.strong) strongContextTerms.add(item.term)
        }

        sentences.push({
          strictPrepared: prepareEvidenceText(unitText),
          contextTerms,
          strongContextTerms,
        })
      }
    }
  }

  return { sentences, allTerms }
}

function resolveTokenClauseText(
  answerText: string,
  sent: TextSentenceSpan,
  token: ExtractedSpanToken,
  sentenceTokens: readonly ExtractedSpanToken[],
): { readonly slice: string; readonly tokenStartInSlice: number; readonly tokenEndInSlice: number } {
  const sentSlice = answerText.slice(sent.start, sent.end)
  const localTokenStart = token.start - sent.start
  const localTokenEnd = token.end - sent.start
  if (sentenceTokens.length <= 1) {
    return { slice: sentSlice, tokenStartInSlice: localTokenStart, tokenEndInSlice: localTokenEnd }
  }
  CLAUSE_SPLIT_RE.lastIndex = 0
  let clauseStart = 0
  let clauseEnd = sentSlice.length
  for (const match of sentSlice.matchAll(CLAUSE_SPLIT_RE)) {
    const splitAt = sent.start + match.index
    const splitAfter = splitAt + match[0].length
    if (sentenceTokens.some(item => item.start < splitAfter && item.end > splitAt)) continue
    const hasLeftToken = sentenceTokens.some(item => item.start >= sent.start + clauseStart && item.end <= splitAt)
    const hasRightToken = sentenceTokens.some(item => item.start >= splitAfter)
    if (!hasLeftToken || !hasRightToken) continue
    const leftText = sentSlice.slice(clauseStart, match.index).trim()
    if (leftText.length > 0 && isBareAnchorFragment(analyzeContextTerms(leftText))) continue
    if (splitAfter <= token.start) {
      clauseStart = match.index + match[0].length
    } else if (splitAt >= token.end) {
      const rightText = sentSlice.slice(match.index + match[0].length).trim()
      if (rightText.length > 0 && isBareAnchorFragment(analyzeContextTerms(rightText))) continue
      clauseEnd = match.index
      break
    }
  }
  return {
    slice: sentSlice.slice(clauseStart, clauseEnd),
    tokenStartInSlice: localTokenStart - clauseStart,
    tokenEndInSlice: localTokenEnd - clauseStart,
  }
}

function isOccurrenceSupportedInContext(
  token: ExtractedSpanToken,
  clauseTerms: readonly ContextTerm[],
  evSentence: PreparedEvidenceSentence,
  allEvidenceTerms: ReadonlySet<string>,
): boolean {
  if (!isTokenSupportedByEvidence(token, evSentence.strictPrepared)) {
    return false
  }
  if (clauseTerms.length === 0) return true

  const matched = clauseTerms.filter(item => evSentence.contextTerms.has(item.term))
  if (matched.length === 0) return false

  const inCorpus = clauseTerms.filter(item => allEvidenceTerms.has(item.term))
  if (inCorpus.length > 0) {
    if (inCorpus.some(item => item.strong && !evSentence.contextTerms.has(item.term))) {
      return false
    }
    const matchedInCorpus = inCorpus.filter(item => evSentence.contextTerms.has(item.term))
    if (matchedInCorpus.length / inCorpus.length < 0.8) {
      return false
    }
  }

  if (token.kind !== 'code' && inCorpus.length < 2) {
    const clauseTermSet = new Set(clauseTerms.map(item => item.term))
    const hasUnmatchedStrong = clauseTerms.some(item => item.strong && !allEvidenceTerms.has(item.term))
    const evHasDistinctStrong = [...evSentence.strongContextTerms].some(term => !clauseTermSet.has(term))
    if (hasUnmatchedStrong && evHasDistinctStrong) {
      return false
    }
  }

  return true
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

  const found: ExtractedSpanToken[] = []
  const collectPattern = (pattern: RegExp, kind: SpanTokenKind): void => {
    pattern.lastIndex = 0
    for (const match of answerText.matchAll(pattern)) {
      const start = match.index
      const trimmed = match[0].trim()
      const raw = kind === 'code' ? trimmed.replace(/[.,;:]+$/u, '') : trimmed
      const end = start + (kind === 'code' ? raw.length : match[0].length)
      if (raw.length === 0 || !isRangeFree(occupied, start, end)) continue
      markOccupied(occupied, start, end)
      found.push({ raw, kind, start, end })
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
      found.push({ raw: inner, kind: 'code', start, end })
    }
  }

  collectPattern(CODE_HYPHEN_ID_PATTERN, 'code')
  collectPattern(CODE_SCREAMING_SNAKE_PATTERN, 'code')
  collectPattern(CODE_SNAKE_PATTERN, 'code')
  collectPattern(CODE_CAMEL_PATTERN, 'code')
  collectPattern(NUMBER_PATTERN, 'number')

  found.sort((a, b) => a.start - b.start)
  return found
}

/**
 * Deterministically verify that critical numeric values (percentages, dates, versions, monetary amounts, numbers)
 * and code/clause identifiers in an answer are supported by matching entity/sentence context in evidence passages.
 * Runs in milliseconds with zero LLM calls or external dependencies.
 * @param answerText - Candidate answer text to inspect for grounded facts.
 * @param evidenceTexts - Retrieved source evidence passages to verify against.
 * @returns Grounding verification flag along with matched and unsupported distinct tokens.
 */
export function verifyCitationSpans(
  answerText: string,
  evidenceTexts: readonly string[],
): CitationSpanCheckResult {
  const occurrences = extractAnswerSpanTokens(answerText)
  if (occurrences.length === 0) {
    return { verified: true, matchedTokens: [], unsupportedTokens: [] }
  }

  const { sentences: evSentences, allTerms: allEvidenceTerms } = buildPreparedEvidenceSentences(evidenceTexts)
  const answerSentences = splitTextIntoSentences(answerText)
  const orderedKeys: string[] = []
  const rawByKey = new Map<string, string>()
  const supportedByKey = new Map<string, boolean>()

  for (const token of occurrences) {
    const key = `${token.kind}\0${token.raw}`
    if (!rawByKey.has(key)) {
      orderedKeys.push(key)
      rawByKey.set(key, token.raw)
    }
    const containingSentence = answerSentences.find(
      sent => token.start >= sent.start && token.start < sent.end,
    ) ?? { start: 0, end: answerText.length, text: answerText }
    const siblingTokens = occurrences.filter(
      item => item.start >= containingSentence.start && item.start < containingSentence.end,
    )
    const { slice, tokenStartInSlice, tokenEndInSlice } = resolveTokenClauseText(
      answerText,
      containingSentence,
      token,
      siblingTokens,
    )
    const { terms: clauseTerms } = analyzeContextTerms(slice, {
      extraExclude: [tokenStartInSlice, tokenEndInSlice],
    })
    const supported = evSentences.some(evSent =>
      isOccurrenceSupportedInContext(token, clauseTerms, evSent, allEvidenceTerms),
    )
    const prev = supportedByKey.get(key)
    supportedByKey.set(key, prev === undefined ? supported : (prev && supported))
  }

  const matchedTokens: string[] = []
  const unsupportedTokens: string[] = []
  for (const key of orderedKeys) {
    const raw = rawByKey.get(key)
    if (raw === undefined) continue
    if (supportedByKey.get(key) === true) {
      matchedTokens.push(raw)
    } else {
      unsupportedTokens.push(raw)
    }
  }

  return {
    verified: unsupportedTokens.length === 0,
    matchedTokens,
    unsupportedTokens,
  }
}
