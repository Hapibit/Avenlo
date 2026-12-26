import { describe, expect, it } from 'vitest'
import type { AlignMode } from '../src/client/arrange.ts'
import { alignNodes, distributeNodes } from '../src/client/arrange.ts'
import type { AnyGraphNode, GraphFrameNode, GraphNode } from '../src/client/graph.ts'

const card = (
  id: string,
  x: number,
  y: number,
  size?: { width?: number; height?: number; measured?: { width?: number; height?: number } },
): GraphNode => ({
  id,
  type: 'graph',
  position: { x, y },
  data: { label: id },
  ...(size?.width === undefined ? {} : { width: size.width }),
  ...(size?.height === undefined ? {} : { height: size.height }),
  ...(size?.measured === undefined ? {} : { measured: size.measured }),
})

const box = (
  id: string,
  x: number,
  y: number,
  width: number,
  height: number,
  measured?: { width?: number; height?: number },
): GraphFrameNode => ({
  id,
  type: 'frame',
  position: { x, y },
  width,
  height,
  data: { label: id, color: 'gray', carry: false },
  ...(measured === undefined ? {} : { measured }),
})

const positionOf = (nodes: AnyGraphNode[], id: string): { x: number; y: number } => {
  const found = nodes.find(node => node.id === id)
  if (found === undefined) throw new Error(`missing node: ${id}`)
  return found.position
}

describe('alignNodes', () => {
  it('aligns left edges on the leftmost edge', () => {
    const nodes = [
      card('a', 100, 10, { measured: { width: 80, height: 40 } }),
      card('b', 20, 50, { width: 200, height: 60 }),
      box('frame', 50, 80, 120, 90),
    ]

    const result = alignNodes(nodes, 'left')

    expect(result.map(node => node.position.x)).toEqual([20, 20, 20])
    expect(result.map(node => node.position.y)).toEqual([10, 50, 80])
    expect(result.map(node => node.id)).toEqual(['a', 'b', 'frame'])
  })

  it('aligns right edges on the rightmost edge', () => {
    const nodes = [
      card('a', 0, 0, { measured: { width: 100, height: 50 } }),
      card('b', 40, 60, { width: 200, height: 40 }),
      box('frame', 10, 120, 50, 30),
    ]

    const result = alignNodes(nodes, 'right')

    expect(positionOf(result, 'a').x).toBe(140)
    expect(positionOf(result, 'b').x).toBe(40)
    expect(positionOf(result, 'frame').x).toBe(190)
    expect(result.map(node => node.position.y)).toEqual([0, 60, 120])
  })

  it('aligns top edges on the topmost edge', () => {
    const nodes = [
      card('a', 0, 30, { width: 60, height: 20 }),
      card('b', 90, 5, { width: 60, height: 80 }),
      box('frame', 40, 60, 50, 50),
    ]

    const result = alignNodes(nodes, 'top')

    expect(result.map(node => node.position.y)).toEqual([5, 5, 5])
    expect(result.map(node => node.position.x)).toEqual([0, 90, 40])
  })

  it('aligns bottom edges on the lowest edge', () => {
    const nodes = [
      card('a', 0, 30, { width: 60, height: 40 }),
      card('b', 90, 5, { width: 60, height: 100 }),
      box('frame', 40, 20, 50, 30),
    ]

    const result = alignNodes(nodes, 'bottom')

    expect(positionOf(result, 'a').y).toBe(65)
    expect(positionOf(result, 'b').y).toBe(5)
    expect(positionOf(result, 'frame').y).toBe(75)
    expect(result.map(node => node.position.x)).toEqual([0, 90, 40])
  })

  it('aligns horizontal centres on the bounding box centre', () => {
    const nodes = [
      card('a', 0, 0, { width: 100, height: 40 }),
      card('b', 100, 60, { width: 100, height: 40 }),
      box('frame', 40, 120, 20, 40),
    ]

    const result = alignNodes(nodes, 'centerX')

    expect(positionOf(result, 'a').x).toBe(50)
    expect(positionOf(result, 'b').x).toBe(50)
    expect(positionOf(result, 'frame').x).toBe(90)
  })

  it('aligns vertical centres on the bounding box centre', () => {
    const nodes = [
      card('a', 0, 0, { width: 40, height: 100 }),
      card('b', 60, 100, { width: 40, height: 100 }),
      box('frame', 120, 40, 40, 20),
    ]

    const result = alignNodes(nodes, 'centerY')

    expect(positionOf(result, 'a').y).toBe(50)
    expect(positionOf(result, 'b').y).toBe(50)
    expect(positionOf(result, 'frame').y).toBe(90)
  })

  it('falls back to the 520×160 footprint before a node is measured', () => {
    const bare = card('bare', 0, 0)
    const measured = card('measured', 0, 0, { measured: { width: 100, height: 40 } })

    const right = alignNodes([bare, measured], 'right')
    expect(positionOf(right, 'bare')).toEqual({ x: 0, y: 0 })
    expect(positionOf(right, 'measured')).toEqual({ x: 420, y: 0 })

    const bottom = alignNodes([bare, measured], 'bottom')
    expect(positionOf(bottom, 'bare')).toEqual({ x: 0, y: 0 })
    expect(positionOf(bottom, 'measured')).toEqual({ x: 0, y: 120 })
  })
})

