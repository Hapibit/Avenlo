// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import {
  createScope,
  type SessionBinding,
  type SessionEventWindow,
  type SessionFace,
  type SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionGraphTab } from '../src/client/ExecutionGraphTab.tsx'
import { HotInjectDock } from '../src/client/HotInjectDock.tsx'
import { executionGraphZh, formatExecutionGraphTemplate } from '../src/client/execution-graph-locales.ts'
import type { HotInjectQueueItemId } from '../src/client/hot-inject-state.ts'
import {
  createObservable,
  makeSessionProps,
  makeSessionSnapshot,
  makeWindow,
  mockTabInfo,
  standardGlobalProps,
  turnStart,
  userMessage,
} from './execution-graph-test-fixtures.client.ts'

function makeExecutionGraphTranslator(
  dict: Readonly<Record<string, string>>,
): TranslateNS<'avenloExecutionGraph'> {
  const messages: ReadonlyMap<string, string> = new Map(Object.entries(dict))
  return (key, params) => {
    const template = messages.get(key) ?? key
    if (params === undefined) return template
    const formatted: Record<string, string | number> = {}
    for (const [paramKey, paramValue] of Object.entries(params)) {
      formatted[paramKey] = typeof paramValue === 'string' || typeof paramValue === 'number'
        ? paramValue
        : String(paramValue)
    }
    return formatExecutionGraphTemplate(template, formatted)
  }
}

function makeFakeSessionFace(
  sessionId: SessionId,
  sessionObs: ReturnType<typeof createObservable<SessionSnapshot>>,
  projections: SessionFace['projections'],
): SessionFace {
  const unused = (): Promise<never> => Promise.reject(new Error('unused fake Session operation'))
  return {
    sessionId,
    projections,
    workingDirectory: () => undefined,
    executionWorkingDirectory: () => undefined,
    getSnapshot: () => sessionObs.getSnapshot(),
    subscribe: listener => sessionObs.subscribe(listener),
    beginSubmission: () => { throw new Error('unused fake Session operation') },
    prompt: unused,
    readAttachment: unused,
    updateQueue: unused,
    resumeQueue: unused,
    cancel: unused,
    rename: unused,
    loadOlder: unused,
    consumeOlder: () => false,
    loadThrough: unused,
    command: unused,
  }
}

