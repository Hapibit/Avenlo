/**
 * 第三层（Layer 3）确定性记忆主题目录构建与有界 `<memory_index>` 渲染。
 * 纯函数、零模型调用、严格无环（绝不导入 `store.ts`），且不依赖易变 `useCount` / `lastUsedAt` / `Date.now()`，
 * 保障上下文前缀 KV-Cache 100% 稳定。
 */
import { needsSensitiveConfirmation, refuseSecrets } from './evolution.ts'
import { effectiveRecordDomain } from './store-evolution.ts'
import type { MemoryDomain, MemoryId, MemoryRecord, MemoryTopicBucketSummary } from './types.ts'

/** 触发 `<memory_index>` 渲染的最小出窗（core 外）活跃记忆条数门槛。 */
export const MIN_OVERFLOW_FOR_INDEX = 2

/** 渲染 `<memory_index>` 所需的最小剩余 UTF-8 字节预算。 */
export const MIN_INDEX_BUDGET_BYTES = 140

/** 第三层主题目录默认最多保留的桶数量。 */
export const MAX_INDEX_BUCKETS = 12

const MAX_TOPIC_CHARS = 24
const MAX_HINT_CHARS = 48
const MULTI_HINT_SEGMENT_CHARS = 22
const MIN_TRUNCATED_HINT_CHARS = 4
const XML_TAG_RE = /<\/?[a-zA-Z][\w:-]*(?:\s[^>]*)?\/?>/gu

interface MemoryIndexBlockItem {
  readonly bucket: string
  readonly count: number
  readonly hint?: string
}

/** 主题桶超出展示上限或预算截断时追加的显式省略哨兵条目。 */
export interface MemoryIndexOmittedSentinel {
  readonly omittedBuckets: number
  readonly hint?: string
}

type MemoryIndexBlockEntry = MemoryIndexBlockItem | MemoryIndexOmittedSentinel

function isSafeForIndex(text: string, detail = ''): boolean {
  if (needsSensitiveConfirmation(text, detail)) return false
  try {
    refuseSecrets(text)
    if (detail.length > 0) refuseSecrets(detail)
    return true
  } catch {
    return false
  }
}

function sliceSafeUtf16(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  let end = maxChars
  const lastCode = text.charCodeAt(end - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1
  }
  return text.slice(0, end).trimEnd()
}

function truncateWithEllipsis(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars === 1) return sliceSafeUtf16(text, 1)
  const prefix = sliceSafeUtf16(text, maxChars - 1)
  return prefix.length > 0 ? `${prefix}…` : ''
}

function cleanTextFragment(raw: string): string {
  return raw.replaceAll(XML_TAG_RE, ' ').replaceAll(/\s+/gu, ' ').trim()
}

function sanitizeTopic(rawTopic?: string): string {
  if (rawTopic === undefined) return ''
  const cleaned = cleanTextFragment(rawTopic)
  if (cleaned.length === 0 || !isSafeForIndex(cleaned)) return ''
  return sliceSafeUtf16(cleaned, MAX_TOPIC_CHARS).trim()
}

function isIndexEligibleRecord(record: MemoryRecord): boolean {
  return record.status === 'active'
    && record.mastery !== 'mastered'
    && record.mastery !== 'resolved'
}

function classifyBucket(record: MemoryRecord): {
  readonly domain: MemoryDomain
  readonly bucket: string
  readonly suffix: string
} {
  const domain = effectiveRecordDomain(record)
  const cleanTopic = sanitizeTopic(record.topic)
  if (domain === 'study') {
    const suffix = cleanTopic || 'general'
    return { domain, bucket: `study/${suffix}`, suffix }
  }
  if (domain === 'project') {
    const suffix = cleanTopic || (record.scope.kind === 'workspace' ? 'workspace' : (record.kind ?? 'general'))
    return { domain, bucket: `project/${suffix}`, suffix }
  }
  const suffix = cleanTopic || record.kind || record.category
  return { domain, bucket: `daily/${suffix}`, suffix }
}

