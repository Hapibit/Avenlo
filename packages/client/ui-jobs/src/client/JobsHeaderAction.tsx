/**
 * Fallback Session-header action for background jobs when the Session panel
 * service (`sessionPanelActivities`) is unavailable. Opens a compact popover
 * listing each job's command, status, Stop control, and expandable streaming
 * output.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { JobsSnapshot, JobView } from '@deepseek-ai/dsh-api-job-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  IconChevronDownOutlineRegular,
  IconStopFillRegular,
  IconTerminalOutlineRegular,
  StateDot,
  useDismissOnOutsidePointer,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { InjectFace, PropsLocale, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  isJobLive,
  isJobObservable,
  jobActivityStatusOf,
  JobOutputView,
  jobStateLabelOf,
} from './JobActivityViews.tsx'
import type { NS } from './locales.ts'
import css from './JobsHeaderAction.module.css'

/** Empty job-row list reused when a Session has no rows entry yet. */
const NO_ROWS: readonly JobView[] = []

/** Injected jobs state and controls for the Session-header fallback action. */
export interface JobsHeaderActionInjected {
  readonly hooks: {
    readonly jobs: {
      getSnapshot(): JobsSnapshot
      subscribe(listener: () => void): () => void
    }
    readonly sessionPanelActive: {
      getSnapshot(): boolean
      subscribe(listener: () => void): () => void
    }
  }
  /** Start watching the addressed Session's job roster; returns the release function. */
  readonly watchRows: (sessionId: SessionId) => () => void
  /** Start observing one job's live output while expanded; returns the release function. */
  readonly observe: (sessionId: SessionId | undefined, id: JobView['id']) => () => void
  /** Request stopping one running job in the addressed Session. */
  readonly kill: (sessionId: SessionId, id: JobView['id']) => Promise<boolean>
}

/** Full props of the Session-header background-jobs action. */
export type JobsHeaderActionProps =
  Pick<SessionStandardProps, 'sessionId' | 'useAccess'>
  & PropsLocale<typeof NS>
  & InjectFace<JobsHeaderActionInjected>

function dotStateOf(job: JobView): StateDotState {
  switch (jobActivityStatusOf(job)) {
    case 'running': return 'ongoing'
    case 'done': return 'done'
    case 'failed': return 'error'
    case 'attention':
    case 'waiting': return 'warning'
    case 'canceled':
    case 'inactive': return 'idle'
  }
}

/**
 * Render a compact Session-header background-jobs popover whenever the Session
 * panel is absent and the addressed Session has at least one background job.
 * @param props - Session identity, access hook, jobs observables/controls, and translator.
 * @returns The header trigger and portalled popover, or null when inactive or empty.
 */
