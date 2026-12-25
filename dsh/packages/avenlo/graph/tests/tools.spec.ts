import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent'
import type { DomainHandle, DomainOptions, PluginStateApi } from '@deepseek-ai/dsh-plugin-state'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { parseGraphJson } from '../src/graph-file.ts'
import * as avenloGraph from '../src/index.ts'
import {
  captureGraphWorkspace,
  clipUtf8Buffer,
  cwdOfAgent,
  defaultGlobalGraphDirectory,
  hashBytes,
  registerGraphTools,
  resolveCanonicalInside,
  writeGraphAtomically,
} from '../src/tools.ts'

const emptyDoc = JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [], edges: [] })

const temporaryNames = (names: string[]): string[] => names.filter(name => name.startsWith('.tmp-') || name.endsWith('.tmp') || name.endsWith('.lock'))

interface RegisteredTool {
  name: string
  description: string
  parameters?: { properties?: Record<string, { description?: string }> }
  planAccess?: 'read'
  isConcurrencySafe?: (args: unknown) => boolean
  timeoutMs?: number
  execute(args: Record<string, unknown>, ...rest: unknown[]): Promise<unknown>
}

function fakeAgent(
  cwd?: string,
  effective?: { get: () => string; defaultDirectory: string },
  services?: Readonly<Record<string, unknown>>,
): { agent: Agent; tools: RegisteredTool[]; disposed: number } {
  const tools: RegisteredTool[] = []
  const state = { disposed: 0 }
  const agent = {
    session: { id: 'sess-graph-test', header: { cwd } },
    ctx: {
      get: (name: string) => name === 'workingDirectory' ? effective : services?.[name],
      tools: {
        register: (definition: RegisteredTool) => {
          tools.push(definition)
          return () => { state.disposed += 1 }
        },
      },
    },
  } as never
  return { agent, tools, get disposed() { return state.disposed } }
}

