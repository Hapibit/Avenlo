// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { GraphSelectionState } from '@deepseek-ai/dsh-avenlo-graph/types'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '../src/client/index.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { Position, ReactFlow, ReactFlowProvider, useStoreApi } from '@xyflow/react'
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GraphEdgeView } from '../src/client/GraphEdgeView.tsx'
import { GraphFrameView } from '../src/client/GraphFrameView.tsx'
import { GraphNodeView } from '../src/client/GraphNodeView.tsx'
import { GraphPanel } from '../src/client/GraphPanel.tsx'
import { GraphReader, type GraphReaderLabels } from '../src/client/GraphReader.tsx'
import { GraphSelectionChip } from '../src/client/GraphSelectionChip.tsx'
import { GraphCanvas, GraphTab } from '../src/client/GraphTab.tsx'
import type { GraphFile } from '../src/client/graph.ts'
import { zh, type GraphKey } from '../src/client/locales.ts'
import type { GraphSelectionRemote } from '../src/client/selection-remote.ts'
import { SequenceEditor } from '../src/client/SequenceEditor.tsx'
import { setSessionDrafter, setSessionSender } from '../src/client/session-send.ts'
import { flushGraphSessionStore, getGraphSessionStore, resetGraphSessionStores } from '../src/client/session-store.ts'
import { writeFileAtomicHandle } from '../src/client/useGraphWorkspaceSync.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type CanvasProps = ComponentProps<typeof GraphCanvas>
type SessionState = Parameters<Parameters<CanvasProps['useSessions']>[0]>[0]
type WorkspaceState = Parameters<Parameters<CanvasProps['useWorkspaces']>[0]>[0]

const graphMessages = new Map(Object.entries(zh))
const translateGraph = (key: string): string => graphMessages.get(key) ?? key

const readerLabels: GraphReaderLabels = {
  title: zh.readerTitle,
  edit: zh.readerEdit,
  save: zh.readerSave,
  cancel: zh.readerCancel,
  close: zh.close,
  empty: zh.readerEmpty,
  openLink: zh.readerOpenLink,
  copy: zh.readerCopy,
  copied: zh.readerCopied,
  previous: zh.readerPrevious,
  next: zh.readerNext,
  discardConfirm: zh.readerDiscard,
  discardAction: zh.readerDiscardAction,
  position: zh.readerPosition,
}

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

type SessionStatusSnapshot = Parameters<Parameters<GlobalStandardProps['useSessionStatus']>[0]>[0]
const emptySessionStatus: SessionStatusSnapshot = new Map()

function unboundSlotHook(): never { throw new Error('Graph fixture has no backing source for this Slot hook') }

const lightTheme = Object.freeze({ id: 'light', colorScheme: 'light' as const, tokens: Object.freeze({}) })
const defaultThemeSnapshot = Object.freeze({
  preference: 'light' as const,
  fontSizes: Object.freeze({ text: 14, code: 11, terminal: 13 }),
  fontFamilies: Object.freeze({ text: '', code: '', terminal: '' }),
  active: lightTheme,
  themes: Object.freeze([lightTheme]),
  revision: 0,
})

const standard: GlobalStandardProps = {
  usePanelInfo: select => select({ activePanelId: null }),
  useRemoteAccess: () => true,
  useSessions: select => select(emptySessionList),
  useSessionStatus: select => select(emptySessionStatus),
  useSessionRetainInfo: unboundSlotHook,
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

const sessionHooks: Omit<SessionStandardProps, 'sessionId'> = {
  useSession: unboundSlotHook,
  useProjection: () => undefined,
  useAccess: () => true,
  useConversation: unboundSlotHook,
  useChat: unboundSlotHook,
  useTrajectory: unboundSlotHook,
  useInput: unboundSlotHook,
  inputActions: {
    insertQuote: () => false,
    captureInsertion: unboundSlotHook, insertText: unboundSlotHook, setDraft: unboundSlotHook, persistDraft: unboundSlotHook,
    addAttachments: unboundSlotHook, removeAttachment: unboundSlotHook, pruneAttachments: unboundSlotHook, submit: unboundSlotHook,
  },
}

type TabInfo = ReturnType<ComponentProps<typeof GraphTab>['useTabInfo']>
const tabInfo: TabInfo = {
  sidebar: { expanded: true, fullscreen: false },
  panel: { id: 'graph-pane' as TabInfo['panel']['id'], isFloating: false },
  tab: {
    id: 'graph-tab' as TabInfo['tab']['id'], kind: 'avenlo-graph', contentId: 'sidebar://avenlo-graph', title: 'Graph',
    visible: true, navigation: { address: 'sidebar://avenlo-graph', params: undefined, revision: 0 },
    signal: new AbortController().signal,
    actions: { bindCommands: () => () => {}, openResource: unboundSlotHook, openTab: unboundSlotHook, close: unboundSlotHook },
  },
}

function dispatchPaste(target: EventTarget, text: string, files: File[] = []): { event: Event; prevented: boolean } {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', {
    value: {
      files,
      getData: (mime: string) => (mime === 'text/plain' ? text : ''),
    },
  })
  target.dispatchEvent(event)
  return { event, prevented: event.defaultPrevented }
}

function makeVisible(element: Element): void {
  const visibleRect = new DOMRect(0, 0, 800, 600)
  const rectList = Object.assign([visibleRect], {
    item: (index: number) => (index === 0 ? visibleRect : null),
  }) as DOMRectList
  vi.spyOn(element, 'getClientRects').mockReturnValue(rectList)
}

class TestDOMMatrixReadOnly {
  m22 = 1
}

