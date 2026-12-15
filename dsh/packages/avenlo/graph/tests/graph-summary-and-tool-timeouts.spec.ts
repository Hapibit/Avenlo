import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { registerGraphTools } from '../src/tools.ts'

interface RegisteredTool {
  name: string
  timeoutMs?: number
  execute(args: Record<string, unknown>, ...rest: unknown[]): Promise<{ result: string; hash?: string }>
}

function fakeAgent(cwd: string): { agent: Agent; tools: RegisteredTool[] } {
  const tools: RegisteredTool[] = []
  const agent = {
    session: { id: 'sess-graph-b3', header: { cwd } },
    ctx: {
      get: () => undefined,
      tools: {
        register: (definition: RegisteredTool) => {
          tools.push(definition)
          return () => {}
        },
      },
    },
  } as never
  return { agent, tools }
}

describe('graph structural summary hash and tool timeout configuration', () => {
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'avenlo-graph-b3-'))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  it('returns structural summary with exact SHA-256 hash for oversized graphs and sets timeoutMs on write/patch', async () => {
    const nodes = Array.from({ length: 180 }, (_, idx) => ({
      id: `n-${idx}`,
      label: `Node ${idx}`,
      x: (idx % 10) * 450,
      y: Math.floor(idx / 10) * 240,
      description: 'D'.repeat(900),
    }))
    const raw = JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      name: 'Oversized Graph',
      nodes,
      edges: [{ id: 'e-1', source: 'n-0', target: 'n-1', label: 'links' }],
    })
    expect(Buffer.byteLength(raw, 'utf8')).toBeGreaterThan(128 * 1024)
    const filePath = join(cwd, 'huge.graph.json')
    await writeFile(filePath, raw, 'utf8')
    const expectedHash = createHash('sha256').update(raw, 'utf8').digest('hex')

    const fake = fakeAgent(cwd)
    registerGraphTools(fake.agent)
    const readTool = fake.tools.find(t => t.name === 'avenlo_graph_read')!
    const writeTool = fake.tools.find(t => t.name === 'avenlo_graph_write')!
    const patchTool = fake.tools.find(t => t.name === 'avenlo_graph_patch')!

    expect(writeTool.timeoutMs).toBe(30_000)
    expect(patchTool.timeoutMs).toBe(30_000)

    const out = await readTool.execute({ path: 'huge.graph.json' })
    expect(out.hash).toBe(expectedHash)
    const parsed = JSON.parse(out.result) as { summaryOnly: boolean; truncated: boolean; totalNodes: number; totalEdges: number }
    expect(parsed.summaryOnly).toBe(true)
    expect(parsed.truncated).toBe(true)
    expect(parsed.totalNodes).toBe(180)
    expect(parsed.totalEdges).toBe(1)
    expect(Buffer.byteLength(out.result, 'utf8')).toBeLessThan(40 * 1024)
  })
})
