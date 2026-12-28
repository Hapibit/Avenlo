// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import graphRemote from '@deepseek-ai/dsh-avenlo-graph/remote'
import type { MemoryProjectionEntryDto } from '@deepseek-ai/dsh-avenlo-graph/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { RemoteResult, RemoteStreamHandle, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { Position, ReactFlow, ReactFlowProvider } from '@xyflow/react'
import { act, type ComponentProps } from 'react'
import * as React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_GRAPH_FLOW_HIGHLIGHT } from '../src/client/canvas-actions.ts'
import { EdgeDraggingContext, FlowHighlightStore, FlowHighlightStoreContext } from '../src/client/flow-highlight-store.ts'
import {
  fromGraph, parseGraph, toEdges, toNodes, type AnyGraphNode, type GraphEdge, type GraphFrameNode,
} from '../src/client/graph.ts'
import { COLLAPSED_FRAME_HEIGHT } from '../src/client/frames.ts'
import { computeFlowHighlight, computeViewNodes } from '../src/client/graph-tab-helpers.ts'
import * as edgePath from '../src/client/edge-path.ts'
import { GraphEdgeView } from '../src/client/GraphEdgeView.tsx'
import { GraphNodeView } from '../src/client/GraphNodeView.tsx'
import { GraphPanel } from '../src/client/GraphPanel.tsx'
import { GraphCanvas, GraphTab } from '../src/client/GraphTab.tsx'
import * as graphUi from '../src/client/index.ts'
import { zh } from '../src/client/locales.ts'
import {
  buildMemoryGraphDocument,
  consumePendingMemoryGraphs,
  dispatchMemoryGraphProjection,
  enqueuePendingMemoryGraph,
  ensureMemoryGraphQueueInstalled,
  hasPendingMemoryGraphs,
  MEMORY_GRAPH_PROJECT_EVENT,
  readMemoryGraphProjectEvent,
  resetPendingMemoryGraphs,
  subscribePendingMemoryGraphs,
  toClientGraphFile,
} from '../src/client/memory-graph-queue.ts'
import { getGraphSessionStore, resetGraphSessionStores } from '../src/client/session-store.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type CanvasProps = ComponentProps<typeof GraphTab>
type SessionState = Parameters<Parameters<CanvasProps['useSessions']>[0]>[0]
type WorkspaceState = Parameters<Parameters<CanvasProps['useWorkspaces']>[0]>[0]
type TabInfo = ReturnType<CanvasProps['useTabInfo']>

const emptySessions: SessionState = { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }
const emptyWorkspaces: WorkspaceState = {
  items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
}
type SessionStatusSnapshot = Parameters<Parameters<GlobalStandardProps['useSessionStatus']>[0]>[0]
const emptySessionStatus: SessionStatusSnapshot = new Map()

function unboundHook(): never {
  throw new Error('Test fixture has no backing source for this hook')
}

const lightTheme = Object.freeze({ id: 'light', colorScheme: 'light' as const, tokens: Object.freeze({}) })
const defaultThemeSnapshot = Object.freeze({
  preference: 'light' as const,
  fontSizes: Object.freeze({ text: 14, code: 11, terminal: 13 }),
  fontFamilies: Object.freeze({ text: '', code: '', terminal: '' }),
  active: lightTheme,
  themes: Object.freeze([lightTheme]),
  revision: 0,
})

const standardProps: GlobalStandardProps = {
  usePanelInfo: select => select({ activePanelId: null }),
  useRemoteAccess: () => true,
  useSessions: select => select(emptySessions),
  useSessionStatus: select => select(emptySessionStatus),
  useSessionRetainInfo: unboundHook,
  useSessionAccess: () => true,
  useWorkspaces: select => select(emptyWorkspaces),
  useWorkspaceAccess: () => true,
  useResource: () => ({ status: 'none', value: undefined, failure: undefined }),
  useContextMenu: () => ({ getTriggerProps: (_target, handlers) => handlers ?? {} }),
  useMediaQuery: () => false,
  useMobile: () => false,
  useDocumentPortal: () => ({ children }) => children,
  useDocumentViewport: () => ({ width: 1024, height: 768 }),
  useTheme: select => select(defaultThemeSnapshot),
}

const sessionProps: Omit<SessionStandardProps, 'sessionId'> = {
  useSession: unboundHook,
  useProjection: () => undefined,
  useAccess: () => true,
  useConversation: unboundHook,
  useChat: unboundHook,
  useTrajectory: unboundHook,
  useInput: unboundHook,
  inputActions: {
    insertQuote: () => false,
    captureInsertion: unboundHook,
    insertText: unboundHook,
    setDraft: unboundHook,
    persistDraft: unboundHook,
    addAttachments: unboundHook,
    removeAttachment: unboundHook,
    pruneAttachments: unboundHook,
    submit: unboundHook,
  },
}

