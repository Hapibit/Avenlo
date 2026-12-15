// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { useSidebarRightOpen } from '../src/client/session-aggregate-ui-store.ts'
import { ConversationHeader } from '../src/client/skeleton/ConversationHeader.tsx'
import { SessionAggregateCard } from '../src/client/skeleton/SessionAggregateCard.tsx'
import type { ConversationSnapshot } from '../src/client/contract/snapshot.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

import { useRef, useSyncExternalStore } from 'react'

function bindStore<T>(store: ReturnType<typeof createSnapshotStore<T>>) {
  return function useBound<S>(selector: (value: T) => S, eq: (a: S, b: S) => boolean = Object.is): S {
    const snap = useSyncExternalStore(
      listener => store.subscribe(listener),
      () => store.getSnapshot(),
    )
    const ref = useRef<{ has: boolean; val?: S }>({ has: false })
    const next = selector(snap)
    if (!ref.current.has || !eq(ref.current.val as S, next)) {
      ref.current = { has: true, val: next }
    }
    return ref.current.val as S
  }
}

describe('ui-conversation streaming & MutationObserver isolation', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  it('useSidebarRightOpen never attaches subtree MutationObserver on document.body and ignores chat token mutations', async () => {
    const observeCalls: Array<{ target: Node; options: MutationObserverInit | undefined }> = []
    const NativeObserver = globalThis.MutationObserver
    class SpyMutationObserver extends NativeObserver {
      override observe(target: Node, options?: MutationObserverInit): void {
        observeCalls.push({ target, options })
        super.observe(target, options)
      }
    }
    vi.stubGlobal('MutationObserver', SpyMutationObserver)

    const appFrame = document.createElement('div')
    appFrame.setAttribute('data-rightbar-collapsed', 'true')
    const chatFlow = document.createElement('div')
    const rightCol = document.createElement('div')
    rightCol.setAttribute('data-rightbar-col', '')
    const panel = document.createElement('div')
    panel.setAttribute('data-sidebar-right-panel', 'push')
    rightCol.appendChild(panel)
    appFrame.append(chatFlow, rightCol)
    document.body.appendChild(appFrame)

    let renderCount = 0
    function Probe({ sid }: { sid: string }) {
      renderCount += 1
      const open = useSidebarRightOpen(sid)
      return <div data-open={String(open)} />
    }

    const view = render(<Probe sid="s1" />)
    expect(observeCalls.filter(c => c.target === document.body && c.options?.subtree === true)).toEqual([])
    const initialRenders = renderCount

    // Streaming DOM mutations inside chatFlow should not trigger useSidebarRightOpen re-renders
    for (let i = 0; i < 40; i++) {
      const span = document.createElement('span')
      span.textContent = `delta-${i}`
      chatFlow.appendChild(span)
    }
    await act(async () => { await Promise.resolve() })
    expect(renderCount).toBe(initialRenders)

    // Opening right sidebar panel inside [data-rightbar-col] updates hook state immediately
    await act(async () => {
      panel.setAttribute('data-sidebar-right-open', 'true')
      await Promise.resolve()
    })
    expect(view.container.querySelector('[data-open="true"]')).not.toBeNull()
  })

  it('ConversationHeader does not re-render on streaming activeTargets updates once active', async () => {
    const sessionStore = createSnapshotStore({
      blank: false,
      awaitingFirstTurn: false,
      running: true,
      promptAttempted: true,
    })
    const convStore = createSnapshotStore<ConversationSnapshot>({
      views: { get: () => undefined, grouped: () => undefined },
      activeTargets: new Set(['chat']),
    })
    let renders = 0
    const HeaderSpy = (props: Parameters<typeof ConversationHeader>[0]) => {
      renders += 1
      return <ConversationHeader {...props} />
    }
    const useSession = bindStore(sessionStore) as never
    const useConversation = bindStore(convStore) as never
    render(
      <HeaderSpy
        sessionId={'s1' as SessionId}
        SessionProvider={({ children }) => children}
        useSession={useSession}
        useConversation={useConversation}
        useSessions={(() => undefined) as never}
        usePanelInfo={(() => ({ activePanelId: null })) as never}
        useResource={(() => ({ status: 'none', value: undefined, failure: undefined })) as never}
        useRemoteAccess={() => true}
        useSessionStatus={(() => new Map()) as never}
        useSessionRetainInfo={() => undefined}
        useSessionAccess={() => true}
        useWorkspaces={(() => ({ items: [] })) as never}
        useWorkspaceAccess={() => true}
        useAccess={() => true}
        useProjection={() => undefined}
        useInput={(() => '') as never}
        inputActions={{} as never}
        renderSlot={() => null}
      />,
    )
    const baseline = renders
    act(() => {
      convStore.set({
        views: { get: () => undefined, grouped: () => undefined },
        activeTargets: new Set(['chat', 'trajectory']),
      })
    })
    expect(renders).toBe(baseline)
  })

  it('SessionAggregateCard ignores updates to unrelated sessions in byId/projections', () => {
    const sid = 's-main' as SessionId
    const convStore = createSnapshotStore<ConversationSnapshot>({
      views: { get: () => undefined, grouped: () => undefined },
      activeTargets: new Set(['chat']),
    })
    const sessionsStore = createSnapshotStore({
      ids: [sid, 's-other' as SessionId],
      byId: {
        [sid]: { id: sid, cwd: '/repo', blank: false, title: 'Main', displayTitle: 'Main' },
        ['s-other']: { id: 's-other' as SessionId, cwd: '/other', blank: false, title: 'Other 1', displayTitle: 'Other 1' },
      },
      phase: 'ready',
      projectionsBySession: {},
    })
    const statusStore = createSnapshotStore(new Map())
    let cardRenders = 0
    const CardSpy = (props: Parameters<typeof SessionAggregateCard>[0]) => {
      cardRenders += 1
      return <SessionAggregateCard {...props} />
    }
    render(
      <CardSpy
        sessionId={sid}
        useConversation={bindStore(convStore) as never}
        useSessions={bindStore(sessionsStore) as never}
        useSessionStatus={bindStore(statusStore) as never}
      />,
    )
    const baseline = cardRenders
    act(() => {
      const prev = sessionsStore.getSnapshot()
      const prevOther = prev.byId['s-other']
      sessionsStore.set({
        ...prev,
        byId: {
          ...prev.byId,
          ['s-other']: { ...prevOther, title: 'Other 2', displayTitle: 'Other 2' },
        },
        projectionsBySession: {
          ['s-other']: { values: { tokenUsage: 123 } },
        },
      })
    })
    expect(cardRenders).toBe(baseline)
  })
})
