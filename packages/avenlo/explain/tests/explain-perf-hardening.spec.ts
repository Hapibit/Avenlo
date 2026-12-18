import { performance } from 'node:perf_hooks'
import { describe, expect, it } from 'vitest'
import { truncateUtf8Bytes } from '../src/readonly-ptc.ts'
import { prepareExplainWidgetMeta } from '../src/sanitize.ts'
import {
  boundedDamerauLevenshtein,
  clearToolSearchIndexCache,
  getToolSearchIndexCacheStats,
  searchDeferredTools,
  type IndexedDeferredTool,
} from '../src/tool-deferral-search.ts'

describe('@deepseek-ai/dsh-avenlo-explain perf & security hardening', () => {
  it('stays strictly linear (zero ReDoS) on adversarial malformed unclosed HTML5 attributes', () => {
    const padding = 'a'.repeat(500)
    const samples = [
      `<head a=${padding}<div>safe-head-tail</div>`,
      `<meta a=${padding}<div>safe-meta-tail</div>`,
      `<div a=${padding}>x</div>`,
      `<div>ok</div></div a=${padding}<p>tail</p>`,
    ]
    const started = performance.now()
    for (const html of samples) {
      const meta = prepareExplainWidgetMeta({ title: 'ReDoS probe', html })
      expect(meta.html.length).toBeGreaterThan(0)
    }
    const elapsedMs = performance.now() - started
    expect(elapsedMs).toBeLessThan(50)

    expect(() =>
      prepareExplainWidgetMeta({
        title: 'Still blocks external after long attr',
        html: `<meta name="note" content="${padding}" /><img src="https://evil.example/a.png">`,
      }),
    ).toThrow('离线沙箱')
  })

  it('truncates multi-byte UTF-8 text cleanly without splitting surrogate pairs or CJK codepoints', () => {
    const sample = 'Hello 世界 🚀 Avenlo 测试 '.repeat(4_000)
    const started = performance.now()
    for (let i = 0; i < 20; i += 1) {
      const result = truncateUtf8Bytes(sample, 16_384)
      expect(result.truncated).toBe(true)
      expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThanOrEqual(16_384)
      expect(result.text.includes('\uFFFD')).toBe(false)
    }
    expect(performance.now() - started).toBeLessThan(50)

    const tiny = truncateUtf8Bytes('🚀🎉测试', 7)
    expect(tiny.truncated).toBe(true)
    expect(Buffer.byteLength(tiny.text, 'utf8')).toBeLessThanOrEqual(7)
    expect(tiny.text).toBe('🚀')
  })

  it('handles edit-distance-1 edge cases accurately and detects in-place catalog mutations in BM25 cache', () => {
    expect(boundedDamerauLevenshtein('ab', 'xb', 1)).toBe(1)
    expect(boundedDamerauLevenshtein('ab', 'ba', 1)).toBe(1)
    expect(boundedDamerauLevenshtein('screeshot', 'screenshot', 1)).toBe(1)
    expect(boundedDamerauLevenshtein('workflw', 'workflow', 1)).toBe(1)
    expect(boundedDamerauLevenshtein('abcd', 'wxyz', 1)).toBe(2)

    clearToolSearchIndexCache()
    const entries: IndexedDeferredTool[] = [
      {
        name: 'avenlo_alpha_helper',
        category: 'knowledge',
        description: 'Inspect alpha conceptual graph nodes',
        keywords: ['alpha', 'graph'],
        parametersSummary: '(id: string)',
        activated: false,
      },
      {
        name: 'avenlo_beta_runner',
        category: 'practice',
        description: 'Verify workflow sandbox boundaries',
        keywords: ['beta', 'workflow'],
        parametersSummary: '(path: string)',
        activated: false,
      },
    ]

    expect(searchDeferredTools(entries, 'alpha')[0]?.name).toBe('avenlo_alpha_helper')
    expect(searchDeferredTools(entries, 'alpha')[0]?.name).toBe('avenlo_alpha_helper')
    expect(getToolSearchIndexCacheStats()).toMatchObject({ hits: 1, misses: 1 })

    // Mutate description in-place to prove WeakMap entry field snapshot check catches mutations safely.
    entries[1] = { ...entries[1]!, description: 'Quantum entanglement matrix visualizer', keywords: ['quantum'] }
    const mutatedHits = searchDeferredTools(entries, 'quantum')
    expect(mutatedHits[0]?.name).toBe('avenlo_beta_runner')
    expect(getToolSearchIndexCacheStats().misses).toBe(2)
  })
})
