import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent'
import PluginState, { type DomainHandle, type DomainOptions, type PluginStateApi } from '@deepseek-ai/dsh-plugin-state'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as avenloGraph from '../src/index.ts'
import type {} from '../src/remote.ts'
import type { GraphSelectionState } from '../src/selection-types.ts'
import { captureGraphWorkspace, resolveRootSessionId } from '../src/tools.ts'

interface RegisteredTool {
  readonly name: string
  readonly description: string
  execute(args: Record<string, unknown>): Promise<unknown>
}

class FakePluginState implements PluginStateApi {
  readonly values = new Map<string, JsonValue>()
  readonly registrations: Array<{ domain: string; options: DomainOptions }> = []

  register(domain: string, options: DomainOptions = {}): DomainHandle {
    this.registrations.push({ domain, options })
    const scope = options.scope ?? { kind: 'global' }
    const key = scope.kind === 'session' ? `${domain}:${scope.id}` : `${domain}:*`
    return {
      write: (value) => { this.values.set(key, value) },
      read: () => this.values.get(key),
      clear: () => { this.values.delete(key) },
    }
  }
}

function createFakeAgent(
  id: SessionId,
  cwd: string,
  parentSession?: SessionId,
  effectiveCwd?: () => string,
  agentPreset: string | null = 'chat',
): { agent: Agent; tools: RegisteredTool[] } {
  const tools: RegisteredTool[] = []
  const agent = {
    id,
    session: {
      id,
      header: {
        cwd,
        ...(agentPreset === null ? {} : { agentPreset }),
        ...(parentSession === undefined ? {} : { origin: 'subagent', parentSession }),
      },
    },
    ctx: {
      get: (name: string) => name === 'workingDirectory' && effectiveCwd !== undefined
        ? { get: effectiveCwd, defaultDirectory: cwd } : undefined,
      tools: {
        register: (def: RegisteredTool) => {
          tools.push(def)
          return () => {}
        },
      },
    },
  } as never
  return { agent, tools }
}

function sampleSelection(): GraphSelectionState {
  return {
    graph: { name: 'arch.graph.json', graphType: 'architecture', dirty: false, savedToFile: true, nodeCount: 1, edgeCount: 0 },
    selection: {
      nodes: [{ id: 'n1', label: '网关', description: '鉴权与限流', certainty: 'verified' }],
      edges: [],
      nodeCount: 1,
      edgeCount: 0,
      truncated: false,
    },
  }
}

