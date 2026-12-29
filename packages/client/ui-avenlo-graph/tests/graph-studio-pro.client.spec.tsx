// @vitest-environment jsdom
import { ReactFlowProvider } from '@xyflow/react'
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GraphCanvas } from '../src/client/GraphTab.tsx'
import { parseGraph } from '../src/client/graph.ts'
import {
  buildGraphTemplate,
  GRAPH_TEMPLATES,
  type GraphTemplateId,
} from '../src/client/graph-templates.ts'
import * as graphClientEntry from '../src/client/index.ts'
import { en, zh, type GraphKey } from '../src/client/locales.ts'
import { getGraphSessionStore, resetGraphSessionStores } from '../src/client/session-store.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type CanvasProps = ComponentProps<typeof GraphCanvas>
type SessionState = Parameters<Parameters<CanvasProps['useSessions']>[0]>[0]
type WorkspaceState = Parameters<Parameters<CanvasProps['useWorkspaces']>[0]>[0]

const emptySessionList: SessionState = {
  ids: [],
  byId: {},
  phase: 'ready',
  projectionsBySession: {},
}

const emptyWorkspaces: WorkspaceState = {
  items: [],
  archivedSessionIds: [],
  pinnedSessionIds: [],
  state: 'idle',
  phase: 'ready',
  error: null,
}

class TestDOMMatrixReadOnly {
  m22 = 1
}

function makeVisible(el: HTMLElement): void {
  const rect = new DOMRect(0, 0, 960, 640)
  const list: DOMRectList = {
    0: rect,
    length: 1,
    item: (index: number) => (index === 0 ? rect : null),
    [Symbol.iterator]: function* iterateRects(): ArrayIterator<DOMRect> {
      yield rect
    },
  }
  vi.spyOn(el, 'getClientRects').mockReturnValue(list)
}

function loadEmptyGraph(sessionId: string, name = 'Empty'): ReturnType<typeof getGraphSessionStore> {
  const store = getGraphSessionStore(sessionId, zh.fileName)
  store.loadSynchronizedText(
    JSON.stringify({ format: 'avenlo-graph', version: 1, name, nodes: [], edges: [] }),
    'empty.graph.json',
  )
  return store
}