const tabInfo: TabInfo = {
  sidebar: { expanded: true, fullscreen: false },
  panel: { id: 'graph-pane' as TabInfo['panel']['id'], isFloating: false },
  tab: {
    id: 'graph-tab' as TabInfo['tab']['id'],
    kind: 'avenlo-graph',
    contentId: 'sidebar://avenlo-graph',
    title: 'Graph',
    visible: true,
    navigation: { address: 'sidebar://avenlo-graph', params: undefined, revision: 0 },
    signal: new AbortController().signal,
    actions: { bindCommands: () => () => {}, openResource: unboundHook, openTab: unboundHook, close: unboundHook },
  },
}

class TestDOMMatrixReadOnly {
  m22 = 1
}

class TestResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function emptyStream<T>(): RemoteStreamHandle<T, never> {
  return {
    send(_item: never): void {},
    end(): void {},
    dispose(): void {},
    async *[Symbol.asyncIterator]() {},
  }
}

interface MockGraphHostOptions {
  readonly openTab: ReturnType<typeof vi.fn>
  readonly getMountedSession: () => SessionId | undefined
  readonly layout?: {
    readonly panelInfo: { getSnapshot: () => { activePanelId: string | null }; subscribe: () => () => void }
    readonly selectPanel: ReturnType<typeof vi.fn>
  }
}

async function mountMockGraphHost(options: MockGraphHostOptions): Promise<Context> {
  const ctx = new Context()
  class MockAvenloGraphService extends Service {
    constructor(owner: Context) { super(owner, 'remote:avenloGraph') }
    update = vi.fn(async (): Promise<RemoteResult<void>> => ({ ok: true, value: undefined }))
    clear = vi.fn(async (): Promise<RemoteResult<void>> => ({ ok: true, value: undefined }))
    current = vi.fn(async () => ({ ok: true as const, value: null }))
    watch = vi.fn(() => emptyStream<null>())
    watchWrites = vi.fn(() => emptyStream<never>())
    listGraphs = vi.fn(async () => ({ ok: true as const, value: [] }))
    listGraphSummaries = vi.fn(async () => ({ ok: true as const, value: [] }))
    readGraph = vi.fn(async () => ({ ok: true as const, value: { path: '', text: '', sha256: '', updatedAt: 0 } }))
    createChildGraph = vi.fn(async () => ({ ok: true as const, value: { path: '', text: '', sha256: '', updatedAt: 0 } }))
    prepareEdit = vi.fn(async () => ({ ok: true as const, value: { path: '', baseSha256: '' } }))
    commitEdit = vi.fn(async () => ({ ok: true as const, value: { path: '', sha256: '', updatedAt: 0 } }))
    saveAttachment = vi.fn(async () => ({ ok: true as const, value: { id: 'a', name: 'a.txt', size: 1, mime: 'text/plain', sha256: 'a'.repeat(64) } }))
    readAttachment = vi.fn(async () => ({ ok: true as const, value: { name: 'a.txt', data: new Uint8Array() } }))
    renameGraph = vi.fn(async () => ({ ok: true as const, value: { oldPath: '', newPath: '', updatedRefs: 0 } }))
  }
  class MockRemoteService extends Service {
    constructor() { super(ctx, 'remote') }
    async $mount(_contribution: TypertRemoteContribution): Promise<() => Promise<void>> {
      const nsFiber = ctx.plugin({
        name: 'remote:avenloGraph',
        apply(subCtx) {
          new MockAvenloGraphService(subCtx)
        },
      })
      await nsFiber
      return async () => { await nsFiber.dispose() }
    }
  }

  new MockRemoteService()
  const locale = new LocaleRuntime(ctx)
  ctx.provide('locale', locale)
  const provideHostService: (name: string, value: unknown) => void = (name, value) => {
    ctx.provide(name, value)
  }
  provideHostService('sessions', {
    using: vi.fn(),
    list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} },
  })
  provideHostService('uiSession', {
    adapter: { current: { getSnapshot: () => ({ key: undefined, hooks: {}, keyedHooks: {}, props: {} }), subscribe: () => () => {} } },
  })
  provideHostService('sidebarRight', {
    openTab: options.openTab,
    mounted: { getSnapshot: options.getMountedSession, subscribe: () => () => {} },
  })
  provideHostService('sidebarRightTabs', { register: () => () => {} })
  if (options.layout !== undefined) {
    provideHostService('layout', options.layout)
  }
  await ctx.plugin(SlotRegistry)
  const registerSlot: (def: unknown, comp: unknown) => void = (def, comp) => {
    Reflect.apply(ctx.slots.register, ctx.slots, [def, comp])
  }
  registerSlot({
    name: 'root',
    children: {
      'sidebar.right.pane.tab': { kind: 'keyed', scope: 'session' },
      main: { kind: 'keyed', scope: 'root' },
      'sidebar.panellist': { kind: 'list', scope: 'root' },
      'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
      'conversation.input.left': { kind: 'list', scope: 'session' },
    },
  }, () => null)
  return ctx
}