function extractSafeHintPieces(record: MemoryRecord, bucketSuffix: string): readonly string[] {
  if (!isSafeForIndex(record.text, record.source.detail)) return []
  const suffixLower = bucketSuffix.toLocaleLowerCase()
  const safeTags: string[] = []
  if (record.tags !== undefined && record.tags.length > 0) {
    for (const rawTag of record.tags) {
      const cleanedTag = cleanTextFragment(rawTag)
      if (cleanedTag.length === 0) continue
      if (cleanedTag.toLocaleLowerCase() === suffixLower) continue
      if (!isSafeForIndex(cleanedTag)) continue
      safeTags.push(cleanedTag)
      if (safeTags.length >= 2) break
    }
  }
  if (safeTags.length > 0) return safeTags

  const cleanedText = cleanTextFragment(record.text)
  if (cleanedText.length === 0) return []
  const firstSentence = cleanedText
    .split(/[。！？；;\n]/u)
    .map(part => part.trim())
    .find(part => part.length > 0) ?? cleanedText

  let snippet = firstSentence
  if (snippet.length > MULTI_HINT_SEGMENT_CHARS) {
    const clauses = snippet
      .split(/[，,]/u)
      .map(part => part.trim())
      .filter(part => part.length > 0)
    if (clauses.length > 1) {
      const firstClause = clauses[0]
      const secondClause = clauses[1]
      if (firstClause !== undefined && firstClause.length >= 4) {
        snippet = firstClause
      } else if (firstClause !== undefined && secondClause !== undefined) {
        snippet = `${firstClause} ${secondClause}`
      }
    }
  }
  if (snippet.length === 0 || !isSafeForIndex(snippet)) return []
  return [snippet]
}

function buildBucketHint(
  records: readonly MemoryRecord[],
  coreIds: ReadonlySet<MemoryId>,
  bucketSuffix: string,
): string {
  const ordered = [...records].sort((a, b) => {
    const coreDiff = Number(coreIds.has(a.id)) - Number(coreIds.has(b.id))
    if (coreDiff !== 0) return coreDiff
    const createdDiff = b.createdAt.localeCompare(a.createdAt)
    return createdDiff !== 0 ? createdDiff : a.id.localeCompare(b.id)
  })

  const pieces: string[] = []
  const seen = new Set<string>()
  for (const record of ordered) {
    for (const piece of extractSafeHintPieces(record, bucketSuffix)) {
      const key = piece.toLocaleLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      pieces.push(piece)
      if (pieces.length >= 6) break
    }
    if (pieces.length >= 6) break
  }
  if (pieces.length === 0) return ''

  const sep = ' / '
  const segmentCap = pieces.length === 1 ? MAX_HINT_CHARS : MULTI_HINT_SEGMENT_CHARS
  let assembled = ''
  for (const piece of pieces) {
    const candidate = truncateWithEllipsis(piece, segmentCap)
    if (candidate.length === 0) continue
    const next = assembled.length === 0 ? candidate : `${assembled}${sep}${candidate}`
    if (next.length > MAX_HINT_CHARS) {
      if (assembled.length === 0) {
        assembled = truncateWithEllipsis(piece, MAX_HINT_CHARS)
      }
      break
    }
    assembled = next
  }
  if (assembled.length === 0 || !isSafeForIndex(assembled)) return ''
  return assembled
}

function wrapMemoryIndex(items: readonly MemoryIndexBlockEntry[]): string {
  return `<memory_index>\n${JSON.stringify(items)}\n</memory_index>`
}

function buildOmittedSentinel(omittedBuckets: number, includeHint: boolean): MemoryIndexOmittedSentinel {
  if (!includeHint) return { omittedBuckets }
  return {
    omittedBuckets,
    hint: `+${String(omittedBuckets)} more topic buckets omitted; use avenlo_memory_search to query`,
  }
}

