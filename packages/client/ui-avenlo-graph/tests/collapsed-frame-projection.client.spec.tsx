// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as framesMod from '../src/client/frames.ts'
import { COLLAPSED_FRAME_HEIGHT } from '../src/client/frames.ts'
import type { AnyGraphNode, GraphEdge, GraphFrameNode } from '../src/client/graph.ts'
import {
  useCollapsedFrameProjection,
  type CollapsedFrameProjectionResult,
} from '../src/client/useCollapsedFrameProjection.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

describe('useCollapsedFrameProjection drag/selection memoization', () => {
  let container: HTMLDivElement
  let root: Root | null = null

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    act(() => { root?.unmount() })
    root = null
    container.remove()
    vi.restoreAllMocks()
  })

  it('freezes collapsed-frame structure and edge identity across active drag frames', () => {
    const collapsedFrame: GraphFrameNode = {
      id: 'f1',
      type: 'frame',
      position: { x: 0, y: 0 },
      width: 400,
      height: 260,
      measured: { width: 400, height: COLLAPSED_FRAME_HEIGHT },
      data: { label: 'Core', color: 'violet', carry: true, collapsed: true },
    }
    const inside: AnyGraphNode = {
      id: 'in1',
      type: 'graph',
      position: { x: 40, y: 60 },
      measured: { width: 120, height: 80 },
      data: { label: 'Inside' },
    }
    const outside: AnyGraphNode = {
      id: 'out1',
      type: 'graph',
      position: { x: 560, y: 80 },
      measured: { width: 120, height: 80 },
      data: { label: 'Outside' },
    }
    const edges: GraphEdge[] = [
      { id: 'e-in', source: 'in1', target: 'out1' },
      { id: 'e-out', source: 'out1', target: 'out1' },
    ]
    let latest: CollapsedFrameProjectionResult | undefined
    function Harness(props: { readonly nodes: readonly AnyGraphNode[]; readonly dragging: boolean }) {
      latest = useCollapsedFrameProjection(props.nodes, edges, props.dragging)
      return null
    }

    const structureSpy = vi.spyOn(framesMod, 'computeCollapsedFrameStructure')
    root = createRoot(container)
    act(() => { root?.render(<Harness nodes={[collapsedFrame, inside, outside]} dragging={false} />) })
    expect(structureSpy).toHaveBeenCalledTimes(1)
    const initialEdges = latest?.edges
    expect(latest?.hiddenNodeIds.has('in1')).toBe(true)

    // Selection-only update while idle does not recompute collapse structure.
    structureSpy.mockClear()
    act(() => {
      root?.render(<Harness nodes={[collapsedFrame, inside, { ...outside, selected: true }]} dragging={false} />)
    })
    expect(structureSpy).not.toHaveBeenCalled()
    expect(latest?.edges).toBe(initialEdges)

    // Drag frames mutate positions rapidly while dragging=true: 0 collapse recomputes & edges reference preserved.
    for (let step = 1; step <= 4; step += 1) {
      const moved = [
        collapsedFrame,
        inside,
        { ...outside, position: { x: 560 + step * 25, y: 80 + step * 10 } },
      ]
      act(() => { root?.render(<Harness nodes={moved} dragging={true} />) })
    }
    expect(structureSpy).not.toHaveBeenCalled()
    expect(latest?.edges).toBe(initialEdges)
  })
})