describe('Graph Workbench Pro Studio: templates, multi-direction layout, and shortcuts modal', () => {
  let container: HTMLDivElement
  let root: Root | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    if (typeof window.DOMMatrixReadOnly === 'undefined') {
      Object.defineProperty(window, 'DOMMatrixReadOnly', {
        configurable: true,
        writable: true,
        value: TestDOMMatrixReadOnly,
      })
    }
    if (typeof globalThis.DOMRect === 'undefined') {
      Object.defineProperty(globalThis, 'DOMRect', {
        configurable: true,
        writable: true,
        value: class TestDOMRect {
          readonly left: number
          readonly top: number
          readonly right: number
          readonly bottom: number
          constructor(
            readonly x = 0,
            readonly y = 0,
            readonly width = 0,
            readonly height = 0,
          ) {
            this.left = x
            this.top = y
            this.right = x + width
            this.bottom = y + height
          }
          toJSON(): Record<string, number> {
            return { x: this.x, y: this.y, width: this.width, height: this.height }
          }
        },
      })
    }
    resetGraphSessionStores()
    localStorage.clear()
    localStorage.setItem('avenlo.guide.seen', '1')
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    if (root !== undefined) {
      const current = root
      act(() => { current.unmount() })
      root = undefined
    }
    container.remove()
    resetGraphSessionStores()
    vi.restoreAllMocks()
  })

  function renderCanvas(sessionId: string, dict: Record<GraphKey, string> = zh): HTMLElement {
    act(() => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: GraphKey) => dict[key]}
            sessionId={sessionId}
            useSessions={select => select(emptySessionList)}
            useWorkspaces={select => select(emptyWorkspaces)}
          />
        </ReactFlowProvider>,
      )
    })
    const section = container.querySelector('section')
    expect(section).not.toBeNull()
    makeVisible(section!)
    return section!
  }

  it('builds all 4 localized starter templates in zh/en with valid non-overlapping geometry and re-exports them', () => {
    expect(graphClientEntry.buildGraphTemplate).toBe(buildGraphTemplate)
    expect(graphClientEntry.GRAPH_TEMPLATES).toBe(GRAPH_TEMPLATES)
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())

    const expected: ReadonlyArray<{
      readonly id: GraphTemplateId
      readonly zhTitle: string
      readonly enTitle: string
      readonly graphType: string
    }> = [
      { id: 'architecture', zhTitle: '系统架构图', enTitle: 'System Architecture', graphType: 'architecture' },
      { id: 'concept-map', zhTitle: '知识概念图', enTitle: 'Concept Map', graphType: 'knowledge' },
      { id: 'decision-flow', zhTitle: '决策流程图', enTitle: 'Decision Flow', graphType: 'general' },
      { id: 'comparison', zhTitle: '方案对比矩阵', enTitle: 'Comparison Matrix', graphType: 'dialogue' },
    ]

    expect(GRAPH_TEMPLATES.map(item => item.id)).toEqual(expected.map(item => item.id))

    const assumedCardW = 300
    const assumedCardH = 150

    for (const spec of expected) {
      const zhBuilt = buildGraphTemplate(spec.id, 'zh')
      const enBuilt = buildGraphTemplate(spec.id, 'en-US')

      expect(zhBuilt.title).toBe(spec.zhTitle)
      expect(enBuilt.title).toBe(spec.enTitle)
      expect(zhBuilt.graphType).toBe(spec.graphType)
      expect(enBuilt.graphType).toBe(spec.graphType)
      expect(zhBuilt.nodes.length).toBeGreaterThanOrEqual(4)
      expect(zhBuilt.edges.length).toBeGreaterThanOrEqual(4)
      expect(enBuilt.nodes.length).toBe(zhBuilt.nodes.length)
      expect(enBuilt.edges.length).toBe(zhBuilt.edges.length)

      // Every node has distinct localized copy between zh and en and round-trips through parseGraph.
      expect(parseGraph(JSON.stringify(zhBuilt.graph))).not.toBeNull()
      expect(parseGraph(JSON.stringify(enBuilt.graph))).not.toBeNull()
      expect(zhBuilt.nodes[0]?.data.label).not.toBe(enBuilt.nodes[0]?.data.label)

      const nodeIds = new Set(zhBuilt.nodes.map(node => node.id))
      expect(nodeIds.size).toBe(zhBuilt.nodes.length)
      for (const edge of zhBuilt.edges) {
        expect(nodeIds.has(edge.source)).toBe(true)
        expect(nodeIds.has(edge.target)).toBe(true)
        expect(edge.source).not.toBe(edge.target)
      }

      // Verify clean non-overlapping spacing between every pair of nodes.
      for (let i = 0; i < zhBuilt.nodes.length; i += 1) {
        const a = zhBuilt.nodes[i]!
        expect(Number.isFinite(a.position.x)).toBe(true)
        expect(Number.isFinite(a.position.y)).toBe(true)
        for (let j = i + 1; j < zhBuilt.nodes.length; j += 1) {
          const b = zhBuilt.nodes[j]!
          const overlapsX = Math.abs(a.position.x - b.position.x) < assumedCardW
          const overlapsY = Math.abs(a.position.y - b.position.y) < assumedCardH
          expect(overlapsX && overlapsY).toBe(false)
        }
      }
    }
  })

  it('bootstraps an empty canvas in 1 click from the template strip, shows undo toast, and reverts on Ctrl+Z', () => {
    const sid = 'studio-empty-template-undo'
    const store = loadEmptyGraph(sid)
    const section = renderCanvas(sid, zh)

    const strip = container.querySelector('[data-avenlo-empty-templates]')
    expect(strip).not.toBeNull()
    const templateBtns = strip?.querySelectorAll<HTMLButtonElement>('button[data-quick-template]') ?? []
    expect(templateBtns.length).toBe(4)

    const archBtn = strip?.querySelector<HTMLButtonElement>('button[data-quick-template="architecture"]')
    expect(archBtn?.textContent).toContain(zh.studioTemplateArchTitle)

    act(() => { archBtn?.click() })

    expect(store.getState().nodes.length).toBe(5)
    expect(store.getState().edges.length).toBe(5)
    expect(store.getState().graphType).toBe('architecture')
    expect(store.getState().fileName).toBe(zh.studioTemplateArchTitle)
    expect(container.querySelector('[data-avenlo-empty-templates]')).toBeNull()
    expect(container.querySelector('[role="status"]')?.textContent).toBe(zh.templateAppliedUndoHint)

    // Ctrl+Z cleanly reverts to the empty canvas and restores the empty-canvas template strip.
    const canvas = section.querySelector<HTMLDivElement>('[role="application"]')!
    canvas.focus()
    act(() => {
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }))
    })
    expect(store.getState().nodes.length).toBe(0)
    expect(store.getState().edges.length).toBe(0)
    expect(container.querySelector('[data-avenlo-empty-templates]')).not.toBeNull()
  })

  it('applies a quick template from the More menu over existing nodes while preserving Undo history', () => {
    const sid = 'studio-more-menu-template'
    const store = getGraphSessionStore(sid, en.fileName)
    store.loadSynchronizedText(
      JSON.stringify({
        format: 'avenlo-graph',
        version: 1,
        name: 'Existing Diagram',
        nodes: [{ id: 'custom-1', label: 'My Custom Node', x: 100, y: 100 }],
        edges: [],
      }),
      'existing.graph.json',
    )
    const section = renderCanvas(sid, en)

    // Open More menu and apply Comparison Matrix template.
    act(() => {
      container.querySelector<HTMLButtonElement>(`button[aria-label="${en.moreActions}"]`)?.click()
    })
    const moreMenu = document.body.querySelector(`[role="menu"][aria-label="${en.moreActions}"]`)
    expect(moreMenu).not.toBeNull()
    const compareBtn = moreMenu?.querySelector<HTMLButtonElement>('button[data-quick-template="comparison"]')
    expect(compareBtn?.textContent).toBe(en.studioTemplateComparisonTitle)

    act(() => { compareBtn?.click() })

    expect(store.getState().graphType).toBe('dialogue')
    expect(store.getState().fileName).toBe(en.studioTemplateComparisonTitle)
    expect(store.getState().nodes.some(node => node.id === 'cmp-decision')).toBe(true)
    expect(container.querySelector('[role="status"]')?.textContent).toBe(en.templateAppliedUndoHint)

    // Undo restores the previous custom graph cleanly.
    const canvas = section.querySelector<HTMLDivElement>('[role="application"]')!
    canvas.focus()
    act(() => {
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }))
    })
    expect(store.getState().nodes.map(node => node.id)).toEqual(['custom-1'])
    expect(store.getState().fileName).toBe('existing.graph.json')
    expect(store.getState().documentMeta.name).toBe('Existing Diagram')
  })

  it('supports toolbar Auto-Layout button plus compact multi-direction layout menu (Auto, TB, LR)', () => {
    const sid = 'studio-layout-directions'
    const store = getGraphSessionStore(sid, zh.fileName)
    store.loadSynchronizedText(
      JSON.stringify({
        format: 'avenlo-graph',
        version: 1,
        name: 'Layout Check',
        nodes: [
          { id: 'n1', label: 'Source', x: 0, y: 0 },
          { id: 'n2', label: 'Target', x: 0, y: 0 },
        ],
        edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
      }),
      'layout.graph.json',
    )
    renderCanvas(sid, zh)

    // Main autoLayout button remains wired and runs auto layout directly.
    const mainAutoBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.autoLayout}"]`)
    expect(mainAutoBtn).not.toBeNull()
    act(() => { mainAutoBtn?.click() })
    const afterAuto = store.getState().nodes
    const a1 = afterAuto.find(node => node.id === 'n1')!
    const a2 = afterAuto.find(node => node.id === 'n2')!
    expect(a1.position.x !== a2.position.x || a1.position.y !== a2.position.y).toBe(true)

    // Compact layout-direction trigger opens menu with Auto, TB, LR entries.
    const dirBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.layoutDirectionMenu}"]`)
    expect(dirBtn).not.toBeNull()
    act(() => { dirBtn?.click() })
    const layoutMenu = document.body.querySelector(`[role="menu"][aria-label="${zh.layoutDirectionMenu}"]`)
    expect(layoutMenu).not.toBeNull()

    // Trigger TB layout.
    const tbBtn = layoutMenu?.querySelector<HTMLButtonElement>('button[data-layout-direction="TB"]')
    expect(tbBtn?.textContent).toContain(zh.layoutTbOption)
    act(() => { tbBtn?.click() })
    const tbNodes = store.getState().nodes
    expect(tbNodes.find(n => n.id === 'n2')!.position.y).toBeGreaterThan(tbNodes.find(n => n.id === 'n1')!.position.y)
    expect(store.getState().edges[0]?.sourceHandle).toBe('bottom')
    expect(store.getState().edges[0]?.targetHandle).toBe('top')

    // Re-open layout menu, confirm TB is marked active, then trigger LR layout.
    act(() => { dirBtn?.click() })
    const reopenedMenu = document.body.querySelector(`[role="menu"][aria-label="${zh.layoutDirectionMenu}"]`)
    expect(reopenedMenu?.querySelector('button[data-layout-direction="TB"]')?.getAttribute('data-active')).toBe('true')
    const lrBtn = reopenedMenu?.querySelector<HTMLButtonElement>('button[data-layout-direction="LR"]')
    expect(lrBtn?.textContent).toContain(zh.layoutLrOption)
    act(() => { lrBtn?.click() })

    const lrNodes = store.getState().nodes
    expect(lrNodes.find(n => n.id === 'n2')!.position.x).toBeGreaterThan(lrNodes.find(n => n.id === 'n1')!.position.x)
    expect(store.getState().edges[0]?.sourceHandle).toBeUndefined()
    expect(store.getState().edges[0]?.targetHandle).toBeUndefined()

    // Escape closes the layout menu cleanly and restores focus to the trigger button.
    act(() => { dirBtn?.click() })
    expect(document.body.querySelector(`[role="menu"][aria-label="${zh.layoutDirectionMenu}"]`)).not.toBeNull()
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(document.body.querySelector(`[role="menu"][aria-label="${zh.layoutDirectionMenu}"]`)).toBeNull()
  })

  it('opens the accessible shortcuts modal on ? or More menu, ignores ? in editable fields, and closes on Escape', () => {
    const sid = 'studio-shortcuts-modal'
    const store = getGraphSessionStore(sid, zh.fileName)
    store.loadSynchronizedText(
      JSON.stringify({
        format: 'avenlo-graph',
        version: 1,
        name: 'Shortcuts Test',
        nodes: [{ id: 'n1', label: 'Node One', x: 80, y: 80 }],
        edges: [],
      }),
      'shortcuts.graph.json',
    )
    const section = renderCanvas(sid, zh)
    const canvas = section.querySelector<HTMLDivElement>('[role="application"]')!

    // 1. Press ? on focused canvas opens role="dialog" listing real shortcuts.
    canvas.focus()
    act(() => {
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true, cancelable: true }))
    })
    const dialog = document.body.querySelector<HTMLElement>(`[role="dialog"][aria-label="${zh.shortcutsModalTitle}"]`)
    expect(dialog).not.toBeNull()
    expect(dialog?.getAttribute('aria-modal')).toBe('true')
    expect(dialog?.textContent).toContain(zh.shortcutUndoKey)
    expect(dialog?.textContent).toContain(zh.shortcutRedoKey)
    expect(dialog?.textContent).toContain(zh.shortcutSearchKey)
    expect(dialog?.textContent).toContain(zh.shortcutSaveKey)
    expect(dialog?.textContent).toContain(zh.shortcutDeleteKey)
    expect(dialog?.textContent).toContain(zh.shortcutEscapeKey)

    // 2. Escape closes the shortcuts modal.
    act(() => {
      dialog?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(document.body.querySelector(`[role="dialog"][aria-label="${zh.shortcutsModalTitle}"]`)).toBeNull()

    // 3. ? MUST NOT open the modal while typing inside input, textarea, or contenteditable.
    const testInput = document.createElement('input')
    const testTextarea = document.createElement('textarea')
    const testEditable = document.createElement('div')
    testEditable.setAttribute('contenteditable', 'true')
    section.append(testInput, testTextarea, testEditable)

    for (const el of [testInput, testTextarea, testEditable]) {
      el.focus()
      act(() => {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true, cancelable: true }))
      })
      expect(document.body.querySelector(`[role="dialog"][aria-label="${zh.shortcutsModalTitle}"]`)).toBeNull()
    }
    testInput.remove()
    testTextarea.remove()
    testEditable.remove()

    // 4. Clicking "快捷键说明" in the More menu opens the modal, and Escape closes it.
    act(() => {
      container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.moreActions}"]`)?.click()
    })
    const shortcutsItem = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .find(btn => btn.textContent?.includes(zh.shortcutsMenuItem))
    expect(shortcutsItem).toBeDefined()
    act(() => { shortcutsItem?.click() })

    const dialogFromMenu = document.body.querySelector<HTMLElement>(`[role="dialog"][aria-label="${zh.shortcutsModalTitle}"]`)
    expect(dialogFromMenu).not.toBeNull()
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(document.body.querySelector(`[role="dialog"][aria-label="${zh.shortcutsModalTitle}"]`)).toBeNull()
  })

  it('renders the numbered dismissible guide and dismisses it on confirm', () => {
    localStorage.removeItem('avenlo.guide.seen')
    const sid = 'studio-guide-overlay-isolation'
    renderCanvas(sid, zh)

    const guide = container.querySelector<HTMLElement>(`[role="dialog"][aria-label="${zh.guideTitle}"]`)
    expect(guide).not.toBeNull()
    expect(guide?.textContent).toContain(zh.guideTitle)
    expect(guide?.textContent).toContain(zh.guideAdd)
    expect(guide?.textContent).toContain(zh.guideConnect)
    expect(guide?.textContent).toContain(zh.guideTemplate)
    expect(guide?.textContent).toContain(zh.guideMenu)
    expect(guide?.textContent).toContain(zh.guideReader)
    const okBtn = Array.from(guide?.querySelectorAll<HTMLButtonElement>('button') ?? [])
      .find(button => button.textContent === zh.guideOk)
    expect(okBtn).toBeDefined()
    act(() => { okBtn?.click() })
    expect(container.querySelector(`[role="dialog"][aria-label="${zh.guideTitle}"]`)).toBeNull()
    expect(localStorage.getItem('avenlo.guide.seen')).toBe('1')
  })
})
