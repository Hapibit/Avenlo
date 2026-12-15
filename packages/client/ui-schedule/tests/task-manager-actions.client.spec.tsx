// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { allowAllAccess, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { ScheduleCatalogEntry, ScheduleId } from '@deepseek-ai/dsh-schedule/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { TaskManagerPage, type TaskManagerPageProps } from '../src/client/TaskManagerPage.tsx'
import { CreateTaskModal } from '../src/client/CreateTaskModal.tsx'
import type { CatalogSnapshot } from '../src/client/catalog-source.ts'
import { en, zh } from '../src/client/task-manager-locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const SID = 's-sched' as SessionId
const WS_ID = 'ws-main' as WorkspaceId

const activeDaily: ScheduleCatalogEntry = {
  id: 'sched-daily' as ScheduleId,
  kind: 'daily',
  title: 'Morning standup',
  prompt: 'Summarize overnight changes',
  time: '09:00:00.000',
  timeZone: 'UTC',
  scheduledAt: '2026-09-17T09:00:00.000Z',
  sessionId: SID,
  status: 'active',
}

const pausedWeekly: ScheduleCatalogEntry = {
  id: 'sched-paused' as ScheduleId,
  kind: 'weekly',
  title: 'Weekly triage',
  prompt: 'Triage new issues',
  time: '10:00:00.000',
  timeZone: 'UTC',
  weekdays: [1, 3, 5],
  scheduledAt: '2026-09-18T10:00:00.000Z',
  sessionId: SID,
  status: 'inactive',
  paused: true,
}

const sessions: SessionListState = {
  ids: [SID],
  byId: { [SID]: { id: SID, displayTitle: 'Main chat', running: false, blank: false, updatedAt: 0, retainedBy: {} } },
  phase: 'ready',
  projectionsBySession: {},
}

const workspaces: WorkspaceSnapshot = {
  items: [{
    workspaceId: WS_ID,
    path: '/repo/avenlo',
    title: 'Avenlo Repo',
    sessionIds: [SID],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }],
  archivedSessionIds: [],
  pinnedSessionIds: [],
  state: 'idle',
  phase: 'ready',
  error: null,
}

function mountPage(records: readonly ScheduleCatalogEntry[], dictionary: typeof en | typeof zh = en) {
  let snapshot: CatalogSnapshot<ScheduleCatalogEntry> = {
    records,
    status: 'ready',
    deleting: [],
    settled: true,
    readRequest: 1,
    readSettled: 1,
  }
  const onCreateTask = vi.fn<NonNullable<TaskManagerPageProps['onCreateTask']>>(async req => ({
    ok: true,
    value: {
      created: true,
      entry: {
        id: 'sched-new' as ScheduleId,
        kind: 'daily',
        title: req.title,
        prompt: req.prompt,
        time: '09:00:00.000',
        timeZone: 'UTC',
        scheduledAt: '2026-09-17T09:00:00.000Z',
        sessionId: SID,
        status: 'active',
      },
    },
  }))
  const onToggleStatus = vi.fn<NonNullable<TaskManagerPageProps['onToggleStatus']>>(async (task, nextActive) => ({
    ok: true,
    value: {
      id: task.id,
      updated: true,
      status: nextActive ? 'active' : 'inactive',
      paused: !nextActive,
      record: task,
    },
  }))
  const onRunNow = vi.fn<NonNullable<TaskManagerPageProps['onRunNow']>>(async task => ({
    ok: true,
    value: {
      id: task.id,
      ran: true,
      delivery: {
        scheduledAt: '2026-09-16T08:00:00.000Z',
        deliveredAt: '2026-09-16T08:00:00.000Z',
        messageId: 'msg-run-1' as MessageId,
      },
    },
  }))
  const props: TaskManagerPageProps = {
    useCatalog: select => select(snapshot),
    useSessions: select => select(sessions),
    useWorkspaces: select => select(workspaces),
    usePanelInfo: select => select({ activePanelId: null }),
    useSessionStatus: select => select(new Map()),
    useSessionRetainInfo: () => undefined,
    useResource: () => { throw new Error('unused') },
    ...allowAllAccess,
    onDelete: vi.fn<TaskManagerPageProps['onDelete']>(async () => 'deleted'),
    onRetry: vi.fn(async () => {}),
    onNewTask: vi.fn(),
    onCreateTask,
    onToggleStatus,
    onRunNow,
    onUpdateTiming: vi.fn<TaskManagerPageProps['onUpdateTiming']>(async ({ expected }) => ({
      ok: true,
      value: { id: expected.id, updated: false, record: expected },
    })),
    onOpenSession: vi.fn(),
    loadHistory: vi.fn<TaskManagerPageProps['loadHistory']>(async ({ id }) => ({
      ok: true,
      value: {
        id,
        records: [],
        earlierRecordsUnavailable: false,
        earlierRecordsPruned: false,
        retention: { days: 30, records: 200 },
      },
    })),
    t: makeTranslate(dictionary),
  }
  const view = render(<TaskManagerPage {...props} />)
  return {
    props,
    view,
    onCreateTask,
    onToggleStatus,
    onRunNow,
    update(next: Partial<CatalogSnapshot<ScheduleCatalogEntry>>) {
      snapshot = { ...snapshot, ...next }
      view.rerender(<TaskManagerPage {...props} />)
    },
  }
}

