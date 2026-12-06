import { describe, expect, it } from 'vitest'
import type { AnyGraphNode, GraphEdge, GraphFrameNode, GraphNode } from '../src/client/graph.ts'
import { layoutGraph } from '../src/client/layout.ts'

const makeNode = (id: string): GraphNode => ({
  id,
  type: 'graph',
  position: { x: 0, y: 0 },
  data: { label: id },
})

const makeEdge = (source: string, target: string, id = `${source}->${target}`): GraphEdge => ({
  id,
  source,
  target,
})

const positionOf = (nodes: readonly AnyGraphNode[], id: string): { x: number; y: number } => {
  const found = nodes.find(node => node.id === id)
  if (found === undefined) throw new Error(`missing node: ${id}`)
  return found.position
}

describe('layoutGraph', () => {
  it('places a chain in increasing columns', () => {
    const result = layoutGraph(
      [makeNode('a'), makeNode('b'), makeNode('c')],
      [makeEdge('a', 'b'), makeEdge('b', 'c')],
    )

    expect(result.map(node => node.position)).toEqual([
      { x: 0, y: 0 },
      { x: 540, y: 0 },
      { x: 1080, y: 0 },
    ])
  })

  it('places a fork and merge by deepest predecessor', () => {
    const result = layoutGraph(
      [makeNode('root'), makeNode('left'), makeNode('right'), makeNode('merge')],
      [
        makeEdge('root', 'left'),
        makeEdge('root', 'right'),
        makeEdge('left', 'merge'),
        makeEdge('right', 'merge'),
      ],
    )

    expect(positionOf(result, 'root')).toEqual({ x: 0, y: 158 })
    expect(positionOf(result, 'left')).toEqual({ x: 540, y: 0 })
    expect(positionOf(result, 'right')).toEqual({ x: 540, y: 316 })
    expect(positionOf(result, 'merge')).toEqual({ x: 1080, y: 158 })
  })

  it('terminates on a cycle', () => {
    const nodes = [makeNode('a'), makeNode('b'), makeNode('c')]
    const edges = [makeEdge('a', 'b'), makeEdge('b', 'c'), makeEdge('c', 'a')]

    const result = layoutGraph(nodes, edges)

    expect(result).toHaveLength(3)
    for (const node of result) {
      expect(Number.isFinite(node.position.x)).toBe(true)
      expect(Number.isFinite(node.position.y)).toBe(true)
    }
    expect(layoutGraph(nodes, edges)).toEqual(result)
  })

  it('stacks isolated nodes in first-appearance order', () => {
    const result = layoutGraph([makeNode('first'), makeNode('second'), makeNode('third')], [])

    expect(result.map(node => node.id)).toEqual(['first', 'second', 'third'])
    expect(result.map(node => node.position.x)).toEqual([0, 0, 0])
    expect(result.map(node => node.position.y)).toEqual([0, 316, 632])
  })

  it('ignores edges with missing endpoints', () => {
    const nodes = [makeNode('a'), makeNode('b')]
    const edges = [
      makeEdge('ghost', 'a'),
      makeEdge('b', 'ghost'),
      makeEdge('ghost', 'ghost'),
    ]

    expect(layoutGraph(nodes, edges)).toEqual(layoutGraph(nodes, []))
  })

  it('treats duplicate edges once', () => {
    const result = layoutGraph(
      [makeNode('a'), makeNode('b')],
      [makeEdge('a', 'b', 'first'), makeEdge('a', 'b', 'second')],
    )

    expect(result.map(node => node.position.x)).toEqual([0, 540])
  })

  it('does not modify inputs and preserves other node fields', () => {
    const nodes: GraphNode[] = [
      {
        id: 'a',
        type: 'graph',
        position: { x: 5, y: 6 },
        data: { label: 'A', description: 'first' },
        selectable: false,
      },
      makeNode('b'),
    ]
    const edges = [makeEdge('a', 'b')]
    const nodesBefore = structuredClone(nodes)
    const edgesBefore = structuredClone(edges)

    const result = layoutGraph(nodes, edges)

    expect(nodes).toEqual(nodesBefore)
    expect(edges).toEqual(edgesBefore)
    expect(result).not.toBe(nodes)
    expect(result.find(node => node.id === 'a')).not.toBe(nodes.find(node => node.id === 'a'))
    expect(positionOf(result, 'a')).not.toBe(positionOf(nodes, 'a'))
    expect(result.find(node => node.id === 'a')?.data).toEqual({ label: 'A', description: 'first' })
    expect(result.find(node => node.id === 'a')?.selectable).toBe(false)
  })

  it('is stable and idempotent', () => {
    const nodes = [makeNode('a'), makeNode('b'), makeNode('c'), makeNode('d')]
    const edges = [
      makeEdge('a', 'b'),
      makeEdge('a', 'c'),
      makeEdge('b', 'd'),
      makeEdge('c', 'd'),
    ]

    const first = layoutGraph(nodes, edges)
    const second = layoutGraph(nodes, edges)

    expect(second).toEqual(first)
    expect(layoutGraph(first, edges)).toEqual(first)
  })

  it('honors custom gaps', () => {
    const result = layoutGraph(
      [makeNode('a'), makeNode('b')],
      [makeEdge('a', 'b')],
      { columnGap: 40, rowGap: 20 },
    )

    expect(result.map(node => node.position)).toEqual([
      { x: 0, y: 0 },
      { x: 560, y: 0 },
    ])
  })

  it('accumulates measured card heights within a column to prevent tall-card overlap', () => {
    const tall: GraphNode = { ...makeNode('tall'), measured: { width: 520, height: 480 } }
    const below: GraphNode = { ...makeNode('below'), measured: { width: 520, height: 200 } }
    const result = layoutGraph([tall, below], [])

    const tallPos = positionOf(result, 'tall')
    const belowPos = positionOf(result, 'below')
    expect(tallPos).toEqual({ x: 0, y: 0 })
    expect(belowPos.y).toBeGreaterThanOrEqual(tallPos.y + 480 + 96)
  })

  it('breaks directed feedback arcs in natural forward order and updates Frame bounds around member nodes', () => {
    const frame: GraphFrameNode = {
      id: 'f-loop',
      type: 'frame',
      position: { x: -20, y: -20 },
      width: 800,
      height: 500,
      data: { label: '重试阶段', color: 'green', carry: true },
    }
    const start: GraphNode = { ...makeNode('start'), position: { x: -800, y: 0 } }
    const stepA: GraphNode = { ...makeNode('a'), position: { x: 40, y: 40 } }
    const stepB: GraphNode = { ...makeNode('b'), position: { x: 120, y: 40 } }
    const edges = [
      makeEdge('start', 'a'),
      makeEdge('a', 'b'),
      makeEdge('b', 'a'), // feedback back-edge
    ]

    const result = layoutGraph([frame, start, stepA, stepB], edges)
    expect(positionOf(result, 'start').x).toBeLessThan(positionOf(result, 'a').x)
    expect(positionOf(result, 'a').x).toBeLessThan(positionOf(result, 'b').x)

    const updatedFrame = result.find((n): n is GraphFrameNode => n.id === 'f-loop')!
    const posA = positionOf(result, 'a')
    const posB = positionOf(result, 'b')
    expect(updatedFrame.position.x).toBeLessThanOrEqual(posA.x)
    expect(updatedFrame.position.x + (updatedFrame.width ?? 0)).toBeGreaterThanOrEqual(posB.x + 520)
  })
})
