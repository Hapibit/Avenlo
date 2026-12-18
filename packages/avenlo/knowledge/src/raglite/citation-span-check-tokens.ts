/**
 * Token extraction, canonical date/money normalization, and sentence splitting for citation span checks.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/citation-span-check-tokens
 */

export type SpanTokenKind = 'date' | 'clause' | 'version' | 'money' | 'percent' | 'code' | 'number'

export interface ExtractedSpanToken {
  readonly raw: string
  readonly kind: SpanTokenKind
  readonly start: number
  readonly end: number
}

export interface ParsedMoneyAmount {
  readonly currency: string
  readonly scaledValue: number
}

export interface PreparedEvidenceText {
  readonly raw: string
  readonly noNumComma: string
  readonly compact: string
  readonly compactLower: string
  readonly canonicalDates: ReadonlySet<string>
  readonly moneyAmounts: readonly ParsedMoneyAmount[]
}

export interface TextSentenceSpan {
  readonly start: number
  readonly end: number
  readonly text: string
}

export const SKIP_CITATION_LOCATOR_PATTERNS: readonly RegExp[] = [
  /第\s*\d+(?:\s*[-~—至]\s*\d+)?\s*[页行]/gu,
  /(?<![a-z0-9_])(?:pages?|pp?\.|lines?|slides?)\s*\d+(?:\s*[-–~]\s*\d+)?(?![a-z0-9_])/giu,
  /(?:^|\n)[ \t]*\d{1,3}[.)、][ \t]+/gu,
  /(?<![a-z0-9_./-])[a-z0-9_./-]+\.(?:pdf|docx|pptx|xlsx|csv|tsv|md|markdown|mdx|txt)(?![a-z0-9_])/giu,
]

