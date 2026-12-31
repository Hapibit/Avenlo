/**
 * 记忆健康度引擎复用的纯本地词法、槽位值对比、双语极性子句抽取与并查集辅助模块。
 * 严格无环：仅依赖 `bm25.ts`、`fsrs.ts` 与 `types.ts`。
 */
import { prepareBM25Tokens } from './bm25.ts'
import { extractEntityKeys } from './fsrs.ts'
import type { MemoryRecord } from './types.ts'

const MAX_PREVIEW_CHARS = 160
const POLARITY_TOPIC_JACCARD = 0.32

const XML_TAG_RE = /<\/?[A-Za-z][\w:-]*(?:\s[^<>]*?)?\/?>/gu
const CONTRAST_SPLIT_RE = /[。；;！!？?\n，,]+|\s*(?:但是|但|不过|然而|而是|转而)\s*|\b(?:but|however|instead|whereas)\b/iu
const NUMBER_TOKEN_RE = /\b\d+(?:\.\d+)?\b/gu
const PORT_VALUE_RE = /(?:端口|port|:)\s*(\d{2,5})\b/giu
const RUNTIME_VALUE_RE = /(?:>=?|==|v)?(\d+(?:\.\d+)*)\b/gu
const ZH_PIVOT_RE = /(?:转?而(?:是)?\s*((?:统一|正式)?(?:改用|改为|换用|换成|迁移到)[\s\S]+))$/iu

const WS_RUN_RE = /\s+/gu
export const CLAUSE_SPLIT_RE = /[。；;！!？?\n，]+|,\s+/u

function isAsciiWordCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
}

function isLowerAsciiWordCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122) || code === 95
}

export function stripTrailingChars(text: string, chars: ReadonlySet<string>): string {
  let end = text.length
  while (end > 0 && chars.has(text[end - 1] ?? '')) end -= 1
  return end === text.length ? text : text.slice(0, end)
}

export function stripEntityNamespacePrefix(key: string): string {
  const colonIdx = key.indexOf(':')
  if (colonIdx <= 0) return key
  for (let i = 0; i < colonIdx; i += 1) {
    const code = key.charCodeAt(i)
    if (code < 97 || code > 122) return key
  }
  return key.slice(colonIdx + 1)
}

function hasAnyBoundedAsciiPhrase(lowerText: string, phrases: readonly string[]): boolean {
  for (const phrase of phrases) {
    let pos = 0
    while (pos <= lowerText.length - phrase.length) {
      const idx = lowerText.indexOf(phrase, pos)
      if (idx < 0) break
      const before = idx > 0 ? lowerText.charCodeAt(idx - 1) : -1
      const afterIdx = idx + phrase.length
      const after = afterIdx < lowerText.length ? lowerText.charCodeAt(afterIdx) : -1
      if ((before === -1 || !isLowerAsciiWordCode(before)) && (after === -1 || !isLowerAsciiWordCode(after))) return true
      pos = idx + 1
    }
  }
  return false
}

const PAST_TENSE_ZH_MARKERS = ['以前', '曾经', '原来', '过去', '此前', '早先', '之前'] as const
const PAST_TENSE_EN_MARKERS = ['previously', 'formerly', 'used to'] as const

function hasPastTensePrefix(clause: string): boolean {
  const lower = clause.toLowerCase()
  const zhRest = lower.startsWith('用户') ? lower.slice(2) : lower.startsWith('我') ? lower.slice(1) : lower
  if (PAST_TENSE_ZH_MARKERS.some(marker => zhRest.startsWith(marker))) return true
  const enCollapsed = lower.replace(WS_RUN_RE, ' ')
  const enRest = enCollapsed.startsWith('user ')
    ? enCollapsed.slice(5)
    : enCollapsed.startsWith('i ')
      ? enCollapsed.slice(2)
      : enCollapsed
  for (const marker of PAST_TENSE_EN_MARKERS) {
    if (!enRest.startsWith(marker)) continue
    const after = enRest.charCodeAt(marker.length)
    if (Number.isNaN(after) || !isLowerAsciiWordCode(after)) return true
  }
  return false
}