describe('Memory->Graph buffered queue, extra.memoryMeta roundtrip, and 60fps perf', () => {
  let container: HTMLDivElement
  let root: Root | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    ensureMemoryGraphQueueInstalled()
    resetPendingMemoryGraphs()
    resetGraphSessionStores()
    localStorage.clear()
    if (typeof window.DOMMatrixReadOnly === 'undefined') {
      Object.defineProperty(window, 'DOMMatrixReadOnly', {
        configurable: true,
        writable: true,
        value: TestDOMMatrixReadOnly,
      })
    }
    if (typeof window.ResizeObserver === 'undefined') {
      Object.defineProperty(window, 'ResizeObserver', {
        configurable: true,
        writable: true,
        value: TestResizeObserver,
      })
    }
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (root !== undefined) {
      const mounted = root
      root = undefined
      act(() => { mounted.unmount() })
    }
    container.remove()
    resetPendingMemoryGraphs()
    resetGraphSessionStores()
    vi.restoreAllMocks()
  })

  it('buffers pre-mount { records, title } projections, opens sidebar tab, and renders on delayed GraphTab mount', async () => {
    const rawMemoryRecords = [
      {
        id: 'mem-1',
        text: 'Use strict schema boundaries at external IPC entry points',
        scene: 'Architecture',
        topic: 'Security',
        trustTier: 'T0_OWNER',
        derivedFrom: ['mem-2'],
        beliefState: { updatedAt: '2026-12-10T10:00:00Z' },
        source: { kind: 'session', detail: 'session-arch-1' },
      },
      {
        id: 'mem-2',
        text: 'Validate path canonicalization before file access',
        scene: 'Architecture',
        topic: 'FS',
        trustTier: 'T3_UNTRUSTED',
        updatedAt: '2026-12-09T09:00:00Z',
      },
    ]

    window.dispatchEvent(new CustomEvent(MEMORY_GRAPH_PROJECT_EVENT, {
      detail: {
        records: rawMemoryRecords,
        title: 'Cold-Start Memory Replay',
      },
    }))

    expect(hasPendingMemoryGraphs()).toBe(true)

    const openTab = vi.fn()
    const ctx = await mountMockGraphHost({
      openTab,
      getMountedSession: () => 'delayed-mount-session' as SessionId,
    })
    const uiFiber = ctx.plugin(graphUi)
    try {
      await uiFiber
      await vi.waitFor(() => {
        expect(openTab).toHaveBeenCalledWith('avenlo-graph')
      })

      // Queue was NOT consumed yet because GraphTab has not mounted yet
      expect(hasPendingMemoryGraphs()).toBe(true)

      root = createRoot(container)
      const sessionId = 'delayed-mount-session' as SessionId
      const store = getGraphSessionStore(sessionId, zh.fileName)
      const messages = new Map(Object.entries(zh))
      act(() => {
        root?.render(
          <GraphTab
            {...standardProps}
            {...sessionProps}
            sessionId={sessionId}
            t={(key: string) => messages.get(key) ?? key}
            useTabInfo={() => tabInfo}
          />,
        )
      })

      await vi.waitFor(() => {
        expect(hasPendingMemoryGraphs()).toBe(false)
        const state = store.getState()
        expect(state.fileName).toBe('Cold-Start Memory Replay')
        const node1 = state.nodes.find(n => n.id === 'mem-1')
        const node2 = state.nodes.find(n => n.id === 'mem-2')
        expect(node1?.data.certainty).toBe('verified')
        expect(node2?.data.certainty).toBe('uncertain')
        expect(state.edges.some(e => e.source === 'mem-1' && e.target === 'mem-2')).toBe(true)
      })

      // Also verify subsequent { graph } dispatch after mount updates immediately
      openTab.mockClear()
      const laterDoc = buildMemoryGraphDocument([
        { id: 'mem-3', text: 'Follow-up node', scene: 'Runtime', trustTier: 'verified' },
      ], { name: 'Follow-Up Graph' })
      act(() => {
        dispatchMemoryGraphProjection(laterDoc, { name: 'Follow-Up Graph', openGraphTab: false })
      })
      await vi.waitFor(() => {
        expect(store.getState().fileName).toBe('Follow-Up Graph')
        expect(store.getState().nodes.some(n => n.id === 'mem-3')).toBe(true)
      })
      expect(openTab).toHaveBeenCalledWith('avenlo-graph')
      expect(consumePendingMemoryGraphs()).toHaveLength(0)

      await uiFiber.dispose()
    } finally {
      await ctx.fiber.dispose()
      expect(typeof graphRemote.package).toBe('string')
    }
  })

  it('keeps extra.memoryMeta flat (never extra.extra.memoryMeta) across toClientGraphFile, parseGraph, and fromGraph', () => {
    const entries: readonly MemoryProjectionEntryDto[] = [
      {
        id: 'mem-flat-1',
        text: 'Flat metadata node',
        scene: 'Core',
        topic: 'Storage',
        tags: ['atomic'],
        trustTier: 'verified',
      },
    ]
    const built = buildMemoryGraphDocument(entries, { name: 'Flat Meta Graph' })
    const rawBuiltNode = built.nodes.find(n => n.id === 'mem-flat-1')
    expect(rawBuiltNode?.extra).toBeDefined()
    expect(rawBuiltNode?.extra?.memoryMeta).toBeDefined()
    expect(rawBuiltNode?.extra?.extra).toBeUndefined()

    const reparsed = parseGraph(JSON.stringify(built))
    assert(reparsed !== null)
    const parsedNode = reparsed.nodes.find(n => n.id === 'mem-flat-1')
    expect(parsedNode?.extra?.memoryMeta).toMatchObject({ memoryId: 'mem-flat-1', scene: 'Core' })
    expect(parsedNode?.extra?.extra).toBeUndefined()

    const captured: Array<ReturnType<typeof readMemoryGraphProjectEvent>> = []
    const onEvent = (event: Event): void => { captured.push(readMemoryGraphProjectEvent(event)) }
    window.addEventListener(MEMORY_GRAPH_PROJECT_EVENT, onEvent)
    try {
      dispatchMemoryGraphProjection(entries, { name: 'Dispatched Flat Meta' })
    } finally {
      window.removeEventListener(MEMORY_GRAPH_PROJECT_EVENT, onEvent)
    }
    const eventDetail = captured[0]
    assert(eventDetail !== undefined)
    const eventNode = eventDetail.graph.nodes.find(n => n.id === 'mem-flat-1')
    expect(eventNode?.extra?.memoryMeta).toMatchObject({ memoryId: 'mem-flat-1' })
    expect(eventNode?.extra?.extra).toBeUndefined()

    const serialized = fromGraph(toNodes(eventDetail.graph), toEdges(eventDetail.graph))
    const reParsedSerialized = parseGraph(JSON.stringify(serialized))
    assert(reParsedSerialized !== null)
    const roundTripNode = reParsedSerialized.nodes.find(n => n.id === 'mem-flat-1')
    expect(roundTripNode?.extra?.memoryMeta).toMatchObject({ memoryId: 'mem-flat-1', scene: 'Core' })
    expect(roundTripNode?.extra?.extra).toBeUndefined()

    // Ensure direct toClientGraphFile preserves memoryMeta cleanly too
    const clientFile = toClientGraphFile({
      format: 'avenlo-graph',
      version: 1,
      name: 'Direct Doc',
      graphType: 'knowledge',
      nodes: [{
        id: 'direct-1',
        label: 'Direct',
        x: 10,
        y: 20,
        memoryMeta: { memoryId: 'direct-1', scene: 'Test', trustTier: 'verified', freshness: 'fresh', stale: false },
      }],
      edges: [],
    })
    expect(clientFile.nodes[0]?.extra?.memoryMeta).toMatchObject({ memoryId: 'direct-1' })
    expect(clientFile.nodes[0]?.extra?.extra).toBeUndefined()
  })

  it('preserves inactive node references in computeViewNodes, hoists Intl.Segmenter, and isolates edge hover renders', () => {
    const sampleNodes: AnyGraphNode[] = [
      { id: 'n1', type: 'graph', position: { x: 0, y: 0 }, data: { label: 'Node 1' } },
      { id: 'n2', type: 'graph', position: { x: 280, y: 0 }, data: { label: 'Node 2' } },
      { id: 'n3', type: 'graph', position: { x: 560, y: 0 }, data: { label: 'Node 3' } },
      { id: 'n4', type: 'graph', position: { x: 0, y: 240 }, data: { label: 'Node 4' } },
      { id: 'n5', type: 'graph', position: { x: 280, y: 240 }, data: { label: 'Node 5' } },
    ]
    const sampleEdges: GraphEdge[] = [
      { id: 'e1', source: 'n1', target: 'n2', type: 'smoothstep' },
      { id: 'e2', source: 'n2', target: 'n3', type: 'smoothstep' },
      { id: 'e3', source: 'n4', target: 'n5', type: 'smoothstep' },
    ]

    expect(computeFlowHighlight(sampleNodes, sampleEdges, null, '')).toBe(EMPTY_GRAPH_FLOW_HIGHLIGHT)
    const viewUnchanged = computeViewNodes(sampleNodes, '', new Set(), undefined, EMPTY_GRAPH_FLOW_HIGHLIGHT)
    expect(viewUnchanged).toBe(sampleNodes)

    // Fine-grained edge hover: hovering n2 after n1 only flips edges whose lit/dim state actually changes
    const store = new FlowHighlightStore()
    const renderCounts = { e1: 0, e2: 0, e3: 0 }
    const TrackedEdge = React.memo(function TrackedEdge(props: React.ComponentProps<typeof GraphEdgeView>) {
      return (
        <React.Profiler
          id={props.id}
          onRender={() => {
            if (props.id === 'e1' || props.id === 'e2' || props.id === 'e3') {
              renderCounts[props.id] += 1
            }
          }}
        >
          <GraphEdgeView {...props} />
        </React.Profiler>
      )
    })

    root = createRoot(container)
    const hintsSpy = vi.spyOn(edgePath, 'buildGraphEdgeRoutingHints')
    const routeSpy = vi.spyOn(edgePath, 'computeOrthogonalEdgePath')
    const assocEdgeData = { kind: 'association' as const }
    const renderEdgesScene = (nodes: AnyGraphNode[], dragging: boolean) => (
      <EdgeDraggingContext.Provider value={dragging}>
        <FlowHighlightStoreContext.Provider value={store}>
          <ReactFlowProvider>
            <ReactFlow width={800} height={600} nodes={nodes} edges={sampleEdges} fitView={false}>
              <svg width="800" height="600" aria-hidden="true">
                <TrackedEdge id="e1" source="n1" target="n2" sourceX={100} sourceY={40} targetX={280} targetY={40} sourcePosition={Position.Right} targetPosition={Position.Left} selected={false} animated={false} data={assocEdgeData} sourceHandleId={null} targetHandleId={null} selectable deletable />
                <TrackedEdge id="e2" source="n2" target="n3" sourceX={380} sourceY={40} targetX={560} targetY={40} sourcePosition={Position.Right} targetPosition={Position.Left} selected={false} animated={false} data={assocEdgeData} sourceHandleId={null} targetHandleId={null} selectable deletable />
                <TrackedEdge id="e3" source="n4" target="n5" sourceX={100} sourceY={280} targetX={280} targetY={280} sourcePosition={Position.Right} targetPosition={Position.Left} selected={false} animated={false} data={assocEdgeData} sourceHandleId={null} targetHandleId={null} selectable deletable />
              </svg>
            </ReactFlow>
          </ReactFlowProvider>
        </FlowHighlightStoreContext.Provider>
      </EdgeDraggingContext.Provider>
    )
    act(() => { root?.render(renderEdgesScene(sampleNodes, false)) })
    expect(hintsSpy).toHaveBeenCalled()

    // Style/selection-only node updates must keep geometry layoutVersion invariant and perform 0 edge re-scans/re-routes.
    hintsSpy.mockClear()
    routeSpy.mockClear()
    const countsBeforeStyleMutation = { ...renderCounts }
    const styleOnlyNodes = sampleNodes.map(n => (
      n.id === 'n1' ? { ...n, selected: true, style: { opacity: 0.7 } } : n
    ))
    act(() => { root?.render(renderEdgesScene(styleOnlyNodes, false)) })
    expect(hintsSpy).not.toHaveBeenCalled()
    expect(routeSpy).not.toHaveBeenCalled()
    expect(renderCounts).toEqual(countsBeforeStyleMutation)

    const initialCounts = { ...renderCounts }
    // Hover n1: e1 & e2 become 'lit', e3 becomes 'dim' -> all 3 leave 'none'
    act(() => {
      store.setHighlight(computeFlowHighlight(sampleNodes, sampleEdges, 'n1', ''))
    })
    expect(renderCounts.e1).toBe(initialCounts.e1 + 1)
    expect(renderCounts.e2).toBe(initialCounts.e2 + 1)
    expect(renderCounts.e3).toBe(initialCounts.e3 + 1)
    expect(container.querySelectorAll('.react-flow__edge-path').length).toBeGreaterThanOrEqual(3)

    // Hover n4: e1 & e2 flip lit->dim, e3 flips dim->lit; then hover n5: NONE flip so 0 re-renders!
    act(() => {
      store.setHighlight(computeFlowHighlight(sampleNodes, sampleEdges, 'n4', ''))
    })
    const countsAfterHoverN4 = { ...renderCounts }
    act(() => {
      store.setHighlight(computeFlowHighlight(sampleNodes, sampleEdges, 'n5', ''))
    })
    expect(renderCounts).toEqual(countsAfterHoverN4)

    // While dragging, full-graph buildGraphEdgeRoutingHints rebuild is skipped across frames and settles once on stop
    hintsSpy.mockClear()
    const movedNodes = sampleNodes.map(n => (n.id === 'n4' ? { ...n, position: { x: 80, y: 240 } } : n))
    act(() => { root?.render(renderEdgesScene(movedNodes, true)) })
    expect(hintsSpy).not.toHaveBeenCalled()
    act(() => { root?.render(renderEdgesScene(movedNodes, false)) })
    expect(hintsSpy).toHaveBeenCalledTimes(1)

    // Verify GraphNodeView renders glyph zoom tier cleanly without calling Intl.Segmenter constructor per render
    const segmenterSpy = vi.spyOn(Intl, 'Segmenter')
    const glyphView = (zoom: number) => (
      <ReactFlowProvider>
        <ReactFlow width={400} height={300} nodes={[]} edges={[]} defaultViewport={{ x: 0, y: 0, zoom }} minZoom={0.04} fitView={false}>
          <GraphNodeView
            id="g1"
            type="graph"
            data={{ label: 'Alpha' }}
            selected={false}
            isConnectable
            zIndex={0}
            dragging={false}
            draggable
            selectable
            deletable
            positionAbsoluteX={0}
            positionAbsoluteY={0}
          />
        </ReactFlow>
      </ReactFlowProvider>
    )
    act(() => { root?.render(glyphView(0.15)) })
    act(() => { root?.render(glyphView(0.14)) })
    expect(segmenterSpy).not.toHaveBeenCalled()
  })

  it('opens main GraphPanel safely from global panels or without a session and renders projected memory graphs', async () => {
    let shouldThrowOpenTab = true
    const openTab = vi.fn(() => {
      if (shouldThrowOpenTab) {
        throw new Error('sidebarRight: no session surface is mounted')
      }
    })
    const selectPanel = vi.fn()
    let mountedSession: SessionId | undefined = undefined
    let activePanelId: string | null = null

    const ctx = await mountMockGraphHost({
      openTab,
      getMountedSession: () => mountedSession,
      layout: {
        panelInfo: { getSnapshot: () => ({ activePanelId }), subscribe: () => () => {} },
        selectPanel,
      },
    })
    const uiFiber = ctx.plugin(graphUi)
    const uncaughtErrors: unknown[] = []
    const onWindowError = (event: ErrorEvent): void => {
      uncaughtErrors.push(event.error ?? event.message)
    }
    window.addEventListener('error', onWindowError)

    try {
      await uiFiber

      // Wait for async MockRemoteService -> registerGraphUi injection to register slots & window listeners.
      await vi.waitFor(() => {
        expect(ctx.slots.entries('main').some(entry => entry.options.key === 'avenlo-graph-panel')).toBe(true)
      })

      root = createRoot(container)
      const messages = new Map(Object.entries(zh))
      await act(async () => {
        root?.render(
          <GraphPanel
            {...standardProps}
            t={(key: string) => messages.get(key) ?? key}
          />,
        )
        await Promise.resolve()
      })
      expect(container.textContent).toContain(zh.panelNeedsSession)

      // 1. Companion / Global Memory view without any open session (`sidebarRight.mounted === undefined`)
      await act(async () => {
        window.dispatchEvent(new CustomEvent(MEMORY_GRAPH_PROJECT_EVENT, {
          detail: {
            records: [
              { id: 'mem-global-1', text: 'Global memory root insight', scene: 'Companion', trustTier: 'T0_OWNER' },
            ],
            title: 'Global Companion Memory',
          },
        }))
        window.dispatchEvent(new CustomEvent('avenlo:open-graph-tab'))
        await Promise.resolve()
      })

      expect(uncaughtErrors).toEqual([])
      expect(openTab).not.toHaveBeenCalled()
      expect(selectPanel).toHaveBeenCalledWith('avenlo-graph-panel')

      const standaloneStore = getGraphSessionStore('__avenlo_memory_graph__', zh.fileName)
      await vi.waitFor(() => {
        expect(hasPendingMemoryGraphs()).toBe(false)
        expect(standaloneStore.getState().fileName).toBe('Global Companion Memory')
        expect(standaloneStore.getState().nodes.some(n => n.id === 'mem-global-1')).toBe(true)
        expect(container.textContent).not.toContain(zh.panelNeedsSession)
      })

      // 2. Even when a session IS mounted (`sidebarRight.mounted !== undefined`), if a global panel covers rightbar
      //    (`activePanelId !== null`), `openMemoryGraphSurface` MUST route to main GraphPanel instead of `openTab`!
      selectPanel.mockClear()
      mountedSession = 'covered-session' as SessionId
      activePanelId = 'avenlo-companion'
      await act(async () => {
        window.dispatchEvent(new CustomEvent('avenlo:open-graph-tab'))
        await Promise.resolve()
      })
      expect(uncaughtErrors).toEqual([])
      expect(openTab).not.toHaveBeenCalled()
      expect(selectPanel).toHaveBeenCalledWith('avenlo-graph-panel')

      // 3. Once global panel closes (`activePanelId === null`) and session surface IS mounted, open rightbar tab.
      selectPanel.mockClear()
      shouldThrowOpenTab = false
      activePanelId = null
      await act(async () => {
        window.dispatchEvent(new CustomEvent('avenlo:open-graph-tab'))
        await Promise.resolve()
      })
      expect(openTab).toHaveBeenCalledWith('avenlo-graph')
      expect(selectPanel).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('error', onWindowError)
      await uiFiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('isolates throwing subscribers inside emitQueueChange with console.warn without blocking subsequent listeners', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const healthyListener = vi.fn()
    const offBroken = subscribePendingMemoryGraphs(() => {
      throw new Error('broken-subscriber-boom')
    })
    const offHealthy = subscribePendingMemoryGraphs(healthyListener)

    try {
      const doc = buildMemoryGraphDocument([
        { id: 'mem-iso-1', text: 'Subscriber fault isolation', scene: 'Queue', trustTier: 'verified' },
      ], { name: 'Isolation Graph' })
      expect(() => {
        enqueuePendingMemoryGraph({ graph: doc, title: 'Isolation Graph' })
      }).not.toThrow()
      expect(warnSpy).toHaveBeenCalled()
      expect(healthyListener).toHaveBeenCalledTimes(1)
    } finally {
      offBroken()
      offHealthy()
    }
  })

  it('routes GraphEdgeView edges connected to a collapsed Frame using COLLAPSED_FRAME_HEIGHT (44px) instead of stale 320px', async () => {
    const collapsedFrame: GraphFrameNode = {
      id: 'frame-collapsed',
      type: 'frame',
      position: { x: 0, y: 0 },
      width: 500,
      height: 320,
      measured: { width: 500, height: 320 },
      data: { label: 'Collapsed Frame', color: 'violet', carry: true, collapsed: true },
    }
    const belowNode: AnyGraphNode = {
      id: 'below-node',
      type: 'graph',
      position: { x: 150, y: 120 },
      width: 200,
      height: 80,
      measured: { width: 200, height: 80 },
      data: { label: 'Below Node' },
    }
    const edge: GraphEdge = {
      id: 'e-frame-below',
      source: 'frame-collapsed',
      target: 'below-node',
      type: 'smoothstep',
    }

    root = createRoot(container)
    await act(async () => {
      root?.render(
        <ReactFlowProvider>
          <ReactFlow
            width={800}
            height={600}
            nodes={[collapsedFrame, belowNode]}
            edges={[edge]}
            fitView={false}
          >
            <svg width="800" height="600" aria-hidden="true">
              <GraphEdgeView
                id="e-frame-below"
                source="frame-collapsed"
                target="below-node"
                sourceX={500}
                sourceY={160}
                targetX={150}
                targetY={160}
                sourcePosition={Position.Right}
                targetPosition={Position.Left}
                selected={false}
                animated={false}
                data={{ kind: 'association' }}
                sourceHandleId={null}
                targetHandleId={null}
                selectable
                deletable
              />
            </svg>
          </ReactFlow>
        </ReactFlowProvider>,
      )
      await Promise.resolve()
    })

    const pathEl = container.querySelector<SVGPathElement>('path.react-flow__edge-path')
    const dAttr = pathEl?.getAttribute('d') ?? ''
    const startMatch = dAttr.match(/^M\s*([-\d.]+)[,\s]+([-\d.]+)/)
    expect(startMatch).not.toBeNull()
    expect(Number(startMatch?.[1])).toBeCloseTo(250, 1)
    expect(Number(startMatch?.[2])).toBeCloseTo(COLLAPSED_FRAME_HEIGHT, 1)
  })

  it('resets hoveredNodeId when the hovered node is deleted, hidden by collapsing its parent Frame, or replaced via syncGeneration bump', async () => {
    const sid = 'hovered-reset-session' as SessionId
    const store = getGraphSessionStore(sid, zh.fileName)
    const parentFrame: GraphFrameNode = {
      id: 'f-parent',
      type: 'frame',
      position: { x: 0, y: 0 },
      width: 500,
      height: 360,
      measured: { width: 500, height: 360 },
      data: { label: 'Parent Layer', color: 'violet', carry: true, collapsed: false },
    }
    const n1: AnyGraphNode = {
      id: 'n1',
      type: 'graph',
      position: { x: 40, y: 60 },
      width: 180,
      height: 80,
      measured: { width: 180, height: 80 },
      data: { label: 'Node One' },
    }
    const n2: AnyGraphNode = {
      id: 'n2',
      type: 'graph',
      position: { x: 640, y: 60 },
      width: 180,
      height: 80,
      measured: { width: 180, height: 80 },
      data: { label: 'Node Two' },
    }
    const e12: GraphEdge = { id: 'e12', source: 'n1', target: 'n2' }
    const n3: AnyGraphNode = {
      id: 'n3',
      type: 'graph',
      position: { x: 640, y: 260 },
      width: 180,
      height: 80,
      measured: { width: 180, height: 80 },
      data: { label: 'Node Three' },
    }

    store.setNodes([n1, n2, n3])
    store.setEdges([e12])

    root = createRoot(container)
    const messages = new Map(Object.entries(zh))
    await act(async () => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: string) => messages.get(key) ?? key}
            sessionId={sid}
            useSessions={standardProps.useSessions}
            useWorkspaces={standardProps.useWorkspaces}
          />
        </ReactFlowProvider>,
      )
      await Promise.resolve()
    })

    const hoverNode = (nodeId: string): void => {
      const nodeEl = container.querySelector<HTMLElement>(`.react-flow__node[data-id="${nodeId}"]`)
      expect(nodeEl).not.toBeNull()
      act(() => {
        nodeEl?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      })
    }
    const isDimmed = (nodeId: string): boolean => {
      const wrapper = container.querySelector<HTMLElement>(`.react-flow__node[data-id="${nodeId}"]`)
      return wrapper?.querySelector<HTMLElement>('[data-flow-highlight="dim"].avenlo-graph-flow-dim') !== null
    }

    // 1. Delete hovered node n1 -> n3 clears dim immediately, and restoring n1 does NOT resurrect old hover state
    hoverNode('n1')
    expect(isDimmed('n3')).toBe(true)
    act(() => {
      store.setNodes([n2, n3])
    })
    await vi.waitFor(() => {
      expect(isDimmed('n3')).toBe(false)
    })
    act(() => {
      store.setNodes([n1, n2, n3])
    })
    expect(isDimmed('n3')).toBe(false)

    // 2. Collapse parent Frame hiding n1 -> n3 clears dim, and re-expanding Frame keeps hoveredNodeId === null
    act(() => {
      store.setNodes([parentFrame, n1, n2, n3])
    })
    hoverNode('n1')
    expect(isDimmed('n3')).toBe(true)
    act(() => {
      store.setNodes([
        { ...parentFrame, data: { ...parentFrame.data, collapsed: true } },
        n1,
        n2,
        n3,
      ])
    })
    await vi.waitFor(() => {
      expect(isDimmed('n3')).toBe(false)
    })
    act(() => {
      store.setNodes([parentFrame, n1, n2, n3])
    })
    expect(isDimmed('n3')).toBe(false)

    // 3. Replace graph (`syncGeneration` bump) -> clears hoveredNodeId even if n1 ID still exists in new graph
    hoverNode('n1')
    expect(isDimmed('n3')).toBe(true)
    act(() => {
      store.replaceWithGraph(fromGraph([n1, n2, n3], [e12], 'Reloaded Graph'), 'Reloaded Graph')
    })
    await vi.waitFor(() => {
      expect(isDimmed('n3')).toBe(false)
    })
  })

  it('delivers O(degree) node/edge notifications via FlowHighlightStore.subscribeNode without cloning viewNodes', () => {
    const count = 120
    const nodes: AnyGraphNode[] = Array.from({ length: count }, (_, idx) => ({
      id: `n${String(idx)}`,
      type: 'graph',
      position: { x: idx * 200, y: 0 },
      data: { label: `Node ${String(idx)}` },
    }))
    const edges: GraphEdge[] = Array.from({ length: count - 1 }, (_, idx) => ({
      id: `e${String(idx)}`,
      source: `n${String(idx)}`,
      target: `n${String(idx + 1)}`,
      type: 'smoothstep',
    }))

    const store = new FlowHighlightStore()
    const nodeHits = new Map<string, number>()
    let activeHits = 0
    const unsubs: Array<() => void> = [
      store.subscribeActive(() => { activeHits += 1 }),
    ]
    for (const node of nodes) {
      unsubs.push(store.subscribeNode(node.id, () => {
        nodeHits.set(node.id, (nodeHits.get(node.id) ?? 0) + 1)
      }))
    }

    try {
      expect(store.isActive()).toBe(false)
      const hlA = computeFlowHighlight(nodes, edges, 'n10', '')
      expect(hlA.active).toBe(true)
      // computeViewNodes must NOT clone nodes when flowHighlight is active and search is empty.
      expect(computeViewNodes(nodes, '', new Set(), undefined, hlA)).toBe(nodes)

      store.setHighlight(hlA)
      expect(store.isActive()).toBe(true)
      expect(activeHits).toBe(1)
      expect(store.getNodeState('n10')).toBe('lit')
      expect(store.getNodeState('n11')).toBe('lit')
      expect(store.getNodeState('n90')).toBe('dim')

      // Transition to a distant hovered node n90: ONLY symmetric difference (O(degree)) notifies!
      nodeHits.clear()
      const hlB = computeFlowHighlight(nodes, edges, 'n90', '')
      store.setHighlight(hlB)
      expect(activeHits).toBe(1)
      expect(store.getNodeState('n10')).toBe('dim')
      expect(store.getNodeState('n90')).toBe('lit')
      expect(nodeHits.size).toBeLessThanOrEqual(10)
      expect(nodeHits.has('n50')).toBe(false)

      // Leaving highlight mode resets all nodes to 'none' and fires active listener once.
      store.setHighlight(EMPTY_GRAPH_FLOW_HIGHLIGHT)
      expect(store.isActive()).toBe(false)
      expect(activeHits).toBe(2)
      expect(store.getNodeState('n90')).toBe('none')
    } finally {
      for (const unsub of unsubs) unsub()
    }
  })
})
