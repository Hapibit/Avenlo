// @vitest-environment jsdom
import type {
  GraphFileWriteEvent,
  GraphSelectionState,
  GraphWorkspaceFilePayload,
} from '@deepseek-ai/dsh-avenlo-graph/types'
import type { RemoteResult, RemoteStreamHandle } from '@deepseek-ai/dsh-typert-protocol'
import { ReactFlowProvider } from '@xyflow/react'
import { act, createRef, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GraphButton } from '../src/client/GraphButton.tsx'
import { SelectionToolbar } from '../src/client/GraphChrome.tsx'
import { GraphIcon } from '../src/client/GraphIcon.tsx'
import { GraphInspector } from '../src/client/GraphInspector.tsx'
import { GraphCanvas } from '../src/client/GraphTab.tsx'
import type { GraphFile } from '../src/client/graph.ts'
import { zh, type GraphKey } from '../src/client/locales.ts'
import type { GraphSelectionRemote } from '../src/client/selection-remote.ts'
import { SequenceEditor } from '../src/client/SequenceEditor.tsx'
import { setSessionDrafter, setSessionSender } from '../src/client/session-send.ts'
import {
  clearPendingDistillContext,
  getPendingDistillContext,
  recordPendingDistillContext,
} from '../src/client/distill-context.ts'
import {
  GRAPH_STORAGE_PREFIX,
  getGraphSessionStore,
  resetGraphSessionStores,
} from '../src/client/session-store.ts'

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

const emptySelectionStream = (): RemoteStreamHandle<GraphSelectionState | null, never> => emptyRemoteStream<GraphSelectionState>()
const emptyWriteStream = (): RemoteStreamHandle<GraphFileWriteEvent | null, never> => emptyRemoteStream<GraphFileWriteEvent>()