export const DATE_ISO_PATTERN = /(?<![0-9A-Za-z.])(19\d{2}|20\d{2})([-/.])(0?[1-9]|1[0-2])\2(0?[1-9]|[12]\d|3[01])(?![0-9A-Za-z.])/gu
export const DATE_CN_PATTERN = new RegExp(
  '(?<![0-9])(?:'
  + '(19\\d{2}|20\\d{2})\\s*年\\s*(0?[1-9]|1[0-2])\\s*月(?:\\s*(0?[1-9]|[12]\\d|3[01])\\s*[日号])?'
  + '|(0?[1-9]|1[0-2])\\s*月\\s*(0?[1-9]|[12]\\d|3[01])\\s*[日号]'
  + '|(19\\d{2}|20\\d{2})\\s*年'
  + ')',
  'gu',
)
export const CLAUSE_CN_PATTERN = /第\s*(?:\d+(?:\.\d+)*|[一二三四五六七八九十百千万零〇]+)\s*[条款项章节]/gu
export const CLAUSE_EN_PATTERN = /(?<![a-z0-9_])(?:(?:article|clause|section)\s+\d+(?:\.\d+)*|§\s*\d+(?:\.\d+)*)(?![a-z0-9_.])/giu
export const VERSION_PATTERN = new RegExp(
  '(?<![A-Za-z0-9_.])(?:'
  + '[vV]\\d+(?:\\.\\d+)+(?:-[A-Za-z0-9]+(?:\\.[A-Za-z0-9]+)*)?'
  + '|\\d+\\.\\d+\\.\\d+(?:-[A-Za-z0-9]+(?:\\.[A-Za-z0-9]+)*)?'
  + ')(?![A-Za-z0-9_.])',
  'gu',
)
const MONEY_CN_SCALE_PATTERN = '(?:万亿|千亿|百亿|十亿|千万|百万|十万|[万亿千百])'
export const MONEY_PREFIX_PATTERN = new RegExp(
  '(?:'
  + '(?<![A-Za-z])(?:(?:HKD?|USD?|NTD?|CAD?|AUD?|SGD?|NZD?)\\$|(?:CNY?|RMB|JPY?)[¥￥]|USD|CNY|RMB|EUR|GBP|HKD|JPY|TWD|CAD|AUD|SGD|NZD)[ \\t]*'
  + '|(?<![A-Za-z])[¥￥$€£][ \\t]*'
  + ')'
  + `\\d+(?:,\\d{3})*(?:\\.\\d+)?(?:[ \\t]*(?:${MONEY_CN_SCALE_PATTERN}|(?<![A-Za-z])[kKmMbB](?![A-Za-z])))?`,
  'gu',
)
export const MONEY_SUFFIX_PATTERN = new RegExp(
  `(?<![0-9.])\\d+(?:,\\d{3})*(?:\\.\\d+)?\\s*(?:${MONEY_CN_SCALE_PATTERN}\\s*)?(?:新台币|台币|人民币|美元|美金|欧元|英镑|港元|港币|日元|加元|加币|澳元|澳币|新元|新币|纽元|元)`,
  'gu',
)
export const PERCENT_PATTERN = /(?<![0-9.])\d+(?:,\d{3})*(?:\.\d+)?\s*[%％]/gu
export const BACKTICK_SPAN_PATTERN = /`([^`\r\n]{2,80})`/gu
export const CODE_HYPHEN_ID_PATTERN = new RegExp(
  '(?<![A-Za-z0-9_])(?:'
  + '[A-Za-z]{2,16}(?:[-/][A-Za-z0-9]{1,16}){0,4}[-/]\\d[A-Za-z0-9.-]{0,24}'
  + '|[A-Z]{1,4}-\\d{2,12}[A-Za-z0-9.-]{0,24}'
  + ')(?![A-Za-z0-9_])',
  'gu',
)
export const CODE_SCREAMING_SNAKE_PATTERN = /(?<![A-Za-z0-9_])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?![A-Za-z0-9_])/gu
export const CODE_SNAKE_PATTERN = /(?<![A-Za-z0-9_])[a-z][a-z0-9]*(?:_[a-z0-9]+)+(?![A-Za-z0-9_])/gu
export const CODE_CAMEL_PATTERN = /(?<![A-Za-z0-9_])(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*)(?![A-Za-z0-9_])/gu
export const NUMBER_PATTERN = new RegExp(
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

export function primaryDateKey(token: string): string | undefined {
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

export function expandCanonicalDateSubKeys(primaryKey: string): readonly string[] {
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

export function isRangeFree(occupied: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (occupied[i] !== 0) return false
  }
  return true
}

export function markOccupied(occupied: Uint8Array, start: number, end: number): void {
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

export function isTokenSupportedByEvidence(token: ExtractedSpanToken, evidence: PreparedEvidenceText): boolean {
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

export function isLikelyCodeSpan(inner: string): boolean {
  if (/\s/u.test(inner)) return false
  if (/\.(?:pdf|docx|pptx|xlsx|csv|tsv|md|markdown|mdx|txt)$/iu.test(inner)) return false
  return /[_./:-]|\d/u.test(inner)
    || /[a-z][A-Z]/u.test(inner)
    || /^[A-Z]{3,}$/u.test(inner)
}

export function prepareEvidenceText(raw: string): PreparedEvidenceText {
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

export const CONTEXT_EN_STOPWORDS = new Set([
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

export const CONTEXT_HAN_STOPCHARS = new Set(Array.from(
  '的了是在为与和及或也就都把被对于中有可能将会自起按由每非共约即较则若如且并而但虽因故从向到至给让得着过地吗呢吧啊',
))

export const CONTEXT_HAN_SKIP_WORDS = new Set([
  '根据', '对应', '对于', '触发', '检查', '参见', '详见', '显示', '表明', '说明', '称为',
  '规定', '如下', '以下', '其中', '如果', '但是', '不过', '此外', '另外', '同时', '然而',
  '以及', '因此', '所以', '由于', '因为', '按照', '依据', '针对', '基于', '用于', '属于',
  '关于', '至于', '作为', '成为', '转为', '改为', '设为', '降至', '升至', '达到', '提到',
  '指出', '包括', '涵盖', '涉及', '调用', '完成', '校验', '约为', '高达', '超过', '不超过', '不低于',
])
export const CONTEXT_HAN_SKIP_PATTERN = new RegExp([...CONTEXT_HAN_SKIP_WORDS].sort((a, b) => b.length - a.length).join('|'), 'gu')

export const ANAPHORIC_SENTENCE_START_RE = /^(?:其|该|此|上述|它|其中|这里|it\b|its\b|this\b|that\b|they\b|their\b|such\b)/iu
export const MD_HEADING_LINE_RE = /^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/u
export const GFM_DELIM_LINE_RE = /^\|?[\s:]*-{3,}[\s:]*(?:\|[\s:]*-{3,}[\s:]*)+\|?$/u
export const ASCII_CONTEXT_WORD_RE = /[A-Za-z][A-Za-z0-9_-]*/gu
export const HAN_CONTEXT_RUN_RE = /[\p{Script_Extensions=Han}]+/gu
export const CLAUSE_SPLIT_RE = /[,，]|\s+(?:and|or|while|whereas)\s+|(?:以及|同时|且)/giu

export function splitTextIntoSentences(text: string): TextSentenceSpan[] {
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

/** Extract critical date, clause, version, money, percent, code identifier, and numeric spans from answer text. */
export function extractAnswerSpanTokens(answerText: string): readonly ExtractedSpanToken[] {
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
