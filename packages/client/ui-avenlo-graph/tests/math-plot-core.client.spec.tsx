// @vitest-environment jsdom
import { ReactFlow, ReactFlowProvider } from '@xyflow/react'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import type { ContextType } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fromGraph, parseGraph, toNodes } from '../src/client/graph.ts'
import { GraphEdgeView } from '../src/client/GraphEdgeView.tsx'
import { GraphMathView } from '../src/client/GraphMathView.tsx'
import { GraphNodeView } from '../src/client/GraphNodeView.tsx'
import { GraphCanvasActions } from '../src/client/canvas-actions.ts'
import { MathInlineText } from '../src/client/MathInlineText.tsx'
import {
  compileMathExpression,
  computeDistributionSamples,
  numericalDerivative,
  parseMathPlotSpec,
  projectSurface3D,
  simpsonIntegral,
} from '../src/client/math-plot-core.ts'
import { GraphSessionStore, resetGraphSessionStores } from '../src/client/session-store.ts'
import { templateGraph } from '../src/client/templates.ts'

describe('math-plot-core, KaTeX rendering, templates, and Bug #1 save guard', () => {
  it('evaluates math expressions safely with implicit multiplication and blocks prototype gadgets', () => {
    const fn = compileMathExpression('2x + 3sin(0) + (x + 1)(x - 1)')
    expect(fn({ x: 3 })).toBeCloseTo(6 + 0 + 8, 6)
    expect(compileMathExpression('pi * 2')({})).toBeCloseTo(Math.PI * 2, 6)
    expect(() => compileMathExpression('__proto__')).toThrow()
    expect(() => compileMathExpression('constructor')).toThrow()
    expect(() => compileMathExpression('unknownFn(2)')).toThrow()
  })

  it('computes accurate derivatives, Simpson integrals, distributions, and 3D Painter projections', () => {
    expect(numericalDerivative('x^2', 3, {}).slope).toBeCloseTo(6, 4)
    expect(simpsonIntegral('x^2', 0, 3, 24, {})).toBeCloseTo(9, 4)

    const norm = computeDistributionSamples({ kind: 'normal', mean: 0, std: 1, shadeFrom: -1, shadeTo: 1 }, [-4, 4])
    expect(norm.shadedArea).toBeGreaterThan(0.66)
    expect(norm.shadedArea).toBeLessThan(0.70)

    const binom = computeDistributionSamples({ kind: 'binomial', n: 6, p: 0.5, shadeFrom: 3, shadeTo: 6 }, [-1, 7])
    expect(binom.bars).toHaveLength(7)
    expect(binom.shadedArea).toBeGreaterThan(0.6)

    const pois = computeDistributionSamples({ kind: 'poisson', lambda: 2, shadeFrom: 0, shadeTo: 2 }, [-1, 10])
    expect(pois.bars?.length ?? 0).toBeGreaterThan(5)

    const proj = projectSurface3D(
      { expr: 'sin(x) * cos(y)', xRange: [-2, 2], yRange: [-2, 2], yawDeg: 40, pitchDeg: 30 },
      284,
      186,
      {},
      10,
    )
    expect(proj.quads).toHaveLength(100)
    expect(Number.isFinite(proj.zMin)).toBe(true)
    expect(Number.isFinite(proj.zMax)).toBe(true)
  })

  it('round-trips mathCalculus, mathLinalg, mathProbability, and mathProof templates through graph parser', () => {
    for (const id of ['mathCalculus', 'mathLinalg', 'mathProbability', 'mathProof'] as const) {
      const file = templateGraph(id)
      const parsed = parseGraph(JSON.stringify(file))
      expect(parsed).not.toBeNull()
      if (parsed === null) throw new Error('expected parsed template')
      const rfNodes = toNodes(parsed)
      const out = fromGraph(rfNodes, [], file.name)
      const hasMath = out.nodes.some(node => parseMathPlotSpec(node.mathPlot) !== undefined)
      expect(hasMath || id === 'mathProof').toBe(true)
    }
  })

  it('renders inline/display KaTeX math while leaving currency dollars and escaped dollars intact', async () => {
    const view = render(
      <MathInlineText text={'公式 $f(x)=x^2$ 价格 \\$100 或 $100，均值 $$\\frac{1}{2}$$'} />,
    )
    await waitFor(() => {
      expect(view.container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(2)
    })
    expect(view.container.textContent).toContain('$100')
  })

  it('renders GraphMathView 2D sliders and 3D canvas orbit handle', () => {
    const view2d = render(
      <GraphMathView
        spec={{
          mode: '2d',
          formula: '$f(x)=a x^2$',
          xRange: [-3, 3],
          yRange: [-1, 9],
          functions: [{ expr: 'a*x^2', label: 'f' }],
          tangent: { expr: 'a*x^2', x0: 1 },
          integral: { expr: 'a*x^2', from: 0, to: 2 },
          sliders: [{ name: 'a', label: 'a', min: 0.5, max: 2, step: 0.5, value: 1 }],
        }}
      />,
    )
    const sliders = view2d.container.querySelectorAll<HTMLInputElement>('input[type="range"]')
    expect(sliders).toHaveLength(2)
    const secondSlider = sliders[1]
    if (secondSlider === undefined) throw new Error('expected second slider')
    fireEvent.change(secondSlider, { target: { value: '2' } })
    expect(secondSlider.value).toBe('2')

    const view3d = render(
      <GraphMathView
        spec={{
          mode: '3d',
          surface3d: { expr: 'x^2 - y^2', xRange: [-2, 2], yRange: [-2, 2] },
        }}
      />,
    )
    const canvas = view3d.container.querySelector('canvas')
    expect(canvas).not.toBeNull()
    expect(canvas?.className).toContain('nodrag')
    expect(canvas?.className).toContain('nopan')
  })

  it('adds target/source/vertical handles to SequenceNode and supports double-click inline edge rename', () => {
    const renameEdge = vi.fn()
    const actions: NonNullable<ContextType<typeof GraphCanvasActions>> = {
      patchNode: vi.fn(),
      patchFrame: vi.fn(),
      deleteFrame: vi.fn(),
      resizeFrame: vi.fn(),
      renameEdge,
      deleteEdge: vi.fn(),
    }

    const seqView = render(
      <ReactFlowProvider>
        <GraphCanvasActions.Provider value={actions}>
          <GraphNodeView
            id="seq-1"
            type="graph"
            data={{
              label: '序列 $A \\to B$',
              shape: 'sequence',
              participants: ['A', 'B'],
              messages: ['A -> B: hello'],
            }}
            selected={false}
            dragging={false}
            zIndex={0}
            selectable
            deletable
            draggable
            isConnectable
            positionAbsoluteX={0}
            positionAbsoluteY={0}
          />
        </GraphCanvasActions.Provider>
      </ReactFlowProvider>,
    )
    expect(seqView.container.querySelectorAll('.react-flow__handle').length).toBeGreaterThanOrEqual(2)

    if (typeof window.DOMMatrixReadOnly === 'undefined') {
      Object.defineProperty(window, 'DOMMatrixReadOnly', {
        configurable: true,
        writable: true,
        value: class TestDOMMatrixReadOnly { m22 = 1 },
      })
    }
    if (typeof window.ResizeObserver === 'undefined') {
      Object.defineProperty(window, 'ResizeObserver', {
        configurable: true,
        writable: true,
        value: class TestResizeObserver { observe(): void {} unobserve(): void {} disconnect(): void {} },
      })
    }

    const edgeView = render(
      <ReactFlowProvider>
        <GraphCanvasActions.Provider value={actions}>
          <ReactFlow
            width={400}
            height={200}
            nodes={[
              { id: 'n1', type: 'graph', position: { x: 0, y: 0 }, data: { label: 'N1' } },
              { id: 'n2', type: 'graph', position: { x: 220, y: 0 }, data: { label: 'N2' } },
            ]}
            edges={[{ id: 'edge-1', source: 'n1', target: 'n2', type: 'graph', label: '原始关系' }]}
            fitView={false}
          >
            <svg width="400" height="200" aria-hidden="true">
              <GraphEdgeView
                id="edge-1"
                source="n1"
                target="n2"
                sourceX={20}
                sourceY={40}
                targetX={220}
                targetY={40}
                sourcePosition={'right' as never}
                targetPosition={'left' as never}
                label="原始关系"
                selected
                animated={false}
                data={{ kind: 'association' }}
                sourceHandleId={null}
                targetHandleId={null}
                selectable
                deletable
              />
            </svg>
          </ReactFlow>
        </GraphCanvasActions.Provider>
      </ReactFlowProvider>,
    )
    const pill = Array.from(edgeView.container.querySelectorAll('button')).find(b => b.textContent === '原始关系')
    expect(pill).toBeDefined()
    if (pill === undefined) throw new Error('expected pill')
    act(() => { fireEvent.doubleClick(pill) })
    const input = edgeView.container.querySelector<HTMLInputElement>('input')
    expect(input).not.toBeNull()
    if (input === null) throw new Error('expected inline input')
    act(() => {
      fireEvent.change(input, { target: { value: '更新关系' } })
      fireEvent.keyDown(input, { key: 'Enter' })
    })
    expect(renameEdge).toHaveBeenCalledWith('edge-1', '更新关系')
  })

  it('prevents cross-document handle hijack and preserves dirty state across concurrent edits (Bug #1)', () => {
    resetGraphSessionStores()
    const store = new GraphSessionStore('sess-bug1', 'untitled')
    const stubHandle = (name: string) => ({
      name,
      getFile: async () => new File(['{}'], name),
      createWritable: async () => ({ write: async () => {}, close: async () => {} }),
    })
    const handleA = stubHandle('a.graph.json')
    const handleB = stubHandle('b.graph.json')
    const docA = JSON.stringify({
      format: 'avenlo-graph', version: 1, name: 'A', nodes: [{ id: 'a1', label: 'A节点', x: 0, y: 0 }], edges: [],
    })
    const docB = JSON.stringify({
      format: 'avenlo-graph', version: 1, name: 'B', nodes: [{ id: 'b1', label: 'B节点', x: 0, y: 0 }], edges: [],
    })

    store.loadSynchronizedText(docA, 'a.graph.json', { fileHandle: handleA })
    const guardA = store.getSaveGuard()

    // Switch to graph B while A's disk write is still in flight
    store.loadSynchronizedText(docB, 'b.graph.json', { fileHandle: handleB })
    store.markDirty()

    // Stale save receipt from A must NOT hijack B's fileHandle or clear B's dirty state
    store.recordSavedToHandle(docA, handleA, guardA)
    expect(store.getState().fileHandle).toBe(handleB)
    expect(store.getState().dirty).toBe(true)

    // Same-document concurrent edit while save B is in flight must also keep dirty: true
    const guardB = store.getSaveGuard()
    store.setNodes(nodes => nodes.map(n => (
      n.type === 'graph' ? { ...n, data: { ...n.data, label: 'B新增未存' } } : n
    )), { markDirty: true })
    store.recordSavedToHandle(docB, handleB, guardB)
    expect(store.getState().dirty).toBe(true)
    expect(store.getState().status?.key).not.toBe('saved')
  })
})
