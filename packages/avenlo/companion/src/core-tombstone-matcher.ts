/**
 * 共享 `memory_tombstones` 零明文哈希与双元组匹配叶模块（无 Host 会话依赖，供成长演化与每日摘要共用）。
 */
import type { StatementSync } from 'node:sqlite'
import {
  computeTombstoneContentHash,
  extractTombstoneShingleDigests,
  stripLeadingSpeakerPrefixes,
} from '@deepseek-ai/dsh-avenlo-contracts'
import { isRecord } from './shared.ts'

/** 零明文墓碑匹配器接口。 */
export interface CoreTombstoneMatcher {
  matches(rawText: unknown): boolean
}

const EMPTY_TOMBSTONE_MATCHER: CoreTombstoneMatcher = {
  matches: () => false,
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
    const hash = computeTombstoneContentHash(candidate)
    if (hash.length > 0 && contentHashes.has(hash)) return true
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
