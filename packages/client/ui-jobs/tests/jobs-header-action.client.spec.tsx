// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { JobsSnapshot, JobView, ObservedJob } from '@deepseek-ai/dsh-api-job-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { JobsHeaderAction, type JobsHeaderActionProps } from '../src/client/JobsHeaderAction.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const SESSION = 'session-jobs-header' as SessionId
const t = makeTranslate(zh) as JobsHeaderActionProps['t']

function makeJob(over: Partial<JobView> = {}): JobView {
  return {
    id: 'bash-1' as JobView['id'],
    kind: 'bash',
    label: 'pnpm run build',
    status: 'running',
    startedAt: 1_700_000_000_000,
    output: { total: 0, earliest: 0 },
    ...over,
  }
}

function mountHeaderAction(options: {
  rows?: readonly JobView[]
  observed?: Readonly<Record<string, ObservedJob>>
  sessionPanelActive?: boolean
  canKill?: boolean
} = {}) {
  const jobsStore = createSnapshotStore<JobsSnapshot>({
    rows: (options.rows?.length ?? 0) > 0 ? { [SESSION]: options.rows! } : {},
    observed: options.observed ?? {},
  })
  const sessionPanelActiveStore = createSnapshotStore(options.sessionPanelActive ?? false)
  const unwatch = vi.fn()
  const watchRows = vi.fn(() => unwatch)
  const unobserve = vi.fn()
  const observe = vi.fn(() => unobserve)
  const kill = vi.fn(async () => true)
  const canKill = options.canKill ?? true

  const view = render(
    <JobsHeaderAction
      sessionId={SESSION}
      useAccess={action => (action === 'job/kill' ? canKill : true)}
      useJobs={bindSnapshotSelector(jobsStore)}
      useSessionPanelActive={bindSnapshotSelector(sessionPanelActiveStore)}
      watchRows={watchRows}
      observe={observe}
      kill={kill}
      t={t}
    />,
  )
  return { view, jobsStore, sessionPanelActiveStore, watchRows, unwatch, observe, unobserve, kill }
}

describe('JobsHeaderAction', () => {
  it('stays hidden and skips watching rows while the Session panel owns background jobs', () => {
    const h = mountHeaderAction({ rows: [makeJob()], sessionPanelActive: true })
    expect(h.watchRows).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: zh['list.aria'] })).toBeNull()

    // When the Session panel unloads, watching starts and the trigger appears.
    act(() => { h.sessionPanelActiveStore.set(false) })
    expect(h.watchRows).toHaveBeenCalledExactlyOnceWith(SESSION)
    expect(screen.getByRole('button', { name: zh['list.aria'] })).toBeTruthy()

    // When the Session panel returns, watching stops and the trigger hides.
    act(() => { h.sessionPanelActiveStore.set(true) })
    expect(h.unwatch).toHaveBeenCalledOnce()
    expect(screen.queryByRole('button', { name: zh['list.aria'] })).toBeNull()
  })

  it('watches rows when Session panel is absent and renders nothing until jobs exist', () => {
    const h = mountHeaderAction({ rows: [] })
    expect(h.watchRows).toHaveBeenCalledExactlyOnceWith(SESSION)
    expect(screen.queryByRole('button', { name: zh['list.aria'] })).toBeNull()

    act(() => {
      h.jobsStore.set({ rows: { [SESSION]: [makeJob()] }, observed: {} })
    })
    expect(screen.getByRole('button', { name: zh['list.aria'] })).toBeTruthy()

    h.view.unmount()
    expect(h.unwatch).toHaveBeenCalledOnce()
  })

  it('opens a popover with job status, Stop action gated by job/kill, and expandable streaming output', async () => {
    const running = makeJob({
      id: 'bash-1' as JobView['id'],
      label: 'pnpm run dev',
      description: 'Dev server',
      status: 'running',
      output: { total: 12, earliest: 0 },
    })
    const completed = makeJob({
      id: 'bash-2' as JobView['id'],
      label: 'echo done',
      status: 'completed',
      exitCode: 0,
      finishedAt: 1_700_000_002_000,
      output: { total: 0, earliest: 0 },
    })
    const h = mountHeaderAction({
      rows: [running, completed],
      observed: {
        'bash-1': { jobId: running.id, streaming: true, text: 'ready on :3000\n', gapBefore: false },
      },
      canKill: true,
    })

    const trigger = screen.getByRole('button', { name: zh['list.aria'] })
    fireEvent.click(trigger)
    expect(screen.getByRole('dialog', { name: zh['list.aria'] })).toBeTruthy()
    expect(screen.getByText('Dev server')).toBeTruthy()
    expect(screen.getByText('pnpm run dev')).toBeTruthy()
    expect(screen.getByText('echo done')).toBeTruthy()

    // Stop button calls kill for the running job.
    const stopButton = screen.getByRole('button', { name: zh['action.stop'] })
    await act(async () => { fireEvent.click(stopButton) })
    expect(h.kill).toHaveBeenCalledExactlyOnceWith(SESSION, running.id)

    // Expanding output opens live observation and renders TerminalBlock output.
    const expandButton = screen.getByRole('button', { name: zh['action.output'] })
    fireEvent.click(expandButton)
    expect(h.observe).toHaveBeenCalledExactlyOnceWith(SESSION, running.id)
    expect(document.body.textContent).toContain('ready on :3000')

    // Collapsing releases the observation stream.
    fireEvent.click(screen.getByRole('button', { name: zh['action.hideOutput'] }))
    expect(h.unobserve).toHaveBeenCalledOnce()

    // Escape dismisses the popover cleanly.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: zh['list.aria'] })).toBeNull()
  })

  it('omits the Stop button when job/kill access is denied', () => {
    mountHeaderAction({ rows: [makeJob()], canKill: false })
    fireEvent.click(screen.getByRole('button', { name: zh['list.aria'] }))
    expect(screen.getByRole('dialog', { name: zh['list.aria'] })).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh['action.stop'] })).toBeNull()
  })
})
