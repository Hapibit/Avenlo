// @vitest-environment jsdom
import './control-row-dom.ts'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { SessionListState, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  allowAllAccess, bindSnapshotSelector, contextMenuHook, conversationSnapshot as conversationFixture,
  makeTranslate, RemoteError, responsiveHooks, sessionSnapshot as sessionFixture, themeHooks,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DraftAttachmentId, SubmitOutcome } from '../src/client/contract/input.ts'
import type { DraftFileUploads } from '../src/client/contract/slots.ts'
import { createComposerFileIntake } from '../src/client/input/file-intake.ts'
import { SessionInputShell } from '../src/client/input/facade.ts'
import { de, en, es, fr, ja, pt, ru, zh } from '../src/client/locales.ts'
import { InputBar, type InputBarProps } from '../src/client/skeleton/InputBar.tsx'

const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const SID = 's-ui-fix' as SessionId

Range.prototype.getBoundingClientRect = (): DOMRect => ({ top: 0, bottom: 0 }) as DOMRect

afterEach(cleanup)

function createBar(options: {
  draft?: string
  hasAvailableModel?: () => boolean
  openModelSettings?: () => void
  promptError?: SessionSnapshot['promptError']
} = {}) {
  const sink = vi.fn<(
    text: string,
    attachmentIds: readonly DraftAttachmentId[],
    mode: 'queue' | 'steer',
    signal: AbortSignal,
  ) => Promise<SubmitOutcome>>(() => Promise.resolve({ kind: 'success' }))
  const session = createSnapshotStore<SessionSnapshot>({
    ...sessionFixture(SID),
    promptError: options.promptError ?? null,
  })
  const shell = new SessionInputShell({
    actx: {} as Context,
    defaultSink: sink,
    commandAttachments: {
      serialize: () => Promise.resolve([]),
      release: () => {},
      unsupportedNotice: token => token,
    },
    inbox: createSnapshotStore<InboxState>({ 'next-turn': [], 'next-step': [] }),
  })
  if (options.draft !== undefined && options.draft !== '') shell.setDraft(options.draft)
  const openModelSettings = options.openModelSettings ?? vi.fn()
  const props: InputBarProps = {
    usePanelInfo: selector => selector({ activePanelId: null }),
    sessionId: SID,
    SessionProvider: ({ children }) => children,
    useSession: bindSnapshotSelector(session),
    useConversation: bindSnapshotSelector(createSnapshotStore(conversationFixture())),
    useSessionStatus: bindSnapshotSelector(createSnapshotStore(new Map())),
    useSessionRetainInfo: () => undefined,
    useResource,
    useSessions: bindSnapshotSelector(createSnapshotStore<SessionListState>({
      ids: [], byId: {}, phase: 'ready', projectionsBySession: {},
    })),
    useWorkspaces: bindSnapshotSelector(createSnapshotStore({
      items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
    })),
    ...allowAllAccess,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks({ mobile: false }),
    ...themeHooks(),
    useAccess: () => true,
    useProjection: (_key: string, selector: (v: unknown) => unknown = v => v) => selector(undefined),
    useInput: bindSnapshotSelector(shell.state),
    inputActions: shell.actions,
    keyboard: shell,
    addFiles: () => null,
    removeAttachment: vi.fn(),
    resolveDraftAttachments: () => [],
    retryFileUpload: undefined,
    toggleCommandMenu: undefined,
    stop: vi.fn(),
    hangUpVoice: undefined,
    retry: undefined,
    resumeQueue: undefined,
    registerFileIntake: createComposerFileIntake(),
    useFileUploads: bindSnapshotSelector(createSnapshotStore<DraftFileUploads>({})),
    useNotices: bindSnapshotSelector(shell.notices),
    useLexicon: bindSnapshotSelector(shell.lexicon),
    useMenuLauncher: bindSnapshotSelector(createSnapshotStore<string | null>(null)),
    useBusyEnter: bindSnapshotSelector(createSnapshotStore<'queue' | 'steer'>('queue')),
    useStopShortcut: bindSnapshotSelector(createSnapshotStore<readonly string[]>(['Esc', 'Esc'])),
    useVoiceActive: bindSnapshotSelector(createSnapshotStore(false)),
    useVoiceAvailable: bindSnapshotSelector(createSnapshotStore(false)),
    useVoiceHasError: bindSnapshotSelector(createSnapshotStore(false)),
    renderSlot: (() => null) as InputBarProps['renderSlot'],
    renderSlotChain: ((_key, _owner, opts) => opts?.fallback ?? null) as InputBarProps['renderSlotChain'],
    t: makeTranslate(zh),
    variant: 'composer',
    occurrence: 'main',
    ...(options.hasAvailableModel === undefined ? {} : { hasAvailableModel: options.hasAvailableModel }),
    openModelSettings,
  }
  const view = render(<InputBar {...props} />)
  return { view, sink, openModelSettings }
}

describe('F-11 no-model send guard UI review fix', () => {
  it('blocks send button clicks when no model is available and offers a Settings -> Models action', () => {
    const { sink, openModelSettings } = createBar({
      draft: '你好 Avenlo',
      hasAvailableModel: () => false,
    })

    fireEvent.click(screen.getByRole('button', { name: zh['input.send'] }))

    expect(sink).not.toHaveBeenCalled()
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain(zh['error.noAvailableModel'])
    expect(alert.textContent).not.toContain('NO_ADAPTER')

    const actionButton = screen.getByRole('button', { name: zh['error.openModelSettings'] })
    fireEvent.click(actionButton)
    expect(openModelSettings).toHaveBeenCalledOnce()
  })

  it('blocks Enter submission when no model is available and keeps the draft unsent', () => {
    const { sink, openModelSettings } = createBar({
      draft: '测试回车发送',
      hasAvailableModel: () => false,
    })

    const editor = screen.getByRole('textbox')
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' })

    expect(sink).not.toHaveBeenCalled()
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain(zh['error.noAvailableModel'])
    expect(alert.textContent).not.toContain('NO_ADAPTER')
    fireEvent.click(screen.getByRole('button', { name: zh['error.openModelSettings'] }))
    expect(openModelSettings).toHaveBeenCalledOnce()
  })

  it('translates NO_ADAPTER promptError into localized guidance without exposing NO_ADAPTER or provider ids', () => {
    const { openModelSettings } = createBar({
      promptError: {
        op: 'send',
        error: new RemoteError('gateway/internal', 'NO_ADAPTER: No adapter registered for provider "deepseek-official"', {}),
      },
    })

    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain(zh['error.noAvailableModel'])
    expect(alert.textContent).not.toContain('NO_ADAPTER')
    expect(alert.textContent).not.toContain('deepseek-official')

    fireEvent.click(screen.getByRole('button', { name: zh['error.openModelSettings'] }))
    expect(openModelSettings).toHaveBeenCalledOnce()
  })

  it('provides no-model error copy in all 8 locales', () => {
    const bundles = [zh, en, ja, es, fr, de, ru, pt] as Array<Record<string, string>>
    for (const bundle of bundles) {
      expect(bundle['error.noAvailableModel']).toBeTruthy()
      expect(bundle['error.openModelSettings']).toBeTruthy()
    }
  })
})
