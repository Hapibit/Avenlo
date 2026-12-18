// @vitest-environment jsdom
/**
 * Sprint F Wave F1 (Poteto Rule 2: RED-before-GREEN) regressions for SessionAggregateDefinition & Card:
 * - P2-UI-1a: collects non-PDF `avenloKnowledgePreviewCitations` alongside `avenloKnowledgeCitations`
 * - P2-UI-1b: ignores `stale: true` `avenlo_kb_read` results instead of miscounting them as verified citations
 * - P2-UI-1c: renders localized Chinese page suffix in `SessionAggregateCard` instead of hardcoded English `p.`
 * - P2-UI-1d: prunes settled `pendingCalls` entries on `tool/result` (success & error) so the Map stays bounded
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import type { SessionEventLikeEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import { ConversationNodeAssembler } from '../src/client/conversation/assembler.ts'
import { ConversationEventRegistry } from '../src/client/conversation/event-registry.ts'
import { ConversationViewRegistry } from '../src/client/conversation/view-registry.ts'
import { zh } from '../src/client/locales.ts'
import {
  SESSION_AGGREGATE_TARGET,
  readSessionAggregateSnapshot,
  sessionAggregateDefinition,
  sessionAggregateViewDefinition,
  type SessionAggregateSnapshot,
} from '../src/client/session-aggregate-definition.ts'
import { SessionAggregateCard } from '../src/client/skeleton/SessionAggregateCard.tsx'

const SID = 'session-sprint-f-agg' as SessionId
const t = makeTranslate(zh, commonZh)

function fakeCordisCtx(): Context {
  const ctx = new Context()
  return ctx
}

function makeEntry(input: {
  readonly seq: number
  readonly type: 'tool/call' | 'tool/result'
  readonly surfaceOp?: 'append'
  readonly data: Record<string, unknown>
}): SessionEventLikeEntry {
  return {
    seq: SessionSeq(input.seq),
    event: {
      seq: SessionSeq(input.seq),
      time: 1000 + input.seq,
      type: input.type,
      ...(input.surfaceOp !== undefined ? { surfaceOp: input.surfaceOp } : {}),
      data: input.data,
    },
  } as unknown as SessionEventLikeEntry
}

describe('Sprint F Wave F1 SessionAggregate Poteto Regressions (P2-UI-1)', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('P2-UI-1a/b: counts avenloKnowledgePreviewCitations alongside PDF citations and ignores stale:true kb_read', () => {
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
        data: { turn: 1, callId: 'c-search', name: 'avenlo_kb_search', arguments: JSON.stringify({ query: 'architecture' }) },
      }),
      makeEntry({
        seq: 2,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          meta: {
            avenloKnowledgeCitations: [{ path: 'docs/spec.pdf', page: 5 }],
            avenloKnowledgePreviewCitations: [
              { path: 'docs/guide.md', format: 'text', startLine: 10 },
              { path: 'docs/notes.docx', format: 'docx', page: 2 },
            ],
          },
          message: { source: { callId: 'c-search' }, content: [{ type: 'text', text: '{}' }], isError: false },
        },
      }),
      makeEntry({
        seq: 3,
        type: 'tool/call',
        data: { turn: 1, callId: 'c-read-stale', name: 'avenlo_kb_read', arguments: JSON.stringify({ path: 'docs/changed.md' }) },
      }),
      makeEntry({
        seq: 4,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: 1,
          message: {
            source: { callId: 'c-read-stale' },
            content: [{ type: 'text', text: JSON.stringify({ stale: true, path: 'docs/changed.md', content: '' }) }],
            isError: false,
          },
        },
      }),
    ], true)
    assembler.flush()

    const snapshot = readSessionAggregateSnapshot(assembler)
    expect(snapshot?.sources.knowledgeCitationCount).toBe(3)
    expect(snapshot?.sources.items.map(item => item.key)).toEqual([
      'kb:docs/spec.pdf#5',
      'kb:docs/guide.md#0',
      'kb:docs/notes.docx#2',
    ])
  })

  it('P2-UI-1c: renders localized zh-CN page label for PDF citations in SessionAggregateCard', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1400, configurable: true, writable: true })
    const snapshot: SessionAggregateSnapshot = {
      outputs: [],
      memory: { recalledCount: 0, writtenCount: 0 },
      sources: {
        webSearchCount: 0,
        webFetchCount: 0,
        knowledgeCitationCount: 1,
        items: [
          { key: 'kb:docs/spec.pdf#5', title: 'spec.pdf · p.5', kind: 'knowledge', seq: 2 },
        ],
      },
    }
    const useConversation = (<T,>(selector: (snap: { readonly views: { readonly get: (target: unknown) => unknown } }) => T): T =>
      selector({
        views: {
          get: (target: unknown) => (target === SESSION_AGGREGATE_TARGET ? snapshot : undefined),
        },
      })) as never
    const { getByRole, getByText } = render(
      <SessionAggregateCard
        sessionId={SID}
        t={t}
        useConversation={useConversation}
        useSessions={select => select({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} })}
        useSessionStatus={select => select(new Map())}
      />,
    )
    fireEvent.click(getByRole('button', { name: /知识库引用/u }))
    expect(getByText('spec.pdf · 第 5 页')).toBeTruthy()
  })

  it('P2-UI-1d: prunes settled pendingCalls entries on tool/result (both ok and error) to keep internal Map bounded', () => {
    const start = sessionAggregateDefinition.start
    const update = sessionAggregateDefinition.update
    if (start === undefined || update === undefined) throw new Error('expected start/update handlers')
    type AggState = { readonly pendingCalls: ReadonlyMap<string, unknown> }
    const callOk = makeEntry({
      seq: 1, type: 'tool/call', data: { turn: 1, callId: 'c-ok', name: 'avenlo_kb_search', arguments: '{"query":"a"}' },
    }).event
    const callErr = makeEntry({
      seq: 2, type: 'tool/call', data: { turn: 1, callId: 'c-err', name: 'avenlo_kb_read', arguments: '{"path":"a.md"}' },
    }).event
    const resOk = makeEntry({
      seq: 3,
      type: 'tool/result',
      surfaceOp: 'append',
      data: { turn: 1, message: { source: { callId: 'c-ok' }, content: [{ type: 'text', text: '{}' }], isError: false } },
    }).event
    const resErr = makeEntry({
      seq: 4,
      type: 'tool/result',
      surfaceOp: 'append',
      data: { turn: 1, message: { source: { callId: 'c-err' }, content: [{ type: 'text', text: 'boom' }], isError: true } },
    }).event
    let state = start({} as never, { event: callOk } as never, {} as never)
    state = update({ state } as never, { event: callErr } as never)
    expect((state as unknown as AggState).pendingCalls.size).toBe(2)

    state = update({ state } as never, { event: resOk } as never)
    state = update({ state } as never, { event: resErr } as never)
    expect((state as unknown as AggState).pendingCalls.size).toBe(0)
  })
})