describe('avenlo graph tools', () => {
  let cwd: string
  let outside: string

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'avenlo-graph-tools-'))
    outside = await mkdtemp(join(tmpdir(), 'avenlo-graph-outside-'))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })

  it('registers all graph tools and disposes idempotently', () => {
    const fake = fakeAgent(cwd)
    const dispose = registerGraphTools(fake.agent)
    expect(fake.tools.map(tool => tool.name)).toEqual([
      'avenlo_graph_read',
      'avenlo_graph_write',
      'avenlo_graph_patch',
      'avenlo_graph_read_material',
    ])
    expect(fake.tools.find(tool => tool.name === 'avenlo_graph_read')?.planAccess).toBe('read')
    expect(fake.tools.find(tool => tool.name === 'avenlo_graph_read')?.isConcurrencySafe?.({ path: 'demo.graph.json' })).toBe(true)
    expect(fake.tools.find(tool => tool.name === 'avenlo_graph_read')?.timeoutMs).toBe(15_000)
    expect(fake.tools.find(tool => tool.name === 'avenlo_graph_read_material')?.planAccess).toBe('read')
    expect(fake.tools.find(tool => tool.name === 'avenlo_graph_read_material')?.isConcurrencySafe?.({
      path: 'demo.graph.json',
      node_id: 'n1',
    })).toBe(true)
    expect(fake.tools.find(tool => tool.name === 'avenlo_graph_read_material')?.timeoutMs).toBe(30_000)
    expect(fake.tools.find(tool => tool.name === 'avenlo_graph_write')?.planAccess).toBeUndefined()
    const patchDef = fake.tools.find(tool => tool.name === 'avenlo_graph_patch')
    expect(patchDef?.planAccess).toBeUndefined()
    const opsDescription = patchDef?.parameters?.properties?.['ops']?.description
    expect(opsDescription).toContain('例：[{"op":"add_node"')
    expect(opsDescription).toContain('"add_edge"')
    expect(opsDescription).toContain('"update_node"')
    dispose()
    expect(fake.disposed).toBe(4)
  })

  it('uses the committed working directory after a change and falls back to the dedicated global graph directory when no workspace is open', async () => {
    const tempHome = await mkdtemp(join(tmpdir(), 'avenlo-global-home-'))
    vi.stubEnv('DSH_HOME', tempHome)
    try {
      const expectedGlobal = defaultGlobalGraphDirectory()
      expect(expectedGlobal).toBe(join(tempHome, 'avenlo', 'graphs'))
      const configuredFallback = { get: () => cwd, defaultDirectory: cwd }
      expect(cwdOfAgent(fakeAgent().agent)).toBe(expectedGlobal)
      expect(cwdOfAgent(fakeAgent(undefined, configuredFallback).agent)).toBe(expectedGlobal)
      const changed = { get: () => outside, defaultDirectory: cwd }
      expect(cwdOfAgent(fakeAgent(cwd, changed).agent)).toBe(outside)
      expect(cwdOfAgent(fakeAgent(undefined, changed).agent)).toBe(outside)

      // Pure-learning session without workspace can write and read graphs inside default global dir
      const fake = fakeAgent(undefined)
      registerGraphTools(fake.agent)
      const write = fake.tools.find(tool => tool.name === 'avenlo_graph_write')!
      const read = fake.tools.find(tool => tool.name === 'avenlo_graph_read')!
      const doc = JSON.stringify({
        format: 'avenlo-graph',
        version: 1,
        name: '微积分全局笔记图',
        nodes: [{ id: 'n1', label: '牛顿-莱布尼茨公式', x: 0, y: 0 }],
        edges: [],
      })
      await write.execute({ path: 'calculus.graph.json', json: doc })
      const loaded = await read.execute({ path: 'calculus.graph.json' }) as { result: string; hash: string }
      expect(loaded.result).toContain('牛顿-莱布尼茨公式')
      expect((await stat(join(expectedGlobal, 'calculus.graph.json'))).isFile()).toBe(true)
    } finally {
      vi.unstubAllEnvs()
      await rm(tempHome, { recursive: true, force: true })
    }
  })

  it('refuses a model write if the live working directory changes before the filesystem commit', async () => {
    let directory = cwd
    const { agent, tools } = fakeAgent(cwd, { get: () => directory, defaultDirectory: cwd })
    const writes: unknown[] = []
    registerGraphTools(agent, { onWrite: (event) => { writes.push(event) } })
    const tool = tools.find(entry => entry.name === 'avenlo_graph_write')
    if (tool === undefined) throw new Error('missing graph tool')
    const pending = tool.execute({ path: 'raced.graph.json', json: emptyDoc })
    directory = outside
    await expect(pending).rejects.toThrow(/工作目录/)
    await expect(readFile(join(cwd, 'raced.graph.json'))).rejects.toThrow()
    await expect(readFile(join(outside, 'raced.graph.json'))).rejects.toThrow()
    expect(writes).toEqual([])
  })

  it('refuses a model write that reuses a hash read before switching to another directory with identical content', async () => {
    let directory = cwd
    const { agent, tools } = fakeAgent(cwd, { get: () => directory, defaultDirectory: cwd })
    const writes: unknown[] = []
    registerGraphTools(agent, { onWrite: (event) => { writes.push(event) } })
    const read = tools.find(entry => entry.name === 'avenlo_graph_read')
    const write = tools.find(entry => entry.name === 'avenlo_graph_write')
    if (read === undefined || write === undefined) throw new Error('missing graph tools')
    const original = JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'a', label: 'Same', x: 0, y: 0 }],
      edges: [],
    })
    const updated = JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'b', label: 'Updated', x: 10, y: 20 }],
      edges: [],
    })
    await writeFile(join(cwd, 'same.graph.json'), original, 'utf8')
    await writeFile(join(outside, 'same.graph.json'), original, 'utf8')

    const readA = await read.execute({ path: 'same.graph.json' }) as { result: string; hash: string }
    directory = outside
    await expect(write.execute({
      path: 'same.graph.json',
      json: updated,
      expected_hash: readA.hash,
    })).rejects.toThrow(/工作目录/)
    expect(await readFile(join(outside, 'same.graph.json'), 'utf8')).toBe(original)
    expect(writes).toEqual([])

    const readB = await read.execute({ path: 'same.graph.json' }) as { result: string; hash: string }
    expect(readB.hash).toBe(readA.hash)
    await write.execute({ path: 'same.graph.json', json: updated, expected_hash: readB.hash })
    expect(JSON.parse(await readFile(join(outside, 'same.graph.json'), 'utf8'))).toMatchObject({
      nodes: [{ id: 'b', label: 'Updated' }],
    })
    expect(await readFile(join(cwd, 'same.graph.json'), 'utf8')).toBe(original)
    expect(writes).toHaveLength(1)
  })

  it('writes a validated graph and reads it back inside the session cwd', async () => {
    const fake = fakeAgent(cwd)
    registerGraphTools(fake.agent)
    const write = fake.tools.find(tool => tool.name === 'avenlo_graph_write')
    const read = fake.tools.find(tool => tool.name === 'avenlo_graph_read')
    const graph = JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'a', label: 'A', x: 0, y: 0, shape: 'process' }],
      edges: [],
    })
    const written = await write?.execute({ path: 'diagram.graph.json', json: graph }) as { result: string }
    expect(written.result).toContain('1 个节点')
    const loaded = await read?.execute({ path: 'diagram.graph.json' }) as { result: string }
    expect(JSON.parse(loaded.result)).toMatchObject({ format: 'avenlo-graph', nodes: [{ id: 'a' }] })
  })

  it('fills only missing model-authored coordinates and hashes the exact normalized bytes', async () => {
    const fake = fakeAgent(cwd)
    registerGraphTools(fake.agent)
    const write = fake.tools.find(tool => tool.name === 'avenlo_graph_write')!
    const read = fake.tools.find(tool => tool.name === 'avenlo_graph_read')!
    const path = '.avenlo/graphs/model.graph.json'
    const input = { format: 'avenlo-graph', version: 1, name: 'Graph', carried: { extra: true },
      nodes: [{ id: 'start', label: 'Start', shape: 'startend' }, { id: 'step', label: 'Step', x: 123.5 }],
      edges: [{ id: 'edge', source: 'start', target: 'step' }] }
    await write.execute({ path, json: JSON.stringify(input) })
    const bytes = await readFile(join(cwd, path), 'utf8')
    const disk: unknown = JSON.parse(bytes)
    expect(disk).toEqual({ ...input, nodes: [{ ...input.nodes[0], x: 0, y: 0 }, { ...input.nodes[1], y: 0 }] })
    const loaded = await read.execute({ path })
    expect(loaded).toEqual({ result: bytes, hash: createHash('sha256').update(bytes).digest('hex') })
    await expect(write.execute({ path: '.avenlo/graphs/invalid.graph.json', json: JSON.stringify({ ...input,
      nodes: [{ id: 'start', label: 'Start', x: '0' }, input.nodes[1]] }) })).rejects.toThrow(/x/u)
  })

  it('leaves room for standard cards, tall cards and groups in the default model layout', async () => {
    const fake = fakeAgent(cwd)
    registerGraphTools(fake.agent)
    const write = fake.tools.find(tool => tool.name === 'avenlo_graph_write')!
    const path = '.avenlo/graphs/grid.graph.json'
    const nodes = Array.from({ length: 5 }, (_, index) => ({ id: `n${index}`, label: `Node ${index}` }))
    await write.execute({ path, json: JSON.stringify({ format: 'avenlo-graph', version: 1, nodes, edges: [] }) })
    const graph = parseGraphJson(await readFile(join(cwd, path), 'utf8'))
    expect(graph.nodes[0]).toMatchObject({ x: 0, y: 0 })
    expect(graph.nodes[1]).toMatchObject({ x: 600, y: 0 })
    expect(graph.nodes[4]).toMatchObject({ x: 0, y: 300 })
  })

  it('rejects paths outside the session cwd and invalid payloads', async () => {
    const fake = fakeAgent(cwd)
    registerGraphTools(fake.agent)
    const write = fake.tools.find(tool => tool.name === 'avenlo_graph_write')
    await expect(write?.execute({ path: '../escape.graph.json', json: '{}' })).rejects.toThrow()
    await expect(write?.execute({ path: 'x.graph.json', json: '{"format":"other"}' })).rejects.toThrow()
  })

  it('rejects a write whose expected_hash no longer matches the user-edited file', async () => {
    const fake = fakeAgent(cwd)
    registerGraphTools(fake.agent)
    const write = fake.tools.find(tool => tool.name === 'avenlo_graph_write')
    const original = JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }],
      edges: [],
    })
    const edited = JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'user', label: '用户编辑', x: 1, y: 2 }],
      edges: [],
    })
    const path = join(cwd, 'diagram.graph.json')
    await writeFile(path, original, 'utf8')
    const staleHash = createHash('sha256').update(original, 'utf8').digest('hex')
    await writeFile(path, edited, 'utf8')
    await expect(write?.execute({ path: 'diagram.graph.json', json: original, expected_hash: staleHash })).rejects.toThrow(/expected_hash/)
    expect(await readFile(path, 'utf8')).toBe(edited)
  })

  it('returns a SHA-256 hash of the exact file bytes without changing result text', async () => {
    const fake = fakeAgent(cwd)
    registerGraphTools(fake.agent)
    const read = fake.tools.find(tool => tool.name === 'avenlo_graph_read')
    const text = '{\n  "format": "avenlo-graph",\n  "version": 1,\n  "nodes": [],\n  "edges": []\n}\n'
    const path = join(cwd, 'draft.graph.json')
    await writeFile(path, text, 'utf8')
    const loaded = await read?.execute({ path: 'draft.graph.json' }) as { result: string; hash: string }
    expect(loaded.result).toBe(text)
    expect(loaded.hash).toBe(createHash('sha256').update(text, 'utf8').digest('hex'))
  })

  it('writes when expected_hash matches and the returned hash changes afterwards', async () => {
    const fake = fakeAgent(cwd)
    registerGraphTools(fake.agent)
    const read = fake.tools.find(tool => tool.name === 'avenlo_graph_read')
    const write = fake.tools.find(tool => tool.name === 'avenlo_graph_write')
    const path = join(cwd, 'diagram.graph.json')
    const first = JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }],
      edges: [],
    })
    const next = JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'b', label: 'B', x: 2, y: 3 }],
      edges: [],
    })
    await writeFile(path, first, 'utf8')
    const before = await read?.execute({ path: 'diagram.graph.json' }) as { hash: string }
    const written = await write?.execute({ path: 'diagram.graph.json', json: next, expected_hash: before.hash }) as { result: string }
    expect(written.result).toContain('1 个节点')
    expect(await readFile(path, 'utf8')).toBe(next)
    const after = await read?.execute({ path: 'diagram.graph.json' }) as { hash: string }
    expect(after.hash).toBe(createHash('sha256').update(next, 'utf8').digest('hex'))
    expect(after.hash).not.toBe(before.hash)
  })

  it('rejects a write with expected_hash when the file does not exist', async () => {
    const fake = fakeAgent(cwd)
    registerGraphTools(fake.agent)
    const write = fake.tools.find(tool => tool.name === 'avenlo_graph_write')
    const graph = JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [], edges: [] })
    await expect(write?.execute({
      path: 'missing.graph.json', json: graph, expected_hash: 'a'.repeat(64),
    })).rejects.toThrow(/不存在/)
    expect(await readFile(join(cwd, 'missing.graph.json'), 'utf8').catch((error: unknown) => (error as NodeJS.ErrnoException).code))
      .toBe('ENOENT')
  })

  it('rejects overwriting an existing file when expected_hash is omitted', async () => {
    const fake = fakeAgent(cwd)
    registerGraphTools(fake.agent)
    const write = fake.tools.find(tool => tool.name === 'avenlo_graph_write')
    const first = JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }],
      edges: [],
    })
    const next = JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'b', label: 'B', x: 1, y: 1 }],
      edges: [],
    })
    const path = join(cwd, 'diagram.graph.json')
    await writeFile(path, first, 'utf8')
    await expect(write?.execute({ path: 'diagram.graph.json', json: next })).rejects.toThrow(/目标文件已存在.*expected_hash/)
    expect(await readFile(path, 'utf8')).toBe(first)
  })

  it('rejects reading non-graph extensions and non-graph JSON files via avenlo_graph_read', async () => {
    const fake = fakeAgent(cwd)
    registerGraphTools(fake.agent)
    const read = fake.tools.find(tool => tool.name === 'avenlo_graph_read')
    await writeFile(join(cwd, '.env'), 'SECRET=123\n', 'utf8')
    await writeFile(join(cwd, 'notes.txt'), 'plain text', 'utf8')
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }), 'utf8')
    const validPlainJson = JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'n1', label: 'Valid', x: 0, y: 0 }],
      edges: [],
    })
    await writeFile(join(cwd, 'valid.JSON'), validPlainJson, 'utf8')

    await expect(read?.execute({ path: '.env' })).rejects.toThrow(/\.graph\.json/)
    await expect(read?.execute({ path: 'notes.txt' })).rejects.toThrow(/\.graph\.json/)
    await expect(read?.execute({ path: 'package.json' })).rejects.toThrow(/avenlo-graph/)
    const ok = await read?.execute({ path: 'valid.JSON' }) as { result: string; hash: string }
    expect(ok.result).toBe(validPlainJson)
  })

  it('rejects reads and expected_hash checks above the 2MB limit without writing', async () => {
    const fake = fakeAgent(cwd)
    registerGraphTools(fake.agent)
    const read = fake.tools.find(tool => tool.name === 'avenlo_graph_read')
    const write = fake.tools.find(tool => tool.name === 'avenlo_graph_write')
    const path = join(cwd, 'huge.graph.json')
    const huge = 'x'.repeat(2 * 1024 * 1024 + 1)
    await writeFile(path, huge, 'utf8')
    await expect(read?.execute({ path: 'huge.graph.json' })).rejects.toThrow(/2MB/)
    await expect(write?.execute({ path: 'huge.graph.json', json: emptyDoc, expected_hash: 'a'.repeat(64) }))
      .rejects.toThrow(/2MB/)
    expect(await readFile(path, 'utf8')).toBe(huge)
  })

  it('rechecks expected_hash before rename and removes the temporary file', async () => {
    const target = join(cwd, 'race.graph.json')
    const original = JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }],
      edges: [],
    })
    const edited = JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'user', label: '用户编辑', x: 1, y: 2 }],
      edges: [],
    })
    await writeFile(target, edited, 'utf8')
    const stale = createHash('sha256').update(original, 'utf8').digest('hex')
    await expect(writeGraphAtomically(target, original, stale)).rejects.toThrow(/expected_hash/)
    expect(await readFile(target, 'utf8')).toBe(edited)
    expect(temporaryNames(await readdir(cwd))).toEqual([])
  })

  it('does not create the target when it disappears before rename', async () => {
    const target = join(cwd, 'gone.graph.json')
    await rm(target, { force: true })
    await expect(writeGraphAtomically(target, emptyDoc, 'a'.repeat(64))).rejects.toThrow(/不存在/)
    expect(await readFile(target, 'utf8').catch((error: unknown) => (error as NodeJS.ErrnoException).code))
      .toBe('ENOENT')
    expect(temporaryNames(await readdir(cwd))).toEqual([])
  })

  it('rejects directory symlink/junction escapes for both read and write', async () => {
    const secretPath = join(outside, 'secret.graph.json')
    const secret = JSON.stringify({
      format: 'avenlo-graph', version: 1,
      nodes: [{ id: 'secret', label: 'Secret', x: 0, y: 0 }],
      edges: [],
    })
    await writeFile(secretPath, secret, 'utf8')
    const linkDir = join(cwd, 'linked-out')
    await symlink(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir')

    const fake = fakeAgent(cwd)
    registerGraphTools(fake.agent)
    const read = fake.tools.find(tool => tool.name === 'avenlo_graph_read')
    const write = fake.tools.find(tool => tool.name === 'avenlo_graph_write')

    await expect(resolveCanonicalInside(cwd, 'linked-out')).rejects.toThrow()
    await expect(resolveCanonicalInside(cwd, 'linked-out/secret.graph.json')).rejects.toThrow()
    await expect(read?.execute({ path: 'linked-out/secret.graph.json' })).rejects.toThrow()
    await expect(write?.execute({ path: 'linked-out/secret.graph.json', json: emptyDoc })).rejects.toThrow()
    await expect(write?.execute({ path: 'linked-out/nested/new.graph.json', json: emptyDoc })).rejects.toThrow()

    expect(await readFile(secretPath, 'utf8')).toBe(secret)
    await expect(stat(join(outside, 'nested'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('serializes concurrent writes with atomic-write locks and emits onWrite metadata', async () => {
    const events: Array<{ filePath: string; sha256: string; updatedAt: number }> = []
    const fake = fakeAgent(cwd)
    registerGraphTools(fake.agent, { onWrite: (event) => { events.push(event) } })
    const write = fake.tools.find(tool => tool.name === 'avenlo_graph_write')
    expect(write?.description).toContain('graphType')
    expect(write?.description).toContain('sources')
    expect(write?.description).toContain('certainty')

    const g1 = JSON.stringify({
      format: 'avenlo-graph', version: 1, graphType: 'architecture',
      nodes: [{ id: 'a', label: 'A', x: 0, y: 0 }], edges: [],
    })
    const g2 = JSON.stringify({
      format: 'avenlo-graph', version: 1, graphType: 'knowledge',
      nodes: [{ id: 'b', label: 'B', x: 10, y: 20 }], edges: [],
    })
    const settled = await Promise.allSettled([
      write?.execute({ path: 'sub/concurrent.graph.json', json: g1 }),
      write?.execute({ path: 'sub/concurrent.graph.json', json: g2 }),
    ])
    const fulfilled = settled.filter(item => item.status === 'fulfilled')
    const rejected = settled.filter((item): item is PromiseRejectedResult => item.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(String(rejected[0]?.reason)).toMatch(/目标文件已存在/)

    await Promise.all([
      write?.execute({ path: 'sub/one.graph.json', json: g1 }),
      write?.execute({ path: 'sub/two.graph.json', json: g2 }),
    ])

    expect(events).toHaveLength(3)
    expect(events[0]?.filePath).toBe('sub/concurrent.graph.json')
    expect(events[0]?.sha256).toMatch(/^[0-9a-f]{64}$/)
    const finalDisk = await readFile(join(cwd, 'sub', 'concurrent.graph.json'), 'utf8')
    expect([g1, g2]).toContain(finalDisk)
    expect(temporaryNames(await readdir(join(cwd, 'sub')))).toEqual([])
  })

  it('blocks graph writes and patches under read-only sandbox while keeping reads working', async () => {
    const initial = JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [{ id: 'n1', label: 'Node 1', description: 'Readonly material target', x: 0, y: 0 }],
      edges: [],
    })
    const targetPath = join(cwd, 'readonly.graph.json')
    await writeFile(targetPath, initial, 'utf8')

    const policies = [
      { requiresReadOnlyProcess: () => true },
      { resolve: () => ({ mode: 'read-only' }) },
    ] as const

    for (const policy of policies) {
      const fake = fakeAgent(cwd, undefined, { sandboxPolicy: policy })
      registerGraphTools(fake.agent)
      const read = fake.tools.find(tool => tool.name === 'avenlo_graph_read')
      const readMaterial = fake.tools.find(tool => tool.name === 'avenlo_graph_read_material')
      const write = fake.tools.find(tool => tool.name === 'avenlo_graph_write')
      const patch = fake.tools.find(tool => tool.name === 'avenlo_graph_patch')

      const loaded = await read?.execute({ path: 'readonly.graph.json' }) as { result: string; hash: string }
      expect(loaded.result).toBe(initial)
      const material = await readMaterial?.execute({ path: 'readonly.graph.json', node_id: 'n1' }) as { result: string }
      expect(material.result).toContain('Node 1')

      await expect(write?.execute({
        path: 'blocked.graph.json',
        json: emptyDoc,
      })).rejects.toThrow(/read-only|只读沙箱/u)
      await expect(write?.execute({
        path: 'readonly.graph.json',
        json: emptyDoc,
        expected_hash: loaded.hash,
      })).rejects.toThrow(/read-only|只读沙箱/u)
      await expect(patch?.execute({
        path: 'readonly.graph.json',
        expected_hash: loaded.hash,
        ops: [{ op: 'update_node', id: 'n1', patch: { label: 'Mutated' } }],
      })).rejects.toThrow(/read-only|只读沙箱/u)

      expect(await readFile(targetPath, 'utf8')).toBe(initial)
      await expect(stat(join(cwd, 'blocked.graph.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it('penetrates kb sources in avenlo_graph_read_material when knowledge service is registered and degrades cleanly otherwise', async () => {
    const graphDoc = JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [
        {
          id: 'n-kb',
          label: '拥塞避免',
          x: 0,
          y: 0,
          sources: [
            { kind: 'kb', label: 'RFC 5681 节选', path: 'docs/tcp.pdf', page: 7 },
            { kind: 'kb', label: '不存在的资料', path: 'kb/missing.md' },
          ],
        },
      ],
      edges: [],
    })
    await writeFile(join(cwd, 'kb-linked.graph.json'), graphDoc, 'utf8')

    // 1. Registered avenloKnowledgeUi resolves kb source excerpts cleanly
    const readSourceForSession = vi.fn(async (_sessionId: string, req: { path?: string; page?: number }) => {
      if (req.path === 'docs/tcp.pdf') {
        return {
          found: true,
          path: 'docs/tcp.pdf',
          page: 7,
          libraryName: '计算机网络教材',
          content: '每经过一个 RTT，拥塞窗口 cwnd 线性增加约 1 个 MSS。',
        }
      }
      return { found: false, reason: 'not-found' }
    })
    const withKb = fakeAgent(cwd, undefined, { avenloKnowledgeUi: { readSourceForSession } })
    registerGraphTools(withKb.agent)
    const readMaterialWithKb = withKb.tools.find(tool => tool.name === 'avenlo_graph_read_material')!
    const rawWithKb = await readMaterialWithKb.execute({ path: 'kb-linked.graph.json', node_id: 'n-kb' }) as { result: string }
    const parsedWithKb = JSON.parse(rawWithKb.result) as { sources: Array<Record<string, unknown>> }

    expect(readSourceForSession).toHaveBeenCalledTimes(2)
    expect(parsedWithKb.sources[0]).toMatchObject({
      kind: 'kb',
      label: 'RFC 5681 节选',
      path: 'docs/tcp.pdf',
      page: 7,
      libraryName: '计算机网络教材',
      content: '每经过一个 RTT，拥塞窗口 cwnd 线性增加约 1 个 MSS。',
    })
    expect(parsedWithKb.sources[1]).toMatchObject({
      kind: 'kb',
      label: '不存在的资料',
      path: 'kb/missing.md',
      missing: true,
      reason: 'not-found',
    })

    // 2. Without knowledge service registered, degrades safely with available: false
    const withoutKb = fakeAgent(cwd)
    registerGraphTools(withoutKb.agent)
    const readMaterialNoKb = withoutKb.tools.find(tool => tool.name === 'avenlo_graph_read_material')!
    const rawNoKb = await readMaterialNoKb.execute({ path: 'kb-linked.graph.json', node_id: 'n-kb' }) as { result: string }
    const parsedNoKb = JSON.parse(rawNoKb.result) as { sources: Array<Record<string, unknown>> }
    expect(parsedNoKb.sources[0]).toMatchObject({ kind: 'kb', path: 'docs/tcp.pdf', available: false })
  })

  it('resolves root session ID across depth >= 2 subagents in avenlo_graph_read_material', async () => {
    const graphDoc = JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [
        {
          id: 'n-deep',
          label: '多层子代理溯源',
          x: 0,
          y: 0,
          sources: [{ kind: 'kb', label: '深层引用', path: 'kb/deep.pdf', page: 2 }],
        },
      ],
      edges: [],
    })
    await writeFile(join(cwd, 'deep-kb.graph.json'), graphDoc, 'utf8')

    // 1. Live depth-2 / depth-3 chain through avenloGraph plugin (resolveRootSessionId)
    const ctx = new Context()
    const pluginState: PluginStateApi = {
      register(_domain: string, _options: DomainOptions = {}): DomainHandle {
        return { write: () => {}, read: () => undefined, clear: () => {} }
      },
    }
    const readSourceForSession = vi.fn(async (_sessionId: string) => ({
      found: true,
      path: 'kb/deep.pdf',
      page: 2,
      content: '根会话知识库内容',
    }))

    const rootId = 'root-session' as SessionId
    const sub1Id = 'subagent-depth-1' as SessionId
    const sub2Id = 'subagent-depth-2' as SessionId
    const sub3Id = 'subagent-depth-3' as SessionId
    const toolsByAgent = new Map<SessionId, RegisteredTool[]>()
    const makeAgent = (id: SessionId, parentSession?: SessionId): Agent => {
      const registered: RegisteredTool[] = []
      toolsByAgent.set(id, registered)
      return {
        id,
        session: {
          id,
          header: {
            cwd,
            ...(parentSession === undefined ? {} : { origin: 'subagent', parentSession }),
          },
        },
        ctx: {
          get: (name: string) => (name === 'avenloKnowledgeUi' ? { readSourceForSession } : undefined),
          tools: {
            register: (def: RegisteredTool) => {
              registered.push(def)
              return () => {}
            },
          },
        },
      } as never
    }
    const rootAgent = makeAgent(rootId)
    const sub1Agent = makeAgent(sub1Id, rootId)
    const sub2Agent = makeAgent(sub2Id, sub1Id)
    const sub3Agent = makeAgent(sub3Id, sub2Id)
    const live = new Map<SessionId, Agent>([
      [rootId, rootAgent],
      [sub1Id, sub1Agent],
      [sub2Id, sub2Agent],
      [sub3Id, sub3Agent],
    ])
    const agents: AgentRegistry = {
      list: () => [...live.values()],
      roots: () => [rootAgent],
      get: (id: SessionId) => live.get(id),
      isOwnedBy: () => false,
    } as never
    ctx.provide('pluginState', pluginState)
    ctx.provide('agents', agents)
    ctx.provide('tools', {} as never)

    await ctx.plugin(avenloGraph)
    try {
      const sub2ReadMaterial = toolsByAgent.get(sub2Id)?.find(t => t.name === 'avenlo_graph_read_material')
      const sub3ReadMaterial = toolsByAgent.get(sub3Id)?.find(t => t.name === 'avenlo_graph_read_material')
      expect(sub2ReadMaterial).toBeDefined()
      expect(sub3ReadMaterial).toBeDefined()

      await sub2ReadMaterial!.execute({ path: 'deep-kb.graph.json', node_id: 'n-deep' })
      await sub3ReadMaterial!.execute({ path: 'deep-kb.graph.json', node_id: 'n-deep' })
      expect(readSourceForSession).toHaveBeenCalledTimes(2)
      expect(readSourceForSession.mock.calls[0]?.[0]).toBe(rootId)
      expect(readSourceForSession.mock.calls[1]?.[0]).toBe(rootId)
    } finally {
      await ctx.fiber.dispose()
    }

    // 2. Standalone registerGraphTools fallback when intermediate sub1 is only present in sessions registry
    readSourceForSession.mockClear()
    const standaloneTools: RegisteredTool[] = []
    const standaloneSub2 = {
      id: sub2Id,
      session: { id: sub2Id, header: { cwd, origin: 'subagent', parentSession: sub1Id } },
      ctx: {
        get: (name: string) => {
          if (name === 'avenloKnowledgeUi') return { readSourceForSession }
          if (name === 'sessions') {
            return {
              get: (sid: string) => {
                if (sid === sub1Id) return { header: { origin: 'subagent', parentSession: rootId } }
                if (sid === rootId) return { header: {} }
                return undefined
              },
            }
          }
          return undefined
        },
        tools: {
          register: (def: RegisteredTool) => {
            standaloneTools.push(def)
            return () => {}
          },
        },
      },
    } as never
    registerGraphTools(standaloneSub2)
    const fallbackReadMaterial = standaloneTools.find(t => t.name === 'avenlo_graph_read_material')!
    const fallbackRes = await fallbackReadMaterial.execute({ path: 'deep-kb.graph.json', node_id: 'n-deep' }) as { result: string }
    expect(readSourceForSession).toHaveBeenCalledTimes(1)
    expect(readSourceForSession.mock.calls[0]?.[0]).toBe(rootId)
    expect(JSON.parse(fallbackRes.result)).toMatchObject({
      sources: [{ kind: 'kb', content: '根会话知识库内容' }],
    })
  })

  it('clips UTF-8 multi-byte CJK and emoji boundaries without emitting U+FFFD across kb, file, and attachment excerpts', async () => {
    // Direct clipUtf8Buffer boundary matrix: 1-byte ASCII, 2-byte é, 3-byte 中, 4-byte 🚀
    const sample = Buffer.from('Aé中🚀B', 'utf8') // bytes: [A(1), é(2), 中(3), 🚀(4), B(1)] = 11 bytes
    expect(clipUtf8Buffer(sample, 0).toString('utf8')).toBe('')
    expect(clipUtf8Buffer(sample, 1).toString('utf8')).toBe('A')
    expect(clipUtf8Buffer(sample, 2).toString('utf8')).toBe('A')
    expect(clipUtf8Buffer(sample, 3).toString('utf8')).toBe('Aé')
    expect(clipUtf8Buffer(sample, 4).toString('utf8')).toBe('Aé')
    expect(clipUtf8Buffer(sample, 5).toString('utf8')).toBe('Aé')
    expect(clipUtf8Buffer(sample, 6).toString('utf8')).toBe('Aé中')
    expect(clipUtf8Buffer(sample, 7).toString('utf8')).toBe('Aé中')
    expect(clipUtf8Buffer(sample, 8).toString('utf8')).toBe('Aé中')
    expect(clipUtf8Buffer(sample, 9).toString('utf8')).toBe('Aé中')
    expect(clipUtf8Buffer(sample, 10).toString('utf8')).toBe('Aé中🚀')
    expect(clipUtf8Buffer(sample, 11).toString('utf8')).toBe('Aé中🚀B')

    const scope = await captureGraphWorkspace(cwd)
    // Construct file > 64 KiB whose byte 65536 lands inside a 4-byte emoji (🚀) after CJK prefix
    const maxFileBytes = 64 * 1024
    const filePayload = `${'a'.repeat(maxFileBytes - 2)}🚀中文尾注`
    await writeFile(join(cwd, 'utf8-boundary.txt'), filePayload, 'utf8')

    // Construct attachment > 128 KiB split across chunks mid-codepoint
    const maxAttachmentBytes = 128 * 1024
    const attachmentPayload = Buffer.from(`${'x'.repeat(maxAttachmentBytes - 1)}汉🚀结尾`, 'utf8')
    const attUuid = '33333333-2222-4333-8444-555555555555'
    const attObjectName = `avenlo-graph-${scope.id}-${attUuid}.txt`

    // Construct KB content > 64 KiB whose byte 65536 lands inside a 3-byte CJK character
    const kbLongContent = `${'b'.repeat(maxFileBytes - 1)}汉字边界测试`

    const graphDoc = JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [
        {
          id: 'n-utf8',
          label: 'UTF-8 边界测试',
          x: 0,
          y: 0,
          attachment: {
            attachmentId: `sha256:${hashBytes(attachmentPayload)}`,
            name: 'utf8-att.txt',
            objectName: attObjectName,
            bytes: attachmentPayload.byteLength,
          },
          sources: [
            { kind: 'kb', label: 'KB 多字节边界', path: 'kb/utf8.md' },
            { kind: 'file', label: '本地多字节边界', path: 'utf8-boundary.txt' },
          ],
        },
      ],
      edges: [],
    })
    await writeFile(join(cwd, 'utf8-clip.graph.json'), graphDoc, 'utf8')

    const readSourceForSession = vi.fn(async () => ({
      found: true,
      path: 'kb/utf8.md',
      content: kbLongContent,
    }))
    const attachments = {
      async *readFileStream() {
        // Yield in chunks so multi-byte characters straddle chunk boundaries and hit maxTextBytes mid-char
        const splitAt = maxAttachmentBytes - 2
        yield attachmentPayload.subarray(0, splitAt)
        yield attachmentPayload.subarray(splitAt)
      },
    }
    const fake = fakeAgent(cwd, undefined, {
      avenloKnowledgeUi: { readSourceForSession },
      attachments,
    })
    registerGraphTools(fake.agent)
    const readMaterial = fake.tools.find(tool => tool.name === 'avenlo_graph_read_material')!
    const raw = await readMaterial.execute({ path: 'utf8-clip.graph.json', node_id: 'n-utf8' }) as { result: string }
    const parsed = JSON.parse(raw.result) as {
      attachment: { content: string; truncated: boolean }
      sources: Array<{ kind: string; content: string; truncated: boolean }>
    }

    const kbSource = parsed.sources.find(s => s.kind === 'kb')!
    const fileSource = parsed.sources.find(s => s.kind === 'file')!

    expect(kbSource.truncated).toBe(true)
    expect(kbSource.content).not.toContain('\uFFFD')
    expect(Buffer.byteLength(kbSource.content, 'utf8')).toBeLessThanOrEqual(maxFileBytes)
    expect(kbSource.content).toBe('b'.repeat(maxFileBytes - 1))

    expect(fileSource.truncated).toBe(true)
    expect(fileSource.content).not.toContain('\uFFFD')
    expect(Buffer.byteLength(fileSource.content, 'utf8')).toBeLessThanOrEqual(maxFileBytes)
    expect(fileSource.content).toBe('a'.repeat(maxFileBytes - 2))

    expect(parsed.attachment.truncated).toBe(true)
    expect(parsed.attachment.content).not.toContain('\uFFFD')
    expect(Buffer.byteLength(parsed.attachment.content, 'utf8')).toBeLessThanOrEqual(maxAttachmentBytes)
    expect(parsed.attachment.content).toBe('x'.repeat(maxAttachmentBytes - 1))
  })

  it('clarifies expected_hash checks target path itself and safely normalizes object json in avenlo_graph_write pre-wrapper', async () => {
    const fake = fakeAgent(cwd)
    registerGraphTools(fake.agent)
    const write = fake.tools.find(tool => tool.name === 'avenlo_graph_write')!
    const read = fake.tools.find(tool => tool.name === 'avenlo_graph_read')!

    const hashDesc = write.parameters?.properties?.['expected_hash']?.description ?? ''
    expect(hashDesc).toContain('目标 path')
    expect(hashDesc).toContain('parent_path')
    expect(write.description).toContain('parent_path')

    // 1) Plain JS object passed to `json` is normalized via JSON.stringify without double-escaping
    const parentObj = {
      format: 'avenlo-graph',
      version: 1,
      name: '对象直传架构图',
      nodes: [
        { id: 'gw', label: '网关 "Edge"', description: '含引号与反斜杠 C:\\app' },
        { id: 'svc', label: '核心服务' },
      ],
      edges: [{ id: 'e1', source: 'gw', target: 'svc', label: '转发' }],
    }
    const parentWritten = await write.execute({ path: '.avenlo/graphs/parent-obj.graph.json', json: parentObj }) as {
      result: string
      hash: string
    }
    expect(parentWritten.hash).toMatch(/^[a-f0-9]{64}$/u)
    const parentRead = await read.execute({ path: '.avenlo/graphs/parent-obj.graph.json' }) as { result: string; hash: string }
    type ParsedParent = { name: string; nodes: Array<{ id: string; label: string; description?: string }> }
    const parsedParent = JSON.parse(parentRead.result) as ParsedParent
    expect(parsedParent.name).toBe('对象直传架构图')
    expect(parsedParent.nodes.find(n => n.id === 'gw')?.label).toBe('网关 "Edge"')
    expect(parsedParent.nodes.find(n => n.id === 'gw')?.description).toBe('含引号与反斜杠 C:\\app')

    // 2) Linked child graph written via object `json` with expected_hash omitted (NOT parent's hash!)
    const childObj = {
      format: 'avenlo-graph',
      version: 1,
      name: '核心服务子图',
      nodes: [{ id: 'c1', label: '调度器' }],
      edges: [],
    }
    const childWritten = await write.execute({
      path: '.avenlo/graphs/svc-detail.graph.json',
      json: childObj,
      parent_path: '.avenlo/graphs/parent-obj.graph.json',
      parent_node_id: 'svc',
      open_in_canvas: false,
    }) as { result: string; hash: string }
    expect(childWritten.hash).toMatch(/^[a-f0-9]{64}$/u)

    // 3) Overwriting child graph requires target child `path` hash (NOT parent hash) and works with object json
    await expect(write.execute({
      path: '.avenlo/graphs/svc-detail.graph.json',
      json: { ...childObj, name: '错误用父图hash' },
      expected_hash: parentWritten.hash,
      parent_path: '.avenlo/graphs/parent-obj.graph.json',
      parent_node_id: 'svc',
    })).rejects.toThrow(/expected_hash/)

    const childUpdated = await write.execute({
      path: '.avenlo/graphs/svc-detail.graph.json',
      json: { ...childObj, name: '核心服务子图 v2' },
      expected_hash: childWritten.hash,
      parent_path: '.avenlo/graphs/parent-obj.graph.json',
      parent_node_id: 'svc',
    }) as { result: string; hash: string }
    expect(childUpdated.hash).not.toBe(childWritten.hash)

    // 4) Circular object or non-object primitive in json fails cleanly with ToolArgsError
    const circular: Record<string, unknown> = { format: 'avenlo-graph', version: 1 }
    circular.self = circular
    await expect(write.execute({ path: '.avenlo/graphs/circ.graph.json', json: circular })).rejects.toThrow(/无法序列化/)
    await expect(write.execute({ path: '.avenlo/graphs/bad-num.graph.json', json: 123 })).rejects.toThrow()
  })
})