function appendOmittedSentinelWithinBudget(
  items: MemoryIndexBlockItem[],
  initialOmitted: number,
  maxBytes: number,
): readonly MemoryIndexBlockEntry[] {
  if (initialOmitted <= 0) return items
  let omitted = initialOmitted
  const kept = [...items]
  while (kept.length > 0) {
    const fullSentinel = buildOmittedSentinel(omitted, true)
    if (Buffer.byteLength(wrapMemoryIndex([...kept, fullSentinel]), 'utf8') <= maxBytes) {
      return [...kept, fullSentinel]
    }
    const bareSentinel = buildOmittedSentinel(omitted, false)
    if (Buffer.byteLength(wrapMemoryIndex([...kept, bareSentinel]), 'utf8') <= maxBytes) {
      return [...kept, bareSentinel]
    }
    if (kept.length === 1) break
    kept.pop()
    omitted += 1
  }
  return items
}

function fitHintWithinBudget(
  existingItems: readonly MemoryIndexBlockItem[],
  bucket: string,
  count: number,
  hint: string,
  maxBytes: number,
): string {
  const graphemes = Array.from(
    new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(hint),
    segment => segment.segment,
  )
  if (graphemes.length <= MIN_TRUNCATED_HINT_CHARS) return ''
  let lo = MIN_TRUNCATED_HINT_CHARS
  let hi = graphemes.length - 1
  let best = ''
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const prefix = graphemes.slice(0, mid).join('').trimEnd()
    const candidate = prefix.length > 0 ? `${prefix}…` : ''
    if (
      candidate.length > 0
      && candidate.length <= MAX_HINT_CHARS
      && Buffer.byteLength(wrapMemoryIndex([...existingItems, { bucket, count, hint: candidate }]), 'utf8') <= maxBytes
    ) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best.length > 0 && isSafeForIndex(best) ? best : ''
}

/**
 * 将当前活跃、未掌握/未解决的长期记忆聚合为确定性的第三层主题目录。
 * 排序仅依赖出窗数量、桶总数与桶名字典序，不读取任何易变使用频次或系统时钟，保证前缀缓存稳定。
 * @param params - 活跃记录集合、可选核心记忆 ID 集合与最大桶数上限。
 * @returns 按确定性顺序排列的主题桶汇总列表。
 */
export function buildMemoryTopicDirectory(params: {
  readonly approvedRecords: readonly MemoryRecord[]
  readonly coreIds?: ReadonlySet<MemoryId> | undefined
  readonly maxBuckets?: number | undefined
}): readonly MemoryTopicBucketSummary[] {
  const { approvedRecords, coreIds = new Set<MemoryId>(), maxBuckets = MAX_INDEX_BUCKETS } = params
  const limit = Number.isFinite(maxBuckets) ? Math.max(0, Math.trunc(maxBuckets)) : MAX_INDEX_BUCKETS
  if (limit === 0 || approvedRecords.length === 0) return []

  const groups = new Map<string, {
    readonly domain: MemoryDomain
    readonly bucket: string
    readonly suffix: string
    readonly records: MemoryRecord[]
    coreCount: number
  }>()

  for (const record of approvedRecords) {
    if (!isIndexEligibleRecord(record)) continue
    const { domain, bucket, suffix } = classifyBucket(record)
    let group = groups.get(bucket)
    if (group === undefined) {
      group = { domain, bucket, suffix, records: [], coreCount: 0 }
      groups.set(bucket, group)
    }
    group.records.push(record)
    if (coreIds.has(record.id)) group.coreCount += 1
  }

  const summaries: MemoryTopicBucketSummary[] = []
  for (const group of groups.values()) {
    summaries.push({
      bucket: group.bucket,
      domain: group.domain,
      count: group.records.length,
      coreCount: group.coreCount,
      hint: buildBucketHint(group.records, coreIds, group.suffix),
    })
  }

  summaries.sort((a, b) => {
    const overflowDiff = (b.count - b.coreCount) - (a.count - a.coreCount)
    if (overflowDiff !== 0) return overflowDiff
    const countDiff = b.count - a.count
    if (countDiff !== 0) return countDiff
    return a.bucket.localeCompare(b.bucket)
  })

  return summaries.slice(0, limit)
}

