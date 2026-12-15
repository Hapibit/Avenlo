import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent'
import type { DomainHandle, DomainOptions, PluginStateApi } from '@deepseek-ai/dsh-plugin-state'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { layoutCompoundGraph } from '../src/compound-layout.ts'
import { parseGraphJson, prepareGraphToolWrite } from '../src/graph-file.ts'
import * as avenloGraph from '../src/index.ts'
import type {} from '../src/remote.ts'
import { captureGraphWorkspace } from '../src/tools.ts'

interface RegisteredTool {
  readonly name: string
  readonly description: string
  execute(args: Record<string, unknown>): Promise<unknown>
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

interface Box {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

function boxesOverlap(a: Box, b: Box): boolean {
  return a.x < b.x + b.width
    && a.x + a.width > b.x
    && a.y < b.y + b.height
    && a.y + a.height > b.y
}

function createHostFixture(cwd: string, rootId: SessionId) {
  const ctx = new Context()
  const tools: RegisteredTool[] = []
  const agent: Agent = {
    id: rootId,
    session: { id: rootId, header: { cwd } },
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
  ctx.provide('pluginState', new FakePluginState())
  ctx.provide('agents', agents)
  ctx.provide('tools', {} as never)
  ctx.provide('sessions', { get: (id: SessionId) => (id === rootId ? agent.session : undefined) } as never)
  ctx.provide('sessionQuery', {
    observeSession: () => Promise.resolve({
      source: 'live',
      events: turnEvents,
      inheritedEventCount: 0,
      [Symbol.dispose]() {},
    }),
  } as never)

  const storedBytes = new Map<string, Buffer>()
  ctx.provide('attachments', {
    admitEncodedFile(input: { data: string; name: string }) {
      const bytes = Buffer.from(input.data, 'base64')
      const attachmentId = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
      storedBytes.set(`${attachmentId}/${input.name}`, bytes)
      return Promise.resolve({ attachmentId, name: input.name, bytes: bytes.length })
    },
    async *readFileStream(ref: { attachmentId: string; name: string }) {
      const bytes = storedBytes.get(`${ref.attachmentId}/${ref.name}`)
      if (bytes === undefined) throw new Error('missing stored attachment')
      yield await Promise.resolve(bytes)
    },
  } as never)

  const setTurnEvents = (next: readonly object[]): void => {
    turnEvents = next
  }

  const ownerRemote = (signal: AbortSignal) => {
    const invocation: RemoteInvocation = {
      request: { namespace: 'avenloGraph', method: 'readGraph', args: {} },
      service: 'avenloGraphUi',
      peer: {
        id: 'wave3a-owner-peer' as PeerId,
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

  return { ctx, agent, tools, ownerRemote, setTurnEvents }
}

describe('host graph compound layout, subgraphs, and attachments', () => {
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'avenlo-wave3a-graph-'))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  it('computes non-overlapping compound DAG layouts and sizes frames around inner members', () => {
    expect(layoutCompoundGraph({ nodes: [], edges: [] })).toEqual([])

    const outputs = layoutCompoundGraph({
      nodes: [
        { id: 'f-auth', x: 400, y: 0, width: 520, height: 260, kind: 'frame' },
        { id: 'f-empty', x: 1200, y: 0, width: 180, height: 90, kind: 'frame' },
        { id: 'n-login', x: 440, y: 40, parentId: 'f-auth' },
        { id: 'n-token', x: 445, y: 45 },
        { id: 'n-verify', x: 450, y: 50, parentId: 'f-auth' },
        { id: 'n-gateway', x: 0, y: 0 },
        { id: 'n-cycle-a', x: 0, y: 300 },
        { id: 'n-cycle-b', x: 0, y: 300 },
      ],
      edges: [
        { id: 'e1', source: 'n-gateway', target: 'n-login' },
        { id: 'e2', source: 'n-login', target: 'n-token' },
        { id: 'e3', source: 'n-token', target: 'n-verify' },
        { id: 'e4', source: 'n-verify', target: 'f-empty' },
        { id: 'e5', source: 'n-cycle-a', target: 'n-cycle-b' },
        { id: 'e6', source: 'n-cycle-b', target: 'n-cycle-a' },
      ],
    })

    expect(outputs).toHaveLength(8)
    const byId = new Map(outputs.map(node => [node.id, node]))
    const authFrame = byId.get('f-auth')
    const emptyFrame = byId.get('f-empty')
    const gateway = byId.get('n-gateway')
    if (authFrame === undefined || emptyFrame === undefined || gateway === undefined) {
      throw new Error('Missing expected layout outputs')
    }

    expect(emptyFrame.width).toBeGreaterThanOrEqual(360)
    expect(emptyFrame.height).toBeGreaterThanOrEqual(200)
    expect(authFrame.width).toBeDefined()
    expect(authFrame.height).toBeDefined()
    expect(gateway.x).toBeLessThan(authFrame.x)

    const authBox: Box = {
      id: authFrame.id,
      x: authFrame.x,
      y: authFrame.y,
      width: authFrame.width ?? 520,
      height: authFrame.height ?? 240,
    }
    const innerBoxes: Box[] = ['n-login', 'n-token', 'n-verify'].map((id) => {
      const item = byId.get(id)
      if (item === undefined) throw new Error(`Missing inner node ${id}`)
      return { id, x: item.x, y: item.y, width: 240, height: 120 }
    })

    for (const inner of innerBoxes) {
      expect(inner.x).toBeGreaterThanOrEqual(authBox.x)
      expect(inner.y).toBeGreaterThanOrEqual(authBox.y)
      expect(inner.x + inner.width).toBeLessThanOrEqual(authBox.x + authBox.width)
      expect(inner.y + inner.height).toBeLessThanOrEqual(authBox.y + authBox.height)
    }
    for (let i = 0; i < innerBoxes.length; i += 1) {
      for (let j = i + 1; j < innerBoxes.length; j += 1) {
        const first = innerBoxes[i]
        const second = innerBoxes[j]
        if (first !== undefined && second !== undefined) {
          expect(boxesOverlap(first, second)).toBe(false)
        }
      }
    }

    const topLevelBoxes: Box[] = [
      authBox,
      {
        id: emptyFrame.id,
        x: emptyFrame.x,
        y: emptyFrame.y,
        width: emptyFrame.width ?? 360,
        height: emptyFrame.height ?? 200,
      },
      ...['n-gateway', 'n-cycle-a', 'n-cycle-b'].map((id) => {
        const item = byId.get(id)
        if (item === undefined) throw new Error(`Missing top-level node ${id}`)
        return { id, x: item.x, y: item.y, width: 240, height: 120 }
      }),
    ]
    for (let i = 0; i < topLevelBoxes.length; i += 1) {
      for (let j = i + 1; j < topLevelBoxes.length; j += 1) {
        const first = topLevelBoxes[i]
        const second = topLevelBoxes[j]
        if (first !== undefined && second !== undefined) {
          expect(boxesOverlap(first, second)).toBe(false)
        }
      }
    }
  })

  it('validates parentGraph, childGraph, and practiceTarget while rejecting unsafe paths', () => {
    const valid = parseGraphJson(JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      name: 'Auth Subgraph',
      graphType: 'practice',
      parentGraph: 'maps/master.graph.json',
      nodes: [
        {
          id: 'n1',
          label: 'Token verifier',
          x: 10,
          y: 20,
          childGraph: '.avenlo/graphs/token-detail.graph.json',
          practiceTarget: {
            globs: ['src/auth/token.ts', 'src/auth/jwt.ts'],
            allowGlobs: ['tests/auth/token.spec.ts'],
            prompt: 'Implement token signature verification.',
          },
        },
      ],
      edges: [],
    }))
    expect(valid.parentGraph).toBe('maps/master.graph.json')
    expect(valid.nodes[0]).toMatchObject({
      childGraph: '.avenlo/graphs/token-detail.graph.json',
      practiceTarget: {
        globs: ['src/auth/token.ts', 'src/auth/jwt.ts'],
        allowGlobs: ['tests/auth/token.spec.ts'],
        prompt: 'Implement token signature verification.',
      },
    })

    const badParentCases = [
      '../escape.graph.json',
      '/abs/master.graph.json',
      'C:\\outside\\master.graph.json',
      'notes.txt',
      42,
    ]
    for (const parentGraph of badParentCases) {
      expect(() => parseGraphJson(JSON.stringify({
        format: 'avenlo-graph',
        version: 1,
        parentGraph,
        nodes: [],
        edges: [],
      }))).toThrow(/parentGraph/)
    }

    const withNodePatch = (patch: Record<string, unknown>): string => JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [{ id: 'n1', label: 'Node', x: 0, y: 0, ...patch }],
      edges: [],
    })

    expect(() => parseGraphJson(withNodePatch({ childGraph: '../outside.graph.json' }))).toThrow(/childGraph/)
    expect(() => parseGraphJson(withNodePatch({ childGraph: '/root.graph.json' }))).toThrow(/childGraph/)
    expect(() => parseGraphJson(withNodePatch({ childGraph: 'README.md' }))).toThrow(/childGraph/)
    expect(() => parseGraphJson(withNodePatch({ practiceTarget: 'src/a.ts' }))).toThrow(/practiceTarget/)
    expect(() => parseGraphJson(withNodePatch({ practiceTarget: { globs: [] } }))).toThrow(/globs/)
    expect(() => parseGraphJson(withNodePatch({
      practiceTarget: { globs: Array.from({ length: 33 }, (_, i) => `src/f${String(i)}.ts`) },
    }))).toThrow(/globs/)
    expect(() => parseGraphJson(withNodePatch({
      practiceTarget: { globs: ['../secret.ts'] },
    }))).toThrow(/globs/)
    expect(() => parseGraphJson(withNodePatch({
      practiceTarget: { globs: ['src/ok.ts'], allowGlobs: ['/etc/passwd'] },
    }))).toThrow(/allowGlobs/)
    expect(() => parseGraphJson(withNodePatch({
      practiceTarget: { globs: ['src/ok.ts'], prompt: 'x'.repeat(1001) },
    }))).toThrow(/prompt/)

    // parentId validation: accepts valid DAG membership, rejects non-string, missing parent, self-cycle, and 2-node cycles
    const validWithParent = parseGraphJson(JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [
        { id: 'frame-1', label: 'Frame', x: 0, y: 0, kind: 'frame' },
        { id: 'child-1', label: 'Child', x: 20, y: 40, parentId: 'frame-1' },
      ],
      edges: [],
    }))
    expect(validWithParent.nodes[1]).toMatchObject({ id: 'child-1', parentId: 'frame-1' })

