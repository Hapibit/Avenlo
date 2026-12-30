import { DatabaseSync } from 'node:sqlite'
import {
  computeTombstoneContentHash,
  extractTombstoneShingleDigests,
  MEMORY_TOMBSTONES_TABLE_SQL,
} from '@deepseek-ai/dsh-avenlo-contracts'
import { describe, expect, it, vi } from 'vitest'
import { loadCoreTombstoneMatcher } from '../src/core-tombstone-matcher.ts'

function openTombstoneDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec(MEMORY_TOMBSTONES_TABLE_SQL)
  return db
}

function insertTombstone(
  db: DatabaseSync,
  id: string,
  payload: Record<string, unknown>,
): void {
  const hash = typeof payload['contentHash'] === 'string' ? payload['contentHash'] : null
  db.prepare(
    `INSERT INTO memory_tombstones (id, memory_id, scope_key, category, created_at, payload_json, content_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, `mem-${id}`, 'global', 'fact', '2026-12-30T00:00:00.000Z', JSON.stringify(payload), hash)
}

function insertRawTombstoneRow(db: DatabaseSync, id: string, rawPayloadJson: string): void {
  db.prepare(
    `INSERT INTO memory_tombstones (id, memory_id, scope_key, category, created_at, payload_json, content_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, `mem-${id}`, 'global', 'fact', '2026-12-30T00:00:00.000Z', rawPayloadJson, null)
}

describe('loadCoreTombstoneMatcher', () => {
  it('matches tombstones across half-width colon, full-width colon, nested prefixes, and zero-width characters', () => {
    const db = openTombstoneDb()
    try {
      const bare = '我对花生过敏'
      insertTombstone(db, 't1', {
        contentHash: computeTombstoneContentHash(bare),
        shingleDigests: extractTombstoneShingleDigests(bare),
      })

      const matcher = loadCoreTombstoneMatcher(sql => db.prepare(sql), new Set(['memory_tombstones']))
      expect(matcher.matches(bare)).toBe(true)
      expect(matcher.matches('Alice: 我对花生过敏')).toBe(true)
      expect(matcher.matches('Alice：我对花生过敏')).toBe(true)
      expect(matcher.matches('小明：我对花生过敏')).toBe(true)
      expect(matcher.matches('Alice: Bob: 我对花生过敏')).toBe(true)
      expect(matcher.matches('\ufeffAli\u200bce: 我对\u200b花生过敏')).toBe(true)
      expect(matcher.matches('Alice\u200b：\ufeff我\u200b对花生过敏')).toBe(true)
      expect(matcher.matches('\u200b我对\ufeff花生过敏')).toBe(true)
      expect(matcher.matches('小明：记得我之前对花生过敏吗')).toBe(true)
      expect(matcher.matches('今天下午去公园散步')).toBe(false)
      expect(matcher.matches('')).toBe(false)
      expect(matcher.matches('   ')).toBe(false)
      expect(matcher.matches(null)).toBe(false)
      expect(matcher.matches(42)).toBe(false)
    } finally {
      db.close()
    }
  })

  it('preserves https:// and full-width https：// URLs and NFKC-normalized colons without mis-stripping', () => {
    const db = openTombstoneDb()
    try {
      const inlineUrlFact = '我对花生严重过敏 https://example.com/allergy'
      const fullWidthUrl = 'https：//example.com/foo'
      const nfkcNote = '我喜欢在周末整理技术笔记：深度复盘架构设计'.normalize('NFKC')
      insertTombstone(db, 'u1', {
        contentHash: computeTombstoneContentHash(inlineUrlFact),
        shingleDigests: [],
      })
      insertTombstone(db, 'u2', {
        contentHash: computeTombstoneContentHash(fullWidthUrl),
        shingleDigests: [],
      })
      insertTombstone(db, 'u3', {
        contentHash: computeTombstoneContentHash(nfkcNote),
        shingleDigests: [],
      })

      const matcher = loadCoreTombstoneMatcher(sql => db.prepare(sql), new Set(['memory_tombstones']))
      expect(matcher.matches(inlineUrlFact)).toBe(true)
      expect(matcher.matches(`Alice: ${inlineUrlFact}`)).toBe(true)
      expect(matcher.matches(`Alice：${inlineUrlFact}`)).toBe(true)
      expect(matcher.matches('//example.com/allergy')).toBe(false)

      expect(matcher.matches(fullWidthUrl)).toBe(true)
      expect(matcher.matches('https://example.com/foo')).toBe(true)
      expect(matcher.matches('Alice: https://example.com/foo')).toBe(true)
      expect(matcher.matches('//example.com/foo')).toBe(false)

      expect(matcher.matches(nfkcNote)).toBe(true)
      expect(matcher.matches(`Alice: ${nfkcNote}`)).toBe(true)
      expect(matcher.matches('深度复盘架构设计')).toBe(false)
    } finally {
      db.close()
    }
  })

  it('skips malformed JSON rows and logs debug info while keeping valid tombstones active', () => {
    const db = openTombstoneDb()
    try {
      insertRawTombstoneRow(db, 'bad-json', '{not-json')
      insertRawTombstoneRow(db, 'empty-json', '   ')
      insertTombstone(db, 'valid', {
        contentHash: computeTombstoneContentHash('我不喝含糖饮料'),
        shingleDigests: extractTombstoneShingleDigests('我不喝含糖饮料'),
      })
      const logDebug = vi.fn<(msg: string, err: unknown) => void>()

      const matcher = loadCoreTombstoneMatcher(
        sql => db.prepare(sql),
        new Set(['memory_tombstones']),
        logDebug,
      )
      expect(logDebug).toHaveBeenCalledTimes(1)
      expect(matcher.matches('Alice: 我不喝含糖饮料')).toBe(true)
      expect(matcher.matches('我喜欢喝温开水')).toBe(false)
    } finally {
      db.close()
    }
  })

  it('degrades gracefully when memory_tombstones table is absent, empty, or contains only invalid rows', () => {
    const db = openTombstoneDb()
    try {
      const prepareSpy = vi.fn((sql: string) => db.prepare(sql))
      const missingTableMatcher = loadCoreTombstoneMatcher(prepareSpy, new Set())
      expect(prepareSpy).not.toHaveBeenCalled()
      expect(missingTableMatcher.matches('我对花生过敏')).toBe(false)

      const emptyTableMatcher = loadCoreTombstoneMatcher(sql => db.prepare(sql), new Set(['memory_tombstones']))
      expect(emptyTableMatcher.matches('我对花生过敏')).toBe(false)

      insertRawTombstoneRow(db, 'only-bad', '{broken')
      insertRawTombstoneRow(db, 'only-null', 'null')
      const logDebug = vi.fn<(msg: string, err: unknown) => void>()
      const invalidOnlyMatcher = loadCoreTombstoneMatcher(
        sql => db.prepare(sql),
        new Set(['memory_tombstones']),
        logDebug,
      )
      expect(logDebug).toHaveBeenCalledTimes(1)
      expect(invalidOnlyMatcher.matches('我对花生过敏')).toBe(false)
    } finally {
      db.close()
    }
  })
})
