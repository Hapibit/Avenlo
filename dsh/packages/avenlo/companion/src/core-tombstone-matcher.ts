/**
 * 共享 `memory_tombstones` 零明文哈希与双元组匹配叶模块（无 Host 会话依赖，供成长演化与每日摘要共用）。
 */
import { createHash } from 'node:crypto'
import type { StatementSync } from 'node:sqlite'
import { isRecord } from './shared.ts'

const SPEAKER_PREFIX_RE = /^(?!https?:\/\/)[^\r\n:：]{1,32}(?::\s+|：\s*)/u
const TOMBSTONE_SHINGLE_STOPWORDS: ReadonlySet<string> = new Set([
  '我的', '你的', '他的', '她的', '我们', '自己', '什么', '多少', '哪个', '哪些', '哪里',
  '在哪', '是否', '有没有', '是不是', '怎么', '怎样', '为何', '为什么', '之前', '以前',
  '曾经', '现在', '目前', '请问', '告诉', '记得', '遗忘', '忘记', '删除', '记住', '记录',
  'the', 'is', 'are', 'was', 'were', 'am', 'my', 'your', 'our', 'what', 'which', 'who',
  'where', 'when', 'how', 'did', 'do', 'does', 'have', 'has', 'had', 'tell', 'remember', 'forget',
])

/** 零明文墓碑匹配器接口。 */
export interface CoreTombstoneMatcher {
  matches(rawText: unknown): boolean
}

const EMPTY_TOMBSTONE_MATCHER: CoreTombstoneMatcher = {
  matches: () => false,
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function shingleDigestHex(key: string): string {
  return sha256Hex(key).slice(0, 16)
}

function stripLeadingSpeakerPrefixes(text: string): string {
  return text
    .split(/\r?\n/u)
    .map(line => line.trim().replace(SPEAKER_PREFIX_RE, '').trim())
    .filter(Boolean)
    .join('\n')
    .trim()
}

function canonicalFactText(text: string): string {
  const literal = text
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/\s+/gu, '')
    .replace(/[，。！？、；：,.!?;:]+$/u, '')
  return literal.replace(/^(?:用户|我)/u, '').replace(/^不偏好/u, '不喜欢').replace(/^偏好/u, '喜欢')
}

function normalizeForTombstoneHash(text: string): string {
  return canonicalFactText(text)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s，。！？、；："'`~()[\]{}<>《》【】,.!?;:]+/gu, ' ')
    .trim()
}

function extractTombstoneShingleDigests(text: string): string[] {
  const cleaned = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/(?:^|[\s，。！？、；：])(?:用户(?!名|端|组|量|数)(?:的)?|咱(?:的)?|我(?!们)(?:的)?)/gu, ' ')
    .replace(/(?:请问|告诉我|你还记得|我之前|什么是|是多少|是什么|在哪儿|在哪里|吗|呢|吧|啊)/gu, ' ')
  const digests = new Set<string>()

  const latinWords = (cleaned.match(/[a-z0-9._@-]{2,}/gu) ?? []).filter(w => !TOMBSTONE_SHINGLE_STOPWORDS.has(w))
  for (let i = 0; i < latinWords.length; i += 1) {
    const word = latinWords[i]
    if (word === undefined) continue
    digests.add(shingleDigestHex(`tok:${word}`))
    const nextWord = latinWords[i + 1]
    if (nextWord !== undefined) digests.add(shingleDigestHex(`bi:${word}_${nextWord}`))
  }

  for (const hanSpan of cleaned.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    if (hanSpan.length <= 2) {
      if (!TOMBSTONE_SHINGLE_STOPWORDS.has(hanSpan)) digests.add(shingleDigestHex(`han:${hanSpan}`))
      continue
    }
    for (let i = 0; i <= hanSpan.length - 2; i += 1) {
      const bg = hanSpan.slice(i, i + 2)
      if (!TOMBSTONE_SHINGLE_STOPWORDS.has(bg)) digests.add(shingleDigestHex(`han:${bg}`))
    }
  }
  return [...digests].slice(0, 48)
}