    expect(() => parseGraphJson(withNodePatch({ parentId: 123 }))).toThrow(/parentId/)
    expect(() => parseGraphJson(withNodePatch({ parentId: 'n1' }))).toThrow(/parentId/)
    expect(() => parseGraphJson(withNodePatch({ parentId: 'ghost-frame' }))).toThrow(/parentId/)
    expect(() => parseGraphJson(JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [
        { id: 'a', label: 'A', x: 0, y: 0, parentId: 'b' },
        { id: 'b', label: 'B', x: 10, y: 10, parentId: 'a' },
      ],
      edges: [],
    }))).toThrow(/parentId/)
  })

  it('validates live workspace binding and cancellation signal on remote.readGraph', async () => {
    const rootId = 'read-graph-binding-root' as SessionId
    let activeDir = cwd
    const altDir = await mkdtemp(join(tmpdir(), 'avenlo-read-graph-alt-'))
    const fixture = createHostFixture(cwd, rootId)
    ;(fixture.agent.ctx as { get: (key: string) => unknown }).get = (key: string) =>
      key === 'workingDirectory' ? { get: () => activeDir, defaultDirectory: cwd } : undefined
    await fixture.ctx.plugin(avenloGraph)
    try {
      const graphText = JSON.stringify({
        format: 'avenlo-graph',
        version: 1,
        nodes: [{ id: 'a', label: 'Bound', x: 0, y: 0 }],
        edges: [],
      })
      await writeFile(join(cwd, 'bound.graph.json'), graphText, 'utf8')
      await writeFile(join(altDir, 'bound.graph.json'), graphText, 'utf8')
      const origScope = await captureGraphWorkspace(cwd)

      const signal = new AbortController().signal
      const remote = fixture.ownerRemote(signal)
      remote.update(rootId, {
        graph: {
          name: 'bound.graph.json',
          filePath: 'bound.graph.json',
          workspaceId: origScope.id,
          dirty: false,
          savedToFile: true,
          nodeCount: 1,
          edgeCount: 0,
        },
        selection: { nodes: [], edges: [], nodeCount: 0, edgeCount: 0, truncated: false },
      }, signal)

      const okRead = await remote.readGraph(rootId, 'bound.graph.json', signal)
      expect(okRead.workspaceId).toBe(origScope.id)

      activeDir = altDir
      await expect(remote.readGraph(rootId, 'bound.graph.json', signal)).rejects.toThrow(/工作目录已变化/)

      activeDir = cwd
      const aborted = new AbortController()
      aborted.abort()
      await expect(fixture.ownerRemote(aborted.signal).readGraph(rootId, 'bound.graph.json', aborted.signal)).rejects.toThrow()
    } finally {
      await fixture.ctx.fiber.dispose()
      await rm(altDir, { recursive: true, force: true })
    }
  })

  it('enforces depth, count, skip-dir, and symlink boundaries in listGraphs', async () => {
    const rootId = 'list-graphs-root' as SessionId
    const fixture = createHostFixture(cwd, rootId)
    await fixture.ctx.plugin(avenloGraph)
    const signal = new AbortController().signal
    const remote = fixture.ownerRemote(signal)
    const emptyGraphText = JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [], edges: [] })

    const outsideDir = await mkdtemp(join(tmpdir(), 'avenlo-list-outside-'))
    try {
      await writeFile(join(cwd, 'root.graph.json'), emptyGraphText, 'utf8')
      const depth6Dir = join(cwd, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6')
      const depth7Dir = join(depth6Dir, 'd7')
      await mkdir(depth7Dir, { recursive: true })
      await writeFile(join(depth6Dir, 'within-depth.graph.json'), emptyGraphText, 'utf8')
      await writeFile(join(depth7Dir, 'beyond-depth.graph.json'), emptyGraphText, 'utf8')

      await mkdir(join(cwd, 'node_modules'), { recursive: true })
      await writeFile(join(cwd, 'node_modules', 'skipped.graph.json'), emptyGraphText, 'utf8')
      await mkdir(join(cwd, '.git'), { recursive: true })
      await writeFile(join(cwd, '.git', 'skipped-git.graph.json'), emptyGraphText, 'utf8')

      await writeFile(join(outsideDir, 'escaped.graph.json'), emptyGraphText, 'utf8')
      await symlink(outsideDir, join(cwd, 'linked-outside'), process.platform === 'win32' ? 'junction' : 'dir')

      const initialList = await remote.listGraphs(rootId, signal)
      expect(initialList).toEqual([
        'd1/d2/d3/d4/d5/d6/within-depth.graph.json',
        'root.graph.json',
      ])

      const bulkDir = join(cwd, '.avenlo', 'graphs')
      await mkdir(bulkDir, { recursive: true })
      await Promise.all(
        Array.from({ length: 205 }, (_, index) => {
          const name = `g-${String(index).padStart(3, '0')}.graph.json`
          return writeFile(join(bulkDir, name), emptyGraphText, 'utf8')
        }),
      )
      const cappedList = await remote.listGraphs(rootId, signal)
      expect(cappedList).toHaveLength(200)
      expect(cappedList).not.toContain('d1/d2/d3/d4/d5/d6/d7/beyond-depth.graph.json')
      expect(cappedList).not.toContain('node_modules/skipped.graph.json')
      expect(cappedList).not.toContain('linked-outside/escaped.graph.json')
    } finally {
      await fixture.ctx.fiber.dispose()
      await rm(outsideDir, { recursive: true, force: true })
    }
  })

  it('creates child graphs with deterministic lock ordering, bidirectional links, and ticket hash advancement', async () => {
    const rootId = 'child-graph-root' as SessionId
    const fixture = createHostFixture(cwd, rootId)
    await fixture.ctx.plugin(avenloGraph)
    const signal = new AbortController().signal
    const remote = fixture.ownerRemote(signal)

    try {
      const parentContent = JSON.stringify({
        format: 'avenlo-graph',
        version: 1,
        name: 'Master Architecture',
        nodes: [{ id: 'gateway', label: 'Auth Gateway', x: 20, y: 40 }],
        edges: [],
      })
      await mkdir(join(cwd, '.avenlo'), { recursive: true })
      const earlyParentPath = '.avenlo/a-master.graph.json'
      const lateParentPath = 'z-master.graph.json'
      await writeFile(join(cwd, earlyParentPath), parentContent, 'utf8')
      await writeFile(join(cwd, lateParentPath), parentContent, 'utf8')

      const earlyResult = await remote.createChildGraph(rootId, earlyParentPath, 'gateway', 'Auth Gateway', signal)
      expect(earlyResult.parent.filePath).toBe(earlyParentPath)
      expect(earlyResult.child.filePath).toMatch(/^\.avenlo\/graphs\/auth-gateway-[a-f0-9]{8}\.graph\.json$/u)
      const parsedEarlyParent = parseGraphJson(await readFile(join(cwd, earlyParentPath), 'utf8'))
      const parsedEarlyChild = parseGraphJson(await readFile(join(cwd, earlyResult.child.filePath), 'utf8'))
      expect(parsedEarlyParent.nodes[0]).toMatchObject({ id: 'gateway', childGraph: earlyResult.child.filePath })
      expect(parsedEarlyChild.parentGraph).toBe(earlyParentPath)

      const workspace = await captureGraphWorkspace(cwd)
      const initialLateSha = createHash('sha256').update(parentContent, 'utf8').digest('hex')
      const editTicket = await remote.prepareEdit(rootId, lateParentPath, workspace.id, initialLateSha, signal)

      const lateResult = await remote.createChildGraph(rootId, lateParentPath, 'gateway', 'Late Detail', signal)
      expect(lateResult.parent.filePath).toBe(lateParentPath)
      expect(lateResult.parent.sha256).not.toBe(initialLateSha)

      await expect(
        remote.createChildGraph(rootId, lateParentPath, 'nonexistent-node', 'Missing', signal),
      ).rejects.toThrow(/不存在节点/)

      fixture.setTurnEvents([
        { type: 'turn/start', data: { turn: 1 } },
        {
          type: 'user/message',
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: `[[avenlo-graph-edit:${editTicket}]]` }] },
        },
      ])
      const readTool = fixture.tools.find(tool => tool.name === 'avenlo_graph_read')
      const writeTool = fixture.tools.find(tool => tool.name === 'avenlo_graph_write')
      if (readTool === undefined || writeTool === undefined) throw new Error('Missing graph tools')

      const readAfterChild = await readTool.execute({ path: lateParentPath }) as { result: string; hash: string }
      expect(readAfterChild.hash).toBe(lateResult.parent.sha256)
      await expect(
        writeTool.execute({ path: lateParentPath, json: lateResult.parent.text, expected_hash: initialLateSha }),
      ).rejects.toThrow(/版本/)
      await writeTool.execute({
        path: lateParentPath,
        json: lateResult.parent.text,
        expected_hash: lateResult.parent.sha256,
      })
    } finally {
      await fixture.ctx.fiber.dispose()
    }
  })

  it('verifies image magic bytes in storeAttachment and advances edit tickets in advanceEditTicketHash', async () => {
    const rootId = 'magic-and-ticket-root' as SessionId
    const fixture = createHostFixture(cwd, rootId)
    await fixture.ctx.plugin(avenloGraph)
    const signal = new AbortController().signal
    const remote = fixture.ownerRemote(signal)

    try {
      const workspace = await captureGraphWorkspace(cwd)
      const validImages: ReadonlyArray<readonly [string, Buffer]> = [
        ['diagram.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])],
        ['photo.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])],
        ['anim.gif', Buffer.from('GIF89a\x01\x00\x01\x00', 'ascii')],
        ['hero.webp', Buffer.from('RIFF\x04\x00\x00\x00WEBP', 'ascii')],
      ]
      for (const [name, bytes] of validImages) {
        const stored = await remote.storeAttachment(rootId, workspace.id, name, bytes.toString('base64'), signal)
        expect(stored.name).toBe(name)
        const downloaded = await remote.readAttachment(rootId, stored, signal)
        expect(Buffer.from(downloaded.data).equals(bytes)).toBe(true)
      }

      const forgedPayload = Buffer.from('not-an-image-payload', 'utf8').toString('base64')
      await expect(remote.storeAttachment(rootId, workspace.id, 'bad.png', forgedPayload, signal)).rejects.toThrow(/PNG/)
      await expect(remote.storeAttachment(rootId, workspace.id, 'bad.jpg', forgedPayload, signal)).rejects.toThrow(/JPEG/)
      await expect(remote.storeAttachment(rootId, workspace.id, 'bad.jpeg', forgedPayload, signal)).rejects.toThrow(/JPEG/)
      await expect(remote.storeAttachment(rootId, workspace.id, 'bad.gif', forgedPayload, signal)).rejects.toThrow(/GIF/)
      await expect(remote.storeAttachment(rootId, workspace.id, 'bad.webp', forgedPayload, signal)).rejects.toThrow(/WebP/)

      const filePath = 'ticket-advance.graph.json'
      const v1 = JSON.stringify({
        format: 'avenlo-graph',
        version: 1,
        nodes: [{ id: 'a', label: 'V1', x: 0, y: 0 }],
        edges: [],
      })
      const v2 = JSON.stringify({
        format: 'avenlo-graph',
        version: 1,
        nodes: [{ id: 'a', label: 'V2 auto-saved', x: 20, y: 30 }],
        edges: [],
      })
      const v3 = JSON.stringify({
        format: 'avenlo-graph',
        version: 1,
        nodes: [{ id: 'a', label: 'V3 model-edited', x: 20, y: 30 }],
        edges: [],
      })
      await writeFile(join(cwd, filePath), v1, 'utf8')
      const sha1 = createHash('sha256').update(v1, 'utf8').digest('hex')
      const ticket = await remote.prepareEdit(rootId, filePath, workspace.id, sha1, signal)

      expect(fixture.ctx.avenloGraphUi.advanceEditTicketHash(fixture.agent.session, 'other.graph.json', sha1, 'f'.repeat(64))).toBe(0)
      expect(fixture.ctx.avenloGraphUi.advanceEditTicketHash(fixture.agent.session, filePath, '0'.repeat(64), 'f'.repeat(64))).toBe(0)

      const writtenV2 = await remote.writeGraph(rootId, filePath, v2, sha1, workspace.id, signal)
      expect(writtenV2.sha256).not.toBe(sha1)

      fixture.setTurnEvents([
        { type: 'turn/start', data: { turn: 2 } },
        {
          type: 'user/message',
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: `[[avenlo-graph-edit:${ticket}]]` }] },
        },
      ])
      const readTool = fixture.tools.find(tool => tool.name === 'avenlo_graph_read')
      const writeTool = fixture.tools.find(tool => tool.name === 'avenlo_graph_write')
      if (readTool === undefined || writeTool === undefined) throw new Error('Missing graph tools')

      const loaded = await readTool.execute({ path: filePath }) as { hash: string }
      expect(loaded.hash).toBe(writtenV2.sha256)
      await expect(writeTool.execute({ path: filePath, json: v3, expected_hash: sha1 })).rejects.toThrow(/版本/)
      await writeTool.execute({ path: filePath, json: v3, expected_hash: writtenV2.sha256 })
      expect(await readFile(join(cwd, filePath), 'utf8')).toBe(v3)

      // Consecutive avenlo_graph_patch calls + read inside the same boundEdit turn advance the ticket hash automatically
      const patchTool = fixture.tools.find(tool => tool.name === 'avenlo_graph_patch')
      if (patchTool === undefined) throw new Error('Missing avenlo_graph_patch tool')
      const hashAfterWrite = (await readTool.execute({ path: filePath }) as { hash: string }).hash
      const patch1 = await patchTool.execute({
        path: filePath,
        expected_hash: hashAfterWrite,
        ops: [{ op: 'add_node', node: { id: 'b', label: 'Node B' } }],
      }) as { hash: string }
      const patch2 = await patchTool.execute({
        path: filePath,
        expected_hash: patch1.hash,
        ops: [{ op: 'add_edge', edge: { id: 'e-ab', source: 'a', target: 'b' } }],
      }) as { hash: string }
      const reread = await readTool.execute({ path: filePath }) as { hash: string; result: string }
      expect(reread.hash).toBe(patch2.hash)
      expect(reread.result).toContain('e-ab')

      // createChildGraph rejects oversized (> 2 MiB) parent graphs and symlinked parent files
      const oversizedPath = 'oversized.graph.json'
      const padding = 'x'.repeat(2 * 1024 * 1024)
      await writeFile(join(cwd, oversizedPath), JSON.stringify({
        format: 'avenlo-graph',
        version: 1,
        nodes: [{ id: 'big', label: padding, x: 0, y: 0 }],
        edges: [],
      }), 'utf8')
      await expect(remote.createChildGraph(rootId, oversizedPath, 'big', 'Child', signal)).rejects.toThrow(/2MB/)

      const symlinkParent = 'symlink-parent.graph.json'
      const linked = await symlink(join(cwd, filePath), join(cwd, symlinkParent)).then(() => true, () => false)
      if (linked) {
        await expect(remote.createChildGraph(rootId, symlinkParent, 'a', 'Child', signal)).rejects.toThrow(/符号链接|常规文件/)
      }
    } finally {
      await fixture.ctx.fiber.dispose()
    }
  })

  it('persists full-format original attachments (office, text, images) and enforces 8 MiB and filename safety', async () => {
    const rootId = 'full-format-attachments-root' as SessionId
    const fixture = createHostFixture(cwd, rootId)
    await fixture.ctx.plugin(avenloGraph)
    const signal = new AbortController().signal
    const remote = fixture.ownerRemote(signal)

    try {
      const workspace = await captureGraphWorkspace(cwd)
      const supportedDocuments: ReadonlyArray<readonly [string, Buffer]> = [
        ['spec.pdf', Buffer.from('%PDF-1.7\nhello', 'utf8')],
        ['legacy.doc', Buffer.from([0xd0, 0xcf, 0x11, 0xe0])],
        ['modern.docx', Buffer.from([0x50, 0x4b, 0x03, 0x04])],
        ['sheet.xlsx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14])],
        ['legacy.xls', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1])],
        ['deck.pptx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x20])],
        ['legacy.ppt', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xb1])],
        ['notes.txt', Buffer.from('plain text note', 'utf8')],
        ['readme.md', Buffer.from('# Architecture\n\nDetails', 'utf8')],
        ['metrics.csv', Buffer.from('name,latency_ms\napi,12\n', 'utf8')],
        ['snapshot.jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00])],
      ]
      for (const [name, bytes] of supportedDocuments) {
        const stored = await remote.storeAttachment(rootId, workspace.id, name, bytes.toString('base64'), signal)
        expect(stored.name).toBe(name)
        expect(stored.bytes).toBe(bytes.byteLength)
        const downloaded = await remote.readAttachment(rootId, stored, signal)
        expect(Buffer.from(downloaded.data).equals(bytes)).toBe(true)
      }

      const validPayload = Buffer.from('hello', 'utf8').toString('base64')
      await expect(remote.storeAttachment(rootId, workspace.id, '.pdf', validPayload, signal)).rejects.toThrow(/不支持/)
      await expect(remote.storeAttachment(rootId, workspace.id, '../deck.pptx', validPayload, signal)).rejects.toThrow(/不支持/)
      await expect(remote.storeAttachment(rootId, workspace.id, 'malware.exe', validPayload, signal)).rejects.toThrow(/不支持/)

      const oversizedEncoded = 'A'.repeat(Math.ceil((8 * 1024 * 1024) / 3) * 4 + 4)
      await expect(remote.storeAttachment(rootId, workspace.id, 'huge.xlsx', oversizedEncoded, signal)).rejects.toThrow(/上限/)
    } finally {
      await fixture.ctx.fiber.dispose()
    }
  })

  it('lays out multi-layer architecture graphs top-to-bottom with uniform frame widths when auto or TB is used', () => {
    const layered = layoutCompoundGraph(
      {
        nodes: [
          { id: 'layer-client', kind: 'frame', x: 0, y: 0 },
          { id: 'cli', parentId: 'layer-client', x: 0, y: 0 },
          { id: 'compose', parentId: 'layer-client', x: 0, y: 0 },
          { id: 'sdk', parentId: 'layer-client', x: 0, y: 0 },
          { id: 'layer-daemon', kind: 'frame', x: 0, y: 0 },
          { id: 'dockerd', parentId: 'layer-daemon', x: 0, y: 0 },
          { id: 'registry', x: 0, y: 0 },
        ],
        edges: [
          { id: 'e1', source: 'cli', target: 'dockerd' },
          { id: 'e2', source: 'compose', target: 'dockerd' },
          { id: 'e3', source: 'cli', target: 'registry' },
        ],
      },
      { direction: 'auto', graphType: 'architecture' },
    )
    const byId = new Map(layered.map(item => [item.id, item]))
    const clientLayer = byId.get('layer-client')!
    const daemonLayer = byId.get('layer-daemon')!
    expect(daemonLayer.y).toBeGreaterThan(clientLayer.y + (clientLayer.height ?? 0))
    expect(clientLayer.x).toBe(daemonLayer.x)
    expect(clientLayer.width).toBe(daemonLayer.width)
    const cli = byId.get('cli')!
    const compose = byId.get('compose')!
    expect(compose.x).toBeGreaterThan(cli.x)
    expect(compose.y).toBe(cli.y)
  })

  it('auto-lays-out structured graphs and expands enclosing frames on tool write while preserving bare grids', () => {
    const structured = prepareGraphToolWrite(JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      name: 'Docker Architecture',
      graphType: 'architecture',
      nodes: [
        { id: 'f1', label: '① 客户端层', kind: 'frame' },
        { id: 'cli', label: 'docker CLI', parentId: 'f1' },
        { id: 'compose', label: 'Docker Compose', parentId: 'f1' },
        { id: 'f2', label: '② 守护进程层', kind: 'frame' },
        { id: 'dockerd', label: 'dockerd', parentId: 'f2', shape: 'server' },
      ],
      edges: [{ id: 'e1', source: 'cli', target: 'dockerd', label: 'REST API' }],
    }))
    const f1 = structured.graph.nodes[0] as { x: number; y: number; width: number; height: number }
    const f2 = structured.graph.nodes[3] as { x: number; y: number; width: number; height: number }
    expect(f2.y).toBeGreaterThan(f1.y + f1.height)
    expect(f1.width).toBe(f2.width)

    const overflowingFrame = prepareGraphToolWrite(JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [
        { id: 'f1', label: 'Group', kind: 'frame', x: 0, y: 0, width: 200, height: 150 },
        { id: 'n1', label: 'Inner', parentId: 'f1', x: 40, y: 60, width: 260, height: 140 },
      ],
      edges: [],
    }))
    const resizedFrame = overflowingFrame.graph.nodes[0] as { x: number; y: number; width: number; height: number }
    expect(resizedFrame.x + resizedFrame.width).toBeGreaterThanOrEqual(40 + 260 + 36)
    expect(resizedFrame.y + resizedFrame.height).toBeGreaterThanOrEqual(60 + 140 + 32)
  })

  it('lists readable graph summaries, renames graphs safely while updating edit tickets, and preserves CJK child slugs', async () => {
    const rootId = 'rename-and-summaries-root' as SessionId
    const fixture = createHostFixture(cwd, rootId)
    await fixture.ctx.plugin(avenloGraph)
    const signal = new AbortController().signal
    const remote = fixture.ownerRemote(signal)

    try {
      await mkdir(join(cwd, '.avenlo', 'graphs'), { recursive: true })
      const legacyPath = '.avenlo/graphs/session-deadbeef.graph.json'
      const legacyText = `${JSON.stringify({
        format: 'avenlo-graph',
        version: 1,
        name: '订单链路设计',
        graphType: 'architecture',
        nodes: [
          { id: 'api', label: 'API 网关', x: 20, y: 20 },
          { id: 'db', label: '订单库', x: 320, y: 20 },
        ],
        edges: [{ id: 'e1', source: 'api', target: 'db' }],
      }, null, 2)}\n`
      await writeFile(join(cwd, legacyPath), legacyText, 'utf8')
      const badPath = '.avenlo/graphs/broken.graph.json'
      await writeFile(join(cwd, badPath), '{not valid json', 'utf8')

      const summaries = await remote.listGraphSummaries(rootId, signal)
      const legacySummary = summaries.find(item => item.filePath === legacyPath)
      const brokenSummary = summaries.find(item => item.filePath === badPath)
      expect(legacySummary).toMatchObject({
        filePath: legacyPath,
        name: '订单链路设计',
        graphType: 'architecture',
        nodeCount: 2,
        edgeCount: 1,
      })
      expect(brokenSummary).toMatchObject({ filePath: badPath, nodeCount: 0, edgeCount: 0 })

      const childRes = await remote.createChildGraph(rootId, legacyPath, 'api', '订单网关详情', signal)
      expect(childRes.child.filePath).toMatch(/^\.avenlo\/graphs\/订单网关详情-[a-f0-9]{8}\.graph\.json$/u)

      const workspace = await captureGraphWorkspace(cwd)
      const afterChildHash = childRes.parent.sha256
      const ticket = await remote.prepareEdit(rootId, legacyPath, workspace.id, afterChildHash, signal)

      await expect(
        remote.renameGraph(rootId, legacyPath, 'Collision', childRes.child.filePath, afterChildHash, workspace.id, signal),
      ).rejects.toThrow(/已存在/)

      const targetPath = '.avenlo/graphs/order-architecture.graph.json'
      const renamed = await remote.renameGraph(
        rootId,
        legacyPath,
        '订单系统总览',
        targetPath,
        afterChildHash,
        workspace.id,
        signal,
      )
      expect(renamed.filePath).toBe(targetPath)
      expect(renamed.previousPath).toBe(legacyPath)
      expect(renamed.name).toBe('订单系统总览')
      await expect(readFile(join(cwd, legacyPath), 'utf8')).rejects.toThrow()
      const renamedParsed = parseGraphJson(await readFile(join(cwd, targetPath), 'utf8'))
      expect(renamedParsed.name).toBe('订单系统总览')

      fixture.setTurnEvents([
        { type: 'turn/start', data: { turn: 2 } },
        {
          type: 'user/message',
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: `[[avenlo-graph-edit:${ticket}]]` }] },
        },
      ])
      const readTool = fixture.tools.find(tool => tool.name === 'avenlo_graph_read')
      const writeTool = fixture.tools.find(tool => tool.name === 'avenlo_graph_write')
      expect(writeTool?.description).toContain('session-<uuid>')
      expect(writeTool?.description).toContain('420px')
      expect(writeTool?.description).toContain('220px')
      expect(writeTool?.description).toContain('edgeKind')
      const readAfterRename = await readTool!.execute({ path: targetPath }) as { hash: string }
      expect(readAfterRename.hash).toBe(renamed.sha256)
    } finally {
      await fixture.ctx.fiber.dispose()
    }
  })

  it('prevents 340px card overlap, breaks cycles cleanly, nests recursive frames, separates isolated nodes, and reduces edge crossings', () => {
    // 1. Default 340px cards inside a frame & top-level must not overlap at 340x150
    const cardGraph = layoutCompoundGraph({
      nodes: [
        { id: 'f', kind: 'frame', x: 0, y: 0 },
        { id: 'a', parentId: 'f', x: 0, y: 0 },
        { id: 'b', parentId: 'f', x: 0, y: 0 },
        { id: 'c', x: 0, y: 0 },
        { id: 'd', x: 0, y: 0 },
      ],
      edges: [
        { id: 'e1', source: 'a', target: 'b' },
        { id: 'e2', source: 'c', target: 'd' },
      ],
    })
    const cardMap = new Map(cardGraph.map(n => [n.id, n]))
    const boxOf = (id: string): Box => {
      const n = cardMap.get(id)!
      return { id, x: n.x, y: n.y, width: n.width ?? 340, height: n.height ?? 150 }
    }
    expect(boxesOverlap(boxOf('a'), boxOf('b'))).toBe(false)
    expect(boxesOverlap(boxOf('c'), boxOf('d'))).toBe(false)

    // 2. Cyclic 3-node loop spreads onto distinct ranks rather than stacking
    const cycleOut = layoutCompoundGraph({
      nodes: [
        { id: 'ca', x: 0, y: 0 },
        { id: 'cb', x: 0, y: 0 },
        { id: 'cc', x: 0, y: 0 },
      ],
      edges: [
        { id: 'ec1', source: 'ca', target: 'cb' },
        { id: 'ec2', source: 'cb', target: 'cc' },
        { id: 'ec3', source: 'cc', target: 'ca' },
      ],
    }, { direction: 'LR' })
    const cycleXs = new Set(cycleOut.map(n => n.x))
    expect(cycleXs.size).toBe(3)

    // 3. Nested recursive frame wraps inner frame inside outer frame without flattening
    const nested = layoutCompoundGraph({
      nodes: [
        { id: 'outer', kind: 'frame', x: 0, y: 0 },
        { id: 'inner', kind: 'frame', parentId: 'outer', x: 0, y: 0 },
        { id: 'leaf1', parentId: 'inner', x: 0, y: 0 },
        { id: 'leaf2', parentId: 'inner', x: 0, y: 0 },
      ],
      edges: [{ id: 'en1', source: 'leaf1', target: 'leaf2' }],
    }, { direction: 'LR' })
    const nMap = new Map(nested.map(n => [n.id, n]))
    const outer = nMap.get('outer')!
    const inner = nMap.get('inner')!
    const leaf1 = nMap.get('leaf1')!
    expect(inner.x).toBeGreaterThan(outer.x)
    expect(inner.y).toBeGreaterThan(outer.y)
    expect(inner.x + inner.width!).toBeLessThan(outer.x + outer.width!)
    expect(leaf1.x).toBeGreaterThan(inner.x)

    // 4. Isolated singletons do not pile into rank 0 alongside a connected chain
    const mixed = layoutCompoundGraph({
      nodes: [
        { id: 's1', x: 0, y: 0 },
        { id: 's2', x: 0, y: 0 },
        { id: 'iso1', x: 0, y: 0 },
        { id: 'iso2', x: 0, y: 0 },
        { id: 'iso3', x: 0, y: 0 },
      ],
      edges: [{ id: 'em1', source: 's1', target: 's2' }],
    }, { direction: 'LR' })
    const mixMap = new Map(mixed.map(n => [n.id, n]))
    expect(mixMap.get('iso1')!.y).toBeGreaterThan(mixMap.get('s1')!.y + 150)
    expect(mixMap.get('iso2')!.x).toBeGreaterThan(mixMap.get('iso1')!.x)

    // 5. Barycenter crossing reduction untangles crossed rank-1 nodes
    const crossed = layoutCompoundGraph({
      nodes: [
        { id: 'u0', x: 0, y: 0 },
        { id: 'u1', x: 0, y: 200 },
        { id: 'v0', x: 400, y: 0 },
        { id: 'v1', x: 400, y: 200 },
      ],
      edges: [
        { id: 'x1', source: 'u0', target: 'v1' },
        { id: 'x2', source: 'u1', target: 'v0' },
      ],
    }, { direction: 'LR' })
    const xMap = new Map(crossed.map(n => [n.id, n]))
    expect(xMap.get('v1')!.y).toBeLessThan(xMap.get('v0')!.y)

    // 6. Unframed DAG with all omitted coordinates lays out topologically when prepareGraphToolWrite is called
    const unframed = prepareGraphToolWrite(JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [
        { id: 'p1', label: 'Start', shape: 'startend' },
        { id: 'p2', label: 'Step', shape: 'process' },
        { id: 'p3', label: 'Done', shape: 'startend' },
      ],
      edges: [
        { id: 'ep1', source: 'p1', target: 'p2' },
        { id: 'ep2', source: 'p2', target: 'p3' },
      ],
    }))
    const pNodes = unframed.graph.nodes as Array<{ id: string; x: number; y: number }>
    expect(pNodes[1]!.y).toBeGreaterThan(pNodes[0]!.y)
    expect(pNodes[2]!.y).toBeGreaterThan(pNodes[1]!.y)
  })
})