const NEGATED_SLOT_DIRECT_ZH = ['禁止', '严禁', '切勿', '切忌', '勿用', '禁用', '停用', '弃用'] as const
const NEGATED_SLOT_PREFIX_ZH = ['避免', '不要', '别', '不能', '不再', '暂不', '不建议', '不推荐'] as const
const NEGATED_SLOT_MODS_ZH = ['继续', '直接', '随便', '轻易', '再'] as const
const NEGATED_SLOT_VERBS_ZH = ['使用', '采用', '改用', '改为', '监听', '开放', '暴露', '用', '选'] as const
const NEGATED_SLOT_EN_PHRASES = [
  'never use', 'never using', 'avoid use', 'avoid using', 'stop use', 'stop using',
  "don't use", "don't using", 'do not use', 'do not using', 'disable use', 'disable using', 'disabled use', 'disabled using',
] as const

function isNegatedSlotClause(clause: string): boolean {
  if (NEGATED_SLOT_DIRECT_ZH.some(token => clause.includes(token))) return true
  for (const prefix of NEGATED_SLOT_PREFIX_ZH) {
    let pos = clause.indexOf(prefix)
    while (pos >= 0) {
      let rest = clause.slice(pos + prefix.length)
      for (const mod of NEGATED_SLOT_MODS_ZH) {
        if (rest.startsWith(mod)) { rest = rest.slice(mod.length); break }
      }
      if (NEGATED_SLOT_VERBS_ZH.some(verb => rest.startsWith(verb))) return true
      pos = clause.indexOf(prefix, pos + 1)
    }
  }
  return hasAnyBoundedAsciiPhrase(clause.replace(WS_RUN_RE, ' '), NEGATED_SLOT_EN_PHRASES)
}

function buildComboList(
  prefixes: readonly string[],
  mids: readonly string[],
  suffixes: readonly string[],
): string[] {
  const out: string[] = []
  for (const prefix of prefixes) {
    for (const mid of mids) {
      for (const suffix of suffixes) out.push(`${prefix}${mid}${suffix}`)
    }
  }
  return out
}

function sortLongestUnique(items: readonly string[]): string[] {
  return [...new Set(items)].sort((a, b) => b.length - a.length)
}

const NEGATIVE_POLARITY_ZH = sortLongestUnique([
  ...buildComboList(
    ['千万不要', '千万别', '不太', '并不', '不再', '绝不', '从不', '切勿', '禁止', '严禁', '避免', '不要', '不', '勿', '别'],
    ['', '再', '继续', '随意', '随便'],
    ['喜欢', '偏好', '偏爱', '爱吃', '爱喝', '习惯', '使用', '采用', '启用', '用', '吃', '喝'],
  ),
  '不喜欢', '讨厌', '反感', '厌恶', '不吃', '不喝', '忌口', '过敏', '避免', '不要', '别用',
  '禁止', '严禁', '禁用', '停用', '弃用', '不再', '戒掉',
  '戒烟', '戒酒', '戒糖', '戒辣', '戒咖啡', '戒茶', '戒奶', '戒宵夜', '戒熬夜', '戒游戏', '戒手机', '戒碳水',
])
const NEGATIVE_POLARITY_EN = sortLongestUnique([
  ...buildComboList(
    ['do not', "don't", 'does not', "doesn't", 'never', 'stop', 'avoid', 'refuse to'],
    [' '],
    ['prefer', 'like', 'love', 'use', 'using', 'enable', 'enabling', 'eat', 'drink'],
  ),
  'allergic to', 'allergic', 'stop using', 'dislikes', 'dislike', 'hates', 'hate', 'avoids', 'avoid',
  'never', 'disables', 'disable', 'disabled', 'prohibited', 'prohibits', 'prohibit',
  'forbidden', 'forbids', 'forbid', 'banned', 'bans', 'ban',
])

