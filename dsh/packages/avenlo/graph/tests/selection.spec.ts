import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { assembleContextFor, type Agent } from '@deepseek-ai/dsh-agent'
import PluginState, { type DomainHandle, type DomainOptions, type PluginStateApi } from '@deepseek-ai/dsh-plugin-state'
import { buildSessionHeader, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt, { renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { GRAPH_SELECTION_DOMAIN, GRAPH_SELECTION_MAX_BYTES, GraphSelectionRegistry, normalizeGraphSelection } from '../src/selection.ts'
import type { GraphSelectionState } from '../src/selection-types.ts'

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

function state(nodeCount = 2, edgeCount = 1): GraphSelectionState {
  return {
    graph: { name: 'demo.graph.json', dirty: false, savedToFile: true, nodeCount, edgeCount },
    selection: {
      nodes: [{ id: 'a', label: 'A' }],
      edges: [{ id: 'e1', label: 'A -> B' }],
      nodeCount: 1, edgeCount: 1, truncated: false,
    },
  }
}

const s1 = 'session-1' as SessionId
const s2 = 'session-2' as SessionId

describe('graph selection kernel state', () => {
  it('registers one session-scoped domain per Session', () => {
    const pluginState = new FakePluginState()
    const registry = new GraphSelectionRegistry(pluginState)
    registry.attach(s1)
    registry.attach(s2)
    registry.attach(s1)
    expect(pluginState.registrations).toHaveLength(2)
    expect(pluginState.registrations[0]).toMatchObject({
      domain: GRAPH_SELECTION_DOMAIN, options: { scope: { kind: 'session', id: s1 } },
    })
  })

  it('never projects one Session state into another', () => {
    const registry = new GraphSelectionRegistry(new FakePluginState())
    registry.attach(s1)
    registry.attach(s2)
    registry.set(s1, state())
    expect(registry.current(s1)).toEqual(state())
    expect(registry.current(s2)).toBeNull()
  })

  it('projects a live root graph binding to delegated children while excluding independent roots', async () => {
    const ctx = new Context()
    ctx.provide('sessionProjections', {
      register: async () => ({ stateOf: () => undefined }),
    } as never)
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false })
    await ctx.plugin(PluginState)
    try {
      const registry = new GraphSelectionRegistry(ctx.pluginState)
      registry.attach(s1)
      const summary = state()
      registry.set(s1, { ...summary, graph: { ...summary.graph, filePath: 'maps/root.graph.json', workspaceId: 'a'.repeat(64) } })
      const childPartial: Pick<Session, 'id' | 'header' | 'snapshotEvents'> = {
        id: s2,
        header: buildSessionHeader(s2, { parentSession: s1, origin: 'subagent' }),
        snapshotEvents: () => [],
      }
      const independentPartial: Pick<Session, 'id' | 'header' | 'snapshotEvents'> = {
        id: s2,
        header: buildSessionHeader(s2, { parentSession: s1 }),
        snapshotEvents: () => [],
      }
      const child = childPartial as Session
      const independent = independentPartial as Session
      const project = async (session: Session) => renderContextSnapshot(
        await ctx.systemPrompt.assemble(assembleContextFor({ id: s2, ctx, session } as Agent)),
      )
      expect(await project(child)).toContain('"filePath":"maps/root.graph.json"')
      expect(await project(independent)).toBe('')
      registry.detach(s1)
      expect(await project(child)).toBe('')
    } finally { await ctx.fiber.dispose() }
  })

  it('projects a bound workspace-relative path and discards unbound or unsafe path hints', () => {
    const pluginState = new FakePluginState()
    const registry = new GraphSelectionRegistry(pluginState)
    registry.attach(s1)
    const summary = state()
    const filePath = '.avenlo/graphs/架构.graph.json'
    registry.set(s1, { ...summary, graph: { ...summary.graph, filePath } })
    expect(pluginState.values.get(`${GRAPH_SELECTION_DOMAIN}:${s1}`)).toMatchObject({ graph: { filePath } })
    expect(registry.current(s1)?.graph).toMatchObject({ filePath })
    for (const path of ['/secret.graph.json', 'C:secret.graph.json', '//host/secret.graph.json', '../secret.graph.json',
      'maps/../secret.graph.json', 'maps\\..\\secret.graph.json', 'maps/file.svg', 'file://a.graph.json',
      'maps/file\n.graph.json', `${'a'.repeat(513)}.json`]) {
      expect(normalizeGraphSelection({ ...summary, graph: { ...summary.graph, filePath: path } }).graph).not.toHaveProperty('filePath')
    }
    expect(normalizeGraphSelection({ ...summary, graph: { ...summary.graph, savedToFile: false, filePath } }).graph).not.toHaveProperty('filePath')
  })

  it('preserves the last projection when the bound path puts it over the real domain byte budget', async () => {
    const ctx = new Context()
    ctx.provide('sessionProjections', {
      register: async () => ({ stateOf: () => undefined }),
    } as never)
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false })
    await ctx.plugin(PluginState)
    try {
      const registry = new GraphSelectionRegistry(ctx.pluginState)
      registry.attach(s1)
      const summary = state(19)
      const nodes = Array.from({ length: 19 }, (_, index) => ({ id: `n${index}`, label: '中文'.repeat(100) }))
      const almostFull = { ...summary, selection: { ...summary.selection, nodes, nodeCount: nodes.length } }
      registry.set(s1, almostFull)
      const filePath = `.avenlo/graphs/${'图'.repeat(120)}.graph.json`
      expect(() => registry.set(s1, { ...almostFull, graph: { ...almostFull.graph, filePath } }))
        .toThrow(`exceeds ${GRAPH_SELECTION_MAX_BYTES} bytes`)
      expect(registry.current(s1)).toEqual(almostFull)
    } finally { await ctx.fiber.dispose() }
  })

  it('projects a normalized workspace identity only alongside a valid bound path', () => {
    const summary = state()
    const graph = { ...summary.graph, filePath: 'bound.graph.json', workspaceId: 'A'.repeat(64) }
    expect(normalizeGraphSelection({ ...summary, graph }).graph).toMatchObject({ workspaceId: 'a'.repeat(64) })
    for (const workspaceId of ['', 'a'.repeat(63), 'g'.repeat(64), 123]) {
      expect(normalizeGraphSelection({ ...summary, graph: { ...graph, workspaceId } }).graph).not.toHaveProperty('workspaceId')
    }
    expect(normalizeGraphSelection({ ...summary, graph: { ...graph, savedToFile: false } }).graph).not.toHaveProperty('workspaceId')
    expect(normalizeGraphSelection({ ...summary, graph: { ...graph, filePath: '../bad.json' } }).graph).not.toHaveProperty('workspaceId')
  })

  it('clears and detaches without leaving a value behind', () => {
    const registry = new GraphSelectionRegistry(new FakePluginState())
    registry.attach(s1)
    registry.set(s1, state())
    registry.clear(s1)
    expect(registry.current(s1)).toBeNull()
    registry.set(s1, state())
    registry.detach(s1)
    expect(registry.current(s1)).toBeNull()
    expect(() => registry.set(s1, state())).toThrow(/不在运行|已关闭/)
  })

  it('rejects malformed or inconsistent summaries before writing', () => {
    expect(() => normalizeGraphSelection({ graph: {}, selection: {} })).toThrow()
    expect(() => normalizeGraphSelection({
      ...state(), selection: { ...state().selection, nodeCount: 0 },
    })).toThrow(/超过 selection.nodeCount/)
    expect(() => normalizeGraphSelection({
      ...state(),
      graph: { ...state().graph, nodeCount: 1 },
      selection: { ...state().selection, nodeCount: 2 },
    })).toThrow(/不能超过 graph.nodeCount/)
    expect(() => normalizeGraphSelection({
      ...state(),
      selection: { ...state().selection, truncated: true, nodeCount: 3 },
    })).toThrow(/未截断|超过/)
  })

  it('accepts a truncated summary only when the counts say so', () => {
    const truncated = {
      ...state(),
      selection: { ...state().selection, nodes: [], nodeCount: 2, truncated: true },
    }
    expect(normalizeGraphSelection(truncated).selection).toMatchObject({ nodeCount: 2, truncated: true })
  })

  it('normalizes optional graphType, node description, and certainty while rejecting invalid values', () => {
    const rich = normalizeGraphSelection({
      graph: { ...state().graph, graphType: 'architecture' },
      selection: {
        ...state().selection,
        nodes: [{ id: 'a', label: 'A', description: '  网关鉴权节点  ', certainty: 'inferred' }],
      },
    })
    expect(rich.graph.graphType).toBe('architecture')
    expect(rich.selection.nodes[0]).toEqual({
      id: 'a',
      label: 'A',
      description: '网关鉴权节点',
      certainty: 'inferred',
    })
    expect(() => normalizeGraphSelection({
      ...state(),
      graph: { ...state().graph, graphType: 'invalid' },
    })).toThrow(/graphType/)
    expect(() => normalizeGraphSelection({
      ...state(),
      selection: {
        ...state().selection,
        nodes: [{ id: 'a', label: 'A', certainty: 'maybe' }],
      },
    })).toThrow(/certainty/)
  })

  it('broadcasts lightweight file write events to attached root sessions and clears on detach', async () => {
    const registry = new GraphSelectionRegistry(new FakePluginState())
    expect(registry.recordWrite(s1, { filePath: 'a.graph.json', sha256: 'a'.repeat(64), updatedAt: 100 })).toBe(false)
    registry.attach(s1)

    const controller = new AbortController()
    const iterator = registry.watchWrites(s1, controller.signal)[Symbol.asyncIterator]()
    const initial = await iterator.next()
    expect(initial.value).toBeNull()

    const nextFrame = iterator.next()
    expect(registry.recordWrite(s1, { filePath: 'maps/arch.graph.json', sha256: 'B'.repeat(64), updatedAt: 250 })).toBe(true)
    const delivered = await nextFrame
    if (delivered.done === true || delivered.value === null) throw new Error('Missing initial write event')
    const streamId: unknown = expect.any(String)
    expect(delivered.value).toEqual({
      filePath: 'maps/arch.graph.json',
      sha256: 'b'.repeat(64),
      updatedAt: 250,
      streamId,
      sequence: 1,
    })

    const replay = registry.watchWrites(s1, controller.signal)[Symbol.asyncIterator]()
    expect((await replay.next()).value).toEqual(delivered.value)
    await replay.return?.()

    registry.detach(s1)
    expect(registry.latestWrite(s1)).toBeNull()
    registry.attach(s1)
    expect(registry.recordWrite(s1, { filePath: 'maps/new.graph.json', sha256: 'a'.repeat(64), updatedAt: 251 })).toBe(true)
    const replacement = await iterator.next()
    if (replacement.done === true || replacement.value === null) throw new Error('Missing new stream event')
    expect(replacement.value).toMatchObject({ filePath: 'maps/new.graph.json', sequence: 1 })
    expect(replacement.value.streamId).not.toBe(delivered.value.streamId)
    controller.abort()
  })

  it('queues consecutive file write events in order without losing earlier writes and caps at 32 items', async () => {
    const registry = new GraphSelectionRegistry(new FakePluginState())
    registry.attach(s1)

    // 3 consecutive writes before a slow consumer begins reading must all be delivered in order.
    expect(registry.recordWrite(s1, { filePath: 'one.graph.json', sha256: '1'.repeat(64), updatedAt: 10 })).toBe(true)
    expect(registry.recordWrite(s1, { filePath: 'two.graph.json', sha256: '2'.repeat(64), updatedAt: 20 })).toBe(true)
    expect(registry.recordWrite(s1, { filePath: 'three.graph.json', sha256: '3'.repeat(64), updatedAt: 30 })).toBe(true)
    expect(registry.queuedWrites(s1)).toHaveLength(3)

    const controller = new AbortController()
    const iterator = registry.watchWrites(s1, controller.signal)[Symbol.asyncIterator]()
    const received: Array<string> = []
    for (let i = 0; i < 3; i += 1) {
      const frame = await iterator.next()
      if (frame.done !== true && frame.value !== null) {
        received.push(frame.value.filePath)
      }
    }
    expect(received).toEqual(['one.graph.json', 'two.graph.json', 'three.graph.json'])
    controller.abort()

    // Overflow past 32 items drops the oldest entries and records the drop count (3 earlier + 35 new -> 6 dropped).
    for (let index = 1; index <= 35; index += 1) {
      const suffix = String(index).padStart(2, '0')
      registry.recordWrite(s1, {
        filePath: `burst-${suffix}.graph.json`,
        sha256: `${index.toString(16).padStart(2, '0')}${'a'.repeat(62)}`,
        updatedAt: 100 + index,
      })
    }
    expect(registry.queuedWrites(s1)).toHaveLength(32)
    expect(registry.droppedWriteCount(s1)).toBe(6)
    expect(registry.queuedWrites(s1)[0]?.filePath).toBe('burst-04.graph.json')
    expect(registry.queuedWrites(s1)[31]?.filePath).toBe('burst-35.graph.json')

    const overflowController = new AbortController()
    const overflowIter = registry.watchWrites(s1, overflowController.signal)[Symbol.asyncIterator]()
    const drained: Array<string> = []
    for (let i = 0; i < 32; i += 1) {
      const frame = await overflowIter.next()
      if (frame.done !== true && frame.value !== null) {
        drained.push(frame.value.filePath)
      }
    }
    expect(drained[0]).toBe('burst-04.graph.json')
    expect(drained[31]).toBe('burst-35.graph.json')
    overflowController.abort()
  })
})
