import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { parseGraphJson } from '../src/graph-file.ts'
import {
  cwdOfAgent,
  defaultGlobalGraphDirectory,
  registerGraphTools,
  resolveCanonicalInside,
  writeGraphAtomically,
} from '../src/tools.ts'

const emptyDoc = JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [], edges: [] })

const temporaryNames = (names: string[]): string[] => names.filter(name => name.startsWith('.tmp-') || name.endsWith('.tmp') || name.endsWith('.lock'))

interface RegisteredTool {
  name: string
  description: string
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
    expect(fake.tools.find(tool => tool.name === 'avenlo_graph_patch')?.planAccess).toBeUndefined()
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
            { kind: 'kb', label: '不存在的资料', path: 'docs/missing.md' },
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
      path: 'docs/missing.md',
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
})
