import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { registerGraphTools } from '../src/tools.ts'

describe('Carbon-Fix Worker A graph schema & alias parity', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  it('declares avenlo_graph_write.parameters.json as clean string (no oneOf), accepts direct object payloads, and keeps set_meta null/empty clearing', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'avenlo-graph-oneof-'))
    dirs.push(cwd)
    const tools: Array<{
      name: string
      parameters?: { properties?: Record<string, unknown> }
      isConcurrencySafe?: (args: unknown) => boolean
      planAccess?: unknown
      execute: (args: Record<string, unknown>) => Promise<{ hash: string; result: string }>
    }> = []
    const agent = {
      session: { id: 's-graph-oneof', header: { cwd } },
      ctx: {
        get: () => undefined,
        tools: {
          register: (def: (typeof tools)[number]) => {
            tools.push(def)
            return () => {}
          },
        },
      },
    } as never as Agent

    const dispose = registerGraphTools(agent)
    try {
      const writeTool = tools.find(t => t.name === 'avenlo_graph_write')!
      const jsonProp = writeTool.parameters?.properties?.['json'] as Record<string, unknown> | undefined
      expect(jsonProp?.['type']).toBe('string')
      expect(jsonProp?.['oneOf']).toBeUndefined()

      const written = await writeTool.execute({
        path: 'sample.graph.json',
        json: { format: 'avenlo-graph', version: 1, name: 'Initial', parentNodeId: 'root-1', nodes: [{ id: 'n1', label: 'A' }], edges: [] },
      })
      expect(written.hash).toMatch(/^[a-f0-9]{64}$/u)

      const patchTool = tools.find(t => t.name === 'avenlo_graph_patch')!
      const opsItems = (patchTool.parameters?.properties?.['ops'] as { items?: { properties?: Record<string, Record<string, unknown>> } } | undefined)?.items?.properties
      for (const metaKey of ['name', 'graphType', 'parentGraph', 'parentNodeId']) {
        expect(opsItems?.[metaKey]?.['type']).toBe('string')
        expect(opsItems?.[metaKey]?.['oneOf']).toBeUndefined()
      }
      const patchedNull = await patchTool.execute({
        path: 'sample.graph.json',
        expected_hash: written.hash,
        ops: [{ op: 'set_meta', parentNodeId: null, name: '' }],
      })
      expect(patchedNull.hash).toMatch(/^[a-f0-9]{64}$/u)

      const readMaterial = tools.find(t => t.name === 'avenlo_graph_read_material')!
      expect(readMaterial.isConcurrencySafe?.({ path: 'sample.graph.json', nodeId: 'n1' })).toBe(true)
      await expect(Promise.resolve().then(() => readMaterial.isConcurrencySafe?.({ path: 'sample.graph.json', nodeId: 'n1', node_id: 'n1' })))
        .rejects.toThrow('别名')
    } finally {
      dispose()
    }
  })
})
