import { describe, expect, it } from 'vitest'
import type { AnyGraphNode, GraphEdge } from '../src/client/graph.ts'
import { MAX_SELECTION_ITEMS, buildSelectionState, selectionStateKey } from '../src/client/selection-state.ts'

function node(id: string, label: string, selected: boolean): AnyGraphNode {
  return { id, type: 'graph', position: { x: 0, y: 0 }, selected, data: { label } }
}

function edge(id: string, source: string, target: string, label: string, selected: boolean): GraphEdge {
  return { id, source, target, label, selected, data: {} }
}

describe('graph selection summary', () => {
  it('keeps workspace identity only together with a valid bound workspace path', () => {
    const input = { name: 'g', dirty: false, savedToFile: true, nodes: [], edges: [], workspaceId: 'a'.repeat(64) }
    expect(buildSelectionState({ ...input, filePath: 'g.graph.json' }).graph).toHaveProperty('workspaceId', input.workspaceId)
    expect(buildSelectionState(input).graph).not.toHaveProperty('workspaceId')
    expect(buildSelectionState({ ...input, filePath: 'g.graph.json', workspaceId: 'invalid' }).graph).not.toHaveProperty('workspaceId')
    expect(buildSelectionState({ ...input, filePath: '../g.graph.json' }).graph).not.toHaveProperty('workspaceId')
  })

  it('keeps graph identity separate from the selection', () => {
    const state = buildSelectionState({
      name: 'demo.graph.json', dirty: true, savedToFile: false,
      nodes: [node('a', 'A', true), node('b', 'B', false)],
      edges: [edge('e1', 'a', 'b', 'A -> B', true)],
    })
    expect(state).toEqual({
      graph: { name: 'demo.graph.json', dirty: true, savedToFile: false, nodeCount: 2, edgeCount: 1 },
      selection: { nodes: [{ id: 'a', label: 'A' }], edges: [{ id: 'e1', label: 'A -> B' }], nodeCount: 1, edgeCount: 1, truncated: false },
    })
  })

  it('projects only a safe workspace file identity and includes it in the selection key', () => {
    const input = { name: 'same.graph.json', dirty: true, savedToFile: true, nodes: [], edges: [] }
    const first = buildSelectionState({ ...input, filePath: 'maps/same.graph.json' })
    expect(first.graph).toHaveProperty('filePath', 'maps/same.graph.json')
    expect(selectionStateKey(first)).not.toBe(selectionStateKey(buildSelectionState({ ...input, filePath: 'other/same.graph.json' })))
    for (const filePath of ['../maps/same.graph.json', 'C:/maps/same.json', 'maps\\same.json', '/maps/same.json']) {
      expect(buildSelectionState({ ...input, filePath }).graph).not.toHaveProperty('filePath')
    }
    expect(buildSelectionState({ ...input, filePath: 'maps/same.graph.json', savedToFile: false }).graph).not.toHaveProperty('filePath')
  })

  it('uses stable fallbacks for empty labels', () => {
    const frame: AnyGraphNode = { id: 'f-1', type: 'frame', position: { x: 0, y: 0 }, selected: true, data: { label: '', color: 'violet', carry: false } }
    const state = buildSelectionState({ name: '', dirty: false, savedToFile: true, nodes: [frame], edges: [edge('e1', 'f-1', 'f-1', '', true)] })
    expect(state.graph.name).toBe('graph')
    expect(state.selection.nodes[0]).toEqual({ id: 'f-1', label: 'frame' })
    expect(state.selection.edges[0]).toEqual({ id: 'e1', label: 'e1' })
  })

  it('marks a large selection as truncated instead of silently dropping it', () => {
    const nodes = Array.from({ length: MAX_SELECTION_ITEMS + 5 }, (_, index) => node(`n-${index}`, `N${index}`, true))
    const state = buildSelectionState({ name: 'big', dirty: false, savedToFile: true, nodes, edges: [] })
    expect(state.selection.nodes).toHaveLength(MAX_SELECTION_ITEMS)
    expect(state.selection.nodeCount).toBe(MAX_SELECTION_ITEMS + 5)
    expect(state.selection.truncated).toBe(true)
  })

  it('keeps a large-label selection under the Host byte budget', () => {
    const label = 'x'.repeat(180)
    const nodes = Array.from({ length: 100 }, (_, index) => node(`n-${index}`, label, true))
    const state = buildSelectionState({ name: 'big', dirty: false, savedToFile: true, nodes, edges: [] })
    expect(new TextEncoder().encode(JSON.stringify(state)).length).toBeLessThanOrEqual(12 * 1024)
    expect(state.selection.truncated).toBe(true)
    expect(state.selection.nodeCount).toBe(100)
    expect(state.selection.nodes.length).toBeLessThan(100)
  })

  it('keeps the same key when only unselected geometry changes', () => {
    const first = buildSelectionState({ name: 'g', dirty: false, savedToFile: true, nodes: [node('a', 'A', true), node('b', 'B', false)], edges: [] })
    const second = buildSelectionState({ name: 'g', dirty: false, savedToFile: true, nodes: [node('a', 'A', true), { ...node('b', 'B', false), position: { x: 50, y: 80 } }], edges: [] })
    expect(selectionStateKey(first)).toBe(selectionStateKey(second))
  })

  it('attaches truncated description, certainty, and graphType within the 12 KiB budget', () => {
    const richNode: AnyGraphNode = {
      id: 'n-rich',
      type: 'graph',
      position: { x: 0, y: 0 },
      selected: true,
      data: {
        label: '网关节点',
        description: `  ${'鉴权与流控说明 '.repeat(30)}  `,
        certainty: 'uncertain',
      },
    }
    const state = buildSelectionState({
      name: 'arch.graph.json',
      graphType: 'architecture',
      dirty: false,
      savedToFile: true,
      nodes: [richNode],
      edges: [],
    })
    expect(state.graph.graphType).toBe('architecture')
    expect(state.selection.nodes[0]?.certainty).toBe('uncertain')
    expect(state.selection.nodes[0]?.description?.length).toBeLessThanOrEqual(160)
    expect(new TextEncoder().encode(JSON.stringify(state)).length).toBeLessThanOrEqual(12 * 1024)
  })

  it('projects graph.parentGraph, graph.parentNodeId, and selected node/frame childGraph within budget', () => {
    const cardWithChild: AnyGraphNode = {
      id: 'n-containerd',
      type: 'graph',
      position: { x: 0, y: 0 },
      selected: true,
      data: {
        label: 'Containerd',
        childGraph: '.avenlo/graphs/containerd.graph.json',
      },
    }
    const frameWithChild: AnyGraphNode = {
      id: 'f-net',
      type: 'frame',
      position: { x: 200, y: 0 },
      selected: true,
      data: {
        label: '网络层',
        color: 'sky',
        carry: true,
        childGraph: '.avenlo/graphs/network.graph.json',
      },
    }
    const state = buildSelectionState({
      name: 'Containerd 内部原理',
      graphType: 'architecture',
      dirty: false,
      savedToFile: true,
      filePath: '.avenlo/graphs/containerd.graph.json',
      workspaceId: 'b'.repeat(64),
      parentGraph: '.avenlo/graphs/docker.graph.json',
      parentNodeId: 'n-runtime-root',
      nodes: [cardWithChild, frameWithChild],
      edges: [],
    })
    expect(state.graph).toMatchObject({
      filePath: '.avenlo/graphs/containerd.graph.json',
      parentGraph: '.avenlo/graphs/docker.graph.json',
      parentNodeId: 'n-runtime-root',
    })
    expect(state.selection.nodes).toEqual([
      { id: 'n-containerd', label: 'Containerd', childGraph: '.avenlo/graphs/containerd.graph.json' },
      { id: 'f-net', label: '网络层', childGraph: '.avenlo/graphs/network.graph.json' },
    ])
    expect(new TextEncoder().encode(JSON.stringify(state)).length).toBeLessThanOrEqual(10_000)
  })
})
