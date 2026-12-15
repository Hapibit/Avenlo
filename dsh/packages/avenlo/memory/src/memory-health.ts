/**
 * 零 LLM、确定性、纯本地记忆健康度与抗腐化审计引擎（<5ms）。
 * 严格无环：仅复用词法分词、演化规范化、确定性槽位/实体抽取与艾宾浩斯评分原语，绝不导入 `store.ts`。
 */
import { prepareBM25Tokens } from './bm25.ts'
import { canonicalFact, refuseSecrets } from './evolution.ts'
import { extractDeterministicSlotKey, extractEntityKeys } from './fsrs.ts'
import { computeEbbinghausScore, effectiveRecordDomain, isInvariantRecord } from './store-evolution.ts'
import type {
  MemoryAttentionItem,
  MemoryCodeDriftedItem,
  MemoryContradictionPair,
  MemoryDomain,
  MemoryDuplicateCluster,
  MemoryHealthGrade,
  MemoryHealthReport,
  MemoryId,
  MemoryPreference,
  MemoryProposal,
  MemoryRecord,
  MemoryRotCandidate,
  MemoryScope,
  MemoryTopicBucketSummary,
  MemoryTrustTier,
} from './types.ts'

const DAY_MS = 86_400_000
const MAX_MERGE_PROPOSAL_BYTES = 4096
const MAX_PREVIEW_CHARS = 160
const MAX_TOPIC_BUCKETS = 12
const DEFAULT_MAX_DUPLICATES = 12
const DEFAULT_MAX_CONTRADICTIONS = 12
const DEFAULT_MAX_ATTENTION = 20
const DEFAULT_MAX_ROT = 20
const DEFAULT_MAX_CODE_DRIFTED = 20
const NEAR_DUPLICATE_JACCARD = 0.72
const SLOT_DUPLICATE_JACCARD = 0.55
const MERGE_CLAUSE_OVERLAP_THRESHOLD = 0.85
const POLARITY_TOPIC_JACCARD = 0.32
const POLARITY_INDEX_MIN_PRODUCT = 64
const ROT_LOW_RETENTION_THRESHOLD = 0.28
const ROT_LOW_RETENTION_MIN_IDLE_DAYS = 45
const ROT_STALE_SESSION_MIN_IDLE_DAYS = 30

const TRUST_RANK: Readonly<Record<MemoryTrustTier, number>> = {
  T0_OWNER: 3,
  T1_CONFIRMED: 2,
  T2_CONSOLIDATED: 1,
  T3_UNTRUSTED: 0,
}

const XML_TAG_RE = /<\/?[A-Za-z][\w:-]*(?:\s[^<>]*?)?\/?>/gu
const CLAUSE_SPLIT_RE = /[。；;！!？?\n，]+|,\s+/u
const CONTRAST_SPLIT_RE = /[。；;！!？?\n，,]+|\s*(?:但是|但|不过|然而|而是|转而)\s*|\b(?:but|however|instead|whereas)\b/iu
const PAST_TENSE_PREFIX_RE = /^(?:(?:用户|我)?(?:以前|曾经|原来|过去|此前|早先|之前)|(?:user\s+|i\s+)?(?:previously|formerly|used\s+to)\b)/iu
const NEGATED_SLOT_CLAUSE_RE = new RegExp([
  String.raw`(?:禁止|严禁|切勿|切忌|勿用|禁用|停用|弃用|`,
  String.raw`(?:避免|不要|别|不能|不再|暂不|不建议|不推荐)(?:再|继续|直接|随便|轻易)?`,
  String.raw`(?:使用|用|采用|改用|改为|选|监听|开放|暴露)|`,
  String.raw`\b(?:never|avoid|stop|don't|do\s+not|disable|disabled)\s+(?:use|using)\b)`,
].join(''), 'iu')

const NEGATIVE_POLARITY_RE = new RegExp([
  String.raw`(?:(?:不|不太|并不|不再|绝不|从不|千万别|千万不要|切勿|勿|禁止|严禁|避免|不要|别)(?:再|继续|随意|随便)?`,
  String.raw`(?:喜欢|偏好|偏爱|爱吃|爱喝|习惯|使用|采用|启用|用|吃|喝))`,
  String.raw`|不喜欢|讨厌|反感|厌恶|不吃|不喝|忌口|过敏|避免|不要|别用|禁止|严禁|禁用|停用|弃用|不再|戒掉|戒(?:烟|酒|糖|辣|咖啡|茶|奶|宵夜|熬夜|游戏|手机|碳水)`,
  String.raw`|\b(?:do\s+not|don't|does\s+not|doesn't|never|stop|avoid|refuse\s+to)\s+(?:prefer|like|love|use|using|enable|enabling|eat|drink)\b`,
  String.raw`|\b(?:dislikes?|hates?|avoids?|never|disables?|disabled|stop\s+using|allergic(?:\s+to)?|prohibit(?:ed|s)?|forbid(?:den|s)?|ban(?:ned|s)?)\b`,
].join(''), 'giu')

const AFFIRMATIVE_POLARITY_RE = new RegExp([
  String.raw`(?:(?:总是|必须|优先|固定|统一|始终)(?:使用|采用|启用|用)?`,
  String.raw`|喜欢|爱吃|爱喝|偏好|偏爱|习惯|使用|采用|启用|改用)`,
  String.raw`|\b(?:prefers?|preferred|likes?|loves?|always|uses?|using|enables?|enabled|must(?:\s+use)?)\b`,
].join(''), 'giu')

const POLARITY_FILLER_RE = new RegExp([
  String.raw`(?:用户|最近|现在|目前|当前|以后|平时|平常|经常|已经|一直|非常|特别|比较|有点|尽量|一定|还是|其实|本来|如今|再|都|也)`,
  String.raw`|[了啦呀哦呢吧嘛啊]+(?=$|\s)`,
  String.raw`|\b(?:user|users|currently|recently|now|usually|generally|really|very|please|just|still|anymore)\b`,
].join(''), 'giu')

interface PolarityClause {
  readonly polarity: 1 | -1
  readonly stripped: string
  readonly tokens: ReadonlySet<string>
  readonly entities: ReadonlySet<string>
}

interface PreparedRecord {
  readonly record: MemoryRecord
  readonly domain: MemoryDomain
  readonly canonical: string
  readonly slotKey: string | undefined
  readonly tokens: ReadonlySet<string>
  readonly entities: ReadonlySet<string>
  readonly knownSlotValues: ReadonlySet<string> | undefined
  readonly polarityClauses: readonly PolarityClause[]
}

