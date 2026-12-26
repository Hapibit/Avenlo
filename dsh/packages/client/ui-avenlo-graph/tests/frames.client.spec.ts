import { describe, expect, it } from 'vitest'
import type { GraphEdge, GraphFrameNode, GraphNode } from '../src/client/graph.ts'
import {
  applyCollapsedFrameEdges,
  applyCollapsedFrameNodes,
  COLLAPSED_FRAME_HEIGHT,
  computeCollapsedFrameStructure,
  frameContains,
  frameMembers,
  frameRect,
  hasSameCollapsedGeometry,
  hasSameCollapsedMembershipTopology,
  nodeCenter,
  projectCollapsedFrames,
  sameCollapsedFrameStructure,
} from '../src/client/frames.ts'

const card = (
  id: string,
  x: number,
  y: number,
  measured?: { width?: number; height?: number },
): GraphNode => ({
  id,
  type: 'graph',
  position: { x, y },
  data: { label: id },
  ...(measured === undefined ? {} : { measured }),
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

const rect = (x: number, y: number, width: number, height: number) => ({ x, y, width, height })

describe('frameRect', () => {
  it('prefers the measured size over the stored width and height', () => {
    expect(frameRect(box('f', 10, 20, 360, 240, { width: 500, height: 300 })))
      .toEqual({ x: 10, y: 20, width: 500, height: 300 })
  })

  it('falls back to the stored size, then to zero when neither exists', () => {
    expect(frameRect(box('f', 10, 20, 360, 240)))
      .toEqual({ x: 10, y: 20, width: 360, height: 240 })
    expect(frameRect(box('f', 10, 20, 360, 240, { height: 300 })))
      .toEqual({ x: 10, y: 20, width: 360, height: 300 })
    const bare: GraphFrameNode = {
      id: 'bare',
      type: 'frame',
      position: { x: 5, y: 6 },
      data: { label: 'bare', color: 'gray', carry: false },
    }
    expect(frameRect(bare)).toEqual({ x: 5, y: 6, width: 0, height: 0 })
  })
})

describe('nodeCenter', () => {
  it('uses measured dimensions once React Flow has them', () => {
    expect(nodeCenter(card('n', 100, 50, { width: 200, height: 100 }))).toEqual({ x: 200, y: 100 })
    expect(nodeCenter(card('n', 100, 50, { width: 200 }))).toEqual({ x: 200, y: 130 })
  })

  it('assumes the 520×160 card footprint before measuring', () => {
    expect(nodeCenter(card('n', 40, 40))).toEqual({ x: 300, y: 120 })
  })
})

describe('frameContains', () => {
  it('accepts a rectangle fully inside and strictly smaller', () => {
    expect(frameContains(rect(0, 0, 400, 300), rect(50, 50, 100, 100))).toBe(true)
  })

  it('rejects a smaller rectangle sticking out on any side', () => {
    const outer = rect(0, 0, 400, 300)
    expect(frameContains(outer, rect(-10, 50, 100, 100))).toBe(false)
    expect(frameContains(outer, rect(50, -10, 100, 100))).toBe(false)
    expect(frameContains(outer, rect(350, 50, 100, 100))).toBe(false)
    expect(frameContains(outer, rect(50, 250, 100, 100))).toBe(false)
  })

  it('rejects equal-size and reverse containment', () => {
    expect(frameContains(rect(0, 0, 200, 200), rect(0, 0, 200, 200))).toBe(false)
    expect(frameContains(rect(0, 0, 200, 200), rect(100, 100, 200, 200))).toBe(false)
    expect(frameContains(rect(50, 50, 100, 100), rect(0, 0, 400, 300))).toBe(false)
  })
})

describe('frameMembers', () => {
  it('owns ordinary nodes by centre, including centres exactly on the edge', () => {
    const frame = box('f', 0, 0, 360, 240)
    const inside = card('inside', 100, 100, { width: 100, height: 50 })
    const edgeRight = card('edge-right', 310, 50, { width: 100, height: 100 })
    const edgeBottom = card('edge-bottom', 50, 190, { width: 100, height: 100 })
    const left = card('left', -200, 100, { width: 100, height: 50 })
    const right = card('right', 400, 100, { width: 100, height: 50 })
    const above = card('above', 100, -200, { width: 100, height: 50 })
    const below = card('below', 100, 300, { width: 100, height: 50 })
    expect(frameMembers(frame, [inside, edgeRight, edgeBottom, left, right, above, below]).map(node => node.id))
      .toEqual(['inside', 'edge-right', 'edge-bottom'])
  })

  it('owns a frame only when it is fully inside and smaller, and never owns itself', () => {
    const outer = box('outer', 0, 0, 400, 300)
    const inner = box('inner', 50, 50, 100, 100)
    expect(frameMembers(outer, [outer, inner]).map(node => node.id)).toEqual(['inner'])
    expect(frameMembers(inner, [outer, inner])).toEqual([])
    expect(frameMembers(outer, [outer])).toEqual([])
  })

  it('keeps overlapping frames out of each other and shares their overlap nodes', () => {
    const a = box('a', 0, 0, 300, 200)
    const b = box('b', 200, 100, 200, 100)
    const shared = card('shared', 250, 120, { width: 40, height: 40 })
    expect(frameMembers(a, [a, b, shared]).map(node => node.id)).toEqual(['shared'])
    expect(frameMembers(b, [a, b, shared]).map(node => node.id)).toEqual(['shared'])
  })

  it('hides member nodes and attached edges when a frame is collapsed and restores them on expand', () => {
    const collapsedFrame: GraphFrameNode = {
      ...box('f1', 0, 0, 500, 320, { width: 500, height: COLLAPSED_FRAME_HEIGHT }),
      data: { label: '核心层', color: 'violet', carry: true, collapsed: true },
    }
    const insideCard = card('inside', 40, 60, { width: 200, height: 100 })
    const outsideCard = card('outside', 700, 60, { width: 200, height: 100 })
    const edges: GraphEdge[] = [
      { id: 'e-in-out', source: 'inside', target: 'outside' },
      { id: 'e-out-self', source: 'outside', target: 'outside' },
    ]

    // Even when DOM measured height shrank to 44px, frameRect preserves stored 500x320 bounds while collapsed.
    expect(frameRect(collapsedFrame)).toEqual({ x: 0, y: 0, width: 500, height: 320 })

    const projected = projectCollapsedFrames([collapsedFrame, insideCard, outsideCard], edges)
    expect(projected.hiddenNodeIds.has('inside')).toBe(true)
    expect(projected.hiddenNodeIds.has('outside')).toBe(false)
    expect(projected.nodes.find(n => n.id === 'inside')?.hidden).toBe(true)
    expect(projected.nodes.find(n => n.id === 'outside')?.hidden).toBeUndefined()
    expect(projected.nodes.find(n => n.id === 'f1')).toMatchObject({
      height: COLLAPSED_FRAME_HEIGHT,
      data: { hiddenCount: 1 },
    })
    expect(projected.edges.find(e => e.id === 'e-in-out')?.hidden).toBe(true)
    expect(projected.edges.find(e => e.id === 'e-out-self')?.hidden).toBeUndefined()

    const expandedFrame: GraphFrameNode = {
      ...collapsedFrame,
      measured: { width: 500, height: 320 },
      data: { ...collapsedFrame.data, collapsed: false },
    }
    const restored = projectCollapsedFrames([expandedFrame, insideCard, outsideCard], edges)
    expect(restored.hiddenNodeIds.size).toBe(0)
    expect(restored.nodes.find(n => n.id === 'inside')?.hidden).toBeUndefined()
    expect(restored.edges.find(e => e.id === 'e-in-out')?.hidden).toBeUndefined()
  })

  it('overrides stale measured.height (320px) to COLLAPSED_FRAME_HEIGHT (44px) for collapsed frames', () => {
    const staleCollapsedFrame: GraphFrameNode = {
      ...box('f-stale', 0, 0, 500, 320, { width: 500, height: 320 }),
      data: { label: 'Collapsed Layer', color: 'violet', carry: true, collapsed: true },
    }
    const projected = projectCollapsedFrames([staleCollapsedFrame], [])
    const projectedFrame = projected.nodes.find(node => node.id === 'f-stale')
    expect(projectedFrame?.height).toBe(COLLAPSED_FRAME_HEIGHT)
    expect(projectedFrame?.measured).toEqual({ width: 500, height: COLLAPSED_FRAME_HEIGHT })
  })

  it('memoizes collapsed structure equality, drag topology checks, and edge array identity', () => {
    const collapsedFrame: GraphFrameNode = {
      ...box('f1', 0, 0, 400, 260, { width: 400, height: COLLAPSED_FRAME_HEIGHT }),
      data: { label: 'Layer', color: 'violet', carry: true, collapsed: true },
    }
    const inside = card('inside', 40, 60, { width: 120, height: 80 })
    const outside = card('outside', 600, 60, { width: 120, height: 80 })
    const baseNodes = [collapsedFrame, inside, outside]
    const baseEdges: GraphEdge[] = [
      { id: 'e-in', source: 'inside', target: 'outside' },
      { id: 'e-out', source: 'outside', target: 'outside' },
    ]

    const s1 = computeCollapsedFrameStructure(baseNodes)
    const movedOutsideNodes = [collapsedFrame, inside, { ...outside, position: { x: 640, y: 120 } }]
    const s2 = computeCollapsedFrameStructure(movedOutsideNodes)
    expect(sameCollapsedFrameStructure(s1, s2)).toBe(true)
    expect(hasSameCollapsedMembershipTopology(baseNodes, movedOutsideNodes)).toBe(true)
    expect(hasSameCollapsedGeometry(baseNodes, movedOutsideNodes)).toBe(false)

    // Selection/style-only updates do not invalidate geometry checks.
    const selectedOutsideNodes = [collapsedFrame, inside, { ...outside, selected: true }]
    expect(hasSameCollapsedGeometry(baseNodes, selectedOutsideNodes)).toBe(true)

    // No hidden nodes -> applyCollapsedFrameEdges preserves original array identity.
    const sameEdges = applyCollapsedFrameEdges(baseEdges, new Set())
    expect(sameEdges).toBe(baseEdges)

    // Non-empty hiddenNodeIds caches projected wrapper nodes via cache WeakMap across drags.
    const cache = new WeakMap()
    const projectedOnce = applyCollapsedFrameNodes(movedOutsideNodes, s1, cache)
    const draggedAgainNodes = [collapsedFrame, inside, { ...outside, position: { x: 680, y: 140 } }]
    const projectedTwice = applyCollapsedFrameNodes(draggedAgainNodes, s1, cache)
    expect(projectedTwice[0]).toBe(projectedOnce[0])
    expect(projectedTwice[1]).toBe(projectedOnce[1])
  })
})
