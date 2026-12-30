/**
 * 级联遗忘墓碑（Cascading Forget Tombstones）与 MemR³ 四态元认知认知门控（4-State Epistemic Gate）。
 * 磁盘仅保存标准化 SHA-256 内容哈希与词元双元组（token-bigram）摘要，绝不留存明文秘钥；
 * 在召回与自动抽取阶段防复活，并在存在冲突/已遗忘/缺失个人事实时显式拒答或澄清。
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { openCoreDb, resolveCoreDbPath, type AvenloCoreDbService } from './core-db.ts'
import { canonicalFact } from './evolution.ts'
import { extractEntityKeys, normalizeFactSlotKey } from './fsrs.ts'
import { escapeXmlAngles, isPlainRecord, pickDefined, sliceSafeUtf16, stripUnsafeControlChars } from './internal-helpers.ts'
import { personalFactRecallKeywords } from './personal-fact-query.ts'
import type { MemoryCategory, MemoryContradictionPair, MemoryRecord, MemoryScope } from './types.ts'

/** 单条不可逆防复活墓碑摘要（零明文）。 */
export interface MemoryTombstoneEntry {
  readonly id: string
  readonly contentHash: string
  readonly shingleDigests: readonly string[]
  readonly entityKeyHashes?: readonly string[]
  readonly forgottenAt: string
  readonly scopeKey: string
  readonly memoryIds?: readonly string[]
  readonly category?: MemoryCategory
  readonly reason?: string
}

/** 写入墓碑时所需的最小记忆字段切片（可选附带实体上下文用于零明文实体哈希）。 */
export type TombstoneForgetInput = Pick<MemoryRecord, 'id' | 'text' | 'scope' | 'category'> & {
  readonly topic?: string
  readonly tags?: readonly string[]
  readonly globs?: readonly string[]
  readonly entityKeys?: readonly string[]
}

/** 四态元认知认知门控分类。 */
export type EpistemicRecallStatus =
  | 'GROUNDED_HIGH'
  | 'CONFLICTING_EVIDENCE'
  | 'FORGOTTEN_TOMBSTONE'
  | 'LOW_EVIDENCE_ABSTAIN'

/** 四态元认知门控详细评估结果。 */
export interface EpistemicRecallEvaluation {
  readonly status: EpistemicRecallStatus
  readonly shouldAskPersonalFact: boolean
  readonly matchedTombstone?: MemoryTombstoneEntry
  readonly conflictingHits?: readonly [MemoryRecord, MemoryRecord]
  readonly guidance?: string
}

const MAX_TOMBSTONES = 2000

const SHINGLE_STOPWORDS = new Set([
  '我的', '你的', '他的', '她的', '我们', '自己', '什么', '多少', '哪个', '哪些', '哪里',
  '在哪', '是否', '有没有', '是不是', '怎么', '怎样', '为何', '为什么', '之前', '以前',
  '曾经', '现在', '目前', '请问', '告诉', '记得', '遗忘', '忘记', '删除', '记住', '记录',
  'the', 'is', 'are', 'was', 'were', 'am', 'my', 'your', 'our', 'what', 'which', 'who',
  'where', 'when', 'how', 'did', 'do', 'does', 'have', 'has', 'had', 'tell', 'remember', 'forget',
])

const PERSONAL_FACT_QUERY_RE = new RegExp([
  String.raw`(?:(?:我|咱|本人).{0,24}(?:吗|呢|什么|多少|哪(?:里|儿|个|些|家)?|谁|几|是否|有没有|是不是|还是))`,
  String.raw`|(?:你还?记得我.{1,24}|我(?:的)?.{1,12}(?:是什么|是多少|叫什么|在哪|几个|哪家|哪个))`,
  String.raw`|\b(?:what\s+(?:is\s+my|am\s+i)|where\s+do\s+i|am\s+i\s+(?:allergic|from|living|working)|do\s+i\s+(?:have|live|use|prefer|like)|did\s+i\s+(?:tell|say)|remember\s+my)\b`,
].join(''), 'iu')