interface DuplicateEdge {
  readonly i: number
  readonly j: number
  readonly similarity: number
  readonly reason: MemoryDuplicateCluster['reason']
}

interface PolarityBucket {
  readonly affirmative: PreparedRecord[]
  readonly negative: PreparedRecord[]
}

/** `inspectMemoryHealth` 的输入参数集合。 */
export interface InspectMemoryHealthParams {
  /** 待审计的全部记忆记录快照。 */
  readonly records: readonly MemoryRecord[]
  /** 独立置顶与重要度偏好表。 */
  readonly preferences: readonly MemoryPreference[]
  /** 可选自定义有效性判定回调；缺省按 `status === 'active'` 与 `expiresAt > nowMs` 判定。 */
  readonly isValid?: ((id: MemoryId) => boolean) | undefined
  /** 可选已在 `<core_memory>` 中展开的记忆 ID 集合，用于统计覆盖与溢出计数。 */
  readonly coreIds?: ReadonlySet<MemoryId> | undefined
  /** 可选由外部预先计算的第三层主题目录；缺省在本地按 `domain/topic` 确定性生成。 */
  readonly topicBuckets?: readonly MemoryTopicBucketSummary[] | undefined
  /** 可选基准时间戳（毫秒），默认取 `Date.now()`。 */
  readonly nowMs?: number | undefined
  /** 返回重复聚类的最大条数上限（默认 12）。 */
  readonly maxDuplicates?: number | undefined
  /** 返回冲突对的最大条数上限（默认 12）。 */
  readonly maxContradictions?: number | undefined
  /** 返回待复核条目的最大条数上限（默认 20）。 */
  readonly maxAttention?: number | undefined
  /** 返回抗腐化候选项的最大条数上限（默认 20）。 */
  readonly maxRot?: number | undefined
  /** 可选代码漂移检测回调；返回已缺失的工作区相对路径列表（非空即判定为代码漂移）。 */
  readonly findCodeDriftedPaths?: ((record: MemoryRecord) => readonly string[] | undefined) | undefined
  /** 返回代码漂移记忆项的最大条数上限（默认 20）。 */
  readonly maxCodeDrifted?: number | undefined
}

function trustRankOf(record: Pick<MemoryProposal, 'trustTier' | 'source'>): number {
  if (record.trustTier !== undefined) return TRUST_RANK[record.trustTier]
  if (record.source.kind === 'owner-ui') return TRUST_RANK.T0_OWNER
  if (record.source.kind === 'subagent-proposal') {
    return record.source.taintedByExternal ? TRUST_RANK.T3_UNTRUSTED : TRUST_RANK.T2_CONSOLIDATED
  }
  return TRUST_RANK.T1_CONFIRMED
}

function parseTimeMs(iso: string): number {
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : 0
}

function compareCreatedAtDesc(a: string, b: string): number {
  const diff = parseTimeMs(b) - parseTimeMs(a)
  return diff !== 0 ? diff : b.localeCompare(a)
}

function stripXmlTags(text: string): string {
  return text.replaceAll(XML_TAG_RE, ' ').replaceAll(/\s+/gu, ' ').trim()
}

