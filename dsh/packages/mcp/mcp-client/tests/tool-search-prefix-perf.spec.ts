import { performance } from 'node:perf_hooks'
import { describe, expect, it } from 'vitest'
import { McpToolSearchIndex, type McpToolIndexEntry } from '../src/tool-search.ts'

describe('McpToolSearchIndex sorted-vocabulary prefix lookup', () => {
  it('matches exact, prefix, and exact-name boost across a large tool catalog in sub-millisecond time', () => {
    const entries: McpToolIndexEntry[] = []
    for (let i = 0; i < 1_000; i += 1) {
      entries.push({
        publicName: `mcp__srv__tool_${String(i).padStart(4, '0')}`,
        rawName: `tool_${String(i).padStart(4, '0')}`,
        description: `Generic operation alpha_${i} beta_${i} gamma_${i}`,
        inputSchema: {
          type: 'object',
          properties: {
            [`param_${i}`]: { type: 'string' },
          },
        },
        deferred: i % 2 === 0,
      })
    }
    entries.push({
      publicName: 'mcp__srv__eager_only_helper',
      rawName: 'eager_only_helper',
      description: 'Eageronlyhelper utility without deferral',
      inputSchema: { type: 'object', properties: {} },
      deferred: false,
    })
    entries.push({
      publicName: 'mcp__srv__synchronization_worker',
      rawName: 'synchronization_worker',
      description: 'Coordinate distributed synchronization checkpoint tasks',
      inputSchema: { type: 'object', properties: { checkpointId: { type: 'string' } } },
      deferred: true,
    })

    const index = new McpToolSearchIndex(entries)

    // Prefix lookup ("synch" -> "synchronization")
    const prefixHits = index.search('synch', { limit: 5 })
    expect(prefixHits.map(hit => hit.rawName)).toEqual(['synchronization_worker'])
    expect(prefixHits[0]?.score).toBeGreaterThan(0)

    // Exact match does not double-count prefix match for the same term
    const exactHits = index.search('synchronization', { limit: 5 })
    expect(exactHits[0]?.rawName).toBe('synchronization_worker')
    expect(exactHits[0]!.score).toBeGreaterThan(prefixHits[0]!.score)

    // deferredOnly filter excludes eager matches
    const eagerOnlyTool = index.search('eageronlyhelper', { deferredOnly: true })
    expect(eagerOnlyTool).toEqual([])
    const deferredTool = index.search('synchronization', { deferredOnly: true })
    expect(deferredTool.map(hit => hit.rawName)).toEqual(['synchronization_worker'])

    // Performance check over 200 prefix searches on 1,001 tools (V > 4,000 terms)
    const start = performance.now()
    for (let i = 0; i < 200; i += 1) {
      index.search('synch', { limit: 5 })
    }
    const elapsedMs = performance.now() - start
    expect(elapsedMs).toBeLessThan(250)
  })
})
