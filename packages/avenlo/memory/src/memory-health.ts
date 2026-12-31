/**
 * 零 LLM、确定性、纯本地记忆健康度与抗腐化审计引擎（<5ms）。
 * 严格无环：仅复用词法分词、演化规范化、确定性槽位/实体抽取与艾宾浩斯评分原语，绝不导入 `store.ts`。
 */
import { canonicalFact, refuseSecrets } from './evolution.ts'
import { extractDeterministicSlotKey, extractEntityKeys } from './fsrs.ts'
import { pickDefined, sameMemoryScope, trustRankOf } from './internal-helpers.ts'
import {
  addBucketItem, bm25TokenSet, classifySlotRelation, CLAUSE_SPLIT_RE, computeJaccard,
  extractKnownSlotValues, extractPolarityClauses, findPolarityConflictSignal, formatPreviewText,
  type PolarityClause, stripEntityNamespacePrefix, stripTrailingChars, stripXmlTags,
  truncateUtf8Graphemes, UnionFind,
} from './memory-health-helpers.ts'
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
  MemoryRecord,
  MemoryRotCandidate,
  MemoryScope,
  MemoryTopicBucketSummary,
} from './types.ts'

const DAY_MS = 86_400_000
const MAX_MERGE_PROPOSAL_BYTES = 4096
const MAX_TOPIC_BUCKETS = 12
const DEFAULT_MAX_DUPLICATES = 12
const DEFAULT_MAX_CONTRADICTIONS = 12
const DEFAULT_MAX_ATTENTION = 20
const DEFAULT_MAX_ROT = 20
const DEFAULT_MAX_CODE_DRIFTED = 20
const NEAR_DUPLICATE_JACCARD = 0.72
const SLOT_DUPLICATE_JACCARD = 0.55
const MERGE_CLAUSE_OVERLAP_THRESHOLD = 0.85
const POLARITY_INDEX_MIN_PRODUCT = 64
const ROT_LOW_RETENTION_THRESHOLD = 0.28
const ROT_LOW_RETENTION_MIN_IDLE_DAYS = 45
const ROT_STALE_SESSION_MIN_IDLE_DAYS = 30

const HAN_TEST_RE = /\p{Script_Extensions=Han}/u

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

function parseTimeMs(iso: string): number {
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : 0
}

function compareCreatedAtDesc(a: string, b: string): number {
  const diff = parseTimeMs(b) - parseTimeMs(a)
  return diff !== 0 ? diff : b.localeCompare(a)
}

function hasOverlappingScope(a: MemoryScope, b: MemoryScope): boolean {
  return sameMemoryScope(a, b)
}

function isClosedMastery(record: Pick<MemoryRecord, 'mastery'>): boolean {
  return record.mastery === 'mastered' || record.mastery === 'resolved'
}

const MERGE_TRAILING_PUNCT = new Set(['。', '；', ';', '，', ','])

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

/** 基于一组重复候选记录确定性生成安全、非编造的合并草稿正文（剥离 XML、<=4096 字节、`refuseSecrets`）。 */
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

  let merged = truncateUtf8Graphemes(primary, MAX_MERGE_PROPOSAL_BYTES)
  const useHanSeparator = HAN_TEST_RE.test(merged)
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

      const trimmedBase = stripTrailingChars(merged, MERGE_TRAILING_PUNCT)
      const candidate = `${trimmedBase}${separator}${clause}`
      if (Buffer.byteLength(candidate, 'utf8') > MAX_MERGE_PROPOSAL_BYTES) continue
      merged = candidate
      coveredCanonicals.add(clauseCanon)
      for (const term of clauseTokens) coveredTokens.add(term)
    }
  }

  merged = truncateUtf8Graphemes(merged, MAX_MERGE_PROPOSAL_BYTES)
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
    for (const entity of item.entities) addHint(stripEntityNamespacePrefix(entity), 2)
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