describe('avenlo-graph root session isolation and remote validation', () => {
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'avenlo-graph-root-'))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  it('freezes graph tool registration statically at agent/created: chat and super-agent only, 0 tools on standard, minimal, or undefined agentPreset', async () => {
    const ctx = new Context()
    const pluginState = new FakePluginState()
    const chatRootId = 'preset-chat-root' as SessionId
    const superRootId = 'preset-super-root' as SessionId
    const stdRootId = 'preset-standard-root' as SessionId
    const minRootId = 'preset-minimal-root' as SessionId
    const undefRootId = 'preset-undefined-root' as SessionId
    const lateChatId = 'preset-late-chat' as SessionId
    const lateSuperId = 'preset-late-super' as SessionId
    const lateStdId = 'preset-late-standard' as SessionId

    const chatEntry = createFakeAgent(chatRootId, cwd, undefined, undefined, 'chat')
    const superEntry = createFakeAgent(superRootId, cwd, undefined, undefined, 'super-agent')
    const stdEntry = createFakeAgent(stdRootId, cwd, undefined, undefined, 'standard')
    const minEntry = createFakeAgent(minRootId, cwd, undefined, undefined, 'minimal')
    const undefEntry = createFakeAgent(undefRootId, cwd, undefined, undefined, null)
    const lateChatEntry = createFakeAgent(lateChatId, cwd, undefined, undefined, 'chat')
    const lateSuperEntry = createFakeAgent(lateSuperId, cwd, undefined, undefined, 'super-agent')
    const lateStdEntry = createFakeAgent(lateStdId, cwd, undefined, undefined, 'standard')

    const live = new Map<SessionId, Agent>([
      [chatRootId, chatEntry.agent],
      [superRootId, superEntry.agent],
      [stdRootId, stdEntry.agent],
      [minRootId, minEntry.agent],
      [undefRootId, undefEntry.agent],
    ])
    const agents: AgentRegistry = {
      list: () => [...live.values()],
      roots: () => [...live.values()],
      get: (id: SessionId) => live.get(id),
      isOwnedBy: () => false,
    } as never
    ctx.provide('pluginState', pluginState)
    ctx.provide('agents', agents)
    ctx.provide('tools', {} as never)

    const fiber = ctx.plugin(avenloGraph)
    await fiber
    try {
      const expectedGraphTools = [
        'avenlo_graph_patch',
        'avenlo_graph_read',
        'avenlo_graph_read_material',
        'avenlo_graph_write',
      ]
      expect(chatEntry.tools.map(t => t.name).sort()).toEqual(expectedGraphTools)
      expect(superEntry.tools.map(t => t.name).sort()).toEqual(expectedGraphTools)
      expect(stdEntry.tools).toHaveLength(0)
      expect(minEntry.tools).toHaveLength(0)
      expect(undefEntry.tools).toHaveLength(0)

      live.set(lateChatId, lateChatEntry.agent)
      live.set(lateSuperId, lateSuperEntry.agent)
      live.set(lateStdId, lateStdEntry.agent)
      ctx.emit('agent/created', { agent: lateChatEntry.agent, source: 'startup' })
      ctx.emit('agent/created', { agent: lateSuperEntry.agent, source: 'startup' })
      ctx.emit('agent/created', { agent: lateStdEntry.agent, source: 'startup' })

      expect(lateChatEntry.tools).toHaveLength(4)
      expect(lateSuperEntry.tools).toHaveLength(4)
      expect(lateStdEntry.tools).toHaveLength(0)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('keeps systemPrompt byte-identical when avenlo_graph_write activates and carries full rules on tool descriptions', async () => {
    const ctx = new Context()
    ctx.provide('sessionProjections', {
      register: async () => ({ stateOf: () => undefined }),
    } as never)
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false })
    ctx.provide('pluginState', new FakePluginState())
    const rootId = 'graph-schema-guide-root' as SessionId
    const entry = createFakeAgent(rootId, cwd)
    const agents: AgentRegistry = {
      list: () => [entry.agent], roots: () => [entry.agent],
      get: (id: SessionId) => id === rootId ? entry.agent : undefined, isOwnedBy: () => false,
    } as never
    ctx.provide('agents', agents)
    ctx.provide('tools', {} as never)
    const fiber = ctx.plugin(avenloGraph)
    await fiber
    try {
      const schemas = [{ name: 'avenlo_graph_read', description: '', parameters: {} }]
      const provide = ctx.systemPrompt.tools(() => ({ schemas }))
      const before = await ctx.systemPrompt.assemble({ agent: entry.agent })
      const beforeRendered = renderPrompt(before)
      schemas.push({ name: 'avenlo_graph_write', description: '', parameters: {} })
      const after = await ctx.systemPrompt.assemble({ agent: entry.agent })
      expect(after.sections.some(section => section.name === 'avenlo:editable-graphs')).toBe(false)
      expect(renderPrompt(after)).toBe(beforeRendered)

      const writeDesc = entry.tools.find(tool => tool.name === 'avenlo_graph_write')?.description ?? ''
      const patchDesc = entry.tools.find(tool => tool.name === 'avenlo_graph_patch')?.description ?? ''
      expect(writeDesc).toContain('avenlo_graph_patch')
      expect(writeDesc).toContain('.avenlo/graphs/<topic>.graph.json')
      expect(writeDesc).toContain('Mermaid')
      expect(writeDesc).toContain('SVG')
      expect(writeDesc).toContain('avenlo-graph-selection.graph.filePath')
      expect(writeDesc).toContain('avenlo_graph_read')
      expect(writeDesc).toContain('expected_hash')
      expect(writeDesc).toContain('dirty: true')
      expect(writeDesc).toContain('选区只决定修改范围')
      expect(writeDesc).toContain('没有选中项仍修改同一文件')
      expect(patchDesc).toContain('avenlo-graph-selection.graph.filePath')
      expect(patchDesc).toContain('dirty: true')
      expect(patchDesc).toContain('Mermaid')
      provide()
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps the bound graph and edit instructions available with a complete prompt after deselection', async () => {
    const ctx = new Context()
    ctx.provide('sessionProjections', {
      register: async () => ({ stateOf: () => undefined }),
    } as never)
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false })
    await ctx.plugin(PluginState)
    const rootId = 'bound-edit-root' as SessionId
    let directory = cwd
    const entry = createFakeAgent(rootId, cwd, undefined, () => directory)
    const agents: AgentRegistry = {
      list: () => [entry.agent], roots: () => [entry.agent],
      get: (id: SessionId) => id === rootId ? entry.agent : undefined, isOwnedBy: () => false,
    } as never
    ctx.provide('agents', agents)
    ctx.provide('tools', {} as never)
    await ctx.plugin(avenloGraph)
    ctx.systemPrompt.section({ name: 'minimal-persona', order: 10, complete: true, text: 'Complete persona.' })
    ctx.systemPrompt.tools(() => ({
      schemas: entry.tools.map(tool => ({ name: tool.name, description: tool.description, parameters: {} })),
    }))
    const filePath = 'bound.graph.json'
    const original = JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [{ id: 'n1', label: '网关', x: 10, y: 20 }], edges: [] })
    await writeFile(join(cwd, filePath), original)
    const signal = new AbortController().signal
    const invocation: RemoteInvocation = {
      request: { namespace: 'avenloGraph', method: 'update', args: {} }, service: 'avenloGraphUi',
      peer: { id: 'bound-edit-peer' as PeerId, ctx, principal: { kind: 'owner' }, interactions: 'none', signal, dispose: async () => {} },
      signal,
      uplink: <In>(): AsyncIterable<In> => ({
        [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
      }),
    }
    const remote = ctx.extend({ invocation }).avenloGraphUi
    try {
      const selected = {
        ...sampleSelection(), graph: { ...sampleSelection().graph, filePath, workspaceId: (await captureGraphWorkspace(cwd)).id },
      }
      remote.update(rootId, selected, signal)
      const selectedAssembly = await ctx.systemPrompt.assemble({ agent: entry.agent })
      expect(selectedAssembly.contexts.find(context => context.name === 'plugin-state:current')?.text).toContain(filePath)
      expect(selectedAssembly.contexts.find(context => context.name === 'plugin-state:current')?.text).toContain('网关')
      const deselected: GraphSelectionState = {
        ...selected, selection: { nodes: [], edges: [], nodeCount: 0, edgeCount: 0, truncated: false },
      }
      remote.update(rootId, deselected, signal)
      const assembly = await ctx.systemPrompt.assemble({ agent: entry.agent })
      expect(assembly.sections.map(({ name, text }) => ({ name, text }))).toEqual([{ name: 'minimal-persona', text: 'Complete persona.' }])
      expect(assembly.contexts.find(context => context.name === 'plugin-state:current')?.text).toContain(filePath)
      expect(renderPrompt(await ctx.systemPrompt.assemble({ agent: createFakeAgent('other-root' as SessionId, cwd).agent }))).not.toContain(filePath)
      expect(renderPrompt(await ctx.systemPrompt.assemble({}))).not.toContain(filePath)
      expect(assembly.tools.map(tool => tool.name)).toEqual([
        'avenlo_graph_patch',
        'avenlo_graph_read',
        'avenlo_graph_read_material',
        'avenlo_graph_write',
      ])
      for (const tool of assembly.tools.filter(t => t.name === 'avenlo_graph_write' || t.name === 'avenlo_graph_patch')) {
        expect(tool.description).toContain('选区只决定修改范围')
        expect(tool.description).toContain('没有选中项仍修改同一文件')
      }
      const read = entry.tools.find(tool => tool.name === 'avenlo_graph_read')!
      const write = entry.tools.find(tool => tool.name === 'avenlo_graph_write')!
      const loaded = await read.execute({ path: remote.current(rootId, signal)?.graph.filePath }) as { result: string; hash: string }
      expect(loaded.result).toBe(original)
      const edited = original.replace('网关', '鉴权网关')
      await write.execute({ path: filePath, json: edited, expected_hash: loaded.hash })
      expect(await readFile(join(cwd, filePath), 'utf8')).toBe(edited)
      expect(remote.current(rootId, signal)?.graph.filePath).toBe(filePath)
      directory = await mkdtemp(join(cwd, 'other-workspace-'))
      await writeFile(join(directory, filePath), edited)
      await expect(read.execute({ path: filePath })).rejects.toThrow(/工作目录已变化/)
      await expect(write.execute({ path: filePath, json: original, expected_hash: createHash('sha256').update(edited).digest('hex') }))
        .rejects.toThrow(/工作目录已变化/)
      expect(await readFile(join(directory, filePath), 'utf8')).toBe(edited)
      directory = cwd
      remote.clear(rootId, signal)
      expect(remote.current(rootId, signal)).toBeNull()
    } finally { await ctx.fiber.dispose() }
  })

  it('routes a live delegated Agent to its recorded live root after runtime ownership is missing', () => {
    const rootId = 'root-replaced' as SessionId, childId = 'child-survivor' as SessionId
    const root = createFakeAgent(rootId, cwd).agent
    const child = createFakeAgent(childId, cwd, rootId).agent
    const live = new Map([[rootId, root], [childId, child]])
    const agents: AgentRegistry = {
      list: () => [...live.values()], roots: () => [root], get: (id: SessionId) => live.get(id), isOwnedBy: () => false,
    } as never
    expect(resolveRootSessionId(agents, child)).toBe(rootId)
    live.delete(childId)
    expect(resolveRootSessionId(agents, child)).toBeUndefined()
  })

  it('attaches pluginState only for root agents, rejects subagent/forged sessionIds on GraphUiRemote, and routes subagent writes to owning root', async () => {
    const ctx = new Context()
    const pluginState = new FakePluginState()
    const rootId = 'root-session-1' as SessionId
    const childId = 'subagent-session-1' as SessionId

    let rootCwd = cwd
    const rootEntry = createFakeAgent(rootId, cwd, undefined, () => rootCwd)
    const childEntry = createFakeAgent(childId, cwd, rootId)
    const isolatedId = 'subagent-isolated-workspace' as SessionId
    const isolatedCwd = await mkdtemp(join(cwd, 'isolated-'))
    const isolatedEntry = createFakeAgent(isolatedId, isolatedCwd, rootId)
    const live = new Map([[rootId, rootEntry.agent], [childId, childEntry.agent], [isolatedId, isolatedEntry.agent]])

    const fakeAgents: AgentRegistry = {
      list: () => [...live.values()],
      roots: () => [rootEntry.agent],
      get: (id: SessionId) => live.get(id),
      isOwnedBy: (id: SessionId, owner: Agent) => id === childId && owner === rootEntry.agent,
    } as never

    ctx.provide('pluginState', pluginState)
    ctx.provide('agents', fakeAgents)
    ctx.provide('tools', {} as never)
    let turnEvents: readonly object[] = []
    ctx.provide('sessions', { get: (id: SessionId) => live.get(id)?.session } as never)
    ctx.provide('sessionQuery', {
      observeSession: () => Promise.resolve({
        source: 'live', data: { readEvents: async () => turnEvents }, inheritedEventCount: 0, [Symbol.dispose]() {},
      }),
    } as never)

    const fiber = ctx.plugin(avenloGraph)
    await fiber

    // Only the root session gets an avenlo-graph-selection domain; subagent does not.
    expect(pluginState.registrations).toHaveLength(1)
    expect(pluginState.registrations[0]?.options.scope).toEqual({ kind: 'session', id: rootId })

    const remote = ctx.avenloGraphUi
    const signal = new AbortController().signal

    // Non-owner principal is rejected.
    expect(() => { remote.update(rootId, sampleSelection(), signal) }).toThrow(/拥有者/)

    // Bind owner invocation context via Cordis ctx.extend.
    const asPrincipal = (principal: Principal) => {
      const invocation: RemoteInvocation = {
        request: { namespace: 'avenloGraph', method: 'update', args: {} },
        service: 'avenloGraphUi',
        peer: { id: 'graph-owner-peer' as PeerId, ctx, principal, interactions: 'none', signal, dispose: async () => {} },
        signal,
        uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
      }
      return ctx.extend({ invocation }).avenloGraphUi
    }
    const ownerRemote = asPrincipal({ kind: 'owner' })

    // The native file store's aliases include the owning workspace. A raw blob
    // digest or an attachment copied into another workspace cannot serve bytes.
    const storedBytes = new Map<string, Buffer>()
    ctx.provide('attachments', {
      async admitEncodedFile(input: { data: string; name: string }) {
        const bytes = Buffer.from(input.data, 'base64')
        const attachmentId = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
        storedBytes.set(`${attachmentId}/${input.name}`, bytes)
        return { attachmentId, name: input.name, bytes: bytes.length }
      },
      async *readFileStream(ref: { attachmentId: string; name: string }) {
        const bytes = storedBytes.get(`${ref.attachmentId}/${ref.name}`)
        if (bytes === undefined) throw new Error('missing file')
        yield bytes
      },
    } as never)
    const attachmentWorkspace = (await captureGraphWorkspace(cwd)).id
    const first = await ownerRemote.storeAttachment(rootId, attachmentWorkspace, '报告.pdf', 'Zmlyc3Q=', signal)
    const second = await ownerRemote.storeAttachment(rootId, attachmentWorkspace, '报告.pdf', 'c2Vjb25k', signal)
    expect(first.name).toBe(second.name)
    expect(first.attachmentId).not.toBe(second.attachmentId)
    const roundTrip: unknown = JSON.parse(JSON.stringify(first))
    if (roundTrip === null || typeof roundTrip !== 'object' || !('attachmentId' in roundTrip) || !('name' in roundTrip)
      || !('objectName' in roundTrip) || !('bytes' in roundTrip)) throw new Error('Invalid graph attachment fixture')
    const { attachmentId, name, objectName, bytes } = roundTrip
    if (typeof attachmentId !== 'string' || typeof name !== 'string' || typeof objectName !== 'string' || typeof bytes !== 'number') {
      throw new Error('Invalid graph attachment fields')
    }
    const persisted = { attachmentId, name, objectName, bytes }
    expect(Buffer.from((await ownerRemote.readAttachment(rootId, persisted, signal)).data).toString()).toBe('first')
    expect(Buffer.from((await ownerRemote.readAttachment(rootId, second, signal)).data).toString()).toBe('second')
    rootCwd = isolatedCwd
    await expect(ownerRemote.readAttachment(rootId, persisted, signal)).rejects.toThrow(/工作目录/)
    await expect(ownerRemote.storeAttachment(rootId, attachmentWorkspace, '报告.docx', 'Zmlyc3Q=', signal)).rejects.toThrow(/工作目录/)
    rootCwd = cwd

    // Forged and subagent sessionIds are rejected even for the owner.
    expect(() => { ownerRemote.update('forged-session', sampleSelection(), signal) }).toThrow(/根会话/)
    expect(() => { ownerRemote.update(childId, sampleSelection(), signal) }).toThrow(/根会话/)
    expect(() => ownerRemote.current(childId, signal)).toThrow(/根会话/)

    // Live root session succeeds.
    ownerRemote.update(rootId, sampleSelection(), signal)
    expect(ownerRemote.current(rootId, signal)).toEqual(sampleSelection())

    // Subagent calling avenlo_graph_write routes the file write signal to the owning root session!
    const watchAbort = new AbortController()
    const writeIter = ownerRemote.watchWrites(rootId, watchAbort.signal)[Symbol.asyncIterator]()
    const firstWriteFrame = await writeIter.next()
    expect(firstWriteFrame.value).toBeNull()

    const pendingWriteFrame = writeIter.next()
    const childWriteTool = childEntry.tools.find(tool => tool.name === 'avenlo_graph_write')
    const graphJson = JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      graphType: 'architecture',
      nodes: [{ id: 'n1', label: '网关', x: 10, y: 20, certainty: 'verified' }],
      edges: [],
    })
    await childWriteTool?.execute({ path: 'maps/arch.graph.json', json: graphJson })

    const secondWriteFrame = await pendingWriteFrame
    expect(secondWriteFrame.done).toBe(false)
    if (secondWriteFrame.done !== true && secondWriteFrame.value !== null) {
      expect(secondWriteFrame.value.filePath).toBe('maps/arch.graph.json')
      expect(secondWriteFrame.value.sha256).toMatch(/^[0-9a-f]{64}$/)
    } else {
      expect.unreachable('expected a GraphFileWriteEvent frame')
    }

    // Owner UI can read the validated graph file back without FileSystemFileHandle, while escapes fail.
    const readPayload = await ownerRemote.readGraph(rootId, 'maps/arch.graph.json', signal)
    const edit = await ownerRemote.prepareEdit(rootId, readPayload.filePath, readPayload.workspaceId ?? '', readPayload.sha256, signal)
    expect(edit).toMatch(/^[a-f0-9-]{36}$/u)
    await expect(ownerRemote.prepareEdit(rootId, readPayload.filePath, readPayload.workspaceId ?? '', '0'.repeat(64), signal)).rejects.toThrow(/版本/)
    expect(readPayload.filePath).toBe('maps/arch.graph.json')
    expect(readPayload.text).toBe(graphJson)
    await expect(ownerRemote.readGraph(rootId, '../outside.graph.json', signal)).rejects.toThrow(/超出/)

    // Owner UI writeGraph enforces owner principal, root sessionId, path confinement, and expectedHash CAS.
    const nextGraphJson = JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      graphType: 'architecture',
      nodes: [
        { id: 'n1', label: '网关', x: 10, y: 20, certainty: 'verified' },
        { id: 'n2', label: '队列', x: 120, y: 40, certainty: 'verified' },
      ],
      edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
    })
    const otherCwd = await mkdtemp(join(cwd, 'same-bytes-'))
    await writeFile(join(cwd, 'switch.graph.json'), graphJson)
    await writeFile(join(otherCwd, 'switch.graph.json'), graphJson)
    const switchedFile = await ownerRemote.readGraph(rootId, 'switch.graph.json', signal)
    rootCwd = otherCwd
    try {
      await expect(ownerRemote.writeGraph(rootId, 'switch.graph.json', nextGraphJson, switchedFile.sha256, switchedFile.workspaceId, signal))
        .rejects.toThrow(/工作目录|工作区/)
      expect(await readFile(join(otherCwd, 'switch.graph.json'), 'utf8')).toBe(graphJson)
    } finally { rootCwd = cwd }
    const guestRemote = asPrincipal({ kind: 'guest' as never })
    await expect(guestRemote.writeGraph(rootId, 'maps/arch.graph.json', nextGraphJson, readPayload.sha256, readPayload.workspaceId, signal))
      .rejects.toThrow(/拥有者/)
    await expect(ownerRemote.writeGraph(childId, 'maps/arch.graph.json', nextGraphJson, readPayload.sha256, readPayload.workspaceId, signal))
      .rejects.toThrow(/根会话/)
    await expect(ownerRemote.writeGraph('forged-session', 'maps/arch.graph.json', nextGraphJson, readPayload.sha256, readPayload.workspaceId, signal))
      .rejects.toThrow(/根会话/)
    await expect(ownerRemote.writeGraph(rootId, '../outside.graph.json', nextGraphJson, undefined, undefined, signal))
      .rejects.toThrow(/超出/)
    await expect(ownerRemote.writeGraph(rootId, 'maps/not-graph.txt', nextGraphJson, undefined, undefined, signal))
      .rejects.toThrow(/\.graph\.json/)

    const outsideDir = await mkdtemp(join(tmpdir(), 'avenlo-graph-outside-'))
    try {
      await writeFile(join(outsideDir, 'leak.graph.json'), graphJson, 'utf8')
      await symlink(outsideDir, join(cwd, 'escape-dir'), process.platform === 'win32' ? 'junction' : 'dir')
      await expect(ownerRemote.writeGraph(rootId, 'escape-dir/leak.graph.json', nextGraphJson, undefined, undefined, signal))
        .rejects.toThrow(/超出/)
    } finally {
      await rm(outsideDir, { recursive: true, force: true })
    }

    await expect(ownerRemote.writeGraph(rootId, 'maps/arch.graph.json', nextGraphJson, undefined, undefined, signal))
      .rejects.toThrow(/目标文件已存在/)
    await expect(ownerRemote.writeGraph(rootId, 'maps/arch.graph.json', nextGraphJson, '0'.repeat(64), readPayload.workspaceId, signal))
      .rejects.toThrow(/expected_hash/)

    const writtenExisting = await ownerRemote.writeGraph(
      rootId,
      'maps/arch.graph.json',
      nextGraphJson,
      readPayload.sha256,
      readPayload.workspaceId,
      signal,
    )
    expect(writtenExisting.filePath).toBe('maps/arch.graph.json')
    expect(writtenExisting.sha256).toBe(createHash('sha256').update(nextGraphJson, 'utf8').digest('hex'))
    expect(await readFile(join(cwd, 'maps/arch.graph.json'), 'utf8')).toBe(nextGraphJson)

    const writtenNew = await ownerRemote.writeGraph(rootId, 'maps/fresh.graph.json', graphJson, undefined, undefined, signal)
    expect(writtenNew.filePath).toBe('maps/fresh.graph.json')
    expect(writtenNew.sha256).toBe(readPayload.sha256)

    // 3 consecutive AI writes arrive in sequence on watchWrites without dropping earlier notifications.
    await childWriteTool?.execute({ path: 'maps/q1.graph.json', json: graphJson })
    await childWriteTool?.execute({ path: 'maps/q2.graph.json', json: graphJson })
    await childWriteTool?.execute({ path: 'maps/q3.graph.json', json: graphJson })
    const q1 = await writeIter.next()
    const q2 = await writeIter.next()
    const q3 = await writeIter.next()
    expect([
      q1.done === false ? q1.value?.filePath : undefined,
      q2.done === false ? q2.value?.filePath : undefined,
      q3.done === false ? q3.value?.filePath : undefined,
    ]).toEqual(['maps/q1.graph.json', 'maps/q2.graph.json', 'maps/q3.graph.json'])

    const isolatedWrite = isolatedEntry.tools.find(tool => tool.name === 'avenlo_graph_write')!
    await isolatedWrite.execute({ path: 'maps/arch.graph.json', json: graphJson })
    expect(await readFile(join(isolatedCwd, 'maps/arch.graph.json'), 'utf8')).toBe(graphJson)
    await childWriteTool?.execute({ path: 'maps/q4.graph.json', json: graphJson })
    await expect(writeIter.next()).resolves.toMatchObject({ value: { filePath: 'maps/q4.graph.json' } })

    const ticket = await ownerRemote.prepareEdit(
      rootId, writtenExisting.filePath, writtenExisting.workspaceId ?? '', writtenExisting.sha256, signal,
    )
    turnEvents = [
      { type: 'turn/start', data: { turn: 1 } },
      {
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: `[[avenlo-graph-edit:${ticket}]]` }] },
      },
    ]
    ownerRemote.update(rootId, { ...sampleSelection(), graph: { ...sampleSelection().graph,
      filePath: writtenNew.filePath, ...(writtenNew.workspaceId === undefined ? {} : { workspaceId: writtenNew.workspaceId }) } }, signal)
    const rootRead = rootEntry.tools.find(tool => tool.name === 'avenlo_graph_read')!
    const rootWrite = rootEntry.tools.find(tool => tool.name === 'avenlo_graph_write')!
    await expect(rootRead.execute({ path: writtenNew.filePath })).rejects.toThrow(/绑定的原图/)
    await expect(rootWrite.execute({ path: writtenNew.filePath, json: graphJson, expected_hash: writtenExisting.sha256 }))
      .rejects.toThrow(/绑定的原图/)
    await expect(rootWrite.execute({ path: writtenExisting.filePath, json: graphJson, expected_hash: '0'.repeat(64) })).rejects.toThrow(/版本/)
    await rootWrite.execute({ path: writtenExisting.filePath, json: graphJson, expected_hash: writtenExisting.sha256 })
    expect(await readFile(join(cwd, writtenExisting.filePath), 'utf8')).toBe(graphJson)
    expect(await readFile(join(cwd, writtenNew.filePath), 'utf8')).toBe(graphJson)

    // Verified avenlo-pet message carrying editMarker authorizes the bound edit, while unverified pet message is ignored.
    const verifiedPetTexts = new Map<string, string>()
    ctx.provide('avenloPetPresence', {
      isVerifiedPetMessage: (sid: string, msgId: string) => verifiedPetTexts.has(`${sid}:${msgId}`),
      verifiedPetTextForMessage: (sid: string, msgId: string) => verifiedPetTexts.get(`${sid}:${msgId}`),
    })
    const petHash = createHash('sha256').update(graphJson).digest('hex')
    const petTicket = await ownerRemote.prepareEdit(
      rootId, writtenExisting.filePath, writtenExisting.workspaceId ?? '', petHash, signal,
    )
    turnEvents = [
      { type: 'turn/start', data: { turn: 2 } },
      {
        type: 'user/message',
        data: {
          id: 'pet-msg-unverified',
          source: { kind: 'avenlo-pet', sessionId: rootId, requestId: 'req-unverified' },
          content: [{ type: 'text', text: `[[avenlo-graph-edit:${petTicket}]]` }],
        },
      },
    ]
    await expect(ownerRemote.currentPreparedEdit(rootEntry.agent, signal)).resolves.toBeUndefined()

    verifiedPetTexts.set(`${rootId}:pet-msg-verified`, `[[avenlo-graph-edit:${petTicket}]]`)
    turnEvents = [
      { type: 'turn/start', data: { turn: 3 } },
      {
        type: 'user/message',
        data: {
          id: 'pet-msg-verified',
          source: { kind: 'avenlo-pet', sessionId: rootId, requestId: 'req-verified' },
          content: [{ type: 'text', text: '[pet wrapper]' }],
        },
      },
    ]
    await expect(ownerRemote.currentPreparedEdit(rootEntry.agent, signal)).resolves.toMatchObject({
      path: writtenExisting.filePath,
      sha256: petHash,
    })
    await expect(rootWrite.execute({
      path: writtenNew.filePath,
      json: nextGraphJson,
      expected_hash: petHash,
    })).rejects.toThrow(/绑定的原图/)
    await rootWrite.execute({
      path: writtenExisting.filePath,
      json: nextGraphJson,
      expected_hash: petHash,
    })
    expect(await readFile(join(cwd, writtenExisting.filePath), 'utf8')).toBe(nextGraphJson)

    watchAbort.abort()
    await fiber.dispose()
  })
})
