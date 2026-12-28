import { mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { DomainHandle, DomainOptions, PluginStateApi } from '@deepseek-ai/dsh-plugin-state'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseGraphJson } from '../src/graph-file.ts'
import * as avenloGraph from '../src/index.ts'
import { applyGraphPatch } from '../src/patch.ts'
import { GraphUiRemote, moveGraphFileAtomic } from '../src/remote.ts'
import { GraphSelectionRegistry, normalizeGraphSelection } from '../src/selection.ts'
import { captureGraphWorkspace, hashBytes } from '../src/tools.ts'

interface RegisteredTool {
  readonly name: string
  readonly description: string
  execute(args: Record<string, unknown>, ctx?: { readonly signal?: AbortSignal }): Promise<unknown>
}

class FakePluginState implements PluginStateApi {
  readonly values = new Map<string, JsonValue>()

  register(domain: string, options: DomainOptions = {}): DomainHandle {
    const scope = options.scope ?? { kind: 'global' }
    const key = scope.kind === 'session' ? `${domain}:${scope.id}` : `${domain}:*`
    return {
      write: (value) => { this.values.set(key, value) },
      read: () => this.values.get(key),
      clear: () => { this.values.delete(key) },
    }
  }
}

function createHostFixture(cwd: string, rootId: SessionId) {
  const ctx = new Context()
  const pluginState = new FakePluginState()
  const tools: RegisteredTool[] = []
  const agent: Agent = {
    id: rootId,
    session: { id: rootId, header: { cwd, agentPreset: 'chat' } },
    ctx: {
      get: () => undefined,
      tools: {
        register: (def: RegisteredTool) => {
          tools.push(def)
          return () => {}
        },
      },
    },
  } as never
  const agents: AgentRegistry = {
    list: () => [agent],
    roots: () => [agent],
    get: (id: SessionId) => (id === rootId ? agent : undefined),
    isOwnedBy: () => false,
  } as never
  let turnEvents: readonly object[] = []
  ctx.provide('pluginState', pluginState)
  ctx.provide('agents', agents)
  ctx.provide('tools', {} as never)
  ctx.provide('sessions', { get: (id: SessionId) => (id === rootId ? agent.session : undefined) } as never)
  ctx.provide('sessionQuery', {
    observeSession: () => Promise.resolve({
      source: 'live',
      data: { readEvents: async () => turnEvents },
      inheritedEventCount: 0,
      [Symbol.dispose]() {},
    }),
  } as never)

  const setTurnEvents = (next: readonly object[]): void => {
    turnEvents = next
  }

  const ownerRemote = (signal: AbortSignal) => {
    const invocation: RemoteInvocation = {
      request: { namespace: 'avenloGraph', method: 'readGraph', args: {} },
      service: 'avenloGraphUi',
      peer: {
        id: 'hierarchy-owner-peer' as PeerId,
        ctx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal,
        dispose: async () => {},
      },
      signal,
      uplink: <In>(): AsyncIterable<In> => ({
        [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
      }),
    }
    return ctx.extend({ invocation }).avenloGraphUi
  }

  return { ctx, pluginState, agent, tools, ownerRemote, setTurnEvents }
}

describe('Multi-layer hierarchical graph schema, remote RPCs, and atomic child writes', () => {
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'avenlo-hierarchy-graph-'))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  it('parses, patches, and validates top-level parentNodeId with 100% backward compatibility', () => {
    const legacy = parseGraphJson(JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      name: 'Docker Overview',
      nodes: [{ id: 'containerd', label: 'containerd', x: 10, y: 20 }],
      edges: [],
    }))
    expect(legacy).not.toHaveProperty('parentNodeId')

    const childRaw = JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      name: 'Containerd Internals',
      parentGraph: '.avenlo/graphs/docker.graph.json',
      parentNodeId: 'containerd',
      nodes: [{ id: 'shim', label: 'containerd-shim', x: 40, y: 60 }],
      edges: [],
    })
    const parsed = parseGraphJson(childRaw)
    expect(parsed.parentGraph).toBe('.avenlo/graphs/docker.graph.json')
    expect(parsed).toMatchObject({ parentNodeId: 'containerd' })
    expect(parsed.extra).toBeUndefined()

    expect(() => parseGraphJson(JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      parentNodeId: '   ',
      nodes: [],
      edges: [],
    }))).toThrow(/parentNodeId/)

    expect(() => parseGraphJson(JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      parentNodeId: 42,
      nodes: [],
      edges: [],
    }))).toThrow(/parentNodeId/)

    const patched = applyGraphPatch(childRaw, [
      { op: 'set_meta', parentNodeId: 'engine-core' },
    ])
    expect(patched.graph).toMatchObject({ parentNodeId: 'engine-core' })

    const cleared = applyGraphPatch(patched.text, [
      { op: 'set_meta', parentNodeId: null },
    ])
    expect(cleared.graph).not.toHaveProperty('parentNodeId')
  })

  it('normalizes parentGraph, parentNodeId, node childGraph, and write openInCanvas in selection registry', () => {
    const registry = new GraphSelectionRegistry(new FakePluginState())
    const sessionId = 'sel-hierarchy' as SessionId
    registry.attach(sessionId)

    const normalized = normalizeGraphSelection({
      graph: {
        name: 'Containerd 内部原理',
        graphType: 'architecture',
        dirty: false,
        savedToFile: true,
        filePath: '.avenlo/graphs/containerd.graph.json',
        parentGraph: '.avenlo/graphs/docker.graph.json',
        parentNodeId: 'n-containerd',
        nodeCount: 2,
        edgeCount: 1,
      },
      selection: {
        nodes: [
          {
            id: 'n-shim',
            label: 'Shim V2',
            childGraph: '.avenlo/graphs/shim.graph.json',
          },
        ],
        edges: [],
        nodeCount: 1,
        edgeCount: 0,
        truncated: false,
      },
    })

    expect(normalized.graph).toMatchObject({
      parentGraph: '.avenlo/graphs/docker.graph.json',
      parentNodeId: 'n-containerd',
    })
    expect(normalized.selection.nodes[0]).toMatchObject({
      id: 'n-shim',
      childGraph: '.avenlo/graphs/shim.graph.json',
    })

    const saved = registry.set(sessionId, normalized)
    expect(saved).toEqual(normalized)
    expect(registry.current(sessionId)).toEqual(normalized)

    // Unsafe paths in parentGraph or childGraph are stripped rather than leaked
    const stripped = normalizeGraphSelection({
      graph: {
        name: 'Unsafe',
        dirty: false,
        savedToFile: true,
        filePath: 'ok.graph.json',
        parentGraph: '../escape.graph.json',
        parentNodeId: '  ',
        nodeCount: 1,
        edgeCount: 0,
      },
      selection: {
        nodes: [{ id: 'n1', label: 'N1', childGraph: '../outside.graph.json' }],
        edges: [],
        nodeCount: 1,
        edgeCount: 0,
        truncated: false,
      },
    })
    expect(stripped.graph).not.toHaveProperty('parentGraph')
    expect(stripped.graph).not.toHaveProperty('parentNodeId')
    expect(stripped.selection.nodes[0]).not.toHaveProperty('childGraph')

    // Write events preserve boolean openInCanvas
    expect(registry.recordWrite(sessionId, {
      filePath: '.avenlo/graphs/shim.graph.json',
      sha256: 'a'.repeat(64),
      updatedAt: 123,
      openInCanvas: true,
    })).toBe(true)
    expect(registry.latestWrite(sessionId)).toMatchObject({
      filePath: '.avenlo/graphs/shim.graph.json',
      openInCanvas: true,
    })
  })

  it('includes parentGraph & parentNodeId in listGraphSummaries, reuses child in createChildGraph, and updates links on renameGraph', async () => {
    const rootId = 'hierarchy-rpc-root' as SessionId
    const fixture = createHostFixture(cwd, rootId)
    await fixture.ctx.plugin(avenloGraph)
    const signal = new AbortController().signal
    const remote = fixture.ownerRemote(signal)

    try {
      await mkdir(join(cwd, '.avenlo/graphs'), { recursive: true })
      const parentPath = '.avenlo/graphs/docker-overview.graph.json'
      const parentInitial = JSON.stringify({
        format: 'avenlo-graph',
        version: 1,
        name: 'Docker 架构总览',
        graphType: 'architecture',
        nodes: [
          { id: 'n-daemon', label: 'dockerd', x: 100, y: 80 },
          { id: 'n-containerd', label: 'containerd', x: 480, y: 80 },
        ],
        edges: [{ id: 'e1', source: 'n-daemon', target: 'n-containerd' }],
      }, null, 2)
      await writeFile(join(cwd, parentPath), parentInitial, 'utf8')

      // 1. createChildGraph writes parentNodeId and links parent.nodes
      const firstCreate = await remote.createChildGraph(rootId, parentPath, 'n-containerd', 'Containerd 内部原理', signal)
      const parsedChild1 = JSON.parse(firstCreate.child.text) as Record<string, unknown>
      expect(parsedChild1.parentGraph).toBe(parentPath)
      expect(parsedChild1.parentNodeId).toBe('n-containerd')

      // 2. Calling createChildGraph again on the same node idempotently reuses the existing child graph on disk
      const filesBefore = await readdir(join(cwd, '.avenlo/graphs'))
      const secondCreate = await remote.createChildGraph(rootId, parentPath, 'n-containerd', 'Containerd 内部原理', signal)
      const filesAfter = await readdir(join(cwd, '.avenlo/graphs'))
      expect(secondCreate.child.filePath).toBe(firstCreate.child.filePath)
      expect(filesAfter).toEqual(filesBefore)

      // 3. listGraphSummaries includes parentGraph and parentNodeId
      const summaries = await remote.listGraphSummaries(rootId, signal)
      const childSummary = summaries.find(item => item.filePath === firstCreate.child.filePath)
      expect(childSummary).toMatchObject({
        filePath: firstCreate.child.filePath,
        name: 'Containerd 内部原理',
        parentGraph: parentPath,
        parentNodeId: 'n-containerd',
      })

      // 4. renameGraph on the parent updates child's parentGraph; renameGraph on the child updates parent's childGraph!
      const workspace = await captureGraphWorkspace(cwd)
      const renamedParentPath = '.avenlo/graphs/docker-top.graph.json'
      const renamedParent = await remote.renameGraph(
        rootId,
        parentPath,
        'Docker 顶层总览',
        renamedParentPath,
        firstCreate.parent.sha256,
        workspace.id,
        signal,
      )
      expect(renamedParent.filePath).toBe(renamedParentPath)
      const childAfterParentRename = JSON.parse(await readFile(join(cwd, firstCreate.child.filePath), 'utf8')) as {
        parentGraph?: string
        parentNodeId?: string
      }
      expect(childAfterParentRename.parentGraph).toBe(renamedParentPath)
      expect(childAfterParentRename.parentNodeId).toBe('n-containerd')

      const renamedChildPath = '.avenlo/graphs/containerd-detail.graph.json'
      await remote.renameGraph(
        rootId,
        firstCreate.child.filePath,
        'Containerd 核心机制',
        renamedChildPath,
        undefined,
        workspace.id,
        signal,
      )
      const parentAfterChildRename = JSON.parse(await readFile(join(cwd, renamedParentPath), 'utf8')) as {
        nodes: Array<{ id: string; childGraph?: string }>
      }
      const linkedNode = parentAfterChildRename.nodes.find(node => node.id === 'n-containerd')
      expect(linkedNode?.childGraph).toBe(renamedChildPath)
    } finally {
      await fixture.ctx.fiber.dispose()
    }
  })

  it('atomically creates a linked child subgraph via avenlo_graph_write(parent_path, parent_node_id) and permits bound parent edit tickets', async () => {
    const rootId = 'hierarchy-tool-root' as SessionId
    const fixture = createHostFixture(cwd, rootId)
    await fixture.ctx.plugin(avenloGraph)
    const signal = new AbortController().signal
    const remote = fixture.ownerRemote(signal)

    try {
      const readTool = fixture.tools.find(tool => tool.name === 'avenlo_graph_read')
      const readMaterialTool = fixture.tools.find(tool => tool.name === 'avenlo_graph_read_material')
      const writeTool = fixture.tools.find(tool => tool.name === 'avenlo_graph_write')
      const patchTool = fixture.tools.find(tool => tool.name === 'avenlo_graph_patch')
      if (readTool === undefined || readMaterialTool === undefined || writeTool === undefined || patchTool === undefined) {
        throw new Error('Missing expected graph tools')
      }

      const parentPath = '.avenlo/graphs/docker.graph.json'
      await mkdir(join(cwd, '.avenlo/graphs'), { recursive: true })
      const parentDoc = {
        format: 'avenlo-graph',
        version: 1,
        name: 'Docker 顶层图',
        graphType: 'architecture',
        customTop: 'keep-me',
        nodes: [
          { id: 'cli', label: 'Docker CLI', x: 120, y: 95 },
          { id: 'containerd', label: 'Containerd', x: 540, y: 215, customNode: 7 },
        ],
        edges: [{ id: 'e-main', source: 'cli', target: 'containerd' }],
      }
      const parentBytes = `${JSON.stringify(parentDoc, null, 2)}\n`
      await writeFile(join(cwd, parentPath), parentBytes, 'utf8')
      const workspace = await captureGraphWorkspace(cwd)
      const initialParentSha = hashBytes(Buffer.from(parentBytes, 'utf8'))

      // Mint a bound edit ticket for the parent graph to verify verifyPreparedEdit + advanceEditTicketHash
      const ticket = await remote.prepareEdit(rootId, parentPath, workspace.id, initialParentSha, signal)
      fixture.setTurnEvents([
        { type: 'turn/start', data: { turn: 1 } },
        {
          type: 'user/message',
          data: {
            source: { kind: 'user' },
            content: [{ type: 'text', text: `请展开节点 [[avenlo-graph-edit:${ticket}]]` }],
          },
        },
      ])

      // Unrelated non-child write is still blocked by the prepared edit ticket
      await expect(writeTool.execute({
        path: '.avenlo/graphs/unrelated.graph.json',
        json: JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [], edges: [] }),
      })).rejects.toThrow(/原图/)

      // Partial parent arguments are rejected clearly
      await expect(writeTool.execute({
        path: '.avenlo/graphs/bad-child.graph.json',
        parent_path: parentPath,
        json: JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [], edges: [] }),
      })).rejects.toThrow(/parent_node_id/)

      // Subscribe to write stream to verify parent + child write notifications and openInCanvas
      const writeIter = remote.watchWrites(rootId, signal)[Symbol.asyncIterator]()
      expect((await writeIter.next()).value).toBeNull()

      const childPath = '.avenlo/graphs/docker-containerd.graph.json'
      const childInput = {
        format: 'avenlo-graph',
        version: 1,
        name: 'Containerd 内部架构',
        graphType: 'architecture',
        nodes: [
          { id: 'f-runtime', kind: 'frame', label: '① 运行时层', color: 'sky' },
          { id: 'grpc', label: 'gRPC API' },
          { id: 'shim', label: 'Shim V2', parentId: 'f-runtime' },
        ],
        edges: [{ id: 'e-sub', source: 'grpc', target: 'shim' }],
      }

      await writeTool.execute({
        path: childPath,
        parent_path: parentPath,
        parent_node_id: 'containerd',
        open_in_canvas: true,
        json: JSON.stringify(childInput),
      })

      // Child on disk has auto-populated parentGraph, parentNodeId, and non-overlapping auto-layout coordinates
      const committedChildText = await readFile(join(cwd, childPath), 'utf8')
      const committedChild = JSON.parse(committedChildText) as {
        parentGraph?: string
        parentNodeId?: string
        nodes: Array<{ id: string; x: number; y: number }>
      }
      expect(committedChild.parentGraph).toBe(parentPath)
      expect(committedChild.parentNodeId).toBe('containerd')
      expect(committedChild.nodes.every(node => Number.isFinite(node.x) && Number.isFinite(node.y))).toBe(true)

      // Parent on disk has childGraph updated WITHOUT disturbing user x/y coordinates or custom fields
      const committedParentText = await readFile(join(cwd, parentPath), 'utf8')
      const committedParent = JSON.parse(committedParentText) as {
        customTop?: string
        nodes: Array<{ id: string; x: number; y: number; childGraph?: string; customNode?: number }>
      }
      expect(committedParent.customTop).toBe('keep-me')
      expect(committedParent.nodes).toEqual([
        { id: 'cli', label: 'Docker CLI', x: 120, y: 95 },
        { id: 'containerd', label: 'Containerd', x: 540, y: 215, customNode: 7, childGraph: childPath },
      ])

      // Because advanceEditTicketHash updated the parent ticket, a follow-up patch on the parent in the same turn succeeds!
      const nextParentSha = hashBytes(Buffer.from(committedParentText, 'utf8'))
      await patchTool.execute({
        path: parentPath,
        expected_hash: nextParentSha,
        ops: [{ op: 'update_node', id: 'cli', patch: { description: 'REST 客户端' } }],
      })

      // Newly created linked child subgraph is tracked in the active edit ticket
      // for same-turn read, material read, patch, write, and grandchild creation!
      const childRead = await readTool.execute({ path: childPath }) as { result: string; hash: string }
      expect(childRead.hash).toBe(hashBytes(Buffer.from(committedChildText, 'utf8')))

      const childMaterial = await readMaterialTool.execute({ path: childPath, node_id: 'grpc' }) as { result: string }
      expect(JSON.parse(childMaterial.result)).toMatchObject({ graphPath: childPath, nodeId: 'grpc', label: 'gRPC API' })

      const patchedChild = await patchTool.execute({
        path: childPath,
        expected_hash: childRead.hash,
        ops: [{ op: 'update_node', id: 'grpc', patch: { description: '同轮增量更新' } }],
      }) as { result: string; hash: string }
      expect(patchedChild.hash).not.toBe(childRead.hash)

      // Full rewrite of the linked child via avenlo_graph_write also works with the updated hash
      const rewrittenChildDoc = {
        ...JSON.parse(committedChildText) as Record<string, unknown>,
        name: 'Containerd 内部架构 v2',
      }
      await writeTool.execute({
        path: childPath,
        expected_hash: patchedChild.hash,
        json: JSON.stringify(rewrittenChildDoc),
      })
      const childAfterWrite = await readTool.execute({ path: childPath }) as { result: string; hash: string }
      expect(JSON.parse(childAfterWrite.result)).toMatchObject({ name: 'Containerd 内部架构 v2' })
      expect(childAfterWrite.hash).not.toBe(patchedChild.hash)

      // Stale hash on the linked child is rejected while the updated hash succeeds
      await expect(patchTool.execute({
        path: childPath,
        expected_hash: childRead.hash,
        ops: [{ op: 'update_node', id: 'grpc', patch: { description: 'stale' } }],
      })).rejects.toThrow(/版本/)

      const grandchildPath = '.avenlo/graphs/docker-containerd-grpc.graph.json'
      await writeTool.execute({
        path: grandchildPath,
        parent_path: childPath,
        parent_node_id: 'grpc',
        open_in_canvas: false,
        json: JSON.stringify({
          format: 'avenlo-graph',
          version: 1,
          name: 'gRPC 传输细节',
          nodes: [{ id: 'mux', label: 'HTTP/2 多路复用' }],
          edges: [],
        }),
      })
      const grandchildRead = await readTool.execute({ path: grandchildPath }) as { result: string; hash: string }
      expect(JSON.parse(grandchildRead.result)).toMatchObject({ parentGraph: childPath, parentNodeId: 'grpc' })

      // Unrelated graphs remain strictly blocked even after linked children are tracked
      await expect(readTool.execute({ path: '.avenlo/graphs/unrelated.graph.json' })).rejects.toThrow(/原图/)
      await expect(readMaterialTool.execute({ path: '.avenlo/graphs/unrelated.graph.json', node_id: 'n1' })).rejects.toThrow(/原图/)

      const frame1 = await writeIter.next()
      const frame2 = await writeIter.next()
      const observedEvents = [frame1.value, frame2.value]
      expect(observedEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({ filePath: parentPath }),
        expect.objectContaining({ filePath: childPath, openInCanvas: true }),
      ]))
      await writeIter.return?.()
    } finally {
      await fixture.ctx.fiber.dispose()
    }
  })

  it('guides multi-layer subgraphs via tool descriptions without mutating systemPrompt sections', async () => {
    const fixture = createHostFixture(cwd, 'hierarchy-prompt-root' as SessionId)
    fixture.ctx.provide('sessionProjections', {
      register: async () => ({ stateOf: () => ({ admitted: new Map() }) }),
    } as never)
    await fixture.ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false })
    await fixture.ctx.plugin(avenloGraph)
    try {
      const beforeRendered = renderPrompt(await fixture.ctx.systemPrompt.assemble({ agent: fixture.agent }))
      const provide = fixture.ctx.systemPrompt.tools(() => ({
        schemas: fixture.tools.map(tool => ({ name: tool.name, description: tool.description, parameters: {} })),
      }))
      const assembled = await fixture.ctx.systemPrompt.assemble({ agent: fixture.agent })
      expect(assembled.sections.some(item => item.name === 'avenlo:editable-graphs')).toBe(false)
      expect(renderPrompt(assembled)).toBe(beforeRendered)
      const writeSchema = assembled.tools.find(tool => tool.name === 'avenlo_graph_write')
      expect(writeSchema?.description).toContain('parent_path')
      expect(writeSchema?.description).toContain('parent_node_id')
      expect(writeSchema?.description).toContain('open_in_canvas')
      provide()
    } finally {
      await fixture.ctx.fiber.dispose()
    }
  })

  it('caches listGraphSummaries and readGraph by (path, mtimeMs, size) and invalidates when modified on disk', async () => {
    const rootId = 'graph-cache-root' as SessionId
    const fixture = createHostFixture(cwd, rootId)
    await fixture.ctx.plugin(avenloGraph)
    const signal = new AbortController().signal
    const remote = fixture.ownerRemote(signal)

    try {
      await mkdir(join(cwd, '.avenlo', 'graphs'), { recursive: true })
      for (let i = 0; i < 24; i += 1) {
        await writeFile(
          join(cwd, `.avenlo/graphs/g-${String(i).padStart(2, '0')}.graph.json`),
          `${JSON.stringify({
            format: 'avenlo-graph',
            version: 1,
            name: `图-${String(i)}`,
            graphType: 'architecture',
            nodes: [{ id: 'a', label: 'Node A', x: 0, y: 0 }],
            edges: [],
          })}\n`,
          'utf8',
        )
      }

      const firstSummaries = await remote.listGraphSummaries(rootId, signal)
      expect(firstSummaries).toHaveLength(24)
      const afterFirstList = remote.getReadCacheStats()
      expect(afterFirstList.summaryMisses).toBe(24)
      expect(afterFirstList.summaryHits).toBe(0)

      const secondSummaries = await remote.listGraphSummaries(rootId, signal)
      expect(secondSummaries).toHaveLength(24)
      const afterSecondList = remote.getReadCacheStats()
      expect(afterSecondList.summaryHits).toBe(24)
      expect(afterSecondList.summaryMisses).toBe(24)

      // Modify 1 graph on disk -> only that entry misses while the remaining 23 hit cache
      const modifiedRel = '.avenlo/graphs/g-00.graph.json'
      await writeFile(
        join(cwd, modifiedRel),
        `${JSON.stringify({
          format: 'avenlo-graph',
          version: 1,
          name: '图-0-已更新',
          graphType: 'architecture',
          nodes: [
            { id: 'a', label: 'Node A', x: 0, y: 0 },
            { id: 'b', label: 'Node B', x: 420, y: 0 },
          ],
          edges: [{ id: 'e1', source: 'a', target: 'b' }],
        })}\n`,
        'utf8',
      )

      const thirdSummaries = await remote.listGraphSummaries(rootId, signal)
      expect(thirdSummaries.find(item => item.filePath === modifiedRel)).toMatchObject({
        name: '图-0-已更新',
        nodeCount: 2,
        edgeCount: 1,
      })
      const afterThirdList = remote.getReadCacheStats()
      expect(afterThirdList.summaryHits).toBe(47)
      expect(afterThirdList.summaryMisses).toBe(25)

      // readGraph also hits (path, mtimeMs, size) cache on unchanged reads
      const firstRead = await remote.readGraph(rootId, modifiedRel, signal)
      const secondRead = await remote.readGraph(rootId, modifiedRel, signal)
      expect(secondRead.sha256).toBe(firstRead.sha256)
      expect(secondRead.text).toBe(firstRead.text)
      const afterReads = remote.getReadCacheStats()
      expect(afterReads.readMisses).toBe(1)
      expect(afterReads.readHits).toBe(1)
    } finally {
      await fixture.ctx.fiber.dispose()
    }
  })

  it('uses atomic rename with rollback on write/EBUSY/EXDEV failures and surfaces failed linked-graph reference rewrites', async () => {
    // 1. Same-volume atomic rename: EBUSY on rename fails without touching target
    const writeSpy = vi.fn(async () => {})
    const unlinkSpy = vi.fn(async () => {})
    const ebusyErr = Object.assign(new Error('EBUSY locked'), { code: 'EBUSY' })
    await expect(
      moveGraphFileAtomic('/ws/a.graph.json', '/ws/b.graph.json', '{}', new AbortController().signal, {
        rename: async () => { throw ebusyErr },
        writeFileAtomic: writeSpy,
        unlink: unlinkSpy,
      }),
    ).rejects.toThrow('EBUSY')
    expect(writeSpy).not.toHaveBeenCalled()
    expect(unlinkSpy).not.toHaveBeenCalled()

    // 2. Same-volume atomic rename: writeFileAtomic failure rolls back rename(target -> current)
    const renameCalls: Array<readonly [string, string]> = []
    await expect(
      moveGraphFileAtomic('/ws/a.graph.json', '/ws/b.graph.json', '{}', new AbortController().signal, {
        rename: async (from, to) => { renameCalls.push([from, to]) },
        writeFileAtomic: async () => { throw new Error('ENOSPC') },
        unlink: unlinkSpy,
      }),
    ).rejects.toThrow('ENOSPC')
    expect(renameCalls).toEqual([
      ['/ws/a.graph.json', '/ws/b.graph.json'],
      ['/ws/b.graph.json', '/ws/a.graph.json'],
    ])

    // 3. Cross-device EXDEV fallback: rolls back unlink(targetAbs) when unlink(currentAbs) throws EBUSY
    const exdevErr = Object.assign(new Error('EXDEV'), { code: 'EXDEV' })
    const unlinked: string[] = []
    await expect(
      moveGraphFileAtomic('/ws/a.graph.json', '/ws/b.graph.json', '{}', new AbortController().signal, {
        rename: async () => { throw exdevErr },
        writeFileAtomic: async () => {},
        unlink: async (target) => {
          unlinked.push(target)
          if (target === '/ws/a.graph.json') throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
        },
      }),
    ).rejects.toThrow('EBUSY')
    expect(unlinked).toEqual(['/ws/a.graph.json', '/ws/b.graph.json'])

    // 4. Cross-device EXDEV fallback: checks abort before unlink(currentAbs) and rolls back targetAbs
    const abortCtrl = new AbortController()
    const abortUnlinked: string[] = []
    await expect(
      moveGraphFileAtomic('/ws/a.graph.json', '/ws/b.graph.json', '{}', abortCtrl.signal, {
        rename: async () => { throw exdevErr },
        writeFileAtomic: async () => { abortCtrl.abort(new DOMException('aborted', 'AbortError')) },
        unlink: async (target) => { abortUnlinked.push(target) },
      }),
    ).rejects.toThrow(/aborted/iu)
    expect(abortUnlinked).toEqual(['/ws/b.graph.json'])

    // 5. renameGraph surfaces failed linked-graph reference rewrites instead of swallowing them
    const rootId = 'rename-ref-failure-root' as SessionId
    const fixture = createHostFixture(cwd, rootId)
    const lifetime = new AbortController()
    const registry = new GraphSelectionRegistry(fixture.pluginState)
    const warnSpy = vi.fn()
    const failingChildRel = '.avenlo/graphs/child-locked.graph.json'
    const healthyChildRel = '.avenlo/graphs/child-ok.graph.json'
    const parentRel = '.avenlo/graphs/parent.graph.json'
    const renamedParentRel = '.avenlo/graphs/parent-v2.graph.json'
    const failingChildAbsSuffix = 'child-locked.graph.json'

    const injectedRemote = new GraphUiRemote(fixture.ctx, registry, lifetime.signal, {
      rename,
      unlink,
      writeFileAtomic: async (filename, content, options) => {
        if (filename.endsWith(failingChildAbsSuffix)) {
          throw Object.assign(new Error('EPERM linked write blocked'), { code: 'EPERM' })
        }
        await writeFileAtomic(filename, content, options)
      },
    })

    try {
      await mkdir(join(cwd, '.avenlo/graphs'), { recursive: true })
      await writeFile(
        join(cwd, parentRel),
        `${JSON.stringify({
          format: 'avenlo-graph',
          version: 1,
          name: 'Parent',
          nodes: [
            { id: 'n1', label: 'N1', x: 0, y: 0, childGraph: healthyChildRel },
            { id: 'n2', label: 'N2', x: 300, y: 0, childGraph: failingChildRel },
          ],
          edges: [],
        }, null, 2)}\n`,
        'utf8',
      )
      for (const [rel, name] of [[healthyChildRel, 'Healthy'], [failingChildRel, 'Locked']] as const) {
        await writeFile(
          join(cwd, rel),
          `${JSON.stringify({
            format: 'avenlo-graph',
            version: 1,
            name,
            parentGraph: parentRel,
            parentNodeId: 'n1',
            nodes: [],
            edges: [],
          }, null, 2)}\n`,
          'utf8',
        )
      }

      const signal = new AbortController().signal
      const invocation: RemoteInvocation = {
        request: { namespace: 'avenloGraph', method: 'renameGraph', args: {} },
        service: 'avenloGraphUi',
        peer: { id: 'owner-peer' as PeerId, ctx: fixture.ctx, principal: { kind: 'owner' }, interactions: 'none', signal, dispose: async () => {} },
        signal,
        uplink: <In>(): AsyncIterable<In> => ({
          [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
        }),
      }
      const ownerInjected = fixture.ctx.extend({ invocation })
      const loggerProxy = Object.assign(() => ({ warn: warnSpy, debug: () => {} }), { warn: warnSpy, debug: () => {} })
      Object.defineProperty(ownerInjected, 'logger', { value: loggerProxy, configurable: true })
      Object.defineProperty(injectedRemote, 'ctx', { value: ownerInjected, configurable: true })

      const workspace = await captureGraphWorkspace(cwd)
      await expect(
        injectedRemote.renameGraph(rootId, parentRel, 'Parent V2', renamedParentRel, undefined, workspace.id, signal),
      ).rejects.toThrow(failingChildRel)

      // Healthy linked sibling STILL got updated while the failed path was reported & warned
      const healthyAfter = JSON.parse(await readFile(join(cwd, healthyChildRel), 'utf8')) as { parentGraph?: string }
      expect(healthyAfter.parentGraph).toBe(renamedParentRel)
      expect(warnSpy).toHaveBeenCalledTimes(1)
    } finally {
      lifetime.abort()
      await fixture.ctx.fiber.dispose()
    }
  })

  it('rebinds active edit ticket immediately after primary rename even when rewriteRenamedGraphReferences aborts', async () => {
    const rootId = 'rename-ticket-abort-root' as SessionId
    const fixture = createHostFixture(cwd, rootId)
    const lifetime = new AbortController()
    const registry = new GraphSelectionRegistry(fixture.pluginState)
    const parentRel = '.avenlo/graphs/ticket-parent.graph.json'
    const renamedParentRel = '.avenlo/graphs/ticket-parent-v2.graph.json'
    const childRel = '.avenlo/graphs/ticket-child.graph.json'
    const renameAbort = new AbortController()

    const injectedRemote = new GraphUiRemote(fixture.ctx, registry, lifetime.signal, {
      rename,
      unlink,
      writeFileAtomic: async (filename, content, options) => {
        if (filename.endsWith('ticket-child.graph.json')) {
          const abortReason = new DOMException('aborted during linked rewrite', 'AbortError')
          renameAbort.abort(abortReason)
          throw abortReason
        }
        await writeFileAtomic(filename, content, options)
      },
    })

    try {
      await mkdir(join(cwd, '.avenlo/graphs'), { recursive: true })
      const parentContent = `${JSON.stringify({
        format: 'avenlo-graph',
        version: 1,
        name: 'Ticket Parent',
        nodes: [{ id: 'n1', label: 'Child Link', x: 0, y: 0, childGraph: childRel }],
        edges: [],
      }, null, 2)}\n`
      await writeFile(join(cwd, parentRel), parentContent, 'utf8')
      await writeFile(
        join(cwd, childRel),
        `${JSON.stringify({
          format: 'avenlo-graph',
          version: 1,
          name: 'Ticket Child',
          parentGraph: parentRel,
          parentNodeId: 'n1',
          nodes: [],
          edges: [],
        }, null, 2)}\n`,
        'utf8',
      )

      const sig = new AbortController().signal
      const invocation: RemoteInvocation = {
        request: { namespace: 'avenloGraph', method: 'renameGraph', args: {} },
        service: 'avenloGraphUi',
        peer: { id: 'owner-peer' as PeerId, ctx: fixture.ctx, principal: { kind: 'owner' }, interactions: 'none', signal: sig, dispose: async () => {} },
        signal: sig,
        uplink: <In>(): AsyncIterable<In> => ({
          [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
        }),
      }
      const ownerCtx = fixture.ctx.extend({ invocation })
      Object.defineProperty(injectedRemote, 'ctx', { value: ownerCtx, configurable: true })

      const workspace = await captureGraphWorkspace(cwd)
      const oldSha = hashBytes(Buffer.from(parentContent, 'utf8'))
      const ticketId = await injectedRemote.prepareEdit(rootId, parentRel, workspace.id, oldSha, sig)

      await expect(
        injectedRemote.renameGraph(rootId, parentRel, 'Ticket Parent V2', renamedParentRel, oldSha, workspace.id, renameAbort.signal),
      ).rejects.toMatchObject({ name: 'AbortError' })

      const renamedBytes = await readFile(join(cwd, renamedParentRel))
      const expectedNextSha = hashBytes(renamedBytes)

      fixture.setTurnEvents([
        { type: 'turn/start', data: { turn: 1 } },
        {
          type: 'user/message',
          data: {
            id: 'msg-1',
            source: { kind: 'user' },
            content: [{ type: 'text', text: `请继续修改 [[avenlo-graph-edit:${ticketId}]]` }],
          },
        },
      ])

      const rebound = await injectedRemote.currentPreparedEdit(fixture.agent, sig)
      expect(rebound).toMatchObject({
        path: renamedParentRel,
        workspaceId: workspace.id,
        sha256: expectedNextSha,
      })
    } finally {
      lifetime.abort()
      await fixture.ctx.fiber.dispose()
    }
  })
})