function formatPreviewText(text: string, maxChars = MAX_PREVIEW_CHARS): string {
  const cleaned = stripXmlTags(text)
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, maxChars - 1)}…`
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function truncateUtf8Bytes(text: string, maxBytes: number): string {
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

function bm25TokenSet(text: string): Set<string> {
  return new Set(prepareBM25Tokens(text).map(tok => tok.term))
}

function computeJaccard(first: ReadonlySet<string>, second: ReadonlySet<string>): number {
  if (first.size === 0 || second.size === 0) return 0
  let overlap = 0
  const [smaller, larger] = first.size <= second.size ? [first, second] : [second, first]
  for (const term of smaller) {
    if (larger.has(term)) overlap += 1
  }
  const union = first.size + second.size - overlap
  return union === 0 ? 0 : overlap / union
}

function sameExactScope(a: MemoryScope, b: MemoryScope): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'global') return true
  if (a.kind === 'workspace' && b.kind === 'workspace') return a.workspaceId === b.workspaceId
  if (a.kind === 'session' && b.kind === 'session') return a.sessionId === b.sessionId
  return false
}

function scopeBucketKey(scope: MemoryScope): string {
  if (scope.kind === 'global') return 'global'
  if (scope.kind === 'workspace') return `workspace:${scope.workspaceId}`
  return `session:${scope.sessionId}`
}

function hasOverlappingScope(a: MemoryScope, b: MemoryScope): boolean {
  return sameExactScope(a, b)
}

function isClosedMastery(record: Pick<MemoryRecord, 'mastery'>): boolean {
  return record.mastery === 'mastered' || record.mastery === 'resolved'
}

function positiveTextForSlotValue(text: string): string {
  const norm = text.normalize('NFKC').toLowerCase()
  const kept: string[] = []
  for (const rawClause of norm.split(/[，,。；;！!？?\n]+/u)) {
    const clause = rawClause.trim()
    if (clause.length === 0) continue
    if (!NEGATED_SLOT_CLAUSE_RE.test(clause)) {
      kept.push(clause)
      continue
    }
    const pivot = /(?:转?而(?:是)?\s*((?:统一|正式)?(?:改用|改为|换用|换成|迁移到)[\s\S]+))$/iu.exec(clause)
    if (pivot?.[1] !== undefined && !NEGATED_SLOT_CLAUSE_RE.test(pivot[1])) {
      kept.push(pivot[1].trim())
    }
  }
  return kept.join(' ')
}

function extractKnownSlotValues(slotKey: string, text: string): ReadonlySet<string> | undefined {
  const positive = positiveTextForSlotValue(text)
  if (positive.length === 0) return undefined
  const values = new Set<string>()
  const collectMatches = (re: RegExp, normalize?: (raw: string) => string): void => {
    for (const match of positive.matchAll(re)) {
      const raw = match[1] ?? match[0]
      const cleaned = raw.trim().toLowerCase()
      if (cleaned.length > 0) values.add(normalize ? normalize(cleaned) : cleaned)
    }
  }

  if (slotKey === 'project:pkg-manager') {
    collectMatches(/\b(pnpm|npm|yarn|bun)\b/giu)
  } else if (slotKey.startsWith('project:port:')) {
    collectMatches(/(?:端口|port|:)\s*(\d{2,5})\b/giu)
  } else if (slotKey === 'project:build-tool') {
    collectMatches(/\b(vite|webpack|tsdown|esbuild|turbopack|rspack|rollup)\b/giu)
  } else if (slotKey === 'project:database') {
    collectMatches(
      /\b(postgres(?:ql)?|mysql|sqlite|mongodb|duckdb)\b/giu,
      val => (val === 'postgres' ? 'postgresql' : val),
    )
  } else if (slotKey === 'project:orm') {
    collectMatches(/\b(drizzle|prisma|typeorm|sequelize|sqlalchemy|mybatis)\b/giu)
  } else if (slotKey === 'project:framework:frontend') {
    collectMatches(
      /\b(next\.?js|nuxt|remix|sveltekit|astro|react|vue|angular)\b/giu,
      val => val.replaceAll('.', ''),
    )
  } else if (slotKey === 'project:framework:backend') {
    collectMatches(
      /\b(express|fastify|hono|nestjs|koa|spring\s*boot|fastapi|flask|django|gin)\b/giu,
      val => val.replaceAll(/\s+/gu, ''),
    )
  } else if (slotKey === 'project:test-runner:e2e') {
    collectMatches(/\b(playwright|cypress)\b/giu)
  } else if (slotKey === 'project:test-runner:unit') {
    collectMatches(/\b(vitest|jest|pytest|junit)\b/giu)
  } else if (slotKey === 'project:auth-impl') {
    collectMatches(
      /\b(jwt|oauth2?|oidc|session|cookie|passkey|sso|saml|basic\s*auth|bearer|keycloak|auth0|clerk)\b/giu,
      val => val.replaceAll(/\s+/gu, ''),
    )
  } else if (slotKey.startsWith('project:runtime:')) {
    collectMatches(/(?:>=?|==|v)?(\d+(?:\.\d+)*)\b/gu)
  } else {
    return undefined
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

function classifySlotRelation(a: PreparedRecord, b: PreparedRecord): 'same-value' | 'conflict-value' | 'unknown' {
  if (a.slotKey === undefined || a.slotKey !== b.slotKey) return 'unknown'
  if (a.knownSlotValues !== undefined && b.knownSlotValues !== undefined) {
    return setsEqual(a.knownSlotValues, b.knownSlotValues) ? 'same-value' : 'conflict-value'
  }
  if (hasPrefixMismatch(a.entities, b.entities, 'tech:') || hasPrefixMismatch(a.entities, b.entities, 'port:')) {
    return 'conflict-value'
  }
  const numsA = new Set(a.record.text.normalize('NFKC').match(/\b\d+(?:\.\d+)?\b/gu) ?? [])
  const numsB = new Set(b.record.text.normalize('NFKC').match(/\b\d+(?:\.\d+)?\b/gu) ?? [])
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

function extractPolarityClauses(record: MemoryRecord): readonly PolarityClause[] {
  const cleaned = stripXmlTags(record.text).normalize('NFKC')
  const rawClauses = cleaned
    .split(CONTRAST_SPLIT_RE)
    .map(part => part.trim())
    .filter(part => part.length > 0)
  if (rawClauses.length === 0) return []

  const hasCurrentClause = rawClauses.some(clause => !PAST_TENSE_PREFIX_RE.test(clause))
  const activeClauses = hasCurrentClause
    ? rawClauses.filter(clause => !PAST_TENSE_PREFIX_RE.test(clause))
    : rawClauses

  const result: PolarityClause[] = []
  for (const clause of activeClauses) {
    const withoutNegative = clause.replaceAll(NEGATIVE_POLARITY_RE, ' ')
    const hasNegative = withoutNegative !== clause
    const withoutPolarity = withoutNegative.replaceAll(AFFIRMATIVE_POLARITY_RE, ' ')
    const hasAffirmative = withoutPolarity !== withoutNegative
    if (!hasNegative && !hasAffirmative) continue
    // 单子句内否定词主导极性（避免“不再用 X”等残余片段误判为肯定）。
    const polarity: 1 | -1 = hasNegative ? -1 : 1
    const stripped = withoutPolarity.replaceAll(POLARITY_FILLER_RE, ' ').replaceAll(/\s+/gu, ' ').trim()
    const tokens = bm25TokenSet(stripped)
    // 仅提取正文内具体实体（tech/port/path），避免同宽泛 topic/tag 造成不相关条目误报冲突。
    const entities = new Set(extractEntityKeys({ text: stripped }))
    if (tokens.size === 0 && entities.size === 0) continue
    result.push({ polarity, stripped, tokens, entities })
  }
  return result
}

const PHRASE_BOUNDARY_RE = /[,，。；;！!？?、/\\|()（）「」『』《》"':：]+|(?:以及|还有|或者|[和与及跟或的了着过在把被给向对从])/gu
const ASCII_WORD_CHAR_RE = /[a-z0-9_]/iu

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
  if (start > 0 && ASCII_WORD_CHAR_RE.test(a.charAt(start)) && ASCII_WORD_CHAR_RE.test(a.charAt(start - 1))) return ''
  if (end < a.length && ASCII_WORD_CHAR_RE.test(a.charAt(end - 1)) && ASCII_WORD_CHAR_RE.test(a.charAt(end))) return ''
  return a.slice(start, end).trim()
}

function extractCommonReadablePhrases(strippedA: string, strippedB: string): string[] {
  const segsA = strippedA.split(PHRASE_BOUNDARY_RE).map(s => s.trim()).filter(s => s.length >= 2)
  const segsB = strippedB.split(PHRASE_BOUNDARY_RE).map(s => s.trim()).filter(s => s.length >= 2)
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

function formatSignalTerms(
  sharedEntities: readonly string[],
  sharedTokens: readonly string[],
  strippedA = '',
  strippedB = '',
): string {
  if (sharedEntities.length > 0) {
    const cleanEntities = [...new Set(sharedEntities.map(key => key.replace(/^[a-z]+:/u, '')))]
      .sort((a, b) => b.length - a.length || a.localeCompare(b))
    return cleanEntities.slice(0, 3).join(', ')
  }
  const phrases = extractCommonReadablePhrases(strippedA, strippedB)
  if (phrases.length > 0) {
    return phrases.slice(0, 3).join(', ')
  }
  const nonUnigrams = sharedTokens.filter(term => !term.startsWith('u:') && !term.startsWith('sym:'))
  const picked = (nonUnigrams.length > 0 ? nonUnigrams : sharedTokens.map(term => term.replace(/^u:|^sym:/u, '')))
    .filter(term => term.length > 0)
  const unique = [...new Set(picked)].sort((a, b) => b.length - a.length || a.localeCompare(b))
  return unique.slice(0, 3).join(', ')
}

function findPolarityConflictSignal(a: PreparedRecord, b: PreparedRecord): string | undefined {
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

function compareCanonicalRecords(
  a: MemoryRecord,
  b: MemoryRecord,
  pinnedFacts: ReadonlySet<MemoryId>,
  preferLongerText: boolean,
): number {
  const pinDiff = Number(pinnedFacts.has(b.factId)) - Number(pinnedFacts.has(a.factId))
  if (pinDiff !== 0) return pinDiff
  const trustDiff = trustRankOf(b) - trustRankOf(a)
  if (trustDiff !== 0) return trustDiff
  const createdDiff = compareCreatedAtDesc(a.createdAt, b.createdAt)
  if (createdDiff !== 0) return createdDiff
  if (preferLongerText) {
    const lenDiff = stripXmlTags(b.text).length - stripXmlTags(a.text).length
    if (lenDiff !== 0) return lenDiff
  }
  return a.id.localeCompare(b.id)
}

function clauseTokenCoverage(clauseTokens: ReadonlySet<string>, coveredTokens: ReadonlySet<string>): number {
  if (clauseTokens.size === 0) return 1
  let shared = 0
  for (const term of clauseTokens) {
    if (coveredTokens.has(term)) shared += 1
  }
  return shared / clauseTokens.size
}

/**
 * 基于一组重复候选记录确定性生成安全、非编造的合并草稿正文。
 * 优先选定规范主条目（置顶 > 信任等级 > 较新创建时间 > 更长正文），仅在次要条目包含未被覆盖的新增分句
 * （词项覆盖率 `< 0.85`）时追加；剥离 XML 标签、严格限定 `<= 4096` UTF-8 字节并执行 `refuseSecrets` 校验。
 *
 * @param records - 参与合并的候选记忆记录列表。
 * @param preferences - 可选置顶偏好列表，用于优先保留已置顶主条目。
 * @returns 可直接用于人工审阅合并草稿的安全正文；输入为空时返回空字符串。
 */
export function buildSafeMergeProposalText(
  records: readonly MemoryRecord[],
  preferences: readonly MemoryPreference[] = [],
): string {
  if (records.length === 0) return ''
  const pinnedFacts = new Set<MemoryId>()
  for (const pref of preferences) {
    if (pref.pinned) pinnedFacts.add(pref.factId)
  }

  const ordered = [...records].sort((a, b) => compareCanonicalRecords(a, b, pinnedFacts, true))
  const cleanedTexts = ordered.map(row => stripXmlTags(row.text)).filter(text => text.length > 0)
  const primary = cleanedTexts[0]
  if (primary === undefined) return ''

  const coveredTokens = bm25TokenSet(primary)
  const coveredCanonicals = new Set<string>()
  const primaryCanonical = canonicalFact(primary)
  if (primaryCanonical.length > 0) coveredCanonicals.add(primaryCanonical)

  let merged = truncateUtf8Bytes(primary, MAX_MERGE_PROPOSAL_BYTES)
  const useHanSeparator = /\p{Script_Extensions=Han}/u.test(merged)
  const separator = useHanSeparator ? '；' : '; '

  for (let idx = 1; idx < cleanedTexts.length; idx += 1) {
    const secondary = cleanedTexts[idx]
    if (secondary === undefined) continue
    const secondaryCanonical = canonicalFact(secondary)
    if (secondaryCanonical.length > 0 && (
      coveredCanonicals.has(secondaryCanonical) || primaryCanonical.includes(secondaryCanonical)
    )) {
      continue
    }

    const clauses = secondary
      .split(CLAUSE_SPLIT_RE)
      .map(clause => clause.trim())
      .filter(clause => clause.length > 0)

    for (const clause of clauses) {
      const clauseCanon = canonicalFact(clause)
      if (clauseCanon.length === 0) continue
      if (coveredCanonicals.has(clauseCanon) || primaryCanonical.includes(clauseCanon)) continue
      const clauseTokens = bm25TokenSet(clause)
      if (clauseTokens.size === 0) continue
      if (clauseTokenCoverage(clauseTokens, coveredTokens) >= MERGE_CLAUSE_OVERLAP_THRESHOLD) continue

      const trimmedBase = merged.replace(/[。；;，,]+$/u, '')
      const candidate = `${trimmedBase}${separator}${clause}`
      if (Buffer.byteLength(candidate, 'utf8') > MAX_MERGE_PROPOSAL_BYTES) continue
      merged = candidate
      coveredCanonicals.add(clauseCanon)
      for (const term of clauseTokens) coveredTokens.add(term)
    }
  }

  merged = truncateUtf8Bytes(merged, MAX_MERGE_PROPOSAL_BYTES)
  refuseSecrets(merged)
  return merged
}

function buildFallbackTopicBuckets(
  preparedRecords: readonly PreparedRecord[],
  coreIds: ReadonlySet<MemoryId> | undefined,
): readonly MemoryTopicBucketSummary[] {
  const groups = new Map<string, {
    readonly domain: MemoryDomain
    count: number
    coreCount: number
    readonly hints: Map<string, number>
  }>()

  for (const item of preparedRecords) {
    const rawSub = item.record.topic?.trim()
      || item.record.kind
      || (item.record.category === 'shared_experience'
        ? 'experience'
        : item.record.category === 'ai_background'
          ? 'background'
          : 'general')
    const subKey = stripXmlTags(rawSub).slice(0, 32) || 'general'
    const bucket = `${item.domain}/${subKey}`
    let group = groups.get(bucket)
    if (group === undefined) {
      group = { domain: item.domain, count: 0, coreCount: 0, hints: new Map<string, number>() }
      groups.set(bucket, group)
    }
    group.count += 1
    if (coreIds?.has(item.record.id) === true) group.coreCount += 1

    const addHint = (raw: string, weight: number): void => {
      const clean = stripXmlTags(raw).trim()
      if (clean.length < 2 || clean.length > 24) return
      group.hints.set(clean, (group.hints.get(clean) ?? 0) + weight)
    }
    for (const tag of item.record.tags ?? []) addHint(tag, 3)
    for (const entity of item.entities) addHint(entity.replace(/^[a-z]+:/u, ''), 2)
    if (group.hints.size < 4) {
      for (const term of item.tokens) {
        if (!term.startsWith('u:') && !term.startsWith('sym:')) addHint(term, 1)
      }
    }
  }

  const summaries: MemoryTopicBucketSummary[] = []
  for (const [bucket, group] of groups) {
    const topHints = [...group.hints.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map(([term]) => term)
    const hint = topHints.join(', ').slice(0, 48)
    summaries.push({
      bucket,
      domain: group.domain,
      count: group.count,
      coreCount: group.coreCount,
      hint,
    })
  }
  summaries.sort((a, b) => b.count - a.count || b.coreCount - a.coreCount || a.bucket.localeCompare(b.bucket))
  return summaries
}

class UnionFind {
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

function orderOlderNewer(a: MemoryRecord, b: MemoryRecord): readonly [MemoryRecord, MemoryRecord] {
  const diff = parseTimeMs(a.createdAt) - parseTimeMs(b.createdAt)
  if (diff !== 0) return diff < 0 ? [a, b] : [b, a]
  const isoDiff = a.createdAt.localeCompare(b.createdAt)
  if (isoDiff !== 0) return isoDiff < 0 ? [a, b] : [b, a]
  return a.id.localeCompare(b.id) <= 0 ? [a, b] : [b, a]
}

function clampCap(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback
  return Math.max(0, Math.floor(raw))
}

function appendUniquePosting(index: Map<string, number[]>, key: string, pos: number): void {
  const list = index.get(key)
  if (list === undefined) {
    index.set(key, [pos])
  } else if (list[list.length - 1] !== pos) {
    list.push(pos)
  }
}

function collectBucketDuplicateEdges(
  indices: readonly number[],
  workingPrepared: readonly PreparedRecord[],
  uf: UnionFind,
  duplicateEdges: DuplicateEdge[],
): void {
  const bucketLen = indices.length
  if (bucketLen < 2) return

  // 1a. O(N) 精确规范文本匹配：相同非空 canonical 直接与首个成员合并，与全两两连接连通分量及最优边完全等价。
  const canonicalFirstIdx = new Map<string, number>()
  for (let pos = 0; pos < bucketLen; pos += 1) {
    const idx = indices[pos]
    if (idx === undefined) continue
    const item = workingPrepared[idx]
    if (item === undefined || item.canonical.length === 0) continue
    const firstIdx = canonicalFirstIdx.get(item.canonical)
    if (firstIdx === undefined) {
      canonicalFirstIdx.set(item.canonical, idx)
    } else {
      uf.union(firstIdx, idx)
      duplicateEdges.push({ i: firstIdx, j: idx, similarity: 1, reason: 'exact' })
    }
  }

  // 1b. 精确词项倒排索引：任何非 exact 重复边必满足 jaccard >= min(NEAR, SLOT) > 0，故必至少共享 1 个 BM25 词项。
  const tokenPostings = new Map<string, { readonly postings: number[]; cursor: number }>()
  for (let pos = 0; pos < bucketLen; pos += 1) {
    const idx = indices[pos]
    if (idx === undefined) continue
    const item = workingPrepared[idx]
    if (item === undefined || item.tokens.size === 0) continue
    for (const term of item.tokens) {
      const entry = tokenPostings.get(term)
      if (entry === undefined) tokenPostings.set(term, { postings: [pos], cursor: 0 })
      else entry.postings.push(pos)
    }
  }

  const overlapCounts = new Int32Array(bucketLen)
  const touchedPositions: number[] = []

  for (let aPos = 0; aPos < bucketLen; aPos += 1) {
    const i = indices[aPos]
    if (i === undefined) continue
    const left = workingPrepared[i]
    if (left === undefined || left.tokens.size === 0) continue

    for (const term of left.tokens) {
      const entry = tokenPostings.get(term)
      if (entry === undefined) continue
      const postings = entry.postings
      let cursor = entry.cursor
      while (cursor < postings.length) {
        const posVal = postings[cursor]
        if (posVal === undefined || posVal > aPos) break
        cursor += 1
      }
      entry.cursor = cursor
      for (let p = cursor; p < postings.length; p += 1) {
        const bPos = postings[p]
        if (bPos === undefined) continue
        const prev = overlapCounts[bPos] ?? 0
        if (prev === 0) touchedPositions.push(bPos)
        overlapCounts[bPos] = prev + 1
      }
    }

    const leftSize = left.tokens.size
    for (let t = 0; t < touchedPositions.length; t += 1) {
      const bPos = touchedPositions[t]
      if (bPos === undefined) continue
      const overlap = overlapCounts[bPos] ?? 0
      overlapCounts[bPos] = 0
      if (overlap === 0) continue

      const j = indices[bPos]
      if (j === undefined) continue
      const right = workingPrepared[j]
      if (right === undefined) continue

      if (left.canonical.length > 0 && left.canonical === right.canonical) continue

      const sameSlot = left.slotKey !== undefined && left.slotKey === right.slotKey
      const requiredJaccard = sameSlot ? SLOT_DUPLICATE_JACCARD : NEAR_DUPLICATE_JACCARD
      const unionSize = leftSize + right.tokens.size - overlap
      const jaccard = unionSize === 0 ? 0 : overlap / unionSize
      if (jaccard < requiredJaccard) continue

      if (classifySlotRelation(left, right) === 'conflict-value') continue
      if (findPolarityConflictSignal(left, right) !== undefined) continue

      uf.union(i, j)
      duplicateEdges.push({
        i,
        j,
        similarity: jaccard,
        reason: jaccard >= NEAR_DUPLICATE_JACCARD ? 'near-duplicate' : 'slot',
      })
    }
    touchedPositions.length = 0
  }
}

function detectBucketPolarityConflicts(
  bucket: PolarityBucket,
  isSameDuplicateCluster: (a: MemoryId, b: MemoryId) => boolean,
  recordContradiction: (
    a: MemoryRecord,
    b: MemoryRecord,
    reason: MemoryContradictionPair['reason'],
    signal: string,
  ) => void,
): void {
  const affLen = bucket.affirmative.length
  const negLen = bucket.negative.length
  if (affLen === 0 || negLen === 0) return

  const evaluatePair = (left: PreparedRecord, right: PreparedRecord): void => {
    if (left.record.id === right.record.id) return
    if (!hasOverlappingScope(left.record.scope, right.record.scope)) return
    if (isSameDuplicateCluster(left.record.id, right.record.id)) return
    const signal = findPolarityConflictSignal(left, right)
    if (signal !== undefined) {
      recordContradiction(left.record, right.record, 'polarity-conflict', signal)
    }
  }

  if (affLen * negLen <= POLARITY_INDEX_MIN_PRODUCT) {
    for (const left of bucket.affirmative) {
      for (const right of bucket.negative) {
        evaluatePair(left, right)
      }
    }
    return
  }

  // `findPolarityConflictSignal` 仅在存在一对异极性子句共享至少 1 个词项（因 POLARITY_TOPIC_JACCARD > 0）或至少 1 个实体时命中。
  // 按 right 子句极性分别倒排索引，同时覆盖 (+1 vs -1) 与混合极性记录间的 (-1 vs +1)，确保零漏报与完全一致的遍历序。
  const negTokenPostings = new Map<string, number[]>()
  const negEntityPostings = new Map<string, number[]>()
  const posTokenPostings = new Map<string, number[]>()
  const posEntityPostings = new Map<string, number[]>()

  for (let rightIdx = 0; rightIdx < negLen; rightIdx += 1) {
    const right = bucket.negative[rightIdx]
    if (right === undefined) continue
    for (const clause of right.polarityClauses) {
      const tokenIndex = clause.polarity === -1 ? negTokenPostings : posTokenPostings
      const entityIndex = clause.polarity === -1 ? negEntityPostings : posEntityPostings
      for (const term of clause.tokens) appendUniquePosting(tokenIndex, term, rightIdx)
      for (const entity of clause.entities) appendUniquePosting(entityIndex, entity, rightIdx)
    }
  }

  const seenStamp = new Int32Array(negLen)
  let currentStamp = 0
  const candidateIndices: number[] = []

  const collectPostings = (postings: readonly number[] | undefined): void => {
    if (postings === undefined) return
    for (let p = 0; p < postings.length; p += 1) {
      const rightIdx = postings[p]
      if (rightIdx === undefined) continue
      if (seenStamp[rightIdx] === currentStamp) continue
      seenStamp[rightIdx] = currentStamp
      candidateIndices.push(rightIdx)
    }
  }

  for (const left of bucket.affirmative) {
    currentStamp += 1
    candidateIndices.length = 0
    for (const clause of left.polarityClauses) {
      const tokenIndex = clause.polarity === 1 ? negTokenPostings : posTokenPostings
      const entityIndex = clause.polarity === 1 ? negEntityPostings : posEntityPostings
      for (const term of clause.tokens) collectPostings(tokenIndex.get(term))
      for (const entity of clause.entities) collectPostings(entityIndex.get(entity))
    }
    if (candidateIndices.length > 1) {
      candidateIndices.sort((a, b) => a - b)
    }
    for (let c = 0; c < candidateIndices.length; c += 1) {
      const rightIdx = candidateIndices[c]
      if (rightIdx === undefined) continue
      const right = bucket.negative[rightIdx]
      if (right !== undefined) evaluatePair(left, right)
    }
  }
}

/**
 * 执行零 LLM 确定性记忆健康度与抗腐化审计，返回重复聚类、潜在冲突、待复核项、衰减建议及综合健康分。
 * 全程只读无副作用，绝不静默删除或改写任何用户记忆。
 *
 * @param params - 记忆记录快照、偏好表及可选范围/截断上限配置。
 * @returns 结构化的 `MemoryHealthReport` 审计报告。
 */
export function inspectMemoryHealth(params: InspectMemoryHealthParams): MemoryHealthReport {
  const safeNowMs = params.nowMs !== undefined && Number.isFinite(params.nowMs) ? params.nowMs : Date.now()
  const maxDuplicates = clampCap(params.maxDuplicates, DEFAULT_MAX_DUPLICATES)
  const maxContradictions = clampCap(params.maxContradictions, DEFAULT_MAX_CONTRADICTIONS)
  const maxAttention = clampCap(params.maxAttention, DEFAULT_MAX_ATTENTION)
  const maxRot = clampCap(params.maxRot, DEFAULT_MAX_ROT)
  const maxCodeDrifted = clampCap(params.maxCodeDrifted, DEFAULT_MAX_CODE_DRIFTED)

  const pinnedFacts = new Set<MemoryId>()
  for (const pref of params.preferences) {
    if (pref.pinned) pinnedFacts.add(pref.factId)
  }

  const isRecordValid = (record: MemoryRecord): boolean => {
    if (params.isValid !== undefined) return params.isValid(record.id)
    return record.status === 'active'
      && (record.expiresAt === undefined || Date.parse(record.expiresAt) > safeNowMs)
  }

  const activeRecords: MemoryRecord[] = []
  const allAttention: MemoryAttentionItem[] = []
  for (const record of params.records) {
    if (record.status === 'stale_suspect' || record.status === 'needs_reverify') {
      allAttention.push({
        id: record.id,
        status: record.status,
        text: formatPreviewText(record.text),
        domain: effectiveRecordDomain(record),
        createdAt: record.createdAt,
      })
    }
    if (isRecordValid(record)) {
      activeRecords.push(record)
    }
  }

  allAttention.sort((a, b) => compareCreatedAtDesc(a.createdAt, b.createdAt) || a.id.localeCompare(b.id))

  const workingPrepared: PreparedRecord[] = []
  for (const record of activeRecords) {
    if (isClosedMastery(record)) continue
    const domain = effectiveRecordDomain(record)
    const slotKey = record.slotKey ?? extractDeterministicSlotKey(record.text, domain, record.kind)
    const tokens = bm25TokenSet(record.text)
    const entities = new Set(extractEntityKeys({
      text: record.text,
      ...(record.topic === undefined ? {} : { topic: record.topic }),
      ...(record.globs === undefined ? {} : { globs: record.globs }),
      ...(record.tags === undefined ? {} : { tags: record.tags }),
      ...(slotKey === undefined ? {} : { slotKey }),
    }))
    const knownSlotValues = slotKey === undefined ? undefined : extractKnownSlotValues(slotKey, record.text)
    const polarityClauses = extractPolarityClauses(record)
    workingPrepared.push({
      record,
      domain,
      canonical: canonicalFact(record.text),
      slotKey,
      tokens,
      entities,
      knownSlotValues,
      polarityClauses,
    })
  }

  // 1. 重复聚类检测（按精确 scope + category 分组，Union-Find 合并连通分量）
  const uf = new UnionFind(workingPrepared.length)
  const duplicateEdges: DuplicateEdge[] = []
  const scopeCategoryGroups = new Map<string, number[]>()
  for (let idx = 0; idx < workingPrepared.length; idx += 1) {
    const item = workingPrepared[idx]
    if (item === undefined) continue
    const groupKey = `${scopeBucketKey(item.record.scope)}\0${item.record.category}`
    const bucket = scopeCategoryGroups.get(groupKey)
    if (bucket === undefined) scopeCategoryGroups.set(groupKey, [idx])
    else bucket.push(idx)
  }

  for (const indices of scopeCategoryGroups.values()) {
    collectBucketDuplicateEdges(indices, workingPrepared, uf, duplicateEdges)
  }

  const componentMembers = new Map<number, number[]>()
  for (let idx = 0; idx < workingPrepared.length; idx += 1) {
    const root = uf.find(idx)
    const members = componentMembers.get(root)
    if (members === undefined) componentMembers.set(root, [idx])
    else members.push(idx)
  }

  const componentBestEdge = new Map<number, { readonly similarity: number; readonly reason: MemoryDuplicateCluster['reason'] }>()
  const reasonPriority: Readonly<Record<MemoryDuplicateCluster['reason'], number>> = {
    exact: 3,
    'near-duplicate': 2,
    slot: 1,
  }
  for (const edge of duplicateEdges) {
    const root = uf.find(edge.i)
    const prev = componentBestEdge.get(root)
    if (
      prev === undefined
      || edge.similarity > prev.similarity
      || (edge.similarity === prev.similarity && reasonPriority[edge.reason] > reasonPriority[prev.reason])
    ) {
      componentBestEdge.set(root, { similarity: edge.similarity, reason: edge.reason })
    }
  }

  const duplicateClusterOfId = new Map<MemoryId, string>()
  const allDuplicates: MemoryDuplicateCluster[] = []
  for (const [root, memberIndices] of componentMembers) {
    if (memberIndices.length < 2) continue
    const records = memberIndices
      .map(idx => workingPrepared[idx]?.record)
      .filter((row): row is MemoryRecord => row !== undefined)
    records.sort((a, b) => compareCanonicalRecords(a, b, pinnedFacts, false))
    const canonical = records[0]
    if (canonical === undefined) continue

    let suggestedMergedText: string
    try {
      suggestedMergedText = buildSafeMergeProposalText(records, params.preferences)
    } catch {
      continue
    }
    const best = componentBestEdge.get(root) ?? { similarity: NEAR_DUPLICATE_JACCARD, reason: 'near-duplicate' as const }
    const key = `dup:${canonical.id}`
    for (const row of records) duplicateClusterOfId.set(row.id, key)

    allDuplicates.push({
      key,
      canonicalId: canonical.id,
      memberIds: records.map(row => row.id),
      previews: records.map(row => ({ id: row.id, text: formatPreviewText(row.text) })),
      similarity: Math.round(best.similarity * 1000) / 1000,
      reason: best.reason,
      suggestedMergedText,
    })
  }

  allDuplicates.sort(
    (a, b) => b.memberIds.length - a.memberIds.length
      || b.similarity - a.similarity
      || a.key.localeCompare(b.key),
  )

  // 2. 潜在冲突检测（排除同重复聚类对；仅检查同范围或 global↔workspace 交叠范围）
  const allContradictions: MemoryContradictionPair[] = []
  const seenConflictPairs = new Set<string>()

  const isSameDuplicateCluster = (a: MemoryId, b: MemoryId): boolean => {
    const clusterA = duplicateClusterOfId.get(a)
    return clusterA !== undefined && clusterA === duplicateClusterOfId.get(b)
  }

  const recordContradiction = (
    a: MemoryRecord,
    b: MemoryRecord,
    reason: MemoryContradictionPair['reason'],
    signal: string,
  ): void => {
    const [older, newer] = orderOlderNewer(a, b)
    const key = `conflict:${older.id}:${newer.id}`
    if (seenConflictPairs.has(key)) return
    seenConflictPairs.add(key)
    allContradictions.push({
      key,
      olderId: older.id,
      newerId: newer.id,
      olderText: formatPreviewText(older.text),
      newerText: formatPreviewText(newer.text),
      reason,
      signal,
    })
  }

  // 2a. 同槽冲突（slot-conflict）
  const slotGroups = new Map<string, PreparedRecord[]>()
  for (const item of workingPrepared) {
    if (item.slotKey === undefined || item.slotKey.length === 0) continue
    const list = slotGroups.get(item.slotKey)
    if (list === undefined) slotGroups.set(item.slotKey, [item])
    else list.push(item)
  }

  for (const [slotKey, group] of slotGroups) {
    if (group.length < 2) continue
    for (let i = 0; i < group.length; i += 1) {
      const left = group[i]
      if (left === undefined) continue
      for (let j = i + 1; j < group.length; j += 1) {
        const right = group[j]
        if (right === undefined) continue
        if (!hasOverlappingScope(left.record.scope, right.record.scope)) continue
        if (isSameDuplicateCluster(left.record.id, right.record.id)) continue
        if (left.canonical === right.canonical) continue
        const relation = classifySlotRelation(left, right)
        if (relation === 'same-value') continue
        const jaccard = computeJaccard(left.tokens, right.tokens)
        if (relation === 'conflict-value' || jaccard < NEAR_DUPLICATE_JACCARD) {
          recordContradiction(left.record, right.record, 'slot-conflict', slotKey)
        }
      }
    }
  }

  // 2b. 双语同主题正反极性冲突（polarity-conflict）
  const polarityGroups = new Map<string, PolarityBucket>()
  for (const item of workingPrepared) {
    if (item.polarityClauses.length === 0) continue
    const hasAff = item.polarityClauses.some(clause => clause.polarity === 1)
    const hasNeg = item.polarityClauses.some(clause => clause.polarity === -1)
    if (!hasAff && !hasNeg) continue
    const groupKey = `${item.record.category}\0${item.domain}`
    let bucket = polarityGroups.get(groupKey)
    if (bucket === undefined) {
      bucket = { affirmative: [], negative: [] }
      polarityGroups.set(groupKey, bucket)
    }
    if (hasAff) bucket.affirmative.push(item)
    if (hasNeg) bucket.negative.push(item)
  }

  for (const bucket of polarityGroups.values()) {
    detectBucketPolarityConflicts(bucket, isSameDuplicateCluster, recordContradiction)
  }

  const contradictionRank: Readonly<Record<MemoryContradictionPair['reason'], number>> = {
    'slot-conflict': 2,
    'polarity-conflict': 1,
  }
  allContradictions.sort(
    (a, b) => contradictionRank[b.reason] - contradictionRank[a.reason] || a.key.localeCompare(b.key),
  )

  // 3. 抗腐化候选项检测（严格只读建议：豁免置顶、不变量与已掌握/已解决条目）
  interface ScoredRotCandidate {
    readonly item: MemoryRotCandidate
    readonly rawRetention: number
  }
  const allRotScored: ScoredRotCandidate[] = []
  for (const prepared of workingPrepared) {
    const record = prepared.record
    if (pinnedFacts.has(record.factId) || isInvariantRecord(record)) continue
    const rawRetention = computeEbbinghausScore(record, false, safeNowMs)
    const rawAnchorMs = Date.parse(record.lastUsedAt || record.createdAt)
    const idleDays = Number.isFinite(rawAnchorMs) ? Math.floor(Math.max(0, safeNowMs - rawAnchorMs) / DAY_MS) : 0
    let reason: MemoryRotCandidate['reason'] | undefined
    if (
      rawRetention < ROT_LOW_RETENTION_THRESHOLD
      && idleDays >= ROT_LOW_RETENTION_MIN_IDLE_DAYS
      && record.useCount <= 1
    ) {
      reason = 'low-retention'
    } else if (
      record.scope.kind === 'session'
      && idleDays >= ROT_STALE_SESSION_MIN_IDLE_DAYS
      && record.useCount === 0
    ) {
      reason = 'stale-session'
    }
    if (reason === undefined) continue
    const clampedRetention = Math.min(1, Math.max(0, Math.round(rawRetention * 1000) / 1000))
    allRotScored.push({
      rawRetention,
      item: {
        id: record.id,
        text: formatPreviewText(record.text),
        domain: prepared.domain,
        scopeKind: record.scope.kind,
        retention: clampedRetention,
        idleDays,
        useCount: record.useCount,
        reason,
      },
    })
  }

  allRotScored.sort(
    (a, b) => a.rawRetention - b.rawRetention
      || b.item.idleDays - a.item.idleDays
      || a.item.id.localeCompare(b.item.id),
  )
  const allRot = allRotScored.map(entry => entry.item)

  // 3b. 代码锚定活性漂移检测（严格只读告警：绝不静默删除或篡改记忆记录）
  interface ScoredCodeDriftedItem {
    readonly createdAt: string
    readonly item: MemoryCodeDriftedItem
  }
  const allCodeDriftedScored: ScoredCodeDriftedItem[] = []
  if (params.findCodeDriftedPaths !== undefined) {
    for (const prepared of workingPrepared) {
      const missingPaths = params.findCodeDriftedPaths(prepared.record)
      if (missingPaths === undefined || missingPaths.length === 0) continue
      allCodeDriftedScored.push({
        createdAt: prepared.record.createdAt,
        item: {
          id: prepared.record.id,
          text: formatPreviewText(prepared.record.text),
          domain: prepared.domain,
          scopeKind: prepared.record.scope.kind,
          missingPaths: [...missingPaths],
        },
      })
    }
  }
  allCodeDriftedScored.sort(
    (a, b) => compareCreatedAtDesc(a.createdAt, b.createdAt) || a.item.id.localeCompare(b.item.id),
  )
  const allCodeDrifted = allCodeDriftedScored.map(entry => entry.item)

  // 4. 第三层主题目录汇总（支持复用外部 buildMemoryTopicDirectory 输出或独立计算）
  const allTopicBuckets = params.topicBuckets !== undefined
    ? [...params.topicBuckets]
    : buildFallbackTopicBuckets(workingPrepared, params.coreIds)
  const boundedTopicBuckets = allTopicBuckets.slice(0, MAX_TOPIC_BUCKETS)

  let coreCoveredCount = 0
  if (params.coreIds !== undefined) {
    for (const record of activeRecords) {
      if (params.coreIds.has(record.id)) coreCoveredCount += 1
    }
  } else if (params.topicBuckets !== undefined) {
    const summed = params.topicBuckets.reduce((sum, bucket) => sum + Math.max(0, bucket.coreCount), 0)
    coreCoveredCount = Math.min(activeRecords.length, summed)
  }
  const indexedOverflowCount = Math.max(0, activeRecords.length - coreCoveredCount)

  // 5. 综合健康分（0–100）与评级
  const duplicateClusterCount = allDuplicates.length
  const contradictionCount = allContradictions.length
  const attentionCount = allAttention.length
  const rotCandidateCount = allRot.length
  const codeDriftedCount = allCodeDrifted.length
  const rawScore = 100
    - Math.min(30, contradictionCount * 12)
    - Math.min(25, duplicateClusterCount * 7)
    - Math.min(25, attentionCount * 6)
    - Math.min(20, rotCandidateCount * 3)
    - Math.min(20, codeDriftedCount * 5)
  const score = Math.max(0, Math.min(100, Math.round(rawScore)))
  const grade: MemoryHealthGrade = score >= 80 ? 'healthy' : score >= 55 ? 'attention' : 'rot_risk'

  return {
    generatedAt: new Date(safeNowMs).toISOString(),
    score,
    grade,
    summary: {
      activeCount: activeRecords.length,
      coreCoveredCount,
      indexedOverflowCount,
      topicBucketCount: allTopicBuckets.length,
      duplicateClusterCount,
      contradictionCount,
      attentionCount,
      rotCandidateCount,
      ...(codeDriftedCount > 0 ? { codeDriftedCount } : {}),
    },
    duplicates: allDuplicates.slice(0, maxDuplicates),
    contradictions: allContradictions.slice(0, maxContradictions),
    needsAttention: allAttention.slice(0, maxAttention),
    rotCandidates: allRot.slice(0, maxRot),
    ...(codeDriftedCount > 0 ? { codeDrifted: allCodeDrifted.slice(0, maxCodeDrifted) } : {}),
    topicBuckets: boundedTopicBuckets,
  }
}
