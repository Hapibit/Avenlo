// @vitest-environment jsdom
import { performance } from 'node:perf_hooks'
import type { InputActions, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session/client'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EXPLAIN_FRAME_SANDBOX,
  EXPLAIN_HEIGHT_WIRE_KIND,
  ExplainFrameLruPool,
  explainFramePool,
  explainStateSnapshotStore,
  ExplainWidgetCard,
  HostThemeStore,
  zh,
  type ExplainChatNodeCardProps,
  type ExplainTeachingStyle,
} from '../src/client/index.ts'
import type { ExplainTranslate } from '../src/client/explain-card-runtime.ts'
import { EXPLAIN_CHAT_NODE_KIND } from '../src/client/explain-definition.ts'
import { readStreamedWidgetTitle } from '../src/client/frame.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

const emptySessionStatus: SessionStatusSnapshot = new Map()
const zhMessages = new Map<string, string>(Object.entries(zh))
const formatZh: ExplainTranslate = (key, params) => {
  let text = zhMessages.get(key) ?? key
  if (params !== undefined) {
    for (const [paramKey, paramValue] of Object.entries(params)) {
      text = text.replaceAll(`{${paramKey}}`, String(paramValue))
    }
  }
  return text
}

function unboundSlotHook(): never {
  throw new Error('Explain perf test fixture has no backing source for this Slot hook')
}

const standardProps: GlobalStandardProps = {
  usePanelInfo: select => select({ activePanelId: null }),
  useRemoteAccess: () => true,
  useSessions: select => select({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }),
  useSessionStatus: select => select(emptySessionStatus),
  useSessionRetainInfo: unboundSlotHook,
  useSessionAccess: () => true,
  useWorkspaces: select => select({
    items: [],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  }),
  useWorkspaceAccess: () => true,
  useResource: () => ({ status: 'none', value: undefined, failure: undefined }),
}

const sessionHooks: Omit<SessionStandardProps, 'sessionId' | 'useInput' | 'inputActions'> = {
  useSession: unboundSlotHook,
  useProjection: () => undefined,
  useAccess: () => true,
  useChat: unboundSlotHook,
  useTrajectory: unboundSlotHook,
  useConversation: unboundSlotHook,
}

function makeInputState(draft = ''): InputState {
  return {
    draft,
    attachmentIds: [],
    draftRev: 1,
    phase: 'plain',
    occurrences: [],
    queue: [],
  }
}

function makeInputActions(setDraft = vi.fn()): InputActions {
  return {
    captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
    insertText: () => true,
    setDraft,
    persistDraft: () => {},
    addAttachments: () => true,
    removeAttachment: () => {},
    pruneAttachments: () => {},
    submit: () => {},
  }
}

function makeCardProps(overrides: {
  readonly sessionId: SessionId
  readonly callId: string
  readonly html?: string
  readonly preferredHeight?: number
  readonly useInput?: ExplainChatNodeCardProps['useInput']
  readonly setTeachingStyle?: ExplainChatNodeCardProps['setTeachingStyle']
}): ExplainChatNodeCardProps {
  const html = overrides.html ?? '<div>stage</div>'
  return {
    ...standardProps,
    ...sessionHooks,
    sessionId: overrides.sessionId,
    useInput: overrides.useInput ?? (<T,>(selector: (state: InputState) => T): T => selector(makeInputState())),
    inputActions: makeInputActions(),
    node: {
      kind: EXPLAIN_CHAT_NODE_KIND,
      id: overrides.callId,
      target: 'chat',
      key: `key-${overrides.callId}`,
      anchorSeq: SessionSeq(1),
      location: { kind: 'unresolved' },
      groupTree: 'turn',
      visibility: 'visible',
      data: {
        call: {
          phase: 'result',
          callId: overrides.callId,
          content: [],
          isError: false,
          meta: {
            kind: 'avenlo-explain',
            title: 'Interactive Stage Card',
            html,
            ...(overrides.preferredHeight === undefined ? {} : { preferredHeight: overrides.preferredHeight }),
            sizeBytes: html.length,
          },
        },
      },
    },
    openFile: () => {},
    inspectCall: undefined,
    forkAt: () => {},
    loadImage: Object.assign(async () => '', {}),
    fileMentions: () => undefined,
    useTurnData: () => undefined,
    useDisclosure: () => ({ expanded: false, setExpanded: () => {}, toggle: () => {} }),
    useGroupAction: () => ({ current: null }),
    t: formatZh,
    resolveConversationTarget: () => null,
    ...(overrides.setTeachingStyle === undefined ? {} : { setTeachingStyle: overrides.setTeachingStyle }),
  }
}

