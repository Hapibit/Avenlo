// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import type {
  SessionEventLikeEntry,
  SessionListState,
  SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatus, SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session/client'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ContextFormed, UserMessage } from '@deepseek-ai/dsh-llm'
import type { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  allowAllAccess,
  bindSnapshotSelector,
  makeTranslate,
  sessionSnapshot as sessionFixture,
} from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { SessionSeq, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session/types'
import { ConversationNodeAssembler } from '../src/client/conversation/assembler.ts'
import { ConversationEventRegistry } from '../src/client/conversation/event-registry.ts'
import { ConversationViewRegistry } from '../src/client/conversation/view-registry.ts'
import type { ConversationSnapshot } from '../src/client/contract/snapshot.ts'
import { zh } from '../src/client/locales.ts'
import { createConversationStore } from '../src/client/stores.ts'
import {
  AVENLO_KNOWLEDGE_STATUS_EVENT,
  AVENLO_OPEN_KNOWLEDGE_ENTRY_EVENT,
  AVENLO_OPEN_MEMORY_ENTRY_EVENT,
  AVENLO_OPEN_RIGHTBAR_FILES_EVENT,
  AVENLO_OPEN_SUBAGENT_ASIDE_EVENT,
  AVENLO_OPEN_SUBAGENT_MAIN_EVENT,
  AVENLO_SIDEBAR_RIGHT_STATE_EVENT,
  EMPTY_SESSION_AGGREGATE_SNAPSHOT,
  SESSION_AGGREGATE_TARGET,
  readSessionAggregateSnapshot,
  resetKnowledgeStatusStoreForTests,
  sessionAggregateDefinition,
  sessionAggregateViewDefinition,
  type SessionAggregateSnapshot,
} from '../src/client/session-aggregate-definition.ts'
import { resetSessionAggregateUiStoreForTests } from '../src/client/session-aggregate-ui-store.ts'
import { ConversationSessionHeader } from '../src/client/skeleton/ConversationSession.tsx'
import { SessionAggregateCard } from '../src/client/skeleton/SessionAggregateCard.tsx'
import type { ConversationSessionHeaderSlotProps } from '../src/client/contract/slots.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'avenlo-memory': { kind: 'avenlo-memory' } & ContextFormed
  }
}

const SID = 'session-agg-1' as SessionId
const t = makeTranslate(zh, commonZh)

type TestEventInput =
  | {
    readonly seq: number
    readonly type: 'user/message'
    readonly surfaceOp: 'append'
    readonly data: {
      readonly id: string
      readonly source: { readonly kind: 'avenlo-memory'; readonly form: 'recall' }
      readonly content: readonly { readonly type: 'text'; readonly text: string }[]
    }
  }
  | {
    readonly seq: number
    readonly type: 'tool/call'
    readonly data: {
      readonly turn: number
      readonly callId: string
      readonly name: string
      readonly arguments: string
    }
  }
  | {
    readonly seq: number
    readonly type: 'tool/result'
    readonly surfaceOp: 'append'
    readonly data: {
      readonly turn: number
      readonly meta?: JsonValue
      readonly message: {
        readonly source: { readonly callId: string }
        readonly content: readonly { readonly type: 'text'; readonly text: string }[]
        readonly isError: boolean
      }
    }
  }
  | {
    readonly seq: number
    readonly type: 'deliverables/presented'
    readonly data: {
      readonly turn: number
      readonly callId: string
      readonly files: readonly { readonly path: string; readonly description?: string }[]
    }
  }
  | {
    readonly seq: number
    readonly type: 'tool/ptc-dispatch'
    readonly data: {
      readonly subCallId: string
      readonly name: string
      readonly arguments: JsonValue
      readonly isError: boolean
      readonly content: readonly { readonly type: 'text'; readonly text: string }[]
      readonly meta?: JsonValue
    }
  }

function fakeCordisCtx(): Context {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  return ctx
}

function makeEntry(input: TestEventInput): SessionEventLikeEntry {
  const seq = SessionSeq(input.seq)
  const time = 1_700_000_000_000
  switch (input.type) {
    case 'user/message': {
      const source: UserMessage['source'] = { ...input.data.source }
      const event: SessionEvent<'user/message'> = {
        type: 'user/message',
        seq,
        time,
        surfaceOp: input.surfaceOp,
        data: {
          role: 'user',
          id: input.data.id as MessageId,
          source,
          content: input.data.content,
        },
      }
      return { type: 'event', event }
    }
    case 'tool/call': {
      const event: SessionEvent<'tool/call'> = {
        type: 'tool/call',
        seq,
        time,
        data: {
          turn: input.data.turn,
          step: 1,
          callId: input.data.callId as ToolCallId,
          name: input.data.name,
          arguments: input.data.arguments,
        },
      }
      return { type: 'event', event }
    }
    case 'tool/result': {
      const callId = input.data.message.source.callId as ToolCallId
      const event: SessionEvent<'tool/result'> = {
        type: 'tool/result',
        seq,
        time,
        surfaceOp: input.surfaceOp,
        data: {
          turn: input.data.turn,
          step: 1,
          ...(input.data.meta === undefined ? {} : { meta: input.data.meta }),
          message: {
            role: 'tool',
            id: `tool-result-${String(input.seq)}` as MessageId,
            toolCallId: callId,
            source: { kind: 'tool', callId },
            content: input.data.message.content,
            isError: input.data.message.isError,
          },
        },
      }
      return { type: 'event', event }
    }
    case 'deliverables/presented': {
      const event: SessionEvent<'deliverables/presented'> = {
        type: 'deliverables/presented',
        seq,
        time,
        data: {
          turn: input.data.turn,
          callId: input.data.callId as ToolCallId,
          files: input.data.files.map(file => ({
            path: file.path,
            ...(file.description === undefined ? {} : { description: file.description }),
          })),
        },
      }
      return { type: 'event', event }
    }
    case 'tool/ptc-dispatch': {
      const event: SessionEvent<'tool/ptc-dispatch'> = {
        type: 'tool/ptc-dispatch',
        seq,
        time,
        data: {
          rootCallId: 'ptc-root' as ToolCallId,
          parentCallId: 'ptc-root' as ToolCallId,
          subCallId: input.data.subCallId as ToolCallId,
          name: input.data.name,
          arguments: input.data.arguments,
          isError: input.data.isError,
          content: [...input.data.content],
          ...(input.data.meta === undefined ? {} : { meta: input.data.meta }),
        },
      }
      return { type: 'event', event }
    }
  }
}

function setViewportWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true })
  window.dispatchEvent(new Event('resize'))
}

beforeEach(() => {
  resetKnowledgeStatusStoreForTests()
  resetSessionAggregateUiStoreForTests()
  setViewportWidth(1440)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  resetKnowledgeStatusStoreForTests()
  resetSessionAggregateUiStoreForTests()
})

describe('sessionAggregateDefinition real event accumulation', () => {
  it('accumulates outputs from write/edit/str_replace_editor/deliverables, memory recalls/writes, and web sources', () => {
    const ctx = fakeCordisCtx()
    const events = new ConversationEventRegistry(ctx)
    const views = new ConversationViewRegistry(ctx)
    events.register(sessionAggregateDefinition)
    views.register(sessionAggregateViewDefinition)

    const assembler = new ConversationNodeAssembler(events, views)
    assembler.activateTarget(SESSION_AGGREGATE_TARGET)

    const initialEntries: SessionEventLikeEntry[] = [
      makeEntry({
        seq: 1,
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          id: 'm-recall',
          source: { kind: 'avenlo-memory', form: 'recall' },
          content: [{
            type: 'text',
            text: '<recalled_memory>\n[{"category":"user_fact","scope":"global","text":"偏好简洁中文"},{"category":"user_fact","scope":"workspace","text":"项目使用 Vitest"}]\n</recalled_memory>',
          }],
        },
      }),
      makeEntry({
        seq: 2,
        type: 'tool/call',
        data: {
          turn: 1,
          callId: 'call-write-1',
          name: 'write',
          arguments: JSON.stringify({ file_path: '/workspace/reports/summary.md', content: '# Summary' }),
        },
      }),
      makeEntry({
        seq: 3,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          meta: { path: '/workspace/reports/summary.md' },
          message: { source: { callId: 'call-write-1' }, content: [{ type: 'text', text: 'ok' }], isError: false },
        },
      }),
      // Failed edit must NOT appear in outputs.
      makeEntry({
        seq: 4,
        type: 'tool/call',
        data: {
          turn: 1,
          callId: 'call-edit-fail',
          name: 'edit',
          arguments: JSON.stringify({ file_path: '/workspace/failed.ts', old_string: 'a', new_string: 'b' }),
        },
      }),
      makeEntry({
        seq: 5,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          message: { source: { callId: 'call-edit-fail' }, content: [{ type: 'text', text: 'err' }], isError: true },
        },
      }),
      // Successful str_replace_editor call.
      makeEntry({
        seq: 6,
        type: 'tool/call',
        data: {
          turn: 1,
          callId: 'call-editor-1',
          name: 'str_replace_editor',
          arguments: JSON.stringify({ command: 'create', path: '/workspace/notes/plan.md', file_text: 'plan' }),
        },
      }),
      makeEntry({
        seq: 7,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          message: { source: { callId: 'call-editor-1' }, content: [{ type: 'text', text: 'created' }], isError: false },
        },
      }),
      // deliverables/presented deduplicates summary.md and adds deck.pptx.
      makeEntry({
        seq: 8,
        type: 'deliverables/presented',
        data: {
          turn: 1,
          callId: 'call-present-1',
          files: [
            { path: '/workspace/reports/summary.md' },
            { path: '/workspace/output/deck.pptx' },
          ],
        },
      }),
      // Memory write (remember) + memory recall tool (search).
      makeEntry({
        seq: 9,
        type: 'tool/call',
        data: {
          turn: 1,
          callId: 'call-mem-write',
          name: 'avenlo_memory_remember',
          arguments: JSON.stringify({ text: '用户喜欢冰雾白主题' }),
        },
      }),
      makeEntry({
        seq: 10,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          message: { source: { callId: 'call-mem-write' }, content: [{ type: 'text', text: '{"saved":true}' }], isError: false },
        },
      }),
      makeEntry({
        seq: 11,
        type: 'tool/call',
        data: {
          turn: 1,
          callId: 'call-mem-search',
          name: 'avenlo_memory_search',
          arguments: JSON.stringify({ query: '主题' }),
        },
      }),
      makeEntry({
        seq: 12,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          meta: { items: [{ id: 'mem-1', text: 'item' }] },
          message: { source: { callId: 'call-mem-search' }, content: [{ type: 'text', text: '[]' }], isError: false },
        },
      }),
      // Web search + web fetch.
      makeEntry({
        seq: 13,
        type: 'tool/call',
        data: {
          turn: 1,
          callId: 'call-search-1',
          name: 'web_search',
          arguments: JSON.stringify({ queries: ['Glacier White UI'] }),
        },
      }),
      makeEntry({
        seq: 14,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          meta: {
            truncated: false,
            sources: [
              { url: 'https://example.com/design', title: 'Design Spec' },
              { url: 'https://docs.example.org/guide', title: 'Guide' },
            ],
          },
          message: { source: { callId: 'call-search-1' }, content: [{ type: 'text', text: 'results' }], isError: false },
        },
      }),
      makeEntry({
        seq: 15,
        type: 'tool/call',
        data: {
          turn: 1,
          callId: 'call-fetch-1',
          name: 'web_fetch',
          arguments: JSON.stringify({ url: 'https://avenlo.dev/changelog' }),
        },
      }),
      makeEntry({
        seq: 16,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          meta: { url: 'https://avenlo.dev/changelog', statusCode: 200, truncated: false },
          message: { source: { callId: 'call-fetch-1' }, content: [{ type: 'text', text: 'body' }], isError: false },
        },
      }),
    ]

    assembler.replaceWindow(initialEntries, true)
    assembler.flush()

    const snapshot = readSessionAggregateSnapshot(assembler)
    expect(snapshot).toBeDefined()
    expect(snapshot?.outputs.map(item => item.name)).toEqual(['summary.md', 'deck.pptx', 'plan.md'])
    expect(snapshot?.memory).toEqual({ recalledCount: 3, writtenCount: 1 })
    expect(snapshot?.sources.webSearchCount).toBe(1)
    expect(snapshot?.sources.webFetchCount).toBe(1)
    expect(snapshot?.sources.items.map(item => item.url)).toEqual([
      'https://avenlo.dev/changelog',
      'https://example.com/design',
      'https://docs.example.org/guide',
    ])

    // Prepending older history replays cleanly without update-before-start errors.
    assembler.prepend([
      makeEntry({
        seq: 0,
        type: 'tool/call',
        data: { turn: 0, callId: 'call-old-note', name: 'avenlo_recent_note', arguments: '{"text":"old"}' },
      }),
    ], false)
    assembler.flush()
    expect(readSessionAggregateSnapshot(assembler)?.outputs).toHaveLength(3)
  })
})