const AFFIRMATIVE_POLARITY_ZH = sortLongestUnique([
  ...buildComboList(['总是', '必须', '优先', '固定', '统一', '始终'], ['', '使用', '采用', '启用', '用'], ['']),
  '喜欢', '爱吃', '爱喝', '偏好', '偏爱', '习惯', '使用', '采用', '启用', '改用',
])
const AFFIRMATIVE_POLARITY_EN = sortLongestUnique([
  'must use', 'prefers', 'preferred', 'prefer', 'likes', 'like', 'loves', 'love',
  'always', 'uses', 'using', 'use', 'enables', 'enabled', 'enable', 'must',
])

const POLARITY_FILLER_ZH = sortLongestUnique([
  '用户', '最近', '现在', '目前', '当前', '以后', '平时', '平常', '经常', '已经', '一直', '非常', '特别', '比较',
  '有点', '尽量', '一定', '还是', '其实', '本来', '如今', '再', '都', '也',
])
const POLARITY_FILLER_EN = sortLongestUnique([
  'users', 'user', 'currently', 'recently', 'now', 'usually', 'generally', 'really', 'very', 'please', 'just', 'still', 'anymore',
])
const TRAILING_POLARITY_PARTICLES = new Set(['了', '啦', '呀', '哦', '呢', '吧', '嘛', '啊'])

function replacePhrasesAndWords(
  text: string,
  zhPhrases: readonly string[],
  enPhrases: readonly string[],
): string {
  let out = text
  for (const phrase of zhPhrases) {
    if (out.includes(phrase)) out = out.replaceAll(phrase, ' ')
  }
  const lower = out.toLowerCase()
  const collapsedHits: { start: number; end: number }[] = []
  for (const phrase of enPhrases) {
    let pos = 0
    while (pos <= lower.length - phrase.length) {
      const idx = lower.indexOf(phrase, pos)
      if (idx < 0) break
      const before = idx > 0 ? lower.charCodeAt(idx - 1) : -1
      const afterIdx = idx + phrase.length
      const after = afterIdx < lower.length ? lower.charCodeAt(afterIdx) : -1
      const ok = (before === -1 || !isLowerAsciiWordCode(before)) && (after === -1 || !isLowerAsciiWordCode(after))
      if (ok && !collapsedHits.some(hit => idx < hit.end && afterIdx > hit.start)) {
        collapsedHits.push({ start: idx, end: afterIdx })
        pos = afterIdx
      } else {
        pos = idx + 1
      }
    }
  }
  if (collapsedHits.length === 0) return out
  collapsedHits.sort((a, b) => a.start - b.start)
  let rebuilt = ''
  let cursor = 0
  for (const hit of collapsedHits) {
    rebuilt += `${out.slice(cursor, hit.start)} `
    cursor = hit.end
  }
  return rebuilt + out.slice(cursor)
}

function stripTrailingParticlesBeforeBoundary(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i] ?? ''
    if (!TRAILING_POLARITY_PARTICLES.has(ch)) {
      out += ch
      i += 1
      continue
    }
    let j = i
    while (j < text.length && TRAILING_POLARITY_PARTICLES.has(text[j] ?? '')) j += 1
    if (j === text.length || text[j] === ' ' || text[j] === '\t' || text[j] === '\n' || text[j] === '\r') {
      out += ' '
    } else {
      out += text.slice(i, j)
    }
    i = j
  }
  return out
}

export interface PolarityClause {
  readonly polarity: 1 | -1
  readonly stripped: string
  readonly tokens: ReadonlySet<string>
  readonly entities: ReadonlySet<string>
}

export interface SlotRelationTarget {
  readonly record: Pick<MemoryRecord, 'text'>
  readonly slotKey: string | undefined
  readonly knownSlotValues: ReadonlySet<string> | undefined
  readonly entities: ReadonlySet<string>
}

export interface PolarityConflictTarget {
  readonly polarityClauses: readonly PolarityClause[]
}