describe('@deepseek-ai/dsh-client-ui-explain perf, streaming, and lifecycle hardening', () => {
  let root: Root | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    explainFramePool.clear()
    explainStateSnapshotStore.clear()
  })

  afterEach(async () => {
    if (root !== null) {
      await act(async () => { root?.unmount() })
      root = null
    }
    container?.remove()
    container = null
    explainFramePool.clear()
    explainStateSnapshotStore.clear()
    document.documentElement.removeAttribute('data-theme')
    document.body.removeAttribute('data-ds-dark-theme')
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
  })

  it('extracts closed streamed prefix titles without JSON.parse exceptions across large partial payloads', () => {
    expect(readStreamedWidgetTitle('{"title":"Quick Sort Visualizer","html":"<div>chunk', 'Fallback')).toBe(
      'Quick Sort Visualizer',
    )
    expect(readStreamedWidgetTitle('{"title":"Tree \\"AVL\\" Lab","html":"<svg', 'Fallback')).toBe(
      'Tree "AVL" Lab',
    )
    expect(readStreamedWidgetTitle('{"title":"Unclosed title', 'Fallback')).toBe('Fallback')
    expect(readStreamedWidgetTitle('{"html":"<div>first</div>","title":"Late Title"}', 'Fallback')).toBe(
      'Late Title',
    )

    const longHtml = JSON.stringify({
      title: 'Streaming Benchmark',
      html: `<div>${'x'.repeat(24_000)}</div>`,
    })
    const partials = Array.from({ length: 500 }, (_, i) => longHtml.slice(0, 48 + i * 20))
    const started = performance.now()
    for (const partial of partials) {
      expect(readStreamedWidgetTitle(partial, 'Fallback')).toBe('Streaming Benchmark')
    }
    expect(performance.now() - started).toBeLessThan(50)
  })

  it('maintains O(1) activeCount consistency across touch, eviction, release, and clear', () => {
    const pool = new ExplainFrameLruPool(2, 3)
    const evicted: string[] = []
    pool.touch({ key: 's1:c1', sessionId: 's1', inViewport: false, pinned: false, onEvict: () => { evicted.push('s1:c1') }, now: 1 })
    pool.touch({ key: 's1:c2', sessionId: 's1', inViewport: false, pinned: false, onEvict: () => { evicted.push('s1:c2') }, now: 2 })
    expect(pool.activeCount('s1')).toBe(2)
    expect(pool.activeCount()).toBe(2)

    pool.touch({ key: 's1:c3', sessionId: 's1', inViewport: false, pinned: false, onEvict: () => { evicted.push('s1:c3') }, now: 3 })
    expect(evicted).toEqual(['s1:c1'])
    expect(pool.activeCount('s1')).toBe(2)
    expect(pool.activeCount()).toBe(2)

    pool.touch({ key: 's2:c1', sessionId: 's2', inViewport: false, pinned: false, onEvict: () => { evicted.push('s2:c1') }, now: 4 })
    pool.touch({ key: 's2:c2', sessionId: 's2', inViewport: true, pinned: false, onEvict: () => { evicted.push('s2:c2') }, now: 5 })
    expect(pool.activeCount()).toBe(3)
    expect(pool.activeCount('s1')).toBe(1)
    expect(pool.activeCount('s2')).toBe(2)

    pool.release('s2:c2')
    expect(pool.activeCount('s2')).toBe(1)
    expect(pool.activeCount()).toBe(2)
    pool.clear()
    expect(pool.activeCount()).toBe(0)
  })

  it('memoizes HostThemeStore shared snapshots across cards and refreshes when DOM theme changes', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(createElement(ExplainWidgetCard, makeCardProps({
        sessionId: SessionId('sess-theme'),
        callId: 'c-1',
      })))
    })

    const snapA = HostThemeStore.getSharedSnapshot(HostThemeStore.getSnapshot())
    const snapB = HostThemeStore.getSharedSnapshot(HostThemeStore.getSnapshot())
    expect(snapA).toBe(snapB)
    expect(snapA.theme.colorScheme).toBe('light')

    await act(async () => {
      document.documentElement.setAttribute('data-theme', 'dark')
      await Promise.resolve()
    })
    const snapDark = HostThemeStore.getSharedSnapshot(HostThemeStore.getSnapshot())
    expect(snapDark.theme.colorScheme).toBe('dark')
  })

  it('isolates draft selector equality, deduplicates height updates, and handles teaching-style switch', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    const observedSelectorOutputs: unknown[] = []
    const setTeachingStyle = vi.fn(async (_style: ExplainTeachingStyle) => {})
    let currentDraft = 'hello'

    await act(async () => {
      root?.render(createElement(ExplainWidgetCard, makeCardProps({
        sessionId: SessionId('sess-stage'),
        callId: 'c-stage',
        preferredHeight: 360,
        setTeachingStyle,
        useInput: <T,>(selector: (state: InputState) => T): T => {
          const val = selector(makeInputState(currentDraft))
          observedSelectorOutputs.push(val)
          return val
        },
      })))
    })

    // ExplainDraftMirror selector returns phase ('plain'), keeping reference stable across draft text mutations
    expect(observedSelectorOutputs[0]).toBe('plain')
    currentDraft = 'hello world typing more chars'

    const iframe = container.querySelector<HTMLIFrameElement>('iframe')
    expect(iframe?.getAttribute('sandbox')).toBe(EXPLAIN_FRAME_SANDBOX)
    expect(iframe?.style.height).toBe('360px')

    Object.defineProperty(iframe, 'contentWindow', { value: window, configurable: true })

    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        source: window,
        data: { type: EXPLAIN_HEIGHT_WIRE_KIND, token: 'c-stage:0', height: 520 },
      }))
    })
    expect(iframe?.style.height).toBe('520px')

    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        source: window,
        data: { type: EXPLAIN_HEIGHT_WIRE_KIND, token: 'c-stage:0', height: 520 },
      }))
    })
    expect(iframe?.style.height).toBe('520px')

    const styleBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-style="analogy-first"]')
    expect(styleBtn).not.toBeNull()
    await act(async () => { styleBtn?.click() })
    expect(setTeachingStyle).toHaveBeenCalledWith('analogy-first')
    expect(container.querySelector('[data-avenlo-explain-style-replay="analogy-first"]')).not.toBeNull()
  })
})
