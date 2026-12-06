import { describe, expect, it } from 'vitest'
import type { AnyGraphNode, GraphEdge } from '../src/client/graph.ts'
import { describeSelection } from '../src/client/selection.ts'

const labels = { none: 'NONE', nodes: 'NODES ', edges: 'EDGES ' }

function node(id: string, label: string, selected: boolean): AnyGraphNode {
  return { id, type: 'graph', position: { x: 0, y: 0 }, selected, data: { label } }
}

function edge(id: string, label: string, selected: boolean): GraphEdge {
  return { id, source: 'a', target: 'b', label, selected, data: {} }
}

describe('graph selection context', () => {
  it('describes no selection', () => {
    expect(describeSelection([node('a', 'A', false)], [edge('e', 'E', false)], labels)).toBe('NONE')
  })

  it('lists selected nodes and edges with ids and labels', () => {
    expect(describeSelection(
      [node('a', 'A', true), node('b', 'B', false), node('c', 'C', true)],
      [edge('e1', 'E1', true), edge('e2', 'E2', false)],
      labels,
    )).toBe('NODES a (A), c (C); EDGES e1 (E1)')
  })

  it('omits an empty edge section', () => {
    expect(describeSelection([node('a', 'A', true)], [], labels)).toBe('NODES a (A)')
  })

  it('falls back to the node kind when a frame label is empty', () => {
    const frame: AnyGraphNode = { id: 'f-1', type: 'frame', position: { x: 0, y: 0 }, selected: true, data: { label: '', color: 'violet', carry: false } }
    expect(describeSelection([frame], [], labels)).toBe('NODES f-1 (frame)')
  })
})
