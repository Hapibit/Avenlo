// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  SessionListState, SessionSnapshot, SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { TeamProjection, TeamTaskId, TeamTaskView as TeamTask } from '@deepseek-ai/dsh-agent-team/client'
import { bindSnapshotSelector, makeTranslate, sessionSnapshot } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { TeamAction, type TeamActionProps } from '../src/client/TeamAction.tsx'
import { en } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const SESSION = 'lead' as SessionId
const WORKER = 'worker-id' as SessionId
const TASK_1 = 'task-1' as TeamTaskId
const TASK_2 = 'task-2' as TeamTaskId
const t = makeTranslate(en, commonZh)

const task: TeamTask = {
  id: TASK_1,
  revision: 1,
  subject: 'Implement runtime',
  description: 'Build the Team runtime',
  status: 'in_progress',
  ownerName: 'lead',
  blockedBy: [],
  writeScopes: ['src'],
  ready: false,
  writeScopeWarnings: ['write scopes overlap with task-2'],
}

function summary(id: SessionId): SessionSummary {
  return { id, displayTitle: id, running: false, retainedBy: {}, blank: false, updatedAt: 0 }
}

function bench(options: {
  sessionId?: SessionId
  parentSessionId?: SessionId
  projection?: TeamProjection | undefined
} = {}) {
  const sessionId = options.sessionId ?? SESSION
  const list = createSnapshotStore<SessionListState>({
    ids: [SESSION, WORKER],
    byId: { [SESSION]: summary(SESSION), [WORKER]: summary(WORKER) },
    phase: 'ready',
    projectionsBySession: options.projection === undefined
      ? {}
      : { [SESSION]: { state: 'ready', error: null, values: { agentTeam: options.projection } } },
  })
  const session = createSnapshotStore<SessionSnapshot>({
    ...sessionSnapshot(sessionId),
    subagent: options.parentSessionId === undefined
      ? null
      : { address: { parentSessionId: options.parentSessionId, childSessionId: sessionId, mode: 'continuable' } },
  })
  const statuses = createSnapshotStore<SessionStatusSnapshot>(new Map())
  const props = {
    sessionId,
    useSessions: bindSnapshotSelector(list),
    useSession: bindSnapshotSelector(session),
    useSessionStatus: bindSnapshotSelector(statuses),
    t,
  } as unknown as TeamActionProps
  return { props, list, session, statuses }
}

function setProjection(list: ReturnType<typeof bench>['list'], value: TeamProjection | undefined): void {
  act(() => {
    const current = list.getSnapshot()
    list.set({
      ...current,
      projectionsBySession: value === undefined
        ? {}
        : { [SESSION]: { state: 'ready', error: null, values: { agentTeam: value } } },
    })
  })
}

describe('TeamAction', () => {
  it('shows the header action only while the Session team mode is enabled', () => {
    const b = bench()
    render(<TeamAction {...b.props} />)
    expect(screen.queryByRole('button', { name: en.trigger })).toBeNull()

    setProjection(b.list, { enabled: false, tasks: [task] })
    expect(screen.queryByRole('button', { name: en.trigger })).toBeNull()

    setProjection(b.list, { enabled: true, tasks: [task] })
    expect(screen.getByRole('button', { name: en.trigger }).textContent).toBe(en.trigger)
  })

  it('renders the task board with old card fields and updates with projection frames', () => {
    const b = bench({ projection: { enabled: true, tasks: [task] } })
    render(<TeamAction {...b.props} />)
    const trigger = screen.getByRole('button', { name: en.trigger })
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog')
    fireEvent.click(trigger)
    const panel = screen.getByRole('dialog', { name: en.trigger })
    expect(panel.hasAttribute('data-team-panel')).toBe(true)
    expect(screen.getByRole('heading', { name: 'Shared tasks1' })).toBeTruthy()
    expect(screen.getByText('Implement runtime')).toBeTruthy()
    expect(screen.getByText('In progress')).toBeTruthy()
    expect(screen.getByText('Build the Team runtime')).toBeTruthy()
    expect(screen.getByText('write scopes overlap with task-2')).toBeTruthy()
    expect(screen.getByText('Owner: lead')).toBeTruthy()
    expect(screen.getByText('Write scopes: src')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Refresh/u })).toBeNull()

    setProjection(b.list, {
      enabled: true,
      tasks: [task, { ...task, id: TASK_2, subject: 'Pushed task', status: 'pending', ready: true, writeScopeWarnings: [] }],
    })
    expect(screen.getByText('Pushed task')).toBeTruthy()
    panel.focus()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('shows the empty notice and the projection failure inside the board', () => {
    const b = bench({ projection: { enabled: true, tasks: [] } })
    render(<TeamAction {...b.props} />)
    fireEvent.click(screen.getByRole('button', { name: en.trigger }))
    expect(screen.getByText(en.empty)).toBeTruthy()

    setProjection(b.list, { enabled: true, tasks: [], failure: 'corrupt record' })
    expect(screen.getByRole('alert').textContent).toContain('corrupt record')
  })

  it('reads the Lead projection from an addressed teammate conversation', () => {
    const b = bench({
      sessionId: WORKER,
      parentSessionId: SESSION,
      projection: { enabled: true, tasks: [task] },
    })
    render(<TeamAction {...b.props} />)
    fireEvent.click(screen.getByRole('button', { name: en.trigger }))
    expect(screen.getByText('Implement runtime')).toBeTruthy()
  })
})