const NEGATION_CUES_RE = /(?:不(?:喜欢|用|要|喝|吃|住|再|去)|讨厌|忌口|过敏|禁用|避免|never|hate|avoid|no\s+longer|allergic|don't)/iu
const CONDITIONAL_QUALIFIER_RE = /(?:晚上|早上|白天|周末|工作日|平时|工作时|出差时|学习时|做题时|写代码时)/gu
const setsDiverge = (a: Iterable<string>, b: Iterable<string>): boolean => {
  const sa = new Set(a), sb = new Set(b)
  return (sa.size > 0 || sb.size > 0) && (sa.size !== sb.size || [...sa].some(v => !sb.has(v)))
}
const hasDistinctConditionOrQualifier = (a: MemoryRecord, b: MemoryRecord): boolean => {
  const norm = (list?: readonly string[]) => (list ?? []).map(c => c.trim().toLowerCase()).filter(Boolean)
  return setsDiverge(norm(a.beliefState?.conditions), norm(b.beliefState?.conditions))
    || setsDiverge(a.text.match(CONDITIONAL_QUALIFIER_RE) ?? [], b.text.match(CONDITIONAL_QUALIFIER_RE) ?? [])
}

const MAX_SHINGLE_DIGEST_CACHE = 4096
const shingleDigestCache = new Map<string, string>()

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function shingleDigestHex(key: string): string {
  const cached = shingleDigestCache.get(key)
  if (cached !== undefined) return cached
  const digest = sha256Hex(key).slice(0, 16)
  if (shingleDigestCache.size >= MAX_SHINGLE_DIGEST_CACHE) {
    const oldest = shingleDigestCache.keys().next().value
    if (oldest !== undefined) shingleDigestCache.delete(oldest)
  }
  shingleDigestCache.set(key, digest)
  return digest
}

const ZERO_WIDTH_FORMAT_RE = /\p{Default_Ignorable_Code_Point}/gu

function stripFormatChars(text: string): string {
  return text.replace(ZERO_WIDTH_FORMAT_RE, '')
}

function normalizeForHash(text: string): string {
  return canonicalFact(stripFormatChars(text))
    .normalize('NFKC')
    .replace(ZERO_WIDTH_FORMAT_RE, '')
    .toLowerCase()
    .replace(/[\s，。！？、；："'`~()[\]{}<>《》【】,.!?;:]+/gu, ' ')
    .trim()
}

function extractShingleDigests(text: string): string[] {
  const cleaned = stripFormatChars(text)
    .normalize('NFKC')
    .replace(ZERO_WIDTH_FORMAT_RE, '')
    .toLowerCase()
    .replace(/(?:^|[\s，。！？、；：])(?:用户(?!名|端|组|量|数)(?:的)?|咱(?:的)?|我(?!们)(?:的)?)/gu, ' ')
    .replace(/(?:请问|告诉我|你还记得|我之前|什么是|是多少|是什么|在哪儿|在哪里|吗|呢|吧|啊)/gu, ' ')
  const digests = new Set<string>()

  const latinWords = (cleaned.match(/[a-z0-9._@-]{2,}/gu) ?? []).filter(w => !SHINGLE_STOPWORDS.has(w))
  for (let i = 0; i < latinWords.length; i += 1) {
    const word = latinWords[i]
    if (word === undefined) continue
    digests.add(shingleDigestHex(`tok:${word}`))
    const nextWord = latinWords[i + 1]
    if (nextWord !== undefined) digests.add(shingleDigestHex(`bi:${word}_${nextWord}`))
  }

  for (const hanSpan of cleaned.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    if (hanSpan.length <= 2) {
      if (!SHINGLE_STOPWORDS.has(hanSpan)) digests.add(shingleDigestHex(`han:${hanSpan}`))
      continue
    }
    for (let i = 0; i <= hanSpan.length - 2; i += 1) {
      const bg = hanSpan.slice(i, i + 2)
      if (!SHINGLE_STOPWORDS.has(bg)) digests.add(shingleDigestHex(`han:${bg}`))
    }
  }
  return [...digests].slice(0, 48)
}

/** 序列化记忆作用域键。 */
export function formatTombstoneScopeKey(scope?: MemoryScope): string {
  if (scope === undefined || scope.kind === 'global') return 'global'
  return scope.kind === 'workspace' ? `workspace:${scope.workspaceId}` : `session:${scope.sessionId}`
}

function createScopeMatcher(
  targetScope?: MemoryScope,
  extraSessionId?: string,
  extraWorkspaceId?: string,
): (tombstoneScopeKey: string) => boolean {
  if (targetScope === undefined) return () => true
  const targetKey = formatTombstoneScopeKey(targetScope)
  if (targetKey === 'global') return () => true
  const extraSessionKey = extraSessionId === undefined ? undefined : `session:${extraSessionId}`
  const extraWorkspaceKey = extraWorkspaceId === undefined ? undefined : `workspace:${extraWorkspaceId}`
  return (tombstoneScopeKey: string): boolean => tombstoneScopeKey === 'global'
    || tombstoneScopeKey === targetKey
    || (extraSessionKey !== undefined && tombstoneScopeKey === extraSessionKey)
    || (extraWorkspaceKey !== undefined && tombstoneScopeKey === extraWorkspaceKey)
}

function collectAllowedScopeKeys(
  targetScope?: MemoryScope,
  extraSessionId?: string,
  extraWorkspaceId?: string,
): readonly string[] | undefined {
  if (targetScope === undefined) return undefined
  const targetKey = formatTombstoneScopeKey(targetScope)
  if (targetKey === 'global') return undefined
  const keys = ['global', targetKey]
  if (extraSessionId !== undefined) {
    const k = `session:${extraSessionId}`
    if (!keys.includes(k)) keys.push(k)
  }
  if (extraWorkspaceId !== undefined) {
    const k = `workspace:${extraWorkspaceId}`
    if (!keys.includes(k)) keys.push(k)
  }
  return keys
}

interface TombstoneInvertedIndex {
  readonly byContentHash: Map<string, number[]>
  readonly byShingle: Map<string, number[]>
  readonly byScopeShingle: Map<string, Map<string, number[]>>
}

const tombstoneIndexCache = new WeakMap<readonly MemoryTombstoneEntry[], TombstoneInvertedIndex>()

function getTombstoneIndex(entries: readonly MemoryTombstoneEntry[]): TombstoneInvertedIndex {
  const cached = tombstoneIndexCache.get(entries)
  if (cached !== undefined) return cached
  const byContentHash = new Map<string, number[]>()
  const byShingle = new Map<string, number[]>()
  const byScopeShingle = new Map<string, Map<string, number[]>>()
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    if (entry === undefined) continue
    const hashBucket = byContentHash.get(entry.contentHash)
    if (hashBucket === undefined) byContentHash.set(entry.contentHash, [i])
    else hashBucket.push(i)
    let scopeMap = byScopeShingle.get(entry.scopeKey)
    if (scopeMap === undefined) {
      scopeMap = new Map<string, number[]>()
      byScopeShingle.set(entry.scopeKey, scopeMap)
    }
    for (const digest of entry.shingleDigests) {
      const shingleBucket = byShingle.get(digest)
      if (shingleBucket === undefined) byShingle.set(digest, [i])
      else shingleBucket.push(i)
      const scopeBucket = scopeMap.get(digest)
      if (scopeBucket === undefined) scopeMap.set(digest, [i])
      else scopeBucket.push(i)
    }
  }
  const built: TombstoneInvertedIndex = { byContentHash, byShingle, byScopeShingle }
  tombstoneIndexCache.set(entries, built)
  return built
}

/** 检测输入是否为询问个人已记住事实的提问（非个人提问不会触发盲目拒答）。 */
export function detectPersonalFactQuery(query: string): boolean {
  const trimmed = query.trim()
  if (trimmed.length < 3) return false
  return PERSONAL_FACT_QUERY_RE.test(trimmed) || personalFactRecallKeywords(trimmed).length > 0
}

/** 校验候选记忆文本是否命中任意有效墓碑（利用倒排索引实现 <1ms 检索，禁止自动抽取或做梦整理复活已遗忘内容）。 */
export function isTombstonedMemoryText(
  text: string,
  tombstones: readonly MemoryTombstoneEntry[],
  scope?: MemoryScope,
  options: { readonly sessionId?: string; readonly workspaceId?: string } = {},
): boolean {
  if (tombstones.length === 0) return false
  const norm = normalizeForHash(text)
  if (norm.length === 0) return false
  const matchesScope = createScopeMatcher(scope, options.sessionId, options.workspaceId)
  const contentHash = sha256Hex(norm)
  const index = getTombstoneIndex(tombstones)

  const hashMatches = index.byContentHash.get(contentHash)
  if (hashMatches !== undefined) {
    for (const idx of hashMatches) {
      const entry = tombstones[idx]
      if (entry !== undefined && matchesScope(entry.scopeKey)) {
        return true
      }
    }
  }
  const candShingles = new Set(extractShingleDigests(text))
  if (candShingles.size === 0) return false

  const allowedScopes = collectAllowedScopeKeys(scope, options.sessionId, options.workspaceId)
  const sharedCounts = new Map<number, number>()
  if (allowedScopes !== undefined) {
    for (const scopeKey of allowedScopes) {
      const scopeMap = index.byScopeShingle.get(scopeKey)
      if (scopeMap === undefined) continue
      for (const digest of candShingles) {
        const bucket = scopeMap.get(digest)
        if (bucket === undefined) continue
        for (const idx of bucket) {
          sharedCounts.set(idx, (sharedCounts.get(idx) ?? 0) + 1)
        }
      }
    }
  } else {
    for (const digest of candShingles) {
      const bucket = index.byShingle.get(digest)
      if (bucket === undefined) continue
      for (const idx of bucket) {
        sharedCounts.set(idx, (sharedCounts.get(idx) ?? 0) + 1)
      }
    }
  }
  for (const [idx, shared] of sharedCounts.entries()) {
    const entry = tombstones[idx]
    if (entry === undefined) continue
    const minSize = Math.min(candShingles.size, entry.shingleDigests.length)
    const unionSize = candShingles.size + entry.shingleDigests.length - shared
    const ratio = minSize === 0 ? 0 : shared / minSize
    const jaccard = unionSize === 0 ? 0 : shared / unionSize
    if ((shared >= 2 && ratio >= 0.5 && jaccard >= 0.45) || (shared === 1 && minSize === 1 && candShingles.size === 1)) {
      return true
    }
  }
  return false
}

interface TombstoneMatchResult {
  readonly entry: MemoryTombstoneEntry
  readonly matchStrength: number
  readonly exactHash: boolean
}

function findBestTombstoneMatch(
  query: string,
  tombstones: readonly MemoryTombstoneEntry[],
  scope?: MemoryScope,
  options: { readonly sessionId?: string; readonly workspaceId?: string } = {},
): TombstoneMatchResult | undefined {
  if (tombstones.length === 0) return undefined
  const norm = normalizeForHash(query)
  if (norm.length === 0) return undefined
  const matchesScope = createScopeMatcher(scope, options.sessionId, options.workspaceId)
  const queryHash = sha256Hex(norm)
  const index = getTombstoneIndex(tombstones)

  const exactMatches = index.byContentHash.get(queryHash)
  if (exactMatches !== undefined) {
    for (const idx of exactMatches) {
      const entry = tombstones[idx]
      if (entry !== undefined && matchesScope(entry.scopeKey)) {
        return { entry, matchStrength: 1, exactHash: true }
      }
    }
  }
  const queryShingles = new Set(extractShingleDigests(query))
  if (queryShingles.size === 0) return undefined

  const sharedCounts = new Map<number, number>()
  for (const digest of queryShingles) {
    const bucket = index.byShingle.get(digest)
    if (bucket === undefined) continue
    for (const idx of bucket) {
      const entry = tombstones[idx]
      if (entry === undefined || !matchesScope(entry.scopeKey)) continue
      sharedCounts.set(idx, (sharedCounts.get(idx) ?? 0) + 1)
    }
  }

  let best: TombstoneMatchResult | undefined
  let bestScore = 0
  for (const [idx, shared] of sharedCounts.entries()) {
    const entry = tombstones[idx]
    if (entry === undefined || entry.shingleDigests.length === 0) continue
    const queryCoverage = shared / queryShingles.size
    const entryCoverage = shared / entry.shingleDigests.length
    const isMatch = (shared >= 2 && queryCoverage >= 0.5)
      || (shared === 1 && queryShingles.size <= 2 && entryCoverage >= 0.34)
    if (isMatch && queryCoverage + entryCoverage > bestScore) {
      bestScore = queryCoverage + entryCoverage
      best = {
        entry,
        matchStrength: Math.max(queryCoverage, entryCoverage),
        exactHash: false,
      }
    }
  }
  return best
}

/** 按查询提问匹配可能涉及已遗忘事实的墓碑条目（利用倒排索引在 <1ms 内完成）。 */
export function matchTombstoneForQuery(
  query: string,
  tombstones: readonly MemoryTombstoneEntry[],
  scope?: MemoryScope,
  options: { readonly sessionId?: string; readonly workspaceId?: string } = {},
): MemoryTombstoneEntry | undefined {
  return findBestTombstoneMatch(query, tombstones, scope, options)?.entry
}

function findInlineHitConflict(hits: readonly MemoryRecord[]): readonly [MemoryRecord, MemoryRecord] | undefined {
  if (hits.length < 2) return undefined
  const active = hits.filter(h => h.status === 'active')
  if (active.length < 2) return undefined
  const precomputed = active.map(record => ({
    record,
    shingles: new Set(extractShingleDigests(record.text)),
    neg: NEGATION_CUES_RE.test(record.text),
    slot: normalizeFactSlotKey(record.text, {
      domain: record.domain ?? (record.scope.kind === 'workspace' ? 'project' : 'daily'),
      ...pickDefined({ kind: record.kind, slotKey: record.slotKey }),
    }),
    norm: normalizeForHash(record.text),
  }))

  for (let i = 0; i < precomputed.length; i += 1) {
    const first = precomputed[i]
    if (first === undefined) continue
    for (let j = i + 1; j < precomputed.length; j += 1) {
      const second = precomputed[j]
      if (second === undefined) continue
      if (first.record.scope.kind !== second.record.scope.kind) continue
      if (hasDistinctConditionOrQualifier(first.record, second.record)) continue
      const sameTopic = first.record.topic !== undefined && second.record.topic !== undefined
        && first.record.topic === second.record.topic
      let shared = 0
      for (const s of second.shingles) {
        if (first.shingles.has(s)) shared += 1
      }
      if ((shared >= 2 || (sameTopic && shared >= 1)) && first.neg !== second.neg) {
        return [first.record, second.record]
      }
      if (first.slot !== undefined && first.slot === second.slot && first.norm !== second.norm) {
        return [first.record, second.record]
      }
    }
  }
  return undefined
}

function findHitConflict(
  hits: readonly MemoryRecord[],
  contradictions?: readonly MemoryContradictionPair[],
): readonly [MemoryRecord, MemoryRecord] | undefined {
  if (contradictions && contradictions.length > 0 && hits.length >= 2) {
    const byId = new Map(hits.map(h => [h.id, h] as const))
    for (const pair of contradictions) {
      const first = byId.get(pair.olderId)
      const second = byId.get(pair.newerId)
      if (first !== undefined && second !== undefined && !hasDistinctConditionOrQualifier(first, second)) return [first, second]
    }
  }
  return findInlineHitConflict(hits)
}

function hasPostForgetGroundedHit(query: string, hits: readonly MemoryRecord[], tombstone: MemoryTombstoneEntry): boolean {
  const queryShingles = new Set(extractShingleDigests(query))
  return hits.some((hit) => {
    if (hit.status !== 'active') return false
    if (hit.createdAt <= tombstone.forgottenAt) return false
    if (queryShingles.size === 0) return false
    const hitShingles = extractShingleDigests(hit.text)
    return hitShingles.some(s => queryShingles.has(s))
  })
}

function isContradictionList(
  value: unknown,
): value is readonly MemoryContradictionPair[] {
  return Array.isArray(value)
}

const MAX_CONFLICT_ITEM_UTF16 = 160
const MAX_TIMESTAMP_UTF16 = 64

function sanitizeConflictText(text: string): string {
  const cleaned = stripUnsafeControlChars(text).replace(/\s+/gu, ' ').trim()
  const bounded = cleaned.length > MAX_CONFLICT_ITEM_UTF16
    ? `${sliceSafeUtf16(cleaned, MAX_CONFLICT_ITEM_UTF16 - 1)}…`
    : cleaned
  return escapeXmlAngles(bounded)
}

function sanitizeEpistemicTimestamp(timestamp: string): string {
  const cleaned = stripUnsafeControlChars(timestamp).replace(/\s+/gu, ' ').trim()
  return escapeXmlAngles(sliceSafeUtf16(cleaned, MAX_TIMESTAMP_UTF16))
}

/**
 * Memory 4.0 四态元认知认知门控：
 * 1) GROUNDED_HIGH  2) CONFLICTING_EVIDENCE  3) FORGOTTEN_TOMBSTONE  4) LOW_EVIDENCE_ABSTAIN
 */
export function evaluateEpistemicRecallState(
  query: string,
  hits: readonly MemoryRecord[],
  tombstones: readonly MemoryTombstoneEntry[],
  contradictionsOrOptions?:
    | readonly MemoryContradictionPair[]
    | {
      readonly contradictions?: readonly MemoryContradictionPair[]
      readonly scope?: MemoryScope
      readonly sessionId?: string
      readonly workspaceId?: string
      readonly topHitScore?: number
      readonly minHitScore?: number
    },
): EpistemicRecallEvaluation {
  const options = isContradictionList(contradictionsOrOptions)
    ? { contradictions: contradictionsOrOptions }
    : (contradictionsOrOptions ?? {})
  const shouldAskPersonalFact = detectPersonalFactQuery(query)

  const conflictPair = findHitConflict(hits, options.contradictions)
  if (conflictPair !== undefined) {
    const [a, b] = conflictPair
    const aTime = sanitizeEpistemicTimestamp(a.occurredFrom ?? a.createdAt)
    const bTime = sanitizeEpistemicTimestamp(b.occurredFrom ?? b.createdAt)
    return {
      status: 'CONFLICTING_EVIDENCE',
      shouldAskPersonalFact,
      conflictingHits: conflictPair,
      guidance: `检索到两条可能冲突的记忆：1)「${sanitizeConflictText(a.text)}」(时间:${aTime})；2)「${sanitizeConflictText(b.text)}」(时间:${bTime})。请自然列出两条时间与内容差异并向用户确认哪条为现状，禁止静默猜测。`,
    }
  }

  const scopeCtx = {
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
  }
  const tombMatch = findBestTombstoneMatch(query, tombstones, options.scope, scopeCtx)
  if (tombMatch !== undefined && !hasPostForgetGroundedHit(query, hits, tombMatch.entry)) {
    // 非个人事实普通技术提问关闭低重叠误拦，仅在个人事实追问或零命中高置信精确命中时触发墓碑拦截
    if (shouldAskPersonalFact || (hits.length === 0 && (tombMatch.exactHash || tombMatch.matchStrength >= 0.85))) {
      const forgottenAt = sanitizeEpistemicTimestamp(tombMatch.entry.forgottenAt)
      return {
        status: 'FORGOTTEN_TOMBSTONE',
        shouldAskPersonalFact,
        matchedTombstone: tombMatch.entry,
        guidance: `该主题命中已遗忘墓碑（${forgottenAt}）。请尊重用户遗忘决定并说明不再保留该记录，严禁编造或复活原信息。`,
      }
    }
  }

  const scoreWeak = options.minHitScore !== undefined && options.topHitScore !== undefined && options.topHitScore < options.minHitScore
  if ((hits.length === 0 || scoreWeak) && shouldAskPersonalFact) {
    return {
      status: 'LOW_EVIDENCE_ABSTAIN',
      shouldAskPersonalFact,
      guidance: '长期记忆库中目前没有记录该个人事实；若当前对话上下文中用户已明确提及，请以当前对话为准、切勿否认或违背前文事实；若当前对话也未提及，请诚实说明没有记录或记不清，切勿幻觉补充。',
    }
  }

  return { status: 'GROUNDED_HIGH', shouldAskPersonalFact }
}

/** 将四态认知门控结果格式化为提示词块。 */
export function formatEpistemicGateContext(evaluation: EpistemicRecallEvaluation): string {
  if (evaluation.status === 'GROUNDED_HIGH') return ''
  if (evaluation.status === 'CONFLICTING_EVIDENCE') {
    const body = escapeXmlAngles(evaluation.guidance ?? '存在冲突记忆，请展示时间戳并向用户确认。')
    return `<memory_conflict_clarify>\n${body}\n</memory_conflict_clarify>`
  }
  if (evaluation.status === 'FORGOTTEN_TOMBSTONE') {
    const body = escapeXmlAngles(evaluation.guidance ?? '相关内容已被用户遗忘，严禁编造或复活。')
    return `<memory_forgotten_tombstone>\n${body}\n</memory_forgotten_tombstone>`
  }
  const body = escapeXmlAngles(evaluation.guidance ?? '长期记忆库缺少对应个人事实记录；若当前对话未提及请诚实说明没有记录，切勿否认前文已说内容或幻觉补充。')
  return `<memory_evidence_gap>\n${body}\n</memory_evidence_gap>`
}

function parseTombstonePayload(raw: unknown): MemoryTombstoneEntry | undefined {
  if (!isPlainRecord(raw)) return undefined
  const id: unknown = raw.id
  const contentHash: unknown = raw.contentHash
  const shingleDigests: unknown = raw.shingleDigests
  const forgottenAt: unknown = raw.forgottenAt
  const scopeKey: unknown = raw.scopeKey
  if (
    typeof id !== 'string' || typeof contentHash !== 'string'
    || !Array.isArray(shingleDigests) || typeof forgottenAt !== 'string' || typeof scopeKey !== 'string'
  ) {
    return undefined
  }
  const category: unknown = raw.category
  const reason: unknown = raw.reason
  const rawMemoryIds: unknown = raw.memoryIds
  const rawEntityKeyHashes: unknown = raw.entityKeyHashes
  const memoryIds = Array.isArray(rawMemoryIds)
    ? rawMemoryIds.filter((memId): memId is string => typeof memId === 'string' && memId.length > 0)
    : undefined
  const entityKeyHashes = Array.isArray(rawEntityKeyHashes)
    ? rawEntityKeyHashes.filter((digest): digest is string => typeof digest === 'string' && digest.length > 0)
    : undefined
  const validCategory = category === 'user_fact' || category === 'ai_background' || category === 'shared_experience'
    ? category : undefined
  return {
    id,
    contentHash,
    shingleDigests: shingleDigests.filter((d): d is string => typeof d === 'string'),
    forgottenAt,
    scopeKey,
    ...pickDefined({
      entityKeyHashes: entityKeyHashes !== undefined && entityKeyHashes.length > 0 ? entityKeyHashes : undefined,
      memoryIds: memoryIds !== undefined && memoryIds.length > 0 ? memoryIds : undefined,
      category: validCategory,
      reason: typeof reason === 'string' ? reason : undefined,
    }),
  }
}

const backfilledContentHashDbs = new WeakSet<DatabaseSync>()

function extractEntityKeyHashes(rec: TombstoneForgetInput): readonly string[] | undefined {
  const keys = new Set<string>(extractEntityKeys({
    text: stripFormatChars(rec.text),
    ...pickDefined({ topic: rec.topic, tags: rec.tags, globs: rec.globs }),
  }))
  for (const extra of rec.entityKeys ?? []) {
    const clean = extra.trim().toLowerCase()
    if (clean.length > 0) keys.add(clean)
  }
  if (keys.size === 0) return undefined
  return [...keys].slice(0, 24).map(key => shingleDigestHex(`ent:${key}`))
}

function ensureTombstoneContentHashes(db: DatabaseSync, prepare: (sql: string) => StatementSync): void {
  if (backfilledContentHashDbs.has(db)) return
  const cols = db.prepare('PRAGMA table_info(memory_tombstones)').all() as { name?: unknown }[]
  if (cols.length > 0 && !cols.some(col => col.name === 'content_hash')) {
    db.exec('ALTER TABLE memory_tombstones ADD COLUMN content_hash TEXT;')
    db.exec('CREATE INDEX IF NOT EXISTS idx_memory_tombstones_hash_scope ON memory_tombstones(content_hash, scope_key);')
  }
  const missingRows = prepare(
    'SELECT id, payload_json FROM memory_tombstones WHERE content_hash IS NULL',
  ).all() as { id: string; payload_json: string }[]
  if (missingRows.length === 0) {
    backfilledContentHashDbs.add(db)
    return
  }
  const updateStmt = prepare('UPDATE memory_tombstones SET content_hash = ? WHERE id = ?')
  for (const row of missingRows) {
    try {
      const parsed = parseTombstonePayload(JSON.parse(row.payload_json))
      if (parsed !== undefined) updateStmt.run(parsed.contentHash, row.id)
    } catch (error: unknown) {
      console.warn('[avenlo-memory] tombstone content_hash backfill fallback:', error instanceof Error ? error.message : error)
    }
  }
}

function readTombstonesRevFromStmt(prepare: (sql: string) => StatementSync): number {
  const row = prepare("SELECT value FROM memory_meta WHERE key = 'tombstones_rev'").get() as { value?: string } | undefined
  if (typeof row?.value !== 'string') return 0
  const n = Number(row.value)
  return Number.isSafeInteger(n) && n >= 0 ? n : 0
}

/** 基于 `avenlo-core.sqlite` `memory_tombstones` 表的原子持久化级联遗忘墓碑存储（空库零落盘，零明文存储）。 */
export class MemoryTombstoneStore {
  readonly filePath: string
  private readonly coreDb: AvenloCoreDbService
  private readonly ownsCoreDb: boolean
  private cache: readonly MemoryTombstoneEntry[] | undefined
  private cachedRev = -1
  private cachedWriteSeq = -1
  private cachedDataVersion = 0

  constructor(dirOrDbPath: string, coreDb?: AvenloCoreDbService) {
    this.filePath = resolveCoreDbPath(dirOrDbPath)
    this.ownsCoreDb = coreDb === undefined
    this.coreDb = coreDb ?? openCoreDb(this.filePath)
  }

  list(): readonly MemoryTombstoneEntry[] {
    const outcome = this.coreDb.withRead<
      | { readonly kind: 'no-table'; readonly writeSeq: number; readonly dataVersion: number }
      | { readonly kind: 'unchanged'; readonly writeSeq: number; readonly dataVersion: number }
      | {
        readonly kind: 'loaded'
        readonly rev: number
        readonly writeSeq: number
        readonly dataVersion: number
        readonly entries: readonly MemoryTombstoneEntry[]
      }
      | undefined
    >((_db, prepare) => {
      const writeSeq = this.coreDb.getLocalWriteSeq()
      const dvRow = prepare('PRAGMA data_version').get() as { data_version?: number } | undefined
      const dataVersion = typeof dvRow?.data_version === 'number' ? dvRow.data_version : 0
      if (
        this.cache !== undefined
        && writeSeq === this.cachedWriteSeq
        && dataVersion !== 0
        && dataVersion === this.cachedDataVersion
      ) {
        return { kind: 'unchanged', writeSeq, dataVersion }
      }
      const hasMeta = prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_meta'").get()
      if (hasMeta === undefined) return { kind: 'no-table', writeSeq, dataVersion }
      const hasTombstones = prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_tombstones'").get()
      if (hasTombstones === undefined) return { kind: 'no-table', writeSeq, dataVersion }
      const rev = readTombstonesRevFromStmt(prepare)
      const tailRow = prepare('SELECT id FROM memory_tombstones ORDER BY rowid DESC LIMIT 1').get() as { id?: string } | undefined
      const lastId = typeof tailRow?.id === 'string' ? tailRow.id : ''
      if (this.cache !== undefined && this.cachedRev === rev && lastId === (this.cache.at(-1)?.id ?? '')) {
        return { kind: 'unchanged', writeSeq, dataVersion }
      }
      const rows = prepare('SELECT payload_json FROM memory_tombstones ORDER BY rowid ASC').all() as { payload_json: string }[]
      const parsed: MemoryTombstoneEntry[] = []
      for (const row of rows) {
        try {
          const item = parseTombstonePayload(JSON.parse(row.payload_json))
          if (item !== undefined) parsed.push(item)
        } catch (error: unknown) {
          console.warn('[avenlo-memory] tombstone row parse fallback:', error instanceof Error ? error.message : error)
        }
      }
      return { kind: 'loaded', rev, writeSeq, dataVersion, entries: parsed }
    }, undefined)
    if (outcome === undefined) {
      if (!existsSync(this.filePath)) {
        const empty = Object.freeze([] as MemoryTombstoneEntry[])
        this.cache = empty
        this.cachedRev = -1
        this.cachedWriteSeq = -1
        this.cachedDataVersion = 0
        getTombstoneIndex(empty)
        return empty
      }
      return this.cache ?? []
    }
    if (outcome.kind === 'unchanged') {
      this.cachedWriteSeq = outcome.writeSeq
      this.cachedDataVersion = outcome.dataVersion
      return this.cache ?? []
    }
    if (outcome.kind === 'no-table') {
      const empty = Object.freeze([] as MemoryTombstoneEntry[])
      this.cache = empty
      this.cachedRev = -1
      this.cachedWriteSeq = outcome.writeSeq
      this.cachedDataVersion = outcome.dataVersion
      getTombstoneIndex(empty)
      return empty
    }
    this.cache = outcome.entries
    this.cachedRev = outcome.rev
    this.cachedWriteSeq = outcome.writeSeq
    this.cachedDataVersion = outcome.dataVersion
    getTombstoneIndex(outcome.entries)
    return outcome.entries
  }

  /**
   * 在外部已开启的 `BEGIN IMMEDIATE` 事务中同步写入零明文哈希、实体键哈希与双元组摘要墓碑（实现忘却单事务原子提交）。
   * @param db - 事务关联的 `DatabaseSync` 连接句柄。
   * @param prepare - 池化预编译语句构造器。
   * @param records - 待生成墓碑的被遗忘记录批次。
   * @param reason - 可选遗忘原因标签。
   * @param nowIso - 可选遗忘时间戳（ISO-8601）。
   * @returns 新写入的零明文墓碑条目列表。
   */
  recordForgetInTx(
    db: DatabaseSync,
    prepare: (sql: string) => StatementSync,
    records: readonly TombstoneForgetInput[],
    reason?: string,
    nowIso: string = new Date().toISOString(),
  ): MemoryTombstoneEntry[] {
    if (records.length === 0) return []
    ensureTombstoneContentHashes(db, prepare)
    const batchByKey = new Map<string, MemoryTombstoneEntry>()
    const bulkLoaded = records.length > 32 && prepare('SELECT 1 FROM memory_tombstones LIMIT 1').get() !== undefined
    if (bulkLoaded) {
      const existingRows = prepare('SELECT payload_json FROM memory_tombstones ORDER BY rowid ASC')
        .all() as { payload_json: string }[]
      for (const row of existingRows) {
        try {
          const parsed = parseTombstonePayload(JSON.parse(row.payload_json))
          if (parsed !== undefined) batchByKey.set(`${parsed.contentHash}\0${parsed.scopeKey}`, parsed)
        } catch (error: unknown) {
          console.warn('[avenlo-memory] tombstone tx parse fallback:', error instanceof Error ? error.message : error)
        }
      }
    }
    const findPriorStmt = !bulkLoaded
      ? prepare('SELECT payload_json FROM memory_tombstones WHERE content_hash = ? AND scope_key = ? ORDER BY rowid DESC LIMIT 8')
      : undefined
    const created: MemoryTombstoneEntry[] = []
    const deleteStmt = prepare('DELETE FROM memory_tombstones WHERE id = ?')
    const insertStmt = prepare(
      'INSERT INTO memory_tombstones (id, memory_id, scope_key, category, created_at, payload_json, content_hash) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    let netInserted = 0
    for (const rec of records) {
      const norm = normalizeForHash(rec.text)
      if (norm.length === 0) continue
      const contentHash = sha256Hex(norm)
      const scopeKey = formatTombstoneScopeKey(rec.scope)
      const mapKey = `${contentHash}\0${scopeKey}`
      let priorEntry = batchByKey.get(mapKey)
      if (priorEntry === undefined && findPriorStmt !== undefined) {
        const candidates = findPriorStmt.all(contentHash, scopeKey) as { payload_json: string }[]
        for (const row of candidates) {
          try {
            const parsed = parseTombstonePayload(JSON.parse(row.payload_json))
            if (parsed !== undefined && parsed.contentHash === contentHash && parsed.scopeKey === scopeKey) {
              priorEntry = parsed
              break
            }
          } catch (error: unknown) {
            console.warn('[avenlo-memory] tombstone tx parse fallback:', error instanceof Error ? error.message : error)
          }
        }
      }
      const priorIds = priorEntry?.memoryIds ?? []
      const mergedMemoryIds = [...new Set([...priorIds, rec.id].filter(Boolean))].slice(-32)
      const entityKeyHashes = extractEntityKeyHashes(rec)
      const mergedEntityHashes = priorEntry?.entityKeyHashes !== undefined || entityKeyHashes !== undefined
        ? [...new Set([...(priorEntry?.entityKeyHashes ?? []), ...(entityKeyHashes ?? [])])].slice(0, 24)
        : undefined
      const entry: MemoryTombstoneEntry = {
        id: `tomb_${randomUUID().replaceAll('-', '').slice(0, 14)}`,
        contentHash,
        shingleDigests: extractShingleDigests(rec.text),
        forgottenAt: nowIso,
        scopeKey,
        ...pickDefined({
          entityKeyHashes: mergedEntityHashes !== undefined && mergedEntityHashes.length > 0 ? mergedEntityHashes : undefined,
          memoryIds: mergedMemoryIds.length > 0 ? mergedMemoryIds : undefined,
          category: rec.category,
          reason,
        }),
      }
      if (priorEntry !== undefined) {
        deleteStmt.run(priorEntry.id)
      } else {
        netInserted += 1
      }
      insertStmt.run(entry.id, rec.id, scopeKey, rec.category, nowIso, JSON.stringify(entry), contentHash)
      batchByKey.set(mapKey, entry)
      created.push(entry)
    }
    if (created.length === 0) return []
    if (netInserted > 0) {
      const totalRow = prepare('SELECT COUNT(*) AS c FROM memory_tombstones').get() as { c?: number } | undefined
      const total = totalRow?.c ?? 0
      if (total > MAX_TOMBSTONES) {
        prepare('DELETE FROM memory_tombstones WHERE rowid IN (SELECT rowid FROM memory_tombstones ORDER BY rowid ASC LIMIT ?)')
          .run(total - MAX_TOMBSTONES)
      }
    }
    const nextRev = readTombstonesRevFromStmt(prepare) + 1
    prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('tombstones_rev', ?)").run(String(nextRev))
    this.invalidateCache()
    return created
  }

  /**
   * 为被遗忘/删除的一组记忆记录生成零明文哈希与双元组摘要墓碑（单事务原子提交）。
   * @param records - 待遗忘的记录列表。
   * @param reason - 可选遗忘原因标签。
   * @param nowIso - 可选遗忘时间戳（ISO-8601）。
   * @returns 新写入的零明文墓碑条目列表。
   */
  recordForget(
    records: readonly TombstoneForgetInput[],
    reason?: string,
    nowIso: string = new Date().toISOString(),
  ): Promise<MemoryTombstoneEntry[]> {
    if (records.length === 0) return Promise.resolve([])
    return Promise.resolve(this.coreDb.withImmediateTx((db, prepare) => this.recordForgetInTx(db, prepare, records, reason, nowIso)))
  }

  /**
   * 过滤出尚未写入墓碑表（或尚未关联其 `id`）的已遗忘记录，用于启动/重载幂等对账且已一致时零写盘。
   * @param records - 主账本中已标记为删除/级联遗忘的记录列表。
   * @returns 需补录墓碑的缺失记录子集。
   */
  findMissingForgottenRecords<T extends Pick<MemoryRecord, 'id' | 'text' | 'scope' | 'category'>>(
    records: readonly T[],
  ): T[] {
    if (records.length === 0) return []
    const existing = this.list()
    const byHashAndScope = new Map<string, MemoryTombstoneEntry[]>()
    for (const entry of existing) {
      const key = `${entry.contentHash}\0${entry.scopeKey}`
      const list = byHashAndScope.get(key)
      if (list === undefined) byHashAndScope.set(key, [entry])
      else list.push(entry)
    }
    const missing: T[] = []
    for (const rec of records) {
      const norm = normalizeForHash(rec.text)
      if (norm.length === 0) continue
      const key = `${sha256Hex(norm)}\0${formatTombstoneScopeKey(rec.scope)}`
      const matched = byHashAndScope.get(key)
      const covered = matched !== undefined && matched.some(entry =>
        entry.memoryIds === undefined || entry.memoryIds.includes(rec.id))
      if (!covered) missing.push(rec)
    }
    return missing
  }

  isTombstoned(
    text: string,
    scope?: MemoryScope,
    options: { readonly sessionId?: string; readonly workspaceId?: string } = {},
  ): boolean {
    return isTombstonedMemoryText(text, this.list(), scope, options)
  }

  matchQuery(
    query: string,
    scope?: MemoryScope,
    options: { readonly sessionId?: string; readonly workspaceId?: string } = {},
  ): MemoryTombstoneEntry | undefined {
    return matchTombstoneForQuery(query, this.list(), scope, options)
  }

  invalidateCache(): void {
    this.cache = undefined
    this.cachedRev = -1
    this.cachedWriteSeq = -1
    this.cachedDataVersion = 0
  }

  /** 释放自建核心数据库句柄。 */
  close(): void { if (this.ownsCoreDb) this.coreDb.close() }
}
