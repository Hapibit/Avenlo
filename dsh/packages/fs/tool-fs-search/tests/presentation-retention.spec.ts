/**
 * Memory retention of `glob` search metadata: paths split from a large ripgrep stdout string must
 * not keep that string alive once the Session holds only the metadata. The case forces full
 * garbage collection and checks that heap usage returns near its baseline.
 */

import { sep } from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { ItemRetainer, TextRetainer } from '@deepseek-ai/dsh-output-retention'
import { describe, expect, it } from 'vitest'
import { sampleAcrossTopLevel } from '../src/glob.ts'
import { globSearchMeta } from '../src/presentation.ts'
import type { SearchMeta } from '../src/presentation.ts'
import { previewLine, retainGrepMatches } from '../src/search-core.ts'
import type { GrepMatch } from '../src/search-core.ts'

setFlagsFromString('--expose-gc')
const collect = runInNewContext('gc') as () => void

const STDOUT_CHARS = 32 * 1024 * 1024

function fullGc(): void {
  collect()
  collect()
}

function metaFromLargeStdout(): SearchMeta {
  const line = `src/${'nested/'.repeat(20)}file.ts\n`
  const stdout = line.repeat(Math.ceil(STDOUT_CHARS / line.length))
  const paths = stdout.split('\n', 3)
  return globSearchMeta({ items: paths, truncated: true, seen: paths.length }, 1_000_000)
}

it('globSearchMeta drops the stdout string behind its paths', () => {
  fullGc()
  const before = process.memoryUsage().heapUsed
  const meta = metaFromLargeStdout()
  fullGc()
  expect(process.memoryUsage().heapUsed - before).toBeLessThan(STDOUT_CHARS / 4)
  expect(meta).toMatchObject({ shape: 'paths', paths: Array.from({ length: 3 }, () => `src/${'nested/'.repeat(20)}file.ts`) })
})

describe('retainGrepMatches, previewLine, and sampleAcrossTopLevel parity', () => {
  it('matches ItemRetainer.finish() exact RetainedItems shape across all cap boundaries', () => {
    const sample: GrepMatch[] = Array.from({ length: 5 }, (_, index) => ({
      path: `src/f${index}.ts`,
      lineNumber: index + 1,
      line: `match-${index}-long-line`,
    }))

    for (const [list, maxMatches] of [
      [[], 0],
      [[], 5],
      [sample, 0],
      [sample, 2],
      [sample, 5],
      [sample, 10],
    ] as const) {
      const reference = new ItemRetainer<GrepMatch>({ kind: 'head', maxItems: maxMatches })
      for (const match of list) reference.push({ ...match, line: previewLine(match.line, 10) })
      expect(retainGrepMatches([...list], maxMatches, 10)).toEqual(reference.finish())
    }
  })

  it('matches TextRetainer across ASCII, CJK, and surrogate-pair boundaries in previewLine', () => {
    const referencePreview = (line: string, maxBytes: number): string => {
      const retainer = new TextRetainer({ kind: 'head', maxBytes })
      retainer.push(line)
      const kept = retainer.finish()
      return kept.truncated ? `${kept.text} (line truncated)` : kept.text
    }

    const cases = [
      '',
      'hello',
      'a'.repeat(12),
      '你好世界', // 4 CJK chars = 12 UTF-8 bytes
      '😀😁😂😃', // 4 surrogate pairs = 8 UTF-16 units, 16 UTF-8 bytes
      'hi你好😀end', // mixed 1-, 3-, and 4-byte UTF-8 sequences
    ]

    for (const text of cases) {
      for (const maxBytes of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 15, 16, 18, 24, 36]) {
        expect(previewLine(text, maxBytes)).toBe(referencePreview(text, maxBytes))
      }
    }

    expect(() => previewLine('abc', -1)).toThrow(/non-negative integer/)
    expect(() => previewLine('', 1.5)).toThrow(/non-negative integer/)
  })

  it('preserves exact round-robin output order in sampleAcrossTopLevel across uneven and exhausted groups', () => {
    const p = (value: string) => value.replaceAll('/', sep)
    const uneven = [
      'alpha/1', 'alpha/2', 'alpha/3', 'alpha/4',
      'beta/1',
      'gamma/1', 'gamma/2',
      'delta/1', 'delta/2', 'delta/3',
    ].map(p)

    expect(sampleAcrossTopLevel(uneven, 0)).toEqual({ items: [], shown: 0, total: 4 })
    expect(sampleAcrossTopLevel(uneven, 3)).toEqual({
      items: ['alpha/1', 'beta/1', 'gamma/1'].map(p),
      shown: 3,
      total: 4,
    })
    expect(sampleAcrossTopLevel(uneven, 6)).toEqual({
      items: ['alpha/1', 'alpha/2', 'beta/1', 'gamma/1', 'gamma/2', 'delta/1'].map(p),
      shown: 4,
      total: 4,
    })
    expect(sampleAcrossTopLevel(uneven, 9)).toEqual({
      items: ['alpha/1', 'alpha/2', 'alpha/3', 'beta/1', 'gamma/1', 'gamma/2', 'delta/1', 'delta/2', 'delta/3'].map(p),
      shown: 4,
      total: 4,
    })

    // Explicit search root strips the root prefix before grouping.
    const rooted = ['pkg/a/1', 'pkg/a/2', 'pkg/b/1', 'pkg/c/1', 'pkg/c/2'].map(p)
    expect(sampleAcrossTopLevel(rooted, 4, 'pkg')).toEqual({
      items: ['pkg/a/1', 'pkg/a/2', 'pkg/b/1', 'pkg/c/1'].map(p),
      shown: 3,
      total: 3,
    })
  })
})