describe('TaskManagerPage visual create, pause/resume, and run-now', () => {
  it('opens the visual creation modal instead of navigating away and submits a daily task with workspace', async () => {
    const h = mountPage([activeDaily])
    fireEvent.click(screen.getByRole('button', { name: en['new.action'] }))
    expect(h.props.onNewTask).not.toHaveBeenCalled()

    const dialog = screen.getByRole('dialog', { name: en['create.title'] })
    fireEvent.change(within(dialog).getByLabelText(en['create.name']), { target: { value: 'Nightly lint' } })
    fireEvent.change(within(dialog).getByLabelText(en['create.prompt']), { target: { value: 'Run pnpm lint' } })
    fireEvent.change(within(dialog).getByLabelText(en['create.time']), { target: { value: '21:30' } })
    fireEvent.change(within(dialog).getByLabelText(en['create.workspace']), { target: { value: WS_ID } })
    fireEvent.click(within(dialog).getByRole('button', { name: en['create.submit'] }))

    await waitFor(() => {
      expect(h.onCreateTask).toHaveBeenCalledTimes(1)
    })
    expect(h.onCreateTask.mock.calls[0]?.[0]).toMatchObject({
      title: 'Nightly lint',
      prompt: 'Run pnpm lint',
      workspaceId: WS_ID,
      daily: { time: '21:30:00' },
    })
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: en['create.title'] })).toBeNull()
    })
  })

  it('supports switching to custom cron preset and validates invalid cron locally', async () => {
    const h = mountPage([])
    fireEvent.click(screen.getByRole('button', { name: en['empty.action'] }))
    const dialog = screen.getByRole('dialog', { name: en['create.title'] })
    fireEvent.change(within(dialog).getByLabelText(en['create.name']), { target: { value: 'Cron job' } })
    fireEvent.change(within(dialog).getByLabelText(en['create.prompt']), { target: { value: 'Check build' } })
    fireEvent.click(within(dialog).getByRole('button', { name: en['create.preset.cron'] }))
    fireEvent.change(within(dialog).getByLabelText(en['create.cron']), { target: { value: 'bad cron' } })
    fireEvent.click(within(dialog).getByRole('button', { name: en['create.submit'] }))

    expect(within(dialog).getByRole('alert').textContent).toBe(en['rule.cronInvalid'])
    expect(h.onCreateTask).not.toHaveBeenCalled()

    fireEvent.change(within(dialog).getByLabelText(en['create.cron']), { target: { value: '15 8 * * 1-5' } })
    fireEvent.click(within(dialog).getByRole('button', { name: en['create.submit'] }))
    await waitFor(() => {
      expect(h.onCreateTask).toHaveBeenCalledTimes(1)
    })
    expect(h.onCreateTask.mock.calls[0]?.[0]).toMatchObject({
      title: 'Cron job',
      cron: { expression: '15 8 * * 1-5' },
    })
  })

  it('toggles pause/resume and triggers immediate test runs from both list rows and task detail', async () => {
    const h = mountPage([activeDaily, pausedWeekly])

    // List row switch toggles active -> pause, and paused -> resume.
    const activeSwitch = screen.getByRole('switch', { name: `Toggle schedule status: ${activeDaily.title}` })
    expect(activeSwitch.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(activeSwitch)
    await waitFor(() => {
      expect(h.onToggleStatus).toHaveBeenCalledWith(activeDaily, false)
    })

    const pausedSwitch = screen.getByRole('switch', { name: `Toggle schedule status: ${pausedWeekly.title}` })
    expect(pausedSwitch.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(pausedSwitch)
    await waitFor(() => {
      expect(h.onToggleStatus).toHaveBeenCalledWith(pausedWeekly, true)
    })

    // List row run-now button triggers immediate test run and shows feedback.
    const rowRunButton = screen.getByRole('button', { name: `Run task now: ${activeDaily.title}` })
    fireEvent.click(rowRunButton)
    await waitFor(() => {
      expect(h.onRunNow).toHaveBeenCalledWith(activeDaily)
    })
    expect(await screen.findByText(en['action.runNow.done'])).toBeTruthy()

    // Opening TaskDetail also offers pause/resume switch and immediate test run with status feedback.
    fireEvent.click(screen.getByRole('button', { name: activeDaily.title }))
    const detail = screen.getByRole('complementary', { name: en['detail.label'] })
    const detailSwitch = within(detail).getByRole('switch', { name: en['action.pause'] })
    fireEvent.click(detailSwitch)
    await waitFor(() => {
      expect(h.onToggleStatus).toHaveBeenLastCalledWith(activeDaily, false)
    })

    const detailRunBtn = within(detail).getByRole('button', { name: en['action.runNow'] })
    fireEvent.click(detailRunBtn)
    await waitFor(() => {
      expect(h.onRunNow).toHaveBeenCalledTimes(2)
    })
    expect(await within(detail).findByText(en['action.runNow.done'])).toBeTruthy()
  })

  it('preserves CreateTaskModal draft inputs when workspaces refresh while open and resets only on reopen', () => {
    const tModal = makeTranslate(en)
    const ws1: WorkspaceSnapshot['items'][number] = {
      workspaceId: WS_ID,
      path: '/repo/avenlo',
      title: 'Avenlo Repo',
      sessionIds: [SID],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const ws2Id = 'ws-second' as WorkspaceId
    const ws2: WorkspaceSnapshot['items'][number] = {
      workspaceId: ws2Id,
      path: '/repo/docs',
      title: 'Docs Repo',
      sessionIds: [],
      createdAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    }
    const onClose = vi.fn()
    const onCreateTask = vi.fn<NonNullable<TaskManagerPageProps['onCreateTask']>>(async () => ({
      ok: true,
      value: { created: false, code: 'invalid_rule', message: 'Invalid cron rule' },
    }))

    const { rerender } = render(
      <CreateTaskModal
        open={false}
        workspaces={[ws1, ws2]}
        onClose={onClose}
        onCreateTask={onCreateTask}
        t={tModal}
      />,
    )

    rerender(
      <CreateTaskModal
        open
        workspaces={[ws1, ws2]}
        onClose={onClose}
        onCreateTask={onCreateTask}
        t={tModal}
      />,
    )

    const dialog = screen.getByRole('dialog', { name: en['create.title'] })
    const titleInput = within(dialog).getByLabelText<HTMLInputElement>(en['create.name'])
    const promptInput = within(dialog).getByLabelText<HTMLTextAreaElement>(en['create.prompt'])
    const workspaceSelect = within(dialog).getByLabelText<HTMLSelectElement>(en['create.workspace'])

    fireEvent.change(titleInput, { target: { value: 'Keep my draft title' } })
    fireEvent.change(promptInput, { target: { value: 'Keep my draft prompt' } })
    fireEvent.click(within(dialog).getByRole('button', { name: en['create.preset.cron'] }))
    const cronInput = within(dialog).getByLabelText<HTMLInputElement>(en['create.cron'])
    fireEvent.change(cronInput, { target: { value: '30 14 * * 1' } })
    fireEvent.change(workspaceSelect, { target: { value: ws2Id } })

    // Refresh workspaces with a brand-new array reference while modal remains open.
    rerender(
      <CreateTaskModal
        open
        workspaces={[{ ...ws1 }, { ...ws2 }]}
        onClose={onClose}
        onCreateTask={onCreateTask}
        t={tModal}
      />,
    )

    expect(within(dialog).getByLabelText<HTMLInputElement>(en['create.name']).value).toBe('Keep my draft title')
    expect(within(dialog).getByLabelText<HTMLTextAreaElement>(en['create.prompt']).value).toBe('Keep my draft prompt')
    expect(within(dialog).getByLabelText<HTMLInputElement>(en['create.cron']).value).toBe('30 14 * * 1')
    expect(within(dialog).getByLabelText<HTMLSelectElement>(en['create.workspace']).value).toBe(ws2Id)

    // Closing and reopening (open: false -> true) resets all draft fields cleanly.
    rerender(
      <CreateTaskModal
        open={false}
        workspaces={[{ ...ws1 }, { ...ws2 }]}
        onClose={onClose}
        onCreateTask={onCreateTask}
        t={tModal}
      />,
    )
    rerender(
      <CreateTaskModal
        open
        workspaces={[{ ...ws1 }, { ...ws2 }]}
        onClose={onClose}
        onCreateTask={onCreateTask}
        t={tModal}
      />,
    )

    const reopened = screen.getByRole('dialog', { name: en['create.title'] })
    expect(within(reopened).getByLabelText<HTMLInputElement>(en['create.name']).value).toBe('')
    expect(within(reopened).getByLabelText<HTMLTextAreaElement>(en['create.prompt']).value).toBe('')
    expect(within(reopened).getByLabelText<HTMLSelectElement>(en['create.workspace']).value).toBe(WS_ID)
    fireEvent.click(within(reopened).getByRole('button', { name: en['create.preset.cron'] }))
    expect(within(reopened).getByLabelText<HTMLInputElement>(en['create.cron']).value).toBe('0 9 * * 1-5')
  })
})