/** 从共享 `memory_tombstones` 表加载零明文哈希与双元组索引，用于阻止已遗忘事实经 `qq_chat_messages` 复活。 */
export function loadCoreTombstoneMatcher(
  prepare: (sql: string) => StatementSync,
  tables: ReadonlySet<string>,
  logDebug?: (msg: string, err: unknown) => void,
): CoreTombstoneMatcher {
  if (!tables.has('memory_tombstones')) return EMPTY_TOMBSTONE_MATCHER
  const rows = prepare('SELECT payload_json FROM memory_tombstones ORDER BY rowid ASC').all()
  if (rows.length === 0) return EMPTY_TOMBSTONE_MATCHER

  const contentHashes = new Set<string>()
  const shingleLengths: number[] = []
  const byShingle = new Map<string, number[]>()

  for (const row of rows) {
    if (!isRecord(row) || typeof row['payload_json'] !== 'string' || row['payload_json'].trim().length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(row['payload_json'])
    } catch (error: unknown) {
      logDebug?.('companion: skipped malformed memory_tombstones row: %s', error)
      continue
    }
    if (!isRecord(parsed)) continue
    const hash = parsed['contentHash']
    if (typeof hash === 'string' && hash.length > 0) contentHashes.add(hash)
    const rawDigests = parsed['shingleDigests']
    if (!Array.isArray(rawDigests)) continue
    const digests = rawDigests.filter((d): d is string => typeof d === 'string' && d.length > 0)
    if (digests.length === 0) continue
    const entryIndex = shingleLengths.length
    shingleLengths.push(digests.length)
    for (const digest of digests) {
      const bucket = byShingle.get(digest)
      if (bucket === undefined) byShingle.set(digest, [entryIndex])
      else bucket.push(entryIndex)
    }
  }

  if (contentHashes.size === 0 && shingleLengths.length === 0) return EMPTY_TOMBSTONE_MATCHER

  const matchesCandidate = (candidate: string): boolean => {
    const norm = normalizeForTombstoneHash(candidate)
    if (norm.length > 0 && contentHashes.has(sha256Hex(norm))) return true
    if (byShingle.size === 0) return false
    const candShingles = new Set(extractTombstoneShingleDigests(candidate))
    if (candShingles.size === 0) return false
    const sharedCounts = new Map<number, number>()
    for (const digest of candShingles) {
      const bucket = byShingle.get(digest)
      if (bucket === undefined) continue
      for (const idx of bucket) {
        sharedCounts.set(idx, (sharedCounts.get(idx) ?? 0) + 1)
      }
    }
    for (const [idx, shared] of sharedCounts.entries()) {
      const entryLen = shingleLengths[idx] ?? 0
      if (entryLen === 0) continue
      const minSize = Math.min(candShingles.size, entryLen)
      const unionSize = candShingles.size + entryLen - shared
      const ratio = shared / minSize
      const jaccard = unionSize === 0 ? 0 : shared / unionSize
      const entryCoverage = shared / entryLen
      if (
        (shared >= 2 && ratio >= 0.5 && jaccard >= 0.45)
        || (shared >= 2 && entryCoverage >= 0.75)
        || (shared === 1 && minSize === 1 && candShingles.size === 1)
      ) {
        return true
      }
    }
    return false
  }

  return {
    matches(rawText: unknown): boolean {
      if (typeof rawText !== 'string') return false
      const trimmed = rawText.trim()
      if (trimmed.length === 0) return false
      if (matchesCandidate(trimmed)) return true
      const stripped = stripLeadingSpeakerPrefixes(trimmed)
      return stripped.length > 0 && stripped !== trimmed && matchesCandidate(stripped)
    },
  }
}
