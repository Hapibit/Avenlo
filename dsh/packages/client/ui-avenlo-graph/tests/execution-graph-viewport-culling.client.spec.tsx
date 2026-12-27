// @vitest-environment jsdom
import type { SessionEventLikeEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { executionGraphEn } from '../src/client/execution-graph-locales.ts'
import {
  foldExecutionCapsuleView,
  foldExecutionGraph,
  layoutExecutionGraph,
  type ExecutionBoxRect,
} from '../src/client/execution-graph-model.ts'
import {
  cullExecutionGraphView,
  edgeIntersectsExecutionViewport,
  EXECUTION_VIEWPORT_CULL_THRESHOLD,
  EXECUTION_VIEWPORT_OVERSCAN_PX,
  intersectsExecutionViewport,
  measureExecutionViewportRect,
} from '../src/client/execution-graph-viewport.ts'
import { ExecutionGraphTab } from '../src/client/ExecutionGraphTab.tsx'
import {
  assistantMessage,
  createObservable,
  makeSessionProps,
  makeSessionSnapshot,
  makeTranslator,
  makeWindow,
  mockTabInfo,
  standardGlobalProps,
  stepStart,
  toolCallEvent,
  toolResultEvent,
  turnStart,
  userMessage,
} from './execution-graph-test-fixtures.client.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

function buildLargeGraphEntries(stepCount: number): SessionEventLikeEntry[] {
  const entries: SessionEventLikeEntry[] = []
  let seq = 1
  let time = 1000
  entries.push(turnStart(seq++, time, 1))
  time += 10
  entries.push(userMessage(seq++, time, 'Run many sequential steps'))
  for (let i = 1; i <= stepCount; i += 1) {
    const callId = `call-step-${String(i).padStart(2, '0')}`
    time += 10
    entries.push(stepStart(seq++, time, 1, i))
    time += 10
    entries.push(assistantMessage(seq++, time, 1, i, {
      text: `Step ${i}`,
      calls: [{ id: callId, name: 'read_file', args: `{"i":${i}}` }],
    }))
    time += 10
    entries.push(toolCallEvent(seq++, time, 1, i, callId, 'read_file', `{"i":${i}}`))
    time += 25
    entries.push(toolResultEvent(seq++, time, 1, i, callId, `result-${i}`))
  }
  return entries
}

function mockElementMetrics(
  el: HTMLElement,
  metrics: { readonly clientWidth: number; readonly clientHeight: number; scrollLeft: number; scrollTop: number },
): void {
  Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => metrics.clientWidth })
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => metrics.clientHeight })
  Object.defineProperty(el, 'scrollLeft', {
    configurable: true,
    get: () => metrics.scrollLeft,
    set: (value: number) => { metrics.scrollLeft = value },
  })
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => metrics.scrollTop,
    set: (value: number) => { metrics.scrollTop = value },
  })
}

