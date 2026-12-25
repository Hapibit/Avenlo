// @vitest-environment jsdom
import { Context, Service } from '@deepseek-ai/cordis'
import type {
  GraphFileWriteEvent, GraphSelectionState, GraphWorkspaceFilePayload,
} from '@deepseek-ai/dsh-avenlo-graph/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult, RemoteStreamHandle, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { Position, ReactFlow, ReactFlowProvider } from '@xyflow/react'
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildGraphSvgString } from '../src/client/graph-export.ts'
import { GraphButton } from '../src/client/GraphButton.tsx'
import { GraphEdgeView } from '../src/client/GraphEdgeView.tsx'
import { GraphSelectionChip } from '../src/client/GraphSelectionChip.tsx'
import { GraphCanvas } from '../src/client/GraphTab.tsx'
import {
  fromGraph, isFrameNode, linkedWorkspaceGraph, parseGraph, toEdges, toNodes,
  type AnyGraphNode, type GraphFile,
} from '../src/client/graph.ts'
import * as graphUi from '../src/client/index.ts'
import { zh, type GraphKey } from '../src/client/locales.ts'
import type { GraphSelectionRemote } from '../src/client/selection-remote.ts'
import { setSessionDrafter, setSessionSender } from '../src/client/session-send.ts'
import {
  DISTILL_GRAPH_CLEAR_EVENT,
  formatDistillMergeDraft,
  getPendingDistillContext,
  MAX_PENDING_DISTILL_SESSIONS,
  recordPendingDistillContext,
  resetPendingDistillContexts,
} from '../src/client/distill-context.ts'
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

function patchTestNode(
  node: AnyGraphNode,
  patch: { readonly selected?: boolean; readonly label?: string },
): AnyGraphNode {
  const sel = patch.selected === undefined ? {} : { selected: patch.selected }
  const lbl = patch.label === undefined ? {} : { label: patch.label }
  if (node.type === 'frame') return { ...node, ...sel, data: { ...node.data, ...lbl } }
  if (node.type === 'material') return { ...node, ...sel, data: { ...node.data, ...lbl } }
  return { ...node, ...sel, data: { ...node.data, ...lbl } }
}

const emptySelectionStream = (): RemoteStreamHandle<GraphSelectionState | null, never> => emptyRemoteStream<GraphSelectionState>()
const emptyWriteStream = (): RemoteStreamHandle<GraphFileWriteEvent | null, never> => emptyRemoteStream<GraphFileWriteEvent>()