export function stripXmlTags(text: string): string {
  return text.replaceAll(XML_TAG_RE, ' ').replaceAll(WS_RUN_RE, ' ').trim()
}

export function formatPreviewText(text: string, maxChars = MAX_PREVIEW_CHARS): string {
  const cleaned = stripXmlTags(text)
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, maxChars - 1)}…`
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export function truncateUtf8Graphemes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(text), seg => seg.segment)
  let lo = 0
  let hi = graphemes.length
  let best = 0
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const candidate = graphemes.slice(0, mid).join('')
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      best = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return graphemes.slice(0, best).join('').trimEnd()
}

export function bm25TokenSet(text: string): Set<string> {
  return new Set(prepareBM25Tokens(text).map(tok => tok.term))
}

export function computeJaccard(first: ReadonlySet<string>, second: ReadonlySet<string>): number {
  if (first.size === 0 || second.size === 0) return 0
  let overlap = 0
  const [smaller, larger] = first.size <= second.size ? [first, second] : [second, first]
  for (const term of smaller) {
    if (larger.has(term)) overlap += 1
  }
  const union = first.size + second.size - overlap
  return union === 0 ? 0 : overlap / union
}

function positiveTextForSlotValue(text: string): string {
  const norm = text.normalize('NFKC').toLowerCase()
  const kept: string[] = []
  // NFKC 会将全角逗号 `，` 转为无空格的半角 `,`，此处需在通用分句基础上补拆 `,` 以免吞掉转折后的新槽位值。
  for (const rawClause of norm.split(CLAUSE_SPLIT_RE).flatMap(part => part.split(','))) {
    const clause = rawClause.trim()
    if (clause.length === 0) continue
    if (!isNegatedSlotClause(clause)) {
      kept.push(clause)
      continue
    }
    const pivot = ZH_PIVOT_RE.exec(clause)
    if (pivot?.[1] !== undefined && !isNegatedSlotClause(pivot[1])) {
      kept.push(pivot[1].trim())
    }
  }
  return kept.join(' ')
}

interface SlotValueTermSpec {
  readonly terms: readonly string[]
  readonly normalize?: (raw: string) => string
}

const SLOT_VALUE_TERMS: Readonly<Record<string, SlotValueTermSpec>> = {
  'project:pkg-manager': { terms: ['pnpm', 'npm', 'yarn', 'bun'] },
  'project:build-tool': { terms: ['vite', 'webpack', 'tsdown', 'esbuild', 'turbopack', 'rspack', 'rollup'] },
  'project:database': { terms: ['postgresql', 'postgres', 'mysql', 'sqlite', 'mongodb', 'duckdb'], normalize: v => (v === 'postgres' ? 'postgresql' : v) },
  'project:orm': { terms: ['drizzle', 'prisma', 'typeorm', 'sequelize', 'sqlalchemy', 'mybatis'] },
  'project:framework:frontend': { terms: ['next.js', 'nextjs', 'nuxt', 'remix', 'sveltekit', 'astro', 'react', 'vue', 'angular'], normalize: v => v.replaceAll('.', '') },
  'project:framework:backend': { terms: ['spring boot', 'springboot', 'express', 'fastify', 'hono', 'nestjs', 'koa', 'fastapi', 'flask', 'django', 'gin'], normalize: v => v.replaceAll(WS_RUN_RE, '') },
  'project:test-runner:e2e': { terms: ['playwright', 'cypress'] },
  'project:test-runner:unit': { terms: ['vitest', 'jest', 'pytest', 'junit'] },
  'project:auth-impl': {
    terms: ['basic auth', 'basicauth', 'oauth2', 'oauth', 'oidc', 'session', 'cookie', 'passkey', 'keycloak', 'auth0', 'clerk', 'bearer', 'saml', 'sso', 'jwt'],
    normalize: v => v.replaceAll(WS_RUN_RE, ''),
  },
}

export function addBucketItem<K, V>(map: Map<K, V[]>, key: K, item: V): void {
  const list = map.get(key)
  if (list === undefined) map.set(key, [item])
  else list.push(item)
}

export function extractKnownSlotValues(slotKey: string, text: string): ReadonlySet<string> | undefined {
  const positive = positiveTextForSlotValue(text)
  if (positive.length === 0) return undefined
  const termSpec = SLOT_VALUE_TERMS[slotKey]
  if (termSpec !== undefined) {
    const collapsed = positive.replace(WS_RUN_RE, ' ')
    const values = new Set<string>()
    for (const term of termSpec.terms) {
      let pos = 0
      while (pos <= collapsed.length - term.length) {
        const idx = collapsed.indexOf(term, pos)
        if (idx < 0) break
        const before = idx > 0 ? collapsed.charCodeAt(idx - 1) : -1
        const afterIdx = idx + term.length
        const after = afterIdx < collapsed.length ? collapsed.charCodeAt(afterIdx) : -1
        if ((before === -1 || !isLowerAsciiWordCode(before)) && (after === -1 || !isLowerAsciiWordCode(after))) {
          values.add(termSpec.normalize ? termSpec.normalize(term) : term)
          break
        }
        pos = idx + 1
      }
    }
    return values.size > 0 ? values : undefined
  }
  const re = slotKey.startsWith('project:port:')
    ? PORT_VALUE_RE
    : slotKey.startsWith('project:runtime:')
      ? RUNTIME_VALUE_RE
      : undefined
  if (re === undefined) return undefined
  const values = new Set<string>()
  for (const match of positive.matchAll(re)) {
    const cleaned = (match[1] ?? match[0]).trim().toLowerCase()
    if (cleaned.length > 0) values.add(cleaned)
  }
  return values.size > 0 ? values : undefined
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const item of a) {
    if (!b.has(item)) return false
  }
  return true
}

function hasPrefixMismatch(a: ReadonlySet<string>, b: ReadonlySet<string>, prefix: string): boolean {
  const valsA: string[] = []
  const valsB: string[] = []
  for (const item of a) if (item.startsWith(prefix)) valsA.push(item)
  for (const item of b) if (item.startsWith(prefix)) valsB.push(item)
  if (valsA.length === 0 || valsB.length === 0) return false
  const setB = new Set(valsB)
  return !valsA.some(item => setB.has(item))
}

export function classifySlotRelation(a: SlotRelationTarget, b: SlotRelationTarget): 'same-value' | 'conflict-value' | 'unknown' {
  if (a.slotKey === undefined || a.slotKey !== b.slotKey) return 'unknown'
  if (a.knownSlotValues !== undefined && b.knownSlotValues !== undefined) {
    return setsEqual(a.knownSlotValues, b.knownSlotValues) ? 'same-value' : 'conflict-value'
  }
  if (hasPrefixMismatch(a.entities, b.entities, 'tech:') || hasPrefixMismatch(a.entities, b.entities, 'port:')) {
    return 'conflict-value'
  }
  const numsA = new Set(a.record.text.normalize('NFKC').match(NUMBER_TOKEN_RE) ?? [])
  const numsB = new Set(b.record.text.normalize('NFKC').match(NUMBER_TOKEN_RE) ?? [])
  if (numsA.size > 0 && numsB.size > 0) {
    let anyShared = false
    for (const num of numsA) {
      if (numsB.has(num)) {
        anyShared = true
        break
      }
    }
    if (!anyShared) return 'conflict-value'
  }
  return 'unknown'
}

export function extractPolarityClauses(record: MemoryRecord): readonly PolarityClause[] {
  const cleaned = stripXmlTags(record.text).normalize('NFKC')
  const rawClauses = cleaned
    .split(CONTRAST_SPLIT_RE)
    .map(part => part.trim())
    .filter(part => part.length > 0)
  if (rawClauses.length === 0) return []

  const hasCurrentClause = rawClauses.some(clause => !hasPastTensePrefix(clause))
  const activeClauses = hasCurrentClause
    ? rawClauses.filter(clause => !hasPastTensePrefix(clause))
    : rawClauses

  const result: PolarityClause[] = []
  for (const clause of activeClauses) {
    const collapsedClause = clause.replaceAll(WS_RUN_RE, ' ')
    const withoutNegative = replacePhrasesAndWords(collapsedClause, NEGATIVE_POLARITY_ZH, NEGATIVE_POLARITY_EN)
    const hasNegative = withoutNegative !== collapsedClause
    const withoutPolarity = replacePhrasesAndWords(withoutNegative, AFFIRMATIVE_POLARITY_ZH, AFFIRMATIVE_POLARITY_EN)
    const hasAffirmative = withoutPolarity !== withoutNegative
    if (!hasNegative && !hasAffirmative) continue
    // 单子句内否定词主导极性（避免“不再用 X”等残余片段误判为肯定）。
    const polarity: 1 | -1 = hasNegative ? -1 : 1
    const stripped = stripTrailingParticlesBeforeBoundary(
      replacePhrasesAndWords(withoutPolarity, POLARITY_FILLER_ZH, POLARITY_FILLER_EN),
    ).replaceAll(WS_RUN_RE, ' ').trim()
    const tokens = bm25TokenSet(stripped)
    // 仅提取正文内具体实体（tech/port/path），避免同宽泛 topic/tag 造成不相关条目误报冲突。
    const entities = new Set(extractEntityKeys({ text: stripped }))
    if (tokens.size === 0 && entities.size === 0) continue
    result.push({ polarity, stripped, tokens, entities })
  }
  return result
}

const PHRASE_BOUNDARY_CHARS = new Set([
  ',', '，', '。', '；', ';', '！', '!', '？', '?', '、', '/', '\\', '|', '(', ')', '（', '）',
  '「', '」', '『', '』', '《', '》', '"', "'", ':', '：',
  '和', '与', '及', '跟', '或', '的', '了', '着', '过', '在', '把', '被', '给', '向', '对', '从',
])
const PHRASE_BOUNDARY_WORDS = ['以及', '还有', '或者'] as const

function splitPhraseBoundaries(text: string): string[] {
  const parts: string[] = []
  let start = 0
  let i = 0
  while (i < text.length) {
    const word = PHRASE_BOUNDARY_WORDS.find(item => text.startsWith(item, i))
    if (word !== undefined) {
      const seg = text.slice(start, i).trim()
      if (seg.length >= 2) parts.push(seg)
      i += word.length
      start = i
      continue
    }
    if (PHRASE_BOUNDARY_CHARS.has(text[i] ?? '')) {
      const seg = text.slice(start, i).trim()
      if (seg.length >= 2) parts.push(seg)
      i += 1
      start = i
      continue
    }
    i += 1
  }
  const tail = text.slice(start).trim()
  if (tail.length >= 2) parts.push(tail)
  return parts
}

function longestCommonSegment(a: string, b: string): string {
  if (a.length < 2 || b.length < 2) return ''
  let bestLen = 0
  let bestEnd = 0
  const prev = new Int32Array(b.length + 1)
  for (let i = 1; i <= a.length; i++) {
    const chA = a.charCodeAt(i - 1)
    let diag = 0
    for (let j = 1; j <= b.length; j++) {
      const saved = prev[j] ?? 0
      if (chA === b.charCodeAt(j - 1)) {
        const next = diag + 1
        prev[j] = next
        if (next > bestLen) {
          bestLen = next
          bestEnd = i
        }
      } else {
        prev[j] = 0
      }
      diag = saved
    }
  }
  if (bestLen < 2) return ''
  let start = bestEnd - bestLen
  let end = bestEnd
  while (start < end && a.charAt(start) === ' ') start += 1
  while (end > start && a.charAt(end - 1) === ' ') end -= 1
  if (start > 0 && isAsciiWordCode(a.charCodeAt(start)) && isAsciiWordCode(a.charCodeAt(start - 1))) return ''
  if (end < a.length && isAsciiWordCode(a.charCodeAt(end - 1)) && isAsciiWordCode(a.charCodeAt(end))) return ''
  return a.slice(start, end).trim()
}

function extractCommonReadablePhrases(strippedA: string, strippedB: string): string[] {
  const segsA = splitPhraseBoundaries(strippedA)
  const segsB = splitPhraseBoundaries(strippedB)
  if (segsA.length === 0 || segsB.length === 0) return []
  const candidates: string[] = []
  for (const segA of segsA) {
    for (const segB of segsB) {
      const match = longestCommonSegment(segA, segB)
      if (match.length >= 2) candidates.push(match)
    }
  }
  const unique = [...new Set(candidates)].sort((x, y) => y.length - x.length || x.localeCompare(y))
  const maximal: string[] = []
  for (const phrase of unique) {
    if (!maximal.some(longer => longer.includes(phrase))) {
      maximal.push(phrase)
    }
  }
  return maximal
}

function stripTermPrefix(term: string): string {
  if (term.startsWith('u:')) return term.slice(2)
  if (term.startsWith('sym:')) return term.slice(4)
  return term
}

function formatSignalTerms(
  sharedEntities: readonly string[],
  sharedTokens: readonly string[],
  strippedA = '',
  strippedB = '',
): string {
  if (sharedEntities.length > 0) {
    const cleanEntities = [...new Set(sharedEntities.map(stripEntityNamespacePrefix))]
      .sort((a, b) => b.length - a.length || a.localeCompare(b))
    return cleanEntities.slice(0, 3).join(', ')
  }
  const phrases = extractCommonReadablePhrases(strippedA, strippedB)
  if (phrases.length > 0) {
    return phrases.slice(0, 3).join(', ')
  }
  const nonUnigrams = sharedTokens.filter(term => !term.startsWith('u:') && !term.startsWith('sym:'))
  const picked = (nonUnigrams.length > 0 ? nonUnigrams : sharedTokens.map(stripTermPrefix))
    .filter(term => term.length > 0)
  const unique = [...new Set(picked)].sort((a, b) => b.length - a.length || a.localeCompare(b))
  return unique.slice(0, 3).join(', ')
}

export function findPolarityConflictSignal(a: PolarityConflictTarget, b: PolarityConflictTarget): string | undefined {
  if (a.polarityClauses.length === 0 || b.polarityClauses.length === 0) return undefined
  let bestScore = -1
  let bestSignal: string | undefined

  for (const clauseA of a.polarityClauses) {
    for (const clauseB of b.polarityClauses) {
      if (clauseA.polarity === clauseB.polarity) continue
      const sharedEntities: string[] = []
      for (const entity of clauseA.entities) {
        if (clauseB.entities.has(entity)) sharedEntities.push(entity)
      }
      const jaccard = computeJaccard(clauseA.tokens, clauseB.tokens)
      if (jaccard < POLARITY_TOPIC_JACCARD && sharedEntities.length === 0) continue
      const sharedTokens: string[] = []
      for (const term of clauseA.tokens) {
        if (clauseB.tokens.has(term)) sharedTokens.push(term)
      }
      const score = sharedEntities.length * 2 + jaccard
      if (score > bestScore) {
        bestScore = score
        bestSignal = formatSignalTerms(sharedEntities, sharedTokens, clauseA.stripped, clauseB.stripped)
      }
    }
  }
  return bestSignal !== undefined && bestSignal.length > 0 ? bestSignal : undefined
}

export class UnionFind {
  private readonly parent: number[]

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, idx) => idx)
  }

  find(index: number): number {
    let curr = index
    while (true) {
      const next = this.parent[curr]
      if (next === undefined || next === curr) return curr
      const grand = this.parent[next]
      if (grand !== undefined) this.parent[curr] = grand
      curr = next
    }
  }

  union(a: number, b: number): void {
    const rootA = this.find(a)
    const rootB = this.find(b)
    if (rootA === rootB) return
    if (rootA < rootB) this.parent[rootB] = rootA
    else this.parent[rootA] = rootB
  }
}
