import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import {
  AM_BUDGET_SCHEMA_SQL,
  canonicalFactText,
  computeTombstoneContentHash,
  extractTombstoneShingleDigests,
  hasBlockedWindowsDevicePrefix,
  isPlainRecord,
  MEMORY_TOMBSTONES_TABLE_SQL,
  normalizeForTombstoneHash,
  sliceUtf16Safe,
  stripLeadingSpeakerPrefixes,
  utcDay,
} from '../src/index.ts'

describe('@deepseek-ai/dsh-avenlo-contracts', () => {
  it('produces identical contentHash and shingleDigests across half-width colon, full-width colon, and bare fact', () => {
    const halfWidth = 'Alice: 我对花生过敏'
    const fullWidth = 'Alice：我对花生过敏'
    const bare = '我对花生过敏'
    const expectedHash = computeTombstoneContentHash(bare)
    const expectedShingles = extractTombstoneShingleDigests(bare)

    expect(expectedHash).toMatch(/^[0-9a-f]{64}$/u)
    expect(expectedShingles.length).toBeGreaterThan(0)
    expect(stripLeadingSpeakerPrefixes(halfWidth)).toBe(bare)
    expect(stripLeadingSpeakerPrefixes(fullWidth)).toBe(bare)
    expect(stripLeadingSpeakerPrefixes('小明：我对花生过敏')).toBe(bare)
    expect(stripLeadingSpeakerPrefixes('小明：我喜欢喝茶')).toBe('我喜欢喝茶')
    expect(normalizeForTombstoneHash(halfWidth)).toBe(normalizeForTombstoneHash(bare))
    expect(normalizeForTombstoneHash(fullWidth)).toBe(normalizeForTombstoneHash(bare))
    expect(computeTombstoneContentHash(halfWidth)).toBe(expectedHash)
    expect(computeTombstoneContentHash(fullWidth)).toBe(expectedHash)
    expect(extractTombstoneShingleDigests(halfWidth)).toEqual(expectedShingles)
    expect(extractTombstoneShingleDigests(fullWidth)).toEqual(expectedShingles)
  })

  it('preserves http and https URLs when stripping speaker prefixes', () => {
    const httpsUrl = 'https://example.com:8080/a'
    const httpUrl = 'http://localhost:3000/callback'
    const inlineUrlFact = '我对花生严重过敏 https://example.com/allergy'
    const fullWidthUrl = 'https：//example.com/foo'
    expect(stripLeadingSpeakerPrefixes(httpsUrl)).toBe(httpsUrl)
    expect(stripLeadingSpeakerPrefixes(httpUrl)).toBe(httpUrl)
    expect(stripLeadingSpeakerPrefixes(inlineUrlFact)).toBe(inlineUrlFact)
    expect(stripLeadingSpeakerPrefixes(fullWidthUrl)).toBe(fullWidthUrl)
    expect(computeTombstoneContentHash(`Alice: ${inlineUrlFact}`)).toBe(computeTombstoneContentHash(inlineUrlFact))
    expect(extractTombstoneShingleDigests(`Alice: ${inlineUrlFact}`)).toEqual(extractTombstoneShingleDigests(inlineUrlFact))
    expect(computeTombstoneContentHash(fullWidthUrl)).toBe(computeTombstoneContentHash('https://example.com/foo'))
    expect(extractTombstoneShingleDigests(fullWidthUrl)).toEqual(extractTombstoneShingleDigests('https://example.com/foo'))
  })

  it('preserves Chinese phrases before a colon after NFKC normalization', () => {
    const nfkcNote = '我喜欢在周末整理技术笔记：深度复盘架构设计'.normalize('NFKC')
    expect(nfkcNote).toBe('我喜欢在周末整理技术笔记:深度复盘架构设计')
    expect(stripLeadingSpeakerPrefixes(nfkcNote)).toBe(nfkcNote)
    expect(computeTombstoneContentHash(`Alice: ${nfkcNote}`)).toBe(computeTombstoneContentHash(nfkcNote))
    expect(extractTombstoneShingleDigests(`Alice: ${nfkcNote}`)).toEqual(extractTombstoneShingleDigests(nfkcNote))
  })

  it('strips zero-width and format characters inside speaker prefixes and body text', () => {
    const bare = '我对花生过敏'
    const expectedHash = computeTombstoneContentHash(bare)
    const expectedShingles = extractTombstoneShingleDigests(bare)
    const variants = [
      '\ufeffAli\u200bce: 我对\u200b花生过敏',
      'Alice\u200b：\ufeff我\u200b对花生过敏',
      '\u200b我对\ufeff花生过敏',
    ]
    for (const variant of variants) {
      expect(stripLeadingSpeakerPrefixes(variant)).toBe(bare)
      expect(computeTombstoneContentHash(variant)).toBe(expectedHash)
      expect(extractTombstoneShingleDigests(variant)).toEqual(expectedShingles)
    }
  })

  it('strips compatibility colons and compact ASCII speaker prefixes without breaking Windows paths or mailto URLs', () => {
    expect(stripLeadingSpeakerPrefixes('Owner:Peanut')).toBe('Peanut')
    expect(computeTombstoneContentHash('Owner:Peanut')).toBe(computeTombstoneContentHash('Peanut'))
    expect(extractTombstoneShingleDigests('Owner:Peanut')).toEqual(extractTombstoneShingleDigests('Peanut'))

    expect(stripLeadingSpeakerPrefixes('Alice\uFE13 hello')).toBe('hello')
    expect(stripLeadingSpeakerPrefixes('Alice\uFE55hello')).toBe('hello')
    expect(computeTombstoneContentHash('Alice\uFE13 hello')).toBe(computeTombstoneContentHash('Alice: hello'))
    expect(extractTombstoneShingleDigests('Alice\uFE13 hello')).toEqual(extractTombstoneShingleDigests('Alice: hello'))
    expect(computeTombstoneContentHash('Alice\uFE55hello')).toBe(computeTombstoneContentHash('Alice: hello'))
    expect(extractTombstoneShingleDigests('Alice\uFE55hello')).toEqual(extractTombstoneShingleDigests('Alice: hello'))

    expect(stripLeadingSpeakerPrefixes('C:\\Users\\demo')).toBe('C:\\Users\\demo')
    expect(stripLeadingSpeakerPrefixes('C:/Users/demo')).toBe('C:/Users/demo')
    expect(stripLeadingSpeakerPrefixes('mailto:user@example.com')).toBe('mailto:user@example.com')
    expect(stripLeadingSpeakerPrefixes('https\uFE13//example.com/foo')).toBe('https://example.com/foo')
  })

  it('collapses punctuation and spaces inserted between Han characters without merging Latin words', () => {
    const bare = '花生过敏'
    const expectedHash = computeTombstoneContentHash(bare)
    const expectedShingles = extractTombstoneShingleDigests(bare)
    for (const variant of ['花.生.过.敏', '花·生·过·敏', '花-生-过-敏', '花 生 过 敏']) {
      expect(normalizeForTombstoneHash(variant)).toBe(bare)
      expect(computeTombstoneContentHash(variant)).toBe(expectedHash)
      expect(extractTombstoneShingleDigests(variant)).toEqual(expectedShingles)
    }

    expect(computeTombstoneContentHash('我.的.花.生.过.敏')).toBe(computeTombstoneContentHash('我的花生过敏'))
    expect(extractTombstoneShingleDigests('我.的.花.生.过.敏')).toEqual(extractTombstoneShingleDigests('我的花生过敏'))
    expect(computeTombstoneContentHash('我-对-花-生-过-敏')).toBe(computeTombstoneContentHash('我对花生过敏'))
    expect(extractTombstoneShingleDigests('我-对-花-生-过-敏')).toEqual(extractTombstoneShingleDigests('我对花生过敏'))
    expect(normalizeForTombstoneHash('hello-world')).toBe('hello-world')
    expect(extractTombstoneShingleDigests('hello world')).toHaveLength(3)
    expect(extractTombstoneShingleDigests('hello world')).not.toEqual(extractTombstoneShingleDigests('helloworld'))
  })

  it('uses locale-independent lowercasing in canonicalFactText', () => {
    const localeSpy = vi.spyOn(String.prototype, 'toLocaleLowerCase')
    try {
      expect(canonicalFactText('I LIKE PEANUTS')).toBe('ilikepeanuts')
      expect(localeSpy).not.toHaveBeenCalled()
    } finally {
      localeSpy.mockRestore()
    }
  })

  it('truncates UTF-16 text without splitting surrogate pairs', () => {
    const text = 'a😀b'
    expect(sliceUtf16Safe(text, 0)).toBe('')
    expect(sliceUtf16Safe(text, 1)).toBe('a')
    expect(sliceUtf16Safe(text, 2)).toBe('a')
    expect(sliceUtf16Safe(text, 3)).toBe('a😀')
    expect(sliceUtf16Safe(text, 4)).toBe('a😀b')
    expect(sliceUtf16Safe('😀', 1)).toBe('')
    expect(sliceUtf16Safe(text, Number.NaN)).toBe('')
  })

  it('blocks Windows NT and Win32 device path prefixes and allows ordinary paths', () => {
    expect(hasBlockedWindowsDevicePrefix('\\??\\C:\\x')).toBe(true)
    expect(hasBlockedWindowsDevicePrefix('/??/C:/x')).toBe(true)
    expect(hasBlockedWindowsDevicePrefix('\\\\?\\C:\\x')).toBe(true)
    expect(hasBlockedWindowsDevicePrefix('\\\\.\\pipe\\x')).toBe(true)
    expect(hasBlockedWindowsDevicePrefix('C:\\Users\\demo\\file.txt')).toBe(false)
    expect(hasBlockedWindowsDevicePrefix('/home/demo/file.txt')).toBe(false)
    expect(isPlainRecord({ ok: true })).toBe(true)
    expect(isPlainRecord(null)).toBe(false)
    expect(isPlainRecord([])).toBe(false)
  })

  it('initializes am_budget and memory_tombstones schemas idempotently', () => {
    const db = new DatabaseSync(':memory:')
    try {
      db.exec(AM_BUDGET_SCHEMA_SQL)
      db.exec(AM_BUDGET_SCHEMA_SQL)
      db.exec(MEMORY_TOMBSTONES_TABLE_SQL)
      db.exec(MEMORY_TOMBSTONES_TABLE_SQL)
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map(row => row['name'])
      expect(tables).toContain('am_state')
      expect(tables).toContain('am_budget')
      expect(tables).toContain('am_credit')
      expect(tables).toContain('memory_tombstones')
      expect(utcDay(Date.UTC(2026, 11, 30, 12, 0, 0))).toBe('2026-12-30')
    } finally {
      db.close()
    }
  })
})