describe('GraphReader, GraphTab, and GraphPanel UI behavior', () => {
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
      const current = root
      act(() => { current.unmount() })
      root = undefined
    }
    container.remove()
    resetGraphSessionStores()
    setSessionSender(undefined)
    setSessionDrafter(undefined)
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('keeps a solid canvas behind the shared graph in both themes', () => {
    const styles = readFileSync(resolve(import.meta.dirname, '../src/client/GraphTab.module.css'), 'utf8')
    expect(styles).not.toMatch(/radial-gradient|backdrop-filter/u)
    expect(styles).toContain('--xy-background-color: var(--tdag-canvas)')
  })

  it('renders an anchor in GraphReader only for http(s) links and blocks javascript:/data: schemes', () => {
    act(() => {
      root?.render(
        <GraphReader
          material={{ id: 'm1', label: 'Safe', material: 'link', href: '  https://example.com/docs  ' }}
          index={0}
          total={1}
          labels={readerLabels}
          onClose={() => {}}
          onPrevious={() => {}}
          onNext={() => {}}
          onSave={() => {}}
        />,
      )
    })
    const safeAnchor = container.querySelector('a')
    expect(safeAnchor).not.toBeNull()
    expect(safeAnchor?.getAttribute('href')).toBe('https://example.com/docs')

    for (const unsafe of ['javascript:alert(1)', '  JAVASCRIPT:alert(1) ', 'data:text/html,<script>alert(1)</script>']) {
      act(() => {
        root?.render(
          <GraphReader
            material={{ id: 'm2', label: 'Unsafe', material: 'link', href: unsafe }}
            index={0}
            total={1}
            labels={readerLabels}
            onClose={() => {}}
            onPrevious={() => {}}
            onNext={() => {}}
            onSave={() => {}}
          />,
        )
      })
      expect(container.querySelector('a')).toBeNull()
      expect(container.textContent).toContain(unsafe.trim())
    }
  })

  it('D4 L4: bails out of GraphReader clipboard copy resolution and timeout when unmounted before writeText settles', async () => {
    vi.useFakeTimers()
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const pendingCopy = Promise.withResolvers<undefined>()
    const writeText = vi.fn(() => pendingCopy.promise)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      act(() => {
        root?.render(
          <GraphReader
            material={{ id: 'm-copy', label: 'Ref Link', material: 'link', href: 'https://example.com/spec' }}
            index={0}
            total={1}
            labels={readerLabels}
            onClose={() => {}}
            onPrevious={() => {}}
            onNext={() => {}}
            onSave={() => {}}
          />,
        )
      })
      const copyButton = Array.from(container.querySelectorAll('button'))
        .find(button => button.textContent === readerLabels.copy)
      expect(copyButton).toBeDefined()

      // Click copy, then unmount BEFORE clipboard.writeText resolves
      act(() => { copyButton?.click() })
      expect(writeText).toHaveBeenCalledWith('https://example.com/spec')
      act(() => { root?.unmount(); root = undefined })

      const setTimeoutSpy = vi.spyOn(window, 'setTimeout')
      await act(async () => {
        pendingCopy.resolve(undefined)
        await Promise.resolve()
      })
      expect(setTimeoutSpy).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)

      // Mounted path still updates to copied and resets after 1500ms
      writeText.mockResolvedValueOnce(undefined)
      root = createRoot(container)
      act(() => {
        root?.render(
          <GraphReader
            material={{ id: 'm-copy-live', label: 'Ref Link', material: 'link', href: 'https://example.com/live' }}
            index={0}
            total={1}
            labels={readerLabels}
            onClose={() => {}}
            onPrevious={() => {}}
            onNext={() => {}}
            onSave={() => {}}
          />,
        )
      })
      const liveCopyButton = Array.from(container.querySelectorAll('button'))
        .find(button => button.textContent === readerLabels.copy)
      await act(async () => {
        liveCopyButton?.click()
        await Promise.resolve()
      })
      expect(liveCopyButton?.textContent).toBe(readerLabels.copied)
      await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
      expect(liveCopyButton?.textContent).toBe(readerLabels.copy)
    } finally {
      if (originalClipboard !== undefined) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard)
      } else {
        Reflect.deleteProperty(navigator, 'clipboard')
      }
    }
  })

  it('scopes window paste listener to a visible GraphCanvas whose focus is not outside root', () => {
    const sessionId = 'session-paste-test'
    act(() => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: GraphKey) => zh[key]}
            sessionId={sessionId}
            useSessions={selector => selector(emptySessionList)}
            useWorkspaces={selector => selector(emptyWorkspaces)}
          />
        </ReactFlowProvider>,
      )
    })

    const section = container.querySelector('section')
    expect(section).not.toBeNull()

    let hiddenPaste!: { prevented: boolean }
    act(() => {
      hiddenPaste = dispatchPaste(document.body, 'Should not paste while hidden')
    })
    expect(hiddenPaste.prevented).toBe(false)

    makeVisible(section!)

    const outsideButton = document.createElement('button')
    document.body.appendChild(outsideButton)
    outsideButton.focus()
    expect(document.activeElement).toBe(outsideButton)

    let outsidePaste!: { prevented: boolean }
    act(() => {
      outsidePaste = dispatchPaste(outsideButton, 'Should not hijack outside paste')
    })
    expect(outsidePaste.prevented).toBe(false)
    outsideButton.remove()

    document.body.focus()
    let bodyPaste!: { prevented: boolean }
    act(() => {
      bodyPaste = dispatchPaste(document.body, 'Canvas note from paste')
    })
    expect(bodyPaste.prevented).toBe(true)

    flushGraphSessionStore(sessionId)
    const saved = JSON.parse(localStorage.getItem(`avenlo.graph.v1:${sessionId}`) ?? '{}') as GraphFile
    expect(saved.nodes.some(node => node.kind === 'note' && node.content === 'Canvas note from paste')).toBe(true)
  })

  it('focuses the canvas for keyboard import when clipboard permission is denied and protects edits', async () => {
    const sessionId = 'session-clipboard-import'
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: vi.fn().mockRejectedValue(new DOMException('Clipboard access denied', 'NotAllowedError')) },
    })
    try {
      act(() => {
        root?.render(
          <ReactFlowProvider>
            <GraphCanvas
              t={(key: GraphKey) => zh[key]}
              sessionId={sessionId}
              useSessions={selector => selector(emptySessionList)}
              useWorkspaces={selector => selector(emptyWorkspaces)}
            />
          </ReactFlowProvider>,
        )
      })
      const section = container.querySelector('section')
      if (section === null) throw new Error('Missing graph canvas')
      makeVisible(section)
      act(() => { dispatchPaste(document.body, 'Unsaved note') })
      const store = getGraphSessionStore(sessionId, zh.fileName)
      expect(store.getState().dirty).toBe(true)
      act(() => { section.querySelector<HTMLButtonElement>(`[aria-label="${zh.moreActions}"]`)?.click() })
      const menuItem = Array.from(document.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
        .find(button => button.textContent === zh.importClipboard)
      expect(menuItem).toBeDefined()
      await act(async () => { menuItem?.click() })
      const focused = document.activeElement
      expect(section.contains(focused)).toBe(true)
      if (!(focused instanceof HTMLElement)) throw new Error('Missing keyboard paste target')
      const graph: GraphFile = {
        format: 'avenlo-graph', version: 1, nodes: [{ id: 'imported', label: 'Imported graph', x: 0, y: 0 }], edges: [],
      }
      act(() => { dispatchPaste(focused, JSON.stringify(graph)) })
      expect(store.getState().nodes.some(node => node.id === 'imported')).toBe(false)
      const replace = Array.from(container.querySelectorAll('button')).find(button => button.textContent === zh.replaceConfirm)
      expect(replace).toBeDefined()
      act(() => { replace?.click() })
      expect(store.getState().nodes.map(node => node.id)).toEqual(['imported'])
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it('uploads the original Word clipboard file and stores only its native reference in the canvas', async () => {
    const sid = 'graph-clipboard-original'
    const workspaceId = 'a'.repeat(64)
    const store = getGraphSessionStore(sid, zh.fileName)
    store.loadSynchronizedText(JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [], edges: [] }), 'guide.graph.json', {
      workspaceFilePath: 'guide.graph.json', workspaceId, sha256: 'b'.repeat(64),
    })
    const asset = { name: 'guide.docx', objectName: `avenlo-graph-${workspaceId}-example.docx`, attachmentId: `sha256:${'c'.repeat(64)}`, bytes: 4 }
    const storeAttachment = vi.fn<NonNullable<GraphSelectionRemote['storeAttachment']>>()
      .mockResolvedValue({ ok: true, value: asset })
    const unexpected = (): never => { throw new Error('Unexpected graph RPC') }
    const remote: GraphSelectionRemote = { storeAttachment, clear: unexpected, current: unexpected,
      readGraph: unexpected, update: unexpected, watch: unexpected, watchWrites: unexpected, writeGraph: unexpected }
    await act(async () => { root?.render(<ReactFlowProvider><GraphCanvas t={key => zh[key]} sessionId={sid}
      useSessions={select => select(emptySessionList)} useWorkspaces={select => select(emptyWorkspaces)} selection={remote} managedWrites />
    </ReactFlowProvider>) })
    const canvasRoot = container.querySelector('section')
    if (canvasRoot === null) throw new Error('Graph canvas missing')
    makeVisible(canvasRoot)
    await act(async () => {
      const file = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'guide.docx', {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      })
      expect(dispatchPaste(document.body, 'C:/Documents/guide.docx', [file]).prevented).toBe(true)
      await vi.waitFor(() => { expect(storeAttachment).toHaveBeenCalledWith(sid, workspaceId, 'guide.docx', 'UEsDBA==', expect.any(AbortSignal)) })
    })
    const { nodes } = store.getState()
    expect(nodes).toHaveLength(1)
    expect(nodes[0]?.data).toMatchObject({ material: 'file', carried: { node: { attachment: asset } } })
    flushGraphSessionStore(sid)
    expect(localStorage.getItem(`avenlo.graph.v1:${sid}`)).toContain(asset.attachmentId)
    expect(localStorage.getItem(`avenlo.graph.v1:${sid}`)).not.toContain('UEsDBA==')
  })

  it('labels added server and cloud shapes with shapeServer and shapeCloud instead of shapeCard', () => {
    const sessionId = 'session-shape-labels'
    act(() => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: GraphKey) => zh[key]}
            sessionId={sessionId}
            useSessions={selector => selector(emptySessionList)}
            useWorkspaces={selector => selector(emptyWorkspaces)}
          />
        </ReactFlowProvider>,
      )
    })

    const openShapeMenu = () => {
      const trigger = container.querySelector(`button[aria-label="${zh.shapeMenuTitle}"]`) as HTMLButtonElement | null
      expect(trigger).not.toBeNull()
      act(() => { trigger?.click() })
    }

    openShapeMenu()
    const serverItem = Array.from(document.body.querySelectorAll('button')).find(btn => btn.textContent === zh.shapeServer)
    expect(serverItem).toBeDefined()
    act(() => { serverItem?.click() })

    openShapeMenu()
    const cloudItem = Array.from(document.body.querySelectorAll('button')).find(btn => btn.textContent === zh.shapeCloud)
    expect(cloudItem).toBeDefined()
    act(() => { cloudItem?.click() })

    flushGraphSessionStore(sessionId)
    const saved = JSON.parse(localStorage.getItem(`avenlo.graph.v1:${sessionId}`) ?? '{}') as GraphFile
    const serverNode = saved.nodes.find(node => node.shape === 'server')
    const cloudNode = saved.nodes.find(node => node.shape === 'cloud')
    expect(serverNode?.label).toBe(zh.shapeServer)
    expect(cloudNode?.label).toBe(zh.shapeCloud)
  })

  it('opens TemplateMenu from the toolbar template trigger button', () => {
    const sessionId = 'session-template-trigger'
    act(() => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: GraphKey) => zh[key]}
            sessionId={sessionId}
            useSessions={selector => selector(emptySessionList)}
            useWorkspaces={selector => selector(emptyWorkspaces)}
          />
        </ReactFlowProvider>,
      )
    })

    const trigger = container.querySelector<HTMLButtonElement>('button[data-graph-template-trigger]')
    expect(trigger).not.toBeNull()
    expect(trigger?.getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger?.getAttribute('aria-expanded')).toBe('false')

    act(() => { trigger?.click() })
    expect(trigger?.getAttribute('aria-expanded')).toBe('true')
    const menu = document.body.querySelector<HTMLDivElement>(`[role="menu"][aria-label="${zh.templateMenuTitle}"]`)
    expect(menu).not.toBeNull()
    const flowItem = Array.from(menu?.querySelectorAll('button') ?? []).find(btn => btn.textContent === zh.templateFlow)
    expect(flowItem).toBeDefined()

    act(() => { flowItem?.click() })
    expect(trigger?.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.querySelector(`[role="menu"][aria-label="${zh.templateMenuTitle}"]`)).toBeNull()
  })

  it('keeps GraphTab and GraphPanel synchronized in real time with a shared undo stack', () => {
    const sessionId = 'session-dual-surface' as SessionId
    const dualSessionState: SessionState = {
      ids: [sessionId],
      byId: {
        [sessionId]: {
          id: sessionId,
          updatedAt: Date.now(),
          displayTitle: 'Shared graph fixture',
          blank: false,
          running: false,
          retainedBy: { mainView: 1 },
        },
      },
      phase: 'ready',
      projectionsBySession: {},
    }


    act(() => {
      root?.render(
        <div>
          <div data-testid="tab">
            <GraphTab
              {...standard}
              {...sessionHooks}
              t={translateGraph}
              sessionId={sessionId}
              useTabInfo={() => tabInfo}
              useSessions={selector => selector(dualSessionState)}
            />
          </div>
          <div data-testid="panel">
            <GraphPanel
              {...standard}
              t={translateGraph}
              useSessions={selector => selector(dualSessionState)}
            />
          </div>
        </div>,
      )
    })

    const store = getGraphSessionStore(sessionId, zh.fileName)
    expect(store.getState().nodes).toHaveLength(3)

    // Add a node from GraphTab's toolbar button: GraphPanel immediately sees 4 nodes and enabled Undo!
    const tabAddBtn = container.querySelector(`[data-testid="tab"] button[aria-label="${zh.addNode}"]`) as HTMLButtonElement | null
    const panelUndoBtn = container.querySelector(`[data-testid="panel"] button[aria-label="${zh.undo}"]`) as HTMLButtonElement | null
    expect(tabAddBtn).not.toBeNull()
    expect(panelUndoBtn?.disabled).toBe(true)

    act(() => { tabAddBtn?.click() })
    expect(store.getState().nodes).toHaveLength(4)
    expect(panelUndoBtn?.disabled).toBe(false)

    // Click Undo in GraphPanel: GraphTab immediately reverts back to 3 nodes!
    act(() => { panelUndoBtn?.click() })
    expect(store.getState().nodes).toHaveLength(3)
    expect(panelUndoBtn?.disabled).toBe(true)
  })

  it('applies a node action once when two surfaces share a Session and leaves other Sessions alone', () => {
    const sessionId = 'scoped-graph'
    const otherId = 'different-graph'
    for (const id of [sessionId, otherId]) {
      getGraphSessionStore(id, zh.fileName).replaceWithGraph({
        format: 'avenlo-graph', version: 1, nodes: [{ id: 'shared', label: id, x: 0, y: 0 }], edges: [],
      }, zh.fileName)
    }
    const store = getGraphSessionStore(sessionId, zh.fileName)
    const other = getGraphSessionStore(otherId, zh.fileName)
    const previousHistorySize = store.getState().history.length
    const otherBefore = other.getState()

    act(() => {
      root?.render([sessionId, sessionId, otherId].map((id, index) => (
        <div key={`${id}-${index}`} data-canvas={index}>
          <ReactFlowProvider>
            <GraphCanvas
              t={key => zh[key]}
              sessionId={id}
              useSessions={selector => selector(emptySessionList)}
              useWorkspaces={selector => selector(emptyWorkspaces)}
            />
          </ReactFlowProvider>
        </div>
      )))
    })

    const toggle = container.querySelector<HTMLButtonElement>('[data-canvas="0"] [data-graph-node="scoped-graph"] button[aria-expanded="true"]')
    expect(toggle).not.toBeNull()
    act(() => { toggle?.click() })
    expect(other.getState()).toBe(otherBefore)
    expect(store.getState().nodes[0]?.data.collapsed).toBe(true)
    expect(store.getState().history).toHaveLength(previousHistorySize + 1)
    expect(container.querySelector('[data-canvas="1"] [data-graph-node="scoped-graph"] button[aria-expanded="false"]')).not.toBeNull()
  })

  it('shows the mounted Session in GraphPanel when multiple Sessions have main-view retainers', () => {
    const other = 'retained-first' as SessionId
    const mounted = 'mounted-graph' as SessionId
    const byId: SessionState['byId'] = Object.fromEntries([other, mounted].map(id => [id, {
      id, updatedAt: id === other ? 2000 : 1000, displayTitle: id, blank: false, running: false, retainedBy: { mainView: 1 },
    }]))
    getGraphSessionStore(other, zh.fileName).replaceWithGraph({
      format: 'avenlo-graph', version: 1, name: 'other.graph.json', nodes: [], edges: [],
    }, zh.fileName)
    getGraphSessionStore(mounted, zh.fileName).replaceWithGraph({
      format: 'avenlo-graph', version: 1, name: 'mounted.graph.json', nodes: [], edges: [],
    }, zh.fileName)
    act(() => {
      root?.render(<GraphPanel
        {...standard}
        t={translateGraph}
        useSessions={selector => selector({ ...emptySessionList, byId, ids: [other, mounted] })}
        mountedSession={{ getSnapshot: () => mounted, subscribe: () => () => {} }}
      />)
    })
    expect(container.textContent).toContain('mounted.graph.json')
  })

  it('schedules the workspace graph fit after mounting a canvas that missed the original write', async () => {
    vi.useFakeTimers()
    const sessionId = 'fit-before-mount'
    getGraphSessionStore(sessionId, zh.fileName).replaceWithGraph({
      format: 'avenlo-graph', version: 1, nodes: [{ id: 'offscreen', label: 'Offscreen', x: 4000, y: 3000 }], edges: [],
    }, zh.fileName)
    let flow: ReturnType<typeof useStoreApi> | undefined
    function ViewportProbe() {
      flow = useStoreApi()
      return null
    }
    act(() => {
      root?.render(<ReactFlowProvider>
        <GraphCanvas
          t={key => zh[key]}
          sessionId={sessionId}
          useSessions={selector => selector(emptySessionList)}
          useWorkspaces={selector => selector(emptyWorkspaces)}
        />
        <ViewportProbe />
      </ReactFlowProvider>)
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(flow?.getState().fitViewOptions?.padding).toMatchObject({ top: '64px' })
  })

  it('offers an explicit workspace save that binds an unbound graph without a file picker', async () => {
    const sid = 'explicit-workspace-save'
    const writes: string[] = []
    const remote: GraphSelectionRemote = {
      update: async () => ({ ok: true, value: undefined }), clear: vi.fn(), current: vi.fn(), watchWrites: vi.fn(), readGraph: vi.fn(),
      watch: () => ({ send() {}, end() {}, dispose() {}, async *[Symbol.asyncIterator]() { yield null } }),
      writeGraph: async (_sid, filePath, text) => { writes.push(filePath); return { ok: true, value: { filePath, text, sha256: 'b'.repeat(64), workspaceId: 'a'.repeat(64) } } },
    }
    await act(async () => { root?.render(<ReactFlowProvider><GraphCanvas t={key => zh[key]} sessionId={sid} selection={remote}
      useSessions={select => select(emptySessionList)} useWorkspaces={select => select(emptyWorkspaces)} /></ReactFlowProvider>) })
    expect(writes).toEqual([])
    act(() => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.moreActions}"]`)?.click() })
    const entry = Array.from(document.body.querySelectorAll('button')).find(button => button.textContent === '保存到工作区并绑定')
    expect(entry).toBeDefined()
    act(() => { entry?.click() })
    const form = container.querySelector<HTMLFormElement>('form[aria-label="保存到工作区并绑定"]')
    expect(form).not.toBeNull()
    await act(async () => { form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(writes).toEqual(['.avenlo/graphs/explicit-workspace-save.graph.json'])
    expect(getGraphSessionStore(sid, zh.fileName).getState().workspaceFilePath).toBe(writes[0])
    await act(async () => { root?.render(null) })
    expect(remote.clear).not.toHaveBeenCalled()
    expect(getGraphSessionStore(sid, zh.fileName).getState().workspaceFilePath).toBe(writes[0])
  })

  it('drafts a bound same-session graph edit with the exact file path and write precondition', async () => {
    const sid = 'bound-edit'
    const store = getGraphSessionStore(sid, zh.fileName)
    store.loadSynchronizedText(JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [], edges: [] }), 'my.graph.json', {
      workspaceFilePath: 'my.graph.json', workspaceId: 'a'.repeat(64), sha256: 'b'.repeat(64),
    })
    const sent: string[] = []
    const drafts: string[] = []
    setSessionSender(async (_id, text) => { sent.push(text) })
    setSessionDrafter(async (id, text) => {
      expect(id).toBe(sid)
      drafts.push(text)
      return 'drafted'
    })
    const ticket = '12345678-1234-1234-1234-123456789abc'
    const prepareEdit = vi.fn<NonNullable<GraphSelectionRemote['prepareEdit']>>().mockResolvedValue({ ok: true, value: ticket })
    const unexpected = (): never => { throw new Error('Unexpected graph RPC') }
    const remote: GraphSelectionRemote = { prepareEdit, clear: unexpected, current: unexpected, readGraph: unexpected,
      update: async () => ({ ok: true, value: undefined }), watch: unexpected, watchWrites: unexpected, writeGraph: unexpected }
    await act(async () => {
      root?.render(<ReactFlowProvider><GraphCanvas t={key => zh[key]} sessionId={sid}
        useSessions={select => select(emptySessionList)} useWorkspaces={select => select(emptyWorkspaces)}
        selection={remote} managedWrites /></ReactFlowProvider>)
    })
    act(() => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.sendToSession}"]`)?.click() })
    const edit = Array.from(document.body.querySelectorAll('button')).find(button => button.textContent === '请 AI 原位修改当前图')
    expect(edit).toBeDefined()
    await act(async () => { edit?.click() })
    expect(sent).toEqual([])
    expect(drafts).toHaveLength(1)
    expect(prepareEdit).toHaveBeenCalledWith(sid, 'my.graph.json', 'a'.repeat(64), 'b'.repeat(64), expect.any(AbortSignal))
    expect(drafts[0]).toContain(`[[avenlo-graph-edit:${ticket}]]`)
    expect(drafts[0]).toMatch(/avenlo_graph_read.*"my\.graph\.json".*hash.*avenlo_graph_write.*expected_hash/u)
    expect(drafts[0]).not.toContain('工作区身份')
    expect(drafts[0]).toMatch(/修改要求[^\S\n]*[:：][^\S\n]*$/u)

    setSessionDrafter(undefined)
    act(() => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.sendToSession}"]`)?.click() })
    await act(async () => {
      Array.from(document.body.querySelectorAll('button')).find(button => button.textContent === '请 AI 原位修改当前图')?.click()
    })
    expect(sent).toEqual([])
    expect(store.getState().status?.key).toBe('sendFailed')
  })

  it('saves subsequent canvas changes to the local copy after Save As', async () => {
    const sid = 'local-save-as'
    const workspaceId = 'a'.repeat(64)
    const filePath = 'workspace.graph.json'
    const store = getGraphSessionStore(sid, zh.fileName)
    store.loadSynchronizedText(JSON.stringify({ format: 'avenlo-graph', version: 1, name: filePath, nodes: [], edges: [] }), filePath,
      { workspaceFilePath: filePath, workspaceId, sha256: 'b'.repeat(64) })
    let disk = ''
    const handle = {
      name: 'local.graph.json',
      getFile: async () => Object.assign(new File([], 'local.graph.json'), { text: async () => disk }),
      createWritable: async () => ({ write: async (text: string) => { disk = text }, close: async () => {} }),
    }
    const picker = vi.fn(async () => handle)
    vi.stubGlobal('showSaveFilePicker', picker)
    const writeGraph = vi.fn<GraphSelectionRemote['writeGraph']>().mockRejectedValue(new Error('Unexpected workspace write'))
    const remote: GraphSelectionRemote = {
      update: async () => ({ ok: true, value: undefined }), clear: vi.fn(), current: vi.fn(), watchWrites: vi.fn(), readGraph: vi.fn(),
      watch: () => ({ send() {}, end() {}, dispose() {}, async *[Symbol.asyncIterator]() { yield null } }),
      writeGraph,
    }
    try {
      await act(async () => { root?.render(<ReactFlowProvider><GraphCanvas t={key => zh[key]} sessionId={sid} selection={remote}
        useSessions={select => select(emptySessionList)} useWorkspaces={select => select(emptyWorkspaces)} /></ReactFlowProvider>) })
      act(() => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.moreActions}"]`)?.click() })
      const saveAs = Array.from(document.body.querySelectorAll('button')).find(button => button.textContent === zh.saveAs)
      expect(saveAs).toBeDefined()
      await act(async () => { saveAs?.click() })
      expect(store.getState().fileHandle).toBe(handle)
      expect(store.getState().workspaceFilePath).toBeUndefined()
      expect(store.getState().workspaceId).toBeUndefined()
      expect(store.getState().lastWriteSha256).toBeUndefined()
      act(() => {
        store.pushHistory()
        store.setNodes([{ id: 'local', type: 'graph', position: { x: 0, y: 0 }, data: { label: 'Local edit' } }], { markDirty: true })
      })
      const save = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.save}"]`)
      expect(save).not.toBeNull()
      await act(async () => { save?.click() })
      expect(picker).toHaveBeenCalledTimes(1)
      expect(writeGraph).not.toHaveBeenCalled()
      expect(JSON.parse(disk)).toMatchObject({ nodes: [{ label: 'Local edit' }] })
      expect(store.getState().dirty).toBe(false)
      act(() => { store.undo() })
      expect(store.getState().fileHandle).toBe(handle)
      expect(store.getState().workspaceFilePath).toBeUndefined()
    } finally { vi.unstubAllGlobals() }
  })

  it('clears only the chip selection while retaining the current graph binding', async () => {
    const state: GraphSelectionState = {
      graph: { name: 'bound.graph.json', filePath: 'bound.graph.json', dirty: true, savedToFile: true, nodeCount: 1, edgeCount: 0 },
      selection: { nodes: [{ id: 'a', label: 'A' }], edges: [], nodeCount: 1, edgeCount: 0, truncated: false },
    }
    const update = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const clear = vi.fn()
    const remote: GraphSelectionRemote = {
      update, clear, current: vi.fn(), readGraph: vi.fn(), writeGraph: vi.fn(), watchWrites: vi.fn(),
      watch: () => ({ send() {}, end() {}, dispose() {}, async *[Symbol.asyncIterator]() { yield state } }),
    }
    await act(async () => { root?.render(<GraphSelectionChip {...standard} {...sessionHooks} t={translateGraph} sessionId={'chip-bound' as SessionId} selection={remote} />) })
    await act(async () => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.selectionChipClear}"]`)?.click() })
    expect(clear).not.toHaveBeenCalled()
    expect(update).toHaveBeenCalledWith(
      'chip-bound',
      { graph: state.graph, selection: { nodes: [], edges: [], nodeCount: 0, edgeCount: 0, truncated: false } },
      expect.any(AbortSignal),
    )
  })

  it('bounds chip retries and resumes them on an explicit transport reset', async () => {
    vi.useFakeTimers()
    let attempts = 0
    let reset: (() => void) | undefined
    const remote: GraphSelectionRemote = {
      update: vi.fn(), clear: vi.fn(), current: vi.fn(), readGraph: vi.fn(), writeGraph: vi.fn(), watchWrites: vi.fn(),
      watch: () => ({
        send() {},
        end() {},
        dispose() {},
        [Symbol.asyncIterator]() {
          return {
            async next() { attempts++; throw new Error('offline') },
          }
        },
      }),
    }
    await act(async () => { root?.render(<GraphSelectionChip {...standard} {...sessionHooks} t={translateGraph}
      sessionId={'chip-retries' as SessionId} selection={remote} subscribeReconnect={(listener) => { reset = listener; return () => {} }} />) })
    await act(async () => { await vi.advanceTimersByTimeAsync(20000) })
    expect(attempts).toBe(5)
    await act(async () => { reset?.() })
    expect(attempts).toBe(6)
  })

  it('restores the selection chip from a fresh watch after a disconnected stream', async () => {
    vi.useFakeTimers()
    const selected: GraphSelectionState = {
      graph: { name: 'reconnected.graph.json', dirty: false, savedToFile: true, nodeCount: 1, edgeCount: 0 },
      selection: { nodes: [{ id: 'a', label: 'Selected' }], edges: [], nodeCount: 1, edgeCount: 0, truncated: false },
    }
    let attempt = 0
    const watch: GraphSelectionRemote['watch'] = () => ({
      dispose() {}, send() {}, end() {},
      async *[Symbol.asyncIterator]() {
        attempt += 1
        if (attempt === 1) throw new Error('transport disconnected')
        yield selected
      },
    })
    const selection: GraphSelectionRemote = {
      watch, update: vi.fn(), clear: vi.fn(), current: vi.fn(), watchWrites: vi.fn(), readGraph: vi.fn(), writeGraph: vi.fn(),
    }
    await act(async () => {
      root?.render(<GraphSelectionChip
        {...standard} {...sessionHooks} t={translateGraph} sessionId={'chip-session' as SessionId} selection={selection}
      />)
    })
    expect(container.querySelector('[role="status"]')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(container.querySelector('[role="status"]')?.textContent ?? '').toContain('reconnected.graph.json')
  })

  it('does not pollute target session selection state when sending across Sessions, and supports SelectionToolbar askSelection', async () => {
    const s1 = 'session-1' as SessionId
    const s2 = 'session-2' as SessionId
    const multiSessions: SessionState = {
      ids: [s1, s2],
      byId: {
        [s1]: { id: s1, updatedAt: 1000, blank: false, retainedBy: { mainView: 1 } } as never,
        [s2]: { id: s2, updatedAt: 2000, blank: false, retainedBy: {} } as never,
      },
      phase: 'ready',
      projectionsBySession: {
        [s1]: { values: { title: '主会话 1' } } as never,
        [s2]: { values: { title: '目标会话 2' } } as never,
      },
    }

    const updateSpy = vi.fn(async (_sid: string, _state: GraphSelectionState) => ({ ok: true as const, value: undefined }))
    const mockRemote: GraphSelectionRemote = {
      update: updateSpy,
      clear: vi.fn(async () => ({ ok: true as const, value: undefined })),
      current: vi.fn(async () => ({ ok: true as const, value: null })),
      watch: vi.fn(() => ({
        send: () => {},
        end: () => {},
        dispose: () => {},
        async *[Symbol.asyncIterator]() { yield null },
      })),
    } as never

    const sentPrompts: Array<{ sessionId: string; text: string }> = []
    const draftedPrompts: Array<{ sessionId: string; draft: string }> = []
    setSessionSender(async (sid, text) => { sentPrompts.push({ sessionId: sid, text }) })
    setSessionDrafter(async (sid, draft) => {
      draftedPrompts.push({ sessionId: sid, draft })
      return 'drafted'
    })

    act(() => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: GraphKey) => zh[key]}
            sessionId={s1}
            useSessions={selector => selector(multiSessions)}
            useWorkspaces={selector => selector(emptyWorkspaces)}
            selection={mockRemote}
          />
        </ReactFlowProvider>,
      )
    })

    // Select a node so SelectionToolbar mounts.
    const store = getGraphSessionStore(s1, zh.fileName)
    act(() => {
      store.setNodes(current => current.map((n, idx) => (idx === 0 ? { ...n, selected: true } : n)), { persist: false })
    })

    // Test SelectionToolbar's "追问选中项" button.
    const askSelectionBtn = container.querySelector(`button[aria-label="${zh.askSelection}"]`) as HTMLButtonElement | null
    expect(askSelectionBtn).not.toBeNull()
    await act(async () => { askSelectionBtn?.click() })
    expect(draftedPrompts).toHaveLength(1)
    expect(draftedPrompts[0]?.sessionId).toBe(s1)
    expect(draftedPrompts[0]?.draft).toContain('start')

    // Open SendMenu, pick Session 2, and send: updateSpy MUST NOT be called with s2!
    updateSpy.mockClear()
    const sendMenuBtn = container.querySelector(`button[aria-label="${zh.sendToSession}"]`) as HTMLButtonElement | null
    act(() => { sendMenuBtn?.click() })

    const targetToggle = document.body.querySelector(
      `[aria-label="${zh.sendMenuTitle}"] [aria-expanded]`,
    ) as HTMLButtonElement | null
    act(() => { targetToggle?.click() })
    const s2Option = Array.from(document.body.querySelectorAll('[role="option"]')).find(el => el.textContent?.includes('目标会话 2')) as HTMLButtonElement | undefined
    expect(s2Option).toBeDefined()
    act(() => { s2Option?.click() })

    const askSendItem = Array.from(document.body.querySelectorAll('button')).find(el => el.textContent?.includes(zh.sendAsk))
    await act(async () => { askSendItem?.click() })

    expect(sentPrompts).toHaveLength(1)
    expect(sentPrompts[0]?.sessionId).toBe(s2)
    expect(sentPrompts[0]?.text).toContain('start')
    expect(updateSpy.mock.calls.some(call => call[0] === s2)).toBe(false)
  })

  it.each(['toolbar', 'close', 'escape'])('clears the search on %s and only reports misses for a nonblank query', (exit) => {
    act(() => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={translateGraph}
            sessionId="search-exits"
            useSessions={selector => selector(emptySessionList)}
            useWorkspaces={selector => selector(emptyWorkspaces)}
          />
        </ReactFlowProvider>,
      )
    })
    makeVisible(container.querySelector('section')!)
    const trigger = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.searchPlaceholder}"]`)!
    const search = () => container.querySelector<HTMLInputElement>(`input[aria-label="${zh.searchPlaceholder}"]`)
    act(() => { trigger.click() })
    const input = search()!
    const typeQuery = (value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    expect(container.textContent).not.toContain(zh.searchNoResults)
    typeQuery('   ')
    expect(container.textContent).not.toContain(zh.searchNoResults)
    typeQuery('missing-node-8342')
    expect(container.textContent).toContain(zh.searchNoResults)
    act(() => {
      if (exit === 'toolbar') trigger.click()
      else if (exit === 'close') input.parentElement!.querySelector<HTMLButtonElement>(`button[aria-label="${zh.close}"]`)!.click()
      else input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(search()).toBeNull()
    expect(document.activeElement).toBe(trigger)
    act(() => { trigger.click() })
    expect(search()?.value).toBe('')
    expect(container.textContent).not.toContain(zh.searchNoResults)
  })

  it('stops immediate propagation on Ctrl+Shift+F, triggers save on Ctrl+S, guards SequenceEditor IME Enter, and stops Escape bubble in GraphFrameView', async () => {
    const sessionId = 'session-shortcuts'
    const savePickerSpy = vi.fn().mockRejectedValue(new DOMException('aborted', 'AbortError'))
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      writable: true,
      value: savePickerSpy,
    })

    act(() => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: GraphKey) => zh[key]}
            sessionId={sessionId}
            useSessions={selector => selector(emptySessionList)}
            useWorkspaces={selector => selector(emptyWorkspaces)}
          />
        </ReactFlowProvider>,
      )
    })

    const section = container.querySelector('section')!
    makeVisible(section)
    const addBtn = section.querySelector(`button[aria-label="${zh.addNode}"]`) as HTMLButtonElement
    addBtn.focus()

    // Downstream window capture listener must NOT fire when Ctrl+Shift+F is handled by GraphCanvas.
    const downstreamForkListener = vi.fn()
    window.addEventListener('keydown', downstreamForkListener, true)
    try {
      act(() => {
        addBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))
      })
      expect(downstreamForkListener).not.toHaveBeenCalled()
      expect(container.querySelector(`input[aria-label="${zh.searchPlaceholder}"]`)).not.toBeNull()

      // Ctrl+S triggers save() and also stops immediate propagation.
      addBtn.focus()
      act(() => {
        addBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }))
      })
      expect(savePickerSpy).toHaveBeenCalledTimes(1)
      expect(downstreamForkListener).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('keydown', downstreamForkListener, true)
      Reflect.deleteProperty(window, 'showSaveFilePicker')
    }

    // SequenceEditor IME composition guard on Enter.
    const onSeqChange = vi.fn()
    act(() => {
      root?.render(
        <SequenceEditor
          participants={['Alice']}
          messages={[]}
          labels={{
            participants: zh.participants, messages: zh.messages,
            addParticipant: zh.addParticipant, participantPlaceholder: zh.participantPlaceholder,
            addMessage: zh.addMessage, messageLabel: zh.messageLabel,
            dashed: zh.dashedLabel, remove: zh.removeItem,
          }}
          onChange={onSeqChange}
        />,
      )
    })
    const chipInput = container.querySelector(`input[placeholder="${zh.participantPlaceholder}"]`) as HTMLInputElement
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(chipInput, '网关')
      chipInput.dispatchEvent(new Event('input', { bubbles: true }))
      chipInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
    })
    expect(onSeqChange).not.toHaveBeenCalled()
    act(() => {
      chipInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: false, bubbles: true, cancelable: true }))
    })
    expect(onSeqChange).toHaveBeenCalledWith({ participants: ['Alice', '网关'], messages: [] })

    // GraphFrameView title input Escape stops bubbling.
    act(() => {
      root?.render(
        <ReactFlowProvider>
          <GraphFrameView
            id="f-esc"
            type="frame"
            data={{ label: '原始标题', color: 'violet', carry: false }}
            selected={false}
            dragging={false}
            zIndex={-1}
            selectable
            deletable
            draggable
            isConnectable={false}
            positionAbsoluteX={0}
            positionAbsoluteY={0}
          />
        </ReactFlowProvider>,
      )
    })
    const titleSpan = Array.from(container.querySelectorAll('span')).find(el => el.textContent === '原始标题')!
    act(() => {
      titleSpan.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    const frameInput = container.querySelector('input[type="text"]') as HTMLInputElement
    expect(frameInput).not.toBeNull()
    const bubbleEscapeSpy = vi.fn()
    container.addEventListener('keydown', bubbleEscapeSpy)
    act(() => {
      frameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(bubbleEscapeSpy).not.toHaveBeenCalled()
    expect(container.querySelector('input[type="text"]')).toBeNull()
  })

  it('renders source-citation count and certainty badges on GraphNodeView and live-merges Host watchWrites without FileSystemFileHandle', async () => {
    act(() => {
      root?.render(
        <ReactFlowProvider>
          <GraphNodeView
            id="n-meta"
            type="graph"
            data={{
              label: '鉴权网关',
              description: '统一入口',
              shape: 'component',
              certainty: 'uncertain',
              sources: [
                { kind: 'file', label: '入口源码', path: 'src/gateway.ts', line: 15 },
                { kind: 'kb', label: '架构白皮书', path: 'docs/arch.pdf', page: 4 },
              ],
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
        </ReactFlowProvider>,
      )
    })

    const certaintyEl = container.querySelector('[data-node-certainty="uncertain"]')
    const sourcesEl = container.querySelector('[data-node-sources="2"]')
    expect(certaintyEl?.textContent).toBe(zh.certaintyUncertain)
    expect(sourcesEl?.textContent).toBe(zh.sourcesCountBadge.replace('{count}', '2'))
    expect(sourcesEl?.getAttribute('title')).toContain('src/gateway.ts:15')
    expect(sourcesEl?.getAttribute('title')).toContain('docs/arch.pdf p.4')

    // Verify Host watchWrites -> readGraph updates GraphCanvas live without FileSystemFileHandle!
    const sessionId = 'session-live-write'
    let pushWrite!: (event: { filePath: string; sha256: string; updatedAt: number }) => void
    const aiGraph: GraphFile = {
      format: 'avenlo-graph',
      version: 1,
      name: 'AI 生成架构图',
      graphType: 'architecture',
      nodes: [
        { id: 'ai-1', label: 'AI 节点', x: 50, y: 80, certainty: 'verified' },
      ],
      edges: [],
    }
    const aiText = JSON.stringify(aiGraph)
    const sha = 'c'.repeat(64)

    const liveRemote = {
      update: vi.fn(async () => ({ ok: true as const, value: undefined })),
      clear: vi.fn(async () => ({ ok: true as const, value: undefined })),
      current: vi.fn(async () => ({ ok: true as const, value: null })),
      watch: vi.fn(() => ({
        send: () => {},
        end: () => {},
        dispose: () => {},
        async *[Symbol.asyncIterator]() { yield null },
      })),
      watchWrites: vi.fn((_sid: string, signal?: AbortSignal) => ({
        send: () => {},
        end: () => {},
        dispose: () => {},
        async *[Symbol.asyncIterator]() {
          yield null
          const nextEvent = await new Promise<{ filePath: string; sha256: string; updatedAt: number } | null>((resolve) => {
            pushWrite = resolve
            signal?.addEventListener('abort', () =>{  resolve(null) }, { once: true })
          })
          if (nextEvent !== null) yield nextEvent
        },
      })),
      readGraph: vi.fn(async () => ({
        ok: true as const,
        value: { filePath: 'ai-arch.graph.json', text: aiText, sha256: sha },
      })),
    } as never

    act(() => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={(key: GraphKey) => zh[key]}
            sessionId={sessionId}
            useSessions={selector => selector(emptySessionList)}
            useWorkspaces={selector => selector(emptyWorkspaces)}
            selection={liveRemote}
          />
        </ReactFlowProvider>,
      )
    })

    await vi.waitFor(() => { expect(typeof pushWrite).toBe('function') })
    await act(async () => {
      pushWrite({ filePath: 'ai-arch.graph.json', sha256: sha, updatedAt: Date.now() })
    })
    await vi.waitFor(() => {
      const state = getGraphSessionStore(sessionId, zh.fileName).getState()
      expect(state.fileName).toBe('ai-arch.graph.json')
      expect(state.nodes.map(n => n.id)).toEqual(['ai-1'])
      expect(state.status?.key).toBe('autoMerged')
    })
  })

  it('persists card collapse state (E9), removes outer drag-handle titles (E6), and supports narrow-pane inspector toggle + workspace Save (E5, C6)', async () => {
    // 1. GraphNodeView E6: no outer/drag-handle title on card or shapes; title lives strictly on clipped text
    act(() => {
      root?.render(
        <ReactFlowProvider>
          <GraphNodeView
            id="n-card"
            type="graph"
            data={{ label: '无外层悬停卡片', description: '说明文字', collapsed: true }}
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
        </ReactFlowProvider>,
      )
    })
    const outerNode = container.querySelector('[data-graph-node="无外层悬停卡片"]')
    const dragHandle = container.querySelector('.drag-handle')
    expect(outerNode?.getAttribute('title')).toBeNull()
    expect(dragHandle?.getAttribute('title')).toBeNull()
    const collapsedQuestionEl = Array.from(container.querySelectorAll('div')).find(
      el => el.textContent === '无外层悬停卡片' && el.getAttribute('title') === '无外层悬停卡片',
    )
    expect(collapsedQuestionEl).toBeDefined()

    act(() => {
      root?.render(
        <ReactFlowProvider>
          <GraphNodeView
            id="n-comp"
            type="graph"
            data={{ label: '网关组件', shape: 'component', description: '转发请求' }}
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
        </ReactFlowProvider>,
      )
    })
    expect(container.querySelector('[data-graph-node="网关组件"]')?.getAttribute('title')).toBeNull()
    expect(container.querySelector('.drag-handle')?.getAttribute('title')).toBeNull()

    // 2. Narrow workbench (E5 <= 540px), E9 node.data.collapsed roundtrip across GraphCanvas, and C6 workspace Save wiring
    const origInnerWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 480 })
    try {
      const sessionId = 'session-e5-e9-c6'
      const initialSha = 'a'.repeat(64)
      const savedSha = 'b'.repeat(64)
      const workspaceId = 'c'.repeat(64)
      const writeGraph = vi.fn(async (_sid: string, filePath: string, text: string) => ({
        ok: true as const,
        value: { filePath, text, sha256: savedSha, workspaceId },
      }))
      const workspaceRemote = {
        update: vi.fn(async () => ({ ok: true as const, value: undefined })),
        clear: vi.fn(async () => ({ ok: true as const, value: undefined })),
        current: vi.fn(async () => ({ ok: true as const, value: null })),
        watch: vi.fn(() => ({
          send: () => {},
          end: () => {},
          dispose: () => {},
          async *[Symbol.asyncIterator]() { yield null },
        })),
        writeGraph,
      } as never

      const store = getGraphSessionStore(sessionId, zh.fileName)
      const doc: GraphFile = {
        format: 'avenlo-graph',
        version: 1,
        name: 'bound.graph.json',
        graphType: 'knowledge',
        nodes: [
          { id: 'n1', label: '第一张卡片', x: 0, y: 0 },
          { id: 'n2', label: '第二张卡片', x: 320, y: 0 },
        ],
        edges: [],
      }
      store.loadSynchronizedText(JSON.stringify(doc), 'bound.graph.json', {
        workspaceFilePath: 'docs/bound.graph.json',
        workspaceId,
        sha256: initialSha,
      })
      store.setNodes(list => list.map(n => ({ ...n, selected: n.id === 'n1' })), { persist: false })

      act(() => {
        root?.render(
          <ReactFlowProvider>
            <GraphCanvas
              t={(key: GraphKey) => zh[key]}
              sessionId={sessionId}
              useSessions={selector => selector(emptySessionList)}
              useWorkspaces={selector => selector(emptyWorkspaces)}
              selection={workspaceRemote}
            />
          </ReactFlowProvider>,
        )
      })

      // E5: <=540px defaults inspector to collapsed summary bar
      const collapsedAside = container.querySelector('aside')
      expect(collapsedAside).not.toBeNull()
      expect(collapsedAside?.hasAttribute('data-collapsed')).toBe(true)
      expect(collapsedAside?.textContent).toContain('第一张卡片')
      expect(collapsedAside?.textContent).toContain(zh.editProperties)
      expect(container.querySelector('aside input')).toBeNull()

      // Selecting another node keeps the inspector collapsed and updates the selected summary
      act(() => {
        store.setNodes(list => list.map(n => ({ ...n, selected: n.id === 'n2' })), { persist: false })
      })
      expect(container.querySelector('aside')?.hasAttribute('data-collapsed')).toBe(true)
      expect(container.querySelector('aside')?.textContent).toContain('第二张卡片')

      // Clicking "编辑属性" expands inspector and remembers preference
      const editBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('aside button')).find(
        b => b.textContent === zh.editProperties,
      )
      expect(editBtn).toBeDefined()
      act(() => { editBtn!.click() })
      expect(container.querySelector('aside')?.hasAttribute('data-collapsed')).toBe(false)
      expect(container.querySelector('aside input')).not.toBeNull()
      expect(localStorage.getItem('avenlo.graph.inspectorCollapsed.narrow')).toBe('0')

      // Top-right collapse button collapses it back and saves preference
      const collapseBtn = container.querySelector<HTMLButtonElement>(`aside button[aria-label="${zh.collapse}"]`)
      expect(collapseBtn).not.toBeNull()
      act(() => { collapseBtn!.click() })
      expect(container.querySelector('aside')?.hasAttribute('data-collapsed')).toBe(true)
      expect(localStorage.getItem('avenlo.graph.inspectorCollapsed.narrow')).toBe('1')

      const nodeToggle = container.querySelector<HTMLButtonElement>('[data-graph-node="第一张卡片"] button[aria-expanded="true"]')
      expect(nodeToggle).not.toBeNull()
      act(() => { nodeToggle?.click() })
      const patchedNode = store.getState().nodes.find(n => n.id === 'n1')
      expect(patchedNode?.data).toMatchObject({ label: '第一张卡片', collapsed: true })
      expect(store.getState().dirty).toBe(true)

      // C6: Save toolbar button writes directly to bound workspaceFilePath via writeGraph
      const saveBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.save}"]`)
      expect(saveBtn).not.toBeNull()
      await act(async () => {
        saveBtn!.click()
        await Promise.resolve()
      })
      expect(writeGraph).toHaveBeenCalledWith(
        sessionId,
        'docs/bound.graph.json',
        expect.stringContaining('"collapsed": true'),
        initialSha,
        workspaceId,
        expect.any(AbortSignal),
      )
      expect(store.getState().dirty).toBe(false)
      expect(store.getState().status?.key).toBe('saved')
      expect(store.getState().workspaceFilePath).toBe('docs/bound.graph.json')

      // C6 failure case: failing writeGraph keeps dirty:true, workspaceFilePath, and sets saveFailed
      act(() => {
        store.setNodes(list => list.map(n => (n.id === 'n2' ? { ...n, position: { x: 400, y: 20 } } : n)), { markDirty: true })
      })
      writeGraph.mockRejectedValueOnce(new Error('permission denied'))
      await act(async () => {
        saveBtn!.click()
        await Promise.resolve()
      })
      expect(store.getState().dirty).toBe(true)
      expect(store.getState().workspaceFilePath).toBe('docs/bound.graph.json')
      expect(store.getState().status?.key).toBe('saveFailed')
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origInnerWidth })
    }
  })

  it('adds localized aria-label on GraphEdgeView delete button, separates parallel edge paths, and hides edge labels at map zoom (E6, E8)', async () => {
    const testNodes = [
      {
        id: 'n1',
        type: 'graph',
        position: { x: 0, y: 0 },
        data: { label: '起点' },
      },
      {
        id: 'n2',
        type: 'graph',
        position: { x: 400, y: 0 },
        data: { label: '终点' },
      },
    ]
    const testEdges = [
      { id: 'e-fwd', source: 'n1', target: 'n2', type: 'avenlo', label: '正向调用', selected: true },
      { id: 'e-rev', source: 'n2', target: 'n1', type: 'avenlo', label: '反向回调结果非常长用于验证文本截断溢出省略号显示' },
    ]
    const renderEdgesAtZoom = (zoom: number) => (
      <div style={{ width: 800, height: 600 }}>
        <ReactFlow
          key={String(zoom)}
          width={800}
          height={600}
          nodes={testNodes}
          edges={testEdges}
          defaultViewport={{ x: 0, y: 0, zoom }}
          minZoom={0.04}
          fitView={false}
        >
          <svg width="800" height="600" aria-hidden="true">
            <GraphEdgeView
              id="e-fwd"
              source="n1"
              target="n2"
              sourceX={200}
              sourceY={40}
              targetX={400}
              targetY={40}
              sourcePosition={Position.Right}
              targetPosition={Position.Left}
              label="正向调用"
              selected
              animated={false}
              data={{ kind: 'association' }}
              sourceHandleId={null}
              targetHandleId={null}
              selectable
              deletable
            />
            <GraphEdgeView
              id="e-rev"
              source="n2"
              target="n1"
              sourceX={400}
              sourceY={40}
              targetX={200}
              targetY={40}
              sourcePosition={Position.Left}
              targetPosition={Position.Right}
              label="反向回调结果非常长用于验证文本截断溢出省略号显示"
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

    // Render at work zoom (zoom = 1): parallel paths + midpoint label capsules are separated and delete button has aria-label
    await act(async () => {
      root?.render(renderEdgesAtZoom(1))
      await Promise.resolve()
    })

    const edgePaths = Array.from(container.querySelectorAll<SVGPathElement>('path.react-flow__edge-path')).map(
      el => el.getAttribute('d'),
    )
    expect(edgePaths).toHaveLength(2)
    expect(edgePaths[0]).not.toBe(edgePaths[1])

    const deleteButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).filter(
      btn => btn.getAttribute('aria-label') === zh.deleteEdgeNamed.replace('{label}', '正向调用'),
    )
    expect(deleteButtons).toHaveLength(1)
    expect(container.textContent).toContain('正向调用')
    expect(container.textContent).toContain('反向回调结果')
    const labelWrappers = Array.from(container.querySelectorAll<HTMLDivElement>('.react-flow__edgelabel-renderer > div'))
    expect(labelWrappers).toHaveLength(2)
    expect(labelWrappers[0]?.style.transform).not.toBe(labelWrappers[1]?.style.transform)

    // Switch to map zoom (zoom = 0.45): midpoint edge label pills hide while selected edge delete button remains rendered
    await act(async () => {
      root?.render(renderEdgesAtZoom(0.45))
      await Promise.resolve()
    })
    const rendererText = container.querySelector('.react-flow__edgelabel-renderer')?.textContent ?? ''
    expect(rendererText).not.toContain('正向调用')
    expect(rendererText).not.toContain('反向回调结果')
    const mapZoomDeleteBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${zh.deleteEdgeNamed.replace('{label}', '正向调用')}"]`,
    )
    expect(mapZoomDeleteBtn).not.toBeNull()
  })

  it('persists dropped .xlsx, .pptx, .png, and .md files via storeAttachment and rejects > 8 MiB drops', async () => {
    const sid = 'graph-drop-full-formats'
    const workspaceId = 'd'.repeat(64)
    const store = getGraphSessionStore(sid, zh.fileName)
    store.loadSynchronizedText(
      JSON.stringify({ format: 'avenlo-graph', version: 1, nodes: [], edges: [] }),
      'drop-target.graph.json',
      { workspaceFilePath: 'drop-target.graph.json', workspaceId, sha256: 'e'.repeat(64) },
    )
    const storeAttachment = vi.fn<NonNullable<GraphSelectionRemote['storeAttachment']>>(
      async (_sessionId, wsId, name, encoded) => ({
        ok: true,
        value: {
          name,
          objectName: `avenlo-graph-${wsId ?? 'none'}-${name}`,
          attachmentId: `sha256:${'f'.repeat(64)}`,
          bytes: Math.floor((encoded.length * 3) / 4),
        },
      }),
    )
    const unexpected = (): never => { throw new Error('Unexpected graph RPC') }
    const remote: GraphSelectionRemote = {
      storeAttachment,
      clear: unexpected,
      current: unexpected,
      readGraph: unexpected,
      update: async () => ({ ok: true, value: undefined }),
      watch: unexpected,
      watchWrites: unexpected,
      writeGraph: unexpected,
    }
    await act(async () => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={key => zh[key]}
            sessionId={sid}
            useSessions={select => select(emptySessionList)}
            useWorkspaces={select => select(emptyWorkspaces)}
            selection={remote}
            managedWrites
          />
        </ReactFlowProvider>,
      )
    })
    const dropSurface = container.querySelector<HTMLDivElement>('[role="application"]')
    expect(dropSurface).not.toBeNull()

    const xlsxFile = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'metrics.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
    const pptxFile = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'slides.pptx', {
      type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    })
    const pngFile = new File(
      [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
      'arch.png',
      { type: 'image/png' },
    )
    const mdFile = new File(['# Notes\nhello'], 'notes.md', { type: 'text/markdown' })

    await act(async () => {
      const dropEvent = new Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(dropEvent, 'dataTransfer', {
        value: { files: [xlsxFile, pptxFile, pngFile, mdFile] },
      })
      Object.defineProperty(dropEvent, 'clientX', { value: 120 })
      Object.defineProperty(dropEvent, 'clientY', { value: 140 })
      dropSurface?.dispatchEvent(dropEvent)
      await vi.waitFor(() => {
        expect(storeAttachment).toHaveBeenCalledTimes(4)
      })
    })

    const calledNames = storeAttachment.mock.calls.map(call => call[2])
    expect(calledNames).toEqual(['metrics.xlsx', 'slides.pptx', 'arch.png', 'notes.md'])
    const nodesAfterDrop = store.getState().nodes
    expect(nodesAfterDrop).toHaveLength(4)
    for (const [idx, expectedName] of calledNames.entries()) {
      expect(nodesAfterDrop[idx]?.data).toMatchObject({
        material: 'file',
        fileName: expectedName,
        carried: { node: { attachment: { name: expectedName } } },
      })
    }

    // Oversized (> 8 MiB) file drop triggers attachmentFailed status without calling storeAttachment
    storeAttachment.mockClear()
    const oversizedFile = new File(['x'], 'oversized.pptx', {
      type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    })
    Object.defineProperty(oversizedFile, 'size', { value: 8 * 1024 * 1024 + 1 })
    await act(async () => {
      const overEvent = new Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(overEvent, 'dataTransfer', { value: { files: [oversizedFile] } })
      dropSurface?.dispatchEvent(overEvent)
      await vi.waitFor(() => {
        expect(store.getState().status?.key).toBe('attachmentFailed')
      })
    })
    expect(storeAttachment).not.toHaveBeenCalled()

    // Explicit user graph edit emits throttled avenlo-explain:reaction (explored / 右侧思维图)
    const reactionSpy = vi.fn()
    const onReaction = (event: Event): void => { reactionSpy((event as CustomEvent).detail) }
    window.addEventListener('avenlo-explain:reaction', onReaction)
    try {
      const addNodeBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.addNode}"]`)
        ?? container.querySelector<HTMLButtonElement>('[data-avenlo-graph-add-node]')
        ?? Array.from(container.querySelectorAll('button')).find(btn => btn.textContent?.includes(zh.addNode))
      expect(addNodeBtn).toBeDefined()
      await act(async () => { addNodeBtn?.click() })
      expect(reactionSpy).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'explored',
        topic: '右侧思维图',
      }))
    } finally {
      window.removeEventListener('avenlo-explain:reaction', onReaction)
    }
  })

  it('aborts in-flight unary RPC AbortSignals on GraphCanvas and GraphSelectionChip unmount', async () => {
    const sid = 'abort-unmount-session'
    const workspaceId = 'e'.repeat(64)
    const store = getGraphSessionStore(sid, zh.fileName)
    store.loadSynchronizedText(
      JSON.stringify({ format: 'avenlo-graph', version: 1, name: 'abort.graph.json', nodes: [{ id: 'n1', label: 'A', x: 0, y: 0 }], edges: [] }),
      'abort.graph.json',
      { workspaceFilePath: 'abort.graph.json', workspaceId, sha256: 'f'.repeat(64) },
    )
    const capturedSignals: AbortSignal[] = []
    const prepareEditDeferred = Promise.withResolvers<Awaited<ReturnType<NonNullable<GraphSelectionRemote['prepareEdit']>>>>()
    const prepareEdit = vi.fn<NonNullable<GraphSelectionRemote['prepareEdit']>>((_s, _p, _w, _h, signal) => {
      if (signal !== undefined) capturedSignals.push(signal)
      return prepareEditDeferred.promise
    })
    const updateDeferred = Promise.withResolvers<Awaited<ReturnType<GraphSelectionRemote['update']>>>()
    const chipUpdate = vi.fn<GraphSelectionRemote['update']>((_s, _st, signal) => {
      if (signal !== undefined) capturedSignals.push(signal)
      return updateDeferred.promise
    })
    const remote: GraphSelectionRemote = {
      update: vi.fn<GraphSelectionRemote['update']>(async (_s, _st, signal) => {
        if (signal !== undefined) capturedSignals.push(signal)
        return { ok: true as const, value: undefined }
      }),
      prepareEdit,
      clear: vi.fn(),
      current: vi.fn(),
      readGraph: vi.fn(),
      writeGraph: vi.fn(),
      watch: () => ({ send() {}, end() {}, dispose() {}, async *[Symbol.asyncIterator]() { yield null } }),
      watchWrites: () => ({ send() {}, end() {}, dispose() {}, async *[Symbol.asyncIterator]() { yield null } }),
    }
    await act(async () => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={key => zh[key]}
            sessionId={sid}
            useSessions={select => select(emptySessionList)}
            useWorkspaces={select => select(emptyWorkspaces)}
            selection={remote}
            managedWrites
          />
        </ReactFlowProvider>,
      )
    })
    act(() => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.sendToSession}"]`)?.click() })
    const editBtn = Array.from(document.body.querySelectorAll('button')).find(button => button.textContent === '请 AI 原位修改当前图')
    expect(editBtn).toBeDefined()
    act(() => { editBtn?.click() })
    await vi.waitFor(() => { expect(prepareEdit).toHaveBeenCalledOnce() })
    expect(capturedSignals).toHaveLength(2)
    expect(capturedSignals[1]?.aborted).toBe(false)

    await act(async () => { root?.render(null) })
    expect(capturedSignals[1]?.aborted).toBe(true)
    prepareEditDeferred.reject(new DOMException('Aborted', 'AbortError'))
    await act(async () => { await Promise.resolve() })
    expect(store.getState().status?.key).not.toBe('sendFailed')

    const chipState: GraphSelectionState = {
      graph: { name: 'abort.graph.json', filePath: 'abort.graph.json', dirty: false, savedToFile: true, nodeCount: 1, edgeCount: 0 },
      selection: { nodes: [{ id: 'n1', label: 'A' }], edges: [], nodeCount: 1, edgeCount: 0, truncated: false },
    }
    const chipRemote: GraphSelectionRemote = {
      update: chipUpdate,
      clear: vi.fn(),
      current: vi.fn(),
      readGraph: vi.fn(),
      writeGraph: vi.fn(),
      watchWrites: vi.fn(),
      watch: () => ({ send() {}, end() {}, dispose() {}, async *[Symbol.asyncIterator]() { yield chipState } }),
    }
    await act(async () => {
      root?.render(
        <GraphSelectionChip
          {...standard}
          {...sessionHooks}
          t={translateGraph}
          sessionId={sid as SessionId}
          selection={chipRemote}
        />,
      )
    })
    act(() => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.selectionChipClear}"]`)?.click() })
    expect(chipUpdate).toHaveBeenCalledOnce()
    const chipSignal = capturedSignals.at(-1)
    expect(chipSignal).toBeInstanceOf(AbortSignal)
    expect(chipSignal?.aborted).toBe(false)

    await act(async () => { root?.render(null) })
    expect(chipSignal?.aborted).toBe(true)
    updateDeferred.reject(new DOMException('Aborted', 'AbortError'))
    await act(async () => { await Promise.resolve() })
  })

  it('renders the editor textarea and saves typed content when editing an empty downloadable file', () => {
    const onSave = vi.fn()
    const onDownload = vi.fn()
    act(() => {
      root?.render(
        <GraphReader
          material={{
            id: 'file-empty-downloadable',
            label: 'Empty Attachment',
            material: 'file',
            content: '',
            fileName: 'spec.pdf',
            mime: 'application/pdf',
          }}
          index={0}
          total={1}
          labels={{ ...readerLabels, download: zh.downloadAttachment }}
          onClose={() => {}}
          onPrevious={() => {}}
          onNext={() => {}}
          onSave={onSave}
          onDownload={onDownload}
        />,
      )
    })

    // At rest, downloadable empty file shows download button without empty placeholder or textarea.
    const downloadButton = Array.from(container.querySelectorAll('button'))
      .find(button => button.textContent === zh.downloadAttachment)
    expect(downloadButton).toBeDefined()
    expect(container.querySelector('textarea')).toBeNull()
    expect(container.textContent).not.toContain(readerLabels.empty)

    // Clicking Edit reveals the textarea, accepts input, and saves typed content.
    const editButton = Array.from(container.querySelectorAll('button'))
      .find(button => button.textContent === readerLabels.edit)
    expect(editButton).toBeDefined()
    act(() => { editButton?.click() })

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')
    expect(textarea).not.toBeNull()
    act(() => {
      if (textarea !== null) textarea.value = 'Added notes for empty file'
    })
    const saveButton = Array.from(container.querySelectorAll('button'))
      .find(button => button.textContent === readerLabels.save)
    expect(saveButton).toBeDefined()
    act(() => { saveButton?.click() })
    expect(onSave).toHaveBeenCalledWith('Added notes for empty file')
  })

  it('blocks overwriting corrupted disk .graph.json on save and aborts swap writable on write/close failure', async () => {
    const sid = 'corrupt-disk-and-swap-abort'
    const store = getGraphSessionStore(sid, zh.fileName)
    const initialJson = JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      name: 'bound.graph.json',
      nodes: [{ id: 'n1', label: 'Origin', x: 0, y: 0 }],
      edges: [],
    })
    let disk = '{corrupted json on disk'
    const createWritable = vi.fn(async () => ({
      write: async (text: string) => { disk = text },
      close: async () => {},
      abort: vi.fn(async () => {}),
    }))
    const handle = {
      name: 'bound.graph.json',
      getFile: async () => Object.assign(new File([], 'bound.graph.json'), { text: async () => disk }),
      createWritable,
    }
    store.loadSynchronizedText(initialJson, 'bound.graph.json', { fileHandle: handle, workspaceFilePath: undefined })
    store.setNodes([{ id: 'n1', type: 'graph', position: { x: 0, y: 0 }, data: { label: 'Local edit' } }], { markDirty: true })

    // 1. Existing handle save MUST refuse to overwrite corrupted disk file (outcome === 'invalid')
    await act(async () => {
      root?.render(
        <ReactFlowProvider>
          <GraphCanvas
            t={key => zh[key]}
            sessionId={sid}
            useSessions={select => select(emptySessionList)}
            useWorkspaces={select => select(emptyWorkspaces)}
          />
        </ReactFlowProvider>,
      )
    })
    const saveBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.save}"]`)
    expect(saveBtn).not.toBeNull()
    await act(async () => { saveBtn?.click() })
    expect(createWritable).not.toHaveBeenCalled()
    expect(disk).toBe('{corrupted json on disk')
    expect(store.getState().status?.key).toBe('invalid')

    // 2. Save As targeting a corrupted disk file MUST ALSO refuse to overwrite
    const saveAsWritable = vi.fn(async () => ({
      write: async () => {},
      close: async () => {},
      abort: vi.fn(async () => {}),
    }))
    const saveAsHandle = {
      name: 'corrupt-target.graph.json',
      getFile: async () => Object.assign(new File([], 'corrupt-target.graph.json'), { text: async () => '{broken target' }),
      createWritable: saveAsWritable,
    }
    vi.stubGlobal('showSaveFilePicker', vi.fn(async () => saveAsHandle))
    try {
      act(() => { container.querySelector<HTMLButtonElement>(`button[aria-label="${zh.moreActions}"]`)?.click() })
      const saveAsBtn = Array.from(document.body.querySelectorAll('button')).find(btn => btn.textContent === zh.saveAs)
      expect(saveAsBtn).toBeDefined()
      await act(async () => { saveAsBtn?.click() })
      expect(saveAsWritable).not.toHaveBeenCalled()
      expect(store.getState().status?.key).toBe('invalid')
    } finally {
      vi.unstubAllGlobals()
    }

    // 3. writeFileAtomicHandle calls writable.abort() on write() error AND close() error before rethrowing
    const abortOnWrite = vi.fn(async () => {})
    const writeErrHandle = {
      name: 'fail-write.graph.json',
      getFile: async () => new File([], 'fail-write.graph.json'),
      createWritable: async () => ({
        write: async () => { throw new Error('disk full') },
        close: async () => {},
        abort: abortOnWrite,
      }),
    }
    await expect(writeFileAtomicHandle(writeErrHandle, '{}')).rejects.toThrow('disk full')
    expect(abortOnWrite).toHaveBeenCalledTimes(1)

    const abortOnClose = vi.fn(async () => {})
    const closeErrHandle = {
      name: 'fail-close.graph.json',
      getFile: async () => new File([], 'fail-close.graph.json'),
      createWritable: async () => ({
        write: async () => {},
        close: async () => { throw new Error('EBUSY swap commit') },
        abort: abortOnClose,
      }),
    }
    await expect(writeFileAtomicHandle(closeErrHandle, '{}')).rejects.toThrow('EBUSY swap commit')
    expect(abortOnClose).toHaveBeenCalledTimes(1)
  })
})