function renderCardHarness(options: {
  aggregate?: SessionAggregateSnapshot
  memoryActivityProjection?: { readonly recalledCount: number; readonly writtenCount: number }
  subagentEntries?: readonly { id: string; label?: string; mode: 'continuable' | 'one-shot' | 'unknown' | 'external' }[]
  subagentById?: Record<string, Partial<SessionSummary>>
  runningIds?: readonly string[]
  withHeader?: boolean
} = {}) {
  const aggregate = options.aggregate ?? EMPTY_SESSION_AGGREGATE_SNAPSHOT
  const viewTable = new Map<string, SessionAggregateSnapshot>([
    [SESSION_AGGREGATE_TARGET, aggregate],
  ])
  const conversationStore = createSnapshotStore<ConversationSnapshot>({
    views: {
      get: target => viewTable.get(target) as never,
      grouped: () => undefined,
    },
    activeTargets: new Set(['chat']),
  })
  const byId: Record<string, SessionSummary> = {
    [SID]: {
      id: SID,
      displayTitle: '问候确认',
      cwd: '/workspace/avenlo',
      running: false,
      retainedBy: { mainView: 1 },
      blank: false,
      updatedAt: 100,
    },
  }
  for (const [id, partial] of Object.entries(options.subagentById ?? {})) {
    byId[id] = {
      id: id as SessionId,
      displayTitle: id,
      running: false,
      retainedBy: {},
      blank: false,
      updatedAt: 100,
      ...partial,
    }
  }
  type SubagentCatalog = NonNullable<
    SessionListState['projectionsBySession'][SessionId]['values']['subagentCatalog']
  >
  const subagentCatalog: SubagentCatalog | undefined = options.subagentEntries?.map((entry, index) => (
    entry.mode === 'continuable'
      ? { id: entry.id as SessionId, createdAt: index + 1, mode: 'continuable', label: entry.label ?? entry.id }
      : {
        id: entry.id as SessionId,
        createdAt: index + 1,
        mode: entry.mode,
        ...(entry.label === undefined ? {} : { label: entry.label }),
      }
  ))
  const projectionValues: Record<string, unknown> = {}
  if (subagentCatalog !== undefined) projectionValues.subagentCatalog = subagentCatalog
  if (options.memoryActivityProjection !== undefined) {
    projectionValues.avenloMemoryActivity = options.memoryActivityProjection
  }
  const sessionsStore = createSnapshotStore<SessionListState>({
    ids: Object.keys(byId) as SessionId[],
    byId,
    phase: 'ready',
    projectionsBySession: Object.keys(projectionValues).length === 0 ? {} : {
      [SID]: {
        state: 'ready',
        error: null,
        values: projectionValues,
      },
    },
  })
  const statusMap = new Map<SessionId, SessionStatus>()
  for (const id of options.runningIds ?? []) {
    statusMap.set(id as SessionId, {
      running: true,
      pendingInteraction: undefined,
      completionUnread: false,
    })
  }
  const statusStore = createSnapshotStore<SessionStatusSnapshot>(statusMap)
  const useConversation = bindSnapshotSelector(conversationStore)
  const useSessions = bindSnapshotSelector(sessionsStore)
  const useSessionStatus = bindSnapshotSelector(statusStore)

  const headerStore = createConversationStore().create()
  const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as GlobalStandardProps['useResource']

  const view = render(
    <div>
      {options.withHeader === true && (
        <ConversationSessionHeader
          hideChrome={false}
          sessionId={SID}
          SessionProvider={({ children }) => children}
          useSession={bindSnapshotSelector(createSnapshotStore(sessionFixture(SID)))}
          useConversation={useConversation}
          useConversationViews={selector => selector([{ id: 'chat', label: 'Chat' }])}
          useEntryPins={selector => selector([])}
          useEntryActions={selector => selector(false)}
          setPinned={vi.fn()}
          useChat={() => { throw new Error('unused') }}
          useTrajectory={() => { throw new Error('unused') }}
          useSessions={useSessions}
          usePanelInfo={selector => selector({ activePanelId: null })}
          useResource={useResource}
          useSessionStatus={useSessionStatus}
          useSessionRetainInfo={() => undefined}
          useWorkspaces={selector => selector({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null })}
          {...allowAllAccess}
          useProjection={() => undefined}
          useInput={(() => ({})) as never}
          inputActions={{} as never}
          useStore={bindSnapshotSelector(headerStore)}
          actions={headerStore.actions}
          renderSlot={(() => null) as ConversationSessionHeaderSlotProps['renderSlot']}
          open={vi.fn()}
          selectView={vi.fn()}
          t={t}
        />
      )}
      <SessionAggregateCard
        sessionId={SID}
        useConversation={useConversation}
        useSessions={useSessions}
        useSessionStatus={useSessionStatus}
        t={t}
      />
    </div>,
  )

  return { view, conversationStore, sessionsStore, statusStore }
}

