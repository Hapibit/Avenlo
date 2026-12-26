import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { expect, it } from 'vitest'
import { GraphSelectionRegistry } from '../src/selection.ts'
import { captureGraphWorkspace, registerGraphTools } from '../src/tools.ts'

it.each(['relative', 'absolute', 'legacy'])('rejects stale %s graph reads and direct writes until workspace rebinding', async (pathKind) => {
  const temp = await mkdtemp(join(tmpdir(), 'graph-binding-probe-'))
  const oldWorkspace = await mkdtemp(join(temp, 'old-'))
  const newWorkspace = await mkdtemp(join(temp, 'new-'))
  let directory = oldWorkspace
  const filePath = 'same.graph.json'
  const original = JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [{ id: 'a', label: 'Original', x: 0, y: 0 }], edges: [] })
  const updated = original.replace('Original', 'WRONG WORKSPACE UPDATED')
  const tools: Array<{ name: string; execute(args: Record<string, unknown>): Promise<unknown> }> = []
  const rootId = 'probe-root' as SessionId
  const agent: Agent = {
    id: rootId, session: { id: rootId, header: { cwd: oldWorkspace } },
    ctx: { get: () => ({ get: () => directory, defaultDirectory: oldWorkspace }),
      tools: { register: (tool: typeof tools[number]) => { tools.push(tool); return () => {} } } },
  } as never
  const ctx = new Context()
  ctx.provide('sessionProjections', {
    register: async () => ({ stateOf: () => ({ admitted: new Map() }) }),
  } as never)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(PluginState)
  const registry = new GraphSelectionRegistry(ctx.pluginState)
  registry.attach(rootId)
  registerGraphTools(agent, { currentBinding: () => registry.current(rootId)?.graph })
  try {
    await writeFile(join(oldWorkspace, filePath), original)
    await writeFile(join(newWorkspace, filePath), original)
    const binding = {
      graph: { name: filePath, filePath, ...(pathKind === 'legacy' ? {} : { workspaceId: (await captureGraphWorkspace(oldWorkspace)).id }),
        dirty: false, savedToFile: true, nodeCount: 1, edgeCount: 0 },
      selection: { nodes: [], edges: [], nodeCount: 0, edgeCount: 0, truncated: false },
    }
    registry.set(rootId, binding)
    directory = newWorkspace
    const stalePath = registry.current(rootId)?.graph.filePath
    expect(stalePath).toBe(filePath)
    const read = tools.find(tool => tool.name === 'avenlo_graph_read')!
    const write = tools.find(tool => tool.name === 'avenlo_graph_write')!
    const target = pathKind === 'absolute' ? join(newWorkspace, filePath) : stalePath
    await expect(read.execute({ path: target })).rejects.toThrow(/工作目录已变化/)
    const hash = createHash('sha256').update(original).digest('hex')
    await expect(write.execute({ path: target, json: updated, expected_hash: hash })).rejects.toThrow(/工作目录已变化/)
    await write.execute({ path: 'other.graph.json', json: original })
    expect(await read.execute({ path: 'other.graph.json' })).toMatchObject({ hash })
    expect(await readFile(join(oldWorkspace, filePath), 'utf8')).toBe(original)
    expect(await readFile(join(newWorkspace, filePath), 'utf8')).toBe(original)
    registry.set(rootId, { ...binding, graph: { ...binding.graph, workspaceId: (await captureGraphWorkspace(newWorkspace)).id } })
    const loaded = await read.execute({ path: target }) as { hash: string }
    await write.execute({ path: target, json: updated, expected_hash: loaded.hash })
    expect(await readFile(join(newWorkspace, filePath), 'utf8')).toBe(updated)
  } finally {
    await ctx.fiber.dispose()
    await rm(temp, { recursive: true, force: true })
  }
})
