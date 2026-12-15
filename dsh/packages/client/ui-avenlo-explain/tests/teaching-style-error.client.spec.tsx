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
})