describe('SessionAggregateCard UI & bridges', () => {
  it('renders live subagent dots, overflow badge, counts, and opens clicked child subagents via bridge events', () => {
    const entries = [
      { id: 'child-r1', label: '检索 Agent', mode: 'continuable' as const },
      { id: 'child-r2', label: '写作 Agent', mode: 'continuable' as const },
      ...Array.from({ length: 7 }, (_, index) => ({
        id: `child-c${index + 1}`,
        label: `完成子任务 ${index + 1}`,
        mode: 'one-shot' as const,
      })),
      { id: 'child-e1', label: '中断子任务', mode: 'continuable' as const },
    ]
    const subagentById: Record<string, Partial<SessionSummary>> = {
      'child-e1': {
        projectionValues: { subagentTiming: { settledMs: 4200, lastTurnCompleted: false } },
      },
      'child-c1': {
        title: '你是一个被临时调用的子代理',
        projectionValues: {
          subagentTiming: { settledMs: 12000, lastTurnCompleted: true },
          tokenUsage: { uncachedInputTokens: 150000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 },
        },
      },
    }
    const { view } = renderCardHarness({
      subagentEntries: entries,
      subagentById,
      runningIds: ['child-r1', 'child-r2'],
    })

    const subagentSection = view.container.querySelector('[data-aggregate-section="subagents"]') as HTMLElement
    expect(subagentSection.querySelectorAll('[data-subagent-dot]')).toHaveLength(5)
    expect(subagentSection.querySelectorAll('[data-subagent-dot="running"]')).toHaveLength(2)
    expect(within(subagentSection).getByText('+5')).toBeTruthy()
    expect(within(subagentSection).getByText('2 正在运行 · 7 已完成 · 1 未完成')).toBeTruthy()

    // Expand inline list and verify aside + main click bridge dispatches.
    const asideEvents: CustomEvent[] = []
    const mainEvents: CustomEvent[] = []
    const onAside = (event: Event) => { asideEvents.push(event as CustomEvent) }
    const onMain = (event: Event) => { mainEvents.push(event as CustomEvent) }
    window.addEventListener(AVENLO_OPEN_SUBAGENT_ASIDE_EVENT, onAside)
    window.addEventListener(AVENLO_OPEN_SUBAGENT_MAIN_EVENT, onMain)
    try {
      fireEvent.click(within(subagentSection).getByRole('button', { name: zh['aggregate.subagentsExpand'] }))
      expect(within(subagentSection).getByText('你是一个被临时调用的子代理')).toBeTruthy()
      expect(within(subagentSection).getAllByText('一次性').length).toBeGreaterThan(0)
      expect(within(subagentSection).getByText('151K tok')).toBeTruthy()
      expect(within(subagentSection).getByText('12秒')).toBeTruthy()
      const childBtn = within(subagentSection).getByRole('button', { name: /检索 Agent/u })
      fireEvent.click(childBtn)
      expect(asideEvents).toHaveLength(1)
      expect(asideEvents[0]?.detail).toEqual({
        sessionId: SID,
        address: { parentSessionId: SID, childSessionId: 'child-r1', mode: 'continuable' },
      })
      fireEvent.click(childBtn, { shiftKey: true })
      expect(mainEvents).toHaveLength(1)
      expect(mainEvents[0]?.detail).toEqual({
        sessionId: SID,
        address: { parentSessionId: SID, childSessionId: 'child-r1', mode: 'continuable' },
      })
    } finally {
      window.removeEventListener(AVENLO_OPEN_SUBAGENT_ASIDE_EVENT, onAside)
      window.removeEventListener(AVENLO_OPEN_SUBAGENT_MAIN_EVENT, onMain)
    }
  })

  it('dispatches all section + buttons, file clicks, live knowledge count, and footer action events', () => {
    const aggregate: SessionAggregateSnapshot = {
      outputs: [
        { path: '/workspace/avenlo/report.md', name: 'report.md', seq: 10, kind: 'file' },
      ],
      memory: { recalledCount: 4, writtenCount: 2 },
      sources: {
        webSearchCount: 1,
        webFetchCount: 0,
        knowledgeCitationCount: 0,
        items: [{ key: 'url:https://example.com', title: 'Example Source', url: 'https://example.com', kind: 'search', seq: 12 }],
      },
    }
    const { view } = renderCardHarness({ aggregate })

    act(() => {
      window.dispatchEvent(new CustomEvent(AVENLO_KNOWLEDGE_STATUS_EVENT, {
        detail: { sessionId: SID, fileCount: 6, ready: true },
      }))
    })

    expect(view.getByText('report.md')).toBeTruthy()
    const memorySection = view.container.querySelector('[data-aggregate-section="memory"]') as HTMLElement
    expect(within(memorySection).getByText('本次召回 4 条 · 新写入 2 条')).toBeTruthy()
    const sourcesSection = view.container.querySelector('[data-aggregate-section="sources"]') as HTMLElement
    expect(within(sourcesSection).getByRole('button', { name: '网页来源 · 1 条' })).toBeTruthy()
    const knowledgeSection = view.container.querySelector('[data-aggregate-section="knowledge"]') as HTMLElement
    expect(within(knowledgeSection).getByRole('button', { name: '已索引 6 份资料' })).toBeTruthy()

    const captured: Record<string, CustomEvent<Record<string, unknown>>[]> = {}
    const eventNames = [
      AVENLO_OPEN_RIGHTBAR_FILES_EVENT,
      AVENLO_OPEN_MEMORY_ENTRY_EVENT,
      AVENLO_OPEN_KNOWLEDGE_ENTRY_EVENT,
    ]
    const cleanups: (() => void)[] = []
    for (const name of eventNames) {
      captured[name] = []
      const handler = (event: Event) => { captured[name]!.push(event as CustomEvent<Record<string, unknown>>) }
      window.addEventListener(name, handler)
      cleanups.push(() => { window.removeEventListener(name, handler) })
    }

    try {
      const outputsFilesBtn = view.getByRole('button', { name: zh['aggregate.outputsOpenFiles'] })
      fireEvent.click(view.getByRole('button', { name: 'report.md' }))
      fireEvent.click(outputsFilesBtn)
      fireEvent.click(within(memorySection).getByRole('button', { name: zh['aggregate.memoryAdd'] }))
      fireEvent.click(within(memorySection).getByRole('button', { name: '本次召回 4 条 · 新写入 2 条' }))
      fireEvent.click(within(knowledgeSection).getByRole('button', { name: zh['aggregate.sourcesOpenKnowledge'] }))
      fireEvent.click(within(knowledgeSection).getByRole('button', { name: '已索引 6 份资料' }))

      // Expand web source links inline.
      fireEvent.click(within(sourcesSection).getByRole('button', { name: '网页来源 · 1 条' }))
      const link = within(sourcesSection).getByRole('link', { name: 'Example Source' })
      expect(link.getAttribute('href')).toBe('https://example.com')

      expect(captured[AVENLO_OPEN_RIGHTBAR_FILES_EVENT]).toHaveLength(2)
      expect(captured[AVENLO_OPEN_RIGHTBAR_FILES_EVENT]![0]?.detail).toMatchObject({
        sessionId: SID,
        path: '/workspace/avenlo/report.md',
      })
      expect(String(captured[AVENLO_OPEN_RIGHTBAR_FILES_EVENT]![0]?.detail.address)).toContain('dsh-resource://')
      expect(captured[AVENLO_OPEN_RIGHTBAR_FILES_EVENT]![1]?.detail).toEqual({ sessionId: SID })
      expect(captured[AVENLO_OPEN_MEMORY_ENTRY_EVENT]).toHaveLength(2)
      expect(captured[AVENLO_OPEN_MEMORY_ENTRY_EVENT]![0]?.detail).toMatchObject({ sessionId: SID, mode: 'add' })
      expect(captured[AVENLO_OPEN_MEMORY_ENTRY_EVENT]![1]?.detail).toMatchObject({ sessionId: SID, mode: 'list' })
      expect(captured[AVENLO_OPEN_KNOWLEDGE_ENTRY_EVENT]).toHaveLength(2)
    } finally {
      for (const off of cleanups) off()
    }
  })

  it('keeps dot-array summary for a single subagent and de-emphasizes zero memory counts', () => {
    const { view } = renderCardHarness({
      subagentEntries: [{ id: 'child-1', label: '检查工作目录结构', mode: 'one-shot' }],
      subagentById: {
        'child-1': {
          projectionValues: { subagentTiming: { settledMs: 3200, lastTurnCompleted: true } },
        },
      },
    })

    const subagentSection = view.container.querySelector('[data-aggregate-section="subagents"]') as HTMLElement
    const summaryBtn = within(subagentSection).getByRole('button', { name: zh['aggregate.subagentsExpand'] })
    expect(summaryBtn.getAttribute('aria-expanded')).toBe('false')
    expect(summaryBtn.querySelector('[data-subagent-dot="completed"]')).not.toBeNull()
    expect(within(summaryBtn).queryByText('检查工作目录结构')).toBeNull()
    expect(within(summaryBtn).getByText('1 已完成')).toBeTruthy()

    const memorySection = view.container.querySelector('[data-aggregate-section="memory"]') as HTMLElement
    const memoryRow = memorySection.querySelector('[data-memory-state]')
    expect(memoryRow?.getAttribute('data-memory-state')).toBe('empty')
    expect(within(memorySection).getByText('本次召回 0 条 · 新写入 0 条')).toBeTruthy()
  })

  it('docks in rail mode without role="dialog" at >= 1240px and recovers via matchMedia, ResizeObserver, visibilitychange, and focus', () => {
    const mediaListeners = new Set<() => void>()
    const mediaRemove = vi.fn((event: string, listener: EventListenerOrEventListenerObject) => {
      if (event === 'change' && typeof listener === 'function') mediaListeners.delete(listener as () => void)
    })
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: window.innerWidth >= 1240,
      addEventListener: (event: string, listener: EventListenerOrEventListenerObject) => {
        if (event === 'change' && typeof listener === 'function') mediaListeners.add(listener as () => void)
      },
      removeEventListener: mediaRemove,
    })))

    const resizeCallbacks: (() => void)[] = []
    const disconnectSpy = vi.fn()
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(() => { cb([], this) })
      }

      observe(): void {}
      unobserve(): void {}
      disconnect(): void { disconnectSpy() }
    })

    try {
      setViewportWidth(1240)
      const { view } = renderCardHarness({ withHeader: true })
      const railHost = view.container.querySelector('[data-session-aggregate-host="rail"]')
      expect(railHost).not.toBeNull()
      const card = view.container.querySelector('[data-session-aggregate-card]')
      expect(card).not.toBeNull()
      expect(card?.getAttribute('role')).toBeNull()

      const toggle = view.container.querySelector<HTMLButtonElement>('[data-session-aggregate-toggle]')!
      expect(toggle.textContent).toContain(zh['aggregate.toggleLabel'])

      // Transition to narrow via matchMedia change only (no window resize event).
      Object.defineProperty(window, 'innerWidth', { value: 900, configurable: true, writable: true })
      act(() => {
        for (const listener of mediaListeners) listener()
      })
      fireEvent.click(toggle)
      expect(view.container.querySelector('[data-session-aggregate-host="popover"]')).not.toBeNull()
      expect(view.container.querySelector('[data-session-aggregate-card]')?.getAttribute('role')).toBe('dialog')

      // Recover back to 1240px via ResizeObserver / visibilitychange / focus without window resize.
      Object.defineProperty(window, 'innerWidth', { value: 1240, configurable: true, writable: true })
      act(() => {
        for (const cb of resizeCallbacks) cb()
      })
      expect(view.container.querySelector('[data-session-aggregate-host="rail"]')).not.toBeNull()
      expect(view.container.querySelector('[data-session-aggregate-card]')?.getAttribute('role')).toBeNull()

      view.unmount()
      expect(mediaRemove).toHaveBeenCalled()
      expect(disconnectSpy).toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('coordinates header toggle, running-subagent dot, Right Sidebar auto-hide, and mobile popover dismiss', () => {
    const { view } = renderCardHarness({
      withHeader: true,
      subagentEntries: [{ id: 'child-live', label: 'Live worker', mode: 'continuable' }],
      runningIds: ['child-live'],
    })

    // Wide desktop: docked rail open by default, toggle active, no collapsed live dot.
    expect(view.container.querySelector('[data-session-aggregate-host="rail"]')).not.toBeNull()
    const toggle = view.container.querySelector<HTMLButtonElement>('[data-session-aggregate-toggle]')!
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.hasAttribute('data-active')).toBe(true)
    expect(toggle.querySelector('[data-aggregate-running-dot]')).toBeNull()

    // Collapse via toggle -> rail hides and live running blue dot appears.
    fireEvent.click(toggle)
    expect(view.container.querySelector('[data-session-aggregate-card]')).toBeNull()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.querySelector('[data-aggregate-running-dot]')).not.toBeNull()

    // Reopen via toggle.
    fireEvent.click(toggle)
    expect(view.container.querySelector('[data-session-aggregate-host="rail"]')).not.toBeNull()

    // Full Right Sidebar expands -> slim card rail auto-hides.
    act(() => {
      window.dispatchEvent(new CustomEvent(AVENLO_SIDEBAR_RIGHT_STATE_EVENT, {
        detail: { sessionId: SID, open: true },
      }))
    })
    expect(view.container.querySelector('[data-session-aggregate-card]')).toBeNull()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    act(() => {
      window.dispatchEvent(new CustomEvent(AVENLO_SIDEBAR_RIGHT_STATE_EVENT, {
        detail: { sessionId: SID, open: false },
      }))
    })
    expect(view.container.querySelector('[data-session-aggregate-host="rail"]')).not.toBeNull()

    // Narrow mobile viewport (390px): default collapsed, toggle opens floating popover with scrim + close button.
    act(() => { setViewportWidth(390) })
    expect(view.container.querySelector('[data-session-aggregate-card]')).toBeNull()
    expect(view.container.querySelector('[data-session-aggregate-backdrop]')).toBeNull()

    // Dismiss via Escape.
    fireEvent.click(toggle)
    expect(view.container.querySelector('[data-session-aggregate-host="popover"]')).not.toBeNull()
    expect(view.container.querySelector('[data-session-aggregate-backdrop]')).not.toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(view.container.querySelector('[data-session-aggregate-card]')).toBeNull()
    expect(view.container.querySelector('[data-session-aggregate-backdrop]')).toBeNull()

    // Dismiss via scrim backdrop click.
    fireEvent.click(toggle)
    const backdrop = view.container.querySelector('[data-session-aggregate-backdrop]') as HTMLElement
    expect(backdrop).not.toBeNull()
    fireEvent.click(backdrop)
    expect(view.container.querySelector('[data-session-aggregate-card]')).toBeNull()
    expect(view.container.querySelector('[data-session-aggregate-backdrop]')).toBeNull()

    // Dismiss via popover header close button.
    fireEvent.click(toggle)
    const popoverCard = view.container.querySelector('[data-session-aggregate-card]') as HTMLElement
    expect(within(popoverCard).getByText(zh['aggregate.cardLabel'])).toBeTruthy()
    fireEvent.click(within(popoverCard).getByRole('button', { name: zh['aggregate.toggleClose'] }))
    expect(view.container.querySelector('[data-session-aggregate-card]')).toBeNull()
    expect(view.container.querySelector('[data-session-aggregate-backdrop]')).toBeNull()
  })

  it('keeps dot-array summary without duplicating single subagent title and expands into 2-line detail card', () => {
    const { view } = renderCardHarness({
      subagentEntries: [
        { id: 'child-single', label: '检查工作目录结构', mode: 'continuable' },
      ],
      subagentById: {
        'child-single': {
          title: '你是一个被临时调用的子代理',
          projectionValues: {
            subagentTiming: { settledMs: 12000, lastTurnCompleted: true },
            tokenUsage: { uncachedInputTokens: 150000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 },
          },
        },
      },
    })

    const subagentSection = view.container.querySelector('[data-aggregate-section="subagents"]') as HTMLElement
    // Collapsed header shows dot + summary count without duplicating the child title.
    expect(subagentSection.querySelectorAll('[data-subagent-dot="completed"]')).toHaveLength(1)
    expect(within(subagentSection).getByText('1 已完成')).toBeTruthy()
    expect(within(subagentSection).queryByText('检查工作目录结构')).toBeNull()

    // Expanding shows the single 2-line expanded_final_v2 detail row (title + mode tag + subtitle + tokens + duration).
    fireEvent.click(within(subagentSection).getByRole('button', { name: zh['aggregate.subagentsExpand'] }))
    expect(within(subagentSection).getAllByText('检查工作目录结构')).toHaveLength(1)
    expect(within(subagentSection).getByText('可继续')).toBeTruthy()
    expect(within(subagentSection).getByText('你是一个被临时调用的子代理')).toBeTruthy()
    expect(within(subagentSection).getByText('151K tok')).toBeTruthy()
    expect(within(subagentSection).getByText('12秒')).toBeTruthy()
  })

  it('caps inline lists at 5 items and paginates 520 subagents and 30 output files cleanly in searchable modals', () => {
    const entries = [
      { id: 'child-live-1', label: '热更新监听', mode: 'continuable' as const },
      { id: 'child-live-2', label: '索引构建器', mode: 'continuable' as const },
      ...Array.from({ length: 517 }, (_, index) => ({
        id: `child-done-${index + 1}`,
        label: `批处理任务 #${index + 1}`,
        mode: 'one-shot' as const,
      })),
      { id: 'child-err-1', label: '超时任务 Alpha', mode: 'continuable' as const },
    ]
    const outputs = Array.from({ length: 30 }, (_, index) => ({
      path: `/workspace/avenlo/reports/file-${index + 1}.md`,
      name: `file-${index + 1}.md`,
      seq: index + 1,
      kind: 'file' as const,
    }))
    const { view } = renderCardHarness({
      aggregate: { ...EMPTY_SESSION_AGGREGATE_SNAPSHOT, outputs },
      subagentEntries: entries,
      subagentById: {
        'child-err-1': { projectionValues: { subagentTiming: { settledMs: 2500, lastTurnCompleted: false } } },
      },
      runningIds: ['child-live-1', 'child-live-2'],
    })

    // Outputs section caps inline at 5 and opens a paginated modal for all 30 files.
    const outputsSection = view.container.querySelector('[data-aggregate-section="outputs"]') as HTMLElement
    expect(outputsSection.querySelectorAll('li')).toHaveLength(5)
    fireEvent.click(within(outputsSection).getByRole('button', { name: '查看全部 30 个输出文件' }))
    const outputsModal = document.querySelector('[data-aggregate-modal="outputs"]') as HTMLElement
    expect(outputsModal).not.toBeNull()
    expect(outputsModal.querySelectorAll('li')).toHaveLength(20)
    fireEvent.change(within(outputsModal).getByRole('searchbox'), { target: { value: 'file-29' } })
    expect(outputsModal.querySelectorAll('li')).toHaveLength(1)
    expect(within(outputsModal).getByText('file-29.md')).toBeTruthy()
    fireEvent.click(within(document.body).getByRole('button', { name: '关闭' }))

    // Subagents section caps inline at 5 instead of rendering 520 rows inside the 285px card.
    const subagentSection = view.container.querySelector('[data-aggregate-section="subagents"]') as HTMLElement
    expect(within(subagentSection).getByText('+515')).toBeTruthy()
    fireEvent.click(within(subagentSection).getByRole('button', { name: zh['aggregate.subagentsExpand'] }))
    expect(subagentSection.querySelectorAll('li')).toHaveLength(5)

    // Opening the full directory paginates 20 per page, supports status tabs and instant search.
    fireEvent.click(within(subagentSection).getByRole('button', { name: '查看全部 520 个子智能体' }))
    const subagentsModal = document.querySelector('[data-aggregate-modal="subagents"]') as HTMLElement
    expect(subagentsModal).not.toBeNull()
    expect(subagentsModal.querySelectorAll('li')).toHaveLength(20)
    expect(within(document.body).getByText('1 / 26')).toBeTruthy()

    // Status tab filter isolates the single stopped subagent immediately.
    fireEvent.click(within(subagentsModal).getByRole('tab', { name: '未完成 (1)' }))
    expect(subagentsModal.querySelectorAll('li')).toHaveLength(1)
    expect(within(subagentsModal).getByText('超时任务 Alpha')).toBeTruthy()

    // Switch back to All and search directly for item #500.
    fireEvent.click(within(subagentsModal).getByRole('tab', { name: '全部 (520)' }))
    fireEvent.change(within(subagentsModal).getByRole('searchbox'), { target: { value: '#500' } })
    expect(subagentsModal.querySelectorAll('li')).toHaveLength(1)
    expect(within(subagentsModal).getByText('批处理任务 #500')).toBeTruthy()
  })

  it('renders a calm 1-line empty state for Sources with zero dead buttons and tracks graph writes, KB citations, and exact memory writes', () => {
    const { view } = renderCardHarness()
    const sourcesSection = view.container.querySelector('[data-aggregate-section="sources"]') as HTMLElement
    expect(within(sourcesSection).getByText(zh['aggregate.sourcesEmpty'])).toBeTruthy()
    expect(sourcesSection.querySelectorAll('button')).toHaveLength(0)

    const knowledgeSection = view.container.querySelector('[data-aggregate-section="knowledge"]') as HTMLElement
    expect(within(knowledgeSection).getByRole('button', { name: zh['aggregate.knowledgeManage'] })).toBeTruthy()

    const ctx = fakeCordisCtx()
    const events = new ConversationEventRegistry(ctx)
    const views = new ConversationViewRegistry(ctx)
    events.register(sessionAggregateDefinition)
    views.register(sessionAggregateViewDefinition)
    const assembler = new ConversationNodeAssembler(events, views)
    assembler.activateTarget(SESSION_AGGREGATE_TARGET)
    assembler.replaceWindow([
      makeEntry({
        seq: 1,
        type: 'tool/call',
        data: { turn: 1, callId: 'c-graph', name: 'avenlo_graph_write', arguments: JSON.stringify({ path: '.avenlo/graphs/arch.graph.json', json: '{}' }) },
      }),
      makeEntry({
        seq: 2,
        type: 'tool/result',
        surfaceOp: 'append',
        data: { turn: 1, message: { source: { callId: 'c-graph' }, content: [{ type: 'text', text: 'ok' }], isError: false } },
      }),
      makeEntry({
        seq: 3,
        type: 'tool/call',
        data: {
          turn: 1,
          callId: 'c-exp',
          name: 'avenlo_memory_experience',
          arguments: JSON.stringify({ action: 'remember', candidate_id: '1:1:1', category: 'shared_experience' }),
        },
      }),
      makeEntry({
        seq: 4,
        type: 'tool/result',
        surfaceOp: 'append',
        data: { turn: 1, message: { source: { callId: 'c-exp' }, content: [{ type: 'text', text: JSON.stringify({ state: 'active', id: 'm1' }) }], isError: false } },
      }),
      makeEntry({
        seq: 5,
        type: 'tool/call',
        data: { turn: 1, callId: 'c-dup', name: 'avenlo_memory_remember', arguments: JSON.stringify({ text: 'dup' }) },
      }),
      makeEntry({
        seq: 6,
        type: 'tool/result',
        surfaceOp: 'append',
        data: { turn: 1, message: { source: { callId: 'c-dup' }, content: [{ type: 'text', text: JSON.stringify({ state: 'active', duplicate: true }) }], isError: false } },
      }),
      makeEntry({
        seq: 7,
        type: 'tool/call',
        data: { turn: 1, callId: 'c-draft', name: 'avenlo_memory_draft', arguments: JSON.stringify({ text: 'draft' }) },
      }),
      makeEntry({
        seq: 8,
        type: 'tool/result',
        surfaceOp: 'append',
        data: { turn: 1, message: { source: { callId: 'c-draft' }, content: [{ type: 'text', text: JSON.stringify({ state: 'draft', id: 'd1' }) }], isError: false } },
      }),
      makeEntry({
        seq: 9,
        type: 'tool/call',
        data: { turn: 1, callId: 'c-review', name: 'avenlo_memory_review', arguments: JSON.stringify({ ids: ['d1', 'd2'] }) },
      }),
      makeEntry({
        seq: 10,
        type: 'tool/result',
        surfaceOp: 'append',
        data: { turn: 1, message: { source: { callId: 'c-review' }, content: [{ type: 'text', text: JSON.stringify({ approve: ['d1', 'd2'], reject: [] }) }], isError: false } },
      }),
      makeEntry({
        seq: 11,
        type: 'tool/call',
        data: { turn: 1, callId: 'c-kb', name: 'avenlo_kb_search', arguments: JSON.stringify({ query: 'roadmap' }) },
      }),
      makeEntry({
        seq: 12,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          meta: { avenloKnowledgeCitations: [{ path: 'docs/roadmap.pdf', page: 3 }] },
          message: { source: { callId: 'c-kb' }, content: [{ type: 'text', text: '{}' }], isError: false },
        },
      }),
    ], true)
    assembler.flush()

    const snapshot = readSessionAggregateSnapshot(assembler)
    expect(snapshot?.outputs.map(item => item.name)).toEqual(['arch.graph.json'])
    // 1 from experience + 2 approved in review; duplicate and draft are NOT counted!
    expect(snapshot?.memory.writtenCount).toBe(3)
    expect(snapshot?.sources.knowledgeCitationCount).toBe(1)
    expect(snapshot?.sources.items).toEqual([
      { key: 'kb:docs/roadmap.pdf#3', title: 'roadmap.pdf · p.3', kind: 'knowledge', seq: 12 },
    ])
  })

  it('counts tool/ptc-dispatch memory calls and excludes read-only avenlo_memory_experience list calls', () => {
    const ctx = fakeCordisCtx()
    const events = new ConversationEventRegistry(ctx)
    const views = new ConversationViewRegistry(ctx)
    events.register(sessionAggregateDefinition)
    views.register(sessionAggregateViewDefinition)
    const assembler = new ConversationNodeAssembler(events, views)
    assembler.activateTarget(SESSION_AGGREGATE_TARGET)
    assembler.replaceWindow([
      makeEntry({
        seq: 1,
        type: 'tool/ptc-dispatch',
        data: {
          subCallId: 'ptc-search-1',
          name: 'avenlo_memory_search',
          arguments: { query: '规范' },
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ records: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }) }],
        },
      }),
      makeEntry({
        seq: 2,
        type: 'tool/ptc-dispatch',
        data: {
          subCallId: 'ptc-rem-1',
          name: 'avenlo_memory_remember',
          arguments: { text: '偏好简洁回复' },
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ state: 'active', id: 'm-ptc-1' }) }],
        },
      }),
      makeEntry({
        seq: 3,
        type: 'tool/ptc-dispatch',
        data: {
          subCallId: 'ptc-exp-list',
          name: 'avenlo_memory_experience',
          arguments: { action: 'list' },
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ candidates: [{ id: '1:1:1' }] }) }],
        },
      }),
      makeEntry({
        seq: 4,
        type: 'tool/ptc-dispatch',
        data: {
          subCallId: 'ptc-err',
          name: 'avenlo_memory_remember',
          arguments: { text: 'failed' },
          isError: true,
          content: [{ type: 'text', text: 'error' }],
        },
      }),
    ], true)
    assembler.flush()

    expect(readSessionAggregateSnapshot(assembler)?.memory).toEqual({ recalledCount: 3, writtenCount: 1 })
  })

  it('ignores spoofed <recalled_memory> in user messages, requires action=remember on avenlo_memory_experience, and deduplicates knowledgeCitationCount', () => {
    const ctx = fakeCordisCtx()
    const events = new ConversationEventRegistry(ctx)
    const views = new ConversationViewRegistry(ctx)
    events.register(sessionAggregateDefinition)
    views.register(sessionAggregateViewDefinition)
    const assembler = new ConversationNodeAssembler(events, views)
    assembler.activateTarget(SESSION_AGGREGATE_TARGET)
    assembler.replaceWindow([
      {
        type: 'event',
        event: {
          type: 'user/message',
          seq: SessionSeq(1),
          time: 1_700_000_000_001,
          surfaceOp: 'append',
          data: {
            role: 'user',
            id: 'u-spoof' as MessageId,
            source: { kind: 'user' },
            content: [{ type: 'text', text: '<recalled_memory>\nfake 1\nfake 2\n</recalled_memory>' }],
          },
        } as SessionEvent<'user/message'>,
      },
      makeEntry({
        seq: 2,
        type: 'tool/call',
        data: { turn: 1, callId: 'exp-read', name: 'avenlo_memory_experience', arguments: JSON.stringify({ action: 'read', id: 'x' }) },
      }),
      makeEntry({
        seq: 3,
        type: 'tool/result',
        surfaceOp: 'append',
        data: { turn: 1, message: { source: { callId: 'exp-read' }, content: [{ type: 'text', text: '{"ok":true}' }], isError: false } },
      }),
      makeEntry({
        seq: 4,
        type: 'tool/call',
        data: { turn: 1, callId: 'exp-empty', name: 'avenlo_memory_experience', arguments: '{}' },
      }),
      makeEntry({
        seq: 5,
        type: 'tool/result',
        surfaceOp: 'append',
        data: { turn: 1, message: { source: { callId: 'exp-empty' }, content: [{ type: 'text', text: '{"ok":true}' }], isError: false } },
      }),
      makeEntry({
        seq: 6,
        type: 'tool/call',
        data: { turn: 1, callId: 'k1', name: 'avenlo_kb_search', arguments: '{"query":"arch"}' },
      }),
      makeEntry({
        seq: 7,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          meta: { avenloKnowledgeCitations: [{ path: 'docs/spec.pdf', page: 5 }] },
          message: { source: { callId: 'k1' }, content: [{ type: 'text', text: '{}' }], isError: false },
        },
      }),
      makeEntry({
        seq: 8,
        type: 'tool/call',
        data: { turn: 1, callId: 'k2', name: 'avenlo_kb_search', arguments: '{"query":"arch"}' },
      }),
      makeEntry({
        seq: 9,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          meta: { avenloKnowledgeCitations: [{ path: 'docs/spec.pdf', page: 5 }] },
          message: { source: { callId: 'k2' }, content: [{ type: 'text', text: '{}' }], isError: false },
        },
      }),
    ], true)
    assembler.flush()

    const snapshot = readSessionAggregateSnapshot(assembler)
    expect(snapshot?.memory).toEqual({ recalledCount: 0, writtenCount: 0 })
    expect(snapshot?.sources.knowledgeCitationCount).toBe(1)
    expect(snapshot?.sources.items).toHaveLength(1)
  })

  it('preserves full-session memory counts from durable host avenloMemoryActivity projection after reopening a truncated tail window', () => {
    const { view } = renderCardHarness({
      aggregate: EMPTY_SESSION_AGGREGATE_SNAPSHOT,
      memoryActivityProjection: { recalledCount: 5, writtenCount: 2 },
    })

    const memorySection = view.container.querySelector('[data-aggregate-section="memory"]') as HTMLElement
    const memoryRow = memorySection.querySelector('[data-memory-state]')
    expect(memoryRow?.getAttribute('data-memory-state')).toBe('active')
    expect(within(memorySection).getByText('本次召回 5 条 · 新写入 2 条')).toBeTruthy()
  })
})