describe('distributeNodes', () => {
  it('spreads centres evenly along x, keeping the outer centres fixed', () => {
    const nodes = [
      card('a', 0, 0, { width: 100, height: 40 }),
      card('b', 400, 10, { width: 200, height: 40 }),
      card('c', 100, 20, { width: 40, height: 40 }),
    ]

    const result = distributeNodes(nodes, 'horizontal')

    expect(result.map(node => node.position.x)).toEqual([0, 400, 255])
    expect(result.map(node => node.position.y)).toEqual([0, 10, 20])
    expect(result.map(node => node.id)).toEqual(['a', 'b', 'c'])
  })

  it('spreads centres evenly along y, keeping the outer centres fixed', () => {
    const nodes = [
      card('a', 0, 0, { width: 40, height: 100 }),
      card('b', 10, 400, { width: 40, height: 200 }),
      card('c', 20, 100, { width: 40, height: 40 }),
    ]

    const result = distributeNodes(nodes, 'vertical')

    expect(result.map(node => node.position.y)).toEqual([0, 400, 255])
    expect(result.map(node => node.position.x)).toEqual([0, 10, 20])
    expect(result.map(node => node.id)).toEqual(['a', 'b', 'c'])
  })

  it('sorts by centre before spacing, not by input order', () => {
    const nodes = [
      card('far', 900, 0, { width: 100, height: 40 }),
      card('near', 0, 0, { width: 100, height: 40 }),
      card('middle', 300, 0, { width: 100, height: 40 }),
    ]

    const result = distributeNodes(nodes, 'horizontal')

    expect(positionOf(result, 'near').x).toBe(0)
    expect(positionOf(result, 'middle').x).toBe(450)
    expect(positionOf(result, 'far').x).toBe(900)
  })
})

describe('arrange guards', () => {
  it('returns the input array unchanged for fewer than two nodes', () => {
    const single = [card('only', 10, 20)]
    const singleBefore = structuredClone(single)
    expect(alignNodes(single, 'left')).toBe(single)
    expect(distributeNodes(single, 'vertical')).toBe(single)
    expect(single).toEqual(singleBefore)

    const empty: AnyGraphNode[] = []
    expect(alignNodes(empty, 'top')).toBe(empty)
    expect(distributeNodes(empty, 'horizontal')).toBe(empty)
  })

  it('does not modify the input nodes', () => {
    const modes: AlignMode[] = ['left', 'right', 'top', 'bottom', 'centerX', 'centerY']
    const nodes: AnyGraphNode[] = [
      card('a', 0, 0, { measured: { width: 100, height: 60 } }),
      card('b', 300, 120, { width: 60, height: 40 }),
      box('frame', 50, 40, 200, 150),
    ]
    const before = structuredClone(nodes)

    for (const mode of modes) {
      const result = alignNodes(nodes, mode)
      expect(nodes).toEqual(before)
      expect(result).not.toBe(nodes)
      expect(result.find(node => node.id === 'a')).not.toBe(nodes.find(node => node.id === 'a'))
      expect(positionOf(result, 'a')).not.toBe(positionOf(nodes, 'a'))
    }

    const distributed = distributeNodes(nodes, 'horizontal')
    expect(nodes).toEqual(before)
    expect(distributed).not.toBe(nodes)
    expect(distributed.find(node => node.id === 'b')).not.toBe(nodes.find(node => node.id === 'b'))
    expect(positionOf(distributed, 'b')).not.toBe(positionOf(nodes, 'b'))
  })

  it('treats frames as ordinary nodes, preferring measured sizes', () => {
    const frame = box('frame', 0, 0, 50, 30, { width: 100, height: 20 })
    const other = card('a', 400, 80, { width: 100, height: 60 })

    const right = alignNodes([frame, other], 'right')
    expect(positionOf(right, 'frame').x).toBe(400)
    expect(positionOf(right, 'a').x).toBe(400)
    expect(positionOf(right, 'frame').y).toBe(0)

    const distributed = distributeNodes(
      [frame, other, card('b', 200, 0, { width: 40, height: 40 })],
      'horizontal',
    )
    expect(positionOf(distributed, 'frame')).toEqual({ x: 0, y: 0 })
    expect(positionOf(distributed, 'b').x).toBe(230)
    expect(positionOf(distributed, 'a').x).toBe(400)
  })
})