describe('ExecutionGraph viewport culling', () => {
  it('bypasses culling for zero-sized viewports and graphs at or below the threshold', () => {
    expect(measureExecutionViewportRect(null)).toBeNull()
    expect(measureExecutionViewportRect({ scrollLeft: 0, scrollTop: 0, clientWidth: 0, clientHeight: 400 })).toBeNull()
    expect(measureExecutionViewportRect({ scrollLeft: 0, scrollTop: 0, clientWidth: 400, clientHeight: 0 })).toBeNull()

    const measured = measureExecutionViewportRect({ scrollLeft: 300, scrollTop: 100, clientWidth: 400, clientHeight: 300 })
    expect(measured).toEqual({
      left: 300 - EXECUTION_VIEWPORT_OVERSCAN_PX,
      top: 100 - EXECUTION_VIEWPORT_OVERSCAN_PX,
      right: 700 + EXECUTION_VIEWPORT_OVERSCAN_PX,
      bottom: 400 + EXECUTION_VIEWPORT_OVERSCAN_PX,
    })

    const smallGraph = foldExecutionGraph(buildLargeGraphEntries(5))
    const smallLayout = layoutExecutionGraph(smallGraph)
    const smallView = foldExecutionCapsuleView(smallGraph, smallLayout, new Set())
    expect(smallView.visibleNodes.length).toBeLessThanOrEqual(EXECUTION_VIEWPORT_CULL_THRESHOLD)
    const smallBoxes = new Map<string, ExecutionBoxRect>(smallView.visibleNodes.map(node => [node.id, node]))
    const result = cullExecutionGraphView(smallView, smallBoxes, { left: 0, top: 0, right: 10, bottom: 10 })
    expect(result.culled).toBe(false)
    expect(result.nodes).toHaveLength(smallView.visibleNodes.length)
  })

  it('keeps boxes and edges whose union bounding box crosses the viewport', () => {
    const viewport = { left: 200, top: 100, right: 500, bottom: 300 }
    const leftOutside: ExecutionBoxRect = { x: 0, y: 150, width: 100, height: 60 }
    const rightOutside: ExecutionBoxRect = { x: 600, y: 150, width: 100, height: 60 }
    const farBelow: ExecutionBoxRect = { x: 0, y: 600, width: 100, height: 60 }

    expect(intersectsExecutionViewport(leftOutside, viewport)).toBe(false)
    expect(intersectsExecutionViewport(rightOutside, viewport)).toBe(false)
    expect(edgeIntersectsExecutionViewport(leftOutside, rightOutside, viewport)).toBe(true)
    expect(edgeIntersectsExecutionViewport(leftOutside, farBelow, viewport)).toBe(false)
  })

  describe('ExecutionGraphTab DOM culling', () => {
    let container: HTMLDivElement
    let root: Root
    let rafCallbacks: FrameRequestCallback[]
    let nextRafId: number

    beforeEach(() => {
      globalThis.IS_REACT_ACT_ENVIRONMENT = true
      container = document.createElement('div')
      document.body.appendChild(container)
      root = createRoot(container)
      rafCallbacks = []
      nextRafId = 1
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        rafCallbacks.push(cb)
        return nextRafId++
      })
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
    })

    afterEach(() => {
      act(() => { root.unmount() })
      container.remove()
      vi.restoreAllMocks()
    })

    const flushRaf = () => {
      const pending = rafCallbacks.splice(0, rafCallbacks.length)
      act(() => {
        for (const cb of pending) cb(performance.now())
      })
    }

    it('renders all nodes when viewport dimensions are zero (jsdom default)', () => {
      const entries = buildLargeGraphEntries(30)
      const graph = foldExecutionGraph(entries)
      const layout = layoutExecutionGraph(graph)
      const expectedCount = layout.nodes.length
      expect(expectedCount).toBeGreaterThan(EXECUTION_VIEWPORT_CULL_THRESHOLD)

      const sid = SessionId('exec-cull-zero')
      const sessionObs = createObservable(makeSessionSnapshot(sid))
      act(() => {
        root.render(
          <ExecutionGraphTab
            {...standardGlobalProps}
            {...makeSessionProps(sid, sessionObs)}
            useTabInfo={() => mockTabInfo}
            t={makeTranslator(executionGraphEn) as never}
            eventSource={createObservable(makeWindow(entries))}
            tokenUsageSource={createObservable(undefined)}
          />,
        )
      })
      expect(container.querySelectorAll('[data-execution-node-id]')).toHaveLength(expectedCount)
    })

    it('culls offscreen nodes above 40 nodes and updates rendered nodes on scroll', () => {
      const entries = buildLargeGraphEntries(35)
      const graph = foldExecutionGraph(entries)
      const layout = layoutExecutionGraph(graph)
      expect(layout.nodes.length).toBeGreaterThan(EXECUTION_VIEWPORT_CULL_THRESHOLD)
      const firstNode = layout.nodes[0]
      const lastNode = layout.nodes.at(-1)
      if (firstNode === undefined || lastNode === undefined) {
        throw new Error('Expected non-empty layout')
      }

      const sid = SessionId('exec-cull-scroll')
      const sessionObs = createObservable(makeSessionSnapshot(sid))
      const renderTab = () => {
        act(() => {
          root.render(
            <ExecutionGraphTab
              {...standardGlobalProps}
              {...makeSessionProps(sid, sessionObs)}
              useTabInfo={() => mockTabInfo}
              t={makeTranslator(executionGraphEn) as never}
              eventSource={createObservable(makeWindow(entries))}
              tokenUsageSource={createObservable(undefined)}
            />,
          )
        })
      }

      // First render locates the viewport element; apply non-zero dimensions and trigger a resize/scroll pass.
      const metrics = { clientWidth: 360, clientHeight: 280, scrollLeft: 0, scrollTop: 0 }
      const origGetDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement): number {
        if (this.hasAttribute('data-execution-viewport')) return metrics.clientWidth
        const raw: unknown = origGetDescriptor?.get?.call(this)
        return typeof raw === 'number' ? raw : 0
      })
      const origHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement): number {
        if (this.hasAttribute('data-execution-viewport')) return metrics.clientHeight
        const raw: unknown = origHeightDesc?.get?.call(this)
        return typeof raw === 'number' ? raw : 0
      })

      renderTab()
      const viewport = container.querySelector('[data-execution-viewport]') as HTMLDivElement | null
      if (viewport === null) throw new Error('Expected execution viewport')
      mockElementMetrics(viewport, metrics)

      act(() => {
        metrics.scrollLeft = 0
        metrics.scrollTop = 0
        viewport.dispatchEvent(new Event('scroll'))
      })
      flushRaf()

      const renderedAtOrigin = container.querySelectorAll('[data-execution-node-id]')
      expect(renderedAtOrigin.length).toBeGreaterThan(0)
      expect(renderedAtOrigin.length).toBeLessThan(layout.nodes.length)
      expect(container.querySelector(`[data-execution-node-id="${firstNode.id}"]`)).not.toBeNull()
      expect(container.querySelector(`[data-execution-node-id="${lastNode.id}"]`)).toBeNull()

      // Scroll to the bottom-right corner where the final node lives.
      act(() => {
        metrics.scrollLeft = Math.max(0, lastNode.x - 40)
        metrics.scrollTop = Math.max(0, lastNode.y - 40)
        viewport.dispatchEvent(new Event('scroll'))
      })
      flushRaf()

      const renderedAtEnd = container.querySelectorAll('[data-execution-node-id]')
      expect(renderedAtEnd.length).toBeGreaterThan(0)
      expect(renderedAtEnd.length).toBeLessThan(layout.nodes.length)
      expect(container.querySelector(`[data-execution-node-id="${lastNode.id}"]`)).not.toBeNull()
      expect(container.querySelector(`[data-execution-node-id="${firstNode.id}"]`)).toBeNull()
    })
  })
})
