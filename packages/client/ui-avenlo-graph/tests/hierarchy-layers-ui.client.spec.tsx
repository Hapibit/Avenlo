// @vitest-environment jsdom
import type {
  GraphFileWriteEvent, GraphSelectionState, GraphSummaryItem, GraphWorkspaceFilePayload,
} from '@deepseek-ai/dsh-avenlo-graph/types'
import type { RemoteStreamHandle } from '@deepseek-ai/dsh-typert-protocol'
import { ReactFlowProvider } from '@xyflow/react'
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GraphCanvas } from '../src/client/GraphTab.tsx'
import type { GraphFile } from '../src/client/graph.ts'
import { zh, type GraphKey } from '../src/client/locales.ts'
import type { GraphSelectionRemote } from '../src/client/selection-remote.ts'
import { setSessionDrafter, setSessionSender } from '../src/client/session-send.ts'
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

function emptyRemoteStream<T>(): RemoteStreamHandle<T | null, never> {
  return {
    send(_item: never): void {},
    end(): void {},
    dispose(): void {},
    async *[Symbol.asyncIterator]() {
      yield null
    },
  }
}

describe('Multi-layer hierarchical canvas UI, badges, breadcrumbs, and tree switcher', () => {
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
    resetGraphSessionStores()
    localStorage.clear()
    localStorage.setItem('avenlo.guide.seen', '1')
    setSessionSender(undefined)
    setSessionDrafter(undefined)
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    if (root !== undefined) {
      const mounted = root
      act(() => { mounted.unmount() })
      root = undefined
    }
    container.remove()
    resetGraphSessionStores()
    setSessionSender(undefined)
    setSessionDrafter(undefined)
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('renders clickable ↳ 子图 badges on nodes & frames, drills down on double-click, and renames leaf nodes on double-click', async () => {
    const sid = 'hierarchy-ui-drilldown'
    const workspaceId = 'a'.repeat(64)
    const rootPath = '.avenlo/graphs/docker.graph.json'
    const childPath = '.avenlo/graphs/containerd.graph.json'
    const frameChildPath = '.avenlo/graphs/network.graph.json'

    const rootDoc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Docker 架构总览',
      graphType: 'architecture',
      nodes: [
        {
          id: 'f-net',
          kind: 'frame',
          label: '① 网络模型',
          x: 0,
          y: 0,
          width: 480,
          height: 240,
          color: 'sky',
          carry: true,
          childGraph: frameChildPath,
        },
        {
          id: 'n-containerd',
          label: 'Containerd',
          x: 80,
          y: 80,
          childGraph: childPath,
        },
        {
          id: 'n-leaf',
          label: 'runc 叶子节点',
          x: 560,
          y: 80,
        },
      ],
      edges: [{ id: 'e1', source: 'n-containerd', target: 'n-leaf' }],
    }
    const childDoc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Containerd 内部原理',
      parentGraph: rootPath,
      parentNodeId: 'n-containerd',
      nodes: [{ id: 'n-shim', label: 'Shim V2', x: 100, y: 100 }],
      edges: [],
    }
    const netDoc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Bridge 网络详情',
      parentGraph: rootPath,
      parentNodeId: 'f-net',
      nodes: [{ id: 'n-veth', label: 'veth pair', x: 100, y: 100 }],
      edges: [],
    }

    const files = new Map<string, GraphWorkspaceFilePayload>([
      [rootPath, { filePath: rootPath, workspaceId, sha256: '1'.repeat(64), text: JSON.stringify(rootDoc) }],
      [childPath, { filePath: childPath, workspaceId, sha256: '2'.repeat(64), text: JSON.stringify(childDoc) }],
      [frameChildPath, { filePath: frameChildPath, workspaceId, sha256: '3'.repeat(64), text: JSON.stringify(netDoc) }],
    ])

    const remote: GraphSelectionRemote = {
      clear: async () => ({ ok: true, value: undefined }),
      current: async () => ({ ok: true, value: null }),
      update: async () => ({ ok: true, value: undefined }),
      watch: () => emptyRemoteStream<GraphSelectionState>(),
      watchWrites: () => emptyRemoteStream<GraphFileWriteEvent>(),
      readGraph: async (_s, path) => {
        const hit = files.get(path)
        if (hit === undefined) throw new Error(`missing ${path}`)
        return { ok: true, value: hit }
      },
      writeGraph: async (_s, filePath, text) => ({
        ok: true,
        value: { filePath, text, sha256: '9'.repeat(64), workspaceId },
      }),
      listGraphSummaries: async () => ({
        ok: true,
        value: [
          { filePath: rootPath, name: 'Docker 架构总览', nodeCount: 3, edgeCount: 1, updatedAt: 30 },
          {
            filePath: childPath,
            name: 'Containerd 内部原理',
            parentGraph: rootPath,
            parentNodeId: 'n-containerd',
            nodeCount: 1,
            edgeCount: 0,
            updatedAt: 20,
          },
          {
            filePath: frameChildPath,
            name: 'Bridge 网络详情',
            parentGraph: rootPath,
            parentNodeId: 'f-net',
            nodeCount: 1,
            edgeCount: 0,
            updatedAt: 10,
          },
        ],
      }),
    }

    const store = getGraphSessionStore(sid, zh.fileName)
    store.loadSynchronizedText(JSON.stringify(rootDoc), 'Docker 架构总览', {
      workspaceFilePath: rootPath,
      workspaceId,
      sha256: '1'.repeat(64),
    })

    await act(async () => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: GraphKey) => zh[key]}
            sessionId={sid}
            useSessions={select => select(emptySessionList)}
            useWorkspaces={select => select(emptyWorkspaces)}
            selection={remote}
            managedWrites
          />
        </ReactFlowProvider>,
      )
    })

    // Both standard card node and frame node render clickable ↳ 子图 badges with nodrag nopan!
    const badges = Array.from(container.querySelectorAll<HTMLButtonElement>('button[data-subgraph-badge]'))
    expect(badges.map(b => b.dataset.subgraphBadge).sort()).toEqual([childPath, frameChildPath].sort())
    for (const badge of badges) {
      expect(badge.className).toContain('nodrag')
      expect(badge.className).toContain('nopan')
      expect(badge.textContent).toContain(zh.subgraphBadge)
    }

    // Clicking the frame's ↳ 子图 badge drills down into frameChildPath!
    const frameBadge = badges.find(b => b.dataset.subgraphBadge === frameChildPath)
    await act(async () => {
      frameBadge?.click()
      await Promise.resolve()
    })
    expect(store.getState().workspaceFilePath).toBe(frameChildPath)
    expect(store.getState().fileName).toBe('Bridge 网络详情')

    // Return to root via ← 上一层 button: selects f-net!
    const upBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.returnToParentGraph}"]`)
    expect(upBtn).not.toBeNull()
    await act(async () => {
      upBtn?.click()
      await Promise.resolve()
    })
    expect(store.getState().workspaceFilePath).toBe(rootPath)
    expect(store.getState().nodes.find(n => n.id === 'f-net')?.selected).toBe(true)

    // Double-clicking a leaf node without childGraph selects it and opens Inspector for rename (stays on rootPath)
    const leafEl = container.querySelector<HTMLElement>('[data-id="n-leaf"]')
    expect(leafEl).not.toBeNull()
    await act(async () => {
      leafEl?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    expect(store.getState().workspaceFilePath).toBe(rootPath)
    expect(store.getState().nodes.find(n => n.id === 'n-leaf')?.selected).toBe(true)

    // Double-clicking a node WITH childGraph drills down into childPath!
    const containerdEl = container.querySelector<HTMLElement>('[data-id="n-containerd"]')
    expect(containerdEl).not.toBeNull()
    await act(async () => {
      containerdEl?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    expect(store.getState().workspaceFilePath).toBe(childPath)
    expect(store.getState().fileName).toBe('Containerd 内部原理')
  })

  it('reconstructs persistent multi-layer breadcrumbs after tab close/reopen, selects parentNodeId on return, and renders indented tree switcher', async () => {
    const sid = 'hierarchy-ui-breadcrumbs'
    const workspaceId = 'b'.repeat(64)
    const l1Path = '.avenlo/graphs/docker.graph.json'
    const l2Path = '.avenlo/graphs/containerd-a1b2c3d4.graph.json'
    const l3Path = '.avenlo/graphs/shim-e5f60718.graph.json'

    const l1Doc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Docker 架构总览',
      nodes: [
        { id: 'n-cli', label: 'CLI', x: 0, y: 0 },
        { id: 'n-containerd', label: 'Containerd', x: 300, y: 0, childGraph: l2Path },
      ],
      edges: [{ id: 'e1', source: 'n-cli', target: 'n-containerd' }],
    }
    const l2Doc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Containerd 内部原理',
      parentGraph: l1Path,
      parentNodeId: 'n-containerd',
      nodes: [
        { id: 'n-grpc', label: 'gRPC', x: 0, y: 0 },
        { id: 'n-shim', label: 'Shim 模型', x: 300, y: 0, childGraph: l3Path },
      ],
      edges: [{ id: 'e2', source: 'n-grpc', target: 'n-shim' }],
    }
    const l3Doc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Shim 进程模型',
      parentGraph: l2Path,
      parentNodeId: 'n-shim',
      nodes: [{ id: 'n-runc', label: 'runc', x: 100, y: 80 }],
      edges: [],
    }

    const summaries: GraphSummaryItem[] = [
      { filePath: l1Path, name: 'Docker 架构总览', nodeCount: 2, edgeCount: 1, updatedAt: 100 },
      {
        filePath: l2Path,
        name: 'Containerd 内部原理',
        parentGraph: l1Path,
        parentNodeId: 'n-containerd',
        nodeCount: 2,
        edgeCount: 1,
        updatedAt: 200,
      },
      {
        filePath: l3Path,
        name: 'Shim 进程模型',
        parentGraph: l2Path,
        parentNodeId: 'n-shim',
        nodeCount: 1,
        edgeCount: 0,
        updatedAt: 300,
      },
    ]

    const files = new Map<string, GraphWorkspaceFilePayload>([
      [l1Path, { filePath: l1Path, workspaceId, sha256: '1'.repeat(64), text: JSON.stringify(l1Doc) }],
      [l2Path, { filePath: l2Path, workspaceId, sha256: '2'.repeat(64), text: JSON.stringify(l2Doc) }],
      [l3Path, { filePath: l3Path, workspaceId, sha256: '3'.repeat(64), text: JSON.stringify(l3Doc) }],
    ])

    const remote: GraphSelectionRemote = {
      clear: async () => ({ ok: true, value: undefined }),
      current: async () => ({ ok: true, value: null }),
      update: async () => ({ ok: true, value: undefined }),
      watch: () => emptyRemoteStream<GraphSelectionState>(),
      watchWrites: () => emptyRemoteStream<GraphFileWriteEvent>(),
      readGraph: async (_s, path) => {
        const hit = files.get(path)
        if (hit === undefined) throw new Error(`missing ${path}`)
        return { ok: true, value: hit }
      },
      writeGraph: async (_s, filePath, text) => ({
        ok: true,
        value: { filePath, text, sha256: '8'.repeat(64), workspaceId },
      }),
      listGraphSummaries: async () => ({ ok: true, value: summaries }),
    }

    // Mount directly on Layer 3 with empty component trail (simulating page refresh or tab close/reopen!)
    const store = getGraphSessionStore(sid, zh.fileName)
    store.loadSynchronizedText(JSON.stringify(l3Doc), 'Shim 进程模型', {
      workspaceFilePath: l3Path,
      workspaceId,
      sha256: '3'.repeat(64),
    })

    await act(async () => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: GraphKey) => zh[key]}
            sessionId={sid}
            useSessions={select => select(emptySessionList)}
            useWorkspaces={select => select(emptyWorkspaces)}
            selection={remote}
            managedWrites
          />
        </ReactFlowProvider>,
      )
      await Promise.resolve()
    })

    const breadcrumb = container.querySelector('nav')
    expect(breadcrumb).not.toBeNull()
    expect(breadcrumb?.textContent).toContain(zh.returnUpOneLevel)
    expect(breadcrumb?.textContent).toContain('Docker 架构总览')
    expect(breadcrumb?.textContent).toContain('Containerd 内部原理')
    expect(breadcrumb?.textContent).toContain('Shim 进程模型')
    expect(breadcrumb?.textContent).not.toContain('a1b2c3d4')
    expect(breadcrumb?.textContent).not.toContain('e5f60718')

    // Open multi-graph switcher menu: verify indented tree hierarchy (depths 0, 1, 2)!
    const switcherBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.workspaceGraphFiles}"]`)
    await act(async () => {
      switcherBtn?.click()
      await Promise.resolve()
    })
    const treeRows = Array.from(document.body.querySelectorAll<HTMLElement>('[data-tree-depth]'))
    expect(treeRows.map(row => [row.dataset.treeDepth, row.dataset.graphPath])).toEqual([
      ['0', l1Path],
      ['1', l2Path],
      ['2', l3Path],
    ])

    // Click ← 上一层 in breadcrumb: navigates to L2 and auto-selects parentNodeId ("n-shim")!
    const backBtn = breadcrumb?.querySelector<HTMLButtonElement>('button[data-breadcrumb-up]')
    expect(backBtn).not.toBeNull()
    await act(async () => {
      backBtn?.click()
      await Promise.resolve()
    })
    expect(store.getState().workspaceFilePath).toBe(l2Path)
    expect(store.getState().nodes.find(n => n.id === 'n-shim')?.selected).toBe(true)

    // Click L1 ("Docker 架构总览") ancestor button: navigates to L1 and auto-selects "n-containerd"!
    const l1Crumb = Array.from(container.querySelectorAll<HTMLButtonElement>('nav button'))
      .find(btn => btn.textContent === 'Docker 架构总览')
    expect(l1Crumb).toBeDefined()
    await act(async () => {
      l1Crumb?.click()
      await Promise.resolve()
    })
    expect(store.getState().workspaceFilePath).toBe(l1Path)
    expect(store.getState().nodes.find(n => n.id === 'n-containerd')?.selected).toBe(true)
  })

  it('exposes hierarchy + interactive explain actions across NodeMenu, SelectionToolbar, and Inspector (including frames)', async () => {
    const sid = 'hierarchy-ui-actions'
    const workspaceId = 'c'.repeat(64)
    const rootPath = '.avenlo/graphs/docker.graph.json'

    const doc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Docker 架构总览',
      graphType: 'architecture',
      nodes: [
        { id: 'f-runtime', kind: 'frame', label: '运行时区域', x: 0, y: 0, width: 500, height: 260, color: 'violet', carry: true },
        { id: 'n-daemon', label: 'dockerd', x: 60, y: 80, parentId: 'f-runtime' },
        { id: 'n-containerd', label: 'containerd', x: 360, y: 80, parentId: 'f-runtime' },
      ],
      edges: [{ id: 'e-rpc', source: 'n-daemon', target: 'n-containerd', label: 'gRPC' }],
    }

    const drafts: string[] = []
    setSessionDrafter(async (_s, draft) => {
      drafts.push(draft)
      return 'drafted'
    })
    const updates: GraphSelectionState[] = []
    const remote: GraphSelectionRemote = {
      clear: async () => ({ ok: true, value: undefined }),
      current: async () => ({ ok: true, value: null }),
      update: async (_s, state) => {
        updates.push(state)
        return { ok: true, value: undefined }
      },
      watch: () => emptyRemoteStream<GraphSelectionState>(),
      watchWrites: () => emptyRemoteStream<GraphFileWriteEvent>(),
      readGraph: async () => ({
        ok: true,
        value: { filePath: rootPath, workspaceId, sha256: '1'.repeat(64), text: JSON.stringify(doc) },
      }),
      writeGraph: async (_s, filePath, text) => ({
        ok: true,
        value: { filePath, text, sha256: '2'.repeat(64), workspaceId },
      }),
      createChildGraph: async (_s, pPath, nodeId, title) => ({
        ok: true,
        value: {
          parent: { filePath: pPath, workspaceId, sha256: '3'.repeat(64), text: JSON.stringify(doc) },
          child: {
            filePath: `.avenlo/graphs/${nodeId}.graph.json`,
            workspaceId,
            sha256: '4'.repeat(64),
            text: JSON.stringify({
              format: 'avenlo-graph',
              version: 1,
              name: title,
              parentGraph: pPath,
              parentNodeId: nodeId,
              nodes: [],
              edges: [],
            }),
          },
        },
      }),
      listGraphSummaries: async () => ({ ok: true, value: [] }),
    }

    const store = getGraphSessionStore(sid, zh.fileName)
    store.loadSynchronizedText(JSON.stringify(doc), 'Docker 架构总览', {
      workspaceFilePath: rootPath,
      workspaceId,
      sha256: '1'.repeat(64),
    })
    // Select frame f-runtime first to verify Inspector + SelectionToolbar support frame nodes!
    store.setNodes(list => list.map(n => ({ ...n, selected: n.id === 'f-runtime' })), { persist: false })

    await act(async () => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: GraphKey) => zh[key]}
            sessionId={sid}
            useSessions={select => select(emptySessionList)}
            useWorkspaces={select => select(emptyWorkspaces)}
            selection={remote}
            managedWrites
          />
        </ReactFlowProvider>,
      )
    })

    // 1. Inspector mounts for selected frame node and distinguishes ✨ AI 展开为子图 from 新建空白子图!
    const inspector = container.querySelector('aside')
    expect(inspector).not.toBeNull()
    expect(inspector?.textContent).toContain(zh.expandSubgraphAi)
    expect(inspector?.textContent).toContain(zh.createBlankSubgraph)
    expect(inspector?.textContent).toContain(zh.interactiveExplain)

    // 2. SelectionToolbar renders ✨ 展开为子图 and ⚡ 交互推演 alongside 追问选中项 and 🔨 练这块!
    const toolbar = container.querySelector('[role="toolbar"]')
    expect(toolbar).not.toBeNull()
    expect(toolbar?.textContent).toContain(zh.expandSubgraphShort)
    expect(toolbar?.textContent).toContain(zh.interactiveExplain)
    expect(toolbar?.textContent).toContain(zh.askSelection)
    expect(toolbar?.textContent).toContain(zh.practiceSelection)

    // Select n-containerd and click ✨ 展开为子图 in SelectionToolbar:
    act(() => {
      store.setNodes(list => list.map(n => ({ ...n, selected: n.id === 'n-containerd' })), { persist: false })
    })
    const expandToolbarBtn = toolbar?.querySelector<HTMLButtonElement>(`button[aria-label="${zh.expandSubgraphShort}"]`)
    expect(expandToolbarBtn).not.toBeNull()
    await act(async () => {
      expandToolbarBtn?.click()
      await Promise.resolve()
    })
    expect(drafts.at(-1)).toContain('Docker 架构总览')
    expect(drafts.at(-1)).toContain(rootPath)
    expect(drafts.at(-1)).toContain('containerd')
    expect(drafts.at(-1)).toContain('n-containerd')
    expect(drafts.at(-1)).toContain('avenlo_graph_write(parent_path, parent_node_id, open_in_canvas: true)')
    expect(updates.at(-1)?.selection.nodes[0]?.id).toBe('n-containerd')

    // 3. Right-click NodeMenu on n-containerd shows ✨ AI 展开为子图, 新建空白子图, and ⚡ 交互推演!
    const nodeEl = container.querySelector<HTMLElement>('[data-id="n-containerd"]')
    act(() => {
      nodeEl?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 140 }))
    })
    const explainMenuItem = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
      .find(btn => btn.textContent?.includes(zh.interactiveExplain) && !toolbar?.contains(btn) && !inspector?.contains(btn))
    expect(explainMenuItem).toBeDefined()
    await act(async () => {
      explainMenuItem?.click()
      await Promise.resolve()
    })
    // ⚡ 交互推演 prompt includes target node, neighbor context ("dockerd"), and avenlo_explain_widget!
    expect(drafts.at(-1)).toContain('containerd')
    expect(drafts.at(-1)).toContain('dockerd')
    expect(drafts.at(-1)).toContain('avenlo_explain_widget')
  })
})