describe('Graph Workbench UX, subgraphs, autosave, and Client Integration', () => {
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
      const mountedRoot = root
      act(() => { mountedRoot.unmount() })
      root = undefined
    }
    container.remove()
    resetGraphSessionStores()
    setSessionSender(undefined)
    setSessionDrafter(undefined)
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('round-trips parentGraph, childGraph, and practiceTarget and prioritizes childGraph in linkedWorkspaceGraph', () => {
    const doc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Subgraph Demo',
      graphType: 'practice',
      parentGraph: 'maps/master.graph.json',
      nodes: [
        {
          id: 'n1',
          label: 'Auth Module',
          x: 20,
          y: 40,
          childGraph: '.avenlo/graphs/auth-sub.graph.json',
          sources: [{ kind: 'file', label: 'Fallback', path: 'maps/fallback.graph.json' }],
          practiceTarget: {
            globs: ['src/auth.ts'],
            allowGlobs: ['tests/auth.spec.ts'],
            prompt: 'Verify JWT claims',
          },
        },
        {
          id: 'n2',
          label: 'Fallback Source Only',
          x: 320,
          y: 40,
          sources: [{ kind: 'file', label: 'Linked', path: 'maps/source-linked.graph.json' }],
        },
      ],
      edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
    }

    const parsed = parseGraph(JSON.stringify(doc))
    expect(parsed).not.toBeNull()
    if (parsed === null) return
    const rfNodes = toNodes(parsed)
    const rfEdges = toEdges(parsed)
    expect(rfNodes[0] !== undefined ? linkedWorkspaceGraph(rfNodes[0]) : undefined).toBe('.avenlo/graphs/auth-sub.graph.json')
    expect(rfNodes[1] !== undefined ? linkedWorkspaceGraph(rfNodes[1]) : undefined).toBe('maps/source-linked.graph.json')

    const roundTripped = fromGraph(rfNodes, rfEdges, 'fallback.graph.json')
    expect(roundTripped).toEqual(doc)
    expect(fromGraph([], [], 'empty.graph.json', { parentGraph: 'maps/master.graph.json' }).parentGraph).toBe('maps/master.graph.json')

    expect(parseGraph(JSON.stringify({ ...doc, parentGraph: '../outside.graph.json' }))).toBeNull()
    expect(parseGraph(JSON.stringify({
      ...doc,
      nodes: [{ id: 'bad', label: 'Bad', x: 0, y: 0, childGraph: '../escape.graph.json' }],
      edges: [],
    }))).toBeNull()
    expect(parseGraph(JSON.stringify({
      ...doc,
      nodes: [{ id: 'bad', label: 'Bad', x: 0, y: 0, practiceTarget: { globs: ['../escape.ts'] } }],
      edges: [],
    }))).toBeNull()

    // parentId validation and round-trip through React Flow top-level node.parentId (without residual pollution)
    const compoundDoc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Compound Hierarchy',
      nodes: [
        { id: 'f-root', label: 'Outer Frame', x: 0, y: 0, kind: 'frame', width: 500, height: 300, color: 'violet', carry: true },
        { id: 'c-card', label: 'Inner Card', x: 40, y: 60, parentId: 'f-root' },
        { id: 'm-note', label: 'Inner Note', x: 260, y: 60, kind: 'note', content: 'memo', parentId: 'f-root' },
      ],
      edges: [],
    }
    const parsedCompound = parseGraph(JSON.stringify(compoundDoc))
    expect(parsedCompound).not.toBeNull()
    if (parsedCompound !== null) {
      expect(parsedCompound.nodes[1]?.extra).toBeUndefined()
      const compoundRf = toNodes(parsedCompound)
      expect(compoundRf[1]?.parentId).toBe('f-root')
      expect(compoundRf[2]?.parentId).toBe('f-root')
      expect(compoundRf[1]?.data.carried?.node).toBeUndefined()
      expect(fromGraph(compoundRf, [], 'compound.graph.json')).toEqual(compoundDoc)
    }
    expect(parseGraph(JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [{ id: 'self', label: 'Self', x: 0, y: 0, parentId: 'self' }],
      edges: [],
    }))).toBeNull()
    expect(parseGraph(JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [{ id: 'orphan', label: 'Orphan', x: 0, y: 0, parentId: 'missing' }],
      edges: [],
    }))).toBeNull()
    expect(parseGraph(JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [
        { id: 'n-a', label: 'A', x: 0, y: 0, parentId: 'n-b' },
        { id: 'n-b', label: 'B', x: 20, y: 20, parentId: 'n-a' },
      ],
      edges: [],
    }))).toBeNull()
  })

  it('auto-saves bound workspace edits after 300ms debounce, flushes before subgraph switch, and halts on saveFailed', async () => {
    vi.useFakeTimers()
    const sid = 'wave3a-autosave'
    const workspaceId = 'a'.repeat(64)
    const sha1 = '1'.repeat(64)
    const sha2 = '2'.repeat(64)
    const sha3 = '3'.repeat(64)
    const store = getGraphSessionStore(sid, zh.fileName)
    const initialDoc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'master.graph.json',
      nodes: [{ id: 'n1', label: 'Gateway', x: 0, y: 0, childGraph: '.avenlo/graphs/sub.graph.json' }],
      edges: [],
    }
    store.loadSynchronizedText(JSON.stringify(initialDoc), 'master.graph.json', {
      workspaceFilePath: 'master.graph.json',
      workspaceId,
      sha256: sha1,
    })

    let writeCount = 0
    const writeGraph = vi.fn<GraphSelectionRemote['writeGraph']>(async (_sessionId, filePath, text) => {
      writeCount += 1
      const nextSha = writeCount === 1 ? sha2 : sha3
      return { ok: true, value: { filePath, text, sha256: nextSha, workspaceId } }
    })
    const subDoc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'sub.graph.json',
      parentGraph: 'master.graph.json',
      nodes: [{ id: 'sub-1', label: 'Sub Node', x: 10, y: 10 }],
      edges: [],
    }
    const readGraph = vi.fn<GraphSelectionRemote['readGraph']>(async (_sessionId, filePath) => ({
      ok: true,
      value: { filePath, text: JSON.stringify(subDoc), sha256: '4'.repeat(64), workspaceId },
    }))
    const remote: GraphSelectionRemote = {
      update: async () => ({ ok: true, value: undefined }),
      clear: vi.fn(async () => ({ ok: true as const, value: undefined })),
      current: vi.fn(async () => ({ ok: true as const, value: null })),
      watch: () => emptySelectionStream(),
      watchWrites: () => emptyWriteStream(),
      readGraph,
      writeGraph,
    }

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

    act(() => {
      store.setNodes(
        list => list.map(node => patchTestNode(node, { selected: true, label: 'Gateway v2' })),
        { markDirty: true },
      )
    })
    expect(store.getState().dirty).toBe(true)

    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(writeGraph).not.toHaveBeenCalled()

    await act(async () => { await vi.advanceTimersByTimeAsync(60) })
    expect(writeGraph).toHaveBeenCalledTimes(1)
    expect(writeGraph).toHaveBeenLastCalledWith(
      sid,
      'master.graph.json',
      expect.stringContaining('Gateway v2'),
      sha1,
      workspaceId,
      expect.any(AbortSignal),
    )
    expect(store.getState().dirty).toBe(false)
    expect(store.getState().status?.key).toBe('autoSaveSaved')

    // Edit again and click openLinkedGraph before 300ms: flushSave() writes immediately before switching.
    act(() => {
      store.setNodes(
        list => list.map(node => patchTestNode(node, { selected: true, label: 'Gateway v3' })),
        { markDirty: true },
      )
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(writeGraph).toHaveBeenCalledTimes(1)

    const openSubBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.openLinkedGraph}"]`)
    expect(openSubBtn).not.toBeNull()
    await act(async () => {
      openSubBtn?.click()
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(writeGraph).toHaveBeenCalledTimes(2)
    expect(writeGraph).toHaveBeenLastCalledWith(
      sid,
      'master.graph.json',
      expect.stringContaining('Gateway v3'),
      sha2,
      workspaceId,
      expect.any(AbortSignal),
    )
    expect(store.getState().workspaceFilePath).toBe('.avenlo/graphs/sub.graph.json')

    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(writeGraph).toHaveBeenCalledTimes(2)

    // When writeGraph fails and status becomes saveFailed, auto-save must NOT retry in a loop.
    writeGraph.mockRejectedValueOnce(new Error('disk write denied'))
    act(() => {
      store.setNodes(
        list => list.map(node => patchTestNode(node, { label: 'Sub Edited' })),
        { markDirty: true },
      )
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(310) })
    expect(writeGraph).toHaveBeenCalledTimes(3)
    expect(store.getState().status?.key).toBe('saveFailed')
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(writeGraph).toHaveBeenCalledTimes(3)
  })

  it('recovers from CAS conflict during auto-save via loadExternal and keepMine actions', async () => {
    vi.useFakeTimers()
    const sid = 'wave3a-conflict-recovery'
    const workspaceId = 'b'.repeat(64)
    const baseSha = '1'.repeat(64)
    const diskSha = '2'.repeat(64)
    const savedSha = '3'.repeat(64)
    const store = getGraphSessionStore(sid, zh.fileName)

    const makeDoc = (label: string): GraphFile => ({
      format: 'avenlo-graph',
      version: 1,
      name: 'conflict.graph.json',
      nodes: [{ id: 'n1', label, x: 0, y: 0 }],
      edges: [],
    })

    store.loadSynchronizedText(JSON.stringify(makeDoc('Base Label')), 'conflict.graph.json', {
      workspaceFilePath: 'conflict.graph.json',
      workspaceId,
      sha256: baseSha,
    })

    const externalText = JSON.stringify(makeDoc('External Disk Label'))
    const readGraph = vi.fn<GraphSelectionRemote['readGraph']>(async () => ({
      ok: true,
      value: { filePath: 'conflict.graph.json', text: externalText, sha256: diskSha, workspaceId },
    }))
    const writeGraph = vi.fn<GraphSelectionRemote['writeGraph']>(
      async (_sessionId, filePath, text, expectedHash): Promise<RemoteResult<GraphWorkspaceFilePayload>> => {
        if (expectedHash === baseSha) {
          return { ok: false, error: new Error('expected_hash 校验失败：图文件已被修改') as never }
        }
        return { ok: true, value: { filePath, text, sha256: savedSha, workspaceId } }
      },
    )
    const remote: GraphSelectionRemote = {
      update: async () => ({ ok: true, value: undefined }),
      clear: vi.fn(async () => ({ ok: true as const, value: undefined })),
      current: vi.fn(async () => ({ ok: true as const, value: null })),
      watch: () => emptySelectionStream(),
      watchWrites: () => emptyWriteStream(),
      readGraph,
      writeGraph,
    }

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

    // Trigger conflict 1 and resolve with "载入外部版本"
    act(() => {
      store.pushHistory()
      store.setNodes(
        list => list.map(node => patchTestNode(node, { label: 'Local Label 1' })),
        { markDirty: true },
      )
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(320) })
    expect(store.getState().externalText).toBe(externalText)

    const loadExternalBtn = Array.from(container.querySelectorAll('button')).find(
      btn => btn.textContent === zh.loadExternal,
    )
    expect(loadExternalBtn).toBeDefined()
    act(() => { loadExternalBtn?.click() })
    expect(store.getState().nodes[0]?.data.label).toBe('External Disk Label')
    expect(store.getState().dirty).toBe(false)

    // Trigger conflict 2 and resolve with "保留我的编辑" (overwrites using latest external sha)
    act(() => {
      store.loadSynchronizedText(JSON.stringify(makeDoc('Base Label')), 'conflict.graph.json', {
        workspaceFilePath: 'conflict.graph.json',
        workspaceId,
        sha256: baseSha,
      })
    })
    act(() => {
      store.pushHistory()
      store.setNodes(
        list => list.map(node => patchTestNode(node, { label: 'Local Override' })),
        { markDirty: true },
      )
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(320) })
    const keepMineBtn = Array.from(container.querySelectorAll('button')).find(
      btn => btn.textContent === zh.keepMine,
    )
    expect(keepMineBtn).toBeDefined()
    await act(async () => {
      keepMineBtn?.click()
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(store.getState().nodes[0]?.data.label).toBe('Local Override')
    expect(store.getState().dirty).toBe(false)
    expect(writeGraph).toHaveBeenLastCalledWith(
      sid,
      'conflict.graph.json',
      expect.stringContaining('Local Override'),
      diskSha,
      workspaceId,
      expect.any(AbortSignal),
    )
  })

  it('omits raw JSON dump in boundEdit drafts and wires askSelection + practiceSelection loop', async () => {
    const sid = 'wave3a-practice-loop'
    const workspaceId = 'c'.repeat(64)
    const initialSha = '4'.repeat(64)
    const store = getGraphSessionStore(sid, zh.fileName)
    const doc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Auth Practice Map',
      graphType: 'practice',
      nodes: [
        {
          id: 'auth-node',
          label: 'JWT 校验器',
          x: 0,
          y: 0,
          practiceTarget: {
            globs: ['src/auth/jwt.ts'],
            allowGlobs: ['tests/auth/jwt.spec.ts'],
            prompt: '实现签名过期检查',
          },
        },
        {
          id: 'gateway-node',
          label: '入口路由',
          x: 280,
          y: 0,
          sources: [{ kind: 'file', label: 'Router', path: 'src/router.ts', line: 10 }],
        },
      ],
      edges: [{ id: 'e1', source: 'auth-node', target: 'gateway-node' }],
    }
    store.loadSynchronizedText(JSON.stringify(doc), 'practice.graph.json', {
      workspaceFilePath: 'practice.graph.json',
      workspaceId,
      sha256: initialSha,
    })

    const drafts: string[] = []
    setSessionDrafter(async (_id, draft) => {
      drafts.push(draft)
      return 'drafted'
    })
    const protectPractice = vi.fn<NonNullable<GraphSelectionRemote['protectPractice']>>(async () => ({ ok: true }))
    const ticket = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const prepareEdit = vi.fn<NonNullable<GraphSelectionRemote['prepareEdit']>>(async () => ({ ok: true, value: ticket }))
    const remote: GraphSelectionRemote = {
      update: async () => ({ ok: true, value: undefined }),
      clear: vi.fn(async () => ({ ok: true as const, value: undefined })),
      current: vi.fn(async () => ({ ok: true as const, value: null })),
      watch: () => emptySelectionStream(),
      watchWrites: () => emptyWriteStream(),
      readGraph: vi.fn(async () => ({
        ok: true as const,
        value: { filePath: 'practice.graph.json', text: JSON.stringify(doc), sha256: initialSha, workspaceId },
      })),
      writeGraph: vi.fn(async (_s: string, filePath: string, text: string) => ({
        ok: true as const,
        value: { filePath, text, sha256: initialSha, workspaceId },
      })),
      prepareEdit,
      protectPractice,
    }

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

    // 1. Bound edit draft omits whole JSON dump and redundant trailing canvas sentence
    act(() => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.sendToSession}"]`)?.click() })
    const boundEditItem = Array.from(document.body.querySelectorAll('button')).find(
      btn => btn.textContent === zh.sendBoundEdit,
    )
    expect(boundEditItem).toBeDefined()
    await act(async () => { boundEditItem?.click() })
    expect(drafts).toHaveLength(1)
    expect(drafts[0]).toContain(`[[avenlo-graph-edit:${ticket}]]`)
    expect(drafts[0]).toMatch(/avenlo_graph_read.*"practice\.graph\.json".*hash.*avenlo_graph_write.*expected_hash/u)
    expect(drafts[0]).not.toContain('"format": "avenlo-graph"')
    expect(drafts[0]).not.toContain('以下是当前画布内容')
    expect(drafts[0]).not.toContain(zh.sendWholeGraph)
    expect(drafts[0]).toMatch(/修改要求[^\S\n]*[:：][^\S\n]*$/u)

    // 2. Select auth-node and trigger askSelection + practiceSelection
    act(() => {
      store.setNodes(list => list.map(node => ({ ...node, selected: node.id === 'auth-node' })), { persist: false })
    })
    const askBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.askSelection}"]`)
    const practiceBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      btn => btn.getAttribute('aria-label') === zh.practiceSelection,
    )
    expect(askBtn).not.toBeNull()
    expect(practiceBtn).toBeDefined()

    await act(async () => { askBtn?.click() })
    expect(drafts).toHaveLength(2)
    expect(drafts[1]).toContain('auth-node')
    expect(drafts[1]).toContain('avenlo_explain_widget')

    await act(async () => { practiceBtn?.click() })
    expect(protectPractice).toHaveBeenCalledWith(sid, ['src/auth/jwt.ts'], ['tests/auth/jwt.spec.ts'], expect.any(AbortSignal))
    expect(drafts).toHaveLength(3)
    expect(drafts[2]).toContain('avenlo_explain_widget')
    expect(drafts[2]).toContain('练习模式')
    expect(drafts[2]).not.toContain('TODO(human)')
    expect(drafts[2]).not.toContain('防代写')
    expect(drafts[2]).toContain('src/auth/jwt.ts')
    expect(drafts[2]).toContain('实现签名过期检查')

    // 3. Fallback to node file sources when practiceTarget is absent
    act(() => {
      store.setNodes(list => list.map(node => ({ ...node, selected: node.id === 'gateway-node' })), { persist: false })
    })
    await act(async () => { practiceBtn?.click() })
    expect(protectPractice).toHaveBeenLastCalledWith(sid, ['src/router.ts'], undefined, expect.any(AbortSignal))
    expect(drafts[3]).toContain('src/router.ts')

    // 4. Sourceless conceptual node still protects workspace with ['**'] when clicking practiceSelection
    act(() => {
      store.setNodes(
        list => [
          ...list.map(node => ({ ...node, selected: false })),
          { id: 'concept-only', type: 'graph' as const, position: { x: 640, y: 40 }, selected: true, data: { label: '二分查找思想' } },
        ],
        { persist: false },
      )
    })
    await act(async () => { practiceBtn?.click() })
    expect(protectPractice).toHaveBeenLastCalledWith(sid, ['**'], undefined, expect.any(AbortSignal))
    expect(drafts[4]).toContain('concept-only')
  })

  it('never fakes practiceDrafted when practice protection is missing, returns unavailable/undefined, or fails', async () => {
    const sid = 'practice-guard-honesty'
    const store = getGraphSessionStore(sid, zh.fileName)
    store.loadSynchronizedText(JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      name: 'Honest Practice',
      nodes: [{ id: 'n1', label: 'Mutex', x: 0, y: 0 }],
      edges: [],
    }), 'honest.graph.json')
    act(() => {
      store.setNodes(list => list.map(node => ({ ...node, selected: true })), { persist: false })
    })
    const drafts: string[] = []
    setSessionDrafter(async (_id, draft) => {
      drafts.push(draft)
      return 'drafted'
    })

    const updateSpy = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const baseRemote: GraphSelectionRemote = {
      update: updateSpy,
      clear: vi.fn(async () => ({ ok: true as const, value: undefined })),
      current: vi.fn(async () => ({ ok: true as const, value: null })),
      watch: () => emptySelectionStream(),
      watchWrites: () => emptyWriteStream(),
      readGraph: vi.fn(async () => ({ ok: true as const, value: { filePath: 'honest.graph.json', text: '{}', sha256: '0'.repeat(64), workspaceId: 'ws-1' } })),
      writeGraph: vi.fn(async () => ({ ok: true as const, value: { filePath: 'honest.graph.json', text: '{}', sha256: '0'.repeat(64), workspaceId: 'ws-1' } })),
    }

    const scenarios: readonly {
      readonly label: string
      readonly remote: GraphSelectionRemote
      readonly expectedStatus: string
    }[] = [
      {
        label: 'missing protectPractice',
        remote: baseRemote,
        expectedStatus: zh.practiceUnavailable,
      },
      {
        label: 'PRACTICE_UNAVAILABLE envelope',
        remote: {
          ...baseRemote,
          protectPractice: vi.fn(async () => ({
            ok: false,
            error: { code: 'PRACTICE_UNAVAILABLE', message: 'Practice protection service is unavailable' },
          })),
        },
        expectedStatus: zh.practiceUnavailable,
      },
      {
        label: 'undefined reply',
        remote: {
          ...baseRemote,
          protectPractice: vi.fn(async () => undefined),
        },
        expectedStatus: zh.practiceUnavailable,
      },
      {
        label: 'service failure envelope',
        remote: {
          ...baseRemote,
          protectPractice: vi.fn(async () => ({
            ok: false,
            error: { code: 'PERMISSION_DENIED', message: 'denied' },
          })),
        },
        expectedStatus: zh.practiceFailed,
      },
    ]

    for (const scenario of scenarios) {
      await act(async () => {
        root?.render(
          <ReactFlowProvider>
            <GraphCanvas
              t={(key: GraphKey) => zh[key]}
              sessionId={sid}
              useSessions={select => select(emptySessionList)}
              useWorkspaces={select => select(emptyWorkspaces)}
              selection={scenario.remote}
              managedWrites
            />
          </ReactFlowProvider>,
        )
      })
      const practiceBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        btn => btn.getAttribute('aria-label') === zh.practiceSelection,
      )
      expect(practiceBtn, scenario.label).toBeDefined()
      await act(async () => { practiceBtn?.click() })
      const statusEl = container.querySelector('[role="status"]')
      expect(statusEl?.textContent, scenario.label).toBe(scenario.expectedStatus)
      expect(statusEl?.textContent, scenario.label).not.toBe(zh.practiceDrafted)
      expect(drafts, scenario.label).toHaveLength(0)
      expect(updateSpy, scenario.label).not.toHaveBeenCalled()
    }
  })

  it('creates child subgraphs, renders returnUpOneLevel breadcrumb, and flushes child edits before returning', async () => {
    const sid = 'wave3a-master-child'
    const workspaceId = 'd'.repeat(64)
    const masterSha1 = '1'.repeat(64)
    const masterSha2 = '2'.repeat(64)
    const childSha1 = '3'.repeat(64)
    const childSha2 = '4'.repeat(64)
    const store = getGraphSessionStore(sid, zh.fileName)

    const masterDoc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'master.graph.json',
      nodes: [{ id: 'core', label: 'Core Engine', x: 40, y: 60 }],
      edges: [],
    }
    store.loadSynchronizedText(JSON.stringify(masterDoc), 'master.graph.json', {
      workspaceFilePath: 'master.graph.json',
      workspaceId,
      sha256: masterSha1,
    })
    store.setNodes(list => list.map(node => ({ ...node, selected: true })), { persist: false })

    const childPath = '.avenlo/graphs/core-engine-1234abcd.graph.json'
    const updatedMasterText = JSON.stringify({
      ...masterDoc,
      nodes: [{ id: 'core', label: 'Core Engine', x: 40, y: 60, childGraph: childPath }],
    })
    const initialChildText = JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      name: 'Core Engine',
      parentGraph: 'master.graph.json',
      nodes: [],
      edges: [],
    })

    const createChildGraph = vi.fn<NonNullable<GraphSelectionRemote['createChildGraph']>>(async () => ({
      ok: true,
      value: {
        parent: { filePath: 'master.graph.json', text: updatedMasterText, sha256: masterSha2, workspaceId },
        child: { filePath: childPath, text: initialChildText, sha256: childSha1, workspaceId },
      },
    }))
    const writeGraph = vi.fn<GraphSelectionRemote['writeGraph']>(async (_s, filePath, text) => ({
      ok: true,
      value: { filePath, text, sha256: childSha2, workspaceId },
    }))
    const readGraph = vi.fn<GraphSelectionRemote['readGraph']>(async (_s, filePath) => ({
      ok: true,
      value: {
        filePath,
        text: filePath === 'master.graph.json' ? updatedMasterText : initialChildText,
        sha256: filePath === 'master.graph.json' ? masterSha2 : childSha1,
        workspaceId,
      },
    }))
    const remote: GraphSelectionRemote = {
      update: async () => ({ ok: true, value: undefined }),
      clear: vi.fn(async () => ({ ok: true as const, value: undefined })),
      current: vi.fn(async () => ({ ok: true as const, value: null })),
      watch: () => emptySelectionStream(),
      watchWrites: () => emptyWriteStream(),
      readGraph,
      writeGraph,
      createChildGraph,
    }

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

    const createChildBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.createChildGraph}"]`)
    expect(createChildBtn).not.toBeNull()
    await act(async () => { createChildBtn?.click() })

    expect(createChildGraph).toHaveBeenCalledWith(sid, 'master.graph.json', 'core', 'Core Engine', expect.any(AbortSignal))
    expect(store.getState().workspaceFilePath).toBe(childPath)

    const returnBtn = container.querySelector<HTMLButtonElement>('nav button[data-breadcrumb-up]')
    expect(returnBtn).not.toBeNull()
    expect(returnBtn?.textContent).toBe(zh.returnUpOneLevel)
    expect(container.querySelector('nav')?.textContent).toContain('master.graph.json')
    expect(container.querySelector('nav')?.textContent).toContain('Core Engine')

    // Add a node inside the new child graph, then click "← 上一层" before debounce fires: flushSave writes child!
    const addBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.addNode}"]`)
    act(() => { addBtn?.click() })
    expect(store.getState().dirty).toBe(true)

    await act(async () => { returnBtn?.click() })
    expect(writeGraph).toHaveBeenCalledWith(
      sid,
      childPath,
      expect.stringContaining('"parentGraph": "master.graph.json"'),
      childSha1,
      workspaceId,
      expect.any(AbortSignal),
    )
    expect(store.getState().workspaceFilePath).toBe('master.graph.json')
    expect(store.getState().nodes[0]?.data.childGraph).toBe(childPath)

    // Direct load of a child graph with parentGraph when trail is empty also reconstructs ← 上一层 breadcrumb
    act(() => {
      store.loadSynchronizedText(initialChildText, 'child.graph.json', {
        workspaceFilePath: childPath,
        workspaceId,
        sha256: childSha1,
      })
    })
    const directReturnBtn = container.querySelector<HTMLButtonElement>('nav button[data-breadcrumb-up]')
    expect(directReturnBtn).not.toBeNull()
    await act(async () => { directReturnBtn?.click() })
    expect(store.getState().workspaceFilePath).toBe('master.graph.json')
  })

  it('applies layoutCompoundGraph from UI autoLayout and registers no duplicate avenlo-graph-input slot', async () => {
    const sid = 'wave3a-compound-ui'
    const store = getGraphSessionStore(sid, zh.fileName)
    const messyGraph: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Compound UI',
      nodes: [
        { id: 'f1', label: 'Auth Frame', x: 400, y: 0, kind: 'frame', width: 380, height: 220, color: 'violet', carry: true },
        { id: 'm1', label: 'Member 1', x: 430, y: 40 },
        { id: 'm2', label: 'Member 2', x: 430, y: 40 },
        { id: 'outside', label: 'Outside API', x: 0, y: 0 },
      ],
      edges: [
        { id: 'e1', source: 'outside', target: 'm1' },
        { id: 'e2', source: 'm1', target: 'm2' },
      ],
    }
    store.loadSynchronizedText(JSON.stringify(messyGraph), 'compound.graph.json')

    await act(async () => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: GraphKey) => zh[key]}
            sessionId={sid}
            useSessions={select => select(emptySessionList)}
            useWorkspaces={select => select(emptyWorkspaces)}
          />
        </ReactFlowProvider>,
      )
    })

    // More menu no longer duplicates layout or export-SVG entries; auto-layout lives in the top toolbar
    act(() => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.moreActions}"]`)?.click() })
    const moreMenuLabels = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .map(btn => btn.textContent)
    expect(moreMenuLabels).not.toContain(zh.autoLayout)
    expect(moreMenuLabels).not.toContain('纵向分层布局')
    expect(moreMenuLabels).not.toContain('横向流程布局')
    expect(moreMenuLabels).not.toContain(zh.exportSvg)
    act(() => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.moreActions}"]`)?.click() })

    const autoLayoutBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.autoLayout}"]`)
    expect(autoLayoutBtn).not.toBeNull()
    act(() => { autoLayoutBtn?.click() })

    const laidOut = store.getState().nodes
    const frameNode = laidOut.find(node => node.id === 'f1')
    const member1 = laidOut.find(node => node.id === 'm1')
    const member2 = laidOut.find(node => node.id === 'm2')
    const outsideNode = laidOut.find(node => node.id === 'outside')
    expect(frameNode !== undefined && isFrameNode(frameNode)).toBe(true)
    if (frameNode === undefined || member1 === undefined || member2 === undefined || outsideNode === undefined) {
      throw new Error('Missing laid out nodes')
    }
    expect(member1.position).not.toEqual(member2.position)
    expect(outsideNode.position.x).toBeLessThan(frameNode.position.x)
    expect(member1.position.x).toBeGreaterThanOrEqual(frameNode.position.x)
    expect(member2.position.x + 240).toBeLessThanOrEqual(frameNode.position.x + (frameNode.width ?? 0))

    // Verify plugin slot registration has no duplicate `avenlo-graph-input` in conversation.input.left
    const ctx = new Context()
    class FakeAvenloGraphNs extends Service {
      readonly update = vi.fn(async (): Promise<RemoteResult<void>> => ({ ok: true, value: undefined }))
      readonly clear = vi.fn(async (): Promise<RemoteResult<void>> => ({ ok: true, value: undefined }))
      readonly current = vi.fn(async (): Promise<RemoteResult<GraphSelectionState | null>> => ({ ok: true, value: null }))
      readonly watch = vi.fn(() => emptySelectionStream())
      readonly watchWrites = vi.fn(() => emptyWriteStream())
      readonly readGraph = vi.fn()
      constructor(owner: Context) {
        super(owner, 'remote.avenloGraph')
      }
    }
    class FakeRemote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount(_contribution: TypertRemoteContribution) {
        const sub = ctx.plugin({ name: 'remote.avenloGraph', apply(c) { new FakeAvenloGraphNs(c) } })
        await sub
        return async () => { await sub.dispose() }
      }
    }
    new FakeRemote()
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('sessions', {
      list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} },
      using: vi.fn(),
    } as never)
    ctx.provide('uiSession', {
      adapter: { current: { getSnapshot: () => ({ key: undefined }), subscribe: () => () => {} } },
    } as never)
    ctx.provide('sidebarRight', {
      openTab: vi.fn(),
      mounted: { getSnapshot: () => undefined as SessionId | undefined, subscribe: () => () => {} },
    } as never)
    const registerTab = vi.fn(() => () => {})
    ctx.provide('sidebarRightTabs', { register: registerTab } as never)
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'sidebar.right.pane.tab': { kind: 'keyed', scope: 'session' },
        main: { kind: 'keyed', scope: 'root' },
        'sidebar.panellist': { kind: 'list', scope: 'root' },
        'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
        'conversation.input.left': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)

    try {
      await ctx.plugin(graphUi)
      await vi.waitFor(() => { expect(registerTab).toHaveBeenCalledTimes(2) })
      const inputLeftEntries = ctx.slots.entries('conversation.input.left')
      expect(inputLeftEntries.some(entry => entry.options.id === 'avenlo-graph-input')).toBe(false)
      expect(inputLeftEntries.map(entry => entry.component)).toEqual([GraphSelectionChip])
      const headerEntries = ctx.slots.entries('conversation.session.header.utilities')
      expect(headerEntries.some(entry => entry.options.id === 'avenlo-graph-entry' && entry.component === GraphButton)).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('shows readable switcher titles, opens Rename Modal calling renameGraph, avoids session-uuid default paths, and excludes frames from edge obstacles', async () => {
    const sid = 'session-cb799c29-fa04-4af6-971d-798fc6f96e5a'
    const workspaceId = 'ws-switcher-test'
    const store = getGraphSessionStore(sid, zh.fileName)
    const legacyFile = '.avenlo/graphs/session-cb799c29-fa04-4af6-971d-798fc6f96e5a.graph.json'
    const dockerFile = '.avenlo/graphs/docker-architecture.graph.json'
    const legacyDoc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      graphType: 'architecture',
      nodes: [
        { id: 'f1', label: '① 客户端层', kind: 'frame', x: 0, y: 0, width: 420, height: 220, color: 'sky' },
        { id: 'n1', label: 'docker CLI', parentId: 'f1', x: 36, y: 56 },
        { id: 'f2', label: '② 守护进程层', kind: 'frame', x: 0, y: 300, width: 420, height: 220, color: 'violet' },
        { id: 'n2', label: 'dockerd', parentId: 'f2', x: 36, y: 356 },
      ],
      edges: [{ id: 'e1', source: 'n1', target: 'n2', label: 'REST API' }],
    }
    const dockerDoc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Docker Engine 架构图',
      graphType: 'architecture',
      nodes: [
        { id: 'f1', label: '① 客户端层', kind: 'frame', x: 0, y: 0 },
        { id: 'cli', label: 'docker CLI', parentId: 'f1', x: 0, y: 0 },
        { id: 'f2', label: '② 守护进程层', kind: 'frame', x: 0, y: 0 },
        { id: 'daemon', label: 'dockerd', parentId: 'f2', x: 0, y: 0 },
      ],
      edges: [{ id: 'e1', source: 'cli', target: 'daemon' }],
    }
    store.loadSynchronizedText(JSON.stringify(legacyDoc), 'session-cb799c29-fa04-4af6-971d-798fc6f96e5a.graph.json', {
      workspaceFilePath: legacyFile,
      workspaceId,
      sha256: 'hash-old-1',
    })

    const listGraphSummaries = vi.fn(async () => ({
      ok: true as const,
      value: [
        { filePath: legacyFile, graphType: 'architecture' as const, nodeCount: 4, edgeCount: 1, updatedAt: 200 },
        { filePath: dockerFile, name: 'Docker Engine 架构图', graphType: 'architecture' as const, nodeCount: 4, edgeCount: 1, updatedAt: 100 },
      ],
    }))
    const renameGraph = vi.fn(async (
      _session: string,
      currentPath: string,
      nextName: string,
      nextPath: string | undefined,
    ) => {
      const updated = { ...legacyDoc, name: nextName }
      return {
        ok: true as const,
        value: {
          previousPath: currentPath,
          filePath: nextPath ?? currentPath,
          name: nextName,
          text: JSON.stringify(updated, null, 2),
          sha256: 'hash-renamed-2',
          workspaceId,
        },
      }
    })
    const readGraph = vi.fn(async (_session: string, path: string) => ({
      ok: true as const,
      value: {
        filePath: path,
        text: JSON.stringify(path === dockerFile ? dockerDoc : legacyDoc),
        sha256: path === dockerFile ? 'hash-docker' : 'hash-old-1',
        workspaceId,
      },
    }))
    const remote: GraphSelectionRemote = {
      update: vi.fn(async (): Promise<RemoteResult<void>> => ({ ok: true, value: undefined })),
      clear: vi.fn(async (): Promise<RemoteResult<void>> => ({ ok: true, value: undefined })),
      current: vi.fn(async (): Promise<RemoteResult<GraphSelectionState | null>> => ({ ok: true, value: null })),
      watch: vi.fn(() => emptySelectionStream()),
      watchWrites: vi.fn(() => emptyWriteStream()),
      readGraph,
      writeGraph: vi.fn(async (_s: string, filePath: string, text: string) => (
        { ok: true as const, value: { filePath, text, sha256: 'h-w', workspaceId } }
      )),
      listGraphSummaries,
      renameGraph,
    }

    await act(async () => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: GraphKey) => zh[key]}
            sessionId={sid}
            useSessions={select => select(emptySessionList)}
            useWorkspaces={select => select(emptyWorkspaces)}
            selection={remote}
          />
        </ReactFlowProvider>,
      )
    })

    // Toolbar switcher button renders localized fallback instead of ugly session-<uuid>
    expect(container.querySelector('select')).toBeNull()
    const switcherBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.workspaceGraphFiles}"]`)
    expect(switcherBtn).not.toBeNull()
    expect(switcherBtn?.textContent).toContain(zh.sessionGraphFallback)
    expect(switcherBtn?.textContent).not.toContain('cb799c29')

    await act(async () => {
      switcherBtn?.click()
      await Promise.resolve()
    })
    expect(listGraphSummaries).toHaveBeenCalled()
    expect(document.body.textContent).toContain('Docker Engine 架构图')

    const renameCurrentItem = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .find(btn => btn.textContent?.includes(zh.renameGraph))
    expect(renameCurrentItem).toBeDefined()
    act(() => { renameCurrentItem?.click() })

    const titleInput = document.body.querySelector<HTMLInputElement>('input[data-modal-autofocus]')
    expect(titleInput).not.toBeNull()
    const stemInput = Array.from(document.body.querySelectorAll<HTMLInputElement>('input'))
      .find(input => input !== titleInput && input.type !== 'file')
    expect(stemInput).toBeDefined()

    const valueProp = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
    act(() => {
      valueProp?.set?.call(titleInput, '微服务通信拓扑')
      titleInput?.dispatchEvent(new Event('input', { bubbles: true }))
      titleInput?.dispatchEvent(new Event('change', { bubbles: true }))
      valueProp?.set?.call(stemInput, 'service-topology')
      stemInput?.dispatchEvent(new Event('input', { bubbles: true }))
      stemInput?.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const saveRenameBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
      .find(btn => btn.textContent === zh.saveRename)
    expect(saveRenameBtn).toBeDefined()
    await act(async () => {
      saveRenameBtn?.click()
      await Promise.resolve()
    })

    expect(renameGraph).toHaveBeenCalledWith(
      sid,
      legacyFile,
      '微服务通信拓扑',
      '.avenlo/graphs/service-topology.graph.json',
      'hash-old-1',
      workspaceId,
      expect.any(AbortSignal),
    )
    expect(store.getState().fileName).toBe('微服务通信拓扑')
    expect(store.getState().workspaceFilePath).toBe('.avenlo/graphs/service-topology.graph.json')

    // Unbound save workspace path uses readable slug instead of session-<uuid>
    act(() => {
      store.createBlankGraph('微服务通信拓扑', zh.defaultNodeLabel)
    })
    act(() => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.moreActions}"]`)?.click() })
    const saveWorkspaceBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .find(btn => btn.textContent?.includes(zh.saveWorkspace))
    expect(saveWorkspaceBtn).toBeDefined()
    act(() => { saveWorkspaceBtn?.click() })
    const savePathInput = container.querySelector<HTMLInputElement>(`input[aria-label="${zh.workspaceGraphPath}"]`)
    expect(savePathInput?.value).toBe('.avenlo/graphs/微服务通信拓扑.graph.json')
    expect(savePathInput?.value).not.toContain('cb799c29')

    // Toolbar autoLayout lays out multi-frame architecture graph top-to-bottom (TB)
    store.loadSynchronizedText(JSON.stringify(dockerDoc), 'docker.graph.json')
    const toolbarLayoutBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.autoLayout}"]`)
    expect(toolbarLayoutBtn).not.toBeNull()
    act(() => { toolbarLayoutBtn?.click() })
    const arranged = store.getState().nodes
    const f1 = arranged.find(node => node.id === 'f1')
    const f2 = arranged.find(node => node.id === 'f2')
    expect(f1).toBeDefined()
    expect(f2).toBeDefined()
    expect(f2!.position.y).toBeGreaterThan(f1!.position.y + (f1!.height ?? 0))
    const e1AfterAuto = store.getState().edges.find(edge => edge.id === 'e1')
    expect(e1AfterAuto?.sourceHandle).toBe('bottom')
    expect(e1AfterAuto?.targetHandle).toBe('top')

    // Switching to Horizontal LR layout via Layout menu clears vertical bottom/top dead handles; Vertical TB restores them
    act(() => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.layoutDirectionMenu}"]`)?.click() })
    const horizontalBtn = document.body.querySelector<HTMLButtonElement>('button[role="menuitem"][data-layout-direction="LR"]')
    expect(horizontalBtn).not.toBeNull()
    act(() => { horizontalBtn?.click() })
    const lrNodes = store.getState().nodes
    const f1Lr = lrNodes.find(node => node.id === 'f1')!
    const f2Lr = lrNodes.find(node => node.id === 'f2')!
    expect(f2Lr.position.x).toBeGreaterThan(f1Lr.position.x + (f1Lr.width ?? 0))
    const e1AfterLr = store.getState().edges.find(edge => edge.id === 'e1')
    expect(e1AfterLr?.sourceHandle).toBeUndefined()
    expect(e1AfterLr?.targetHandle).toBeUndefined()

    act(() => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.layoutDirectionMenu}"]`)?.click() })
    const verticalBtn = document.body.querySelector<HTMLButtonElement>('button[role="menuitem"][data-layout-direction="TB"]')
    expect(verticalBtn).not.toBeNull()
    act(() => { verticalBtn?.click() })
    const e1AfterTb = store.getState().edges.find(edge => edge.id === 'e1')
    expect(e1AfterTb?.sourceHandle).toBe('bottom')
    expect(e1AfterTb?.targetHandle).toBe('top')

    // Export SVG output contains frame headings and node labels cleanly
    const svg = buildGraphSvgString(store.getState().nodes, store.getState().edges, { title: 'Docker Engine' })
    expect(svg).toContain('<svg')
    expect(svg).toContain('① 客户端层')
    expect(svg).toContain('dockerd')

    // autoLayout respects node.measured heights over stale fallback defaults
    act(() => {
      store.setNodes([
        { id: 'tall-a', type: 'graph', position: { x: 0, y: 0 }, measured: { width: 340, height: 380 }, data: { label: 'Tall A' } },
        { id: 'tall-b', type: 'graph', position: { x: 0, y: 0 }, measured: { width: 340, height: 180 }, data: { label: 'Tall B' } },
      ], { persist: false })
      store.setEdges([{ id: 'etall', source: 'tall-a', target: 'tall-b', type: 'smoothstep' }], { persist: false })
    })
    act(() => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.layoutDirectionMenu}"]`)?.click() })
    const verticalForTall = document.body.querySelector<HTMLButtonElement>('button[role="menuitem"][data-layout-direction="TB"]')
    act(() => { verticalForTall?.click() })
    const tallNodes = store.getState().nodes
    const tallA = tallNodes.find(n => n.id === 'tall-a')!
    const tallB = tallNodes.find(n => n.id === 'tall-b')!
    expect(tallB.position.y).toBeGreaterThanOrEqual(tallA.position.y + 380)

    // Shrunken map/glyph zoom measurements never compress LR layout spacing below canonical work card width (340px)
    act(() => {
      store.setNodes([
        { id: 'zoom-a', type: 'graph', position: { x: 0, y: 0 }, measured: { width: 150, height: 90 }, data: { label: 'Zoom A' } },
        { id: 'zoom-b', type: 'graph', position: { x: 0, y: 0 }, measured: { width: 150, height: 90 }, data: { label: 'Zoom B' } },
      ], { persist: false })
      store.setEdges([{ id: 'ezoom', source: 'zoom-a', target: 'zoom-b', type: 'smoothstep' }], { persist: false })
    })
    act(() => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.layoutDirectionMenu}"]`)?.click() })
    const horizontalForZoom = document.body.querySelector<HTMLButtonElement>('button[role="menuitem"][data-layout-direction="LR"]')
    act(() => { horizontalForZoom?.click() })
    const zoomNodes = store.getState().nodes
    const zoomA = zoomNodes.find(n => n.id === 'zoom-a')!
    const zoomB = zoomNodes.find(n => n.id === 'zoom-b')!
    expect(zoomB.position.x - zoomA.position.x).toBeGreaterThanOrEqual(340)

    // GraphEdgeView ignores enclosing/intersecting background frame nodes as obstacles
    const renderEdgeWithFrame = (includeFrame: boolean) => (
      <div style={{ width: 640, height: 420 }}>
        <ReactFlow
          width={640}
          height={420}
          nodes={[
            ...(includeFrame
              ? [{ id: 'bg-frame', type: 'frame', position: { x: 150, y: -40 }, width: 320, height: 220, data: { label: 'Layer', color: 'sky', carry: false } }]
              : []),
            { id: 'src', type: 'graph', position: { x: 20, y: 20 }, data: { label: 'Src' } },
            { id: 'dst', type: 'graph', position: { x: 360, y: 20 }, data: { label: 'Dst' } },
          ]}
          edges={[{ id: 'edge-1', source: 'src', target: 'dst', type: 'smoothstep' }]}
          defaultViewport={{ x: 0, y: 0, zoom: 1 }}
          fitView={false}
        >
          <svg width="640" height="420" aria-hidden="true">
            <GraphEdgeView
              id="edge-1"
              source="src"
              target="dst"
              sourceX={220}
              sourceY={60}
              targetX={360}
              targetY={60}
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
      </div>
    )
    await act(async () => { root?.render(renderEdgeWithFrame(false)); await Promise.resolve() })
    const pathWithoutFrame = container.querySelector<SVGPathElement>('path.react-flow__edge-path')?.getAttribute('d')
    await act(async () => { root?.render(renderEdgeWithFrame(true)); await Promise.resolve() })
    const pathWithFrame = container.querySelector<SVGPathElement>('path.react-flow__edge-path')?.getAttribute('d')
    expect(pathWithFrame).toBeDefined()
    expect(pathWithFrame).toBe(pathWithoutFrame)
  })

  it('emits explored learning signals on selection ask/send and renders dismissible pending explain-distill merge banner', async () => {
    const sid = 'wave3a-learning-bridge'
    resetPendingDistillContexts()
    const store = getGraphSessionStore(sid, zh.fileName)
    const doc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: '梯度下降图谱',
      nodes: [{ id: 'n-lr', label: '学习率调度', x: 40, y: 40 }],
      edges: [],
    }
    store.loadSynchronizedText(JSON.stringify(doc), 'gd.graph.json', {
      workspaceFilePath: '.avenlo/graphs/gd.graph.json',
      workspaceId: 'e'.repeat(64),
      sha256: '5'.repeat(64),
    })

    const drafts: string[] = []
    const sent: string[] = []
    setSessionDrafter(async (_id, draft) => {
      drafts.push(draft)
      return 'drafted'
    })
    setSessionSender(async (_id, text) => {
      sent.push(text)
    })

    const reactions: Array<{ sessionId?: string; callId?: string; kind?: string; topic?: string }> = []
    const onReaction = (ev: Event): void => {
      reactions.push((ev as CustomEvent).detail as { sessionId?: string; callId?: string; kind?: string; topic?: string })
    }
    window.addEventListener('avenlo-explain:reaction', onReaction)

    try {
      await act(async () => {
        root?.render(
          <ReactFlowProvider>
            <GraphCanvas
              t={(key: GraphKey) => zh[key]}
              sessionId={sid}
              useSessions={select => select(emptySessionList)}
              useWorkspaces={select => select(emptyWorkspaces)}
            />
          </ReactFlowProvider>,
        )
      })

      // 1. Select node and click askSelection -> emits explored signal
      act(() => {
        store.setNodes(list => list.map(node => ({ ...node, selected: node.id === 'n-lr' })), { persist: false })
      })
      const askBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.askSelection}"]`)
      expect(askBtn).not.toBeNull()
      await act(async () => { askBtn?.click() })
      expect(reactions.some(item => item.sessionId === sid && item.kind === 'explored' && item.callId === 'graph-ask-selection' && item.topic === '学习率调度')).toBe(true)

      // 2. Send graph ask intent -> emits explored signal
      act(() => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.sendToSession}"]`)?.click() })
      const sendAskBtn = Array.from(document.body.querySelectorAll('button')).find(btn => btn.textContent === zh.sendAsk)
      expect(sendAskBtn).toBeDefined()
      await act(async () => { sendAskBtn?.click() })
      expect(sent).toHaveLength(1)
      expect(reactions.some(item => item.sessionId === sid && item.kind === 'explored' && item.callId === 'graph-send-ask')).toBe(true)

      // 3. Receive avenlo-explain:distill-graph -> shows pending merge banner
      act(() => {
        window.dispatchEvent(new CustomEvent('avenlo-explain:distill-graph', {
          detail: { sessionId: sid, title: '动量优化实验', state: 'beta=0.9, step=12' },
        }))
      })
      const banner = container.querySelector('[data-avenlo-graph-distill-banner]')
      expect(banner).not.toBeNull()
      expect(banner?.textContent).toContain('动量优化实验')
      expect(banner?.textContent).toContain('beta=0.9, step=12')

      // 4. Click prefill merge prompt -> drafts merge prompt and clears banner
      const applyBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-graph-distill-apply]')
      expect(applyBtn).not.toBeNull()
      await act(async () => { applyBtn?.click() })
      expect(drafts.at(-1)).toContain('动量优化实验')
      expect(drafts.at(-1)).toContain('beta=0.9, step=12')
      expect(drafts.at(-1)).toContain('.avenlo/graphs/gd.graph.json')
      expect(container.querySelector('[data-avenlo-graph-distill-banner]')).toBeNull()

      // 5. Re-dispatch and dismiss -> closes banner without drafting
      const draftCountBeforeDismiss = drafts.length
      act(() => {
        window.dispatchEvent(new CustomEvent('avenlo-explain:distill-graph', {
          detail: { sessionId: sid, title: '二次实验' },
        }))
      })
      expect(container.querySelector('[data-avenlo-graph-distill-banner]')).not.toBeNull()
      const dismissBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-graph-distill-dismiss]')
      act(() => { dismissBtn?.click() })
      expect(container.querySelector('[data-avenlo-graph-distill-banner]')).toBeNull()
      expect(drafts).toHaveLength(draftCountBeforeDismiss)

      // 6. Special $-patterns and literal {state} in title/state are preserved without corruption, and clear event dismisses banner
      const clearEvents: CustomEvent[] = []
      const onClear = (ev: Event): void => { clearEvents.push(ev as CustomEvent) }
      window.addEventListener(DISTILL_GRAPH_CLEAR_EVENT, onClear)
      try {
        act(() => {
          window.dispatchEvent(new CustomEvent('avenlo-explain:distill-graph', {
            detail: { sessionId: sid, title: '价格 $$100 与 $& {state}', state: 'cost=$& $$20' },
          }))
        })
        const specialApplyBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-graph-distill-apply]')
        expect(specialApplyBtn).not.toBeNull()
        await act(async () => { specialApplyBtn?.click() })
        expect(drafts.at(-1)).toContain('价格 $$100 与 $& {state}')
        expect(drafts.at(-1)).toContain('cost=$& $$20')
        expect(clearEvents).toHaveLength(1)
        expect((clearEvents[0]?.detail as { sessionId?: string } | undefined)?.sessionId).toBe(sid)

        act(() => {
          window.dispatchEvent(new CustomEvent('avenlo-explain:distill-graph', {
            detail: { sessionId: sid, title: '待同步清除横幅' },
          }))
        })
        expect(container.querySelector('[data-avenlo-graph-distill-banner]')).not.toBeNull()
        act(() => {
          window.dispatchEvent(new CustomEvent(DISTILL_GRAPH_CLEAR_EVENT, {
            detail: { sessionId: sid },
          }))
        })
        expect(container.querySelector('[data-avenlo-graph-distill-banner]')).toBeNull()
      } finally {
        window.removeEventListener(DISTILL_GRAPH_CLEAR_EVENT, onClear)
      }
    } finally {
      window.removeEventListener('avenlo-explain:reaction', onReaction)
      resetPendingDistillContexts()
    }
  })

  it('caps pending distill contexts at MAX_PENDING_DISTILL_SESSIONS and formats special replacement tokens safely', () => {
    resetPendingDistillContexts()
    try {
      for (let i = 0; i < MAX_PENDING_DISTILL_SESSIONS + 3; i += 1) {
        recordPendingDistillContext({ sessionId: `sess-cap-${String(i)}`, title: `实验 ${String(i)}` })
      }
      expect(getPendingDistillContext('sess-cap-0')).toBeUndefined()
      expect(getPendingDistillContext('sess-cap-1')).toBeUndefined()
      expect(getPendingDistillContext('sess-cap-2')).toBeUndefined()
      expect(getPendingDistillContext('sess-cap-3')?.title).toBe('实验 3')
      expect(getPendingDistillContext(`sess-cap-${String(MAX_PENDING_DISTILL_SESSIONS + 2)}`)?.title)
        .toBe(`实验 ${String(MAX_PENDING_DISTILL_SESSIONS + 2)}`)

      const formatted = formatDistillMergeDraft('标题：{title} | 状态：{state} | 图：{graphName}{filePart}', {
        title: '收益 $$50 + $& {state}',
        state: 'delta=$& $$1',
        graphName: '图谱 $$A',
        filePart: ' ($&.graph.json)',
      })
      expect(formatted).toBe('标题：收益 $$50 + $& {state} | 状态：delta=$& $$1 | 图：图谱 $$A ($&.graph.json)')
    } finally {
      resetPendingDistillContexts()
    }
  })

  it('stacks breadcrumb and distillBanner inside unified topBanners container and offsets inspector without overlap', async () => {
    const sid = 'wave3a-top-banners-stack'
    resetPendingDistillContexts()
    const store = getGraphSessionStore(sid, zh.fileName)
    const childDoc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: '优化器子图',
      parentGraph: '.avenlo/graphs/root.graph.json',
      parentNodeId: 'n-opt',
      nodes: [{ id: 'n-adam', label: 'AdamW 参数', x: 40, y: 40 }],
      edges: [],
    }
    store.loadSynchronizedText(JSON.stringify(childDoc), 'opt.graph.json', {
      workspaceFilePath: '.avenlo/graphs/opt.graph.json',
      workspaceId: 'f'.repeat(64),
      sha256: '6'.repeat(64),
    })
    store.setNodes(items => items.map(node => ({ ...node, selected: node.id === 'n-adam' })), { persist: false })

    try {
      await act(async () => {
        root?.render(
          <ReactFlowProvider>
            <GraphCanvas
              t={(key: GraphKey) => zh[key]}
              sessionId={sid}
              useSessions={select => select(emptySessionList)}
              useWorkspaces={select => select(emptyWorkspaces)}
            />
          </ReactFlowProvider>,
        )
        await Promise.resolve()
      })

      const workspace = container.querySelector<HTMLElement>('[data-top-banners]')
      expect(workspace?.getAttribute('data-top-banners')).toBe('1')
      const topBanners = container.querySelector<HTMLElement>('[data-avenlo-graph-top-banners]')
      const breadcrumb = topBanners?.querySelector('nav')
      const inspector = container.querySelector<HTMLElement>('aside')
      expect(topBanners).not.toBeNull()
      expect(breadcrumb).not.toBeNull()
      expect(inspector).not.toBeNull()
      // topBanners and inspector share the same .workspace stacking parent
      expect(topBanners?.parentElement).toBe(inspector?.parentElement)

      // Dispatch pending distill banner -> both breadcrumb and distillBanner stack in order inside topBanners
      act(() => {
        window.dispatchEvent(new CustomEvent('avenlo-explain:distill-graph', {
          detail: { sessionId: sid, title: '权重衰减实验', state: 'wd=0.01' },
        }))
      })
      expect(workspace?.getAttribute('data-top-banners')).toBe('2')
      const distillBanner = topBanners?.querySelector<HTMLElement>('[data-avenlo-graph-distill-banner]')
      expect(distillBanner).not.toBeNull()
      expect(topBanners?.children[0]).toBe(breadcrumb)
      expect(topBanners?.children[1]).toBe(distillBanner)

      // Dismiss distillBanner -> drops back to 1 banner cleanly while inspector remains intact
      const dismissBtn = distillBanner?.querySelector<HTMLButtonElement>('[data-avenlo-graph-distill-dismiss]')
      expect(dismissBtn).not.toBeNull()
      act(() => { dismissBtn?.click() })
      expect(container.querySelector('[data-avenlo-graph-distill-banner]')).toBeNull()
      expect(workspace?.getAttribute('data-top-banners')).toBe('1')
      expect(container.querySelector('aside')).not.toBeNull()
    } finally {
      resetPendingDistillContexts()
    }
  })

  it('uses 图谱 nav title, keeps starter graph clean, deduplicates fit/inspector buttons, and offers inline undo after delete', async () => {
    const sid = 'wave3a-graph-p1-polish'
    expect(zh.title).toBe('图谱')

    await act(async () => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: GraphKey) => zh[key]}
            sessionId={sid}
            useSessions={select => select(emptySessionList)}
            useWorkspaces={select => select(emptyWorkspaces)}
          />
        </ReactFlowProvider>,
      )
      await Promise.resolve()
    })

    // 1. Fresh untouched starter graph must not falsely show "已打开 · 有未保存修改"
    const footer = container.querySelector('footer')
    expect(footer?.textContent).not.toContain(zh.unsaved)
    expect(footer?.textContent).not.toContain(zh.opened)

    // 2. Fit-to-canvas button appears only once (in ZoomBar, not duplicated in top toolbar)
    const fitButtons = container.querySelectorAll<HTMLButtonElement>(`button[aria-label="${zh.fit}"]`)
    expect(fitButtons).toHaveLength(1)

    // 3. Collapsed inspector renders a single clear expand button instead of 3 duplicate triggers
    const store = getGraphSessionStore(sid, zh.fileName)
    act(() => {
      store.setNodes(items => items.map((node, idx) => ({ ...node, selected: idx === 0 })), { persist: false })
    })
    let inspector = container.querySelector<HTMLElement>('aside[data-collapsed]')
    if (inspector === null) {
      const collapseBtn = container.querySelector<HTMLButtonElement>(`aside button[aria-label="${zh.collapse}"]`)
      expect(collapseBtn).not.toBeNull()
      act(() => { collapseBtn?.click() })
      inspector = container.querySelector<HTMLElement>('aside[data-collapsed]')
    }
    expect(inspector).not.toBeNull()
    const collapsedButtons = inspector?.querySelectorAll<HTMLButtonElement>('button')
    expect(collapsedButtons).toHaveLength(1)
    expect(collapsedButtons?.[0]?.getAttribute('aria-label')).toBe(zh.expandInspector)
    expect(collapsedButtons?.[0]?.getAttribute('title')).toBe(zh.expandInspector)

    act(() => { collapsedButtons?.[0]?.click() })
    expect(container.querySelector('aside[data-collapsed]')).toBeNull()

    // 4. Deleting the selected node shows undo hint with clickable inline 撤销 action that restores it
    const initialNodeCount = store.getState().nodes.length
    act(() => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.moreActions}"]`)?.click() })
    const deleteMenuBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
      .find(btn => btn.textContent === zh.delete)
    expect(deleteMenuBtn).toBeDefined()
    act(() => { deleteMenuBtn?.click() })
    expect(store.getState().nodes).toHaveLength(initialNodeCount - 1)
    expect(footer?.textContent).toContain(zh.deletedSingleNodeUndoHint.replace('{label}', '开始'))

    const inlineUndoBtn = Array.from(footer?.querySelectorAll<HTMLButtonElement>('button') ?? [])
      .find(btn => btn.textContent === zh.undo)
    expect(inlineUndoBtn).toBeDefined()
    act(() => { inlineUndoBtn?.click() })
    expect(store.getState().nodes).toHaveLength(initialNodeCount)
    expect(store.getState().dirty).toBe(false)
  })
})