export function JobsHeaderAction({
  sessionId,
  useAccess,
  useJobs,
  useSessionPanelActive,
  watchRows,
  observe,
  kill,
  t,
}: JobsHeaderActionProps): ReactNode {
  const panelActive = useSessionPanelActive(active => active)
  const rows = useJobs(state => state.rows[sessionId] ?? NO_ROWS)
  const canKill = useAccess('job/kill')
  const [open, setOpen] = useState(false)
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [position, setPosition] = useState<{ readonly top: number; readonly left: number } | undefined>()
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (panelActive) return
    return watchRows(sessionId)
  }, [panelActive, sessionId, watchRows])

  useEffect(() => {
    setOpen(false)
    setExpandedIds(new Set())
    setStoppingIds(new Set())
  }, [sessionId, panelActive])

  useEffect(() => {
    if (rows.length === 0) {
      setOpen(false)
      setExpandedIds(new Set())
    }
  }, [rows.length])

  const popoverOpen = open && !panelActive && rows.length > 0

  useDismissOnOutsidePointer(rootRef, popoverOpen, setOpen, panelRef)

  useEffect(() => {
    if (!popoverOpen) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setOpen(false)
      if (panelRef.current?.contains(document.activeElement)) triggerRef.current?.focus()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [popoverOpen])

  useLayoutEffect(() => {
    if (!popoverOpen) {
      setPosition(undefined)
      return
    }
    const update = (): void => {
      const trigger = triggerRef.current
      if (trigger === null) return
      const rect = trigger.getBoundingClientRect()
      const panelWidth = Math.min(440, Math.max(240, window.innerWidth - 32))
      const left = Math.max(16, Math.min(rect.left, window.innerWidth - panelWidth - 16))
      const top = Math.max(16, rect.bottom + 6)
      setPosition({ top, left })
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [popoverOpen])

  if (panelActive || rows.length === 0) return null

  const runningCount = rows.filter(isJobLive).length

  const toggleExpanded = (idKey: string): void => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(idKey)) next.delete(idKey)
      else next.add(idKey)
      return next
    })
  }

  const handleStop = async (jobId: JobView['id']): Promise<void> => {
    const idKey = String(jobId)
    if (stoppingIds.has(idKey)) return
    setStoppingIds(prev => new Set(prev).add(idKey))
    try {
      await kill(sessionId, jobId)
    } finally {
      setStoppingIds((prev) => {
        if (!prev.has(idKey)) return prev
        const next = new Set(prev)
        next.delete(idKey)
        return next
      })
    }
  }

  return (
    <div ref={rootRef} className={css.root} data-jobs-header-action="">
      <button
        ref={triggerRef}
        type="button"
        className={css.trigger}
        aria-label={t('list.aria')}
        aria-haspopup="dialog"
        aria-expanded={popoverOpen}
        onClick={() => { setOpen(value => !value) }}
      >
        {runningCount > 0 ? <StateDot state="ongoing" /> : <IconTerminalOutlineRegular size={14} />}
        <span className={css.triggerLabel}>{t('list.aria')}</span>
        <span className={css.count}>{runningCount > 0 ? runningCount : rows.length}</span>
        <IconChevronDownOutlineRegular size={12} className={popoverOpen ? `${css.chevron} ${css.chevronOpen}` : css.chevron} />
      </button>
      {popoverOpen && createPortal(
        <div
          ref={panelRef}
          className={css.panel}
          style={position}
          role="dialog"
          tabIndex={-1}
          aria-label={t('list.aria')}
          data-jobs-header-popover=""
        >
          <div className={css.header}>
            <span>{t('list.aria')}</span>
            <span className={css.headerCount}>{rows.length}</span>
          </div>
          <div className={css.list}>
            {rows.map((job) => {
              const idKey = String(job.id)
              const observable = isJobObservable(job)
              const expanded = observable && expandedIds.has(idKey)
              const showCommand = job.description !== undefined && job.description !== job.label
              return (
                <article key={idKey} className={css.row} data-job-row={idKey}>
                  <div className={css.rowMain}>
                    <span className={css.dot} aria-hidden="true">
                      <StateDot state={dotStateOf(job)} />
                    </span>
                    <div className={css.info}>
                      <span className={css.title}>{job.description ?? job.label}</span>
                      {showCommand && <code className={css.command}>{job.label}</code>}
                      <span className={css.status}>{jobStateLabelOf(job, t)}</span>
                    </div>
                    <div className={css.actions}>
                      {job.status === 'running' && canKill && (
                        <button
                          type="button"
                          className={css.stopButton}
                          aria-label={t('action.stop')}
                          disabled={stoppingIds.has(idKey)}
                          onClick={() => { void handleStop(job.id) }}
                        >
                          <IconStopFillRegular size={12} />
                          <span>{t('action.stop')}</span>
                        </button>
                      )}
                      {observable && (
                        <button
                          type="button"
                          className={css.expandButton}
                          aria-label={t(expanded ? 'action.hideOutput' : 'action.output')}
                          aria-expanded={expanded}
                          onClick={() => { toggleExpanded(idKey) }}
                        >
                          <IconChevronDownOutlineRegular
                            size={12}
                            className={expanded ? `${css.chevron} ${css.chevronOpen}` : css.chevron}
                          />
                        </button>
                      )}
                    </div>
                  </div>
                  {expanded && (
                    <div className={css.output}>
                      <JobOutputView
                        sessionId={sessionId}
                        itemId={idKey}
                        useJobs={useJobs}
                        observe={observe}
                        t={t}
                      />
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}
