// @vitest-environment jsdom
import type { InputActions, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session/client'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExplainWidgetCard } from '../src/client/ExplainWidgetCard.tsx'
import { zh } from '../src/client/locales.ts'

const emptySessionStatus: SessionStatusSnapshot = new Map()

function unboundSlotHook(): never {
  throw new Error('Explain widget fixture has no backing source for this Slot hook')
}

const standard: GlobalStandardProps = {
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

const inputState: InputState = {
  draft: '',
  attachmentIds: [],
  draftRev: 1,
  phase: 'plain',
  occurrences: [],
  queue: [],
}

const inputActions: InputActions = {
  captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
  insertText: () => true,
  setDraft: () => {},
  persistDraft: () => {},
  addAttachments: () => true,
  removeAttachment: () => {},
  pruneAttachments: () => {},
  submit: () => {},
}

describe('ExplainWidgetCard teaching style error feedback', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('displays and dismisses a visible alert when setTeachingStyle rejects', async () => {
    const setTeachingStyle = vi.fn(async () => {
      throw new Error('companion offline')
    })
    const view = render(
      <ExplainWidgetCard
        {...standard}
        {...sessionHooks}
        sessionId={SessionId('s1')}
        callId="c1"
        toolName="avenlo_explain_widget"
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(1),
          time: 1000,
          callId: 'c1',
          name: 'avenlo_explain_widget',
          args: { get: () => undefined } as never,
          call: { name: 'avenlo_explain_widget', argsRaw: '{}' },
          callTime: 900,
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
          meta: {
            kind: 'avenlo-explain',
            title: 'Demo',
            html: '<div>hi</div>',
            sizeBytes: 15,
          },
          subCalls: [],
        }}
        useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
        openFile={() => {}}
        loadImage={Object.assign(async () => '', {})}
        useInput={sel => sel(inputState)}
        inputActions={inputActions}
        t={(key, params) => {
          const dict: Readonly<Record<string, string>> = zh
          let out = dict[key] ?? key
          if (params) {
            for (const [k, v] of Object.entries(params)) out = out.replaceAll(`{${k}}`, String(v))
          }
          return out
        }}
        resolveConversationTarget={() => null}
        setTeachingStyle={setTeachingStyle}
      />,
    )

    const btn = view.container.querySelector<HTMLButtonElement>('[data-avenlo-explain-style="hands-on-lab"]')
    expect(btn).not.toBeNull()
    await act(async () => {
      btn?.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    const errorBanner = view.container.querySelector('[data-avenlo-explain-style-error]')
    expect(errorBanner).not.toBeNull()
    expect(errorBanner?.getAttribute('role')).toBe('alert')
    expect(errorBanner?.textContent).toContain('companion offline')

    const dismissBtn = view.container.querySelector<HTMLButtonElement>('[data-avenlo-explain-style-error-dismiss]')
    act(() => { dismissBtn?.click() })
    expect(view.container.querySelector('[data-avenlo-explain-style-error]')).toBeNull()
  })

  it('keeps getTeachingStyle stable across re-renders and prevents slow initial fetch from overwriting a saved user choice', async () => {
    let resolveInitialFetch!: (style: 'balanced' | 'analogy-first' | 'hands-on-lab' | 'concise-direct') => void
    const getTeachingStyleCalls: AbortSignal[] = []
    const makeGetTeachingStyle = () => vi.fn((signal?: AbortSignal) => {
      if (signal !== undefined) getTeachingStyleCalls.push(signal)
      return new Promise<'balanced' | 'analogy-first' | 'hands-on-lab' | 'concise-direct'>((resolve) => {
        resolveInitialFetch = resolve
      })
    })
    const setTeachingStyle = vi.fn(async () => {})
    const block = {
      kind: 'tool-result' as const,
      seq: SessionSeq(2),
      time: 1000,
      callId: 'c-style-race',
      name: 'avenlo_explain_widget',
      args: { get: () => undefined } as never,
      call: { name: 'avenlo_explain_widget', argsRaw: '{}' },
      callTime: 900,
      content: [{ type: 'text' as const, text: 'ok' }],
      isError: false,
      meta: {
        kind: 'avenlo-explain',
        title: 'Demo',
        html: '<div>hi</div>',
        sizeBytes: 15,
      },
      subCalls: [],
    }
    const translate = (key: string, params?: Record<string, unknown>) => {
      const dict: Readonly<Record<string, string>> = zh
      let out = dict[key] ?? key
      if (params) {
        for (const [k, v] of Object.entries(params)) out = out.replaceAll(`{${k}}`, String(v))
      }
      return out
    }
    const renderView = (getFn: ReturnType<typeof makeGetTeachingStyle>) => (
      <ExplainWidgetCard
        {...standard}
        {...sessionHooks}
        sessionId={SessionId('s-style-race')}
        callId="c-style-race"
        toolName="avenlo_explain_widget"
        phase="result"
        block={block}
        useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
        openFile={() => {}}
        loadImage={Object.assign(async () => '', {})}
        useInput={sel => sel(inputState)}
        inputActions={inputActions}
        t={translate}
        resolveConversationTarget={() => null}
        getTeachingStyle={getFn}
        setTeachingStyle={setTeachingStyle}
      />
    )

    const initialGetter = makeGetTeachingStyle()
    const view = render(renderView(initialGetter))
    expect(initialGetter).toHaveBeenCalledTimes(1)

    // Re-rendering with a new inline getTeachingStyle wrapper for the same sessionId must NOT re-fetch.
    const rerenderGetter = makeGetTeachingStyle()
    view.rerender(renderView(rerenderGetter))
    expect(rerenderGetter).not.toHaveBeenCalled()
    expect(getTeachingStyleCalls).toHaveLength(1)

    // User clicks and saves 'hands-on-lab' before slow initial fetch resolves.
    const labBtn = view.container.querySelector<HTMLButtonElement>('[data-avenlo-explain-style="hands-on-lab"]')
    expect(labBtn).not.toBeNull()
    await act(async () => {
      labBtn?.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(setTeachingStyle).toHaveBeenCalledWith('hands-on-lab')
    expect(labBtn?.getAttribute('aria-checked')).toBe('true')

    // Slow initial fetch resolves with 'analogy-first' -> MUST NOT overwrite user's 'hands-on-lab'!
    await act(async () => {
      resolveInitialFetch('analogy-first')
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(labBtn?.getAttribute('aria-checked')).toBe('true')
    const analogyBtn = view.container.querySelector<HTMLButtonElement>('[data-avenlo-explain-style="analogy-first"]')
    expect(analogyBtn?.getAttribute('aria-checked')).toBe('false')

    // When switching to a new session without user interaction, initial fetch still hydrates normally.
    const nextSessionGetter = vi.fn(async () => 'concise-direct' as const)
    view.rerender(
      <ExplainWidgetCard
        {...standard}
        {...sessionHooks}
        sessionId={SessionId('s-style-next')}
        callId="c-style-next"
        toolName="avenlo_explain_widget"
        phase="result"
        block={{ ...block, callId: 'c-style-next' }}
        useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
        openFile={() => {}}
        loadImage={Object.assign(async () => '', {})}
        useInput={sel => sel(inputState)}
        inputActions={inputActions}
        t={translate}
        resolveConversationTarget={() => null}
        getTeachingStyle={nextSessionGetter}
        setTeachingStyle={setTeachingStyle}
      />,
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const conciseBtn = view.container.querySelector<HTMLButtonElement>('[data-avenlo-explain-style="concise-direct"]')
    expect(conciseBtn?.getAttribute('aria-checked')).toBe('true')
  })

  it('catches synchronous throws from setTeachingStyle, releases busy lock, and permits retry', async () => {
    let attempts = 0
    const setTeachingStyle = vi.fn(() => {
      attempts += 1
      if (attempts === 1) {
        throw new Error('sync boom')
      }
      return Promise.resolve()
    })
    const view = render(
      <ExplainWidgetCard
        {...standard}
        {...sessionHooks}
        sessionId={SessionId('s-sync-throw')}
        callId="c-sync-throw"
        toolName="avenlo_explain_widget"
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(3),
          time: 1000,
          callId: 'c-sync-throw',
          name: 'avenlo_explain_widget',
          args: { get: () => undefined } as never,
          call: { name: 'avenlo_explain_widget', argsRaw: '{}' },
          callTime: 900,
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
          meta: {
            kind: 'avenlo-explain',
            title: 'Demo',
            html: '<div>hi</div>',
            sizeBytes: 15,
          },
          subCalls: [],
        }}
        useDisclosure={() => ({ expanded: false, setExpanded: () => {}, toggle: () => {} })}
        openFile={() => {}}
        loadImage={Object.assign(async () => '', {})}
        useInput={sel => sel(inputState)}
        inputActions={inputActions}
        t={(key, params) => {
          const dict: Readonly<Record<string, string>> = zh
          let out = dict[key] ?? key
          if (params) {
            for (const [k, v] of Object.entries(params)) out = out.replaceAll(`{${k}}`, String(v))
          }
          return out
        }}
        resolveConversationTarget={() => null}
        setTeachingStyle={setTeachingStyle}
      />,
    )

    const firstBtn = view.container.querySelector<HTMLButtonElement>('[data-avenlo-explain-style="hands-on-lab"]')
    expect(firstBtn).not.toBeNull()
    await act(async () => {
      firstBtn?.click()
      await Promise.resolve()
    })
    expect(view.container.querySelector('[data-avenlo-explain-style-error]')?.textContent).toContain('sync boom')
    expect(firstBtn?.disabled).toBe(false)

    const retryBtn = view.container.querySelector<HTMLButtonElement>('[data-avenlo-explain-style="concise-direct"]')
    expect(retryBtn?.disabled).toBe(false)
    await act(async () => {
      retryBtn?.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(attempts).toBe(2)
    expect(retryBtn?.getAttribute('aria-checked')).toBe('true')
    expect(view.container.querySelector('[data-avenlo-explain-style-error]')).toBeNull()
  })
})