describe('Graph UI CAS conflict recovery, editor stability, and SessionStore isolation', () => {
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
    if (typeof window.ResizeObserver === 'undefined') {
      class TestResizeObserver {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      }
      Object.defineProperty(window, 'ResizeObserver', {
        configurable: true,
        writable: true,
        value: TestResizeObserver,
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

  it('keeps SequenceEditor message input DOM identity stable across edits, pushes undo only on mutations, and resets participant draft on selected.id change', () => {
    const onResetEditHistory = vi.fn()
    const onEditStart = vi.fn()
    let currentMessages = ['Alice -> Bob: 第一行', 'Alice -> Bob: 第一行']
    const renderEditor = () => (
      <SequenceEditor
        participants={['Alice', 'Bob']}
        messages={currentMessages}
        labels={{
          participants: zh.participants,
          messages: zh.messages,
          addParticipant: zh.addParticipant,
          participantPlaceholder: zh.participantPlaceholder,
          addMessage: zh.addMessage,
          messageLabel: zh.messageLabel,
          dashed: zh.dashedLabel,
          remove: zh.removeItem,
          fromAria: zh.seqFromAria,
          toAria: zh.seqToAria,
        }}
        onResetEditHistory={onResetEditHistory}
        onEditStart={onEditStart}
        onChange={(next) => {
          currentMessages = next.messages
          act(() => {
            root?.render(renderEditor())
          })
        }}
      />
    )

    act(() => { root?.render(renderEditor()) })
    const initialInputs = Array.from(container.querySelectorAll<HTMLInputElement>(`input[placeholder="${zh.messageLabel}"]`))
    expect(initialInputs).toHaveLength(2)
    const firstInput = initialInputs[0]!

    // Focusing never pushes undo history; only resets coalescing flag.
    act(() => { firstInput.dispatchEvent(new FocusEvent('focusin', { bubbles: true })) })
    expect(onResetEditHistory).toHaveBeenCalledTimes(1)
    expect(onEditStart).not.toHaveBeenCalled()

    // Editing label, route, and dashed keeps the exact same <input> DOM node mounted.
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(firstInput, '中文输入中')
      firstInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(onEditStart).toHaveBeenCalledTimes(1)
    const afterLabelInputs = Array.from(container.querySelectorAll<HTMLInputElement>(`input[placeholder="${zh.messageLabel}"]`))
    expect(afterLabelInputs[0]).toBe(firstInput)

    const dashedBox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    act(() => { dashedBox.click() })
    expect(onEditStart).toHaveBeenCalledTimes(2)
    const afterDashedInputs = Array.from(container.querySelectorAll<HTMLInputElement>(`input[placeholder="${zh.messageLabel}"]`))
    expect(afterDashedInputs[0]).toBe(firstInput)

    // GraphInspector keys SequenceEditor by selected.id so participant draft resets when selection switches.
    const labelRef = createRef<HTMLInputElement>()
    const seqNodeA = {
      id: 'seq-a',
      type: 'graph' as const,
      position: { x: 0, y: 0 },
      data: { label: 'Seq A', shape: 'sequence' as const, participants: ['Alice'], messages: [] },
    }
    const seqNodeB = {
      id: 'seq-b',
      type: 'graph' as const,
      position: { x: 200, y: 0 },
      data: { label: 'Seq B', shape: 'sequence' as const, participants: ['Bob'], messages: [] },
    }
    const inspectorProps = {
      t: (key: GraphKey) => zh[key],
      fieldIdPrefix: 'insp',
      collapsed: false,
      labelInputRef: labelRef,
      onToggleCollapsed: () => {},
      onResetEditHistory: () => {},
      onBeginEdit: () => {},
      onUpdateSelected: () => {},
      onOpenLinkedGraph: () => {},
      onExpandSubgraphWithAi: () => {},
      onCreateChildGraph: () => {},
      onExplainInteractive: () => {},
    }
    act(() => { root?.render(<GraphInspector {...inspectorProps} selected={seqNodeA} />) })
    const draftInputA = container.querySelector<HTMLInputElement>(`input[placeholder="${zh.participantPlaceholder}"]`)!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(draftInputA, '未提交参与者')
      draftInputA.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(draftInputA.value).toBe('未提交参与者')

    act(() => { root?.render(<GraphInspector {...inspectorProps} selected={seqNodeB} />) })
    const draftInputB = container.querySelector<HTMLInputElement>(`input[placeholder="${zh.participantPlaceholder}"]`)!
    expect(draftInputB.value).toBe('')
  })

  it('cleans up :meta on workspace rename and deep-clones nested data + preserves node/edge styles in cloneHistoryEntry', () => {
    const sid = 'track4-store-clone-rename'
    const wsId = 'e'.repeat(64)
    const store = getGraphSessionStore(sid, zh.fileName)
    const styledDoc = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Old',
      nodes: [
        {
          id: 'n1',
          label: 'Card',
          x: 20,
          y: 30,
          shape: 'class',
          attributes: ['a: string'],
          methods: ['run()'],
          sources: [{ kind: 'file', label: 'src/a.ts', path: 'src/a.ts', line: 10 }],
          practiceTarget: { globs: ['src/a.ts'], allowGlobs: ['tests/a.spec.ts'] },
          customNested: { flag: true },
        },
        { id: 'n2', label: 'Target', x: 220, y: 30 },
      ],
      edges: [{ id: 'e1', source: 'n1', target: 'n2', label: 'uses' }],
    }
    store.loadSynchronizedText(JSON.stringify(styledDoc), 'old.graph.json', {
      workspaceFilePath: 'graphs/old.graph.json',
      workspaceId: wsId,
      sha256: '1'.repeat(64),
    })

    // Attach style + dirty state so undo/style + :meta are populated.
    store.setNodes(list => list.map(node => node.id === 'n1' ? { ...node, style: { width: 320, opacity: 0.9 } } : node), { persist: false })
    store.setEdges(list => list.map(edge => ({ ...edge, style: { strokeWidth: 3 } })), { persist: false })
    store.pushHistory()

    // Mutate nested arrays/carried/sources on the live state after pushHistory.
    const liveNode = store.getState().nodes.find(n => n.id === 'n1')
    if (liveNode?.type === 'graph') {
      liveNode.data.attributes?.push('mutated')
      if (liveNode.data.sources?.[0] !== undefined) {
        liveNode.data.sources[0] = { ...liveNode.data.sources[0], label: 'mutated.ts' }
      }
      if (liveNode.data.practiceTarget !== undefined) {
        liveNode.data.practiceTarget = {
          ...liveNode.data.practiceTarget,
          globs: [...liveNode.data.practiceTarget.globs, 'mutated/**'],
        }
      }
      if (liveNode.data.carried?.node) {
        (liveNode.data.carried.node as Record<string, unknown>).customNested = { flag: false }
      }
    }
    store.setNodes(list => list.map(node => node.id === 'n1' ? { ...node, style: { width: 999 } } : node), { markDirty: true })
    store.flush(true)

    const oldStorageKey = `${GRAPH_STORAGE_PREFIX}:${sid}:file:${wsId}:graphs/old.graph.json`
    expect(localStorage.getItem(`${oldStorageKey}:meta`)).not.toBeNull()

    store.undo()
    const restored = store.getState().nodes.find(n => n.id === 'n1')
    expect(restored?.style).toEqual({ width: 320, opacity: 0.9 })
    expect(store.getState().edges[0]?.style).toEqual({ strokeWidth: 3 })
    if (restored?.type === 'graph') {
      expect(restored.data.attributes).toEqual(['a: string'])
      expect(restored.data.sources?.[0]?.label).toBe('src/a.ts')
      expect(restored.data.practiceTarget?.globs).toEqual(['src/a.ts'])
      expect((restored.data.carried?.node as Record<string, unknown>)?.customNested).toEqual({ flag: true })
    }

    // Apply workspace rename -> old :meta must be removed from localStorage.
    store.applyWorkspaceRename({
      previousPath: 'graphs/old.graph.json',
      filePath: 'graphs/new.graph.json',
      name: 'New',
      workspaceId: wsId,
      sha256: '2'.repeat(64),
      text: JSON.stringify(styledDoc),
    })
    expect(localStorage.getItem(oldStorageKey)).toBeNull()
    expect(localStorage.getItem(`${oldStorageKey}:view`)).toBeNull()
    expect(localStorage.getItem(`${oldStorageKey}:meta`)).toBeNull()
  })

  it('unifies CAS conflict into GraphSessionStore, loads external without openLinkedGraph switch/flush, and protects keepLocal + dropFiles against concurrent races', async () => {
    vi.useFakeTimers()
    const sid = 'track4-cas-race'
    const wsId = 'f'.repeat(64)
    const baseSha = 'a'.repeat(64)
    const diskSha = 'b'.repeat(64)
    const savedSha = 'c'.repeat(64)
    const store = getGraphSessionStore(sid, zh.fileName)

    const makeDoc = (label: string, childGraph?: string): GraphFile => ({
      format: 'avenlo-graph',
      version: 1,
      name: 'Race Graph',
      nodes: [{ id: 'n1', label, x: 40, y: 60, ...(childGraph === undefined ? {} : { childGraph }) }],
      edges: [],
    })
    const externalDiskText = JSON.stringify(makeDoc('Disk Winner'))

    store.loadSynchronizedText(JSON.stringify(makeDoc('Master')), 'master.graph.json', {
      workspaceFilePath: 'master.graph.json',
      workspaceId: wsId,
      sha256: baseSha,
    })

    // First test: navigate into child via breadcrumb so trail has 1 step, then trigger CAS expected_hash WITHOUT initial sha256!
    const childPath = 'child.graph.json'
    store.loadSynchronizedText(JSON.stringify(makeDoc('Master')), 'master.graph.json', {
      workspaceFilePath: 'master.graph.json',
      workspaceId: wsId,
      sha256: baseSha,
    })
    store.setNodes(list => list.map(n => n.type === 'graph' ? { ...n, selected: true, data: { ...n.data, childGraph: childPath } } : n), { persist: false })

    let writeMode: 'reject-cas' | 'defer-success' = 'reject-cas'
    let childDiskVersion: 'base' | 'external' = 'base'
    let resolveDeferredWrite!: (res: RemoteResult<GraphWorkspaceFilePayload>) => void
    const readGraph = vi.fn<GraphSelectionRemote['readGraph']>(async (_sessionId, filePath): Promise<RemoteResult<GraphWorkspaceFilePayload>> => {
      if (filePath === childPath) {
        if (childDiskVersion === 'base') {
          return { ok: true, value: { filePath, text: JSON.stringify(makeDoc('Child Base')), sha256: baseSha, workspaceId: wsId } }
        }
        return { ok: true, value: { filePath, text: externalDiskText, sha256: diskSha, workspaceId: wsId } }
      }
      return { ok: true, value: { filePath, text: JSON.stringify(makeDoc('Master')), sha256: baseSha, workspaceId: wsId } }
    })
    const writeGraph = vi.fn<GraphSelectionRemote['writeGraph']>(
      async (_sessionId, _filePath, _text, _expectedHash): Promise<RemoteResult<GraphWorkspaceFilePayload>> => {
        if (writeMode === 'reject-cas') {
          childDiskVersion = 'external'
          return { ok: false, error: new Error('expected_hash 校验失败：图文件已被修改') as never }
        }
        return new Promise<RemoteResult<GraphWorkspaceFilePayload>>((resolve) => {
          resolveDeferredWrite = resolve
        })
      },
    )
    const storeAttachment = vi.fn<NonNullable<GraphSelectionRemote['storeAttachment']>>(
      async () => ({ ok: false, error: new Error('attachment upload failed') as never }),
    )
    const remote: GraphSelectionRemote = {
      update: async () => ({ ok: true, value: undefined }),
      clear: vi.fn(async () => ({ ok: true as const, value: undefined })),
      current: vi.fn(async () => ({ ok: true as const, value: null })),
      watch: () => emptySelectionStream(),
      watchWrites: () => emptyWriteStream(),
      readGraph,
      writeGraph,
      storeAttachment,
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

    // Drill down from master -> child so breadcrumb trail is non-empty!
    const enterSubgraphBtn = Array.from(container.querySelectorAll('button'))
      .find(btn => btn.textContent === zh.openSubgraphAction)
    expect(enterSubgraphBtn).toBeDefined()
    await act(async () => { enterSubgraphBtn?.click() })
    expect(store.getState().workspaceFilePath).toBe(childPath)
    expect(container.textContent).toContain('master.graph.json')

    // Modify node in child and trigger autosave when external disk moves ahead concurrently:
    // writeGraph rejects expected_hash twice so executeWorkspaceAutoSave's catch reads disk -> populates externalText & externalConflict!
    act(() => {
      store.pushHistory()
      store.setNodes(list => list.map(node => node.type === 'graph' ? { ...node, selected: true, data: { ...node.data, label: 'Child Local' } } : node), { markDirty: true })
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(320) })
    expect(store.getState().externalText).toBe(externalDiskText)
    expect(store.getState().status?.key).toBe('externalConflict')

    // Autosave must NOT keep firing while externalConflict is active.
    const callsAtConflict = writeGraph.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(writeGraph).toHaveBeenCalledTimes(callsAtConflict)

    // Test inspectorHistory reset on undo: edit label -> undo -> edit label again pushes a fresh undo step!
    const labelInput = container.querySelector<HTMLInputElement>('input[value="Child Local"]')!
    expect(labelInput).not.toBeNull()
    act(() => {
      labelInput.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(labelInput, 'Inspector Step 1')
      labelInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const historyAfterFirstEdit = store.getState().history.length
    const undoBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.undo}"]`)!
    act(() => { undoBtn.click() })
    act(() => {
      store.setNodes(list => list.map(n => ({ ...n, selected: n.id === 'n1' })), { persist: false })
    })
    const labelInputAfterUndo = container.querySelector<HTMLInputElement>('input[value="Child Local"]')!
    expect(labelInputAfterUndo).not.toBeNull()
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(labelInputAfterUndo, 'Inspector Step 2')
      labelInputAfterUndo.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(store.getState().history.length).toBeGreaterThanOrEqual(historyAfterFirstEdit)

    // Fallback handleLoadExternal when externalText is undefined but externalConflict banner is present (via handleLoadExternal fallback):
    // Verify it reads disk directly without calling writeGraph (flushSave) AND preserves breadcrumb trail!
    act(() => {
      store.keepLocalOverExternal()
      store.setStatus({ key: 'externalConflict' })
    })
    expect(store.getState().externalText).toBeUndefined()
    const writesBeforeLoadExternal = writeGraph.mock.calls.length
    const loadExternalBtn = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent === zh.loadExternal)
    expect(loadExternalBtn).toBeDefined()
    await act(async () => { loadExternalBtn?.click() })
    expect(writeGraph).toHaveBeenCalledTimes(writesBeforeLoadExternal)
    expect(store.getState().nodes[0]?.data.label).toBe('Disk Winner')
    expect(container.textContent).toContain('master.graph.json')

    // Fallback handleKeepLocal when writeGraph is pending in-flight and user makes newer edits + has redo future:
    writeMode = 'defer-success'
    act(() => {
      store.pushHistory()
      store.setNodes(list => list.map(n => n.type === 'graph' ? { ...n, data: { ...n.data, label: 'Edit 1' } } : n), { markDirty: true })
      store.pushHistory()
      store.setNodes(list => list.map(n => n.type === 'graph' ? { ...n, data: { ...n.data, label: 'Edit 2' } } : n), { markDirty: true })
      store.undo() // populate redo stack (future has 'Edit 2')
      store.setStatus({ key: 'externalConflict' })
    })
    const futureBeforeKeep = store.getState().future.length
    expect(futureBeforeKeep).toBeGreaterThan(0)
    const keepMineBtn = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent === zh.keepMine)
    expect(keepMineBtn).toBeDefined()
    await act(async () => { keepMineBtn?.click() })

    // User makes a newer edit while writeGraph is still pending in-flight!
    act(() => {
      store.setNodes(list => list.map(n => n.type === 'graph' ? { ...n, data: { ...n.data, label: 'Newer In-Flight Edit' } } : n), { markDirty: true })
    })
    await act(async () => {
      resolveDeferredWrite({ ok: true, value: { filePath: childPath, text: JSON.stringify(makeDoc('Edit 1')), sha256: savedSha, workspaceId: wsId } })
      await Promise.resolve()
    })
    expect(store.getState().nodes[0]?.data.label).toBe('Newer In-Flight Edit')
    expect(store.getState().dirty).toBe(true)
    expect(store.getState().lastWriteSha256).toBe(savedSha)
    expect(store.getState().future.length).toBe(futureBeforeKeep)

    // Drop a failing .png attachment and switch files before storeAttachment rejects -> new file stays clean.
    vi.useRealTimers()
    let rejectAttach!: (err: Error) => void
    storeAttachment.mockImplementationOnce(() => new Promise((_, reject) => { rejectAttach = reject }))
    const dropTarget = container.querySelector('.react-flow') ?? container.firstElementChild!
    const badFile = new File([new Uint8Array([1, 2, 3])], 'diagram.png', { type: 'image/png' })
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(dropEvent, 'clientX', { value: 100 })
    Object.defineProperty(dropEvent, 'clientY', { value: 100 })
    Object.defineProperty(dropEvent, 'dataTransfer', { value: { files: [badFile], types: ['Files'] } })
    act(() => { dropTarget.dispatchEvent(dropEvent) })
    await vi.waitFor(() => {
      expect(storeAttachment).toHaveBeenCalledTimes(1)
    })

    // Switch active file before attachment upload rejects
    act(() => {
      store.loadSynchronizedText(JSON.stringify(makeDoc('Other File')), 'other.graph.json', {
        workspaceFilePath: 'other.graph.json',
        workspaceId: wsId,
        sha256: 'd'.repeat(64),
      })
    })
    await act(async () => {
      rejectAttach(new Error('upload failed'))
      await Promise.resolve()
    })
    expect(store.getState().status?.key).not.toBe('attachmentFailed')
  })

  it('loads unseen concurrent disk revisions in handleKeepLocal instead of blind-clobbering and coordinates with inFlightAutoSave', async () => {
    const sid = 'track4-keep-local-unseen-disk'
    const wsId = 'a'.repeat(64)
    const baseSha = '1'.repeat(64)
    const unseenDiskSha = '2'.repeat(64)
    const path = 'concurrent.graph.json'
    const store = getGraphSessionStore(sid, zh.fileName)

    const makeDoc = (label: string): GraphFile => ({
      format: 'avenlo-graph',
      version: 1,
      name: 'Concurrent Graph',
      nodes: [{ id: 'n1', label, x: 40, y: 60 }],
      edges: [],
    })

    store.loadSynchronizedText(JSON.stringify(makeDoc('Base')), path, {
      workspaceFilePath: path,
      workspaceId: wsId,
      sha256: baseSha,
    })
    act(() => {
      store.pushHistory()
      store.setNodes(list => list.map(n => n.type === 'graph' ? { ...n, data: { ...n.data, label: 'Local Edit' } } : n), { markDirty: true })
      store.setStatus({ key: 'externalConflict' })
    })

    const readGraph = vi.fn<GraphSelectionRemote['readGraph']>(async () => ({
      ok: true,
      value: { filePath: path, text: JSON.stringify(makeDoc('Server Concurrent Edit')), sha256: unseenDiskSha, workspaceId: wsId },
    }))
    const writeGraph = vi.fn<GraphSelectionRemote['writeGraph']>(async () => ({
      ok: true,
      value: { filePath: path, text: JSON.stringify(makeDoc('Should Not Overwrite')), sha256: '3'.repeat(64), workspaceId: wsId },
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

    const keepMineBtn = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent === zh.keepMine)
    expect(keepMineBtn).toBeDefined()
    await act(async () => {
      keepMineBtn?.click()
    })

    // Must read disk and route unseen concurrent revision into store instead of blind-overwriting disk.
    expect(readGraph).toHaveBeenCalledTimes(1)
    expect(writeGraph).not.toHaveBeenCalled()
    expect(store.getState().externalText).toContain('Server Concurrent Edit')
    expect(store.getState().status?.key).toBe('externalConflict')
  })

  it('waits for inFlightAutoSave before checking disk in handleKeepLocal and skips redundant writes once settled', async () => {
    vi.useFakeTimers()
    const sid = 'track4-keep-local-inflight'
    const wsId = 'c'.repeat(64)
    const baseSha = '5'.repeat(64)
    const savedSha = '6'.repeat(64)
    const path = 'inflight.graph.json'
    const store = getGraphSessionStore(sid, zh.fileName)
    const makeDoc = (label: string): GraphFile => ({
      format: 'avenlo-graph',
      version: 1,
      name: 'InFlight Graph',
      nodes: [{ id: 'n1', label, x: 40, y: 60 }],
      edges: [],
    })

    store.loadSynchronizedText(JSON.stringify(makeDoc('Base')), path, {
      workspaceFilePath: path,
      workspaceId: wsId,
      sha256: baseSha,
    })

    let resolveAutoSave!: (res: RemoteResult<GraphWorkspaceFilePayload>) => void
    const readGraph = vi.fn<GraphSelectionRemote['readGraph']>(async () => ({
      ok: true,
      value: { filePath: path, text: JSON.stringify(makeDoc('Local Edit')), sha256: savedSha, workspaceId: wsId },
    }))
    const writeGraph = vi.fn<GraphSelectionRemote['writeGraph']>(
      async () => new Promise<RemoteResult<GraphWorkspaceFilePayload>>((resolve) => {
        resolveAutoSave = resolve
      }),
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

    act(() => {
      store.pushHistory()
      store.setNodes(
        list => list.map(n => n.type === 'graph' ? { ...n, data: { ...n.data, label: 'Local Edit' } } : n),
        { markDirty: true },
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600)
    })
    expect(writeGraph).toHaveBeenCalledTimes(1)

    // Surface externalConflict banner while auto-save writeGraph #1 is still in-flight, then click keepMine.
    act(() => {
      store.setStatus({ key: 'externalConflict' })
    })
    const keepMineBtn = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent === zh.keepMine)
    expect(keepMineBtn).toBeDefined()
    await act(async () => {
      keepMineBtn?.click()
    })
    expect(readGraph).not.toHaveBeenCalled()

    await act(async () => {
      resolveAutoSave({
        ok: true,
        value: { filePath: path, text: JSON.stringify(makeDoc('Local Edit')), sha256: savedSha, workspaceId: wsId },
      })
      await Promise.resolve()
    })
    expect(readGraph).not.toHaveBeenCalled()
    expect(writeGraph).toHaveBeenCalledTimes(1)
    expect(store.getState().dirty).toBe(false)
    vi.useRealTimers()
  })

  it('surfaces sendFailed notice in expandSubgraphWithAi when prepareEdit fails', async () => {
    const sid = 'track4-expand-prepare-fail'
    const wsId = 'b'.repeat(64)
    const baseSha = '4'.repeat(64)
    const path = 'expand.graph.json'
    const store = getGraphSessionStore(sid, zh.fileName)

    const doc: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'Expand Graph',
      nodes: [{ id: 'n1', label: 'Concept A', x: 40, y: 60 }],
      edges: [],
    }
    store.loadSynchronizedText(JSON.stringify(doc), path, {
      workspaceFilePath: path,
      workspaceId: wsId,
      sha256: baseSha,
    })
    act(() => {
      store.setNodes(list => list.map(n => ({ ...n, selected: true })), { persist: false })
    })

    const drafts: string[] = []
    setSessionDrafter(async (_id, draft) => {
      drafts.push(draft)
      return 'drafted'
    })
    const prepareEdit = vi.fn<NonNullable<GraphSelectionRemote['prepareEdit']>>(async () => ({
      ok: false,
      error: new Error('edit ticket admission failed') as never,
    }))
    const remote: GraphSelectionRemote = {
      update: async () => ({ ok: true, value: undefined }),
      clear: vi.fn(async () => ({ ok: true as const, value: undefined })),
      current: vi.fn(async () => ({ ok: true as const, value: null })),
      watch: () => emptySelectionStream(),
      watchWrites: () => emptyWriteStream(),
      readGraph: vi.fn(async () => ({
        ok: true as const,
        value: { filePath: path, text: JSON.stringify(doc), sha256: baseSha, workspaceId: wsId },
      })),
      writeGraph: vi.fn(async () => ({
        ok: true as const,
        value: { filePath: path, text: JSON.stringify(doc), sha256: baseSha, workspaceId: wsId },
      })),
      prepareEdit: prepareEdit,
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

    const expandBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.expandSubgraphShort}"]`)
    expect(expandBtn).not.toBeNull()
    await act(async () => {
      expandBtn?.click()
    })

    expect(prepareEdit).toHaveBeenCalledTimes(1)
    expect(drafts).toHaveLength(0)
    expect(store.getState().status?.key).toBe('sendFailed')
    expect(container.textContent).toContain(zh.sendFailed)
  })

  it('reuses the 20x20 knowledge-graph GraphIcon inside GraphButton', async () => {
    const onOpen = vi.fn()
    await act(async () => {
      root?.render(
        <div>
          <GraphIcon size={18} />
          <GraphButton openGraph={onOpen} t={(key: GraphKey) => zh[key]} />
        </div>,
      )
    })

    const svgs = Array.from(container.querySelectorAll('svg'))
    expect(svgs).toHaveLength(2)
    expect(svgs[0]?.getAttribute('viewBox')).toBe('0 0 20 20')
    expect(svgs[1]?.getAttribute('viewBox')).toBe('0 0 20 20')
    expect(svgs[1]?.innerHTML).toBe(svgs[0]?.innerHTML)
    expect(svgs[1]?.querySelectorAll('rect').length).toBe(3)

    const btn = container.querySelector<HTMLButtonElement>('button')
    expect(btn?.getAttribute('aria-label')).toBe(zh.title)
    btn?.click()
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('renders only one divider in SelectionToolbar when no primary actions are provided', async () => {
    const baseLabels = {
      group: zh.selectionGroup,
      duplicate: zh.duplicate,
      fit: zh.fit,
      delete: zh.delete,
      alignLeft: zh.alignLeft,
      alignTop: zh.alignTop,
      distribute: zh.distribute,
    }

    await act(async () => {
      root?.render(
        <SelectionToolbar
          count={2}
          countLabel="2 项"
          labels={baseLabels}
          onDelete={() => {}}
          onDuplicate={() => {}}
          onFit={() => {}}
        />,
      )
    })

    const toolbar = container.querySelector('[role="toolbar"]')
    expect(toolbar).not.toBeNull()
    const dividersWithoutPrimary = Array.from(toolbar!.children).filter(
      el => el.tagName === 'SPAN' && el.getAttribute('aria-hidden') === 'true',
    )
    expect(dividersWithoutPrimary).toHaveLength(1)

    await act(async () => {
      root?.render(
        <SelectionToolbar
          count={2}
          countLabel="2 项"
          labels={{
            ...baseLabels,
            expandSubgraph: zh.expandSubgraphShort,
            askSelection: zh.askSelection,
            interactiveExplain: zh.interactiveExplain,
            practiceSelection: zh.practiceSelection,
          }}
          onExpandSubgraph={() => {}}
          onAskSelection={() => {}}
          onInteractiveExplain={() => {}}
          onPracticeSelection={() => {}}
          onDelete={() => {}}
          onDuplicate={() => {}}
          onFit={() => {}}
        />,
      )
    })

    const dividersWithPrimary = Array.from(toolbar!.children).filter(
      el => el.tagName === 'SPAN' && el.getAttribute('aria-hidden') === 'true',
    )
    expect(dividersWithPrimary).toHaveLength(2)

    const primaryButtons = Array.from(toolbar!.querySelectorAll<HTMLButtonElement>('button[data-primary-action]'))
    expect(primaryButtons).toHaveLength(1)
    expect(primaryButtons[0]?.getAttribute('aria-label')).toBe(zh.askSelection)
  })

  it('does not swallow Escape outside graph scope, preserves pendingDistillContext across session switches, locks concurrent AI actions, and exposes menu/input a11y', async () => {
    const sidA = 'track4-esc-sess-a'
    const sidB = 'track4-esc-sess-b'
    clearPendingDistillContext(sidA)
    clearPendingDistillContext(sidB)
    recordPendingDistillContext({ sessionId: sidA, title: '最小生成树实验台', state: 'Kruskal 第 2 步' })
    expect(getPendingDistillContext(sidA)?.title).toBe('最小生成树实验台')

    const storeA = getGraphSessionStore(sidA, zh.fileName)
    storeA.setNodes(list => list.map((node, index) => index === 0 ? { ...node, selected: true } : node), { persist: false })

    let resolveDraft: ((status: 'drafted') => void) | undefined
    const drafterSpy = vi.fn(() => new Promise<'drafted'>((resolve) => { resolveDraft = resolve }))
    setSessionDrafter(drafterSpy)

    const remote: GraphSelectionRemote = {
      update: async () => ({ ok: true, value: undefined }),
      clear: vi.fn(async () => ({ ok: true as const, value: undefined })),
      current: vi.fn(async () => ({ ok: true as const, value: null })),
      watch: () => emptySelectionStream(),
      watchWrites: () => emptyWriteStream(),
      readGraph: vi.fn(async () => ({
        ok: true as const,
        value: { filePath: 'graphs/main.graph.json', text: '{}', sha256: '0'.repeat(64), workspaceId: 'ws-a11y' },
      })),
      writeGraph: vi.fn(async () => ({
        ok: true as const,
        value: { filePath: 'graphs/main.graph.json', text: '{}', sha256: '0'.repeat(64), workspaceId: 'ws-a11y' },
      })),
      listGraphs: vi.fn(async () => ({
        ok: true as const,
        value: ['graphs/main.graph.json'],
      })),
    }

    const externalInput = document.createElement('input')
    document.body.append(externalInput)

    try {
      await act(async () => {
        root?.render(
          <ReactFlowProvider>
            <GraphCanvas
              t={(key: GraphKey) => zh[key]}
              sessionId={sidA}
              useSessions={select => select(emptySessionList)}
              useWorkspaces={select => select(emptyWorkspaces)}
              selection={remote}
            />
          </ReactFlowProvider>,
        )
        await Promise.resolve()
        await Promise.resolve()
      })

      // 1. Escape dispatched from an external input must NOT be swallowed by GraphCanvas capture listener
      let bubbleReached = false
      const onBodyBubble = () => { bubbleReached = true }
      document.body.addEventListener('keydown', onBodyBubble)
      externalInput.focus()
      await act(async () => {
        externalInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      document.body.removeEventListener('keydown', onBodyBubble)
      expect(bubbleReached).toBe(true)
      expect(storeA.getState().nodes.some(n => n.selected)).toBe(true)

      // 2. Toolbar menu trigger exposes ARIA attributes, supports ArrowDown navigation,
      // and restores focus on Escape without clearing selection.
      const shapeBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.shapeMenuTitle}"]`)!
      expect(shapeBtn.getAttribute('aria-haspopup')).toBe('menu')
      expect(shapeBtn.getAttribute('aria-expanded')).toBe('false')
      shapeBtn.focus()
      await act(async () => { shapeBtn.click() })
      expect(shapeBtn.getAttribute('aria-expanded')).toBe('true')
      const shapeMenu = document.body.querySelector<HTMLElement>('[role="menu"]')!
      expect(shapeMenu).not.toBeNull()
      const menuItems = Array.from(shapeMenu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      expect(menuItems.length).toBeGreaterThan(1)
      menuItems[0]?.focus()
      await act(async () => {
        shapeMenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      })
      expect(document.activeElement).toBe(menuItems[1])
      await act(async () => {
        shapeMenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      expect(shapeBtn.getAttribute('aria-expanded')).toBe('false')
      expect(document.activeElement).toBe(shapeBtn)
      expect(storeA.getState().nodes.some(n => n.selected)).toBe(true)

      // 3. Rapid double-click on AI selection action triggers draftInSession only once while in-flight
      const askBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.askSelection}"]`)!
      expect(askBtn).not.toBeNull()
      await act(async () => {
        askBtn.click()
        askBtn.click()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(drafterSpy).toHaveBeenCalledTimes(1)
      await act(async () => {
        resolveDraft?.('drafted')
        await Promise.resolve()
      })

      // 4. Switching sessionId from sidA -> sidB does NOT wipe sidA's pendingDistillContext
      await act(async () => {
        root?.render(
          <ReactFlowProvider>
            <GraphCanvas
              t={(key: GraphKey) => zh[key]}
              sessionId={sidB}
              useSessions={select => select(emptySessionList)}
              useWorkspaces={select => select(emptyWorkspaces)}
              selection={remote}
            />
          </ReactFlowProvider>,
        )
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(getPendingDistillContext(sidA)?.title).toBe('最小生成树实验台')

      // 5. SequenceEditor inputs expose accessible aria-label
      await act(async () => {
        root?.render(
          <SequenceEditor
            participants={['Client', 'Server']}
            messages={['Client -> Server: ping']}
            labels={{
              participants: zh.participants,
              messages: zh.messages,
              addParticipant: zh.addParticipant,
              participantPlaceholder: zh.participantPlaceholder,
              addMessage: zh.addMessage,
              messageLabel: zh.messageLabel,
              dashed: zh.dashedLabel,
              remove: zh.removeItem,
              fromAria: zh.seqFromAria,
              toAria: zh.seqToAria,
            }}
            onChange={() => {}}
          />,
        )
      })
      for (const input of Array.from(container.querySelectorAll('input[type="text"], input:not([type])'))) {
        expect(input.getAttribute('aria-label')).toBeTruthy()
      }
    } finally {
      externalInput.remove()
      clearPendingDistillContext(sidA)
      clearPendingDistillContext(sidB)
    }
  })
})
