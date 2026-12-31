// @vitest-environment jsdom
/**
 * Focused regression tests for restored Avenlo conversation surfaces:
 * - SessionAggregateDefinition incremental State accumulation
 * - SessionAggregateCard 5 sections (outputs, subagents, memory, sources, knowledge) + CustomEvent dispatches
 * - InputBar active voice hang-up action and error toast
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import './control-row-dom.ts'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  allowAllAccess,
  bindSnapshotSelector,
  contextMenuHook,
  conversationSnapshot as conversationFixture,
  makeTranslate,
  responsiveHooks,
  sessionSnapshot as sessionFixture,
  themeHooks,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionEventLike, SessionListState, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { Context } from '@deepseek-ai/cordis'
import { createToolResultMessage, createUserMessage, ToolCallId, type ContextFormed } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session/types'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { en, zh } from '../src/client/locales.ts'
import {
  AVENLO_KNOWLEDGE_STATUS_EVENT,
  AVENLO_OPEN_KNOWLEDGE_ENTRY_EVENT,
  AVENLO_OPEN_MEMORY_ENTRY_EVENT,
  AVENLO_OPEN_RIGHTBAR_FILES_EVENT,
  AVENLO_OPEN_SUBAGENT_ASIDE_EVENT,
  readSessionAggregateSnapshot,
  resetKnowledgeStatusStoreForTests,
  SESSION_AGGREGATE_TARGET,
  sessionAggregateDefinition,
  sessionAggregateViewDefinition,
  type SessionAggregateSnapshot,
} from '../src/client/session-aggregate-definition.ts'
import {
  resetSessionAggregateUiStoreForTests,
  setSessionAggregateCardOpen,
} from '../src/client/session-aggregate-ui-store.ts'
import type { ConversationSnapshot } from '../src/client/contract/snapshot.ts'
import { SessionAggregateCard } from '../src/client/skeleton/SessionAggregateCard.tsx'
import { SessionInputShell } from '../src/client/input/facade.ts'
import { createComposerFileIntake } from '../src/client/input/file-intake.ts'
import { InputBar, type InputBarProps } from '../src/client/skeleton/InputBar.tsx'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'avenlo-memory': { kind: 'avenlo-memory' } & ContextFormed
  }
}

const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as GlobalStandardProps['useResource']
const SID = 's-agg-1' as SessionId
const CHILD_ID = 's-child-1' as SessionId

Range.prototype.getBoundingClientRect = () => ({
  top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}),
})

function setViewportWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width })
}

function makeConversationHook(snapshot: SessionAggregateSnapshot) {
  const base = conversationFixture()
  const views: ConversationSnapshot['views'] = {
    ...base.views,
    get: ((target: string) => (target === SESSION_AGGREGATE_TARGET ? snapshot : undefined)) as ConversationSnapshot['views']['get'],
  }
  return bindSnapshotSelector(createSnapshotStore<ConversationSnapshot>({ ...base, views }))
}

function makeSessionsHook(list: SessionListState) {
  return bindSnapshotSelector(createSnapshotStore(list))
}

function makeStatusHook(entries: SessionStatusSnapshot) {
  return bindSnapshotSelector(createSnapshotStore(entries))
}

function makeMatch<Role extends 'start' | 'update'>(event: SessionEventLike, role: Role) {
  return { event, role, location: { kind: 'session' as const } }
}

beforeEach(() => {
  setViewportWidth(1440)
  resetSessionAggregateUiStoreForTests()
  resetKnowledgeStatusStoreForTests()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('sessionAggregateDefinition incremental accumulation', () => {
  it('accumulates outputs, memory, web sources, and kb citations in state without full scans', () => {
    const start = sessionAggregateDefinition.start
    const update = sessionAggregateDefinition.update
    const buildViewNode = sessionAggregateDefinition.buildViewNode!
    const reader = { previous: () => undefined }
    const writeId = ToolCallId('c1')
    const lookupId = ToolCallId('c2')
    const callWrite: SessionEvent<'tool/call'> = {
      type: 'tool/call',
      seq: SessionSeq(1),
      time: 1,
      data: { turn: 1, step: 1, callId: writeId, name: 'write', arguments: '{"file_path":"/proj/README.md"}' },
    }
    const resultWrite: SessionEvent<'tool/result'> = {
      type: 'tool/result',
      seq: SessionSeq(2),
      time: 2,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: writeId, isError: false, content: [{ type: 'text', text: 'ok' }] }),
      },
    }
    const recallUser: SessionEvent<'user/message'> = {
      type: 'user/message',
      seq: SessionSeq(3),
      time: 3,
      surfaceOp: 'append',
      data: createUserMessage({
        source: { kind: 'avenlo-memory', form: 'recall' },
        content: [{ type: 'text', text: '<recalled_memory>["a","b"]</recalled_memory>' }],
      }),
    }
    const callKb: SessionEvent<'tool/call'> = {
      type: 'tool/call',
      seq: SessionSeq(4),
      time: 4,
      data: { turn: 1, step: 2, callId: lookupId, name: 'avenlo_kb_read', arguments: '{"path":"/kb/guide.pdf","page":3}' },
    }
    const resultKb: SessionEvent<'tool/result'> = {
      type: 'tool/result',
      seq: SessionSeq(5),
      time: 5,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 2,
        message: createToolResultMessage({ callId: lookupId, isError: false, content: [{ type: 'text', text: 'page text' }] }),
      },
    }

    const ctxBase = { key: '17:session-aggregatesession', kind: 'session-aggregate', id: 'session', matches: [], start: undefined, state: undefined, current: new Map() }
    let state = start(ctxBase, makeMatch(callWrite, 'start'), reader)
    state = update({ ...ctxBase, state }, makeMatch(resultWrite, 'update'))
    state = update({ ...ctxBase, state }, makeMatch(recallUser, 'update'))
    state = update({ ...ctxBase, state }, makeMatch(callKb, 'update'))
    state = update({ ...ctxBase, state }, makeMatch(resultKb, 'update'))

    const node = buildViewNode({ ...ctxBase, state })
    const builder = sessionAggregateViewDefinition.create()
    const snapshot = builder.replace({ nodes: node === null ? [] : [node as never], timeline: { turnOrder: [], turns: new Map() } })

    const read = readSessionAggregateSnapshot({ get: () => snapshot })
    expect(read?.outputs).toHaveLength(1)
    expect(read?.outputs[0]?.name).toBe('README.md')
    expect(read?.memory).toEqual({ recalledCount: 2, writtenCount: 0 })
    expect(read?.sources.knowledgeCitationCount).toBe(1)
    expect(read?.sources.items[0]).toMatchObject({ key: 'kb:/kb/guide.pdf#3', title: 'guide.pdf', page: 3 })
  })
})

describe('SessionAggregateCard five sections & event dispatches', () => {
  it('renders outputs, subagents, memory, sources, and knowledge sections and dispatches bridge events', () => {
    setSessionAggregateCardOpen(SID, true, true)
    const snapshot: SessionAggregateSnapshot = {
      outputs: [{ path: '/proj/report.md', name: 'report.md', seq: 2, kind: 'file' }],
      memory: { recalledCount: 3, writtenCount: 1 },
      sources: {
        webSearchCount: 1,
        webFetchCount: 0,
        knowledgeCitationCount: 3,
        items: [
          { key: 'url:https://example.com', title: 'Example', url: 'https://example.com', kind: 'search', seq: 4 },
          { key: 'kb:/kb/spec.pdf#2', title: 'spec.pdf', page: 2, kind: 'knowledge', seq: 5 },
          { key: 'kb:/kb/notes.md#0', title: 'notes.md', kind: 'knowledge', seq: 6 },
          { key: 'kb:/kb/legacy.pdf#4', title: 'legacy.pdf · p.4', kind: 'knowledge', seq: 7 },
        ],
      },
    }
    const list: SessionListState = {
      ids: [SID, CHILD_ID],
      byId: {
        [SID]: { id: SID, title: 'Main', displayTitle: 'Main', cwd: '/proj' } as never,
        [CHILD_ID]: { id: CHILD_ID, title: 'Researcher', displayTitle: 'Researcher', cwd: '/proj', running: true } as never,
      },
      phase: 'ready',
      projectionsBySession: {
        [SID]: {
          values: {
            subagentCatalog: [{ id: CHILD_ID, mode: 'continuable', label: 'Researcher' }],
          },
        } as never,
      },
    }
    const statuses: SessionStatusSnapshot = new Map([[CHILD_ID, { running: true } as never]])

    const kbEvents: unknown[] = []
    const memEvents: unknown[] = []
    const fileEvents: unknown[] = []
    const subEvents: unknown[] = []
    const onKb = (e: Event) => { kbEvents.push((e as CustomEvent).detail) }
    const onMem = (e: Event) => { memEvents.push((e as CustomEvent).detail) }
    const onFile = (e: Event) => { fileEvents.push((e as CustomEvent).detail) }
    const onSub = (e: Event) => { subEvents.push((e as CustomEvent).detail) }
    window.addEventListener(AVENLO_OPEN_KNOWLEDGE_ENTRY_EVENT, onKb)
    window.addEventListener(AVENLO_OPEN_MEMORY_ENTRY_EVENT, onMem)
    window.addEventListener(AVENLO_OPEN_RIGHTBAR_FILES_EVENT, onFile)
    window.addEventListener(AVENLO_OPEN_SUBAGENT_ASIDE_EVENT, onSub)

    const cardProps = {
      sessionId: SID,
      useConversation: makeConversationHook(snapshot),
      useSessions: makeSessionsHook(list),
      useSessionStatus: makeStatusHook(statuses),
    }
    const view = render(<SessionAggregateCard {...cardProps} t={makeTranslate(zh, commonZh)} />)

    try {
      // The pre-0.4 card always renders all five sections; an empty section shows its own empty row.
      expect(view.container.querySelector('[data-aggregate-section="knowledge"]')).not.toBeNull()
      expect(view.getByText('管理工作区知识库')).toBeTruthy()

      // Live knowledge count bridge reveals and updates the Knowledge section label.
      act(() => {
        window.dispatchEvent(new CustomEvent(AVENLO_KNOWLEDGE_STATUS_EVENT, {
          detail: { sessionId: SID, fileCount: 4, ready: true },
        }))
      })
      for (const section of ['outputs', 'subagents', 'memory', 'sources', 'knowledge']) {
        expect(view.container.querySelector(`[data-aggregate-section="${section}"]`)).not.toBeNull()
      }
      // Subagent status dots belong to the pre-0.4 summary row.
      expect(view.container.querySelector('[data-subagent-dot="running"]')).not.toBeNull()
      expect(view.getByLabelText('已索引 4 份资料')).toBeTruthy()

      fireEvent.click(view.getByLabelText('已索引 4 份资料'))
      expect(kbEvents).toHaveLength(1)
      expect(kbEvents[0]).toMatchObject({ sessionId: SID })

      fireEvent.click(view.getByLabelText('本次召回 3 条 · 新写入 1 条'))
      expect(memEvents).toHaveLength(1)
      expect(memEvents[0]).toMatchObject({ sessionId: SID, mode: 'list' })

      fireEvent.click(view.getByText('report.md'))
      expect(fileEvents).toHaveLength(1)
      expect(fileEvents[0]).toMatchObject({ sessionId: SID, path: '/proj/report.md' })

      fireEvent.click(view.getByLabelText('展开子智能体列表'))
      fireEvent.click(view.getByText('Researcher'))
      expect(subEvents).toHaveLength(1)

      fireEvent.click(view.getByLabelText('网页 1 · 知识库引用 3'))
      expect(view.getByText('spec.pdf · 第 2 页')).toBeTruthy()
      expect(view.getByText('legacy.pdf · 第 4 页')).toBeTruthy()
      expect(view.getByText('notes.md')).toBeTruthy()
      expect(view.getByRole('link', { name: 'Example' }).getAttribute('href')).toBe('https://example.com')

      view.rerender(<SessionAggregateCard {...cardProps} t={makeTranslate(en, commonZh)} />)
      expect(view.getByText('spec.pdf · p.2')).toBeTruthy()
      expect(view.getByText('legacy.pdf · p.4')).toBeTruthy()
      expect(view.getByText('notes.md')).toBeTruthy()
    } finally {
      window.removeEventListener(AVENLO_OPEN_KNOWLEDGE_ENTRY_EVENT, onKb)
      window.removeEventListener(AVENLO_OPEN_MEMORY_ENTRY_EVENT, onMem)
      window.removeEventListener(AVENLO_OPEN_RIGHTBAR_FILES_EVENT, onFile)
      window.removeEventListener(AVENLO_OPEN_SUBAGENT_ASIDE_EVENT, onSub)
    }
  })

  it('renders all five sections with their own empty rows instead of a single empty state', () => {
    setSessionAggregateCardOpen(SID, true, true)
    const emptySnapshot: SessionAggregateSnapshot = {
      outputs: [],
      memory: { recalledCount: 0, writtenCount: 0 },
      sources: { webSearchCount: 0, webFetchCount: 0, knowledgeCitationCount: 0, items: [] },
    }
    const list: SessionListState = {
      ids: [SID],
      byId: { [SID]: { id: SID, title: 'Main', displayTitle: 'Main', cwd: '/proj' } as never },
      phase: 'ready',
      projectionsBySession: {},
    }

    const view = render(
      <SessionAggregateCard
        sessionId={SID}
        useConversation={makeConversationHook(emptySnapshot)}
        useSessions={makeSessionsHook(list)}
        useSessionStatus={makeStatusHook(new Map())}
        t={makeTranslate(zh, commonZh)}
      />,
    )

    expect(view.container.querySelectorAll('[data-aggregate-section]')).toHaveLength(5)
    expect(view.container.querySelector('[data-aggregate-empty]')).toBeNull()
    expect(view.getByText('暂无输出文件')).toBeTruthy()
    expect(view.getByText('暂无子智能体')).toBeTruthy()
    expect(view.getByText('暂无来源')).toBeTruthy()
    expect(view.getByText('管理工作区知识库')).toBeTruthy()
  })
})

describe('InputBar voice hang-up action', () => {
  it('replaces the empty primary action with hang-up while a call is active and calls hangUpVoice', () => {
    const hangUpVoice = vi.fn(() => Promise.resolve())
    const session = createSnapshotStore<SessionSnapshot>(sessionFixture(SID))
    const shell = new SessionInputShell({
      actx: {} as Context,
      defaultSink: () => Promise.resolve({ kind: 'success' as const }),
      commandAttachments: { serialize: () => Promise.resolve([]), release: () => {}, unsupportedNotice: () => '' },
    })
    const props: InputBarProps = {
      usePanelInfo: selector => selector({ activePanelId: null }),
      sessionId: SID,
      SessionProvider: ({ children }) => children,
      useSession: bindSnapshotSelector(session),
      useConversation: bindSnapshotSelector(createSnapshotStore(conversationFixture())),
      useSessionStatus: bindSnapshotSelector(createSnapshotStore(new Map())),
      useSessionRetainInfo: () => undefined,
      useResource,
      useSessions: bindSnapshotSelector(createSnapshotStore<SessionListState>({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} })),
      useWorkspaces: bindSnapshotSelector(createSnapshotStore({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null })),
      ...allowAllAccess,
      useContextMenu: contextMenuHook(),
      ...responsiveHooks({ mobile: false }),
      ...themeHooks(),
      useProjection: () => undefined,
      useInput: bindSnapshotSelector(shell.state),
      inputActions: shell.actions,
      keyboard: shell,
      addFiles: () => null,
      useFileUploads: bindSnapshotSelector(createSnapshotStore({})),
      retryFileUpload: undefined,
      registerFileIntake: createComposerFileIntake(),
      removeAttachment: () => {},
      resolveDraftAttachments: () => [],
      toggleCommandMenu: vi.fn(),
      useBusyEnter: bindSnapshotSelector(createSnapshotStore<'queue' | 'steer'>('queue')),
      retry: undefined,
      resumeQueue: undefined,
      useStopShortcut: bindSnapshotSelector(createSnapshotStore<readonly string[]>([])),
      useNotices: bindSnapshotSelector(shell.notices),
      useLexicon: bindSnapshotSelector(shell.lexicon),
      useMenuLauncher: bindSnapshotSelector(createSnapshotStore<string | null>(null)),
      useVoiceActive: select => select(true),
      useVoiceAvailable: select => select(false),
      useVoiceHasError: select => select(false),
      stop: vi.fn(),
      hangUpVoice,
      t: makeTranslate(en, commonZh),
      renderSlot: (() => null) as InputBarProps['renderSlot'],
      renderSlotChain: (_key, _owner, options) => options?.fallback,
      variant: 'composer',
      occurrence: 'main',
    }
    const view = render(<InputBar {...props} />)
    const hangUpBtn = view.getByRole('button', { name: 'Hang up voice call' })
    fireEvent.click(hangUpBtn)
    expect(hangUpVoice).toHaveBeenCalledOnce()
  })
})
