import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  GRAPH_PATCH_TOOL,
  GRAPH_WRITE_TOOL,
  registerGraphTools,
} from '../src/tools.ts'

interface RegisteredTool {
  readonly name: string
  execute(args: Record<string, unknown>, ...rest: unknown[]): Promise<{
    readonly result: string
    readonly hash?: string
  }>
}

interface PlanState {
  readonly active?: boolean
  readonly pending?: boolean
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function createPlanAwareAgent(
  cwd: string,
  services: Readonly<Record<string, unknown>>,
): { readonly agent: Agent; readonly getTool: (name: string) => RegisteredTool } {
  const tools: RegisteredTool[] = []
  const agent = {
    session: { id: 'sess-plan-guard', header: { cwd } },
    ctx: {
      get: (name: string) => services[name],
      tools: {
        register: (definition: RegisteredTool) => {
          tools.push(definition)
          return () => {}
        },
      },
    },
  } as never
  registerGraphTools(agent)
  return {
    agent,
    getTool: (name: string) => {
      const found = tools.find(tool => tool.name === name)
      if (found === undefined) throw new Error(`missing tool ${name}`)
      return found
    },
  }
}

const sampleGraph = `${JSON.stringify({
  format: 'avenlo-graph',
  version: 1,
  name: 'Plan Guard Graph',
  nodes: [{ id: 'n1', label: 'Existing', x: 0, y: 0 }],
  edges: [],
}, null, 2)}\n`

const updatedGraph = JSON.stringify({
  format: 'avenlo-graph',
  version: 1,
  name: 'Mutated Graph',
  nodes: [{ id: 'n1', label: 'Mutated', x: 0, y: 0 }],
  edges: [],
})

describe('graph write/patch plan-mode guard', () => {
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'avenlo-graph-plan-guard-'))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  it.each<{ readonly label: string; readonly state: PlanState }>([
    { label: 'active: true', state: { active: true } },
    { label: 'active: false, pending: true', state: { active: false, pending: true } },
    { label: 'active: true, pending: false (exit batch)', state: { active: true, pending: false } },
  ])('blocks write & patch while allowing read when preset-isolated planMode is $label', async ({ state }) => {
    const filePath = join(cwd, 'existing.graph.json')
    await writeFile(filePath, sampleGraph, 'utf8')
    const initialHash = sha256Hex(sampleGraph)

    const { getTool } = createPlanAwareAgent(cwd, {
      agentPresets: {
        serviceFor: (_agent: unknown, name: string) => (
          name === 'planMode' ? { get: () => state } : undefined
        ),
      },
      // Host fallback explicitly inactive — preset-isolated planMode must dominate.
      planMode: { get: () => ({ active: false, pending: false }) },
    })

    const readTool = getTool('avenlo_graph_read')
    const writeTool = getTool(GRAPH_WRITE_TOOL)
    const patchTool = getTool(GRAPH_PATCH_TOOL)

    // Read remains allowed in plan mode.
    const loaded = await readTool.execute({ path: 'existing.graph.json' })
    expect(loaded.hash).toBe(initialHash)

    // Creating a new graph fails closed without creating any file.
    await expect(writeTool.execute({
      path: 'created-in-plan.graph.json',
      json: updatedGraph,
    })).rejects.toThrow(/plan mode|计划模式/u)
    await expect(readFile(join(cwd, 'created-in-plan.graph.json'), 'utf8')).rejects.toThrow()

    // Overwriting an existing graph fails closed without touching disk.
    await expect(writeTool.execute({
      path: 'existing.graph.json',
      json: updatedGraph,
      expected_hash: initialHash,
    })).rejects.toThrow(/plan mode|计划模式/u)
    expect(await readFile(filePath, 'utf8')).toBe(sampleGraph)

    // Patching an existing graph fails closed without touching disk.
    await expect(patchTool.execute({
      path: 'existing.graph.json',
      expected_hash: initialHash,
      ops: [{ op: 'update_node', id: 'n1', patch: { label: 'Patched' } }],
    })).rejects.toThrow(/plan mode|计划模式/u)
    expect(await readFile(filePath, 'utf8')).toBe(sampleGraph)
  })

  it('respects preset isolation dominance and allows writes when plan mode is inactive', async () => {
    const filePath = join(cwd, 'existing.graph.json')
    await writeFile(filePath, sampleGraph, 'utf8')
    const initialHash = sha256Hex(sampleGraph)

    // Fallback to host ctx.get('planMode') when agentPresets is absent.
    const fallbackHarness = createPlanAwareAgent(cwd, {
      planMode: { get: () => ({ active: true, pending: false }) },
    })
    await expect(fallbackHarness.getTool(GRAPH_WRITE_TOOL).execute({
      path: 'fallback-blocked.graph.json',
      json: updatedGraph,
    })).rejects.toThrow(/plan mode|计划模式/u)
    await expect(fallbackHarness.getTool(GRAPH_PATCH_TOOL).execute({
      path: 'existing.graph.json',
      expected_hash: initialHash,
      ops: [{ op: 'update_node', id: 'n1', patch: { label: 'Blocked' } }],
    })).rejects.toThrow(/plan mode|计划模式/u)

    // Preset-isolated inactive planMode overrides an active host fallback.
    const allowedHarness = createPlanAwareAgent(cwd, {
      agentPresets: {
        serviceFor: (_agent: unknown, name: string) => (
          name === 'planMode' ? { get: () => ({ active: false, pending: false }) } : undefined
        ),
      },
      planMode: { get: () => ({ active: true, pending: true }) },
    })
    const patched = await allowedHarness.getTool(GRAPH_PATCH_TOOL).execute({
      path: 'existing.graph.json',
      expected_hash: initialHash,
      ops: [{ op: 'update_node', id: 'n1', patch: { label: 'Allowed Patch' } }],
    })
    expect(patched.hash).toMatch(/^[a-f0-9]{64}$/u)
    const written = await allowedHarness.getTool(GRAPH_WRITE_TOOL).execute({
      path: 'allowed-new.graph.json',
      json: updatedGraph,
    })
    expect(written.hash).toMatch(/^[a-f0-9]{64}$/u)
  })
})