/**
 * 为未进入 `<core_memory>` 的长尾活跃记忆渲染紧凑、有字节硬顶的 `<memory_index>` 目录块。
 * 严格不包含 `id`、会话标识或任何敏感/凭据内容，确保总长度不超过 `maxBytes` UTF-8 字节；
 * 当溢出主题桶数量超过展示上限或字节预算截断时，追加显式 `omittedBuckets` 哨兵条目避免静默丢弃。
 * @param params - 活跃记忆列表、已纳入核心上下文的 ID 集合、最大 UTF-8 字节预算、最小出窗门槛与可选最大桶数。
 * @returns 有界的 `<memory_index>` XML 块；不满足出窗门槛或预算不足时返回空字符串。
 */
export function renderMemoryIndexBlock(params: {
  readonly approvedRecords: readonly MemoryRecord[]
  readonly coreIds: ReadonlySet<MemoryId>
  readonly maxBytes: number
  readonly minOverflow?: number | undefined
  readonly maxBuckets?: number | undefined
}): string {
  const {
    approvedRecords,
    coreIds,
    maxBytes,
    minOverflow = MIN_OVERFLOW_FOR_INDEX,
    maxBuckets = MAX_INDEX_BUCKETS,
  } = params
  if (!Number.isFinite(maxBytes) || maxBytes < MIN_INDEX_BUDGET_BYTES) return ''
  const effectiveMinOverflow = Number.isFinite(minOverflow) ? Math.max(1, Math.trunc(minOverflow)) : MIN_OVERFLOW_FOR_INDEX
  const effectiveMaxBuckets = Number.isFinite(maxBuckets) ? Math.max(0, Math.trunc(maxBuckets)) : MAX_INDEX_BUCKETS
  if (effectiveMaxBuckets === 0) return ''

  let overflowCount = 0
  for (const record of approvedRecords) {
    if (isIndexEligibleRecord(record) && !coreIds.has(record.id)) {
      overflowCount += 1
    }
  }
  if (overflowCount < effectiveMinOverflow) return ''

  const allOverflowBuckets = buildMemoryTopicDirectory({
    approvedRecords,
    coreIds,
    maxBuckets: Number.MAX_SAFE_INTEGER,
  }).filter(bucket => bucket.count > bucket.coreCount)

  if (allOverflowBuckets.length === 0) return ''
  const candidateBuckets = allOverflowBuckets.slice(0, effectiveMaxBuckets)

  const items: MemoryIndexBlockItem[] = []
  for (const bucket of candidateBuckets) {
    const overflowInBucket = bucket.count - bucket.coreCount
    const fullItem: MemoryIndexBlockItem = bucket.hint.length > 0
      ? { bucket: bucket.bucket, count: overflowInBucket, hint: bucket.hint }
      : { bucket: bucket.bucket, count: overflowInBucket }
    if (Buffer.byteLength(wrapMemoryIndex([...items, fullItem]), 'utf8') <= maxBytes) {
      items.push(fullItem)
      continue
    }
    if (bucket.hint.length > 0) {
      const bareItem: MemoryIndexBlockItem = { bucket: bucket.bucket, count: overflowInBucket }
      if (Buffer.byteLength(wrapMemoryIndex([...items, bareItem]), 'utf8') <= maxBytes) {
        const fittedHint = fitHintWithinBudget(items, bucket.bucket, overflowInBucket, bucket.hint, maxBytes)
        items.push(fittedHint.length > 0 ? { ...bareItem, hint: fittedHint } : bareItem)
        continue
      }
    }
    break
  }

  if (items.length === 0) return ''
  const omittedCount = Math.max(0, allOverflowBuckets.length - items.length)
  const finalEntries = appendOmittedSentinelWithinBudget(items, omittedCount, maxBytes)
  return wrapMemoryIndex(finalEntries)
}