/** 执行零 LLM 确定性记忆健康度与抗腐化审计，全程只读无副作用。 */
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
      ...pickDefined({ topic: record.topic, globs: record.globs, tags: record.tags, slotKey }),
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
    const scope = item.record.scope
    const scopeKey = scope.kind === 'global' ? 'global' : scope.kind === 'workspace' ? `workspace:${scope.workspaceId}` : `session:${scope.sessionId}`
    addBucketItem(scopeCategoryGroups, `${scopeKey}\0${item.record.category}`, idx)
  }
  for (const indices of scopeCategoryGroups.values()) collectBucketDuplicateEdges(indices, workingPrepared, uf, duplicateEdges)

  const componentMembers = new Map<number, number[]>()
  for (let idx = 0; idx < workingPrepared.length; idx += 1) addBucketItem(componentMembers, uf.find(idx), idx)

  const componentBestEdge = new Map<number, { readonly similarity: number; readonly reason: MemoryDuplicateCluster['reason'] }>()
  const reasonPriority: Readonly<Record<MemoryDuplicateCluster['reason'], number>> = { exact: 3, 'near-duplicate': 2, slot: 1 }
  for (const edge of duplicateEdges) {
    const root = uf.find(edge.i)
    const prev = componentBestEdge.get(root)
    if (
      prev === undefined || edge.similarity > prev.similarity
      || (edge.similarity === prev.similarity && reasonPriority[edge.reason] > reasonPriority[prev.reason])
    ) {
      componentBestEdge.set(root, { similarity: edge.similarity, reason: edge.reason })
    }
  }

  const duplicateClusterOfId = new Map<MemoryId, string>()
  const allDuplicates: MemoryDuplicateCluster[] = []
  for (const [root, memberIndices] of componentMembers) {
    if (memberIndices.length < 2) continue
    const records = memberIndices.map(idx => workingPrepared[idx]?.record).filter((row): row is MemoryRecord => row !== undefined)
    records.sort((a, b) => compareCanonicalRecords(a, b, pinnedFacts, false))
    const canonical = records[0]
    if (canonical === undefined) continue
    let suggestedMergedText: string
    try { suggestedMergedText = buildSafeMergeProposalText(records, params.preferences) } catch { continue }
    const best = componentBestEdge.get(root) ?? { similarity: NEAR_DUPLICATE_JACCARD, reason: 'near-duplicate' as const }
    const key = `dup:${canonical.id}`
    for (const row of records) duplicateClusterOfId.set(row.id, key)
    allDuplicates.push({
      key, canonicalId: canonical.id, memberIds: records.map(row => row.id),
      previews: records.map(row => ({ id: row.id, text: formatPreviewText(row.text) })),
      similarity: Math.round(best.similarity * 1000) / 1000, reason: best.reason, suggestedMergedText,
    })
  }
  allDuplicates.sort((a, b) => b.memberIds.length - a.memberIds.length || b.similarity - a.similarity || a.key.localeCompare(b.key))

  // 2. 潜在冲突检测（排除同重复聚类对；仅检查同范围或 global↔workspace 交叠范围）
  const allContradictions: MemoryContradictionPair[] = []
  const seenConflictPairs = new Set<string>()
  const isSameDuplicateCluster = (a: MemoryId, b: MemoryId): boolean => {
    const clusterA = duplicateClusterOfId.get(a)
    return clusterA !== undefined && clusterA === duplicateClusterOfId.get(b)
  }
  const recordContradiction = (a: MemoryRecord, b: MemoryRecord, reason: MemoryContradictionPair['reason'], signal: string): void => {
    const [older, newer] = orderOlderNewer(a, b)
    const key = `conflict:${older.id}:${newer.id}`
    if (seenConflictPairs.has(key)) return
    seenConflictPairs.add(key)
    allContradictions.push({
      key, olderId: older.id, newerId: newer.id,
      olderText: formatPreviewText(older.text), newerText: formatPreviewText(newer.text), reason, signal,
    })
  }

  // 2a. 同槽冲突（slot-conflict）
  const slotGroups = new Map<string, PreparedRecord[]>()
  for (const item of workingPrepared) {
    if (item.slotKey !== undefined && item.slotKey.length > 0) addBucketItem(slotGroups, item.slotKey, item)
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
      ...pickDefined({ codeDriftedCount: codeDriftedCount > 0 ? codeDriftedCount : undefined }),
    },
    duplicates: allDuplicates.slice(0, maxDuplicates),
    contradictions: allContradictions.slice(0, maxContradictions),
    needsAttention: allAttention.slice(0, maxAttention),
    rotCandidates: allRot.slice(0, maxRot),
    ...pickDefined({ codeDrifted: codeDriftedCount > 0 ? allCodeDrifted.slice(0, maxCodeDrifted) : undefined }),
    topicBuckets: boundedTopicBuckets,
  }
}
