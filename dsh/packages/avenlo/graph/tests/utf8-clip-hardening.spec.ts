import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { clipUtf8Buffer } from '../src/tools.ts'
import { readBoundedTextFile } from '../src/utf8-clip.ts'

describe('graph clipUtf8Buffer RFC 3629 UTF-8 boundary hardening', () => {
  it('strips trailing orphan continuation bytes, overlong leads, CESU-8 surrogates, and out-of-range leads without emitting U+FFFD', () => {
    expect(clipUtf8Buffer(Buffer.from([0x68, 0x69, 0x80, 0x61]), 3).toString('utf8')).toBe('hi')
    expect(clipUtf8Buffer(Buffer.concat([Buffer.from('中', 'utf8'), Buffer.from([0x80, 0x61])]), 4).toString('utf8')).toBe('中')
    expect(clipUtf8Buffer(Buffer.from([0x61, 0xc0, 0xaf]), 3).toString('utf8')).toBe('a')
    expect(clipUtf8Buffer(Buffer.from([0x61, 0xe0, 0x9f, 0x80]), 4).toString('utf8')).toBe('a')
    expect(clipUtf8Buffer(Buffer.from([0x61, 0xed, 0xa0, 0x80]), 4).toString('utf8')).toBe('a')
    expect(clipUtf8Buffer(Buffer.from([0x61, 0xf0, 0x8f, 0x80, 0x80]), 5).toString('utf8')).toBe('a')
    expect(clipUtf8Buffer(Buffer.from([0x61, 0xf4, 0x90, 0x80, 0x80]), 5).toString('utf8')).toBe('a')
    expect(clipUtf8Buffer(Buffer.from('abc', 'utf8'), Number.NaN).byteLength).toBe(0)
    expect(clipUtf8Buffer(Buffer.from('abc', 'utf8'), 2.9).toString('utf8')).toBe('ab')
  })

  it('produces well-formed prefixes at every byte budget across ASCII, CJK, Greek, and supplementary emoji text', () => {
    const sample = 'Hello 世界 🚀 Καλημέρα 𠀋 end!'
    const raw = Buffer.from(sample, 'utf8')
    for (let budget = 0; budget <= raw.byteLength + 2; budget += 1) {
      const clipped = clipUtf8Buffer(raw, budget)
      expect(clipped.byteLength).toBeLessThanOrEqual(budget)
      const text = clipped.toString('utf8')
      expect(text.includes('\uFFFD')).toBe(false)
      expect(sample.startsWith(text)).toBe(true)
    }
  })

  it('preserves valid CJK characters followed by two or more orphan continuation bytes', async () => {
    const withOrphans = Buffer.concat([Buffer.from('中', 'utf8'), Buffer.from([0x80, 0x80])])
    expect(clipUtf8Buffer(withOrphans, withOrphans.byteLength).toString('utf8')).toBe('中')

    const dir = await mkdtemp(join(tmpdir(), 'avenlo-graph-utf8-'))
    try {
      const target = join(dir, 'sample.bin')
      const raw = Buffer.concat([Buffer.from('你好', 'utf8'), Buffer.from([0x80, 0x80]), Buffer.from('世界', 'utf8')])
      await writeFile(target, raw)
      const result = await readBoundedTextFile(target, 8)
      expect(result.binary).toBe(false)
      if (!result.binary) expect(result.content).toBe('你好')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