describe('F-06 & F-16 UI review fixes: HotInjectDock single-lane deduplication & ExecutionGraphTab cold-start binding ready', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('F-06: HotInjectDock renders only next-step items so next-turn items owned by QueueDock are rendered strictly once', () => {
    const sid = SessionId('sess-dedup-1')
    const steerId = 'msg-steer-only' as HotInjectQueueItemId
    const nextTurnId = 'msg-next-turn-only' as HotInjectQueueItemId
    const inboxStore = createSnapshotStore<unknown>({
      'next-step': [{ id: steerId, content: [{ type: 'text', text: 'Immediate steer instruction' }] }],
      'next-turn': [{ id: nextTurnId, content: [{ type: 'text', text: 'Queued next-turn prompt' }] }],
    })
    const sessionObs = createObservable<SessionSnapshot>(makeSessionSnapshot(sid, { running: true }))

    // Simulate QueueDock (which renders inbox['next-turn']) alongside HotInjectDock on the same inbox projection.
    function CombinedDocks() {
      const inbox = inboxStore.getSnapshot() as { 'next-turn': Array<{ id: string; content: Array<{ type: string; text: string }> }> }
      return (
        <div>
          <ul data-mock-queue-dock="">
            {inbox['next-turn'].map(row => (
              <li key={row.id} data-rendered-queue-item={row.id}>{row.content[0]?.text}</li>
            ))}
          </ul>
          <HotInjectDock
            {...standardGlobalProps}
            {...makeSessionProps(sid, sessionObs)}
            t={makeExecutionGraphTranslator(executionGraphZh)}
            inboxSource={inboxStore}
          />
        </div>
      )
    }

    const view = render(<CombinedDocks />)
    // HotInjectDock renders next-step item, MUST NOT render next-turn item.
    expect(view.container.querySelector(`[data-hot-inject-item="${steerId}"]`)).not.toBeNull()
    expect(view.container.querySelector(`[data-hot-inject-item="${nextTurnId}"]`)).toBeNull()
    // Each queue item across QueueDock + HotInjectDock appears strictly once in the DOM.
    expect(view.container.querySelectorAll(`[data-hot-inject-item="${steerId}"], [data-rendered-queue-item="${steerId}"]`)).toHaveLength(1)
    expect(view.container.querySelectorAll(`[data-hot-inject-item="${nextTurnId}"], [data-rendered-queue-item="${nextTurnId}"]`)).toHaveLength(1)

    // When session is idle and only next-turn items remain, HotInjectDock stays hidden (null).
    act(() => {
      sessionObs.set(makeSessionSnapshot(sid, { running: false }))
      inboxStore.set({
        'next-step': [],
        'next-turn': [{ id: nextTurnId, content: [{ type: 'text', text: 'Queued next-turn prompt' }] }],
      })
    })
    view.rerender(<CombinedDocks />)
    expect(view.container.querySelector('[data-avenlo-hot-inject-dock]')).toBeNull()
  })

  it('F-16: ExecutionGraphTab re-renders out of empty state as soon as cold-start session binding becomes ready', async () => {
    const sid = SessionId('sess-cold-start')
    const sessionSnapshotObs = createObservable<SessionSnapshot>(makeSessionSnapshot(sid, { running: false }))
    const eventStore = createSnapshotStore<SessionEventWindow>(makeWindow([
      turnStart(1, 1000, 1),
      userMessage(2, 1010, 'Cold start prompt'),
    ], 1))
    const tokenStore = createSnapshotStore<unknown>({
      uncachedInputTokens: 200,
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
      outputTokens: 120,
    })

    let liveBinding: SessionBinding | undefined = undefined
    const bindingListeners = new Set<() => void>()
    const subscribeBinding = (_id: SessionId, listener: () => void) => {
      bindingListeners.add(listener)
      return () => { bindingListeners.delete(listener) }
    }
    const resolveBinding = (_id: SessionId) => liveBinding

    const cordis = new Context()
    const scope = createScope(cordis, sid)
    try {
      const view = render(
        <ExecutionGraphTab
          {...standardGlobalProps}
          {...makeSessionProps(sid, sessionSnapshotObs)}
          useSessions={selector => selector({ ids: [sid], byId: {}, phase: 'ready', projectionsBySession: {} })}
          useTabInfo={() => mockTabInfo}
          t={makeExecutionGraphTranslator(executionGraphZh)}
          resolveBinding={resolveBinding}
          subscribeBinding={subscribeBinding}
        />,
      )

      // Initially binding is undefined -> empty state.
      expect(view.container.querySelector('[data-execution-empty]')).not.toBeNull()

      // Now the session binding becomes ready and notifies subscribers.
      act(() => {
        liveBinding = {
          sessionId: sid,
          eventSource: eventStore,
          session: makeFakeSessionFace(sid, sessionSnapshotObs, {
            faceOf: (name: string) => (name === 'tokenUsage' ? tokenStore : createSnapshotStore(undefined)),
          }),
          ctx: scope.ctx,
        }
        for (const listener of bindingListeners) listener()
      })

      // Must immediately leave empty state and render the graph nodes + KV-Cache KPI.
      expect(view.container.querySelector('[data-execution-empty]')).toBeNull()
      expect(view.container.querySelector('[data-execution-canvas]')).not.toBeNull()
      expect(view.container.textContent).toContain('Cold start prompt')
      expect(view.container.querySelector('[data-kpi-value="kv-cache"]')?.textContent).toBe('80%')
    } finally {
      await scope.fiber.dispose()
      await cordis.fiber.dispose()
    }
  })
})
