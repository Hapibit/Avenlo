// @vitest-environment jsdom
/**
 * Sprint F Wave F1 (Poteto Rule 2: RED-before-GREEN) regressions for ExplainWidgetCard:
 * - P1-U1: off-screen wake after theme switch posts the updated theme on `iframe.load` instead of dropping it prematurely
 * - P2-UI-2: `avenlo-explain:distill-graph-clear` carries `distillId` so one card cancelling/unmounting never clears another card's distill
 */
import type { InputActions, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session/client'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EXPLAIN_THEME_WIRE_KIND,
  EXPLAIN_WIDGET_TOOL_NAME,
  ExplainFrameLruPool,
  ExplainWidgetCard,
  zh,
} from '../src/client/index.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

const emptySessionStatus: SessionStatusSnapshot = new Map()
function unboundSlotHook(): never { throw new Error('unbound test slot hook') }

const standard: GlobalStandardProps = {
  usePanelInfo: select => select({ activePanelId: null }),
  useRemoteAccess: () => true,
  useSessions: select => select({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }),
  useSessionStatus: select => select(emptySessionStatus),
  useSessionRetainInfo: unboundSlotHook,
  useSessionAccess: () => true,
  useWorkspaces: select => select({
    items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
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

function makeInputState(): InputState {
  return {
    draft: '',
    phase: 'plain',
    uploading: false,
    attachments: [],
    references: [],
    submitReady: false,
    submitting: false,
  } as unknown as InputState
}

function makeInputActions(): InputActions {
  return {
    setDraft: vi.fn(),
    insertText: vi.fn(),
    submit: vi.fn(),
    focus: vi.fn(),
  } as unknown as InputActions
}

function formatZh(key: string, params?: Record<string, string | number>): string {
  let out = (zh as Record<string, string>)[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      out = out.replaceAll(`{${k}}`, String(v))
    }
  }
  return out
}

function makeCardBlock(callId: string, title: string) {
  return {
    kind: 'tool-result' as const,
    seq: SessionSeq(10),
    time: 1000,
    callId,
    name: EXPLAIN_WIDGET_TOOL_NAME,
    args: { get: () => undefined } as never,
    call: { name: EXPLAIN_WIDGET_TOOL_NAME, argsRaw: '{}' },
    callTime: 950,
    content: [{ type: 'text' as const, text: 'ok' }],
    isError: false,
    meta: {
      kind: 'avenlo-explain' as const,
      title,
      summary: 'summary',
      html: `<div>${title}</div>`,
      preferredHeight: 320,
      sizeBytes: 32,
    },
    subCalls: [],
  }
}

describe('Sprint F Wave F1 ExplainWidgetCard Poteto Regressions (P1-U1 + P2-UI-2)', () => {
  let container: HTMLDivElement
  let mountRoot: Root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    document.documentElement.removeAttribute('data-theme')
    document.documentElement.removeAttribute('data-ds-dark-theme')
    container = document.createElement('div')
    document.body.appendChild(container)
    mountRoot = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => { mountRoot.unmount() })
    container.remove()
    document.documentElement.removeAttribute('data-theme')
    document.body.removeAttribute('data-ds-dark-theme')
    vi.restoreAllMocks()
  })

  it('P1-U1: delivers updated theme on iframe load after off-screen wake instead of setting lastSyncedThemeJsonRef prematurely', async () => {
    const localPool = new ExplainFrameLruPool(1, 1)
    const sid = SessionId('sess-theme-wake')

    await act(async () => {
      mountRoot.render(
        <ExplainWidgetCard
          {...standard}
          {...sessionHooks}
          sessionId={sid}
          callId="call-wake-theme"
          toolName={EXPLAIN_WIDGET_TOOL_NAME}
          phase="result"
          block={makeCardBlock('call-wake-theme', 'Theme Wake Card')}
          useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
          openFile={() => {}}
          loadImage={Object.assign(async () => '', {})}
          useInput={selector => selector(makeInputState())}
          inputActions={makeInputActions()}
          t={formatZh as never}
          resolveConversationTarget={() => ({ readState: () => ({ draft: '', phase: 'plain' }), setDraft: vi.fn() })}
          sendPrompt={vi.fn(async () => ({ ok: true as const }))}
          pool={localPool}
        />,
      )
    })

    // First load completes in light theme
    const firstIframe = container.querySelector('iframe')
    expect(firstIframe).not.toBeNull()
    await act(async () => { firstIframe?.dispatchEvent(new Event('load')) })

    // Evict card to slept state while off-screen
    await act(async () => {
      localPool.syncState(`${sid}:call-wake-theme`, { inViewport: false, pinned: false })
      localPool.touch({
        key: `${sid}:other-active-card`,
        sessionId: sid,
        inViewport: true,
        pinned: false,
        onEvict: () => {},
      })
    })
    const resumeBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-explain-slept] button')
    expect(resumeBtn).not.toBeNull()

    // Switch host theme to dark while the card is slept (unmounted)
    await act(async () => {
      document.documentElement.setAttribute('data-theme', 'dark')
      document.body.setAttribute('data-ds-dark-theme', '')
      await new Promise(resolve => setTimeout(resolve, 0))
    })

    // Wake the card synchronously so we attach the spy BEFORE jsdom's async srcdoc load fires!
    act(() => { resumeBtn?.click() })
    const wokenIframe = container.querySelector('iframe')
    expect(wokenIframe).not.toBeNull()
    const win = wokenIframe?.contentWindow
    if (win === null || win === undefined) throw new Error('Expected woken iframe contentWindow')
    const postSpy = vi.spyOn(win, 'postMessage').mockImplementation(() => {})

    // Now the freshly mounted iframe finishes loading its srcDoc -> MUST post the dark theme message!
    await act(async () => { wokenIframe?.dispatchEvent(new Event('load')) })
    const themeMsgs = postSpy.mock.calls
      .map(args => args[0] as { type?: string; colorScheme?: string })
      .filter(msg => msg?.type === EXPLAIN_THEME_WIRE_KIND)
    expect(themeMsgs.length).toBeGreaterThanOrEqual(1)
    expect(themeMsgs.at(-1)?.colorScheme).toBe('dark')
  })

  it('P2-UI-2: cancelling distill on Card A does NOT clear Card B pending distill confirm bar in the same session', async () => {
    const localPool = new ExplainFrameLruPool(4, 4)
    const sid = SessionId('sess-multi-distill')
    const sharedProps = {
      ...standard,
      ...sessionHooks,
      sessionId: sid,
      toolName: EXPLAIN_WIDGET_TOOL_NAME,
      phase: 'result' as const,
      useDisclosure: () => ({ expanded: false, setExpanded: () => {}, toggle: () => {} }),
      openFile: () => {},
      loadImage: Object.assign(async () => '', {}),
      useInput: <S,>(selector: (s: InputState) => S): S => selector(makeInputState()),
      inputActions: makeInputActions(),
      t: formatZh as never,
      resolveConversationTarget: () => ({ readState: () => ({ draft: '', phase: 'plain' }), setDraft: vi.fn() }),
      sendPrompt: vi.fn(async () => ({ ok: true as const })),
      pool: localPool,
    }

    await act(async () => {
      mountRoot.render(
        <div>
          <div data-card="a">
            <ExplainWidgetCard {...sharedProps} callId="call-card-a" block={makeCardBlock('call-card-a', 'Card A')} />
          </div>
          <div data-card="b">
            <ExplainWidgetCard {...sharedProps} callId="call-card-b" block={makeCardBlock('call-card-b', 'Card B')} />
          </div>
        </div>,
      )
    })

    const cardA = container.querySelector<HTMLElement>('[data-card="a"]')!
    const cardB = container.querySelector<HTMLElement>('[data-card="b"]')!

    const openDistill = async (card: HTMLElement) => {
      const more = card.querySelector<HTMLButtonElement>('[data-avenlo-explain-action="more"]')
      await act(async () => { more?.click() })
      const distillBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
        .find(item => item.textContent === zh.actionDistillGraph)
      expect(distillBtn).toBeDefined()
      await act(async () => { distillBtn?.click() })
    }

    await openDistill(cardA)
    await openDistill(cardB)
    expect(cardA.querySelector('[data-avenlo-explain-confirm]')).not.toBeNull()
    expect(cardB.querySelector('[data-avenlo-explain-confirm]')).not.toBeNull()

    // Cancel Card A's distill confirmation -> MUST clear Card A ONLY, leaving Card B's confirm bar intact!
    const cancelA = Array.from(cardA.querySelectorAll<HTMLButtonElement>('[data-avenlo-explain-confirm] button'))
      .find(btn => btn.textContent === zh.cancelSend)
    expect(cancelA).toBeDefined()
    await act(async () => { cancelA?.click() })

    expect(cardA.querySelector('[data-avenlo-explain-confirm]')).toBeNull()
    expect(cardB.querySelector('[data-avenlo-explain-confirm]')).not.toBeNull()
  })
})
